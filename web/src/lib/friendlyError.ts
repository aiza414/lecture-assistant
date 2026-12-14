export interface FriendlyError {
  title: string;
  explanation: string;
  action: string;
  /** True only when the error is temporary (AI helper, quota, timeout). */
  retryable: boolean;
  /** True for errors where the user should upload a new file instead of retrying. */
  suggestUpload: boolean;
}

interface ErrorRule {
  patterns: readonly string[];
  result: FriendlyError;
}

const GENERIC_FALLBACK: FriendlyError = {
  title: "Something went wrong while processing this lecture.",
  explanation: "Please try again.",
  action: "If it keeps failing, upload the file again.",
  retryable: false,
  suggestUpload: false,
};

// Ordered from most specific to least specific so e.g. "rate limit" matches
// quota before "limit" (file size), and "http" is checked after URL/API errors.
const ERROR_RULES: readonly ErrorRule[] = [
  {
    patterns: ["has no audio stream"],
    result: {
      title: "This video has no sound.",
      explanation: "There is no audio stream in this video to transcribe.",
      action:
        "Re-record with audio turned on (for screen recordings, enable 'Share tab audio'), or upload an audio file.",
      retryable: false,
      suggestUpload: true,
    },
  },
  {
    patterns: ["could not extract video from this link"],
    result: {
      title: "We couldn't get the video from this link.",
      explanation: "Links from YouTube, TikTok and similar platforms often don't work.",
      action:
        "Download the file (only if you have the right to use it) and upload it instead.",
      retryable: false,
      suggestUpload: false,
    },
  },
  {
    patterns: ["file does not exist", "local file"],
    result: {
      title: "We couldn't find that file.",
      explanation: "The file could not be found at that path.",
      action: "Check the file path, or upload the file instead.",
      retryable: false,
      suggestUpload: true,
    },
  },
  {
    patterns: ["pdf could not be read", "scanned", "no text layer"],
    result: {
      title: "We couldn't read text from this PDF.",
      explanation: "It may be damaged or a scanned image.",
      action: "Upload a text-based PDF or a Word/TXT version.",
      retryable: false,
      suggestUpload: true,
    },
  },
  {
    patterns: ["unsupported input type", "supported formats"],
    result: {
      title: "This file type isn't supported.",
      explanation: "This file format cannot be processed.",
      action: "Use audio/video, PDF, Word, PowerPoint or text files.",
      retryable: false,
      suggestUpload: true,
    },
  },
  {
    patterns: ["quota", "rate limit", "429", "waiting_quota"],
    result: {
      title: "Our free AI limit is used up for now.",
      explanation: "The free AI usage limit has been reached temporarily.",
      action: "Your job will continue automatically; try again later.",
      retryable: true,
      suggestUpload: false,
    },
  },
  {
    patterns: ["empty content", "timeout", "model", "practicequestions", "json"],
    result: {
      title: "Our AI helper had a temporary problem.",
      explanation: "Your notes are saved.",
      action: "Press Retry.",
      retryable: true,
      suggestUpload: false,
    },
  },
  {
    patterns: ["size", "too large", "limit"],
    result: {
      title: "This file is too big.",
      explanation: "The file exceeds the maximum allowed size.",
      action: "Upload an audio-only version or a smaller file.",
      retryable: false,
      suggestUpload: false,
    },
  },
  {
    patterns: ["ssrf", "private", "blocked", "http"],
    result: {
      title: "This link isn't allowed.",
      explanation: "Private, blocked, or unsupported links cannot be opened.",
      action: "Use a normal public web link.",
      retryable: false,
      suggestUpload: false,
    },
  },
];

/**
 * Maps a raw worker or API error string to a plain-language message for non-technical users.
 */
export function friendlyError(errorText: string | null | undefined): FriendlyError {
  if (typeof errorText !== "string") {
    return GENERIC_FALLBACK;
  }
  const normalized = errorText.trim().toLowerCase();
  if (!normalized) {
    return GENERIC_FALLBACK;
  }

  for (const rule of ERROR_RULES) {
    if (rule.patterns.some((pattern) => normalized.includes(pattern))) {
      return rule.result;
    }
  }

  return GENERIC_FALLBACK;
}
