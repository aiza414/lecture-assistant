import { normalizeScriptPreference, type ScriptPreference } from "@lecture-assistant/shared";

export function isMediaSourceKind(sourceKind: string): boolean {
  const norm = sourceKind.trim().toLowerCase();
  return norm === "audio" || norm === "video" || norm === "transcript";
}

/**
 * Deterministically detect document language:
 * Urdu if strictly more than 30% of Unicode letters are Arabic-script; otherwise English.
 */
export function detectDocumentLanguage(text: string): "english" | "urdu" {
  let totalLetters = 0;
  let arabicLetters = 0;
  for (const ch of text) {
    if (/\p{L}/u.test(ch)) {
      totalLetters++;
      if (/\p{Script=Arabic}/u.test(ch)) {
        arabicLetters++;
      }
    }
  }
  if (totalLetters === 0) return "english";
  return arabicLetters / totalLetters > 0.3 ? "urdu" : "english";
}

/**
 * Resolve output language mode:
 * - Documents (PDF/DOCX/PPTX/TXT/pasted text/web pages): ignore scriptPreference, detect deterministically.
 * - Audio/video/transcript: scriptPreference controls everything.
 */
export function resolveOutputLanguage(
  sourceKind: string,
  sourceText: string,
  scriptPreference?: ScriptPreference
): ScriptPreference {
  if (!isMediaSourceKind(sourceKind)) {
    return detectDocumentLanguage(sourceText);
  }
  return normalizeScriptPreference(scriptPreference);
}

const PRESERVE_SHARED_ELEMENTS =
  "Always keep technical terms, code, formulas/LaTeX (`$...$` / `$$...$$`), proper names, numbers, units, `[unclear at ...]` markers, and Markdown tables unchanged in English letters / standard notation. Never invent content.";

function buildOutputLanguageInstruction(
  outputLanguage: ScriptPreference,
  scopeLabel: string
): string {
  if (outputLanguage === "urdu") {
    return `OUTPUT LANGUAGE — URDU SCRIPT: Write ${scopeLabel} in natural academic Urdu using Urdu/Arabic script (اردو). NEVER use Roman Urdu. ${PRESERVE_SHARED_ELEMENTS}`;
  }
  if (outputLanguage === "mixed") {
    return `OUTPUT LANGUAGE — MIXED (URDU + ENGLISH): Follow the speaker's natural mix for ${scopeLabel}: write Urdu parts in Urdu/Arabic script (اردو) and keep English parts and all technical terms in English letters. NEVER use Roman Urdu. ${PRESERVE_SHARED_ELEMENTS}`;
  }
  return `OUTPUT LANGUAGE — ENGLISH ONLY: Write ${scopeLabel} strictly in clear academic English ONLY (never include Urdu/Arabic-script characters or Roman Urdu; translate any Urdu into clear English). ${PRESERVE_SHARED_ELEMENTS}`;
}

