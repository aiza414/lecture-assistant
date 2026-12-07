"""Speech-to-text transcription (Groq Whisper + local faster-whisper fallback), script normalization, and overlap merge."""

from __future__ import annotations

import difflib
import re
import time
import unicodedata
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable

from groq import Groq

from lecture_assistant.checkpoint import CheckpointStore
from lecture_assistant.config import Settings
from lecture_assistant.extract_audio import AudioSegment

GROQ_WHISPER_MODEL = "whisper-large-v3"

# Deterministic ITRANS-inspired Devanagari -> Roman Hinglish map for consistent script normalization.
_DEVANAGARI_VOWELS = {
    "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo",
    "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "अं": "am", "अः": "ah",
}
_DEVANAGARI_MATRAS = {
    "ा": "aa", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo",
    "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au",
    "ं": "n", "ँ": "n", "ः": "h", "्": "",
}
_DEVANAGARI_CONSONANTS = {
    "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "ng",
    "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "ny",
    "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
    "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
    "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
    "य": "y", "र": "r", "ल": "l", "व": "v",
    "श": "sh", "ष": "sh", "स": "s", "ह": "h",
    "क़": "q", "ख़": "kh", "ग़": "gh", "ज़": "z", "ड़": "r", "ढ़": "rh", "फ़": "f",
}
_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")


class TranscriptionError(RuntimeError):
    """Raised when both primary ASR and local faster-whisper fallback fail."""


@dataclass
class TranscriptUtterance:
    """Single timestamped utterance in global lecture time."""

    start_sec: float
    end_sec: float
    text: str

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class ScriptStats:
    """Summary of detected script composition across the transcript."""

    devanagari_chars: int
    latin_chars: int
    arabic_chars: int
    detected_mode: str
    normalized_mode: str


@dataclass
class TranscriptResult:
    """Merged, script-normalized transcript with metadata."""

    utterances: list[TranscriptUtterance]
    full_text: str
    script_stats: ScriptStats
    providers_used: list[str] = field(default_factory=list)
    fallback_used: bool = False
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "utterances": [u.to_dict() for u in self.utterances],
            "full_text": self.full_text,
            "script_stats": asdict(self.script_stats),
            "providers_used": self.providers_used,
            "fallback_used": self.fallback_used,
            "warnings": self.warnings,
        }


def format_timestamp(seconds: float) -> str:
    """Format seconds as `hh:mm:ss`."""
    total = max(0, int(round(seconds)))
    hrs = total // 3600
    mins = (total % 3600) // 60
    secs = total % 60
    return f"{hrs:02d}:{mins:02d}:{secs:02d}"


def build_whisper_prompt(
    custom_vocabulary: list[str] | None = None,
    language: str = "mixed",
    script_preference: str = "auto",
) -> str | None:
    """Build Whisper conditioning prompt for custom terms and Hindi/English script consistency."""
    parts: list[str] = []
    lang = (language or "mixed").strip().lower()
    if lang in {"mixed", "hinglish", "hi-en", "hindi-english"}:
        if script_preference == "roman":
            parts.append("Transcribe Hindi and English code-mixed lecture in clean Roman script.")
        elif script_preference == "devanagari":
            parts.append("Transcribe Hindi in Devanagari script and English technical terms in English.")
        else:
            parts.append("Accurate academic lecture transcript preserving technical terms.")
    elif lang == "hi":
        parts.append("Transcribe Hindi lecture clearly using consistent Devanagari script.")

    vocab = [term.strip() for term in (custom_vocabulary or []) if term and term.strip()]
    if vocab:
        parts.append("Key technical terms: " + ", ".join(vocab[:50]) + ".")

    prompt = " ".join(parts).strip()
    return prompt or None


def inspect_script(text: str) -> tuple[int, int, int, str]:
    """Count Devanagari, Latin, and Perso-Arabic characters and classify dominant script."""
    dev = 0
    lat = 0
    arb = 0
    for ch in text:
        code = ord(ch)
        if 0x0900 <= code <= 0x097F:
            dev += 1
        elif 0x0600 <= code <= 0x06FF:
            arb += 1
        elif ("a" <= ch <= "z") or ("A" <= ch <= "Z"):
            lat += 1

    if dev > 0 and lat > 0:
        mode = "mixed_devanagari_roman"
    elif dev > 0:
        mode = "devanagari"
    elif arb > 0 and dev == 0:
        mode = "unexpected_arabic_script"
    else:
        mode = "roman"
    return dev, lat, arb, mode


