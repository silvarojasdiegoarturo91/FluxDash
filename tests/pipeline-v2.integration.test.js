require("ts-node/register/transpile-only");

const test = require("node:test");
const assert = require("node:assert/strict");
const Redis = require("ioredis");
const { executeNamespacedPipeline } = require("../src/pipeline-v2");
const { tenantKey } = require("../src/kv-v2");

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";

let redis;
let redisReady = false;

const limits = {
  maxCommands: 16,
  maxArgsPerCommand: 12,
  maxArgLength: 1024,
  timeoutMs: 2000,
};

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

test("pipeline executes whitelisted namespaced commands", async (t) => {
  if (!redisReady) {
    t.skip("Redis no disponible para integración");
    return;
  }

  const clientId = `it-pipeline-${Date.now()}`;
  const whitelist = new Set(["SET", "GET", "INCRBY"]);

  const response = await executeNamespacedPipeline(
    redis,
    clientId,
    [
      ["SET", "counter", "1"],
      ["INCRBY", "counter", 3],
      ["GET", "counter"],
    ],
    limits,
    whitelist
  );

  assert.equal(response.ok, true);
  assert.equal(response.result.length, 3);
  assert.equal(response.result[2].result, "4");
  assert.equal(await redis.get(tenantKey(clientId, "counter")), "4");
});

test("pipeline rejects commands outside whitelist", async (t) => {
  if (!redisReady) {
    t.skip("Redis no disponible para integración");
    return;
  }

  const clientId = `it-pipeline-reject-${Date.now()}`;
  const whitelist = new Set(["GET"]);
  const response = await executeNamespacedPipeline(redis, clientId, [["SET", "foo", "bar"]], limits, whitelist);

  assert.equal(response.ok, false);
  assert.match(response.error || "", /not allowed/i);
});

test("pipeline enforces max command count", async (t) => {
  if (!redisReady) {
    t.skip("Redis no disponible para integración");
    return;
  }

  const clientId = `it-pipeline-limit-${Date.now()}`;
  const whitelist = new Set(["GET"]);
  const response = await executeNamespacedPipeline(
    redis,
    clientId,
    Array.from({ length: 20 }, () => ["GET", "foo"]),
    limits,
    whitelist
  );

  assert.equal(response.ok, false);
  assert.match(response.error || "", /too many commands/i);
});
