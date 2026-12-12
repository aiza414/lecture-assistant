import fs from "node:fs";
import path from "node:path";
import { config as loadDotenv } from "dotenv";

function findRepoRoot(): string {
  const candidates = [process.env.INIT_CWD, process.cwd()].filter(Boolean) as string[];
  for (const start of candidates) {
    let dir = path.resolve(start);
    for (let i = 0; i < 4; i++) {
      if (fs.existsSync(path.join(dir, ".env")) || fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "worker"))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return process.cwd();
}

export interface WorkerSettings {
  openrouterApiKey: string;
  openrouterModel: string;
  openrouterFallbackModel: string;
  groqApiKey: string;
  groqLlmModel?: string;
  groqFallbackModel?: string;
  verifyLong?: boolean;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  supabaseBucket: string;
  llmMinIntervalMs: number;
  llmMaxRetries: number;
  maxSpeechPieceSec: number;
  silenceNoiseDb: string;
  silenceMinDurationSec: number;
  longGapThresholdSec: number;
  workDir: string;
  mediaRetention: "delete" | "keep";
  groqHourlyAudioSec: number;
}

let dotenvLoaded = false;

export function loadSettings(envPath?: string): WorkerSettings {
  const repoRoot = findRepoRoot();
  if (!dotenvLoaded) {
    loadDotenv({ path: envPath ?? path.join(repoRoot, ".env"), override: false });
    dotenvLoaded = true;
  }

  return {
    openrouterApiKey: (process.env.OPENROUTER_API_KEY ?? "").trim(),
    openrouterModel: (process.env.OPENROUTER_MODEL ?? "nvidia/nemotron-3-nano-30b-a3b:free").trim(),
    openrouterFallbackModel: (process.env.OPENROUTER_FALLBACK_MODEL ?? "").trim(),
    groqApiKey: (process.env.GROQ_API_KEY ?? "").trim(),
    groqLlmModel:
      (process.env.GROQ_LLM_MODEL ?? "openai/gpt-oss-120b").trim() || "openai/gpt-oss-120b",
    groqFallbackModel: "openai/gpt-oss-20b",
    verifyLong: (process.env.VERIFY_LONG ?? "").trim().toLowerCase() === "true",
    supabaseUrl: (process.env.SUPABASE_URL ?? "").trim(),
    supabaseServiceRoleKey: (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim(),
    supabaseBucket: (process.env.SUPABASE_BUCKET ?? "lectures").trim() || "lectures",
    llmMinIntervalMs: Number(process.env.LLM_MIN_INTERVAL_MS ?? "2500"),
    llmMaxRetries: Number(process.env.LLM_MAX_RETRIES ?? "3"),
    maxSpeechPieceSec: Number(process.env.MAX_SPEECH_PIECE_SEC ?? "30"),
    silenceNoiseDb: (process.env.SILENCE_NOISE_DB ?? "-35dB").trim(),
    silenceMinDurationSec: Number(process.env.SILENCE_MIN_DURATION_SEC ?? "0.7"),
    longGapThresholdSec: Number(process.env.LONG_GAP_THRESHOLD_SEC ?? "20"),
    workDir: path.resolve(repoRoot, process.env.LECTURE_WORK_DIR ?? "tmp/runs"),
    mediaRetention:
      (process.env.MEDIA_RETENTION ?? "delete").trim().toLowerCase() === "keep"
        ? "keep"
        : "delete",
    groqHourlyAudioSec: Number(process.env.GROQ_HOURLY_AUDIO_SEC ?? "7200"),
  };
}
