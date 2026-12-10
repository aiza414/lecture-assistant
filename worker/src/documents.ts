import fs from "node:fs";
import path from "node:path";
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

export async function extractTextFromDocument(filePath: string): Promise<ExtractedDocument> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new DocumentExtractionError(`Document file does not exist: ${filePath}`);
  }
  const ext = path.extname(resolved).toLowerCase();

  if (ext === ".txt" || ext === ".md") {
    const text = fs.readFileSync(resolved, "utf-8").trim();
    if (!text) throw new DocumentExtractionError(`Text file is empty: ${path.basename(resolved)}`);
    return { kind: "txt", text };
  }

  if (ext === ".pdf") {
    const buf = fs.readFileSync(resolved);
    let pageCounter = 0;
    const data = await pdfParse(buf, {
      pagerender: async (pageData: { getTextContent: () => Promise<{ items: Array<{ str?: string }> }> }) => {
        pageCounter += 1;
        const content = await pageData.getTextContent();
        const pageText = content.items.map((it) => it.str ?? "").join(" ").replace(/\s+/g, " ").trim();
        return `\n\n[Page ${pageCounter}]\n${pageText}`;
      },
    });
    const text = (data.text ?? "").trim();
    if (!text) {
      throw new DocumentExtractionError(
        `No extractable text found in PDF '${path.basename(resolved)}' (it may be scanned/image-only).`
      );
    }
    return { kind: "pdf", text };
  }

  if (ext === ".docx") {
    const res = await mammoth.extractRawText({ path: resolved });
    const text = (res.value ?? "").trim();
    if (!text) {
      throw new DocumentExtractionError(`No extractable text found in DOCX '${path.basename(resolved)}'.`);
    }
    return { kind: "docx", text };
  }

  if (ext === ".pptx" || ext === ".ppt") {
    const text = String(await officeParser.parseOfficeAsync(resolved)).trim();
    if (!text) {
      throw new DocumentExtractionError(`No extractable text found in PPTX '${path.basename(resolved)}'.`);
    }
    return { kind: "pptx", text };
  }

  throw new DocumentExtractionError(
    `Unsupported document type '${ext}'. Supported: .pdf, .docx, .pptx, .txt, .md`
  );
}
