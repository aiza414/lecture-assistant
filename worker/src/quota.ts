import fs from "node:fs";
import path from "node:path";

export const DEFAULT_GROQ_HOURLY_AUDIO_SEC = 7200;
export const QUOTA_SAFETY_RATIO = 0.95; // Pause when within 5% of hourly cap
export const ROLLING_HOUR_MS = 60 * 60 * 1000;

export interface QuotaUsageEntry {
  timestampMs: number;
  audioSec: number;
}

export class GroqQuotaTracker {
  public readonly hourlyLimitSec: number;
  public readonly thresholdRatio: number;
  private readonly persistPath?: string;
  private entries: QuotaUsageEntry[] = [];

  constructor(options?: {
    hourlyLimitSec?: number;
    thresholdRatio?: number;
    persistPath?: string;
  }) {
    this.hourlyLimitSec = options?.hourlyLimitSec ?? DEFAULT_GROQ_HOURLY_AUDIO_SEC;
    this.thresholdRatio = options?.thresholdRatio ?? QUOTA_SAFETY_RATIO;
    this.persistPath = options?.persistPath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, "utf-8"));
      if (Array.isArray(raw)) {
        this.entries = raw.filter(
          (e): e is QuotaUsageEntry =>
            typeof e?.timestampMs === "number" && typeof e?.audioSec === "number"
        );
      }
    } catch {
      this.entries = [];
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(this.persistPath, JSON.stringify(this.entries), "utf-8");
    } catch {
      // Non-fatal persistence error
    }
  }

  prune(nowMs = Date.now()): void {
    const cutoff = nowMs - ROLLING_HOUR_MS;
    this.entries = this.entries.filter((e) => e.timestampMs > cutoff);
  }

  usedInWindow(nowMs = Date.now()): number {
    this.prune(nowMs);
    return this.entries.reduce((sum, e) => sum + e.audioSec, 0);
  }

  getSoftLimitSec(): number {
    return this.hourlyLimitSec * this.thresholdRatio;
  }

  /**
   * Returns timestamp (ms) to wait until if sending `nextAudioSec` would reach/exceed
   * 95% of the hourly cap (within 5%). Returns null when safe to send immediately.
   */
  getPauseUntilMs(nextAudioSec: number, nowMs = Date.now()): number | null {
    this.prune(nowMs);
    const softLimit = this.getSoftLimitSec();
    const currentUsed = this.entries.reduce((sum, e) => sum + e.audioSec, 0);
    if (currentUsed + nextAudioSec < softLimit) {
      return null;
    }

    const sorted = [...this.entries].sort((a, b) => a.timestampMs - b.timestampMs);
    let projected = currentUsed;
    for (const entry of sorted) {
      projected -= entry.audioSec;
      if (projected + nextAudioSec < softLimit) {
        return Math.max(nowMs + 1000, entry.timestampMs + ROLLING_HOUR_MS + 1000);
      }
    }
    return sorted.length > 0
      ? Math.max(nowMs + 1000, sorted[sorted.length - 1].timestampMs + ROLLING_HOUR_MS + 1000)
      : nowMs + ROLLING_HOUR_MS;
  }

  getWindowResetWaitMs(nowMs = Date.now()): number {
    this.prune(nowMs);
    if (this.entries.length === 0) return 60_000;
    const oldest = Math.min(...this.entries.map((e) => e.timestampMs));
    return Math.max(1000, oldest + ROLLING_HOUR_MS + 1000 - nowMs);
  }

  recordUsage(audioSec: number, nowMs = Date.now()): void {
    this.prune(nowMs);
    this.entries.push({ timestampMs: nowMs, audioSec: Math.max(0, audioSec) });
    this.saveToDisk();
  }
}

export function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return /429|rate limit/i.test(String(err));
  }
  const obj = err as { status?: unknown; statusCode?: unknown; message?: unknown };
  if (Number(obj.status) === 429 || Number(obj.statusCode) === 429) {
    return true;
  }
  const msg = typeof obj.message === "string" ? obj.message : String(err);
  return /\b429\b|rate[_\s-]?limit|too many requests/i.test(msg);
}

export function parseRetryAfterMs(err: unknown, nowMs = Date.now()): number | null {
  if (!err || typeof err !== "object") return null;
  const headers = (err as { headers?: unknown }).headers;
  if (!headers) return null;

  let rawVal: string | null = null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    rawVal = (headers as { get: (name: string) => string | null }).get("retry-after");
  } else if (typeof headers === "object") {
    const rec = headers as Record<string, unknown>;
    const key = Object.keys(rec).find((k) => k.toLowerCase() === "retry-after");
    if (key && rec[key] !== undefined && rec[key] !== null) {
      rawVal = String(rec[key]);
    }
  }

  if (!rawVal) return null;
  const trimmed = rawVal.trim();
  const numericSec = Number(trimmed);
  if (Number.isFinite(numericSec) && numericSec >= 0) {
    return Math.max(1000, Math.ceil(numericSec * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(1000, parsedDate - nowMs);
  }
  return null;
}

export function formatEtaHHMM(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
