import fs from "node:fs";
import path from "node:path";
import Groq from "groq-sdk";
import {
  formatTimestamp,
  normalizeLanguageHint,
  normalizeScriptPreference,
  type LanguageHint,
  type ScriptPreference,
  type TranscriptSegment,
} from "@lecture-assistant/shared";
import type { AudioPiece, SilenceGap } from "./audio.js";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { WorkerSettings } from "./config.js";
import {
  formatEtaHHMM,
  GroqQuotaTracker,
  isRateLimitError,
  parseRetryAfterMs,
} from "./quota.js";

export const GROQ_PRIMARY_WHISPER_MODEL = "whisper-large-v3";
export const GROQ_FALLBACK_WHISPER_MODEL = "whisper-large-v3-turbo";
export const MAX_WHISPER_PROMPT_CHARS = 800;
export const MAX_WHISPER_PROMPT_TERMS = 60;

export class TranscriptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptionError";
  }
}

export interface RawGroqSegment {
  start: number;
  end: number;
  text: string;
  no_speech_prob?: number;
  avg_logprob?: number;
  compression_ratio?: number;
}

export interface ScriptStats {
  urduChars: number;
  latinChars: number;
  detectedMode: string;
  normalizedMode: string;
}

export interface TranscriptResult {
  segments: TranscriptSegment[];
  fullText: string;
  scriptStats: ScriptStats;
  modelsUsed: string[];
  fallbackUsed: boolean;
  warnings: string[];
  hasMissingVisualCue: boolean;
}

const HALLUCINATION_PATTERNS = [
  /^thank you( very much| so much)?[.!]*$/i,
  /^thanks for watching[.!]*$/i,
  /^please subscribe[.!]*$/i,
  /^subscribe( to our channel)?[.!]*$/i,
  /^like and subscribe[.!]*$/i,
  /^translating\.{0,3}$/i,
  /^subtitles by\b.*$/i,
  /^captioned by\b.*$/i,
  /^amara\.org\b.*$/i,
  /^bye[.!]*$/i,
  /^you$/i,
  /^\.+$/,
  /^(بہت\s+)?شکریہ[۔.!]*$/u,
  /^دیکھنے کا شکریہ[۔.!]*$/u,
  /^(چینل کو\s+)?سبسکرائب کریں[۔.!]*$/u,
  /^لائک اور شیئر کریں[۔.!]*$/u,
  /^ترجمہ[:\s]*.*$/u,
  /^سب ٹائٹلز.*$/u,
];

const VISUAL_MISSING_CUE_RE = /\b(as you can see|look at (this|the board|the screen|slide)|on the board|yahan dekhen|board par|screen par)\b/i;
const NEGATION_RE = /\b(no|not|never|cannot|can't|don't|doesn't|didn't|won't|nahi|nahin|mat|na)\b/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildWhisperPrompt(
  customVocabulary: string[] = [],
  language: LanguageHint = "mixed",
  scriptPreference: ScriptPreference = "mixed"
): string | undefined {
  const normLang = normalizeLanguageHint(language);
  const normScript = normalizeScriptPreference(scriptPreference);
  let prefix: string;

  if (normLang === "en" && normScript === "english") {
    prefix = "Transcribe academic English lecture clearly, preserving technical terms.";
  } else if (normScript === "english") {
    prefix =
      "Transcribe the whole lecture in English letters (Urdu parts in Roman Urdu or translated, keeping technical terms as spoken).";
  } else if (normScript === "urdu") {
    prefix =
      "Transcribe Urdu in Urdu script and keep English technical terms in English letters.";
  } else {
    prefix =
      "Transcribe Urdu words in Urdu script and English words and technical terms in English letters, as spoken.";
  }

  prefix = prefix.trim().slice(0, MAX_WHISPER_PROMPT_CHARS);
  const vocab = customVocabulary
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, MAX_WHISPER_PROMPT_TERMS);

  if (vocab.length === 0) {
    return prefix || undefined;
  }

  const labelPrefix = `${prefix} Key technical terms: `;
  const selectedTerms: string[] = [];
  for (const term of vocab) {
    const candidateTerms = [...selectedTerms, term].join(", ");
    const candidate = `${labelPrefix}${candidateTerms}.`;
    if (candidate.length > MAX_WHISPER_PROMPT_CHARS) {
      break;
    }
    selectedTerms.push(term);
  }

  if (selectedTerms.length === 0) {
    return prefix || undefined;
  }
  return `${labelPrefix}${selectedTerms.join(", ")}.`;
}

