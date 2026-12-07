"""OpenRouter LLM client with pacing queue, exponential backoff, fallback, and JSON repair."""

from __future__ import annotations

import json
import random
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Type, TypeVar

from openai import APIConnectionError, APIError, APITimeoutError, OpenAI, RateLimitError
from pydantic import BaseModel, ValidationError
import json_repair

T = TypeVar("T", bound=BaseModel)

OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"


class LLMClientError(RuntimeError):
    """Raised when both primary and fallback OpenRouter models fail."""


def _strip_json_fences(raw: str) -> str:
    """Extract JSON payload from optional markdown code fences or surrounding prose."""
    text = raw.strip()
    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", text, re.IGNORECASE)
    if fence_match:
        return fence_match.group(1).strip()

    first_brace = text.find("{")
    first_bracket = text.find("[")
    candidates = [idx for idx in (first_brace, first_bracket) if idx != -1]
    if not candidates:
        return text
    start = min(candidates)
    end = max(text.rfind("}"), text.rfind("]"))
    if end > start:
        return text[start : end + 1].strip()
    return text


@dataclass
class LLMCallEvent:
    """Metadata emitted for observability and fallback notifications."""

    model: str
    fallback_used: bool
    attempts: int
    message: str = ""


@dataclass
class OpenRouterClient:
    """OpenAI-compatible OpenRouter client with rate-limit pacing and fallback."""

    api_key: str
    primary_model: str
    fallback_model: str = ""
    min_interval_seconds: float = 2.5
    max_retries: int = 3
    timeout_seconds: float = 120.0
    on_notice: Callable[[str], None] | None = None
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False)
    _last_request_ts: float = field(default=0.0, init=False, repr=False)
    events: list[LLMCallEvent] = field(default_factory=list, init=False, repr=False)

    def __post_init__(self) -> None:
        if not self.api_key:
            raise LLMClientError("OPENROUTER_API_KEY is missing in environment.")
        if not self.primary_model:
            raise LLMClientError("OPENROUTER_MODEL is missing in environment.")
        self._client = OpenAI(
            base_url=OPENROUTER_BASE_URL,
            api_key=self.api_key,
            timeout=self.timeout_seconds,
        )

    def _notify(self, message: str) -> None:
        if self.on_notice:
            self.on_notice(message)

    def _pace_request(self) -> None:
        """Serialize and pace requests to stay within free-model rate limits."""
        with self._lock:
            now = time.monotonic()
            elapsed = now - self._last_request_ts
            if elapsed < self.min_interval_seconds:
                time.sleep(self.min_interval_seconds - elapsed)
            self._last_request_ts = time.monotonic()

    def _call_model_with_retries(
        self,
        model: str,
        messages: list[dict[str, str]],
        temperature: float,
        max_tokens: int | None,
    ) -> tuple[str, int]:
        last_exc: Exception | None = None
        for attempt in range(1, self.max_retries + 1):
            self._pace_request()
            try:
                kwargs: dict[str, object] = {
                    "model": model,
                    "messages": messages,
                    "temperature": temperature,
                    "extra_headers": {
                        "X-Title": "Lecture Assistant",
                    },
                }
                if max_tokens is not None:
                    kwargs["max_tokens"] = max_tokens
                resp = self._client.chat.completions.create(**kwargs)  # type: ignore[arg-type]
                content = (resp.choices[0].message.content or "").strip()
                if not content:
                    raise LLMClientError(f"Model {model!r} returned an empty response.")
                return content, attempt
            except (RateLimitError, APITimeoutError, APIConnectionError, APIError, LLMClientError) as exc:
                last_exc = exc
                status_code = getattr(exc, "status_code", None)
                # Do not retry permanent 4xx client errors except 408/429.
                if status_code is not None and 400 <= int(status_code) < 500 and int(status_code) not in (408, 429):
                    raise
                if attempt < self.max_retries:
                    delay = min(30.0, (2 ** attempt) + random.uniform(0.2, 1.0))
                    self._notify(
                        f"OpenRouter model {model} hit error/rate-limit ({type(exc).__name__}); "
                        f"retrying in {delay:.1f}s (attempt {attempt}/{self.max_retries})."
                    )
                    time.sleep(delay)
        assert last_exc is not None
        raise last_exc

    def complete(
        self,
        messages: list[dict[str, str]],
        *,
        temperature: float = 0.2,
        max_tokens: int | None = None,
    ) -> str:
        """Complete a chat prompt using primary model, falling back on failure/rate-limit."""
        try:
            content, attempts = self._call_model_with_retries(
                self.primary_model, messages, temperature, max_tokens
            )
            self.events.append(LLMCallEvent(model=self.primary_model, fallback_used=False, attempts=attempts))
            return content
        except Exception as primary_exc:
            if not self.fallback_model or self.fallback_model == self.primary_model:
                raise LLMClientError(
                    f"Primary OpenRouter model {self.primary_model!r} failed: {primary_exc}"
                ) from primary_exc

            notice = (
                f"Primary OpenRouter model '{self.primary_model}' failed or was rate-limited "
                f"({type(primary_exc).__name__}); falling back to '{self.fallback_model}'."
            )
            self._notify(notice)
            try:
                content, attempts = self._call_model_with_retries(
                    self.fallback_model, messages, temperature, max_tokens
                )
                self.events.append(
                    LLMCallEvent(
                        model=self.fallback_model,
                        fallback_used=True,
                        attempts=attempts,
                        message=notice,
                    )
                )
                return content
            except Exception as fallback_exc:
                raise LLMClientError(
                    f"Both primary ({self.primary_model}) and fallback ({self.fallback_model}) "
                    f"OpenRouter models failed. Primary error: {primary_exc}; Fallback error: {fallback_exc}"
                ) from fallback_exc

    def complete_json(
        self,
        messages: list[dict[str, str]],
        schema: Type[T],
        *,
        temperature: float = 0.1,
        max_tokens: int | None = None,
        repair_attempts: int = 2,
    ) -> T:
        """Request strict JSON matching `schema`, using local repair and LLM repair prompt on failure."""
        schema_json = json.dumps(schema.model_json_schema(), separators=(",", ":"))
        augmented_messages = [dict(m) for m in messages]
        schema_instruction = (
            f"\n\nYou MUST respond with ONLY a raw JSON object matching this exact JSON Schema "
            f"(no markdown fences, no commentary, double-escape any backslashes inside strings):\n{schema_json}"
        )
        if augmented_messages and augmented_messages[0].get("role") == "system":
            augmented_messages[0]["content"] = augmented_messages[0]["content"] + schema_instruction
        else:
            augmented_messages.insert(0, {"role": "system", "content": schema_instruction.strip()})

        raw = self.complete(augmented_messages, temperature=temperature, max_tokens=max_tokens)
        last_error: Exception | None = None

        for attempt in range(repair_attempts + 1):
            cleaned = _strip_json_fences(raw)
            try:
                parsed = json.loads(cleaned)
                return schema.model_validate(parsed)
            except (json.JSONDecodeError, ValidationError) as exc:
                # Try fast deterministic local JSON syntax repair before spending another API call.
                try:
                    repaired_obj = json_repair.loads(cleaned)
                    if isinstance(repaired_obj, (dict, list)):
                        return schema.model_validate(repaired_obj)
                except Exception:
                    pass

                last_error = exc
                if attempt >= repair_attempts:
                    break
                self._notify(
                    f"Model returned invalid JSON for {schema.__name__}; "
                    f"running repair prompt ({attempt + 1}/{repair_attempts})."
                )
                repair_messages = [
                    {
                        "role": "system",
                        "content": (
                            "You are a strict JSON repair tool. Return ONLY valid JSON matching the requested "
                            "schema with no markdown fences, comments, or extra prose."
                        ),
                    },
                    {
                        "role": "user",
                        "content": (
                            f"Fix the following JSON so it strictly satisfies the schema {schema.__name__}.\n"
                            f"Validation/parse error:\n{exc}\n\n"
                            f"JSON schema:\n{schema_json}\n\n"
                            f"Broken output:\n{raw}"
                        ),
                    },
                ]
                raw = self.complete(repair_messages, temperature=0.0, max_tokens=max_tokens)

        raise LLMClientError(f"Failed to obtain valid {schema.__name__} JSON after repair: {last_error}")
