import fs from "node:fs";
import path from "node:path";
import { Readability } from "@mozilla/readability";
import * as cheerio from "cheerio";
import { JSDOM } from "jsdom";
import { Innertube } from "youtubei.js";
import { SUPPORTED_AUDIO_VIDEO_EXTENSIONS } from "./audio.js";
import { extractTextFromDocument, type DocumentKind } from "./documents.js";
import {
  readResponseTextWithLimit,
  safeFetch,
  streamResponseToFile,
  validateSafeUrl,
  type DnsLookupFn,
} from "./urlSafety.js";

export class InputRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputRoutingError";
  }
}

export interface VideoExtractor {
  canHandle(url: URL): boolean;
  extractAudioToFile(
    url: URL,
    outDir: string,
    maxBytes: number,
    timeoutMs?: number
  ): Promise<{ filePath: string; title?: string }>;
}

export type DetectedInputKind = "media" | "pdf" | "docx" | "pptx" | "txt" | "html" | "unknown";

export interface InputDetectionResult {
  kind: DetectedInputKind;
  detectedType: string;
  detectedBy: "extension" | "mime" | "magic_bytes" | "unknown";
}

export type ResolvedUrlInput =
  | {
      kind: "audio_file";
      filePath: string;
      finalUrl: string;
      detectedType: string;
      suggestedTitle?: string;
    }
  | {
      kind: "document_file";
      filePath: string;
      docKind: DocumentKind;
      finalUrl: string;
      detectedType: string;
      suggestedTitle?: string;
    }
  | {
      kind: "article_text";
      text: string;
      finalUrl: string;
      detectedType: string;
      suggestedTitle?: string;
    };

export type RoutedInput =
  | {
      route: "media";
      detectedType: string;
      chosenRoute: "media";
      mediaPath: string;
      suggestedTitle?: string;
    }
  | {
      route: "text";
      detectedType: string;
      chosenRoute: "document" | "html" | "text";
      text: string;
      sourceKind: string;
      filePath?: string;
      suggestedTitle?: string;
    };

export const SUPPORTED_DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".pptx", ".ppt", ".txt", ".md"]);
export const SUPPORTED_HTML_EXTENSIONS = new Set([".html", ".htm"]);
export const GENERIC_BINARY_EXTENSIONS = new Set(["", ".bin", ".tmp", ".dat", ".download"]);

export const SUPPORTED_FORMATS_LIST =
  "Supported formats: audio/video (.mp3, .m4a, .wav, .mp4, .mkv, .webm, .mov, .ogg, .aac, .flac), " +
  "documents (.pdf, .docx, .pptx, .txt, .md), HTML web pages, YouTube/video URLs, and pasted text";

const RESTRICTED_VIDEO_MSG =
  "Could not extract video from this link (it may require login, be private/age-gated, DRM-protected, or blocked by the platform). " +
  "Please upload the audio/video file instead (only submit content you have the right to use).";

const YOUTUBE_CLIENTS = ["ANDROID_VR", "ANDROID", "IOS"] as const;

/**
 * Normalize a local file path without splitting on commas or spaces.
 * Trims whitespace, strips matching surrounding quotes, and accepts Windows paths.
 */
export function normalizeLocalPath(rawPath: string): string {
  let cleaned = rawPath.trim();
  while (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) {
    throw new InputRoutingError("Local file path is empty.");
  }
  return cleaned;
}

export function extractYouTubeVideoId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (host === "youtu.be") {
    const seg = url.pathname.split("/").filter(Boolean)[0];
    return seg && /^[a-zA-Z0-9_-]{6,20}$/.test(seg) ? seg : null;
  }
  if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    const v = url.searchParams.get("v");
    if (v && /^[a-zA-Z0-9_-]{6,20}$/.test(v)) return v;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length >= 2 && ["shorts", "embed", "live", "v"].includes(parts[0])) {
      return /^[a-zA-Z0-9_-]{6,20}$/.test(parts[1]) ? parts[1] : null;
    }
  }
  return null;
}

