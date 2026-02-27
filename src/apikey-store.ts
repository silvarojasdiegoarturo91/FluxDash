import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface ApiKeyRecord {
  id: string;
  clientId: string;
  apiKey: string;
  apiSecret: string;
  tokenRole?: "full" | "readonly";
  rateLimitPerMin?: number;
  quotaPerDay?: number;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

interface ApiKeyStoreFile {
  version: number;
  apiKeys: ApiKeyRecord[];
}

export interface ApiKeyStore {
  findByApiKey(apiKey: string): Promise<ApiKeyRecord | null>;
}

function now(): number {
  return Date.now();
}

export class FileApiKeyStore implements ApiKeyStore {
  private filePath: string;
  private initialized = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    if (this.initialized) return;

    await mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      await readFile(this.filePath, "utf8");
    } catch {
      const initial: ApiKeyStoreFile = { version: 1, apiKeys: [] };
      await writeFile(this.filePath, JSON.stringify(initial, null, 2), "utf8");
    }

    this.initialized = true;
  }

  async findByApiKey(apiKey: string): Promise<ApiKeyRecord | null> {
    await this.init();
    const data = await this.read();
    return data.apiKeys.find((record) => record.apiKey === apiKey) || null;
  }

  async seedIfMissing(record: Omit<ApiKeyRecord, "createdAt" | "updatedAt">): Promise<void> {
    await this.init();
    const data = await this.read();
    const existing = data.apiKeys.find((item) => item.apiKey === record.apiKey);
    if (existing) return;

    const ts = now();
    data.apiKeys.push({
      ...record,
      createdAt: ts,
      updatedAt: ts,
    });

    await this.write(data);
  }

  private async read(): Promise<ApiKeyStoreFile> {
    const content = await readFile(this.filePath, "utf8");
    const parsed = JSON.parse(content) as ApiKeyStoreFile;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.apiKeys)) {
      return { version: 1, apiKeys: [] };
    }
    return parsed;
  }

  private async write(data: ApiKeyStoreFile): Promise<void> {
    await writeFile(this.filePath, JSON.stringify(data, null, 2), "utf8");
  }
}
