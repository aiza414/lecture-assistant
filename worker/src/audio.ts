import fs from "node:fs";
import path from "node:path";
import ffmpeg from "fluent-ffmpeg";
import ffmpegStatic from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";

export const SUPPORTED_AUDIO_VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".mkv",
  ".mov",
  ".mp3",
  ".wav",
  ".m4a",
  ".webm",
  ".ogg",
  ".aac",
  ".flac",
]);

export class AudioExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioExtractionError";
  }
}

export interface MediaProbe {
  durationSec: number;
  hasAudio: boolean;
  audioCodec: string | null;
}

export interface SpeechRegion {
  startSec: number;
  endSec: number;
}

export interface SilenceGap {
  startSec: number;
  endSec: number;
}

export interface AudioPiece {
  index: number;
  path: string;
  startSec: number;
  endSec: number;
  sizeBytes: number;
}

export interface PreparedAudio {
  probe: MediaProbe;
  normalizedAudioPath: string;
  speechRegions: SpeechRegion[];
  silenceGaps: SilenceGap[];
  pieces: AudioPiece[];
}

function configureFfmpegBinaries(): void {
  const ffmpegPath = typeof ffmpegStatic === "string" ? ffmpegStatic : null;
  if (ffmpegPath && fs.existsSync(ffmpegPath)) {
    ffmpeg.setFfmpegPath(ffmpegPath);
  }
  const ffprobePath =
    ffprobeStatic && typeof ffprobeStatic === "object" && "path" in ffprobeStatic
      ? String((ffprobeStatic as { path: string }).path)
      : null;
  if (ffprobePath && fs.existsSync(ffprobePath)) {
    ffmpeg.setFfprobePath(ffprobePath);
  }
}

configureFfmpegBinaries();

export function validateMediaFile(mediaPath: string): string {
  const resolved = path.resolve(mediaPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new AudioExtractionError(`Media file does not exist: ${mediaPath}`);
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!SUPPORTED_AUDIO_VIDEO_EXTENSIONS.has(ext)) {
    throw new AudioExtractionError(
      `Unsupported media file type '${ext}'. Supported: ${[...SUPPORTED_AUDIO_VIDEO_EXTENSIONS].sort().join(", ")}`
    );
  }
  if (fs.statSync(resolved).size === 0) {
    throw new AudioExtractionError(`Media file is empty (0 bytes): ${mediaPath}`);
  }
  return resolved;
}

export async function probeMedia(mediaPath: string): Promise<MediaProbe> {
  const resolved = validateMediaFile(mediaPath);
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(resolved, (err, metadata) => {
      if (err) {
        reject(new AudioExtractionError(`ffprobe failed for '${path.basename(resolved)}': ${err.message}`));
        return;
      }
      const streams = metadata.streams ?? [];
      const audioStreams = streams.filter((s) => s.codec_type === "audio");
      if (audioStreams.length === 0) {
        reject(new AudioExtractionError(`Input file '${path.basename(resolved)}' has no audio stream.`));
        return;
      }
      const durationSec = Number(metadata.format?.duration ?? 0);
      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        reject(
          new AudioExtractionError(
            `Input file '${path.basename(resolved)}' has zero or unreadable audio duration.`
          )
        );
        return;
      }
      resolve({
        durationSec,
        hasAudio: true,
        audioCodec: audioStreams[0]?.codec_name ?? null,
      });
    });
  });
}

/**
 * Extract a 16 kHz mono WAV file for accurate silence detection and fast slicing.
 */
export async function extractNormalizedMonoWav(
  inputPath: string,
  outWavPath: string
): Promise<string> {
  fs.mkdirSync(path.dirname(outWavPath), { recursive: true });
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .noVideo()
      .audioChannels(1)
      .audioFrequency(16000)
      .audioCodec("pcm_s16le")
      .format("wav")
      .on("error", (err) => {
        reject(new AudioExtractionError(`ffmpeg extraction failed: ${err.message}`));
      })
      .on("end", () => {
        if (!fs.existsSync(outWavPath) || fs.statSync(outWavPath).size === 0) {
          reject(new AudioExtractionError(`ffmpeg produced empty output for ${outWavPath}`));
          return;
        }
        resolve(outWavPath);
      })
      .save(outWavPath);
  });
}

