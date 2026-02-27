import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import Redis from "ioredis";
import { v4 as uuidv4 } from "uuid";
import crypto from "crypto";
import path from "node:path";
import { clientAuth, superAdminAuth, generateSalt, hashPassword, hmac } from "./auth";
import { RateLimiter } from "./ratelimit";
import { createBearerTokenAuthMiddleware, registerUpstashLikeRoutes } from "./upstash";
import { FileApiKeyStore } from "./apikey-store";
import { createObservability } from "./observability";

const app = express();
app.disable("x-powered-by");

const observability = createObservability();
const bodyLimit = process.env.HTTP_BODY_LIMIT || "256kb";
const requestTimeoutMs = Number(process.env.HTTP_REQUEST_TIMEOUT_MS || "5000");

app.use(observability.requestContextMiddleware);
app.use(observability.requestLoggingMiddleware);
app.use(express.json({ limit: bodyLimit }));
app.use((req, res, next) => {
  req.setTimeout(requestTimeoutMs);
  res.setTimeout(requestTimeoutMs, () => {
    if (!res.headersSent) {
      res.status(408).json({ error: "Request timeout" });
    }
  });
  next();
});

const redisUrl = process.env.REDIS_URL || process.env.UPSTASH_REDIS_URL || "redis://localhost:6379";
const redis = new Redis(redisUrl);
const apiKeysStorePath = process.env.API_KEYS_STORE_PATH || path.join(process.cwd(), "data", "api-keys.json");
const apiKeyStore = new FileApiKeyStore(apiKeysStorePath);
const bearerAuthMiddleware = createBearerTokenAuthMiddleware(apiKeyStore);

redis.on("error", (err) => {
  console.error(`[redis] ${err.message}`);
});

interface Client {
  id: string;
  apiKey: string;
  apiSecret: string;
  name: string;
  quota: number;
  rateLimit: number;
  active: boolean;
  createdAt: number;
}

interface SuperAdmin {
  id: string;
  username: string;
  passwordHash: string;
}

const clients = new Map<string, Client>();

const ADMIN_USERNAME = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASS || "admin123";
const salt = generateSalt();
const adminPasswordHash = `${salt}$${hashPassword(ADMIN_PASSWORD, salt)}`;

const superAdmin: SuperAdmin = {
  id: uuidv4(),
  username: ADMIN_USERNAME,
  passwordHash: adminPasswordHash,
};

const WINDOW_MS = 60 * 1000;

const rateLimiters = new Map<string, RateLimiter>();

function getOrCreateRateLimiter(client: Client): RateLimiter {
  if (!rateLimiters.has(client.apiKey)) {
    rateLimiters.set(
      client.apiKey,
      new RateLimiter({
        redis,
        windowMs: WINDOW_MS,
        maxRequests: client.rateLimit,
      })
    );
  }
  return rateLimiters.get(client.apiKey)!;
}

async function loadClientsFromRedis() {
  const keys = await redis.keys("client:*");
  for (const key of keys) {
    const data = await redis.get(key);
    if (data) {
      const client: Client = JSON.parse(data);
      clients.set(client.apiKey, client);
      rateLimiters.set(
        client.apiKey,
        new RateLimiter({
          redis,
          windowMs: WINDOW_MS,
          maxRequests: client.rateLimit,
        })
      );
    }
  }
}

async function initApiKeyStore() {
  await apiKeyStore.init();

  const restClientId = process.env.UPSTASH_REDIS_REST_CLIENT_ID || "upstash-client";
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.UPSTASH_REST_TOKEN;
  const restReadOnlyToken = process.env.UPSTASH_REDIS_REST_READONLY_TOKEN || process.env.UPSTASH_READONLY_TOKEN;

  if (restToken) {
    await apiKeyStore.seedIfMissing({
      id: `rest:${restClientId}:full`,
      clientId: restClientId,
      apiKey: restToken,
      apiSecret: "rest-token",
      tokenRole: "full",
      active: true,
    });
  }

  if (restReadOnlyToken) {
    await apiKeyStore.seedIfMissing({
      id: `rest:${restClientId}:readonly`,
      clientId: restClientId,
      apiKey: restReadOnlyToken,
      apiSecret: "rest-token-ro",
      tokenRole: "readonly",
      active: true,
    });
  }

  const seedApiKey = process.env.HMAC_DEV_API_KEY;
  const seedApiSecret = process.env.HMAC_DEV_API_SECRET;
  const seedClientId = process.env.HMAC_DEV_CLIENT_ID || "dev-client";
  const seedRateLimit = Number(process.env.HMAC_DEFAULT_RATE_LIMIT_PER_MIN || "120");
  const seedQuota = Number(process.env.HMAC_DEFAULT_QUOTA_PER_DAY || "10000");

  if (seedApiKey && seedApiSecret) {
    await apiKeyStore.seedIfMissing({
      id: `seed:${seedClientId}`,
      clientId: seedClientId,
      apiKey: seedApiKey,
      apiSecret: seedApiSecret,
      rateLimitPerMin: seedRateLimit,
      quotaPerDay: seedQuota,
      active: true,
    });
  }
}

