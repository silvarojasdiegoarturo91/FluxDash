import { Express, NextFunction, Request, Response } from "express";
import Redis from "ioredis";

type LimitReason = "RATE_LIMIT" | "QUOTA";

interface LimitCheckResult {
  allowed: boolean;
  reason?: LimitReason;
  rate: {
    limit: number;
    remaining: number;
    resetAt: number;
  };
  quota: {
    limit: number;
    remaining: number;
  };
}

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
}

function minuteWindow(ms: number): { window: number; resetAt: number } {
  const window = Math.floor(ms / 60_000);
  return { window, resetAt: (window + 1) * 60_000 };
}

export function tenantKey(clientId: string, key: string): string {
  return `tenant:${clientId}:${key}`;
}

export class KvService {
  private redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  async get(clientId: string, key: string): Promise<string | null> {
    return this.redis.get(tenantKey(clientId, key));
  }

  async set(clientId: string, key: string, value: unknown, ttl?: number): Promise<void> {
    const fullKey = tenantKey(clientId, key);
    if (ttl && ttl > 0) {
      await this.redis.set(fullKey, String(value), "EX", ttl);
      return;
    }
    await this.redis.set(fullKey, String(value));
  }

  async del(clientId: string, key: string): Promise<number> {
    return this.redis.del(tenantKey(clientId, key));
  }

  async incr(clientId: string, key: string, by: number): Promise<number> {
    return this.redis.incrby(tenantKey(clientId, key), by);
  }

  async ttl(clientId: string, key: string): Promise<number> {
    return this.redis.ttl(tenantKey(clientId, key));
  }
}

export async function checkAndConsumeLimits(
  redis: Redis,
  clientId: string,
  rateLimitPerMin: number,
  quotaPerDay: number,
  nowMs = Date.now()
): Promise<LimitCheckResult> {
  const minute = minuteWindow(nowMs);
  const day = dayKey(nowMs);

  const rateKey = `limit:rate:${clientId}:${minute.window}`;
  const quotaKey = `limit:quota:${clientId}:${day}`;

  const safeRateLimit = Math.max(0, rateLimitPerMin);
  const safeQuotaLimit = Math.max(0, quotaPerDay);

  const rateCount = safeRateLimit > 0 ? await redis.incr(rateKey) : 0;
  if (safeRateLimit > 0 && rateCount === 1) {
    await redis.expire(rateKey, 120);
  }

  const quotaCount = safeQuotaLimit > 0 ? await redis.incr(quotaKey) : 0;
  if (safeQuotaLimit > 0 && quotaCount === 1) {
    await redis.expire(quotaKey, 172800);
  }

  const rateRemaining = safeRateLimit > 0 ? Math.max(0, safeRateLimit - rateCount) : Number.MAX_SAFE_INTEGER;
  const quotaRemaining = safeQuotaLimit > 0 ? Math.max(0, safeQuotaLimit - quotaCount) : Number.MAX_SAFE_INTEGER;

  if (safeRateLimit > 0 && rateCount > safeRateLimit) {
    return {
      allowed: false,
      reason: "RATE_LIMIT",
      rate: { limit: safeRateLimit, remaining: 0, resetAt: minute.resetAt },
      quota: { limit: safeQuotaLimit, remaining: quotaRemaining },
    };
  }

  if (safeQuotaLimit > 0 && quotaCount > safeQuotaLimit) {
    return {
      allowed: false,
      reason: "QUOTA",
      rate: { limit: safeRateLimit, remaining: rateRemaining, resetAt: minute.resetAt },
      quota: { limit: safeQuotaLimit, remaining: 0 },
    };
  }

  return {
    allowed: true,
    rate: { limit: safeRateLimit, remaining: rateRemaining, resetAt: minute.resetAt },
    quota: { limit: safeQuotaLimit, remaining: quotaRemaining },
  };
}