/**
 * Parse ffmpeg silencedetect stderr output into silence intervals [start, end].
 */
export function parseSilenceDetectLog(
  stderrLines: string[],
  totalDurationSec: number
): SilenceGap[] {
  const silences: SilenceGap[] = [];
  let pendingStart: number | null = null;

  for (const line of stderrLines) {
    const startMatch = line.match(/silence_start:\s*([0-9.+-]+)/);
    if (startMatch) {
      const val = Number(startMatch[1]);
      if (Number.isFinite(val)) {
        pendingStart = Math.max(0, val);
      }
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([0-9.+-]+)/);
    if (endMatch) {
      const endVal = Math.min(totalDurationSec, Math.max(0, Number(endMatch[1])));
      const startVal = pendingStart ?? 0;
      if (endVal > startVal) {
        silences.push({ startSec: startVal, endSec: endVal });
      }
      pendingStart = null;
    }
  }

  if (pendingStart !== null && totalDurationSec > pendingStart) {
    silences.push({ startSec: pendingStart, endSec: totalDurationSec });
  }
  return silences;
}

/**
 * Convert silence intervals into complementary speech regions and long (>threshold) gaps.
 */
export function computeSpeechRegionsAndGaps(
  silences: SilenceGap[],
  totalDurationSec: number,
  options?: { minSpeechSec?: number; longGapThresholdSec?: number; padSec?: number }
): { speechRegions: SpeechRegion[]; longGaps: SilenceGap[] } {
  const minSpeechSec = options?.minSpeechSec ?? 0.25;
  const longGapThresholdSec = options?.longGapThresholdSec ?? 20.0;
  const padSec = options?.padSec ?? 0.15;

  const sorted = [...silences]
    .filter((s) => s.endSec > s.startSec)
    .sort((a, b) => a.startSec - b.startSec);

  // Merge overlapping silence intervals
  const mergedSilences: SilenceGap[] = [];
  for (const s of sorted) {
    const prev = mergedSilences[mergedSilences.length - 1];
    if (prev && s.startSec <= prev.endSec + 0.05) {
      prev.endSec = Math.max(prev.endSec, s.endSec);
    } else {
      mergedSilences.push({ ...s });
    }
  }

  const longGaps = mergedSilences
    .filter((g) => g.endSec - g.startSec > longGapThresholdSec)
    .map((g) => ({
      startSec: Number(g.startSec.toFixed(3)),
      endSec: Number(g.endSec.toFixed(3)),
    }));

  const speechRegions: SpeechRegion[] = [];
  let cursor = 0;

  for (const s of mergedSilences) {
    if (s.startSec - cursor >= minSpeechSec) {
      const start = Math.max(0, cursor - padSec);
      const end = Math.min(totalDurationSec, s.startSec + padSec);
      if (end - start >= minSpeechSec) {
        speechRegions.push({
          startSec: Number(start.toFixed(3)),
          endSec: Number(end.toFixed(3)),
        });
      }
    }
    cursor = Math.max(cursor, s.endSec);
  }

  if (totalDurationSec - cursor >= minSpeechSec) {
    const start = Math.max(0, cursor - padSec);
    const end = totalDurationSec;
    if (end - start >= minSpeechSec) {
      speechRegions.push({
        startSec: Number(start.toFixed(3)),
        endSec: Number(end.toFixed(3)),
      });
    }
  }

  // Merge speech regions that overlap due to padding
  const coalesced: SpeechRegion[] = [];
  for (const reg of speechRegions) {
    const prev = coalesced[coalesced.length - 1];
    if (prev && reg.startSec <= prev.endSec) {
      prev.endSec = Math.max(prev.endSec, reg.endSec);
    } else {
      coalesced.push({ ...reg });
    }
  }

  return { speechRegions: coalesced, longGaps };
}

/**
 * Run ffmpeg silencedetect on a 16 kHz mono WAV file.
 */
