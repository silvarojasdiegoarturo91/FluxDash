import crypto from "node:crypto";
import { NextFunction, Request, Response } from "express";
import { ApiKeyStore } from "./apikey-store";

export interface HmacAuthOptions {
  maxSkewMs?: number;
}

declare global {
  namespace Express {
    interface Request {
      clientId?: string;
      authApiKey?: string;
      authRateLimitPerMin?: number;
      authQuotaPerDay?: number;
    }
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function sign(secret: string, ts: string, body: unknown): string {
  const bodyString = body && typeof body === "object" && Object.keys(body as object).length > 0 ? JSON.stringify(body) : "";
  const payload = `${ts}.${bodyString}`;
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

export function createHmacAuthMiddleware(store: ApiKeyStore, options: HmacAuthOptions = {}) {
  const maxSkewMs = options.maxSkewMs ?? Number(process.env.HMAC_MAX_SKEW_MS || "60000");
  const defaultRateLimitPerMin = Number(process.env.HMAC_DEFAULT_RATE_LIMIT_PER_MIN || "120");
  const defaultQuotaPerDay = Number(process.env.HMAC_DEFAULT_QUOTA_PER_DAY || "10000");

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const apiKey = req.headers["x-api-key"] as string | undefined;
    const ts = req.headers["x-ts"] as string | undefined;
    const signature = req.headers["x-signature"] as string | undefined;

    if (!apiKey || !ts || !signature) {
      res.status(401).json({ error: "Missing auth headers" });
      return;
    }

    const timestamp = Number(ts);
    if (!Number.isFinite(timestamp)) {
      res.status(401).json({ error: "Invalid timestamp" });
      return;
    }

    if (Math.abs(Date.now() - timestamp) > maxSkewMs) {
      res.status(401).json({ error: "Timestamp expired" });
      return;
    }

    const record = await store.findByApiKey(apiKey);
    if (!record || !record.active) {
      res.status(401).json({ error: "Invalid or inactive api key" });
      return;
    }

    const expected = sign(record.apiSecret, ts, req.body);
    if (!timingSafeEqual(expected, signature)) {
      res.status(401).json({ error: "Bad signature" });
      return;
    }

    req.clientId = record.clientId;
    req.authApiKey = record.apiKey;
    req.authRateLimitPerMin = record.rateLimitPerMin ?? defaultRateLimitPerMin;
    req.authQuotaPerDay = record.quotaPerDay ?? defaultQuotaPerDay;
    next();
  };
}