function requireClientIdentity(req: Request, res: Response): string | null {
  if (!req.clientId) {
    res.status(401).json({ error: "Missing client identity" });
    return null;
  }
  return req.clientId;
}

function kvLimitsMiddleware(redis: Redis) {
  const defaultRateLimitPerMin = Number(process.env.HMAC_DEFAULT_RATE_LIMIT_PER_MIN || "120");
  const defaultQuotaPerDay = Number(process.env.HMAC_DEFAULT_QUOTA_PER_DAY || "10000");

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const clientId = requireClientIdentity(req, res);
    if (!clientId) return;

    const rateLimit = req.authRateLimitPerMin ?? defaultRateLimitPerMin;
    const quota = req.authQuotaPerDay ?? defaultQuotaPerDay;
    const result = await checkAndConsumeLimits(redis, clientId, rateLimit, quota);

    if (rateLimit > 0) {
      res.setHeader("X-RateLimit-Limit", String(result.rate.limit));
      res.setHeader("X-RateLimit-Remaining", String(result.rate.remaining));
      res.setHeader("X-RateLimit-Reset", String(result.rate.resetAt));
    }

    if (quota > 0) {
      res.setHeader("X-Quota-Limit", String(result.quota.limit));
      res.setHeader("X-Quota-Remaining", String(result.quota.remaining));
    }

    if (!result.allowed) {
      const status = result.reason === "RATE_LIMIT" ? 429 : 402;
      res.status(status).json({
        error: result.reason === "RATE_LIMIT" ? "Rate limit exceeded" : "Quota exceeded",
      });
      return;
    }

    next();
  };
}

export function registerKvV2Routes(app: Express, redis: Redis, hmacAuthMiddleware: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  const kv = new KvService(redis);
  const limits = kvLimitsMiddleware(redis);

  app.post("/kv/get", hmacAuthMiddleware, limits, async (req, res) => {
    const clientId = requireClientIdentity(req, res);
    if (!clientId) return;

    const key = req.body?.key;
    if (!key) {
      res.status(400).json({ error: "key required" });
      return;
    }

    const value = await kv.get(clientId, String(key));
    res.json({ key, value });
  });

  app.post("/kv/set", hmacAuthMiddleware, limits, async (req, res) => {
    const clientId = requireClientIdentity(req, res);
    if (!clientId) return;

    const key = req.body?.key;
    const value = req.body?.value;
    const ttl = req.body?.ttl;
    if (!key || value === undefined) {
      res.status(400).json({ error: "key and value required" });
      return;
    }

    await kv.set(clientId, String(key), value, ttl ? Number(ttl) : undefined);
    res.json({ key, ok: true });
  });

  app.post("/kv/del", hmacAuthMiddleware, limits, async (req, res) => {
    const clientId = requireClientIdentity(req, res);
    if (!clientId) return;

    const key = req.body?.key;
    if (!key) {
      res.status(400).json({ error: "key required" });
      return;
    }

    const deleted = await kv.del(clientId, String(key));
    res.json({ deleted: deleted > 0 });
  });

  app.post("/kv/incr", hmacAuthMiddleware, limits, async (req, res) => {
    const clientId = requireClientIdentity(req, res);
    if (!clientId) return;

    const key = req.body?.key;
    const byRaw = req.body?.by ?? 1;
    const by = Number(byRaw);
    if (!key || !Number.isInteger(by)) {
      res.status(400).json({ error: "key required and by must be integer" });
      return;
    }

    const value = await kv.incr(clientId, String(key), by);
    res.json({ key, value });
  });

  app.post("/kv/ttl", hmacAuthMiddleware, limits, async (req, res) => {
    const clientId = requireClientIdentity(req, res);
    if (!clientId) return;

    const key = req.body?.key;
    if (!key) {
      res.status(400).json({ error: "key required" });
      return;
    }

    const ttl = await kv.ttl(clientId, String(key));
    res.json({ key, ttl });
  });
}

