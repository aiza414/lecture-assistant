import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const LECTURES_BUCKET = "lectures";
export const MAX_BROWSER_UPLOAD_BYTES = 45 * 1024 * 1024;
export const BUCKET_WARN_BYTES = 800 * 1024 * 1024;

export async function estimateBucketUsageBytes(
  supabase: SupabaseClient,
  bucket = LECTURES_BUCKET
): Promise<number> {
  const { data: rootItems, error } = await supabase.storage.from(bucket).list("", { limit: 1000 });
  if (error || !rootItems) return 0;

  let totalBytes = 0;
  for (const item of rootItems) {
    const size = typeof item.metadata?.size === "number" ? item.metadata.size : 0;
    if (size > 0) {
      totalBytes += size;
    } else if (item.id === null && item.name) {
      const { data: subItems } = await supabase.storage.from(bucket).list(item.name, { limit: 1000 });
      for (const sub of subItems ?? []) {
        const subSize = typeof sub.metadata?.size === "number" ? sub.metadata.size : 0;
        totalBytes += subSize;
      }
    }
  }
  return totalBytes;
}

export function isSupabaseConfigured(): boolean {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "";
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ?? "";
  return url.length > 0 && anonKey.length > 0;
}

let browserClient: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient {
  if (browserClient) {
    return browserClient;
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "";
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ?? "";
  if (!url || !anonKey) {
    throw new Error(
      "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY in environment."
    );
  }
  const client = createClient(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
    },
  });
  if (typeof window !== "undefined") {
    browserClient = client;
  }
  return client;
}
