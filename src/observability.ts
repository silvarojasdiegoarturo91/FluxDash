import crypto from "node:crypto";
import { NextFunction, Request, Response } from "express";

type LabelValue = string | number | boolean;

interface CounterEntry {
  value: number;
}

interface HistogramEntry {
  count: number;
  sum: number;
}

function normalizeMetricName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_:]/g, "_");
}

function labelsKey(labels: Record<string, LabelValue>): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}=${String(labels[key])}`)
    .join(",");
}

function labelsText(labels: Record<string, LabelValue>): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  const parts = keys.map((key) => `${key}="${String(labels[key]).replace(/"/g, '\\"')}"`);
  return `{${parts.join(",")}}`;
}

function routePath(req: Request): string {
  const route = (req as unknown as { route?: { path?: string | RegExp } }).route;
  if (route?.path) {
    if (typeof route.path === "string") return route.path;
    return route.path.toString();
  }
  return req.path;
}

export class MetricsRegistry {
  private counters = new Map<string, CounterEntry>();
  private histograms = new Map<string, HistogramEntry>();

  inc(metric: string, labels: Record<string, LabelValue> = {}, value = 1): void {
    const name = normalizeMetricName(metric);
    const key = `${name}|${labelsKey(labels)}`;
    const prev = this.counters.get(key)?.value || 0;
    this.counters.set(key, { value: prev + value });
  }

  observeMs(metric: string, ms: number, labels: Record<string, LabelValue> = {}): void {
    const name = normalizeMetricName(metric);
    const key = `${name}|${labelsKey(labels)}`;
    const prev = this.histograms.get(key) || { count: 0, sum: 0 };
    this.histograms.set(key, {
      count: prev.count + 1,
      sum: prev.sum + ms,
    });
  }

  toPrometheus(): string {
    const lines: string[] = [];

    const sortedCounters = [...this.counters.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [key, entry] of sortedCounters) {
      const [name, rawLabels] = key.split("|");
      const labels = this.parseRawLabels(rawLabels);
      lines.push(`${name}${labelsText(labels)} ${entry.value}`);
    }

    const sortedHistograms = [...this.histograms.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [key, entry] of sortedHistograms) {
      const [name, rawLabels] = key.split("|");
      const labels = this.parseRawLabels(rawLabels);
      lines.push(`${name}_count${labelsText(labels)} ${entry.count}`);
      lines.push(`${name}_sum${labelsText(labels)} ${entry.sum.toFixed(3)}`);
    }

    return lines.join("\n") + "\n";
  }

  private parseRawLabels(raw: string): Record<string, LabelValue> {
    if (!raw) return {};
    const labels: Record<string, LabelValue> = {};
    for (const pair of raw.split(",")) {
      const [key, value] = pair.split("=");
      if (!key) continue;
      labels[key] = value ?? "";
    }
    return labels;
  }
}

export interface Observability {
  metrics: MetricsRegistry;
  requestContextMiddleware: (req: Request, res: Response, next: NextFunction) => void;
  requestLoggingMiddleware: (req: Request, res: Response, next: NextFunction) => void;
}

declare global {
  namespace Express {
    interface Request {
      requestId?: string;
    }
  }
}

export function createObservability(): Observability {
  const metrics = new MetricsRegistry();

  const requestContextMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const incoming = req.headers["x-request-id"];
    const requestId = typeof incoming === "string" && incoming.trim() ? incoming.trim() : crypto.randomUUID();
    req.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    next();
  };

  const requestLoggingMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const start = process.hrtime.bigint();

    res.on("finish", () => {
      const end = process.hrtime.bigint();
      const durationMs = Number(end - start) / 1_000_000;
      const path = routePath(req);

      const labels = {
        method: req.method,
        path,
        status: res.statusCode,
      };

      metrics.inc("fluxdash_requests_total", labels, 1);
      metrics.observeMs("fluxdash_request_duration_ms", durationMs, {
        method: req.method,
        path,
      });

      if (res.statusCode >= 400) {
        metrics.inc("fluxdash_requests_errors_total", labels, 1);
      }
      if (res.statusCode === 429) {
        metrics.inc("fluxdash_rate_limited_total", { path }, 1);
      }
      if (res.statusCode === 402) {
        metrics.inc("fluxdash_quota_exceeded_total", { path }, 1);
      }
      if (res.statusCode === 504) {
        metrics.inc("fluxdash_timeout_total", { path }, 1);
      }

      const logLine = {
        ts: new Date().toISOString(),
        level: "info",
        requestId: req.requestId,
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Number(durationMs.toFixed(3)),
        clientId: req.clientId || null,
      };
      console.log(JSON.stringify(logLine));
    });

    next();
  };

  return {
    metrics,
    requestContextMiddleware,
    requestLoggingMiddleware,
  };
}