def transliterate_devanagari_to_roman(text: str) -> str:
    """Convert Devanagari runs to readable Roman script while leaving Latin/English text untouched."""
    text = text.translate(_DEVANAGARI_DIGITS).replace("।", ".").replace("॥", ".")
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        # Handle nukta combined consonant if decomposed
        if i + 1 < n and text[i + 1] == "\u093C" and (ch + "\u093C") in _DEVANAGARI_CONSONANTS:
            ch = ch + "\u093C"
            i += 1
        if ch in _DEVANAGARI_VOWELS:
            out.append(_DEVANAGARI_VOWELS[ch])
        elif ch in _DEVANAGARI_CONSONANTS:
            base = _DEVANAGARI_CONSONANTS[ch]
            next_ch = text[i + 1] if i + 1 < n else ""
            if next_ch in _DEVANAGARI_MATRAS:
                out.append(base + _DEVANAGARI_MATRAS[next_ch])
                i += 1
            elif i + 1 < n and (text[i + 1] in _DEVANAGARI_CONSONANTS or text[i + 1] in _DEVANAGARI_VOWELS):
                out.append(base + "a")
            else:
                out.append(base)
        elif ch in _DEVANAGARI_MATRAS:
            out.append(_DEVANAGARI_MATRAS[ch])
        else:
            out.append(ch)
        i += 1
    return "".join(out)


def normalize_text_whitespace(text: str) -> str:
    """Normalize Unicode NFC and clean punctuation/whitespace."""
    text = unicodedata.normalize("NFC", text)
    text = text.replace("।", ". ")
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"\s+([,.;:?!])", r"\1", text)
    return text


def normalize_utterances_script(
    utterances: list[TranscriptUtterance],
    script_preference: str = "auto",
) -> tuple[list[TranscriptUtterance], ScriptStats, list[str]]:
    """Inspect Devanagari vs Roman composition across utterances and normalize consistently."""
    joined = " ".join(u.text for u in utterances)
    dev, lat, arb, detected = inspect_script(joined)
    warnings: list[str] = []

    if arb > 0:
        warnings.append(
            f"Detected {arb} Perso-Arabic script characters in ASR output; check language/script settings."
        )

    pref = (script_preference or "auto").strip().lower()
    if pref == "auto":
        # If transcript is predominantly Roman (>= 80% of letters) with minor stray Devanagari,
        # normalize stray Devanagari to Roman so the transcript uses one consistent script.
        total_indic_lat = dev + lat
        if total_indic_lat > 0 and dev > 0 and (lat / total_indic_lat) >= 0.80:
            target = "roman"
            warnings.append(
                "Mixed Devanagari/Roman detected with Roman dominant; normalized stray Devanagari to Roman for consistency."
            )
        elif dev > 0:
            target = "devanagari_plus_english"
        else:
            target = "roman"
    else:
        target = pref

    normalized: list[TranscriptUtterance] = []
    for utt in utterances:
        cleaned = normalize_text_whitespace(utt.text)
        if target == "roman":
            cleaned = normalize_text_whitespace(transliterate_devanagari_to_roman(cleaned))
        if cleaned:
            normalized.append(TranscriptUtterance(start_sec=utt.start_sec, end_sec=utt.end_sec, text=cleaned))

    post_joined = " ".join(u.text for u in normalized)
    post_dev, post_lat, post_arb, _ = inspect_script(post_joined)
    stats = ScriptStats(
        devanagari_chars=post_dev,
        latin_chars=post_lat,
        arabic_chars=post_arb,
        detected_mode=detected,
        normalized_mode=target,
    )
    return normalized, stats, warnings


def _tokenize_norm(text: str) -> list[str]:
    return re.findall(r"[\w\u0900-\u097F]+", text.lower())


def _strip_word_overlap(prev_text: str, curr_text: str, min_overlap_words: int = 3, max_window: int = 25) -> str:
    """Remove duplicated prefix words in `curr_text` matching suffix of `prev_text`."""
    prev_tokens = _tokenize_norm(prev_text)
    curr_raw_words = curr_text.split()
    curr_tokens = _tokenize_norm(curr_text)
    if len(prev_tokens) < min_overlap_words or len(curr_tokens) < min_overlap_words:
        return curr_text

    tail = prev_tokens[-max_window:]
    head = curr_tokens[:max_window]
    matcher = difflib.SequenceMatcher(None, tail, head, autojunk=False)
    match = matcher.find_longest_match(0, len(tail), 0, len(head))
    # Require match near start of current segment and end of previous segment.
    if match.size >= min_overlap_words and match.b <= 2 and (match.a + match.size) >= len(tail) - 2:
        drop_count = match.b + match.size
        if drop_count < len(curr_raw_words):
            return " ".join(curr_raw_words[drop_count:]).strip()
        return ""
    return curr_text


