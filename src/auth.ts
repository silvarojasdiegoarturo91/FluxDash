import crypto from "crypto";
import { Request, Response, NextFunction } from "express";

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

declare global {
  namespace Express {
    interface Request {
      apiKey?: string;
      isSuperAdmin?: boolean;
    }
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function hmac(secret: string, msg: string): string {
  return crypto.createHmac("sha256", secret).update(msg).digest("hex");
}

function hashPassword(password: string, salt: string): string {
  return crypto.pbkdf2Sync(password, salt, 100000, 64, "sha512").toString("hex");
}

export function generateSalt(): string {
  return crypto.randomBytes(16).toString("hex");
}

export { hmac, hashPassword };

export function superAdminAuth(superAdmin: SuperAdmin) {
  return (req: Request, res: Response, next: NextFunction) => {
    const username = req.headers["x-admin-user"] as string;
    const password = req.headers["x-admin-pass"] as string;

    if (!username || !password) {
      return res.status(401).json({ error: "Missing admin credentials" });
    }

    if (username !== superAdmin.username) {
      return res.status(401).json({ error: "Invalid admin username" });
    }

    const salt = superAdmin.passwordHash.split("$")[0];
    const hash = hashPassword(password, salt);
    const fullHash = `${salt}$${hash}`;

    if (!timingSafeEqual(fullHash, superAdmin.passwordHash)) {
      return res.status(401).json({ error: "Invalid admin password" });
    }

    req.isSuperAdmin = true;
    next();
  };
}

export function clientAuth(clients: Map<string, Client>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const apiKey = req.headers["x-api-key"] as string;
    const ts = req.headers["x-ts"] as string;
    const sig = req.headers["x-signature"] as string;

    if (!apiKey || !ts || !sig) {
      return res.status(401).json({ error: "Missing auth headers" });
    }

    const client = clients.get(apiKey);
    if (!client || !client.active) {
      return res.status(401).json({ error: "Invalid or inactive api key" });
    }

    const now = Date.now();
    const t = Number(ts);
    if (!Number.isFinite(t) || Math.abs(now - t) > 60_000) {
      return res.status(401).json({ error: "Timestamp expired" });
    }

    const body = req.body && Object.keys(req.body).length > 0 ? JSON.stringify(req.body) : "";
    const payload = `${ts}.${body}`;
    const expected = hmac(client.apiSecret, payload);

    if (!timingSafeEqual(expected, sig)) {
      return res.status(401).json({ error: "Bad signature" });
    }

    req.apiKey = apiKey;
    next();
  };
}
