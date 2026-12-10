import type { SupabaseClient } from "@supabase/supabase-js";
import { FileCheckpointStore, type CheckpointAdapter } from "./checkpoint.js";

/**
 * Dual local-disk + Supabase `lecture_checkpoints` store so every step,
 * transcript piece, and chunk note survives worker restarts and resumes cleanly.
 */
export class SupabaseCheckpointStore implements CheckpointAdapter {
  public readonly runDir: string;
  private readonly local: FileCheckpointStore;
  private readonly supabase: SupabaseClient;
  private readonly lectureId: string;

  constructor(supabase: SupabaseClient, lectureId: string, runDir: string) {
    this.supabase = supabase;
    this.lectureId = lectureId;
    this.local = new FileCheckpointStore(runDir);
    this.runDir = this.local.runDir;
  }

  async exists(key: string): Promise<boolean> {
    if (await this.local.exists(key)) return true;
    const { data, error } = await this.supabase
      .from("lecture_checkpoints")
      .select("ckpt_key")
      .eq("lecture_id", this.lectureId)
      .eq("ckpt_key", key)
      .maybeSingle();
    return !error && Boolean(data);
  }

  async loadJson<T>(key: string): Promise<T | null> {
    const localVal = await this.local.loadJson<T>(key);
    if (localVal !== null) return localVal;

    const { data, error } = await this.supabase
      .from("lecture_checkpoints")
      .select("payload")
      .eq("lecture_id", this.lectureId)
      .eq("ckpt_key", key)
      .maybeSingle();

    if (error || !data || data.payload === null || data.payload === undefined) {
      return null;
    }

    const payload = data.payload as T;
    await this.local.saveJson(key, payload);
    return payload;
  }

  async saveJson<T>(key: string, data: T): Promise<void> {
    await this.local.saveJson(key, data);
    const { error } = await this.supabase.from("lecture_checkpoints").upsert(
      {
        lecture_id: this.lectureId,
        ckpt_key: key,
        payload: data as unknown as Record<string, unknown>,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "lecture_id,ckpt_key" }
    );
    if (error) {
      console.warn(`[Checkpoint] Supabase upsert warning for '${key}': ${error.message}`);
    }
  }

  async loadText(key: string): Promise<string | null> {
    const localVal = await this.local.loadText(key);
    if (localVal !== null) return localVal;

    const wrapped = await this.loadJson<{ text?: string }>(key);
    if (wrapped && typeof wrapped.text === "string") {
      await this.local.saveText(key, wrapped.text);
      return wrapped.text;
    }
    return null;
  }

  async saveText(key: string, content: string): Promise<void> {
    await this.local.saveText(key, content);
    const { error } = await this.supabase.from("lecture_checkpoints").upsert(
      {
        lecture_id: this.lectureId,
        ckpt_key: key,
        payload: { text: content },
        updated_at: new Date().toISOString(),
      },
      { onConflict: "lecture_id,ckpt_key" }
    );
    if (error) {
      console.warn(`[Checkpoint] Supabase text upsert warning for '${key}': ${error.message}`);
    }
  }
}
