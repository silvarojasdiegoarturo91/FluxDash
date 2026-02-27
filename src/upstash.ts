import { Express, NextFunction, Request, Response } from "express";
import Redis from "ioredis";
import { ApiKeyStore } from "./apikey-store";

type TokenRole = "full" | "readonly";
type RawCommand = [unknown, ...unknown[]];
type ParsedCommand = [string, ...Array<string | number>];
type PipelineItem = { result?: unknown; error?: string };
type PipelineOrTransactionClient = Pick<Redis, "pipeline"> | Pick<Redis, "multi">;

const SAFE_COMMANDS = new Set([
  "DEL",
  "DECR",
  "DECRBY",
  "EXISTS",
  "EXPIRE",
  "GET",
  "INCR",
  "INCRBY",
  "MGET",
  "MSET",
  "PEXPIRE",
  "PING",
  "PTTL",
  "SET",
  "SETEX",
  "SETNX",
  "TTL",
  "TYPE",
]);

const READ_ONLY_COMMANDS = new Set([
  "EXISTS",
  "GET",
  "MGET",
  "PING",
  "PTTL",
  "TTL",
  "TYPE",
]);

declare global {
  namespace Express {
    interface Request {
      tokenRole?: TokenRole;
    }
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function unauthorized(res: Response): void {
  res.setHeader("WWW-Authenticate", "Bearer");
  res.status(401).json({ error: "Unauthorized" });
}

function toRedisArg(value: unknown): string | number {
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? "1" : "0";
  if (value === null || value === undefined) return "";
  return JSON.stringify(value);
}

function parseCommand(raw: unknown): ParsedCommand | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const [cmd, ...args] = raw as RawCommand;
  const command = String(cmd).trim().toUpperCase();
  if (!command) return null;
  return [command, ...args.map(toRedisArg)];
}

function parseSingleCommandBody(raw: unknown): ParsedCommand | null {
  if (Array.isArray(raw)) return parseCommand(raw);
  if (raw && typeof raw === "object" && Array.isArray((raw as { command?: unknown[] }).command)) {
    return parseCommand((raw as { command: unknown[] }).command);
  }
  return null;
}

function parseCommands(raw: unknown): ParsedCommand[] | null {
  const body = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { commands?: unknown[] }).commands)
      ? (raw as { commands: unknown[] }).commands
      : null;

  if (!body) return null;

  const commands: ParsedCommand[] = [];
  for (const item of body) {
    const parsed = parseCommand(item);
    if (!parsed) return null;
    commands.push(parsed);
  }
  return commands;
}

function canRunCommand(role: TokenRole | undefined, command: string): boolean {
  if (!SAFE_COMMANDS.has(command)) return false;
  if (role !== "readonly") return true;
  return READ_ONLY_COMMANDS.has(command);
}

function bearerTokenFrom(req: Request): string | null {
  const value = req.headers.authorization;
  if (typeof value !== "string") return null;
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function shouldEncodeResponse(req: Request): boolean {
  const value = req.headers["upstash-encoding"];
  return typeof value === "string" && value.toLowerCase() === "base64";
}

function encodeString(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function encodeResult(value: unknown, enabled: boolean): unknown {
  if (!enabled) return value;
  if (typeof value === "string") return encodeString(value);
  if (Array.isArray(value)) return value.map((item) => encodeResult(item, enabled));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = encodeResult(item, enabled);
    }
    return output;
  }
  return value;
}

function applySyncTokenHeader(req: Request, res: Response): void {
  const syncToken = req.headers["upstash-sync-token"];
  if (typeof syncToken === "string") {
    res.setHeader("upstash-sync-token", syncToken);
  }
}

function normalizePipelineResult(
  results: Array<[Error | null, unknown]> | null,
  shouldEncode: boolean
): PipelineItem[] {
  if (!results) return [];
  return results.map(([error, result]) => {
    if (error) return { error: getErrorMessage(error) };
    return { result: encodeResult(result, shouldEncode) };
  });
}