export function buildNotesSystemPrompt(
  sourceKind: string,
  outputLanguage: ScriptPreference = "english"
): string {
  const isMedia = isMediaSourceKind(sourceKind);
  const locationRule = isMedia
    ? "Add a timestamp in parentheses `(hh:mm:ss)` to EVERY `##` and `###` section heading."
    : "Keep page/slide/section numbers as section markers: add `(Page N)`, `(Slide N)`, or `(Section N)` in parentheses to EVERY `##` and `###` section heading.";

  const unclearRule = isMedia
    ? "If any part of the source is unclear, garbled, or low-confidence, write `[unclear at hh:mm:ss]` instead of translating or guessing."
    : "If any part of the document is garbled or unreadable, write `[unclear at page N]` (or `[unclear at slide N]` / `[unclear]`) instead of translating or guessing.";

  const rules: string[] = [
    "You are an expert academic note-taker producing comprehensive, detailed STUDY NOTES (NOT a summary).",
    "Strictly follow every rule:",
    "1. Keep EVERY definition, formula, worked example, date, name, number, and step-by-step process.",
    "2. Follow the source's exact original order.",
    "3. Remove ONLY filler: repetition, jokes, greetings, intro chatter (e.g. salam, 'Lecture begins', mic checks), administrative chatter, and noise.",
    "4. Never merge several distinct ideas into a single line—use separate bullets/lines without repeating bullets.",
    "5. Mark points the lecturer emphasizes or repeats as important using callouts: `> **Important:** ...`.",
    `6. ${locationRule}`,
    "7. Use Markdown (`##` for major topics, `###` for subtopics), Markdown tables for comparisons, and LaTeX (`$...$` / `$$...$$`) for mathematical formulas.",
    `8. ${unclearRule}`,
    `9. ${buildOutputLanguageInstruction(outputLanguage, "all study notes, headings, bullets, and callouts")}`,
    "10. Do NOT invent facts outside the provided chunk. Keep technical terminology accurate even in Urdu-English code-mixed text.",
    "11. Do NOT create empty sections, noise sections, or sections for greetings/intro chatter.",
  ];

  if (isMedia) {
    rules.push(
      "12. If a `[No speech hh:mm:ss-hh:mm:ss]` marker appears, preserve one exact line `[No speech hh:mm:ss-hh:mm:ss: possibly board work or screen content not in the audio]` and NEVER invent content for that gap.",
      "13. Preserve any `(possible misstatement or transcription error)` or `[low-confidence negation]` warnings if present.",
      "14. Return PLAIN MARKDOWN directly (NO JSON wrapper, NO outer ```markdown``` code fence, NO H1 `#` title)."
    );
  } else {
    rules.push(
      "12. Return PLAIN MARKDOWN directly (NO JSON wrapper, NO outer ```markdown``` code fence, NO H1 `#` title)."
    );
  }

  return rules.join("\n");
}

export function buildGlossarySystemPrompt(
  outputLanguage: ScriptPreference = "english"
): string {
  return [
    "Extract a Key-Terms Glossary strictly from the provided finished study notes.",
    buildOutputLanguageInstruction(outputLanguage, "all glossary definitions (and non-technical Urdu terms when in Urdu/mixed mode)"),
    "Include ONLY terms the lecturer/author explicitly defined or emphasized in the notes.",
    "Every definition must be supported strictly by the source notes (no outside knowledge) and avoid duplicates.",
    "Use section-level locations (the section heading timestamp e.g. `00:01:30` or `Page 3` / `Slide 5` where the term is covered).",
    "Return ONLY valid JSON matching `{ \"terms\": [{ \"term\": string, \"definition\": string, \"location\": string }] }`.",
  ].join(" ");
}

export const GLOSSARY_SYSTEM_PROMPT = buildGlossarySystemPrompt("english");

export function buildPracticeQuestionsSystemPrompt(
  outputLanguage: ScriptPreference = "english"
): string {
  return [
    "Generate high-quality practice questions using ONLY lecture content explicitly present in the FINISHED STUDY NOTES (never use outside knowledge or invent facts).",
    buildOutputLanguageInstruction(outputLanguage, "every question prompt, answer, and explanation"),
    "Include a balanced mix of question_type: 'recall', 'conceptual' (why/how), and 'application'.",
    "Every question MUST cite the exact source_section heading and source_timestamp/location from the notes verbatim.",
    "Return ONLY valid JSON with `{ \"questions\": [{ \"id\": number, \"question_type\": \"recall\"|\"conceptual\"|\"application\", \"prompt\": string, \"answer\": string, \"explanation\": string, \"difficulty\": \"easy\"|\"medium\"|\"hard\", \"source_section\": string, \"source_timestamp\": string }] }`.",
  ].join(" ");
}

export const PRACTICE_QUESTIONS_SYSTEM_PROMPT = buildPracticeQuestionsSystemPrompt("english");