export class YoutubeiVideoExtractor implements VideoExtractor {
  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    return host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be";
  }

  async extractAudioToFile(
    url: URL,
    outDir: string,
    maxBytes: number,
    timeoutMs = 90_000
  ): Promise<{ filePath: string; title?: string }> {
    const videoId = extractYouTubeVideoId(url);
    if (!videoId) {
      throw new InputRoutingError(RESTRICTED_VIDEO_MSG);
    }

    const deadline = Date.now() + timeoutMs;
    const remainingMs = () => Math.max(1000, deadline - Date.now());
    const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(`YouTube download timed out (${label}).`);
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`YouTube download timed out (${label}).`)), rem);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    let lastErr: unknown;
    try {
      const yt = await withTimeout(Innertube.create({ retrieve_player: false }), "init");
      for (const client of YOUTUBE_CLIENTS.slice(0, 3)) {
        if (Date.now() >= deadline) break;
        let outPath: string | null = null;
        try {
          const info = await withTimeout(yt.getBasicInfo(videoId, { client }), `info:${client}`);
          const title = info.basic_info?.title?.trim() || undefined;
          const format = info.chooseFormat({ type: "audio", quality: "best" });
          const mime = String(format?.mime_type ?? "").toLowerCase();
          const ext = mime.includes("webm") ? ".webm" : ".m4a";

          const stream = await withTimeout(
            yt.download(videoId, { type: "audio", quality: "best", client }),
            `stream:${client}`
          );

          fs.mkdirSync(outDir, { recursive: true });
          outPath = path.join(outDir, `video_audio${ext}`);
          const ws = fs.createWriteStream(outPath);
          const reader = stream.getReader();
          let total = 0;

          try {
            while (true) {
              const rem = remainingMs();
              if (Date.now() >= deadline) {
                await reader.cancel().catch(() => {});
                throw new Error("YouTube audio download exceeded time limit.");
              }
              const { done, value } = await Promise.race([
                reader.read(),
                new Promise<never>((_, reject) =>
                  setTimeout(() => reject(new Error("YouTube audio download timed out.")), rem)
                ),
              ]);
              if (done) break;
              if (value) {
                total += value.byteLength;
                if (total > maxBytes) {
                  await reader.cancel().catch(() => {});
                  throw new Error(`Downloaded video audio exceeded ${maxBytes} bytes limit.`);
                }
                await new Promise<void>((resolve, reject) => {
                  ws.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()));
                });
              }
            }
          } catch (streamErr) {
            ws.destroy();
            if (outPath) fs.rmSync(outPath, { force: true });
            throw streamErr;
          }

          await new Promise<void>((resolve, reject) => {
            ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
          });

          if (total === 0) {
            fs.rmSync(outPath, { force: true });
            throw new Error("Downloaded empty audio stream.");
          }

          return { filePath: outPath, title };
        } catch (err) {
          lastErr = err;
          if (outPath) fs.rmSync(outPath, { force: true });
        }
      }
    } catch (err) {
      lastErr = err;
    }

    const detail = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "");
    throw new InputRoutingError(detail ? `${RESTRICTED_VIDEO_MSG} (${detail})` : RESTRICTED_VIDEO_MSG);
  }
}

export function detectTypeFromMime(mimeType?: string): InputDetectionResult | null {
  if (!mimeType) return null;
  const ct = mimeType.toLowerCase().split(";")[0].trim();
  if (!ct || ct === "application/octet-stream") return null;

  if (ct.startsWith("audio/") || ct.startsWith("video/")) {
    return { kind: "media", detectedType: ct, detectedBy: "mime" };
  }
  if (ct === "application/pdf") {
    return { kind: "pdf", detectedType: "pdf", detectedBy: "mime" };
  }
  if (ct === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return { kind: "docx", detectedType: "docx", detectedBy: "mime" };
  }
  if (
    ct === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    ct === "application/vnd.ms-powerpoint"
  ) {
    return { kind: "pptx", detectedType: "pptx", detectedBy: "mime" };
  }
  if (ct === "text/html" || ct === "application/xhtml+xml") {
    return { kind: "html", detectedType: "html", detectedBy: "mime" };
  }
  if (ct === "text/plain" || ct === "text/markdown") {
    return { kind: "txt", detectedType: ct === "text/markdown" ? "md" : "txt", detectedBy: "mime" };
  }
  return null;
}