async function executeBatch(
  redis: PipelineOrTransactionClient,
  body: unknown,
  role: TokenRole | undefined,
  shouldEncode: boolean,
  mode: "pipeline" | "multi"
): Promise<{ status: number; body: PipelineItem[] | { error: string } }> {
  const parsed = parseCommands(body);
  if (!parsed) {
    return { status: 400, body: { error: "Body must be an array of Redis command arrays" } };
  }

  for (const command of parsed) {
    if (!canRunCommand(role, command[0])) {
      return { status: 403, body: { error: `Command not allowed: ${command[0]}` } };
    }
  }

  try {
    const batch = mode === "pipeline" ? (redis as Pick<Redis, "pipeline">).pipeline() : (redis as Pick<Redis, "multi">).multi();
    for (const [cmd, ...args] of parsed) {
      batch.call(cmd, ...args);
    }
    const results = await batch.exec();
    return {
      status: 200,
      body: normalizePipelineResult(results as Array<[Error | null, unknown]> | null, shouldEncode),
    };
  } catch (error) {
    return { status: 400, body: { error: getErrorMessage(error) } };
  }
}

export async function executeUpstashCommand(
  redis: Pick<Redis, "call">,
  body: unknown,
  role: TokenRole | undefined,
  shouldEncode: boolean
): Promise<{ status: number; body: { result?: unknown; error?: string } }> {
  const parsed = parseSingleCommandBody(body);
  if (!parsed) {
    return { status: 400, body: { error: "Body must be a Redis command array, e.g. [\"INCR\",\"pageviews\"]" } };
  }

  if (!canRunCommand(role, parsed[0])) {
    return { status: 403, body: { error: `Command not allowed: ${parsed[0]}` } };
  }

  try {
    const [cmd, ...args] = parsed;
    const result = await redis.call(cmd, ...args);
    return { status: 200, body: { result: encodeResult(result, shouldEncode) } };
  } catch (error) {
    // Upstash-compatible clients handle command errors from 200 + { error }.
    return { status: 200, body: { error: getErrorMessage(error) } };
  }
}

export async function executeUpstashPipeline(
  redis: Pick<Redis, "pipeline">,
  body: unknown,
  role: TokenRole | undefined,
  shouldEncode: boolean
): Promise<{ status: number; body: PipelineItem[] | { error: string } }> {
  return executeBatch(redis, body, role, shouldEncode, "pipeline");
}

export async function executeUpstashMultiExec(
  redis: Pick<Redis, "multi">,
  body: unknown,
  role: TokenRole | undefined,
  shouldEncode: boolean
): Promise<{ status: number; body: PipelineItem[] | { error: string } }> {
  return executeBatch(redis, body, role, shouldEncode, "multi");
}

export function createBearerTokenAuthMiddleware(store: ApiKeyStore) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = bearerTokenFrom(req);
    if (!token) {
      unauthorized(res);
      return;
    }

    const record = await store.findByApiKey(token);
    if (!record || !record.active) {
      unauthorized(res);
      return;
    }

    req.clientId = record.clientId;
    req.authApiKey = record.apiKey;
    req.tokenRole = record.tokenRole === "readonly" ? "readonly" : "full";
    next();
  };
}

export function registerUpstashLikeRoutes(app: Express, redis: Redis, store: ApiKeyStore): void {
  const auth = createBearerTokenAuthMiddleware(store);

  app.post("/", auth, async (req, res) => {
    const encode = shouldEncodeResponse(req);
    applySyncTokenHeader(req, res);
    const response = await executeUpstashCommand(redis, req.body, req.tokenRole, encode);
    res.status(response.status).json(response.body);
  });

  app.post("/pipeline", auth, async (req, res) => {
    const encode = shouldEncodeResponse(req);
    applySyncTokenHeader(req, res);
    const response = await executeUpstashPipeline(redis, req.body, req.tokenRole, encode);
    res.status(response.status).json(response.body);
  });

  app.post("/multi-exec", auth, async (req, res) => {
    const encode = shouldEncodeResponse(req);
    applySyncTokenHeader(req, res);
    const response = await executeUpstashMultiExec(redis, req.body, req.tokenRole, encode);
    res.status(response.status).json(response.body);
  });
}