export function buildQuizSystemPrompt(
  outputLanguage: ScriptPreference = "english"
): string {
  return [
    "Generate an interactive gradable quiz strictly from the FINISHED STUDY NOTES.",
    "Requirements:",
    `1. ${buildOutputLanguageInstruction(outputLanguage, "the title, prompts, MCQ options, short_answer answers, and explanations")}`,
    "2. Mix question_type across 'recall', 'conceptual' (why/how), and 'application'.",
    "3. Mix format across 'mcq' (4 distinct plausible options), 'true_false' (options=['True','False']), and 'short_answer' (options=null).",
    "4. For 'mcq' and 'true_false', correct_answer MUST match one of the options verbatim.",
    "5. Every question MUST include: id (1-based integer), question_type, format, prompt, options, correct_answer, explanation, difficulty ('easy'|'medium'|'hard'), source_section (matching a heading in the notes verbatim), and source_timestamp (e.g. '00:02:15' or 'Page 1').",
    "6. Return ONLY valid JSON matching `{ \"title\": string, \"difficulty_filter\": string, \"topic_filter\": string|null, \"questions\": [...] }`.",
  ].join(" ");
}

export const QUIZ_SYSTEM_PROMPT = buildQuizSystemPrompt("english");

export function buildVerifyBatchSystemPrompt(outputLanguage?: ScriptPreference): string {
  const lines = [
    "You are a strict fact-grounding auditor.",
    "Compare the target generated section (notes, glossary, or quiz) against the ORIGINAL SOURCE TEXT.",
    "Check definitions, numbers, dates, formulas, names, and answers.",
    "Judge MEANING and factual accuracy, NOT exact wording or language/script: faithful translations or cross-language renderings (e.g., Urdu source rendered in English, or English/code-mixed source rendered in Urdu script) with technical terms, code, formulas, names, numbers, and units preserved in English/standard notation are grounded and MUST NOT be flagged.",
    "Flag ONLY claims or answers that are fabricated, distorted, or unsupported in meaning by the source text.",
    "Important: Glossary timestamps/locations are section-level (referring to the section heading timestamp or page/slide number); do NOT flag a glossary term just because its location is a section-level timestamp rather than an exact word-level timestamp.",
    "Do NOT flag valid formatting, section headings, `[unclear at ...]` markers, or `[No speech ...]` markers.",
    "Return ONLY valid JSON matching `{ \"grounded\": boolean, \"grounding_score\": number (0-1), \"checked_claims_count\": number, \"flagged_items\": [{ \"target\": \"notes\"|\"glossary\"|\"quiz\", \"location\": string, \"claim\": string, \"reason\": string }], \"summary\": string }`.",
  ];
  if (outputLanguage) {
    lines.splice(
      4,
      0,
      `Expected target output language mode: ${outputLanguage}.`
    );
  }
  return lines.join(" ");
}

export const VERIFY_BATCH_SYSTEM_PROMPT = buildVerifyBatchSystemPrompt();

export const SEGMENT_CLASSIFICATION_SYSTEM_PROMPT = [
  "You are classifying timestamped lecture transcript segments.",
  "For each segment index, assign:",
  "- classification: 'lecture_content' (teaching, examples, formulas, definitions, Q&A about subject), 'administrative' (greetings like salam/assalamu alaikum, 'Lecture begins', roll call, deadlines, syllabus logistics, mic checks, breaks), 'off_topic' (jokes, intro/outro small talk, unrelated chatter), or 'unclear' (unintelligible/garbled speech).",
  "- is_important_callout: true if it is an exam hint, deadline, or 'this is important' / 'star mark' emphasis (even if administrative like an exam deadline!).",
  "- possible_misstatement: true ONLY if the statement clearly contradicts well-established basic facts (e.g. 'water boils at 500 C' or 'force equals mass divided by acceleration') so it can be flagged without altering the spoken words.",
  "Return ONLY valid JSON matching `{ \"items\": [{ \"index\": number, \"classification\": string, \"is_important_callout\": boolean, \"possible_misstatement\": boolean, \"reason\": string }] }`.",
].join("\n");