export function detectTypeFromMagicBytes(
  buf: Buffer,
  allowPlainTextFallback = false
): InputDetectionResult | null {
  if (buf.length === 0) return null;

  // PDF: "%PDF-"
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    return { kind: "pdf", detectedType: "pdf", detectedBy: "magic_bytes" };
  }
  // WAV: "RIFF....WAVE"
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return { kind: "media", detectedType: "wav", detectedBy: "magic_bytes" };
  }
  // MP3: "ID3" or MPEG frame sync
  if (
    (buf.length >= 3 && buf.subarray(0, 3).toString("ascii") === "ID3") ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
  ) {
    return { kind: "media", detectedType: "mp3", detectedBy: "magic_bytes" };
  }
  // MP4 / M4A / MOV: "ftyp" at offset 4
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
    const detectedType = brand.startsWith("m4a") ? "m4a" : "mp4";
    return { kind: "media", detectedType, detectedBy: "magic_bytes" };
  }
  // MKV / WebM: EBML header 0x1A 0x45 0xDF 0xA3
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const headAscii = buf.subarray(0, Math.min(buf.length, 64)).toString("latin1").toLowerCase();
    return {
      kind: "media",
      detectedType: headAscii.includes("webm") ? "webm" : "mkv",
      detectedBy: "magic_bytes",
    };
  }
  // Ogg / FLAC
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") {
    return { kind: "media", detectedType: "ogg", detectedBy: "magic_bytes" };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "fLaC") {
    return { kind: "media", detectedType: "flac", detectedBy: "magic_bytes" };
  }
  // Office OpenXML ZIP (DOCX / PPTX): PK\x03\x04
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const scan = buf.toString("latin1");
    if (scan.includes("word/")) {
      return { kind: "docx", detectedType: "docx", detectedBy: "magic_bytes" };
    }
    if (scan.includes("ppt/")) {
      return { kind: "pptx", detectedType: "pptx", detectedBy: "magic_bytes" };
    }
    return null;
  }

  if (allowPlainTextFallback) {
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    if (!sample.includes(0)) {
      const text = sample.toString("utf8").trimStart();
      if (/^(?:<!doctype\s+html|<html\b)/i.test(text)) {
        return { kind: "html", detectedType: "html", detectedBy: "magic_bytes" };
      }
      let printable = 0;
      for (const byte of sample) {
        if (
          byte === 9 ||
          byte === 10 ||
          byte === 13 ||
          (byte >= 32 && byte <= 126) ||
          byte >= 128
        ) {
          printable += 1;
        }
      }
      if (sample.length > 0 && printable / sample.length >= 0.9) {
        return { kind: "txt", detectedType: "txt", detectedBy: "magic_bytes" };
      }
    }
  }

  return null;
}

function readHeaderBytes(filePath: string, maxBytes = 65_536): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Detect input type from extension first, then MIME type, then magic bytes if unclear.
 */
export function detectInputType(params: {
  filePath?: string;
  mimeType?: string;
  buffer?: Buffer;
  url?: string;
}): InputDetectionResult {
  const nameOrPath = params.filePath || (params.url ? new URL(params.url).pathname : "");
  const ext = path.extname(nameOrPath).toLowerCase();

  if (SUPPORTED_AUDIO_VIDEO_EXTENSIONS.has(ext)) {
    return { kind: "media", detectedType: ext.slice(1), detectedBy: "extension" };
  }
  if (ext === ".pdf") {
    return { kind: "pdf", detectedType: "pdf", detectedBy: "extension" };
  }
  if (ext === ".docx") {
    return { kind: "docx", detectedType: "docx", detectedBy: "extension" };
  }
  if (ext === ".pptx" || ext === ".ppt") {
    return { kind: "pptx", detectedType: "pptx", detectedBy: "extension" };
  }
  if (ext === ".txt" || ext === ".md") {
    return { kind: "txt", detectedType: ext.slice(1), detectedBy: "extension" };
  }
  if (SUPPORTED_HTML_EXTENSIONS.has(ext)) {
    return { kind: "html", detectedType: "html", detectedBy: "extension" };
  }

  const fromMime = detectTypeFromMime(params.mimeType);
  if (fromMime) {
    return fromMime;
  }

  const isGenericExt = GENERIC_BINARY_EXTENSIONS.has(ext);
  let headerBuf = params.buffer;
  if (!headerBuf && params.filePath && fs.existsSync(params.filePath) && fs.statSync(params.filePath).isFile()) {
    headerBuf = readHeaderBytes(params.filePath);
  }
  if (headerBuf) {
    const fromMagic = detectTypeFromMagicBytes(headerBuf, isGenericExt);
    if (fromMagic) {
      return fromMagic;
    }
  }

  return {
    kind: "unknown",
    detectedType: ext || params.mimeType || "unknown",
    detectedBy: "unknown",
  };
}

