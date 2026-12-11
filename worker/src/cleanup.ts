import fs from "node:fs";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { loadSettings, type WorkerSettings } from "./config.js";

export interface CleanupSummary {
  deletedBucketFiles: string[];
  deletedTmpPaths: string[];
}

export async function deleteCompletedLectureBucketFile(
  supabase: SupabaseClient,
  bucket: string,
  lecture: {
    id: string;
    storage_path?: string | null;
    media_path?: string | null;
    media_deleted_at?: string | null;
  }
): Promise<string | null> {
  const bucketPath = lecture.storage_path || lecture.media_path;
  if (!bucketPath || lecture.media_deleted_at) {
    return null;
  }

  const { error: rmErr } = await supabase.storage.from(bucket).remove([bucketPath]);
  if (rmErr) {
    console.warn(`[Cleanup] Failed removing '${bucketPath}' from bucket '${bucket}': ${rmErr.message}`);
    return null;
  }

  const { error: updErr } = await supabase
    .from("lectures")
    .update({ media_deleted_at: new Date().toISOString() })
    .eq("id", lecture.id);
  if (updErr) {
    // Ignore if migration 002 has not been applied yet
    console.warn(`[Cleanup] Note updating media_deleted_at for ${lecture.id}: ${updErr.message}`);
  }

  return bucketPath;
}

export function deleteOldTmpFiles(
  rootDirs: string[],
  maxAgeDays = 7,
  nowMs = Date.now()
): string[] {
  const cutoffMs = nowMs - maxAgeDays * 24 * 60 * 60 * 1000;
  const deleted: string[] = [];
  const visited = new Set<string>();

  function walk(dir: string, isRoot: boolean): boolean {
    if (!fs.existsSync(dir)) return true;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    let allEmpty = true;

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const subEmpty = walk(fullPath, false);
        if (subEmpty) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          deleted.push(fullPath);
        } else {
          allEmpty = false;
        }
      } else {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs) {
          fs.rmSync(fullPath, { force: true });
          deleted.push(fullPath);
        } else {
          allEmpty = false;
        }
      }
    }

    return !isRoot && allEmpty;
  }

  for (const dir of rootDirs) {
    const resolved = path.resolve(dir);
    if (visited.has(resolved)) continue;
    visited.add(resolved);
    walk(resolved, true);
  }

  return deleted;
}

export async function cleanupCompletedMediaAndTmp(
  supabase: SupabaseClient,
  settings: WorkerSettings,
  options?: { maxTmpAgeDays?: number; nowMs?: number; extraTmpDirs?: string[] }
): Promise<CleanupSummary> {
  const deletedBucketFiles: string[] = [];

  const { data: jobs, error: jobsErr } = await supabase
    .from("jobs")
    .select("id, lecture_id, status");

  if (jobsErr) {
    throw new Error(`Failed querying jobs for cleanup: ${jobsErr.message}`);
  }

  const statusesByLecture = new Map<string, string[]>();
  for (const row of (jobs ?? []) as Array<{ lecture_id: string; status: string }>) {
    const list = statusesByLecture.get(row.lecture_id) ?? [];
    list.push(row.status);
    statusesByLecture.set(row.lecture_id, list);
  }

  // Only delete bucket files when all jobs for a lecture are completed (never for failed/queued/running/waiting_quota)
  const completedLectureIds = [...statusesByLecture.entries()]
    .filter(([, statuses]) => statuses.length > 0 && statuses.every((s) => s === "completed"))
    .map(([lectureId]) => lectureId);

  if (completedLectureIds.length > 0) {
    const { data: lectures, error: lecErr } = await supabase
      .from("lectures")
      .select("id, storage_path, media_path, media_deleted_at")
      .in("id", completedLectureIds);

    if (lecErr) {
      throw new Error(`Failed querying lectures for cleanup: ${lecErr.message}`);
    }

    for (const lec of (lectures ?? []) as Array<{
      id: string;
      storage_path?: string | null;
      media_path?: string | null;
      media_deleted_at?: string | null;
    }>) {
      const removed = await deleteCompletedLectureBucketFile(
        supabase,
        settings.supabaseBucket,
        lec
      );
      if (removed) deletedBucketFiles.push(removed);
    }
  }

  const tmpDirs = [
    settings.workDir,
    path.resolve(settings.workDir, ".."),
    ...(options?.extraTmpDirs ?? []),
  ];
  const deletedTmpPaths = deleteOldTmpFiles(
    tmpDirs,
    options?.maxTmpAgeDays ?? 7,
    options?.nowMs ?? Date.now()
  );

  return { deletedBucketFiles, deletedTmpPaths };
}

async function main(): Promise<void> {
  const settings = loadSettings();
  if (!settings.supabaseUrl || !settings.supabaseServiceRoleKey) {
    console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in .env to run cleanup.");
    process.exit(1);
  }
  const supabase = createClient(settings.supabaseUrl, settings.supabaseServiceRoleKey, {
    auth: { persistSession: false },
  });
  const summary = await cleanupCompletedMediaAndTmp(supabase, settings);
  console.log(
    `Cleanup complete: removed ${summary.deletedBucketFiles.length} bucket file(s) and ${summary.deletedTmpPaths.length} old tmp item(s).`
  );
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]).endsWith("cleanup.ts");
if (isEntrypoint) {
  main().catch((err) => {
    console.error("Cleanup error:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