export function isInvalidPromptError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return /\binvalid_prompt\b/i.test(String(err));
  }
  const obj = err as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    error?: { code?: unknown; message?: unknown };
  };
  const code = String(obj.code ?? obj.error?.code ?? "").toLowerCase();
  if (code === "invalid_prompt") return true;
  const msg = String(obj.message ?? obj.error?.message ?? err);
  if (/\binvalid_prompt\b/i.test(msg)) return true;
  const status = Number(obj.status ?? obj.statusCode);
  return status === 400 && /\bprompt\b/i.test(msg);
}

export function truncatePromptWholeTerms(prompt: string, maxChars: number): string {
  if (prompt.length <= maxChars) return prompt;
  const marker = " Key technical terms: ";
  const markerIdx = prompt.indexOf(marker);
  if (markerIdx !== -1) {
    const prefix = prompt.slice(0, markerIdx).trim();
    const termsPart = prompt
      .slice(markerIdx + marker.length)
      .replace(/\.$/, "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const labelPrefix = `${prefix}${marker}`;
    const kept: string[] = [];
    for (const term of termsPart) {
      const candidate = `${labelPrefix}${[...kept, term].join(", ")}.`;
      if (candidate.length > maxChars) break;
      kept.push(term);
    }
    if (kept.length > 0) {
      return `${labelPrefix}${kept.join(", ")}.`;
    }
    if (prefix.length <= maxChars) return prefix;
  }
  const sliced = prompt.slice(0, maxChars);
  const lastSpace = sliced.lastIndexOf(" ");
  return (lastSpace > 20 ? sliced.slice(0, lastSpace) : sliced).trim();
}

export function inspectScript(text: string): {
  urduChars: number;
  latinChars: number;
  mode: string;
} {
  let urdu = 0;
  let lat = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x0600 && code <= 0x06ff) ||
      (code >= 0x0750 && code <= 0x077f) ||
      (code >= 0xfb50 && code <= 0xfdff) ||
      (code >= 0xfe70 && code <= 0xfeff)
    ) {
      urdu += 1;
    } else if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
      lat += 1;
    }
  }
  let mode = "english";
  if (urdu > 0 && lat > 0) mode = "mixed";
  else if (urdu > 0) mode = "urdu";
  return { urduChars: urdu, latinChars: lat, mode };
}

export function normalizeTextWhitespace(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:?!])/g, "$1")
    .trim();
}

/**
 * Filter out Whisper quality anomalies:
 * no_speech_prob > 0.6, avg_logprob < -1.0, or compression_ratio > 2.4.
 */
export function shouldDropWhisperSegment(seg: RawGroqSegment): boolean {
  if (typeof seg.no_speech_prob === "number" && seg.no_speech_prob > 0.6) return true;
  if (typeof seg.avg_logprob === "number" && seg.avg_logprob < -1.0) return true;
  if (typeof seg.compression_ratio === "number" && seg.compression_ratio > 2.4) return true;
  return false;
}

/**
 * Detect standalone Whisper hallucinations ("Thank you", "Thanks for watching", "Subtitles by...", etc.)
 * when they appear as short isolated segments, especially at the start or end.
 */
export function isStandaloneHallucination(
  text: string,
  opts: { isEdge: boolean; durationSec: number; isIsolated: boolean }
): boolean {
  const cleaned = text.trim();
  if (!cleaned) return true;
  const wordCount = cleaned.split(/\s+/).length;
  if (wordCount > 8) return false;
  const matchesKnown = HALLUCINATION_PATTERNS.some((re) => re.test(cleaned));
  if (!matchesKnown) return false;
  return opts.isEdge || opts.isIsolated || opts.durationSec <= 4.0;
}

/**
 * Collapse/remove repeated-loop text (e.g. a word or short phrase repeated >= 3 consecutive times).
 */