export function extractArticleFromHtml(html: string, url: string): { title: string; text: string } {
  const $ = cheerio.load(html);
  $("script, style, noscript, iframe, svg").remove();
  const cleanedHtml = $.html();

  const dom = new JSDOM(cleanedHtml, { url });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();

  const fallbackTitle = $("title").first().text().trim() || "Web Article";
  if (article && article.textContent && article.textContent.trim().length > 100) {
    return {
      title: article.title?.trim() || fallbackTitle,
      text: article.textContent.replace(/\n{3,}/g, "\n\n").trim(),
    };
  }

  const bodyText = $("main, article, body")
    .first()
    .text()
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!bodyText) {
    throw new InputRoutingError(`No readable text content found at ${url}.`);
  }
  return { title: fallbackTitle, text: bodyText };
}

function guessMediaExt(urlStr: string, contentType: string): string | null {
  const ct = contentType.toLowerCase().split(";")[0].trim();
  const map: Record<string, string> = {
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/aac": ".aac",
    "audio/flac": ".flac",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-matroska": ".mkv",
  };
  if (map[ct]) return map[ct];

  try {
    const pathname = new URL(urlStr).pathname.toLowerCase();
    const ext = path.extname(pathname);
    if (SUPPORTED_AUDIO_VIDEO_EXTENSIONS.has(ext)) {
      return ext;
    }
  } catch {
    // ignore
  }
  return null;
}

function guessDocumentKindFromUrlOrCt(
  urlStr: string,
  contentType: string
): { docKind: DocumentKind; ext: string } | null {
  const ct = contentType.toLowerCase().split(";")[0].trim();
  if (ct === "application/pdf") return { docKind: "pdf", ext: ".pdf" };
  if (ct === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return { docKind: "docx", ext: ".docx" };
  }
  if (
    ct === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    ct === "application/vnd.ms-powerpoint"
  ) {
    return { docKind: "pptx", ext: ".pptx" };
  }

  try {
    const pathname = new URL(urlStr).pathname.toLowerCase();
    const ext = path.extname(pathname);
    if (ext === ".pdf") return { docKind: "pdf", ext };
    if (ext === ".docx") return { docKind: "docx", ext };
    if (ext === ".pptx" || ext === ".ppt") return { docKind: "pptx", ext };
  } catch {
    // ignore
  }
  return null;
}

const KNOWN_BLOCKED_VIDEO_HOSTS = ["vimeo.com", "dailymotion.com", "twitch.tv"];