def merge_segment_utterances(
    segment_outputs: list[tuple[AudioSegment, list[TranscriptUtterance]]],
) -> list[TranscriptUtterance]:
    """Merge per-segment utterances into global timeline, dropping duplicated overlap text."""
    merged: list[TranscriptUtterance] = []

    for seg_idx, (segment, utterances) in enumerate(segment_outputs):
        if seg_idx == 0:
            for u in utterances:
                txt = normalize_text_whitespace(u.text)
                if txt:
                    merged.append(
                        TranscriptUtterance(
                            start_sec=round(segment.start_sec + u.start_sec, 3),
                            end_sec=round(segment.start_sec + u.end_sec, 3),
                            text=txt,
                        )
                    )
            continue

        prev_end = merged[-1].end_sec if merged else segment.start_sec
        overlap_cutoff = segment.start_sec + (segment.overlap_sec * 0.5)
        seam_checked = False

        for u in utterances:
            g_start = round(segment.start_sec + u.start_sec, 3)
            g_end = round(segment.start_sec + u.end_sec, 3)
            midpoint = (g_start + g_end) / 2.0
            txt = normalize_text_whitespace(u.text)
            if not txt:
                continue

            # Drop utterances whose midpoint sits inside the already-transcribed half of the overlap.
            if midpoint <= min(prev_end, overlap_cutoff):
                continue

            if not seam_checked and merged:
                prev_tail_text = " ".join(m.text for m in merged[-3:])
                txt = _strip_word_overlap(prev_tail_text, txt)
                seam_checked = True
                if not txt:
                    continue

            merged.append(TranscriptUtterance(start_sec=g_start, end_sec=g_end, text=txt))

    return merged


def _transcribe_with_groq(
    segment_path: Path,
    api_key: str,
    *,
    prompt: str | None,
    language_hint: str | None,
) -> list[TranscriptUtterance]:
    if not api_key:
        raise RuntimeError("GROQ_API_KEY is missing.")
    client = Groq(api_key=api_key, timeout=180.0)
    with segment_path.open("rb") as audio_file:
        kwargs: dict[str, object] = {
            "file": (segment_path.name, audio_file.read()),
            "model": GROQ_WHISPER_MODEL,
            "response_format": "verbose_json",
            "timestamp_granularities": ["segment"],
            "temperature": 0.0,
        }
        if prompt:
            kwargs["prompt"] = prompt
        if language_hint:
            kwargs["language"] = language_hint

    resp = client.audio.transcriptions.create(**kwargs)  # type: ignore[arg-type]
    raw_segments = getattr(resp, "segments", None)
    if raw_segments is None and isinstance(resp, dict):
        raw_segments = resp.get("segments")

    utterances: list[TranscriptUtterance] = []
    if raw_segments:
        for item in raw_segments:
            if isinstance(item, dict):
                start = float(item.get("start", 0.0))
                end = float(item.get("end", start))
                text = str(item.get("text", "")).strip()
            else:
                start = float(getattr(item, "start", 0.0))
                end = float(getattr(item, "end", start))
                text = str(getattr(item, "text", "")).strip()
            if text:
                utterances.append(TranscriptUtterance(start_sec=start, end_sec=end, text=text))
    else:
        full = str(getattr(resp, "text", "") or (resp.get("text", "") if isinstance(resp, dict) else "")).strip()
        if full:
            utterances.append(TranscriptUtterance(start_sec=0.0, end_sec=0.0, text=full))
    return utterances


def _transcribe_with_local_whisper(
    segment_path: Path,
    whisper_model_size: str,
    *,
    prompt: str | None,
    language_hint: str | None,
    cached_model_holder: dict[str, object],
) -> list[TranscriptUtterance]:
    from faster_whisper import WhisperModel

    if "model" not in cached_model_holder:
        cached_model_holder["model"] = WhisperModel(
            whisper_model_size,
            device="auto",
            compute_type="int8",
        )
    model: WhisperModel = cached_model_holder["model"]  # type: ignore[assignment]
    segments_iter, _info = model.transcribe(
        str(segment_path),
        language=language_hint,
        initial_prompt=prompt,
        vad_filter=True,
    )
    utterances: list[TranscriptUtterance] = []
    for seg in segments_iter:
        txt = (seg.text or "").strip()
        if txt:
            utterances.append(
                TranscriptUtterance(
                    start_sec=round(float(seg.start), 3),
                    end_sec=round(float(seg.end), 3),
                    text=txt,
                )
            )
    return utterances


def _resolve_whisper_language_hint(language: str | None) -> str | None:
    lang = (language or "").strip().lower()
    if lang in {"en", "english"}:
        return "en"
    if lang in {"hi", "hindi"}:
        return "hi"
    # For Hindi+English code-mixing, leaving language=None lets Whisper switch naturally.
    return None