function namespace(apiKey: string, key: string): string {
  return `tenant:${apiKey}:${key}`;
}

function rateLimitMiddleware(clients: Map<string, Client>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const apiKey = req.apiKey;
    if (!apiKey) return res.status(401).json({ error: "Missing api key" });

    const client = clients.get(apiKey);
    if (!client) return res.status(401).json({ error: "Client not found" });

    const limiter = getOrCreateRateLimiter(client);
    const result = await limiter.isAllowed(apiKey);

    res.setHeader("X-RateLimit-Limit", client.rateLimit.toString());
    res.setHeader("X-RateLimit-Remaining", result.remaining.toString());
    res.setHeader("X-RateLimit-Reset", result.resetAt.toString());

    if (!result.allowed) {
      return res.status(429).json({
        error: "Rate limit exceeded",
        retryAfter: Math.ceil((result.resetAt - Date.now()) / 1000),
      });
    }

    next();
  };
}

app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: Date.now() });
});

app.get("/metrics", (_req, res) => {
  res.setHeader("Content-Type", "text/plain; version=0.0.4");
  res.send(observability.metrics.toPrometheus());
});

app.get("/me", bearerAuthMiddleware, (req, res) => {
  res.json({
    clientId: req.clientId,
    apiKey: req.authApiKey,
    role: req.tokenRole,
  });
});

app.get("/admin/info", superAdminAuth(superAdmin), (_req, res) => {
  res.json({
    username: superAdmin.username,
    clientsCount: clients.size,
    redisConnected: redis.status === "ready",
  });
});

app.post("/admin/clients", superAdminAuth(superAdmin), async (req, res) => {
  const { name, quota = 10000, rateLimit = 100 } = req.body;
  if (!name) return res.status(400).json({ error: "name required" });

  const id = uuidv4();
  const apiKey = `fd_${uuidv4().replace(/-/g, "").substring(0, 24)}`;
  const apiSecret = crypto.randomBytes(32).toString("hex");

  const client: Client = {
    id,
    apiKey,
    apiSecret,
    name,
    quota,
    rateLimit,
    active: true,
    createdAt: Date.now(),
  };

  clients.set(apiKey, client);
  await redis.set(`client:${apiKey}`, JSON.stringify(client), "EX", 86400 * 30);

  rateLimiters.set(
    apiKey,
    new RateLimiter({
      redis,
      windowMs: WINDOW_MS,
      maxRequests: rateLimit,
    })
  );

  res.json({
    id: client.id,
    apiKey: client.apiKey,
    apiSecret: client.apiSecret,
    name: client.name,
    quota: client.quota,
    rateLimit: client.rateLimit,
    active: client.active,
  });
});

app.get("/admin/clients", superAdminAuth(superAdmin), async (_req, res) => {
  const keys = await redis.keys("client:*");
  const allClients: Client[] = [];
  for (const key of keys) {
    const data = await redis.get(key);
    if (data) {
      const client = JSON.parse(data);
      const limiter = rateLimiters.get(client.apiKey);
      if (limiter) {
        const stats = await limiter.getStats(client.apiKey);
        client.rateLimitStats = stats;
      }
      allClients.push(client);
    }
  }
  res.json(allClients);
});

app.get("/admin/clients/:apiKey", superAdminAuth(superAdmin), async (req, res) => {
  const apiKey = req.params.apiKey as string;
  const data = await redis.get(`client:${apiKey}`);
  if (!data) return res.status(404).json({ error: "Client not found" });

  const client = JSON.parse(data);
  const limiter = rateLimiters.get(apiKey);
  if (limiter) {
    const stats = await limiter.getStats(apiKey);
    client.rateLimitStats = stats;
  }

  res.json(client);
});

