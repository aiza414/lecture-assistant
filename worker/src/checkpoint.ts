import fs from "node:fs";
import path from "node:path";

export interface CheckpointAdapter {
  readonly runDir: string;
  loadJson<T>(key: string): Promise<T | null>;
  saveJson<T>(key: string, data: T): Promise<void>;
  loadText(key: string): Promise<string | null>;
  saveText(key: string, content: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

/**
 * File-based checkpoint store under `tmp/runs/<runId>` so CLI and failed runs can resume cleanly.
 */
export class FileCheckpointStore implements CheckpointAdapter {
  public readonly runDir: string;

  constructor(runDir: string) {
    this.runDir = path.resolve(runDir);
    fs.mkdirSync(this.runDir, { recursive: true });
  }

  private resolveKey(key: string): string {
    const cleaned = key.replace(/^\/+/, "");
    return path.join(this.runDir, cleaned);
  }

  async exists(key: string): Promise<boolean> {
    return fs.existsSync(this.resolveKey(key));
  }

  async loadJson<T>(key: string): Promise<T | null> {
    const filePath = this.resolveKey(key);
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async saveJson<T>(key: string, data: T): Promise<void> {
    const filePath = this.resolveKey(key);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tmpPath, filePath);
  }

  async loadText(key: string): Promise<string | null> {
    const filePath = this.resolveKey(key);
    if (!fs.existsSync(filePath)) return null;
    try {
      return fs.readFileSync(filePath, "utf-8");
    } catch {
      return null;
    }
  }

  async saveText(key: string, content: string): Promise<void> {
    const filePath = this.resolveKey(key);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, content, "utf-8");
    fs.renameSync(tmpPath, filePath);
  }
}