export async function resolveUrlInput(
  rawUrl: string,
  workDir: string,
  options?: {
    videoExtractor?: VideoExtractor;
    maxMediaBytes?: number;
    maxDocBytes?: number;
    maxHtmlBytes?: number;
    timeoutMs?: number;
    lookupFn?: DnsLookupFn;
    fetchFn?: typeof fetch;
  }
): Promise<ResolvedUrlInput> {
  const maxMediaBytes = options?.maxMediaBytes ?? 250 * 1024 * 1024;
  const maxDocBytes = options?.maxDocBytes ?? 50 * 1024 * 1024;
  const maxHtmlBytes = options?.maxHtmlBytes ?? 10 * 1024 * 1024;
  const timeoutMs = options?.timeoutMs ?? 90_000;
  const videoExtractor = options?.videoExtractor ?? new YoutubeiVideoExtractor();

  // Validate URL safety upfront (even for video platforms)
  const validatedInitial = await validateSafeUrl(rawUrl, options?.lookupFn);

  // Check if video platform extractor handles it before fetching HTML
  if (videoExtractor.canHandle(validatedInitial)) {
    const extracted = await videoExtractor.extractAudioToFile(
      validatedInitial,
      path.join(workDir, "downloads"),
      maxMediaBytes,
      timeoutMs
    );
    return {
      kind: "audio_file",
      filePath: extracted.filePath,
      finalUrl: validatedInitial.toString(),
      detectedType: path.extname(extracted.filePath).slice(1) || "youtube_audio",
      suggestedTitle: extracted.title,
    };
  }

  if (KNOWN_BLOCKED_VIDEO_HOSTS.some((h) => validatedInitial.hostname.toLowerCase().endsWith(h))) {
    throw new InputRoutingError(RESTRICTED_VIDEO_MSG);
  }

  const { finalUrl, response } = await safeFetch(rawUrl, {
    timeoutMs,
    lookupFn: options?.lookupFn,
    fetchFn: options?.fetchFn,
  });
  const parsedFinal = new URL(finalUrl);

  if (videoExtractor.canHandle(parsedFinal)) {
    await response.body?.cancel().catch(() => {});
    const extracted = await videoExtractor.extractAudioToFile(
      parsedFinal,
      path.join(workDir, "downloads"),
      maxMediaBytes,
      timeoutMs
    );
    return {
      kind: "audio_file",
      filePath: extracted.filePath,
      finalUrl,
      detectedType: path.extname(extracted.filePath).slice(1) || "youtube_audio",
      suggestedTitle: extracted.title,
    };
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new InputRoutingError(
        `URL returned HTTP ${response.status} (login or access restricted). Please upload the file instead.`
      );
    }
    throw new InputRoutingError(`Failed to fetch URL (${finalUrl}): HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const lowerCt = contentType.toLowerCase();

  // 1. Direct audio/video URL
  const mediaExt = guessMediaExt(finalUrl, contentType);
  if (mediaExt || lowerCt.startsWith("audio/") || lowerCt.startsWith("video/")) {
    const ext = mediaExt ?? ".mp4";
    const destPath = path.join(workDir, "downloads", `remote_media${ext}`);
    await streamResponseToFile(response, destPath, maxMediaBytes, timeoutMs);
    return {
      kind: "audio_file",
      filePath: destPath,
      finalUrl,
      detectedType: ext.slice(1),
    };
  }

  // 2. Direct PDF / DOCX / PPTX URL
  const docMatch = guessDocumentKindFromUrlOrCt(finalUrl, contentType);
  if (docMatch) {
    const destPath = path.join(workDir, "downloads", `remote_document${docMatch.ext}`);
    await streamResponseToFile(response, destPath, maxDocBytes, timeoutMs);
    return {
      kind: "document_file",
      filePath: destPath,
      docKind: docMatch.docKind,
      finalUrl,
      detectedType: docMatch.docKind,
    };
  }

  // 3. HTML page -> cheerio + Readability text route
  if (lowerCt.includes("text/html") || lowerCt.includes("application/xhtml+xml") || lowerCt === "") {
    const html = await readResponseTextWithLimit(response, maxHtmlBytes, timeoutMs);
    const { title, text } = extractArticleFromHtml(html, finalUrl);
    return {
      kind: "article_text",
      text,
      finalUrl,
      detectedType: "html",
      suggestedTitle: title,
    };
  }

  // 4. Plain text / Markdown URL
  if (lowerCt.includes("text/plain") || lowerCt.includes("text/markdown")) {
    const text = (await readResponseTextWithLimit(response, maxHtmlBytes, timeoutMs)).trim();
    if (!text) throw new InputRoutingError(`Empty text response from ${finalUrl}.`);
    return {
      kind: "article_text",
      text,
      finalUrl,
      detectedType: lowerCt.includes("text/markdown") ? "md" : "txt",
    };
  }

  // 5. Generic octet-stream: download to tmp/ with limits and inspect magic bytes
  if (lowerCt.includes("application/octet-stream")) {
    const tempPath = path.join(workDir, "downloads", "remote_download.bin");
    await streamResponseToFile(response, tempPath, maxMediaBytes, timeoutMs);
    const detected = detectInputType({ filePath: tempPath });
    if (detected.kind === "media") {
      return {
        kind: "audio_file",
        filePath: tempPath,
        finalUrl,
        detectedType: detected.detectedType,
      };
    }
    if (detected.kind === "pdf" || detected.kind === "docx" || detected.kind === "pptx" || detected.kind === "txt") {
      return {
        kind: "document_file",
        filePath: tempPath,
        docKind: detected.kind,
        finalUrl,
        detectedType: detected.detectedType,
      };
    }
    fs.rmSync(tempPath, { force: true });
  } else {
    await response.body?.cancel().catch(() => {});
  }

  throw new InputRoutingError(
    `${SUPPORTED_FORMATS_LIST}. Unsupported remote Content-Type '${contentType || "unknown"}' from ${finalUrl}.`
  );
}

/**
 * ONE unified input router for URLs, uploads, local paths, and pasted text.
 * Detects input type by content (extension, MIME, magic bytes) rather than trusting form fields.
 */
export async function routeInput(
  input: {
    sourceUrl?: string | null;
    filePath?: string | null;
    rawText?: string | null;
    mimeType?: string;
    originalName?: string;
  },
  workDir: string,
  options?: {
    videoExtractor?: VideoExtractor;
    maxMediaBytes?: number;
    maxDocBytes?: number;
    maxHtmlBytes?: number;
    timeoutMs?: number;
    lookupFn?: DnsLookupFn;
    fetchFn?: typeof fetch;
  }
): Promise<RoutedInput> {
  if (input.sourceUrl?.trim()) {
    const resolved = await resolveUrlInput(input.sourceUrl.trim(), workDir, options);
    if (resolved.kind === "audio_file") {
      return {
        route: "media",
        detectedType: resolved.detectedType,
        chosenRoute: "media",
        mediaPath: resolved.filePath,
        suggestedTitle: resolved.suggestedTitle,
      };
    }
    if (resolved.kind === "document_file") {
      const extracted = await extractTextFromDocument(resolved.filePath, {
        forceKind: resolved.docKind,
      });
      return {
        route: "text",
        detectedType: resolved.detectedType,
        chosenRoute: "document",
        text: extracted.text,
        sourceKind: extracted.kind,
        filePath: resolved.filePath,
        suggestedTitle: resolved.suggestedTitle,
      };
    }
    return {
      route: "text",
      detectedType: resolved.detectedType,
      chosenRoute: resolved.detectedType === "html" ? "html" : "text",
      text: resolved.text,
      sourceKind: resolved.detectedType === "html" ? "article" : "txt",
      suggestedTitle: resolved.suggestedTitle,
    };
  }

  if (input.filePath !== undefined && input.filePath !== null && input.filePath.trim() !== "") {
    const normalized = normalizeLocalPath(input.filePath);
    if (!fs.existsSync(normalized) || !fs.statSync(normalized).isFile()) {
      throw new InputRoutingError(`File does not exist at path: ${normalized}`);
    }
    const detection = detectInputType({
      filePath: normalized,
      mimeType: input.mimeType,
    });

    if (detection.kind === "media") {
      return {
        route: "media",
        detectedType: detection.detectedType,
        chosenRoute: "media",
        mediaPath: normalized,
      };
    }
    if (
      detection.kind === "pdf" ||
      detection.kind === "docx" ||
      detection.kind === "pptx" ||
      detection.kind === "txt"
    ) {
      const extracted = await extractTextFromDocument(normalized, {
        forceKind: detection.kind,
      });
      return {
        route: "text",
        detectedType: detection.detectedType,
        chosenRoute: "document",
        text: extracted.text,
        sourceKind: extracted.kind,
        filePath: normalized,
      };
    }
    if (detection.kind === "html") {
      const html = fs.readFileSync(normalized, "utf-8");
      const article = extractArticleFromHtml(html, `file://${normalized}`);
      return {
        route: "text",
        detectedType: "html",
        chosenRoute: "html",
        text: article.text,
        sourceKind: "article",
        filePath: normalized,
        suggestedTitle: article.title,
      };
    }

    throw new InputRoutingError(
      `${SUPPORTED_FORMATS_LIST}. Unsupported input type '${detection.detectedType}' for '${path.basename(normalized)}'.`
    );
  }

  if (input.rawText !== undefined && input.rawText !== null) {
    const text = input.rawText.trim();
    if (!text) {
      throw new InputRoutingError("Pasted lecture text is empty.");
    }
    return {
      route: "text",
      detectedType: "pasted_text",
      chosenRoute: "text",
      text,
      sourceKind: "transcript",
    };
  }

  throw new InputRoutingError(`No valid input provided. ${SUPPORTED_FORMATS_LIST}.`);
}
