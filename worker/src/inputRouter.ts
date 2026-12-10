import fs from "node:fs";
import path from "node:path";
import ytdl from "@distube/ytdl-core";
import { Readability } from "@mozilla/readability";
import * as cheerio from "cheerio";
import { JSDOM } from "jsdom";
import { SUPPORTED_AUDIO_VIDEO_EXTENSIONS } from "./audio.js";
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
    maxBytes: number
  ): Promise<{ filePath: string; title?: string }>;
}

export type ResolvedUrlInput =
  | {
      kind: "audio_file";
      filePath: string;
      finalUrl: string;
      suggestedTitle?: string;
    }
  | {
      kind: "article_text";
      text: string;
      finalUrl: string;
      suggestedTitle?: string;
    };

const RESTRICTED_VIDEO_MSG =
  "Could not extract video from this link (it may require login, be private/age-gated, DRM-protected, or blocked by the platform). " +
  "Please upload the audio/video file instead (only submit content you have the right to use).";

export class YtdlVideoExtractor implements VideoExtractor {
  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    return (
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtu.be" ||
      ytdl.validateURL(url.toString())
    );
  }

  async extractAudioToFile(
    url: URL,
    outDir: string,
    maxBytes: number
  ): Promise<{ filePath: string; title?: string }> {
    const urlStr = url.toString();
    if (!ytdl.validateURL(urlStr)) {
      throw new InputRoutingError(RESTRICTED_VIDEO_MSG);
    }

    let info: ytdl.videoInfo;
    try {
      info = await ytdl.getInfo(urlStr);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new InputRoutingError(`${RESTRICTED_VIDEO_MSG} (${msg})`);
    }

    const title = info.videoDetails?.title?.trim() || undefined;
    const formats = ytdl.filterFormats(info.formats, "audioonly");
    const chosen = formats.find((f) => f.container === "mp4" || f.container === "webm") ?? formats[0];
    if (!chosen) {
      throw new InputRoutingError(RESTRICTED_VIDEO_MSG);
    }

    const ext = chosen.container === "webm" ? ".webm" : ".m4a";
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, `video_audio${ext}`);

    await new Promise<void>((resolve, reject) => {
      const stream = ytdl.downloadFromInfo(info, { format: chosen });
      const ws = fs.createWriteStream(outPath);
      let bytes = 0;
      let aborted = false;

      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > maxBytes && !aborted) {
          aborted = true;
          stream.destroy(new InputRoutingError(`Downloaded video audio exceeded ${maxBytes} bytes limit.`));
        }
      });

      stream.on("error", (err) => {
        ws.destroy();
        fs.rmSync(outPath, { force: true });
        reject(new InputRoutingError(`${RESTRICTED_VIDEO_MSG} (${err.message})`));
      });

      ws.on("error", (err) => {
        stream.destroy();
        reject(err);
      });

      ws.on("finish", () => resolve());
      stream.pipe(ws);
    });

    return { filePath: outPath, title };
  }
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

const KNOWN_BLOCKED_VIDEO_HOSTS = ["vimeo.com", "dailymotion.com", "twitch.tv"];

export async function resolveUrlInput(
  rawUrl: string,
  workDir: string,
  options?: {
    videoExtractor?: VideoExtractor;
    maxMediaBytes?: number;
    maxHtmlBytes?: number;
    timeoutMs?: number;
    lookupFn?: DnsLookupFn;
    fetchFn?: typeof fetch;
  }
): Promise<ResolvedUrlInput> {
  const maxMediaBytes = options?.maxMediaBytes ?? 250 * 1024 * 1024; // 250 MB limit
  const maxHtmlBytes = options?.maxHtmlBytes ?? 10 * 1024 * 1024; // 10 MB limit
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const videoExtractor = options?.videoExtractor ?? new YtdlVideoExtractor();

  // Validate URL safety upfront (even for video platforms)
  const validatedInitial = await validateSafeUrl(rawUrl, options?.lookupFn);

  // Check if video platform extractor handles it before fetching HTML
  if (videoExtractor.canHandle(validatedInitial)) {
    const extracted = await videoExtractor.extractAudioToFile(
      validatedInitial,
      path.join(workDir, "downloads"),
      maxMediaBytes
    );
    return {
      kind: "audio_file",
      filePath: extracted.filePath,
      finalUrl: validatedInitial.toString(),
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
      maxMediaBytes
    );
    return {
      kind: "audio_file",
      filePath: extracted.filePath,
      finalUrl,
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
  const mediaExt = guessMediaExt(finalUrl, contentType);
  if (mediaExt || contentType.startsWith("audio/") || contentType.startsWith("video/")) {
    const ext = mediaExt ?? ".mp4";
    const destPath = path.join(workDir, "downloads", `remote_media${ext}`);
    await streamResponseToFile(response, destPath, maxMediaBytes);
    return {
      kind: "audio_file",
      filePath: destPath,
      finalUrl,
    };
  }

  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes("text/html") || lowerCt.includes("application/xhtml+xml") || lowerCt === "") {
    const html = await readResponseTextWithLimit(response, maxHtmlBytes);
    const { title, text } = extractArticleFromHtml(html, finalUrl);
    return {
      kind: "article_text",
      text,
      finalUrl,
      suggestedTitle: title,
    };
  }

  if (lowerCt.includes("text/plain") || lowerCt.includes("text/markdown")) {
    const text = (await readResponseTextWithLimit(response, maxHtmlBytes)).trim();
    if (!text) throw new InputRoutingError(`Empty text response from ${finalUrl}.`);
    return {
      kind: "article_text",
      text,
      finalUrl,
    };
  }

  await response.body?.cancel().catch(() => {});
  throw new InputRoutingError(
    `Unsupported remote Content-Type '${contentType}' from ${finalUrl}. Upload the file directly if it is a document or media recording.`
  );
}
