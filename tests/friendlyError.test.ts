import { describe, expect, it } from "vitest";
import { friendlyError } from "../web/src/lib/friendlyError";

describe("friendlyError", () => {
  it("maps no-audio-stream errors to plain language and suggests uploading a new file", () => {
    const res = friendlyError("FFmpeg failed: input file HAS NO AUDIO STREAM");
    expect(res.title).toBe("This video has no sound.");
    expect(res.explanation).toBeTruthy();
    expect(res.action).toBe(
      "Re-record with audio turned on (for screen recordings, enable 'Share tab audio'), or upload an audio file."
    );
    expect(res.retryable).toBe(false);
    expect(res.suggestUpload).toBe(true);
  });

  it("maps video link extraction errors even when the error includes an http URL", () => {
    const res = friendlyError(
      "Could not extract video from this link: https://youtube.com/watch?v=123"
    );
    expect(res.title).toBe("We couldn't get the video from this link.");
    expect(res.explanation).toBe(
      "Links from YouTube, TikTok and similar platforms often don't work."
    );
    expect(res.action).toBe(
      "Download the file (only if you have the right to use it) and upload it instead."
    );
    expect(res.retryable).toBe(false);
    expect(res.suggestUpload).toBe(false);
  });

  it("maps missing local file errors and suggests uploading a new file", () => {
    for (const raw of ["ENOENT: File does not exist at /tmp/lec.mp4", "LOCAL FILE missing"]) {
      const res = friendlyError(raw);
      expect(res.title).toBe("We couldn't find that file.");
      expect(res.action).toBe("Check the file path, or upload the file instead.");
      expect(res.retryable).toBe(false);
      expect(res.suggestUpload).toBe(true);
    }
  });

  it("maps unreadable or scanned PDF errors and suggests uploading a new file", () => {
    for (const raw of [
      "PDF could not be read: corrupt xref",
      "Document appears to be SCANNED",
      "Error: no text layer found in PDF",
    ]) {
      const res = friendlyError(raw);
      expect(res.title).toBe("We couldn't read text from this PDF.");
      expect(res.explanation).toBe("It may be damaged or a scanned image.");
      expect(res.action).toBe("Upload a text-based PDF or a Word/TXT version.");
      expect(res.retryable).toBe(false);
      expect(res.suggestUpload).toBe(true);
    }
  });

  it("maps unsupported input type errors and suggests uploading a new file", () => {
    for (const raw of [
      "Unsupported input type: application/zip",
      "Invalid file. Supported formats: mp3, pdf",
    ]) {
      const res = friendlyError(raw);
      expect(res.title).toBe("This file type isn't supported.");
      expect(res.action).toBe("Use audio/video, PDF, Word, PowerPoint or text files.");
      expect(res.retryable).toBe(false);
      expect(res.suggestUpload).toBe(true);
    }
  });

  it("maps quota and rate limit errors (including HTTP 429) as temporary and retryable", () => {
    for (const raw of [
      "Daily QUOTA exceeded",
      "HTTP 429 rate limit reached",
      "429 Too Many Requests",
      "Job paused: waiting_quota",
    ]) {
      const res = friendlyError(raw);
      expect(res.title).toBe("Our free AI limit is used up for now.");
      expect(res.action).toBe("Your job will continue automatically; try again later.");
      expect(res.retryable).toBe(true);
      expect(res.suggestUpload).toBe(false);
    }
  });

  it("maps temporary AI helper errors (empty content, timeout, model, PracticeQuestions, JSON) as retryable", () => {
    for (const raw of [
      "LLM returned EMPTY CONTENT",
      "Request TIMEOUT after 60s",
      "Model unavailable: llama-3.3",
      "Failed generating PracticeQuestions batch",
      "Unexpected token in JSON output",
    ]) {
      const res = friendlyError(raw);
      expect(res.title).toBe("Our AI helper had a temporary problem.");
      expect(res.explanation).toBe("Your notes are saved.");
      expect(res.action).toBe("Press Retry.");
      expect(res.retryable).toBe(true);
      expect(res.suggestUpload).toBe(false);
    }
  });

  it("maps file size errors without colliding with rate limit", () => {
    for (const raw of [
      "Upload SIZE exceeds maximum",
      "Payload TOO LARGE",
      "Audio length exceeded 25MB limit",
    ]) {
      const res = friendlyError(raw);
      expect(res.title).toBe("This file is too big.");
      expect(res.action).toBe("Upload an audio-only version or a smaller file.");
      expect(res.retryable).toBe(false);
      expect(res.suggestUpload).toBe(false);
    }
  });

  it("maps SSRF, private, blocked, and invalid http errors", () => {
    for (const raw of [
      "SSRF protection triggered",
      "Access to PRIVATE IP denied",
      "Host is BLOCKED by policy",
      "Only HTTP/HTTPS URLs are permitted",
    ]) {
      const res = friendlyError(raw);
      expect(res.title).toBe("This link isn't allowed.");
      expect(res.action).toBe("Use a normal public web link.");
      expect(res.retryable).toBe(false);
      expect(res.suggestUpload).toBe(false);
    }
  });

  it("returns the generic fallback for unknown, empty, or nullish errors without crashing", () => {
    for (const raw of ["Some completely unknown error 0xDEADBEEF", "", "   ", null, undefined]) {
      const res = friendlyError(raw);
      expect(`${res.title} ${res.explanation} ${res.action}`).toBe(
        "Something went wrong while processing this lecture. Please try again. If it keeps failing, upload the file again."
      );
      expect(res.retryable).toBe(false);
      expect(res.suggestUpload).toBe(false);
    }
  });
});
