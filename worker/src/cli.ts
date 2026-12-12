import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  normalizeLanguageHint,
  normalizeScriptPreference,
  type DifficultyFilter,
} from "@lecture-assistant/shared";
import { loadSettings } from "./config.js";
import { extractTextFromDocument } from "./documents.js";
import {
  runAudioPipeline,
  runDocumentPipeline,
  runTextPipeline,
  runUrlPipeline,
  type PipelineOutput,
} from "./pipeline.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      audio: { type: "string" },
      doc: { type: "string" },
      text: { type: "string" },
      "text-file": { type: "string" },
      title: { type: "string", default: "Lecture Study Notes" },
      subject: { type: "string", default: "" },
      language: { type: "string", default: "mixed" },
      script: { type: "string", default: "mixed" },
      terms: { type: "string", default: "" },
      "ref-url": { type: "string" },
      "ref-file": { type: "string" },
      "num-questions": { type: "string", default: "6" },
      difficulty: { type: "string", default: "mixed" },
      topic: { type: "string" },
      "run-id": { type: "string" },
      "out-dir": { type: "string" },
    },
    strict: true,
  });

  if (!values.url && !values.audio && !values.doc && !values.text && !values["text-file"]) {
    console.error(
      "Usage: cli (--url <url> | --audio <path> | --doc <path> | --text <str> | --text-file <path>) [options]"
    );
    process.exit(1);
  }

  const baseCwd = process.env.INIT_CWD || process.cwd();
  const resolveInputPath = (p: string) => (path.isAbsolute(p) ? p : path.resolve(baseCwd, p));

  const settings = loadSettings();
  if (values["out-dir"]) {
    settings.workDir = resolveInputPath(values["out-dir"]);
  }

  const terms = (values.terms ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  let referenceText: string | undefined;
  if (values["ref-file"]) {
    const refExtracted = await extractTextFromDocument(resolveInputPath(values["ref-file"]));
    referenceText = refExtracted.text;
  }

  const options = {
    title: values.title ?? "Lecture Study Notes",
    subject: values.subject ?? "",
    language: normalizeLanguageHint(values.language),
    scriptPreference: normalizeScriptPreference(values.script),
    technicalTerms: terms,
    referenceText,
    referenceUrl: values["ref-url"],
    numQuestions: Number(values["num-questions"] ?? "6"),
    difficulty: (values.difficulty as DifficultyFilter) ?? "mixed",
    topic: values.topic,
    runId: values["run-id"],
  };

  const log = (msg: string) => console.log(msg);

  let result: PipelineOutput;
  if (values.url) {
    result = await runUrlPipeline(values.url, { settings, options, onProgress: log });
  } else if (values.audio) {
    result = await runAudioPipeline(resolveInputPath(values.audio), { settings, options, onProgress: log });
  } else if (values.doc) {
    result = await runDocumentPipeline(resolveInputPath(values.doc), { settings, options, onProgress: log });
  } else {
    const rawText = values.text ?? fs.readFileSync(resolveInputPath(values["text-file"]!), "utf-8");
    result = await runTextPipeline(rawText, { settings, options, onProgress: log });
  }

  const summary = {
    runId: result.runId,
    runDir: result.runDir,
    sourceKind: result.sourceKind,
    partial: result.partial ?? false,
    failedStep: result.failedStep ?? null,
    notesFile: result.notes ? path.join(result.runDir, "notes.md") : null,
    termHintsCount: result.termHints.length,
    glossaryTerms: result.notes?.glossary.length ?? 0,
    practiceQuestions: result.practiceQuestions?.questions.length ?? 0,
    quizQuestions: result.quiz?.questions.length ?? 0,
    verificationStatus: result.verification?.status ?? "skipped",
    grounded: result.verification?.grounded ?? false,
    groundingScore: result.verification?.grounding_score ?? 0,
    flaggedItems: result.verification?.flagged_items.length ?? 0,
    whisperModels: result.transcript?.modelsUsed ?? [],
    stepTimings: result.stepTimings,
    notices: result.notices,
  };

  console.log("\n=== PIPELINE COMPLETE ===");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("CLI Error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