export function removeRepeatedLoops(text: string): string {
  let out = text.trim();
  if (!out) return "";

  // Collapse repeated short phrases (1 to 6 words) appearing 3+ times back-to-back
  out = out.replace(/\b((?:\S+\s+){0,5}\S+)(?:[\s,;.]+\1){2,}\b/gi, "$1");

  // Deduplicate identical consecutive sentences if repeated >= 2 times
  const sentences = out.split(/(?<=[.!?])\s+/).filter(Boolean);
  const deduped: string[] = [];
  for (const s of sentences) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.toLowerCase() === s.toLowerCase()) {
      continue;
    }
    deduped.push(s);
  }
  return normalizeTextWhitespace(deduped.join(" "));
}

export function filterAndCleanGroqSegments(
  rawSegments: RawGroqSegment[],
  pieceStartOffsetSec: number,
  whisperModel: string
): TranscriptSegment[] {
  const qualityKept = rawSegments.filter((seg) => seg.text?.trim() && !shouldDropWhisperSegment(seg));
  const out: TranscriptSegment[] = [];

  for (let i = 0; i < qualityKept.length; i++) {
    const seg = qualityKept[i];
    const dur = Math.max(0, seg.end - seg.start);
    const isEdge = i === 0 || i === qualityKept.length - 1;
    const isIsolated = qualityKept.length === 1;

    let cleanedText = removeRepeatedLoops(normalizeTextWhitespace(seg.text));
    if (!cleanedText) continue;

    if (isStandaloneHallucination(cleanedText, { isEdge, durationSec: dur, isIsolated })) {
      continue;
    }

    const flags: string[] = [];
    const lowConfidence =
      (typeof seg.avg_logprob === "number" && seg.avg_logprob < -0.6) ||
      (typeof seg.no_speech_prob === "number" && seg.no_speech_prob > 0.35);
    if (lowConfidence && NEGATION_RE.test(cleanedText)) {
      flags.push("low_confidence_negation");
    }

    out.push({
      index: 0, // assigned after merge
      start_sec: Number((pieceStartOffsetSec + Math.max(0, seg.start)).toFixed(3)),
      end_sec: Number((pieceStartOffsetSec + Math.max(seg.start, seg.end)).toFixed(3)),
      text: cleanedText,
      original_text: cleanedText,
      classification: "lecture_content",
      is_important_callout: false,
      flags,
      is_silence_gap: false,
      whisper_model: whisperModel,
      ...(typeof seg.avg_logprob === "number" ? { whisper_avg_logprob: seg.avg_logprob } : {}),
      ...(typeof seg.no_speech_prob === "number" ? { whisper_no_speech_prob: seg.no_speech_prob } : {}),
    });
  }

  return out;
}

async function callGroqWithModel(
  groq: Groq,
  piecePath: string,
  model: string,
  opts: { prompt?: string; languageHint: "en" | "ur" }
): Promise<RawGroqSegment[]> {
  const resp = await groq.audio.transcriptions.create({
    file: fs.createReadStream(piecePath),
    model,
    response_format: "verbose_json",
    timestamp_granularities: ["segment"],
    temperature: 0,
    language: opts.languageHint,
    ...(opts.prompt ? { prompt: opts.prompt } : {}),
  });

  const anyResp = resp as unknown as {
    text?: string;
    segments?: Array<{
      start?: number;
      end?: number;
      text?: string;
      no_speech_prob?: number;
      avg_logprob?: number;
      compression_ratio?: number;
    }>;
  };

  if (Array.isArray(anyResp.segments) && anyResp.segments.length > 0) {
    return anyResp.segments.map((s) => ({
      start: Number(s.start ?? 0),
      end: Number(s.end ?? s.start ?? 0),
      text: String(s.text ?? "").trim(),
      no_speech_prob: typeof s.no_speech_prob === "number" ? s.no_speech_prob : undefined,
      avg_logprob: typeof s.avg_logprob === "number" ? s.avg_logprob : undefined,
      compression_ratio: typeof s.compression_ratio === "number" ? s.compression_ratio : undefined,
    }));
  }

  const text = (anyResp.text ?? "").trim();
  if (!text) return [];
  return [{ start: 0, end: 0, text }];
}

