import OpenAI from "openai";
import { jsonrepair } from "jsonrepair";
import { z } from "zod";
import { stripJsonFences } from "@lecture-assistant/shared";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export class LLMClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LLMClientError";
  }
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMCallEvent {
  model: string;
  fallbackUsed: boolean;
  attempts: number;
  message?: string;
}

export interface OpenRouterClientOptions {
  apiKey: string;
  primaryModel: string;
  fallbackModel?: string;
  minIntervalMs?: number;
  maxRetries?: number;
  timeoutMs?: number;
  onNotice?: (msg: string) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OpenRouterClient {
  private readonly client: OpenAI;
  private readonly primaryModel: string;
  private readonly fallbackModel: string;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly onNotice?: (msg: string) => void;
  private lastRequestAt = 0;
  private paceQueue: Promise<void> = Promise.resolve();
  public readonly events: LLMCallEvent[] = [];

  constructor(opts: OpenRouterClientOptions) {
    if (!opts.apiKey) {
      throw new LLMClientError("OPENROUTER_API_KEY is missing in environment.");
    }
    if (!opts.primaryModel) {
      throw new LLMClientError("OPENROUTER_MODEL is missing in environment.");
    }
    this.primaryModel = opts.primaryModel;
    this.fallbackModel = opts.fallbackModel?.trim() || "";
    this.minIntervalMs = opts.minIntervalMs ?? 2500;
    this.maxRetries = opts.maxRetries ?? 3;
    this.onNotice = opts.onNotice;
    this.client = new OpenAI({
      baseURL: OPENROUTER_BASE_URL,
      apiKey: opts.apiKey,
      timeout: opts.timeoutMs ?? 120_000,
    });
  }

  private notify(msg: string): void {
    this.onNotice?.(msg);
  }

  private async pace(): Promise<void> {
    const run = this.paceQueue.then(async () => {
      const now = Date.now();
      const elapsed = now - this.lastRequestAt;
      if (elapsed < this.minIntervalMs) {
        await sleep(this.minIntervalMs - elapsed);
      }
      this.lastRequestAt = Date.now();
    });
    this.paceQueue = run.catch(() => {});
    await run;
  }

  private async callModelWithRetries(
    model: string,
    messages: ChatMessage[],
    temperature: number,
    maxTokens?: number
  ): Promise<{ content: string; attempts: number }> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      await this.pace();
      try {
        const resp = await this.client.chat.completions.create(
          {
            model,
            messages,
            temperature,
            ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          },
          {
            headers: {
              "X-Title": "Lecture Assistant",
            },
          }
        );
        const content = (resp.choices[0]?.message?.content ?? "").trim();
        if (!content) {
          throw new LLMClientError(`Model '${model}' returned an empty response.`);
        }
        return { content, attempts: attempt };
      } catch (err: unknown) {
        lastError = err;
        const status =
          typeof err === "object" && err !== null && "status" in err
            ? Number((err as { status?: unknown }).status)
            : undefined;
        if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
          throw err;
        }
        if (attempt < this.maxRetries) {
          const delayMs = Math.min(30_000, Math.pow(2, attempt) * 1000 + Math.floor(Math.random() * 800));
          const errName = err instanceof Error ? err.message : String(err);
          this.notify(
            `OpenRouter model ${model} hit error (${errName}); retrying in ${(delayMs / 1000).toFixed(1)}s (attempt ${attempt}/${this.maxRetries}).`
          );
          await sleep(delayMs);
        }
      }
    }
    throw lastError instanceof Error ? lastError : new LLMClientError(String(lastError));
  }

  async complete(
    messages: ChatMessage[],
    opts?: { temperature?: number; maxTokens?: number }
  ): Promise<string> {
    const temperature = opts?.temperature ?? 0.2;
    const maxTokens = opts?.maxTokens;
    try {
      const { content, attempts } = await this.callModelWithRetries(
        this.primaryModel,
        messages,
        temperature,
        maxTokens
      );
      this.events.push({ model: this.primaryModel, fallbackUsed: false, attempts });
      return content;
    } catch (primaryErr) {
      if (!this.fallbackModel || this.fallbackModel === this.primaryModel) {
        const msg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        throw new LLMClientError(`Primary OpenRouter model '${this.primaryModel}' failed: ${msg}`);
      }
      const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      const notice = `Primary OpenRouter model '${this.primaryModel}' failed (${primaryMsg}); falling back to '${this.fallbackModel}'.`;
      this.notify(notice);
      try {
        const { content, attempts } = await this.callModelWithRetries(
          this.fallbackModel,
          messages,
          temperature,
          maxTokens
        );
        this.events.push({ model: this.fallbackModel, fallbackUsed: true, attempts, message: notice });
        return content;
      } catch (fallbackErr) {
        const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        throw new LLMClientError(
          `Both primary (${this.primaryModel}) and fallback (${this.fallbackModel}) failed. Primary: ${primaryMsg}; Fallback: ${fbMsg}`
        );
      }
    }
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
    const maxTokens = opts?.maxTokens;

    const instruction = `\n\nYou MUST respond with ONLY a raw JSON object (no markdown fences, no commentary, double-escape backslashes inside strings like LaTeX \\\\frac)${
      opts?.schemaHint ? ` matching:\n${opts.schemaHint}` : "."
    }`;

    const augmented: ChatMessage[] = messages.map((m) => ({ ...m }));
    if (augmented.length > 0 && augmented[0].role === "system") {
      augmented[0].content = augmented[0].content + instruction;
    } else {
      augmented.unshift({ role: "system", content: instruction.trim() });
    }

    let raw = await this.complete(augmented, { temperature, maxTokens });
    let lastError: unknown;

    for (let attempt = 0; attempt <= repairAttempts; attempt++) {
      const cleaned = stripJsonFences(raw);
      try {
        const parsed = JSON.parse(cleaned);
        return schema.parse(parsed);
      } catch (err) {
        // Fast local JSON syntax repair before spending another LLM call
        try {
          const repairedStr = jsonrepair(cleaned);
          const repairedObj = JSON.parse(repairedStr);
          return schema.parse(repairedObj);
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
              "You are a strict JSON repair tool. Return ONLY valid JSON matching the requested structure with no markdown fences, comments, or extra prose.",
          },
          {
            role: "user",
            content: `Fix the following JSON so it strictly satisfies ${schemaName}.\nValidation/parse error:\n${String(
              lastError
            )}\n${opts?.schemaHint ? `\nExpected structure:\n${opts.schemaHint}\n` : ""}\nBroken output:\n${raw}`,
          },
        ];
        raw = await this.complete(repairMessages, { temperature: 0.0, maxTokens });
      }
    }

    throw new LLMClientError(`Failed to obtain valid ${schemaName} JSON after repair: ${String(lastError)}`);
  }
}
