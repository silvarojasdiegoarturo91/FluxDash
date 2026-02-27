import { Express, NextFunction, Request, Response } from "express";
import Redis from "ioredis";
import { tenantKey } from "./kv-v2";

type PipelineResultItem = { result?: unknown; error?: string };
type ParsedCommand = { command: string; args: Array<string | number> };

const DEFAULT_WHITELIST = ["GET", "SET", "DEL", "INCR", "INCRBY", "DECR", "DECRBY", "TTL", "PTTL", "EXPIRE", "MGET"];

interface PipelineLimits {
  maxCommands: number;
  maxArgsPerCommand: number;
  maxArgLength: number;
  timeoutMs: number;
}

interface PipelineHooks {
  onRejected?: (reason: string) => void;
  onTimeout?: () => void;
}

function toArg(value: unknown): string | number {
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? "1" : "0";
  if (value === null || value === undefined) return "";
  return JSON.stringify(value);
}

function getLimitsFromEnv(): PipelineLimits {
  return {
    maxCommands: Number(process.env.PIPELINE_MAX_COMMANDS || "64"),
    maxArgsPerCommand: Number(process.env.PIPELINE_MAX_ARGS_PER_COMMAND || "16"),
    maxArgLength: Number(process.env.PIPELINE_MAX_ARG_LENGTH || "4096"),
    timeoutMs: Number(process.env.PIPELINE_TIMEOUT_MS || "2000"),
  };
}

function getWhitelist(): Set<string> {
  const raw = process.env.PIPELINE_WHITELIST;
  if (!raw || !raw.trim()) {
    return new Set(DEFAULT_WHITELIST);
  }
  const values = raw
    .split(",")
    .map((v) => v.trim().toUpperCase())
    .filter(Boolean);
  return new Set(values.length > 0 ? values : DEFAULT_WHITELIST);
}

function ensureKeyed(command: ParsedCommand): string | null {
  if (command.args.length < 1) return `${command.command} requires at least one key argument`;
  return null;
}

function namespaceArgs(clientId: string, command: ParsedCommand): { args?: Array<string | number>; error?: string } {
  const keyedSingle = new Set(["GET", "SET", "DEL", "INCR", "INCRBY", "DECR", "DECRBY", "TTL", "PTTL", "EXPIRE"]);
  if (keyedSingle.has(command.command)) {
    const err = ensureKeyed(command);
    if (err) return { error: err };
    const [key, ...rest] = command.args;
    return { args: [tenantKey(clientId, String(key)), ...rest] };
  }

  if (command.command === "MGET") {
    if (command.args.length < 1) return { error: "MGET requires at least one key argument" };
    return { args: command.args.map((key) => tenantKey(clientId, String(key))) };
  }

  return { error: `Unsupported command transformation: ${command.command}` };
}

function parseBatch(
  body: unknown,
  limits: PipelineLimits,
  whitelist: Set<string>
): { commands?: ParsedCommand[]; error?: string } {
  if (!Array.isArray(body)) {
    return { error: "Body must be an array of command arrays" };
  }
  if (body.length === 0) {
    return { error: "Pipeline cannot be empty" };
  }
  if (body.length > limits.maxCommands) {
    return { error: `Pipeline has too many commands (max ${limits.maxCommands})` };
  }

  const parsed: ParsedCommand[] = [];
  for (const item of body) {
    if (!Array.isArray(item) || item.length === 0) {
      return { error: "Each pipeline item must be a non-empty command array" };
    }

    const [rawCommand, ...rawArgs] = item;
    const command = String(rawCommand).trim().toUpperCase();
    if (!command) return { error: "Command name cannot be empty" };
    if (!whitelist.has(command)) {
      return { error: `Command not allowed in pipeline: ${command}` };
    }
    if (rawArgs.length > limits.maxArgsPerCommand) {
      return { error: `Too many args for command ${command} (max ${limits.maxArgsPerCommand})` };
    }

    const args = rawArgs.map(toArg);
    for (const arg of args) {
      if (typeof arg === "string" && arg.length > limits.maxArgLength) {
        return { error: `Argument too large in command ${command} (max ${limits.maxArgLength} chars)` };
      }
    }

    parsed.push({ command, args });
  }

  return { commands: parsed };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error("pipeline timeout")), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function normalizeResults(results: Array<[Error | null, unknown]> | null): PipelineResultItem[] {
  if (!results) return [];
  return results.map(([err, result]) => (err ? { error: err.message } : { result }));
}

export async function executeNamespacedPipeline(
  redis: Redis,
  clientId: string,
  body: unknown,
  limits: PipelineLimits = getLimitsFromEnv(),
  whitelist: Set<string> = getWhitelist()
): Promise<{ ok: boolean; result?: PipelineResultItem[]; error?: string; timeout?: boolean }> {
  const parsed = parseBatch(body, limits, whitelist);
  if (!parsed.commands) return { ok: false, error: parsed.error || "invalid pipeline body" };

  const pipeline = redis.pipeline();
  for (const command of parsed.commands) {
    const normalized = namespaceArgs(clientId, command);
    if (!normalized.args) return { ok: false, error: normalized.error || "invalid command args" };
    pipeline.call(command.command, ...normalized.args);
  }

  try {
    const execResult = await withTimeout(pipeline.exec(), limits.timeoutMs);
    return { ok: true, result: normalizeResults(execResult as Array<[Error | null, unknown]> | null) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("timeout")) return { ok: false, timeout: true, error: "Pipeline timed out" };
    return { ok: false, error: message };
  }
}

function requireClientIdentity(req: Request, res: Response): string | null {
  if (!req.clientId) {
    res.status(401).json({ error: "Missing client identity" });
    return null;
  }
  return req.clientId;
}

export function registerPipelineV2Route(
  app: Express,
  redis: Redis,
  hmacAuthMiddleware: (req: Request, res: Response, next: NextFunction) => Promise<void>,
  hooks: PipelineHooks = {}
): void {
  app.post("/pipeline", hmacAuthMiddleware, async (req, res) => {
    const clientId = requireClientIdentity(req, res);
    if (!clientId) return;

    const result = await executeNamespacedPipeline(redis, clientId, req.body);
    if (!result.ok) {
      if (result.timeout) {
        hooks.onTimeout?.();
        res.status(504).json({ error: result.error });
        return;
      }
      hooks.onRejected?.(result.error || "invalid");
      res.status(400).json({ error: result.error });
      return;
    }

    res.json({ result: result.result });
  });
}