export function resolveWhisperLanguageHint(language: LanguageHint | unknown): "en" | "ur" {
  const norm = normalizeLanguageHint(language);
  return norm === "en" ? "en" : "ur";
}

export interface QuotaPauseInfo {
  resumeAt: Date;
  reason: string;
}

export async function transcribePieces(
  pieces: AudioPiece[],
  silenceGaps: SilenceGap[],
  settings: WorkerSettings,
  options?: {
    checkpoint?: CheckpointAdapter;
    language?: LanguageHint;
    customVocabulary?: string[];
    scriptPreference?: ScriptPreference;
    onNotice?: (msg: string) => void;
    existingSegments?: TranscriptSegment[];
    quotaTracker?: GroqQuotaTracker;
    onQuotaPause?: (info: QuotaPauseInfo) => Promise<void> | void;
    onQuotaResume?: () => Promise<void> | void;
    onPieceSaved?: (segments: TranscriptSegment[], pieceIndex: number) => Promise<void> | void;
    groqClient?: Groq;
    nowFn?: () => number;
    sleepFn?: (ms: number) => Promise<void>;
  }
): Promise<TranscriptResult> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<TranscriptResult>("transcript.json");
    if (cached) return cached;
  }

  const nowFn = options?.nowFn ?? (() => Date.now());
  const sleepFn = options?.sleepFn ?? sleep;
  const quotaTracker =
    options?.quotaTracker ??
    new GroqQuotaTracker({
      hourlyLimitSec: settings.groqHourlyAudioSec,
      persistPath: path.join(settings.workDir, "groq_quota_usage.json"),
    });
  const existingSegments = (options?.existingSegments ?? []).filter((s) => !s.is_silence_gap);

  const language = normalizeLanguageHint(options?.language);
  const scriptPref = normalizeScriptPreference(options?.scriptPreference);
  const prompt = buildWhisperPrompt(options?.customVocabulary ?? [], language, scriptPref);
  let activePrompt: string | undefined = prompt;
  const languageHint = resolveWhisperLanguageHint(language);

  const warnings: string[] = [];
  const notify = (msg: string) => {
    warnings.push(msg);
    options?.onNotice?.(msg);
  };

  // If 0 speech pieces (e.g. pure silence), do not call Groq at all.
  const modelsUsedSet = new Set<string>();
  let fallbackUsed = false;
  const collectedSegments: TranscriptSegment[] = [];

  if (pieces.length > 0) {
    if (!options?.groqClient && !settings.groqApiKey) {
      throw new TranscriptionError("GROQ_API_KEY is missing in environment.");
    }
    const groq =
      options?.groqClient ?? new Groq({ apiKey: settings.groqApiKey, timeout: 180_000 });

    const pauseForQuota = async (waitMs: number, reason: string) => {
      const clampedMs = Math.max(1000, waitMs);
      const resumeAt = new Date(nowFn() + clampedMs);
      notify(`Waiting for quota, resumes at ${formatEtaHHMM(resumeAt)} (${reason}).`);
      await options?.onQuotaPause?.({ resumeAt, reason });
      await sleepFn(clampedMs);
      await options?.onQuotaResume?.();
    };

    for (const piece of pieces) {
      const ckptKey = `transcript_pieces/${String(piece.index).padStart(4, "0")}.json`;
      if (ckpt) {
        const cachedPiece = await ckpt.loadJson<{
          model: string;
          fallbackUsed?: boolean;
          segments: TranscriptSegment[];
        }>(ckptKey);
        if (cachedPiece) {
          modelsUsedSet.add(cachedPiece.model);
          if (cachedPiece.fallbackUsed) fallbackUsed = true;
          collectedSegments.push(...cachedPiece.segments);
          continue;
        }
      }

      // Never re-send segments already saved in transcript_segments
      const savedForPiece = existingSegments.filter(
        (s) => s.start_sec >= piece.startSec - 0.15 && s.end_sec <= piece.endSec + 0.25
      );
      if (savedForPiece.length > 0) {
        for (const s of savedForPiece) {
          if (s.whisper_model) modelsUsedSet.add(s.whisper_model);
        }
        collectedSegments.push(...savedForPiece);
        if (ckpt) {
          await ckpt.saveJson(ckptKey, {
            pieceIndex: piece.index,
            model: savedForPiece[0]?.whisper_model ?? GROQ_PRIMARY_WHISPER_MODEL,
            fallbackUsed: false,
            segments: savedForPiece,
          });
        }
        continue;
      }

      const pieceDurSec = Math.max(0.1, piece.endSec - piece.startSec);

      let rawSegments: RawGroqSegment[] | null = null;
      let modelUsed = GROQ_PRIMARY_WHISPER_MODEL;
      let pieceFallback = false;
      let primaryErr: unknown;

      // Primary: whisper-large-v3 with rate-limit pausing + exponential backoff for transient errors
      let nonRateAttempts = 0;
      while (rawSegments === null && nonRateAttempts < 3) {
        const pauseUntilMs = quotaTracker.getPauseUntilMs(pieceDurSec, nowFn());
        if (pauseUntilMs !== null) {
          await pauseForQuota(pauseUntilMs - nowFn(), "within 5% of Groq hourly audio limit");
        }
        try {
          rawSegments = await callGroqWithModel(groq, piece.path, GROQ_PRIMARY_WHISPER_MODEL, {
            prompt: activePrompt,
            languageHint,
          });
          modelUsed = GROQ_PRIMARY_WHISPER_MODEL;
          quotaTracker.recordUsage(pieceDurSec, nowFn());
        } catch (err) {
          if (isInvalidPromptError(err)) {
            if (activePrompt && activePrompt.length > 400) {
              activePrompt = truncatePromptWholeTerms(activePrompt, 400);
              notify(
                `Groq Whisper rejected prompt (invalid_prompt) on piece ${piece.index}; retrying once with prompt <= 400 chars.`
              );
              continue;
            }
            if (activePrompt) {
              activePrompt = undefined;
              notify(
                `Groq Whisper rejected prompt (invalid_prompt) on piece ${piece.index}; retrying with no prompt.`
              );
              continue;
            }
            throw new TranscriptionError(
              `Groq ${GROQ_PRIMARY_WHISPER_MODEL} rejected request with invalid_prompt on piece ${piece.index}: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
          if (isRateLimitError(err)) {
            const waitMs =
              parseRetryAfterMs(err, nowFn()) ?? quotaTracker.getWindowResetWaitMs(nowFn());
            await pauseForQuota(waitMs, "Groq 429 rate limit");
            continue;
          }
          primaryErr = err;
          nonRateAttempts += 1;
          if (nonRateAttempts < 3) {
            await sleepFn(1500 * Math.pow(2, nonRateAttempts - 1));
          }
        }
      }

      // Fallback: whisper-large-v3-turbo (with rate-limit pausing)
      if (rawSegments === null) {
        pieceFallback = true;
        fallbackUsed = true;
        notify(
          `Groq ${GROQ_PRIMARY_WHISPER_MODEL} failed on piece ${piece.index} (${
            primaryErr instanceof Error ? primaryErr.message : String(primaryErr)
          }); falling back to ${GROQ_FALLBACK_WHISPER_MODEL}.`
        );
        while (rawSegments === null) {
          const pauseUntilMs = quotaTracker.getPauseUntilMs(pieceDurSec, nowFn());
          if (pauseUntilMs !== null) {
            await pauseForQuota(pauseUntilMs - nowFn(), "within 5% of Groq hourly audio limit");
          }
          try {
            rawSegments = await callGroqWithModel(groq, piece.path, GROQ_FALLBACK_WHISPER_MODEL, {
              prompt: activePrompt,
              languageHint,
            });
            modelUsed = GROQ_FALLBACK_WHISPER_MODEL;
            quotaTracker.recordUsage(pieceDurSec, nowFn());
          } catch (fbErr) {
            if (isInvalidPromptError(fbErr)) {
              if (activePrompt && activePrompt.length > 400) {
                activePrompt = truncatePromptWholeTerms(activePrompt, 400);
                notify(
                  `Groq Whisper turbo rejected prompt (invalid_prompt) on piece ${piece.index}; retrying with prompt <= 400 chars.`
                );
                continue;
              }
              if (activePrompt) {
                activePrompt = undefined;
                notify(
                  `Groq Whisper turbo rejected prompt (invalid_prompt) on piece ${piece.index}; retrying with no prompt.`
                );
                continue;
              }
            }
            if (isRateLimitError(fbErr)) {
              const waitMs =
                parseRetryAfterMs(fbErr, nowFn()) ?? quotaTracker.getWindowResetWaitMs(nowFn());
              await pauseForQuota(waitMs, "Groq 429 rate limit");
              continue;
            }
            throw new TranscriptionError(
              `Both ${GROQ_PRIMARY_WHISPER_MODEL} and ${GROQ_FALLBACK_WHISPER_MODEL} failed on piece ${piece.index}: ${
                fbErr instanceof Error ? fbErr.message : String(fbErr)
              }`
            );
          }
        }
      }

      modelsUsedSet.add(modelUsed);
      const cleaned = filterAndCleanGroqSegments(rawSegments, piece.startSec, modelUsed);

      if (ckpt) {
        await ckpt.saveJson(ckptKey, {
          pieceIndex: piece.index,
          model: modelUsed,
          fallbackUsed: pieceFallback,
          segments: cleaned,
        });
      }
      if (options?.onPieceSaved && cleaned.length > 0) {
        await options.onPieceSaved(cleaned, piece.index);
      }
      collectedSegments.push(...cleaned);
    }
  }

  // Merge long silence gaps (>20s) into the timeline
  for (const gap of silenceGaps) {
    const marker = `[No speech ${formatTimestamp(gap.startSec)}-${formatTimestamp(gap.endSec)}]`;
    collectedSegments.push({
      index: 0,
      start_sec: gap.startSec,
      end_sec: gap.endSec,
      text: marker,
      original_text: marker,
      classification: "lecture_content",
      is_important_callout: false,
      flags: ["silence_gap"],
      is_silence_gap: true,
    });
  }

  // Sort chronologically
  collectedSegments.sort((a, b) => a.start_sec - b.start_sec || a.end_sec - b.end_sec);

  // Script inspection across non-gap segments
  const speechText = collectedSegments
    .filter((s) => !s.is_silence_gap)
    .map((s) => s.text)
    .join(" ");
  const preStats = inspectScript(speechText);
  const targetMode: string = scriptPref;

  const normalizedSegments: TranscriptSegment[] = [];
  for (let i = 0; i < collectedSegments.length; i++) {
    const seg = collectedSegments[i];
    if (seg.is_silence_gap) {
      normalizedSegments.push({ ...seg, index: i });
      continue;
    }
    const txt = normalizeTextWhitespace(seg.text);
    if (!txt) continue;
    normalizedSegments.push({
      ...seg,
      index: normalizedSegments.length,
      text: txt,
      original_text: seg.original_text ?? txt,
    });
  }

  // Re-index sequentially
  normalizedSegments.forEach((s, idx) => {
    s.index = idx;
  });

  const postText = normalizedSegments
    .filter((s) => !s.is_silence_gap)
    .map((s) => s.text)
    .join(" ");
  const postStats = inspectScript(postText);

  const hasMissingVisualCue =
    silenceGaps.length > 0 || VISUAL_MISSING_CUE_RE.test(postText);
  if (hasMissingVisualCue) {
    notify(
      "Detected long silences or references to visual board/slide content; slides or board content may be missing (consider uploading slides as a document)."
    );
  }

  const fullText = normalizedSegments
    .map((s) => (s.is_silence_gap ? s.text : `[${formatTimestamp(s.start_sec)}] ${s.text}`))
    .join("\n");

  const result: TranscriptResult = {
    segments: normalizedSegments,
    fullText,
    scriptStats: {
      urduChars: postStats.urduChars,
      latinChars: postStats.latinChars,
      detectedMode: preStats.mode,
      normalizedMode: targetMode,
    },
    modelsUsed: [...modelsUsedSet],
    fallbackUsed,
    warnings,
    hasMissingVisualCue,
  };

  if (ckpt) {
    await ckpt.saveJson("transcript.json", result);
  }
  return result;
}