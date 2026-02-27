declare global {
  namespace Express {
    interface Request {
      apiKey?: string;
      isSuperAdmin?: boolean;
      clientId?: string;
      authApiKey?: string;
      authRateLimitPerMin?: number;
      authQuotaPerDay?: number;
      tokenRole?: "full" | "readonly";
    }
  }
}

export {};

