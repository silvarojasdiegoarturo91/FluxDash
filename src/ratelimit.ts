import Redis from "ioredis";

export interface RateLimiterConfig {
  redis: Redis;
  windowMs: number;
  maxRequests: number;
}

export class RateLimiter {
  private redis: Redis;
  private windowMs: number;
  private maxRequests: number;

  constructor(config: RateLimiterConfig) {
    this.redis = config.redis;
    this.windowMs = config.windowMs;
    this.maxRequests = config.maxRequests;
  }

  async isAllowed(key: string): Promise<{ allowed: boolean; remaining: number; resetAt: number }> {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    const redisKey = `ratelimit:${key}`;

    const multi = this.redis.multi();
    multi.zremrangebyscore(redisKey, 0, windowStart);
    multi.zadd(redisKey, now, `${now}-${Math.random()}`);
    multi.zcard(redisKey);
    multi.pexpire(redisKey, this.windowMs);

    const results = await multi.exec();
    const count = results?.[2]?.[1] as number || 0;

    const remaining = Math.max(0, this.maxRequests - count);
    const allowed = count <= this.maxRequests;
    const resetAt = now + this.windowMs;

    return { allowed, remaining, resetAt };
  }

  async getStats(key: string): Promise<{ used: number; remaining: number; resetAt: number }> {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    const redisKey = `ratelimit:${key}`;

    await this.redis.zremrangebyscore(redisKey, 0, windowStart);
    const count = await this.redis.zcard(redisKey);

    const remaining = Math.max(0, this.maxRequests - count);
    const resetAt = now + this.windowMs;

    return { used: count, remaining, resetAt };
  }

  async reset(key: string): Promise<void> {
    await this.redis.del(`ratelimit:${key}`);
  }
}
