import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import mammoth from "mammoth";
import officeParser from "officeparser";
import pdfParse from "pdf-parse/lib/pdf-parse.js";

export class DocumentExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentExtractionError";
  }
}

export type DocumentKind = "pdf" | "docx" | "pptx" | "txt";

export interface ExtractedDocument {
  kind: DocumentKind;
  text: string;
}

function extractXmlTextTags(xml: string): string {
  const matches = [...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)];
  return matches
    .map((m) =>
      m[1]
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .trim()
    )
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPptxSlidesWithMarkers(zipBuf: Buffer): string | null {
  if (zipBuf.length < 4 || zipBuf[0] !== 0x50 || zipBuf[1] !== 0x4b) {
    return null;
  }
  const slides: Array<{ num: number; text: string }> = [];
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compression = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (dataStart + compSize > zipBuf.length) break;

    const entryName = zipBuf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const slideMatch = entryName.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
    if (slideMatch) {
      const payload = zipBuf.subarray(dataStart, dataStart + compSize);
      try {
        const xmlBuf =
          compression === 0 ? payload : compression === 8 ? zlib.inflateRawSync(payload) : null;
        if (xmlBuf) {
          const text = extractXmlTextTags(xmlBuf.toString("utf8"));
          if (text) {
            slides.push({ num: Number(slideMatch[1]), text });
          }
        }
      } catch {
        // Ignore individual slide decompression failures and fall back to officeparser output
      }
    }
    offset = dataStart + compSize;
  }

  if (slides.length === 0) return null;
  slides.sort((a, b) => a.num - b.num);
  return slides.map((s) => `[Slide ${s.num}]\n${s.text}`).join("\n\n");
}

export async function extractTextFromDocument(
  filePath: string,
  options?: { forceKind?: DocumentKind }
): Promise<ExtractedDocument> {
  const trimmed = filePath.trim().replace(/^["']|["']$/g, "");
  const resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new DocumentExtractionError(`Document file does not exist: ${trimmed}`);
  }
  const ext = path.extname(resolved).toLowerCase();
  const kind: DocumentKind | null =
    options?.forceKind ??
    (ext === ".txt" || ext === ".md"
      ? "txt"
      : ext === ".pdf"
      ? "pdf"
      : ext === ".docx"
      ? "docx"
      : ext === ".pptx" || ext === ".ppt"
      ? "pptx"
      : null);

  if (kind === "txt") {
    const text = fs.readFileSync(resolved, "utf-8").trim();
    if (!text) throw new DocumentExtractionError(`Text file is empty: ${path.basename(resolved)}`);
    return { kind: "txt", text };
  }

  if (kind === "pdf") {
    const buf = fs.readFileSync(resolved);
    let pageCounter = 0;
    let data: { text?: string };
    try {
      data = await pdfParse(buf, {
        pagerender: async (pageData: { getTextContent: () => Promise<{ items: Array<{ str?: string }> }> }) => {
          pageCounter += 1;
          const content = await pageData.getTextContent();
          const pageText = content.items.map((it) => it.str ?? "").join(" ").replace(/\s+/g, " ").trim();
          return pageText ? `\n\n[Page ${pageCounter}]\n${pageText}` : "";
        },
      });
    } catch {
      throw new DocumentExtractionError("PDF could not be read; upload a text version");
    }
    const text = (data.text ?? "").trim();
    const meaningfulChars = text.replace(/\[Page\s+\d+\]/gi, "").replace(/\s+/g, "").length;
    if (meaningfulChars === 0) {
      throw new DocumentExtractionError(
        `No text layer found in PDF '${path.basename(resolved)}' (this appears to be a scanned/image-only PDF; OCR is not supported). Please provide a text-based PDF or a text version (.txt, .docx, or pasted text).`
      );
    }
    return { kind: "pdf", text };
  }

  if (kind === "docx") {
    const res = await mammoth.extractRawText({ path: resolved });
    const text = (res.value ?? "").trim();
    if (!text) {
      throw new DocumentExtractionError(`No extractable text found in DOCX '${path.basename(resolved)}'.`);
    }
    return { kind: "docx", text };
  }

  if (kind === "pptx") {
    const parsedRaw = String(await officeParser.parseOfficeAsync(resolved)).trim();
    let text = parsedRaw;
    if (!/\[Slide\s+\d+\]/i.test(text)) {
      const buf = fs.readFileSync(resolved);
      const withMarkers = extractPptxSlidesWithMarkers(buf);
      if (withMarkers) {
        text = withMarkers;
      } else if (text) {
        text = `[Slide 1]\n${text}`;
      }
    }
    if (!text) {
      throw new DocumentExtractionError(`No extractable text found in PPTX '${path.basename(resolved)}'.`);
    }
    return { kind: "pptx", text };
  }

  throw new DocumentExtractionError(
    `Unsupported document type '${ext || "(unknown)"}'. Supported: .pdf, .docx, .pptx, .txt, .md`
  );
}
