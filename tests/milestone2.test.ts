import { describe, expect, it, vi } from "vitest";
import type { TranscriptSegment } from "@lecture-assistant/shared";
import {
  applyCorrectionIfConfident,
  correctTranscriptWindows,
  extractLectureTermHints,
} from "../worker/src/contextAdapt.js";
import { extractArticleFromHtml, resolveUrlInput } from "../worker/src/inputRouter.js";
import type { OpenRouterClient } from "../worker/src/llmClient.js";
import {
  isPrivateOrReservedIp,
  safeFetch,
  SSRFError,
  validateSafeUrl,
} from "../worker/src/urlSafety.js";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const privateLookup = async () => [{ address: "10.0.0.12", family: 4 }];

describe("URL validation and SSRF blocking", () => {
  it("detects private and reserved IPv4/IPv6 addresses", () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.1.2.3")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.10")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("fe80::1")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
  });

  it("blocks non-http(s) protocols, localhost, metadata IPs, and private DNS resolutions", async () => {
    await expect(validateSafeUrl("file:///etc/passwd", publicLookup)).rejects.toThrow(SSRFError);
    await expect(validateSafeUrl("ftp://example.com/a.mp3", publicLookup)).rejects.toThrow(SSRFError);
    await expect(validateSafeUrl("http://localhost:8080/a", publicLookup)).rejects.toThrow(SSRFError);
    await expect(validateSafeUrl("http://127.0.0.1/secret", publicLookup)).rejects.toThrow(SSRFError);
    await expect(validateSafeUrl("http://169.254.169.254/latest/meta-data", publicLookup)).rejects.toThrow(
      SSRFError
    );
    await expect(validateSafeUrl("https://internal.corp/notes", privateLookup)).rejects.toThrow(SSRFError);

    const ok = await validateSafeUrl("https://example.com/lecture", publicLookup);
    expect(ok.hostname).toBe("example.com");
  });

  it("re-checks SSRF after HTTP redirects and blocks redirect to localhost/private IP", async () => {
    const fakeFetch = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:9000/admin" },
      })
    );

    await expect(
      safeFetch("https://example.com/redirect", {
        lookupFn: publicLookup,
        fetchFn: fakeFetch as unknown as typeof fetch,
      })
    ).rejects.toThrow(SSRFError);
  });
});

describe("HTML article extraction & video extractor error handling", () => {
  it("extracts main article content with Readability + cheerio and strips scripts", () => {
    const html = `
      <html>
        <head><title>Thermodynamics Lecture</title><script>alert(1)</script></head>
        <body>
          <nav>Home | About</nav>
          <article>
            <h1>First Law of Thermodynamics</h1>
            <p>Energy can neither be created nor destroyed; it only transforms from one form to another in a closed system.</p>
            <p>Mathematically, dU = dQ - dW, where dU is internal energy change, dQ is heat added, and dW is work done by the system.</p>
          </article>
        </body>
      </html>
    `;
    const article = extractArticleFromHtml(html, "https://example.com/thermo");
    expect(article.title).toContain("Thermodynamics");
    expect(article.text).toContain("Energy can neither be created nor destroyed");
    expect(article.text).not.toContain("alert(1)");
  });

  it("fails clearly with upload prompt when video extractor fails on protected video", async () => {
    const failingExtractor = {
      canHandle: () => true,
      extractAudioToFile: async () => {
        throw new Error(
          "Could not extract video from this link (login/DRM). Please upload the audio/video file instead."
        );
      },
    };
    await expect(
      resolveUrlInput("https://example.com/watch?v=123", "tmp/test-url", {
        videoExtractor: failingExtractor,
        lookupFn: publicLookup,
      })
    ).rejects.toThrow(/upload/i);
  });
});

describe("Context adaptation (Pass 1 & Pass 3)", () => {
  it("Pass 1 extracts and merges unique lecture term hints", async () => {
    const fakeLlm = {
      completeJson: vi.fn().mockResolvedValue({
        technical_terms: ["Condensation", "Evaporation", "Matter"],
        names: ["Bose"],
        abbreviations: ["BEC"],
        formulas: ["PV = nRT"],
      }),
    } as unknown as OpenRouterClient;

    const hints = await extractLectureTermHints({
      title: "States of Matter",
      subject: "Chemistry",
      userTerms: ["matter", "Plasma"],
      llm: fakeLlm,
    });
    expect(hints).toContain("matter");
    expect(hints).toContain("Plasma");
    expect(hints).toContain("Condensation");
    expect(hints).toContain("PV = nRT");
    // No case-insensitive duplicate for matter
    expect(hints.filter((h) => h.toLowerCase() === "matter")).toHaveLength(1);
  });

  it("Pass 3 does NOT change text when confidence is low, and applies high-confidence fixes", async () => {
    const segLow: TranscriptSegment = {
      index: 0,
      start_sec: 10,
      end_sec: 14,
      text: "Water undergoes contraindication when cooled.",
      original_text: "Water undergoes contraindication when cooled.",
      classification: "lecture_content",
      is_important_callout: false,
      flags: [],
      is_silence_gap: false,
    };

    const untouched = applyCorrectionIfConfident(
      segLow,
      {
        index: 0,
        corrected_text: "Water undergoes condensation when cooled.",
        confidence: 0.55,
        reason: "uncertain",
      },
      0.8
    );
    expect(untouched.text).toBe("Water undergoes contraindication when cooled.");
    expect(untouched.original_text).toBe("Water undergoes contraindication when cooled.");
    expect(untouched.correction_confidence).toBe(0.55);

    const fixed = applyCorrectionIfConfident(
      segLow,
      {
        index: 0,
        corrected_text: "Water undergoes condensation when cooled.",
        confidence: 0.92,
        reason: "Supported by States of Matter context",
      },
      0.8
    );
    expect(fixed.text).toBe("Water undergoes condensation when cooled.");
    expect(fixed.original_text).toBe("Water undergoes contraindication when cooled.");
    expect(fixed.flags).toContain("context_corrected");

    const fakeLlm = {
      completeJson: vi.fn().mockResolvedValue({
        corrections: [
          {
            index: 0,
            corrected_text: "Should not apply because low confidence",
            confidence: 0.4,
            reason: "weak evidence",
          },
          {
            index: 1,
            corrected_text: "Bose-Einstein Condensate is the fifth state.",
            confidence: 0.95,
            reason: "Matches technical terms",
          },
        ],
      }),
    } as unknown as OpenRouterClient;

    const segments: TranscriptSegment[] = [
      { ...segLow, index: 0, text: "Original ambiguous line.", original_text: "Original ambiguous line." },
      {
        ...segLow,
        index: 1,
        start_sec: 15,
        end_sec: 20,
        text: "Boss Einstein Condensate is the fifth state.",
        original_text: "Boss Einstein Condensate is the fifth state.",
      },
    ];

    const out = await correctTranscriptWindows(segments, ["Bose-Einstein Condensate"], fakeLlm);
    expect(out[0].text).toBe("Original ambiguous line.");
    expect(out[1].text).toBe("Bose-Einstein Condensate is the fifth state.");
    expect(out[1].original_text).toBe("Boss Einstein Condensate is the fifth state.");
  });
});
