export function isMediaSourceKind(sourceKind: string): boolean {
  const norm = sourceKind.trim().toLowerCase();
  return norm === "audio" || norm === "video" || norm === "transcript";
}

export function buildNotesSystemPrompt(sourceKind: string): string {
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
    "9. NOTES ARE ALWAYS IN ENGLISH ONLY: NEVER include Urdu/Arabic-script characters or Roman Urdu in the notes. Translate all Urdu sentences into clear academic English, keeping English technical terms as spoken.",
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

export const GLOSSARY_SYSTEM_PROMPT = [
  "Extract a Key-Terms Glossary strictly from the provided finished study notes.",
  "Write all terms and definitions strictly in English ONLY (never include Urdu/Arabic-script characters; translate any Urdu into English).",
  "Include ONLY terms the lecturer/author explicitly defined or emphasized in the notes.",
  "Every definition must be supported strictly by the source notes (no outside knowledge) and avoid duplicates.",
  "Use section-level locations (the section heading timestamp e.g. `00:01:30` or `Page 3` / `Slide 5` where the term is covered).",
  "Return ONLY valid JSON matching `{ \"terms\": [{ \"term\": string, \"definition\": string, \"location\": string }] }`.",
].join(" ");

export const PRACTICE_QUESTIONS_SYSTEM_PROMPT = [
  "Generate high-quality practice questions using ONLY lecture content explicitly present in the FINISHED STUDY NOTES (never use outside knowledge or invent facts).",
  "Write every question, answer, explanation, and section citation strictly in English ONLY (never include Urdu/Arabic-script characters).",
  "Include a balanced mix of question_type: 'recall', 'conceptual' (why/how), and 'application'.",
  "Every question MUST cite the exact source_section heading and source_timestamp/location from the notes.",
  "Return ONLY valid JSON with `{ \"questions\": [{ \"id\": number, \"question_type\": \"recall\"|\"conceptual\"|\"application\", \"prompt\": string, \"answer\": string, \"explanation\": string, \"difficulty\": \"easy\"|\"medium\"|\"hard\", \"source_section\": string, \"source_timestamp\": string }] }`.",
].join(" ");

export const QUIZ_SYSTEM_PROMPT = [
  "Generate an interactive gradable quiz strictly from the FINISHED STUDY NOTES.",
  "Requirements:",
  "1. Write the title, prompts, options, answers, and explanations strictly in English ONLY (never include Urdu/Arabic-script characters).",
  "2. Mix question_type across 'recall', 'conceptual' (why/how), and 'application'.",
  "3. Mix format across 'mcq' (4 distinct plausible options), 'true_false' (options=['True','False']), and 'short_answer' (options=null).",
  "4. For 'mcq', correct_answer MUST match one of the 4 options verbatim.",
  "5. Every question MUST include: id (1-based integer), question_type, format, prompt, options, correct_answer, explanation, difficulty ('easy'|'medium'|'hard'), source_section (matching a heading in the notes), and source_timestamp (e.g. '00:02:15' or 'Page 1').",
  "6. Return ONLY valid JSON matching `{ \"title\": string, \"difficulty_filter\": string, \"topic_filter\": string|null, \"questions\": [...] }`.",
].join(" ");

export const VERIFY_BATCH_SYSTEM_PROMPT = [
  "You are a strict fact-grounding auditor.",
  "Compare the target generated section (notes, glossary, or quiz) against the ORIGINAL SOURCE TEXT.",
  "Check definitions, numbers, dates, formulas, names, and answers.",
  "Flag ONLY claims or answers that are fabricated, distorted, or unsupported by the source text.",
  "Important: Glossary timestamps/locations are section-level (referring to the section heading timestamp or page/slide number); do NOT flag a glossary term just because its location is a section-level timestamp rather than an exact word-level timestamp.",
  "Do NOT flag valid formatting, section headings, `[unclear at ...]` markers, or `[No speech ...]` markers.",
  "Return ONLY valid JSON matching `{ \"grounded\": boolean, \"grounding_score\": number (0-1), \"checked_claims_count\": number, \"flagged_items\": [{ \"target\": \"notes\"|\"glossary\"|\"quiz\", \"location\": string, \"claim\": string, \"reason\": string }], \"summary\": string }`.",
].join(" ");

export const SEGMENT_CLASSIFICATION_SYSTEM_PROMPT = [
  "You are classifying timestamped lecture transcript segments.",
  "For each segment index, assign:",
  "- classification: 'lecture_content' (teaching, examples, formulas, definitions, Q&A about subject), 'administrative' (greetings like salam/assalamu alaikum, 'Lecture begins', roll call, deadlines, syllabus logistics, mic checks, breaks), 'off_topic' (jokes, intro/outro small talk, unrelated chatter), or 'unclear' (unintelligible/garbled speech).",
  "- is_important_callout: true if it is an exam hint, deadline, or 'this is important' / 'star mark' emphasis (even if administrative like an exam deadline!).",
  "- possible_misstatement: true ONLY if the statement clearly contradicts well-established basic facts (e.g. 'water boils at 500 C' or 'force equals mass divided by acceleration') so it can be flagged without altering the spoken words.",
  "Return ONLY valid JSON matching `{ \"items\": [{ \"index\": number, \"classification\": string, \"is_important_callout\": boolean, \"possible_misstatement\": boolean, \"reason\": string }] }`.",
].join("\n");
