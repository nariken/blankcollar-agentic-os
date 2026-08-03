"""Classifier — decides which agent should handle a given subtask.

Two modes:
  1. LLM-driven (Portkey configured) — sends the subtask to a small
     completion and returns the model's verdict. Routes through the
     AI gateway so every classification is logged + traced.
  2. Keyword-only (no Portkey keys) — pure-function pattern matching
     against the subtask text. Deterministic and testable.

Returns one of: "openclaw" (web/tool actions), "hermes" (reasoning,
drafting, summarising), or "finish" (no further work — return the input).
"""

from __future__ import annotations

import logging
import re
from typing import Literal

from app.config import settings

log = logging.getLogger("langgraph.classifier")

Decision = Literal["hermes", "openclaw", "finish"]


_URL_RE = re.compile(r"\bhttps?://[^\s)>\]\"']+")
_EMAIL_VERB_RE = re.compile(
    r"\b(send.*to|email|mail|reply|write\s+to)\b", re.IGNORECASE
)
_SEARCH_VERB_RE = re.compile(
    r"\b(search|google|find|look\s+up|research|investigate|browse)\b", re.IGNORECASE
)
_REASONING_VERB_RE = re.compile(
    r"\b("
    r"summari[sz]e|outline|draft|plan|decide|analy[sz]e|"
    r"synthesi[sz]e|compare|propose|review|explain"
    r")\b",
    re.IGNORECASE,
)


def classify_keywords(*, title: str, description: str, sub_input: dict) -> Decision:
    """Pure deterministic classifier. No LLM. Used as a fallback and as
    the unit-test surface."""
    haystack = f"{title}\n{description}\n{_dict_text(sub_input)}"

    # Explicit skill markers in input → trust them
    skill = (sub_input.get("skill") or "").strip()
    if skill in {"web.fetch", "web.search", "email.send"}:
        return "openclaw"
    if skill in {"reason", "summarise", "draft", "decide"}:
        return "hermes"

    # URL or web-action verbs → openclaw
    if _URL_RE.search(haystack) or _EMAIL_VERB_RE.search(haystack) or _SEARCH_VERB_RE.search(haystack):
        return "openclaw"

    # Reasoning verbs → hermes
    if _REASONING_VERB_RE.search(haystack):
        return "hermes"

    # Default: hermes (reasoning is the safer general-purpose default)
    return "hermes"


def _dict_text(d: dict) -> str:
    parts: list[str] = []
    for k, v in (d or {}).items():
        if isinstance(v, str):
            parts.append(f"{k}: {v}")
    return "\n".join(parts)


def llm_provider() -> str:
    if settings.llm_provider.lower() == "local_cli":
        return "local_cli" if settings.llm_bridge_token else "none"
    if settings.portkey_api_key and settings.portkey_virtual_key_anthropic:
        return "portkey"
    return "none"


_SYSTEM_PROMPT = """You route subtasks to one of two specialist agents in the Blank Collar Agentic OS.

Choices (reply with EXACTLY one word, lowercase):
- openclaw — if the subtask needs a web action: fetching a URL, running a web search, sending an email, browser-clicking.
- hermes — if the subtask needs reasoning: summarising, drafting, analysing, deciding, planning.
- finish — if the subtask has already been handled or no further work is needed.

Reply with ONLY the single word. No explanation, no punctuation, no quotes."""


async def classify_with_llm(
    *, title: str, description: str, sub_input: dict
) -> Decision | None:
    """Returns the LLM's choice or None on any failure (caller falls
    back to keyword classification)."""
    provider = llm_provider()
    if provider == "none":
        return None

    user = (
        f"Title: {title}\n"
        f"Description: {description}\n"
        f"Input keys: {list((sub_input or {}).keys())}"
    )

    if provider == "local_cli":
        return await _classify_via_bridge(user)

    try:
        # Anthropic SDK routed through Portkey via base_url + x-portkey-*
        # headers. Wire format unchanged.
        from anthropic import AsyncAnthropic

        client = AsyncAnthropic(
            api_key="portkey-handles-this",
            base_url=settings.portkey_base_url,
            default_headers={
                "x-portkey-api-key": settings.portkey_api_key or "",
                "x-portkey-virtual-key": settings.portkey_virtual_key_anthropic or "",
            },
        )
        msg = await client.messages.create(
            model=settings.classifier_model,
            max_tokens=settings.classifier_max_tokens,
            system=_SYSTEM_PROMPT,
            messages=[{"role": "user", "content": user}],
        )
        content = "".join(
            getattr(b, "text", "") for b in msg.content
        ).strip().lower()
    except Exception as e:
        log.warning("classifier LLM call failed: %s", e)
        return None

    word = content.split()[0] if content else ""
    if word in ("hermes", "openclaw", "finish"):
        return word  # type: ignore[return-value]
    log.warning("classifier returned unexpected word: %r", content[:40])
    return None


async def _classify_via_bridge(user: str) -> Decision | None:
    """Route the classification through the local CLI bridge.

    Same contract as the Portkey path: return None on any failure so the
    caller drops back to keyword classification.
    """
    import httpx

    timeout_s = settings.llm_bridge_timeout_ms / 1000
    try:
        async with httpx.AsyncClient(timeout=timeout_s + 15) as client:
            res = await client.post(
                f"{settings.llm_bridge_url.rstrip('/')}/chat",
                headers={"authorization": f"Bearer {settings.llm_bridge_token}"},
                json={
                    "provider": settings.llm_bridge_provider,
                    "prompt": f"{_SYSTEM_PROMPT}\n\n{user}",
                    "timeout_ms": settings.llm_bridge_timeout_ms,
                },
            )
        if res.status_code >= 400:
            log.warning("classifier bridge call failed: %s %s", res.status_code, res.text[:200])
            return None
        content = (res.json().get("text") or "").strip().lower()
    except Exception as e:  # noqa: BLE001 - any failure falls back to keywords
        log.warning("classifier bridge call failed: %s", e)
        return None

    word = content.split()[0] if content else ""
    if word in ("hermes", "openclaw", "finish"):
        return word  # type: ignore[return-value]
    log.warning("classifier returned unexpected word: %r", content[:40])
    return None
