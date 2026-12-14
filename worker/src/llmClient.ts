import Groq from "groq-sdk";
import OpenAI from "openai";
import { jsonrepair } from "jsonrepair";
import { z } from "zod";
import { stripJsonFences } from "@lecture-assistant/shared";
import { isRateLimitError, parseRetryAfterMs } from "./quota.js";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_GROQ_LLM_MODEL = "openai/gpt-oss-120b";
export const SECONDARY_GROQ_LLM_MODEL = "openai/gpt-oss-20b";
export const DEFAULT_LLM_MAX_TOKENS = 4000;
export const DEFAULT_LLM_TIMEOUT_MS = 90_000;
export const MAX_LLM_RETRIES = 3;
export const RETRY_BACKOFF_MS = [1000, 3000, 8000] as const;
export const CIRCUIT_BREAKER_FAILURE_THRESHOLD = 3;
export const CIRCUIT_BREAKER_COOLDOWN_MS = 10 * 60 * 1000;

export class LLMClientError extends Error {
  public readonly switchModelImmediately: boolean;
  constructor(message: string, opts?: { switchModelImmediately?: boolean }) {
    super(message);
    this.name = "LLMClientError";
    this.switchModelImmediately = Boolean(opts?.switchModelImmediately);
  }
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMCallEvent {
  model: string;
  provider?: "openrouter" | "groq";
  fallbackUsed: boolean;
  attempts: number;
  message?: string;
}

export type LLMProvider = "openrouter" | "groq";

export interface ModelCandidate {
  provider: LLMProvider;
  model: string;
  key: string;
}

export interface ModelHealthRecord {
  key: string;
  provider: LLMProvider;
  model: string;
  consecutiveFailures: number;
  unhealthyUntilMs: number | null;
  totalSuccesses: number;
  totalFailures: number;
  lastError?: string;
}

export interface ModelHealthSummaryItem {
  key: string;
  provider: LLMProvider;
  model: string;
  healthy: boolean;
  consecutiveFailures: number;
  unhealthyUntil: string | null;
  totalSuccesses: number;
  totalFailures: number;
  lastError?: string;
}

export interface OpenRouterClientOptions {
  apiKey: string;
  primaryModel: string;
  fallbackModel?: string;
  groqApiKey?: string;
  groqModel?: string;
  groqFallbackModel?: string;
  minIntervalMs?: number;
  maxRetries?: number;
  timeoutMs?: number;
  onNotice?: (msg: string) => void;
  openrouterClient?: OpenAI;
  groqClient?: Groq;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  healthMap?: Map<string, ModelHealthRecord>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseGroqRetryWaitMs(err: unknown, nowMs: number): number {
  const headerWait = parseRetryAfterMs(err, nowMs);
  if (headerWait !== null) return headerWait;
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/try again in\s+([\d.]+)\s*(ms|s)/i);
  if (match) {
    const val = Number(match[1]);
    if (Number.isFinite(val) && val >= 0) {
      return match[2].toLowerCase() === "ms"
        ? Math.max(1000, Math.ceil(val))
        : Math.max(1000, Math.ceil(val * 1000));
    }
  }
  return 15_000;
}

function isModelNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return /\b404\b|model_not_found/i.test(String(err));
  }
  const obj = err as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    error?: { code?: unknown; message?: unknown };
  };
  const status = Number(obj.status ?? obj.statusCode);
  const code = String(obj.code ?? obj.error?.code ?? "").toLowerCase();
  const msg = String(obj.message ?? obj.error?.message ?? err);
  return status === 404 || code === "model_not_found" || /\bmodel_not_found\b/i.test(msg);
}

function isResponseFormatRejectedError(err: unknown): boolean {
  if (isModelNotFoundError(err) || isRateLimitError(err)) {
    return false;
  }
  const obj =
    typeof err === "object" && err !== null
      ? (err as {
          status?: unknown;
          statusCode?: unknown;
          code?: unknown;
          message?: unknown;
          error?: { code?: unknown; message?: unknown };
        })
      : null;
  const status = obj ? Number(obj.status ?? obj.statusCode) : NaN;
  const code = String(obj?.code ?? obj?.error?.code ?? "").toLowerCase();
  const msg =
    err instanceof Error
      ? err.message
      : String(obj?.message ?? obj?.error?.message ?? err);

  if (status === 400 || status === 422) {
    return true;
  }
  if (code === "json_validate_failed" || code === "invalid_request_error") {
    return true;
  }
  return /response_format|json_object|json_validate_failed|json mode/i.test(msg);
}

