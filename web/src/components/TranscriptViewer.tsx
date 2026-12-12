"use client";

import { useMemo, useState } from "react";
import { formatTimestamp } from "@lecture-assistant/shared";
import { Search, Star } from "lucide-react";
import type { TranscriptSegmentRow } from "@/lib/types";

interface TranscriptViewerProps {
  segments: TranscriptSegmentRow[];
}

export function TranscriptViewer({ segments }: TranscriptViewerProps) {
  const [search, setSearch] = useState("");
  const [showDiff, setShowDiff] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return segments;
    return segments.filter(
      (s) =>
        s.text.toLowerCase().includes(q) ||
        (s.original_text ?? "").toLowerCase().includes(q)
    );
  }, [segments, search]);

  if (segments.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
        No timestamped transcript segments saved for this lecture.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            placeholder="Search transcript..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm focus:border-blue-500 focus:outline-none"
          />
        </div>
        <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
          <input
            type="checkbox"
            checked={showDiff}
            onChange={(e) => setShowDiff(e.target.checked)}
            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
          />
          <span>Show original ASR text when corrected</span>
        </label>
      </div>

      <div className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-white shadow-sm">
        {filtered.map((seg) => {
          const wasCorrected =
            seg.original_text && seg.original_text.trim() !== seg.text.trim();

          return (
            <div
              key={seg.id}
              className={`p-4 ${
                seg.is_important_callout ? "bg-amber-50/50" : ""
              }`}
            >
              <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-slate-700">
                  {formatTimestamp(seg.start_sec)} – {formatTimestamp(seg.end_sec)}
                </span>
                <span className="rounded bg-blue-50 px-2 py-0.5 font-medium text-blue-700">
                  {seg.classification}
                </span>
                {seg.is_important_callout && (
                  <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-2 py-0.5 font-medium text-amber-800">
                    <Star className="h-3 w-3" />
                    Important
                  </span>
                )}
                {seg.flags?.map((flag) => (
                  <span
                    key={flag}
                    className="rounded bg-slate-100 px-2 py-0.5 text-slate-600"
                  >
                    {flag}
                  </span>
                ))}
                {seg.whisper_model && (
                  <span className="ml-auto text-[11px] text-slate-400">
                    {seg.whisper_model}
                  </span>
                )}
              </div>

              <p dir="auto" className="text-sm leading-relaxed text-slate-800">{seg.text}</p>

              {showDiff && wasCorrected && (
                <p dir="auto" className="mt-1.5 rounded bg-slate-50 px-2.5 py-1.5 text-xs text-slate-500">
                  <strong>Original ASR:</strong> {seg.original_text}
                  {seg.correction_confidence !== null && (
                    <span className="ml-2 text-slate-400">
                      (conf: {Math.round(seg.correction_confidence * 100)}%)
                    </span>
                  )}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
