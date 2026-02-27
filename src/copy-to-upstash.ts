import "dotenv/config";
import Redis from "ioredis";

interface CopyStats {
  scanned: number;
  copied: number;
  skipped: number;
  failed: number;
}

const sourceUrl = process.env.SOURCE_REDIS_URL || process.env.REDIS_URL;
const upstashUrl = process.env.UPSTASH_REDIS_URL;
const pattern = process.env.COPY_PATTERN || "*";
const scanCount = Number(process.env.COPY_SCAN_COUNT || "500");
const dryRun = /^(1|true|yes)$/i.test(process.env.COPY_DRY_RUN || "false");

if (!sourceUrl) {
  console.error("Missing SOURCE_REDIS_URL (or REDIS_URL) in environment.");
  process.exit(1);
}

if (!upstashUrl) {
  console.error("Missing UPSTASH_REDIS_URL in environment.");
  process.exit(1);
}

const source = new Redis(sourceUrl);
const target = new Redis(upstashUrl);

source.on("error", (err) => console.error(`[source redis] ${err.message}`));
target.on("error", (err) => console.error(`[upstash redis] ${err.message}`));

async function applyTtl(key: string, ttlMs: number) {
  if (ttlMs > 0) {
    await target.pexpire(key, ttlMs);
  }
}

async function copyString(key: string) {
  const value = await source.get(key);
  if (value === null) return false;
  await target.set(key, value);
  return true;
}

async function copyHash(key: string) {
  const fields = await source.hgetall(key);
  await target.del(key);
  if (Object.keys(fields).length > 0) {
    await target.hset(key, fields);
  }
  return true;
}

async function copyList(key: string) {
  const values = await source.lrange(key, 0, -1);
  await target.del(key);
  if (values.length > 0) {
    await target.rpush(key, ...values);
  }
  return true;
}

async function copySet(key: string) {
  const members = await source.smembers(key);
  await target.del(key);
  if (members.length > 0) {
    await target.sadd(key, ...members);
  }
  return true;
}

async function copyZSet(key: string) {
  const pairs = await source.zrange(key, 0, -1, "WITHSCORES");
  await target.del(key);
  if (pairs.length === 0) return true;

  const pipeline = target.pipeline();
  for (let i = 0; i < pairs.length; i += 2) {
    const member = pairs[i];
    const score = Number(pairs[i + 1]);
    pipeline.zadd(key, score, member);
  }
  await pipeline.exec();
  return true;
}

async function copyKey(key: string): Promise<"copied" | "skipped" | "failed"> {
  const [type, ttlMsRaw] = await Promise.all([source.type(key), source.pttl(key)]);
  if (type === "none" || ttlMsRaw === -2) return "skipped";

  const ttlMs = ttlMsRaw > 0 ? ttlMsRaw : 0;

  if (dryRun) {
    return "copied";
  }

  try {
    switch (type) {
      case "string":
        await copyString(key);
        break;
      case "hash":
        await copyHash(key);
        break;
      case "list":
        await copyList(key);
        break;
      case "set":
        await copySet(key);
        break;
      case "zset":
        await copyZSet(key);
        break;
      default:
        console.warn(`Skipping unsupported type "${type}" for key "${key}"`);
        return "skipped";
    }

    await applyTtl(key, ttlMs);
    return "copied";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed copying key "${key}": ${message}`);
    return "failed";
  }
}

async function run() {
  const stats: CopyStats = { scanned: 0, copied: 0, skipped: 0, failed: 0 };

  console.log("Starting Redis copy to Upstash");
  console.log(`source=${sourceUrl}`);
  console.log(`target=${upstashUrl}`);
  console.log(`pattern=${pattern} count=${scanCount} dryRun=${dryRun}`);

  let cursor = "0";
  do {
    const [nextCursor, keys] = await source.scan(cursor, "MATCH", pattern, "COUNT", String(scanCount));
    cursor = nextCursor;

    for (const key of keys) {
      stats.scanned += 1;
      const result = await copyKey(key);
      if (result === "copied") stats.copied += 1;
      if (result === "skipped") stats.skipped += 1;
      if (result === "failed") stats.failed += 1;

      if (stats.scanned % 100 === 0) {
        console.log(
          `progress scanned=${stats.scanned} copied=${stats.copied} skipped=${stats.skipped} failed=${stats.failed}`
        );
      }
    }
  } while (cursor !== "0");

  console.log("Copy finished");
  console.log(
    `summary scanned=${stats.scanned} copied=${stats.copied} skipped=${stats.skipped} failed=${stats.failed}`
  );
}

run()
  .catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Copy job failed: ${message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([source.quit(), target.quit()]);
  });
