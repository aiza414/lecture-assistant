"use client";

import { useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import {
  AlertTriangle,
  BookMarked,
  Check,
  Copy,
  Download,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { slugifyHeading } from "@lecture-assistant/shared";
import { buildMarkdownExport, slugifyFilename } from "@/lib/exportMarkdown";
import type { LectureRow, NotesRow, QuizRow } from "@/lib/types";

interface NotesViewerProps {
  lecture: LectureRow;
  notes: NotesRow;
  quiz: QuizRow | null;
}

interface TocEntry {
  level: 2 | 3;
  text: string;
  id: string;
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    const el = node as { props?: { children?: ReactNode } };
    return extractText(el.props?.children);
  }
  return "";
}

function extractToc(markdown: string): TocEntry[] {
  const entries: TocEntry[] = [];
  const seen = new Map<string, number>();

  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/^(#{2,3})\s+(.*)$/);
    if (!match) continue;
    const level = match[1].length as 2 | 3;
    const text = match[2].trim();
    const base = slugifyHeading(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const id = count === 0 ? base : `${base}-${count}`;
    entries.push({ level, text, id });
  }
  return entries;
}

export function NotesViewer({ lecture, notes, quiz }: NotesViewerProps) {
  const [copied, setCopied] = useState(false);
  const [showExcluded, setShowExcluded] = useState(false);
  const [showVerificationDetails, setShowVerificationDetails] = useState(false);

  const tocEntries = useMemo(() => extractToc(notes.notes_markdown), [notes.notes_markdown]);
  const fullMarkdown = useMemo(() => buildMarkdownExport(lecture, notes, quiz), [lecture, notes, quiz]);

  // Reset per render so duplicate heading text resolves deterministically in document order.
  const seenHeadingSlugs = new Map<string, number>();

  function resolveHeadingId(children: ReactNode): string {
    const txt = extractText(children).trim();
    const base = slugifyHeading(txt);
    const count = seenHeadingSlugs.get(base) ?? 0;
    seenHeadingSlugs.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  }

  function handleDownload() {
    const blob = new Blob([fullMarkdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = slugifyFilename(lecture.title);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function handleCopy() {
    await navigator.clipboard.writeText(fullMarkdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  const report = notes.verification_report;
  const groundingPct =
    report && typeof report.grounding_score === "number"
      ? Math.round(report.grounding_score * 100)
      : null;

  return (
    <div className="space-y-6">
      {(lecture.has_missing_visual_cue || (lecture.notices && lecture.notices.length > 0)) && (
        <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900">
          {lecture.has_missing_visual_cue && (
            <div className="flex items-start gap-2 font-medium">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <span>
                The speaker referenced on-screen slides, diagrams, or board equations not visible in audio-only input.
              </span>
            </div>
          )}
          {lecture.notices?.map((n, idx) => (
            <div key={idx} className="pl-6 text-amber-800">
              • {n}
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {groundingPct !== null && (
            <button
              type="button"
              onClick={() => setShowVerificationDetails((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-medium ${
                report.grounded
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : "border-amber-200 bg-amber-50 text-amber-700"
              }`}
            >
              {report.grounded ? (
                <ShieldCheck className="h-3.5 w-3.5" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5" />
              )}
              <span>
                Grounding: {groundingPct}% ({report.checked_claims_count} claims)
              </span>
            </button>
          )}
          {notes.glossary?.length > 0 && (
            <a
              href="#glossary-section"
              className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 font-medium text-slate-700 hover:bg-slate-100"
            >
              <BookMarked className="h-3.5 w-3.5" />
              <span>{notes.glossary.length} Glossary Terms</span>
            </a>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? "Copied" : "Copy .md"}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export Markdown</span>
          </button>
        </div>
      </div>

      {showVerificationDetails && report && (
        <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-700">
          <div className="font-semibold text-slate-900">Verification Summary</div>
          <p>{report.summary}</p>
          {report.flagged_items?.length > 0 && (
            <ul className="space-y-1.5 pt-1">
              {report.flagged_items.map((item, idx) => (
                <li key={idx} className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">
                  <strong>
                    [{item.target}] {item.location}:
                  </strong>{" "}
                  {item.claim} — <em>{item.reason}</em>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[240px_1fr]">
        {tocEntries.length > 0 && (
          <aside className="hidden lg:block">
            <div className="sticky top-20 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">
                Contents
              </div>
              <nav className="space-y-1 text-xs">
                {tocEntries.map((item) => (
                  <a
                    key={item.id}
                    href={`#${item.id}`}
                    className={`block truncate rounded px-2 py-1 text-slate-600 hover:bg-slate-100 hover:text-slate-900 ${
                      item.level === 3 ? "pl-5 text-slate-500" : "font-medium"
                    }`}
                  >
                    {item.text}
                  </a>
                ))}
              </nav>
            </div>
          </aside>
        )}

        <div className="min-w-0 space-y-6">
          <article className="markdown-notes rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
            <ReactMarkdown
              remarkPlugins={[remarkGfm, remarkMath]}
              rehypePlugins={[rehypeKatex]}
              components={{
                h2: ({ children }) => (
                  <h2 id={resolveHeadingId(children)} className="scroll-mt-20">
                    {children}
                  </h2>
                ),
                h3: ({ children }) => (
                  <h3 id={resolveHeadingId(children)} className="scroll-mt-20">
                    {children}
                  </h3>
                ),
                p: ({ children }) => <p dir="auto">{children}</p>,
                li: ({ children }) => <li dir="auto">{children}</li>,
                blockquote: ({ children }) => <blockquote dir="auto">{children}</blockquote>,
              }}
            >
              {notes.notes_markdown}
            </ReactMarkdown>
          </article>

          {Array.isArray(notes.glossary) && notes.glossary.length > 0 && (
            <section
              id="glossary-section"
              className="scroll-mt-20 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
            >
              <h2 className="mb-4 text-lg font-bold text-slate-900">Glossary</h2>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-600">
                      <th className="px-3 py-2.5 font-semibold">Term</th>
                      <th className="px-3 py-2.5 font-semibold">Definition</th>
                      <th className="px-3 py-2.5 font-semibold">Location</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {notes.glossary.map((item, idx) => (
                      <tr key={`${item.term}-${idx}`} className="align-top">
                        <td className="px-3 py-2.5 font-semibold text-slate-900">{item.term}</td>
                        <td className="px-3 py-2.5 text-slate-700">{item.definition}</td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono text-xs text-slate-500">
                          {item.location}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {notes.excluded_markdown?.trim() && (
            <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <button
                type="button"
                onClick={() => setShowExcluded((v) => !v)}
                className="flex w-full items-center justify-between text-left text-sm font-semibold text-slate-800"
              >
                <span>Excluded / Off-Topic & Administrative Remarks</span>
                <span className="text-xs font-medium text-blue-600">
                  {showExcluded ? "Hide" : "Show"}
                </span>
              </button>
              {showExcluded && (
                <div
                  dir="auto"
                  className="markdown-notes mt-4 border-t border-slate-100 pt-4 text-sm text-slate-700"
                >
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {notes.excluded_markdown}
                  </ReactMarkdown>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