app.put("/admin/clients/:apiKey", superAdminAuth(superAdmin), async (req, res) => {
  const apiKey = req.params.apiKey as string;
  const { name, quota, rateLimit, active } = req.body;

  const data = await redis.get(`client:${apiKey}`);
  if (!data) return res.status(404).json({ error: "Client not found" });

  const client: Client = JSON.parse(data);

  if (name !== undefined) client.name = name;
  if (quota !== undefined) client.quota = quota;
  if (rateLimit !== undefined) {
    client.rateLimit = rateLimit;
    const limiter = rateLimiters.get(apiKey);
    if (limiter) {
      rateLimiters.set(
        apiKey,
        new RateLimiter({
          redis,
          windowMs: WINDOW_MS,
          maxRequests: rateLimit,
        })
      );
    }
  }
  if (active !== undefined) client.active = active;

  clients.set(apiKey, client);
  await redis.set(`client:${apiKey}`, JSON.stringify(client), "EX", 86400 * 30);

  res.json(client);
});

app.delete("/admin/clients/:apiKey", superAdminAuth(superAdmin), async (req, res) => {
  const apiKey = req.params.apiKey as string;

  const exists = await redis.exists(`client:${apiKey}`);
  if (!exists) return res.status(404).json({ error: "Client not found" });

  await redis.del(`client:${apiKey}`);
  clients.delete(apiKey);
  rateLimiters.delete(apiKey);

  res.json({ deleted: true });
});

app.post("/admin/clients/:apiKey/rotate-secret", superAdminAuth(superAdmin), async (req, res) => {
  const apiKey = req.params.apiKey as string;

  const data = await redis.get(`client:${apiKey}`);
  if (!data) return res.status(404).json({ error: "Client not found" });

  const client: Client = JSON.parse(data);
  client.apiSecret = crypto.randomBytes(32).toString("hex");

  clients.set(apiKey, client);
  await redis.set(`client:${apiKey}`, JSON.stringify(client), "EX", 86400 * 30);

  res.json({ apiKey: client.apiKey, apiSecret: client.apiSecret });
});

app.post("/admin/clients/:apiKey/reset-rate-limit", superAdminAuth(superAdmin), async (req, res) => {
  const apiKey = req.params.apiKey as string;

  const limiter = rateLimiters.get(apiKey);
  if (!limiter) return res.status(404).json({ error: "Client not found" });

  await limiter.reset(apiKey);
  res.json({ reset: true });
});

app.post("/admin/clients/:apiKey/revoke", superAdminAuth(superAdmin), async (req, res) => {
  const apiKey = req.params.apiKey as string;

  const data = await redis.get(`client:${apiKey}`);
  if (!data) return res.status(404).json({ error: "Client not found" });

  const client: Client = JSON.parse(data);
  client.active = false;

  clients.set(apiKey, client);
  await redis.set(`client:${apiKey}`, JSON.stringify(client), "EX", 86400 * 30);

  res.json({ apiKey, active: false });
});

app.post("/admin/clients/:apiKey/activate", superAdminAuth(superAdmin), async (req, res) => {
  const apiKey = req.params.apiKey as string;

  const data = await redis.get(`client:${apiKey}`);
  if (!data) return res.status(404).json({ error: "Client not found" });

  const client: Client = JSON.parse(data);
  client.active = true;

  clients.set(apiKey, client);
  await redis.set(`client:${apiKey}`, JSON.stringify(client), "EX", 86400 * 30);

  res.json({ apiKey, active: true });
});

const clientAuthMiddleware = clientAuth(clients);

app.post("/kv/get", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key } = req.body;
  if (!key) return res.status(400).json({ error: "key required" });

  const value = await redis.get(namespace(req.apiKey!, key));
  res.json({ key, value });
});

app.post("/kv/set", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key, value, ttl } = req.body;
  if (!key || value === undefined) {
    return res.status(400).json({ error: "key and value required" });
  }

  const fullKey = namespace(req.apiKey!, key);
  if (ttl) {
    await redis.set(fullKey, String(value), "EX", ttl);
  } else {
    await redis.set(fullKey, String(value));
  }

  res.json({ key, ok: true });
});