function stripMarkdownJsonFences(raw: string): string {
  let text = stripJsonFences(raw).trim();
  if (!text.startsWith("{") && !text.startsWith("[")) {
    const closedFence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (closedFence) {
      text = closedFence[1].trim();
    } else {
      const openFence = text.match(/```(?:json)?\s*([\s\S]*)$/i);
      if (openFence) {
        text = openFence[1].trim();
      }
    }
  }
  return text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}

export function extractFirstBalancedJson(text: string): string {
  let startIdx = -1;
  let openChar: "{" | "[" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      startIdx = i;
      openChar = ch;
      break;
    }
  }
  if (startIdx === -1 || openChar === null) {
    return text.trim();
  }

  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }

  return text.slice(startIdx).trim();
}

export function prepareJsonForParsing(raw: string): string {
  const unfenced = stripMarkdownJsonFences(raw);
  return extractFirstBalancedJson(unfenced);
}

export class OpenRouterClient {
  private readonly openrouterClient: OpenAI | null;
  private readonly groqClient: Groq | null;
  private readonly primaryModel: string;
  private readonly fallbackModel: string;
  private readonly groqModel: string;
  private readonly groqFallbackModel: string;
  private readonly candidates: ModelCandidate[] = [];
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly onNotice?: (msg: string) => void;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly healthMap: Map<string, ModelHealthRecord>;
  private selectedPrimaryKey: string | null = null;
  private groqSkippedForJob = false;
  private loggedGroq404 = false;
  private lastRequestAt = 0;
  private paceQueue: Promise<void> = Promise.resolve();
  public readonly events: LLMCallEvent[] = [];

  constructor(opts: OpenRouterClientOptions) {
    this.primaryModel = (opts.primaryModel ?? "").trim();
    this.fallbackModel = opts.fallbackModel?.trim() || "";
    this.groqModel = opts.groqModel?.trim() || DEFAULT_GROQ_LLM_MODEL;
    this.groqFallbackModel =
      opts.groqFallbackModel !== undefined
        ? opts.groqFallbackModel.trim()
        : SECONDARY_GROQ_LLM_MODEL;
    const groqApiKey = opts.groqApiKey?.trim() || "";

    const hasOpenRouter = Boolean(opts.apiKey?.trim() || opts.openrouterClient) && Boolean(this.primaryModel);
    const hasGroq = Boolean(groqApiKey || opts.groqClient) && Boolean(this.groqModel);

    if (!hasOpenRouter && !hasGroq) {
      if (!opts.apiKey?.trim()) {
        throw new LLMClientError("OPENROUTER_API_KEY is missing in environment.");
      }
      throw new LLMClientError("OPENROUTER_MODEL is missing in environment.");
    }

    this.minIntervalMs = opts.minIntervalMs ?? 2500;
    this.maxRetries = Math.min(MAX_LLM_RETRIES, Math.max(1, opts.maxRetries ?? MAX_LLM_RETRIES));
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.onNotice = opts.onNotice;
    this.sleepFn = opts.sleepFn ?? defaultSleep;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.healthMap = opts.healthMap ?? new Map<string, ModelHealthRecord>();

    this.openrouterClient = hasOpenRouter
      ? opts.openrouterClient ??
        new OpenAI({
          baseURL: OPENROUTER_BASE_URL,
          apiKey: opts.apiKey,
          timeout: this.timeoutMs,
        })
      : null;

    this.groqClient = hasGroq
      ? opts.groqClient ??
        new Groq({
          apiKey: groqApiKey,
          timeout: this.timeoutMs,
        })
      : null;

    // Order: Groq (GROQ_LLM_MODEL, default openai/gpt-oss-120b), then openai/gpt-oss-20b, then OPENROUTER_MODEL, then OPENROUTER_FALLBACK_MODEL
    if (this.groqClient && this.groqModel) {
      this.candidates.push({
        provider: "groq",
        model: this.groqModel,
        key: `groq:${this.groqModel}`,
      });
      if (this.groqFallbackModel && this.groqFallbackModel !== this.groqModel) {
        this.candidates.push({
          provider: "groq",
          model: this.groqFallbackModel,
          key: `groq:${this.groqFallbackModel}`,
        });
      }
    }
    if (this.openrouterClient && this.primaryModel) {
      this.candidates.push({
        provider: "openrouter",
        model: this.primaryModel,
        key: `openrouter:${this.primaryModel}`,
      });
    }
    if (this.openrouterClient && this.fallbackModel && this.fallbackModel !== this.primaryModel) {
      this.candidates.push({
        provider: "openrouter",
        model: this.fallbackModel,
        key: `openrouter:${this.fallbackModel}`,
      });
    }

    for (const cand of this.candidates) {
      if (!this.healthMap.has(cand.key)) {
        this.healthMap.set(cand.key, {
          key: cand.key,
          provider: cand.provider,
          model: cand.model,
          consecutiveFailures: 0,
          unhealthyUntilMs: null,
          totalSuccesses: 0,
          totalFailures: 0,
        });
      }
    }
  }

  private notify(msg: string): void {
    this.onNotice?.(msg);
  }

  private async pace(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const run = this.paceQueue.then(async () => {
      const now = this.nowFn();
      const elapsed = now - this.lastRequestAt;
      if (elapsed < this.minIntervalMs) {
        await this.sleepFn(this.minIntervalMs - elapsed);
      }
      this.lastRequestAt = this.nowFn();
    });
    this.paceQueue = run.catch(() => {});
    await run;
  }

  private getOrCreateHealthRecord(candidate: ModelCandidate): ModelHealthRecord {
    let rec = this.healthMap.get(candidate.key);
    if (!rec) {
      rec = {
        key: candidate.key,
        provider: candidate.provider,
        model: candidate.model,
        consecutiveFailures: 0,
        unhealthyUntilMs: null,
        totalSuccesses: 0,
        totalFailures: 0,
      };
      this.healthMap.set(candidate.key, rec);
    }
    return rec;
  }

  public isModelHealthy(candidate: ModelCandidate): boolean {
    const rec = this.getOrCreateHealthRecord(candidate);
    if (rec.unhealthyUntilMs === null) return true;
    const now = this.nowFn();
    if (now >= rec.unhealthyUntilMs) {
      rec.consecutiveFailures = 0;
      rec.unhealthyUntilMs = null;
      return true;
    }
    return false;
  }

  private recordSuccess(candidate: ModelCandidate): void {
    const rec = this.getOrCreateHealthRecord(candidate);
    rec.consecutiveFailures = 0;
    rec.unhealthyUntilMs = null;
    rec.totalSuccesses += 1;
  }

  private recordFailure(candidate: ModelCandidate, errMsg: string): void {
    const rec = this.getOrCreateHealthRecord(candidate);
    rec.consecutiveFailures += 1;
    rec.totalFailures += 1;
    rec.lastError = errMsg;
    if (
      rec.consecutiveFailures >= CIRCUIT_BREAKER_FAILURE_THRESHOLD &&
      rec.unhealthyUntilMs === null
    ) {
      rec.unhealthyUntilMs = this.nowFn() + CIRCUIT_BREAKER_COOLDOWN_MS;
      this.notify(
        `Circuit breaker opened for ${candidate.key} after ${rec.consecutiveFailures} consecutive failures; marking unhealthy for 10 minutes.`
      );
    }
  }

  public getHealthSummary(): ModelHealthSummaryItem[] {
    return this.candidates.map((cand) => {
      const skipped = cand.provider === "groq" && this.groqSkippedForJob;
      const healthy = !skipped && this.isModelHealthy(cand);
      const rec = this.getOrCreateHealthRecord(cand);
      return {
        key: rec.key,
        provider: rec.provider,
        model: rec.model,
        healthy,
        consecutiveFailures: rec.consecutiveFailures,
        unhealthyUntil:
          rec.unhealthyUntilMs !== null ? new Date(rec.unhealthyUntilMs).toISOString() : null,
        totalSuccesses: rec.totalSuccesses,
        totalFailures: rec.totalFailures,
        ...(rec.lastError ? { lastError: rec.lastError } : {}),
      };
    });
  }

  public getSelectedPrimaryKey(): string | null {
    return this.selectedPrimaryKey;
  }

  private async invokeProviderOnce(
    candidate: ModelCandidate,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    jsonMode = false
  ): Promise<{
    content: string;
    finishReason: string | null;
    reasoningLength: number;
  }> {
    await this.pace();

    let resp: {
      choices?: Array<{
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          reasoning?: unknown;
          reasoning_content?: unknown;
        };
      }>;
    };

    const callGroq = async (useJsonObject: boolean): Promise<typeof resp> => {
      if (!this.groqClient) {
        throw new LLMClientError("Groq client is not configured.");
      }
      const payload: Record<string, unknown> = {
        model: candidate.model,
        messages,
        temperature,
        max_tokens: maxTokens,
        reasoning_effort: "low",
      };
      if (useJsonObject) {
        payload.response_format = { type: "json_object" };
      }
      return (await this.groqClient.chat.completions.create(
        payload as unknown as Parameters<Groq["chat"]["completions"]["create"]>[0]
      )) as typeof resp;
    };

    const callProvider = async (): Promise<typeof resp> => {
      if (candidate.provider === "groq") {
        if (jsonMode) {
          try {
            return await callGroq(true);
          } catch (err: unknown) {
            if (isResponseFormatRejectedError(err)) {
              this.notify(
                `Groq model '${candidate.model}' rejected response_format json_object; retrying once without it.`
              );
              await this.pace();
              return await callGroq(false);
            }
            throw err;
          }
        }
        return await callGroq(false);
      }
      if (!this.openrouterClient) {
        throw new LLMClientError("OpenRouter client is not configured.");
      }
      return (await this.openrouterClient.chat.completions.create(
        {
          model: candidate.model,
          messages,
          temperature,
          max_tokens: maxTokens,
        },
        {
          headers: {
            "X-Title": "Lecture Assistant",
          },
        }
      )) as typeof resp;
    };

    let timer: NodeJS.Timeout | undefined;
    try {
      resp = await Promise.race([
        callProvider(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new LLMClientError(
                  `Model '${candidate.model}' timed out after ${Math.round(this.timeoutMs / 1000)}s.`
                )
              ),
            this.timeoutMs
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const choice = resp.choices?.[0];
    const message = choice?.message;
    const finishReason = choice?.finish_reason ?? null;
    const content = typeof message?.content === "string" ? message.content.trim() : "";
    const rawReasoning = message?.reasoning ?? message?.reasoning_content;
    const reasoningLength =
      typeof rawReasoning === "string" ? rawReasoning.trim().length : 0;

    return { content, finishReason, reasoningLength };
  }

  private async callCandidateOnceWithLengthRetry(
    candidate: ModelCandidate,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    jsonMode = false
  ): Promise<string> {
    const first = await this.invokeProviderOnce(candidate, messages, temperature, maxTokens, jsonMode);
    if (first.content) {
      return first.content;
    }

    // Never use reasoning text as the answer. If finish_reason === "length", do NOT retry the same model; switch to the next.
    if (first.finishReason === "length") {
      throw new LLMClientError(
        `Model '${candidate.model}' returned empty content with finish_reason='length' (reasoning=${first.reasoningLength} chars); switching to next model.`,
        { switchModelImmediately: true }
      );
    }

    throw new LLMClientError(
      `Model '${candidate.model}' returned an empty response (finish_reason=${String(
        first.finishReason
      )}, reasoning_chars=${first.reasoningLength}).`
    );
  }

  private async handleGroqModelNotFound(err: unknown): Promise<void> {
    this.groqSkippedForJob = true;
    if (this.loggedGroq404) return;
    this.loggedGroq404 = true;

    const exactMsg =
      err instanceof Error
        ? err.message
        : typeof err === "object" && err !== null && "message" in err
        ? String((err as { message?: unknown }).message)
        : String(err);
    console.warn(exactMsg);
    this.notify(exactMsg);

    if (this.groqClient?.models?.list) {
      try {
        const listResp = await this.groqClient.models.list();
        const ids = (listResp?.data ?? [])
          .map((m) => m.id)
          .filter((id): id is string => Boolean(id));
        const idsLine = `Available Groq model IDs: ${ids.join(", ") || "(none)"}`;
        console.log(idsLine);
        this.notify(idsLine);
      } catch (listErr) {
        const listMsg = listErr instanceof Error ? listErr.message : String(listErr);
        console.warn(`Could not list Groq models: ${listMsg}`);
      }
    }
    this.notify("Skipping Groq LLM for this job due to 404 model_not_found.");
  }

  private async callModelWithRetries(
    candidate: ModelCandidate,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    hasNextGroqCandidate: boolean,
    jsonMode = false
  ): Promise<{ content: string; attempts: number }> {
    let lastError: unknown;
    let attempt = 0;

    while (attempt < this.maxRetries) {
      try {
        const content = await this.callCandidateOnceWithLengthRetry(
          candidate,
          messages,
          temperature,
          maxTokens,
          jsonMode
        );
        this.recordSuccess(candidate);
        return { content, attempts: attempt + 1 };
      } catch (err: unknown) {
        if (candidate.provider === "groq" && isModelNotFoundError(err)) {
          await this.handleGroqModelNotFound(err);
          throw err;
        }

        // Respect Groq LLM rate limits (429): switch to secondary Groq model if available, else wait retry-after
        if (candidate.provider === "groq" && isRateLimitError(err)) {
          if (hasNextGroqCandidate) {
            throw err;
          }
          const waitMs = parseGroqRetryWaitMs(err, this.nowFn());
          this.notify(
            `Groq LLM '${candidate.model}' hit 429 rate limit; waiting ${(waitMs / 1000).toFixed(1)}s before retrying.`
          );
          await this.sleepFn(waitMs);
          continue;
        }

        attempt += 1;
        lastError = err;
        const errMsg = err instanceof Error ? err.message : String(err);
        this.recordFailure(candidate, errMsg);

        if (err instanceof LLMClientError && err.switchModelImmediately) {
          break;
        }

        const status =
          typeof err === "object" && err !== null && "status" in err
            ? Number((err as { status?: unknown }).status)
            : undefined;
        if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
          throw err;
        }

        if (!this.isModelHealthy(candidate)) {
          break;
        }

        if (attempt < this.maxRetries) {
          const retryAfterMs = isRateLimitError(err) ? parseRetryAfterMs(err, this.nowFn()) : null;
          const delayMs = retryAfterMs ?? (RETRY_BACKOFF_MS[attempt - 1] ?? 8000);
          this.notify(
            `${candidate.provider} model ${candidate.model} failed (${errMsg}); retrying in ${(
              delayMs / 1000
            ).toFixed(1)}s (attempt ${attempt}/${this.maxRetries}).`
          );
          await this.sleepFn(delayMs);
        }
      }
    }

    throw lastError instanceof Error ? lastError : new LLMClientError(String(lastError));
  }

  /**
   * Probe each configured model once with a tiny prompt and pick the first healthy one as primary for this job.
   */
  public async checkHealthAndSelectPrimary(): Promise<ModelCandidate | null> {
    if (this.candidates.length === 0) return null;

    const probeMessages: ChatMessage[] = [{ role: "user", content: "Reply with OK." }];
    let firstHealthy: ModelCandidate | null = null;
    let firstRateLimitedGroq: ModelCandidate | null = null;

    for (const cand of this.candidates) {
      if (cand.provider === "groq" && this.groqSkippedForJob) {
        continue;
      }
      if (!this.isModelHealthy(cand)) {
        continue;
      }
      try {
        const content = await this.callCandidateOnceWithLengthRetry(
          cand,
          probeMessages,
          0,
          256
        );
        if (content) {
          this.recordSuccess(cand);
          if (!firstHealthy) {
            firstHealthy = cand;
          }
        }
      } catch (err) {
        if (cand.provider === "groq" && isModelNotFoundError(err)) {
          await this.handleGroqModelNotFound(err);
          continue;
        }
        if (cand.provider === "groq" && isRateLimitError(err)) {
          if (!firstRateLimitedGroq) {
            firstRateLimitedGroq = cand;
          }
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.recordFailure(cand, msg);
        this.notify(`Health check failed for ${cand.key}: ${msg}`);
      }
    }

    const chosen = firstHealthy ?? firstRateLimitedGroq;
    if (chosen) {
      this.selectedPrimaryKey = chosen.key;
      this.notify(`Health check selected primary LLM: ${chosen.key}`);
    } else {
      this.notify("Health check: no healthy LLM candidates responded.");
    }

    return chosen;
  }

  private getOrderedHealthyCandidates(): ModelCandidate[] {
    const healthy = this.candidates.filter(
      (c) => !(c.provider === "groq" && this.groqSkippedForJob) && this.isModelHealthy(c)
    );
    if (!this.selectedPrimaryKey) return healthy;
    const primaryIdx = healthy.findIndex((c) => c.key === this.selectedPrimaryKey);
    if (primaryIdx <= 0) return healthy;
    return [healthy[primaryIdx], ...healthy.slice(0, primaryIdx), ...healthy.slice(primaryIdx + 1)];
  }

  async complete(
    messages: ChatMessage[],
    opts?: { temperature?: number; maxTokens?: number; jsonMode?: boolean }
  ): Promise<string> {
    const temperature = opts?.temperature ?? 0.2;
    const maxTokens = opts?.maxTokens ?? DEFAULT_LLM_MAX_TOKENS;
    const jsonMode = opts?.jsonMode ?? false;

    const ordered = this.getOrderedHealthyCandidates();
    if (ordered.length === 0) {
      throw new LLMClientError(
        "All configured LLM models are currently unhealthy (circuit breaker open)."
      );
    }

    const errors: string[] = [];
    for (let i = 0; i < ordered.length; i++) {
      const cand = ordered[i];
      if (cand.provider === "groq" && this.groqSkippedForJob) continue;
      const hasNextGroqCandidate =
        cand.provider === "groq" &&
        ordered.slice(i + 1).some((next) => next.provider === "groq");
      const fallbackUsed = i > 0 || cand.key !== this.candidates[0]?.key;
      try {
        const { content, attempts } = await this.callModelWithRetries(
          cand,
          messages,
          temperature,
          maxTokens,
          hasNextGroqCandidate,
          jsonMode
        );
        this.events.push({
          model: cand.model,
          provider: cand.provider,
          fallbackUsed,
          attempts,
          ...(i > 0 ? { message: `Switched to fallback ${cand.key}` } : {}),
        });
        return content;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${cand.key}: ${msg}`);
        if (i + 1 < ordered.length) {
          this.notify(
            `Model '${cand.key}' failed (${msg}); switching to next model '${ordered[i + 1].key}'.`
          );
        }
      }
    }

    throw new LLMClientError(`All LLM candidates failed. ${errors.join(" | ")}`);
  }

  async completeJson<T>(
    messages: ChatMessage[],
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    opts?: {
      schemaName?: string;
      schemaHint?: string;
      temperature?: number;
      maxTokens?: number;
      repairAttempts?: number;
    }
  ): Promise<T> {
    const schemaName = opts?.schemaName ?? "ExpectedSchema";
    const repairAttempts = opts?.repairAttempts ?? 1;
    const temperature = opts?.temperature ?? 0.1;
    const maxTokens = opts?.maxTokens ?? DEFAULT_LLM_MAX_TOKENS;

    const instruction = `\n\nReturn ONLY JSON (a single raw JSON object, no markdown fences, no commentary). Inside JSON strings, properly escape double quotes (\\"), backslashes (\\\\), brackets, and LaTeX expressions (such as \\\\frac, \\\\sqrt, \\\\alpha)${
      opts?.schemaHint ? ` matching:\n${opts.schemaHint}` : "."
    }`;

    const augmented: ChatMessage[] = messages.map((m) => ({ ...m }));
    if (augmented.length > 0 && augmented[0].role === "system") {
      augmented[0].content = augmented[0].content + instruction;
    } else {
      augmented.unshift({ role: "system", content: instruction.trim() });
    }

    const parseCandidateJson = (candidateStr: string): T => {
      const parsed = JSON.parse(candidateStr);
      if (Array.isArray(parsed)) {
        const direct = schema.safeParse(parsed);
        if (direct.success) return direct.data;
        return schema.parse({ questions: parsed });
      }
      return schema.parse(parsed);
    };

    let raw = await this.complete(augmented, { temperature, maxTokens, jsonMode: true });
    let lastError: unknown;

    for (let attempt = 0; attempt <= repairAttempts; attempt++) {
      const cleaned = prepareJsonForParsing(raw);
      try {
        return parseCandidateJson(cleaned);
      } catch (err) {
        // Fast local JSON syntax repair before spending another LLM call
        try {
          const repairedStr = prepareJsonForParsing(jsonrepair(cleaned));
          return parseCandidateJson(repairedStr);
        } catch (localErr) {
          lastError = localErr ?? err;
        }

        if (attempt >= repairAttempts) break;

        this.notify(
          `Model returned invalid JSON for ${schemaName}; running LLM repair prompt (${attempt + 1}/${repairAttempts}).`
        );
        const repairMessages: ChatMessage[] = [
          {
            role: "system",
            content:
              'You are a strict JSON repair tool. Return ONLY JSON matching the requested structure with no markdown fences, comments, or extra prose. Inside JSON strings, properly escape double quotes (\\"), backslashes (\\\\), brackets, and LaTeX (such as \\\\frac).',
          },
          {
            role: "user",
            content: `Fix the following JSON so it strictly satisfies ${schemaName}.\nValidation/parse error:\n${String(
              lastError
            )}\n${opts?.schemaHint ? `\nExpected structure:\n${opts.schemaHint}\n` : ""}\nBroken output:\n${raw}`,
          },
        ];
        raw = await this.complete(repairMessages, { temperature: 0.0, maxTokens, jsonMode: true });
      }
    }

    throw new LLMClientError(`Failed to obtain valid ${schemaName} JSON after repair: ${String(lastError)}`);
  }
}
