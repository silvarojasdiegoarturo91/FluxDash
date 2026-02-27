require("ts-node/register/transpile-only");

const test = require("node:test");
const assert = require("node:assert/strict");
const Redis = require("ioredis");
const { KvService, checkAndConsumeLimits, tenantKey } = require("../src/kv-v2");

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";

let redis;
let redisReady = false;

test.before(async () => {
  redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: true,
    connectTimeout: 1000,
    retryStrategy: () => null,
  });

  try {
    await Promise.race([
      (async () => {
        await redis.connect();
        await redis.ping();
      })(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("redis connect timeout")), 1500)),
    ]);
    redisReady = true;
  } catch {
    redisReady = false;
  }
});

test.after(async () => {
  if (!redis) return;
  try {
    await Promise.race([
      redis.quit(),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
  } catch {
    redis.disconnect(false);
  }
});

test("kv service stores keys under tenant:{clientId}:{key}", async (t) => {
  if (!redisReady) {
    t.skip("Redis no disponible para integración");
    return;
  }

  const kv = new KvService(redis);
  const clientA = `it-client-a-${Date.now()}`;
  const clientB = `it-client-b-${Date.now()}`;
  const key = "shared";

  await kv.set(clientA, key, "alpha", 30);
  await kv.set(clientB, key, "beta", 30);

  const valueA = await kv.get(clientA, key);
  const valueB = await kv.get(clientB, key);
  const ttlA = await kv.ttl(clientA, key);
  const ttlB = await kv.ttl(clientB, key);

  assert.equal(valueA, "alpha");
  assert.equal(valueB, "beta");
  assert.equal(await redis.exists(tenantKey(clientA, key)), 1);
  assert.equal(await redis.exists(tenantKey(clientB, key)), 1);
  assert.ok(ttlA > 0);
  assert.ok(ttlB > 0);

  const delA = await kv.del(clientA, key);
  const delB = await kv.del(clientB, key);
  assert.equal(delA, 1);
  assert.equal(delB, 1);
});

test("kv service supports incr", async (t) => {
  if (!redisReady) {
    t.skip("Redis no disponible para integración");
    return;
  }

  const kv = new KvService(redis);
  const client = `it-client-incr-${Date.now()}`;
  const key = "counter";

  const v1 = await kv.incr(client, key, 2);
  const v2 = await kv.incr(client, key, 3);

  assert.equal(v1, 2);
  assert.equal(v2, 5);
});

test("rate limiting blocks when per-minute threshold is exceeded", async (t) => {
  if (!redisReady) {
    t.skip("Redis no disponible para integración");
    return;
  }

  const clientId = `it-rate-${Date.now()}`;
  const now = Date.now();

  const r1 = await checkAndConsumeLimits(redis, clientId, 2, 100, now);
  const r2 = await checkAndConsumeLimits(redis, clientId, 2, 100, now + 10);
  const r3 = await checkAndConsumeLimits(redis, clientId, 2, 100, now + 20);

  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);
  assert.equal(r3.reason, "RATE_LIMIT");
});

test("quota blocks when daily threshold is exceeded", async (t) => {
  if (!redisReady) {
    t.skip("Redis no disponible para integración");
    return;
  }

  const clientId = `it-quota-${Date.now()}`;
  const now = Date.now();

  const q1 = await checkAndConsumeLimits(redis, clientId, 100, 2, now);
  const q2 = await checkAndConsumeLimits(redis, clientId, 100, 2, now + 10);
  const q3 = await checkAndConsumeLimits(redis, clientId, 100, 2, now + 20);

  assert.equal(q1.allowed, true);
  assert.equal(q2.allowed, true);
  assert.equal(q3.allowed, false);
  assert.equal(q3.reason, "QUOTA");
});
