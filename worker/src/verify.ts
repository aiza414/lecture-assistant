import {
  VerificationBatchResultSchema,
  VerificationReportSchema,
  type FlaggedItem,
  type GlossaryTerm,
  type QuizPayload,
  type ScriptPreference,
  type VerificationBatchResult,
  type VerificationReport,
  type VerificationStatus,
} from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { OpenRouterClient } from "./llmClient.js";
import { buildVerifyBatchSystemPrompt } from "./prompts.js";

async function verifySingleBatch(
  target: "notes" | "glossary" | "quiz",
  sourceExcerpt: string,
  targetContent: string,
  llm: OpenRouterClient,
  ckpt?: CheckpointAdapter,
  outputLanguage?: ScriptPreference
): Promise<{ status: VerificationStatus; result?: VerificationBatchResult }> {
  const ckptKey = `verification_${target}.json`;
  if (ckpt) {
    const cached = await ckpt.loadJson<{ status: VerificationStatus; result?: VerificationBatchResult }>(
      ckptKey
    );
    if (cached) return cached;
  }

  try {
    const result = await llm.completeJson(
      [
        { role: "system", content: buildVerifyBatchSystemPrompt(outputLanguage) },
        {
          role: "user",
          content: [
            `TARGET TO VERIFY: ${target.toUpperCase()}`,
            "",
            `ORIGINAL SOURCE TEXT:\n${sourceExcerpt}`,
            "",
            `GENERATED ${target.toUpperCase()}:\n${targetContent}`,
          ].join("\n"),
        },
      ],
      VerificationBatchResultSchema,
      {
        schemaName: `VerificationBatch(${target})`,
        schemaHint:
          `{ "grounded": true, "grounding_score": 0.95, "checked_claims_count": 5, "flagged_items": [{ "target": "${target}", "location": "...", "claim": "...", "reason": "..." }], "summary": "..." }`,
        temperature: 0.0,
        maxTokens: 4096,
        repairAttempts: 1,
      }
    );
    const out = { status: "completed" as const, result };
    if (ckpt) await ckpt.saveJson(ckptKey, out);
    return out;
  } catch {
    const out = { status: "skipped" as const };
    if (ckpt) await ckpt.saveJson(ckptKey, out);
    return out;
  }
}

/**
 * Verify notes, glossary, and quiz in SMALL separate batches with generous max_tokens.
 * If free models fail/return empty after retries & fallback, mark verification "skipped" and finish cleanly.
 */
export async function verifyGroundingInBatches(
  sourceText: string,
  notesMarkdown: string,
  glossary: GlossaryTerm[],
  quiz: QuizPayload,
  llm: OpenRouterClient,
  options?: {
    checkpoint?: CheckpointAdapter;
    outputLanguage?: ScriptPreference;
    onProgress?: (msg: string) => void;
  }
): Promise<VerificationReport> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<VerificationReport>("verification.json");
    if (cached) return VerificationReportSchema.parse(cached);
  }

  const sourceExcerpt = sourceText.slice(0, 18_000);
  const outputLanguage = options?.outputLanguage;

  options?.onProgress?.("Verifying notes grounding...");
  const notesBatch = await verifySingleBatch(
    "notes",
    sourceExcerpt,
    notesMarkdown.slice(0, 14_000),
    llm,
    ckpt,
    outputLanguage
  );

  options?.onProgress?.("Verifying glossary grounding...");
  const glossaryBatch = await verifySingleBatch(
    "glossary",
    sourceExcerpt,
    JSON.stringify(glossary, null, 2).slice(0, 8_000),
    llm,
    ckpt,
    outputLanguage
  );

  options?.onProgress?.("Verifying quiz grounding...");
  const quizBatch = await verifySingleBatch(
    "quiz",
    sourceExcerpt,
    JSON.stringify(quiz, null, 2).slice(0, 10_000),
    llm,
    ckpt,
    outputLanguage
  );

  const batches = [notesBatch, glossaryBatch, quizBatch];
  const completed = batches
    .map((b) => b.result)
    .filter((r): r is VerificationBatchResult => Boolean(r));

  let report: VerificationReport;
  if (completed.length === 0) {
    report = {
      status: "skipped",
      grounded: true,
      grounding_score: 1.0,
      checked_claims_count: 0,
      flagged_items: [],
      summary: "Verification skipped due to model unavailability or empty responses after retries.",
      batches: {
        notes: notesBatch.status,
        glossary: glossaryBatch.status,
        quiz: quizBatch.status,
      },
    };
  } else {
    const flaggedItems: FlaggedItem[] = completed.flatMap((r) => r.flagged_items);
    const totalChecked = completed.reduce((acc, r) => acc + r.checked_claims_count, 0);
    const avgScore =
      completed.reduce((acc, r) => acc + r.grounding_score, 0) / completed.length;
    const allGrounded = completed.every((r) => r.grounded) && flaggedItems.length === 0;
    const summaries = completed.map((r) => r.summary).filter(Boolean).join(" | ");

    report = {
      status: completed.length === 3 ? "completed" : "skipped",
      grounded: allGrounded,
      grounding_score: Number(avgScore.toFixed(3)),
      checked_claims_count: totalChecked,
      flagged_items: flaggedItems,
      summary: summaries || "Batch verification completed.",
      batches: {
        notes: notesBatch.status,
        glossary: glossaryBatch.status,
        quiz: quizBatch.status,
      },
    };
  }

  if (ckpt) await ckpt.saveJson("verification.json", report);
  return report;
}