app.post("/kv/del", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key } = req.body;
  if (!key) return res.status(400).json({ error: "key required" });

  const n = await redis.del(namespace(req.apiKey!, key));
  res.json({ deleted: n > 0 });
});

app.post("/kv/incr", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key, by = 1 } = req.body;
  if (!key) return res.status(400).json({ error: "key required" });

  const fullKey = namespace(req.apiKey!, key);
  const value = await redis.incrby(fullKey, by);
  res.json({ key, value });
});

app.post("/kv/expire", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key, ttl } = req.body;
  if (!key || !ttl) return res.status(400).json({ error: "key and ttl required" });

  const fullKey = namespace(req.apiKey!, key);
  const result = await redis.expire(fullKey, ttl);
  res.json({ key, expired: result === 1 });
});

app.post("/kv/ttl", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key } = req.body;
  if (!key) return res.status(400).json({ error: "key required" });

  const fullKey = namespace(req.apiKey!, key);
  const ttl = await redis.ttl(fullKey);
  res.json({ key, ttl });
});

app.post("/kv/keys", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { pattern = "*" } = req.body;
  const fullPattern = namespace(req.apiKey!, pattern);
  const keys = await redis.keys(fullPattern);
  const strippedKeys = keys.map((k) => k.replace(`tenant:${req.apiKey}:`, ""));
  res.json({ keys: strippedKeys });
});

app.post("/kv/hash/set", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key, field, value } = req.body;
  if (!key || !field || value === undefined) {
    return res.status(400).json({ error: "key, field and value required" });
  }

  const fullKey = namespace(req.apiKey!, key);
  await redis.hset(fullKey, field, String(value));
  res.json({ key, field, ok: true });
});

app.post("/kv/hash/get", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key, field } = req.body;
  if (!key || !field) return res.status(400).json({ error: "key and field required" });

  const fullKey = namespace(req.apiKey!, key);
  const value = await redis.hget(fullKey, field);
  res.json({ key, field, value });
});

app.post("/kv/list/push", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key, value } = req.body;
  if (!key || value === undefined) {
    return res.status(400).json({ error: "key and value required" });
  }

  const fullKey = namespace(req.apiKey!, key);
  const len = await redis.rpush(fullKey, String(value));
  res.json({ key, length: len });
});

app.post("/kv/list/range", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key, start = 0, stop = -1 } = req.body;
  if (!key) return res.status(400).json({ error: "key required" });

  const fullKey = namespace(req.apiKey!, key);
  const values = await redis.lrange(fullKey, start, stop);
  res.json({ key, values });
});

app.post("/kv/set/add", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key, member } = req.body;
  if (!key || member === undefined) {
    return res.status(400).json({ error: "key and member required" });
  }

  const fullKey = namespace(req.apiKey!, key);
  const added = await redis.sadd(fullKey, String(member));
  res.json({ key, member, added: added > 0 });
});

app.post("/kv/set/members", clientAuthMiddleware, rateLimitMiddleware(clients), async (req, res) => {
  const { key } = req.body;
  if (!key) return res.status(400).json({ error: "key required" });

  const fullKey = namespace(req.apiKey!, key);
  const members = await redis.smembers(fullKey);
  res.json({ key, members });
});

registerUpstashLikeRoutes(app, redis, apiKeyStore);

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  const bodyError = err as { type?: string; message?: string };
  if (bodyError?.type === "entity.too.large") {
    res.status(413).json({ error: "Payload too large" });
    return;
  }
  next(err);
});

app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      requestId: req.requestId,
      message,
    })
  );
  if (!res.headersSent) {
    res.status(500).json({ error: "Internal server error", requestId: req.requestId || null });
  }
});

const PORT = process.env.PORT || 3000;

async function start() {
  await Promise.all([loadClientsFromRedis(), initApiKeyStore()]);
  console.log(`Loaded ${clients.size} clients from Redis`);
  console.log(`API keys store: ${apiKeysStorePath}`);
  app.listen(PORT, () => {
    console.log(`Redis Gateway running on port ${PORT}`);
    console.log(`Super Admin: ${superAdmin.username} / ${process.env.ADMIN_PASS || "admin123"}`);
  });
}

start().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Failed to start server: ${message}`);
  process.exit(1);
});

export { app, redis };