export async function detectSilence(
  wavPath: string,
  totalDurationSec: number,
  noiseDb = "-35dB",
  minSilenceDurationSec = 0.7
): Promise<SilenceGap[]> {
  const stderrLines: string[] = [];
  await new Promise<void>((resolve, reject) => {
    ffmpeg(wavPath)
      .audioFilters(`silencedetect=noise=${noiseDb}:d=${minSilenceDurationSec}`)
      .format("null")
      .output("-")
      .on("stderr", (line: string) => {
        stderrLines.push(line);
      })
      .on("error", (err) => {
        reject(new AudioExtractionError(`ffmpeg silencedetect failed: ${err.message}`));
      })
      .on("end", () => resolve())
      .run();
  });

  return parseSilenceDetectLog(stderrLines, totalDurationSec);
}

/**
 * Split speech regions at pauses into pieces of at most `maxPieceSec` (default 30s).
 */
export function splitSpeechRegionsIntoPieces(
  speechRegions: SpeechRegion[],
  maxPieceSec = 30.0
): SpeechRegion[] {
  const pieces: SpeechRegion[] = [];
  for (const reg of speechRegions) {
    let cursor = reg.startSec;
    while (cursor < reg.endSec - 0.1) {
      const end = Math.min(reg.endSec, cursor + maxPieceSec);
      if (end - cursor >= 0.2 || pieces.length === 0) {
        pieces.push({
          startSec: Number(cursor.toFixed(3)),
          endSec: Number(end.toFixed(3)),
        });
      }
      cursor = end;
    }
  }
  return pieces;
}

async function encodePieceMp3(
  wavPath: string,
  outMp3Path: string,
  startSec: number,
  durationSec: number
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    ffmpeg(wavPath)
      .setStartTime(startSec)
      .setDuration(durationSec)
      .audioChannels(1)
      .audioFrequency(16000)
      .audioCodec("libmp3lame")
      .audioBitrate("48k")
      .on("error", (err) => {
        reject(new AudioExtractionError(`ffmpeg slice failed (${outMp3Path}): ${err.message}`));
      })
      .on("end", () => resolve())
      .save(outMp3Path);
  });
}

/**
 * Full audio preparation: ffprobe check -> 16 kHz mono WAV -> silencedetect -> <=30s speech pieces.
 * Silence is never emitted as pieces; gaps >20s are preserved as SilenceGaps.
 */
export async function prepareSpeechAudio(
  mediaPath: string,
  workDir: string,
  options?: {
    noiseDb?: string;
    minSilenceDurationSec?: number;
    maxPieceSec?: number;
    longGapThresholdSec?: number;
  }
): Promise<PreparedAudio> {
  const probe = await probeMedia(mediaPath);
  const audioDir = path.join(workDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });

  const wavPath = path.join(audioDir, "normalized_16k_mono.wav");
  await extractNormalizedMonoWav(mediaPath, wavPath);

  const silences = await detectSilence(
    wavPath,
    probe.durationSec,
    options?.noiseDb ?? "-35dB",
    options?.minSilenceDurationSec ?? 0.7
  );
  const { speechRegions, longGaps } = computeSpeechRegionsAndGaps(silences, probe.durationSec, {
    longGapThresholdSec: options?.longGapThresholdSec ?? 20.0,
  });

  const maxPieceSec = options?.maxPieceSec ?? 30.0;
  const rawPieces = splitSpeechRegionsIntoPieces(speechRegions, maxPieceSec);

  const piecesDir = path.join(audioDir, "pieces");
  fs.mkdirSync(piecesDir, { recursive: true });

  const pieces: AudioPiece[] = [];
  for (let i = 0; i < rawPieces.length; i++) {
    const reg = rawPieces[i];
    const dur = Math.max(0.25, reg.endSec - reg.startSec);
    const piecePath = path.join(piecesDir, `piece_${String(i).padStart(4, "0")}.mp3`);
    await encodePieceMp3(wavPath, piecePath, reg.startSec, dur);
    pieces.push({
      index: i,
      path: piecePath,
      startSec: reg.startSec,
      endSec: reg.endSec,
      sizeBytes: fs.statSync(piecePath).size,
    });
  }

  return {
    probe,
    normalizedAudioPath: wavPath,
    speechRegions,
    silenceGaps: longGaps,
    pieces,
  };
}