def transcribe_segments(
    segments: list[AudioSegment],
    settings: Settings,
    *,
    checkpoint: CheckpointStore | None = None,
    language: str = "mixed",
    custom_vocabulary: list[str] | None = None,
    script_preference: str = "auto",
    on_notice: Callable[[str], None] | None = None,
) -> TranscriptResult:
    """Transcribe all audio segments with Groq (and local fallback), checkpointing each segment."""
    if checkpoint:
        cached_final = checkpoint.load_json("transcript.json")
        if cached_final:
            utts = [TranscriptUtterance(**u) for u in cached_final["utterances"]]
            stats = ScriptStats(**cached_final["script_stats"])
            return TranscriptResult(
                utterances=utts,
                full_text=cached_final["full_text"],
                script_stats=stats,
                providers_used=cached_final.get("providers_used", []),
                fallback_used=cached_final.get("fallback_used", False),
                warnings=cached_final.get("warnings", []),
            )

    prompt = build_whisper_prompt(custom_vocabulary, language=language, script_preference=script_preference)
    lang_hint = _resolve_whisper_language_hint(language)
    local_model_cache: dict[str, object] = {}

    segment_outputs: list[tuple[AudioSegment, list[TranscriptUtterance]]] = []
    providers_used: list[str] = []
    warnings: list[str] = []
    fallback_used = False

    def notify(msg: str) -> None:
        warnings.append(msg)
        if on_notice:
            on_notice(msg)

    for seg in segments:
        ckpt_key = f"transcript_segments/{seg.index:04d}.json"
        if checkpoint:
            cached_seg = checkpoint.load_json(ckpt_key)
            if cached_seg is not None:
                utts = [TranscriptUtterance(**u) for u in cached_seg["utterances"]]
                prov = cached_seg.get("provider", settings.asr_provider)
                if prov not in providers_used:
                    providers_used.append(prov)
                segment_outputs.append((seg, utts))
                continue

        seg_path = Path(seg.path)
        utts: list[TranscriptUtterance] | None = None
        provider_used = settings.asr_provider

        if settings.asr_provider == "groq":
            last_err: Exception | None = None
            for attempt in range(1, 3):
                try:
                    utts = _transcribe_with_groq(
                        seg_path,
                        settings.groq_api_key,
                        prompt=prompt,
                        language_hint=lang_hint,
                    )
                    provider_used = "groq"
                    break
                except Exception as exc:
                    last_err = exc
                    if attempt == 1:
                        time.sleep(2.0)
            if utts is None:
                fallback_used = True
                provider_used = "local"
                notify(
                    f"Groq Whisper failed on segment {seg.index} ({type(last_err).__name__}: {last_err}); "
                    f"falling back to local faster-whisper ({settings.whisper_model})."
                )
                try:
                    utts = _transcribe_with_local_whisper(
                        seg_path,
                        settings.whisper_model,
                        prompt=prompt,
                        language_hint=lang_hint,
                        cached_model_holder=local_model_cache,
                    )
                except Exception as local_exc:
                    raise TranscriptionError(
                        f"Both Groq and local faster-whisper failed on segment {seg.index}: {local_exc}"
                    ) from local_exc
        else:
            provider_used = "local"
            try:
                utts = _transcribe_with_local_whisper(
                    seg_path,
                    settings.whisper_model,
                    prompt=prompt,
                    language_hint=lang_hint,
                    cached_model_holder=local_model_cache,
                )
            except Exception as local_exc:
                raise TranscriptionError(
                    f"Local faster-whisper failed on segment {seg.index}: {local_exc}"
                ) from local_exc

        if provider_used not in providers_used:
            providers_used.append(provider_used)

        if checkpoint:
            checkpoint.save_json(
                ckpt_key,
                {"segment_index": seg.index, "provider": provider_used, "utterances": [u.to_dict() for u in utts]},
            )
        segment_outputs.append((seg, utts))

    merged = merge_segment_utterances(segment_outputs)
    normalized, stats, script_warnings = normalize_utterances_script(merged, script_preference=script_preference)
    for w in script_warnings:
        notify(w)

    full_text = "\n".join(f"[{format_timestamp(u.start_sec)}] {u.text}" for u in normalized)
    result = TranscriptResult(
        utterances=normalized,
        full_text=full_text,
        script_stats=stats,
        providers_used=providers_used,
        fallback_used=fallback_used,
        warnings=warnings,
    )
    if checkpoint:
        checkpoint.save_json("transcript.json", result.to_dict())
    return result
