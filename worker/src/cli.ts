import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { DifficultyFilter, LanguageHint, ScriptPreference } from "@lecture-assistant/shared";
import { loadSettings } from "./config.js";
import { runAudioPipeline, runTextPipeline } from "./pipeline.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      audio: { type: "string" },
      text: { type: "string" },
      "text-file": { type: "string" },
      title: { type: "string", default: "Lecture Study Notes" },
      subject: { type: "string", default: "" },
      language: { type: "string", default: "mixed" },
      script: { type: "string", default: "auto" },
      terms: { type: "string", default: "" },
      "num-questions": { type: "string", default: "6" },
      difficulty: { type: "string", default: "mixed" },
      topic: { type: "string" },
      "run-id": { type: "string" },
      "out-dir": { type: "string" },
    },
    strict: true,
  });

  if (!values.audio && !values.text && !values["text-file"]) {
    console.error("Usage: cli --audio <path> | --text <str> | --text-file <path> [options]");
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

  const options = {
    title: values.title ?? "Lecture Study Notes",
    subject: values.subject ?? "",
    language: (values.language as LanguageHint) ?? "mixed",
    scriptPreference: (values.script as ScriptPreference) ?? "auto",
    technicalTerms: terms,
    numQuestions: Number(values["num-questions"] ?? "6"),
    difficulty: (values.difficulty as DifficultyFilter) ?? "mixed",
    topic: values.topic,
    runId: values["run-id"],
  };

  const log = (msg: string) => console.log(msg);

  const result = values.audio
    ? await runAudioPipeline(resolveInputPath(values.audio), { settings, options, onProgress: log })
    : await runTextPipeline(
        values.text ?? fs.readFileSync(resolveInputPath(values["text-file"]!), "utf-8"),
        { settings, options, onProgress: log }
      );

  const summary = {
    runId: result.runId,
    runDir: result.runDir,
    notesFile: path.join(result.runDir, "notes.md"),
    glossaryTerms: result.notes.glossary.length,
    practiceQuestions: result.practiceQuestions.questions.length,
    quizQuestions: result.quiz.questions.length,
    verificationStatus: result.verification.status,
    grounded: result.verification.grounded,
    groundingScore: result.verification.grounding_score,
    flaggedItems: result.verification.flagged_items.length,
    whisperModels: result.transcript?.modelsUsed ?? [],
    notices: result.notices,
  };

  console.log("\n=== PIPELINE COMPLETE ===");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("CLI Error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
