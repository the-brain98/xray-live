"""
credibility.py - the rules every X-RAY card has to pass before anyone sees it.

- No link, no card: every card needs an http(s) URL that actually loads.
- Quotes are verbatim: a "quote" card is dropped unless its words appear on the linked page.
- "agrees" and "disagrees" ship as a pair or not at all.
- Context and fact cards stay short (over 25 words = dropped, never truncated).
- A claim's quote must really be in the transcript (or be fixed to the closest exact window).

Standard library only.
"""
from __future__ import annotations

import difflib
import html
import json
import re
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
from typing import Any, Callable
from urllib.parse import urlparse

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"
)
MAX_PAGE_BYTES = 3_000_000


def ssl_context() -> ssl.SSLContext:
    """HTTPS verification that works out of the box. Certificate checks are never turned off.

    Python from python.org on macOS ships without root certificates (until you run its
    "Install Certificates" script), so every link would look broken. In that case we load the
    trusted roots macOS itself ships with. certifi is used if it happens to be installed.
    """
    context = ssl.create_default_context()
    try:
        import certifi  # optional
        context.load_verify_locations(certifi.where())
        return context
    except ImportError:
        pass
    if sys.platform == "darwin" and context.cert_store_stats().get("x509_ca", 0) == 0:
        roots = subprocess.run(
            ["/usr/bin/security", "find-certificate", "-a", "-p",
             "/System/Library/Keychains/SystemRootCertificates.keychain"],
            capture_output=True, text=True, check=False).stdout
        if roots:
            context.load_verify_locations(cadata=roots)
    return context


SSL_CONTEXT = ssl_context()


def normalize_text(text: str) -> str:
    """Lowercase, remove punctuation, and collapse whitespace."""
    return " ".join(re.sub(r"[^\w\s]", "", text.lower()).split())


def json_from_text(text: str) -> Any:
    """Parse JSON from a model reply, tolerating ```json fences and stray text around it."""
    text = text.strip()
    fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, flags=re.I | re.S)
    if fenced:
        text = fenced.group(1)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        starts = [pos for pos in (text.find("["), text.find("{")) if pos >= 0]
        start = min(starts) if starts else -1
        end = max(text.rfind("]"), text.rfind("}"))
        if start < 0 or end < start:
            raise
        return json.loads(text[start : end + 1])


class URLChecker:
    """Fetches each link once: does it load, and what text is on the page (for verbatim quote checks)."""

    def __init__(self, timeout: float = 10) -> None:
        self.timeout = timeout
        self.cache: dict[str, bool] = {}
        self.pages: dict[str, str] = {}

    def page_text(self, url: str) -> str:
        self(url)
        return self.pages.get(url, "")

    def __call__(self, url: str) -> bool:
        if url in self.cache:
            return self.cache[url]
        valid = False
        try:
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=self.timeout, context=SSL_CONTEXT) as response:
                valid = 200 <= response.status < 400
                if valid:
                    charset = response.headers.get_content_charset() or "utf-8"
                    raw = response.read(MAX_PAGE_BYTES).decode(charset, errors="replace")
                    body = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", raw)
                    body = html.unescape(re.sub(r"<[^>]+>", " ", body))
                    self.pages[url] = normalize_text(body)
        except (urllib.error.URLError, OSError, ValueError):
            valid = False
        self.cache[url] = valid
        return valid


def is_http_url(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    parsed = urlparse(value)
    return parsed.scheme in {"http", "https"} and bool(parsed.netloc)


def validate_cards(
    cards: list[dict[str, Any]],
    url_checker: Callable[[str], bool],
    dropped: list[dict[str, Any]] | None = None,
    page_text: Callable[[str], str] | None = None,
) -> list[dict[str, Any]]:
    """Return the cards that pass every rule; append the rest (with a reason) to `dropped`."""
    audit = dropped if dropped is not None else []
    valid: list[dict[str, Any]] = []

    def drop(card: dict[str, Any], reason: str) -> None:
        audit.append({"reason": reason, "item": card})

    for card in cards:
        url = card.get("url")
        if not is_http_url(url):
            drop(card, "missing or invalid http(s) URL")
            continue
        if not url_checker(url):
            drop(card, "URL fetch failed or returned a non-success status")
            continue
        if card.get("type") == "quote" and page_text is not None:
            quote = normalize_text(str(card.get("text", "")))
            if not quote or f" {quote} " not in f" {page_text(url)} ":
                drop(card, "quote not found verbatim on the linked page")
                continue
        if card.get("type") in {"context", "fact"} and len(str(card.get("text", "")).split()) > 25:
            drop(card, "context/fact text exceeds 25 words")
            continue
        valid.append(card)

    has_agrees = any(card.get("type") == "agrees" for card in valid)
    has_disagrees = any(card.get("type") == "disagrees" for card in valid)
    if has_agrees != has_disagrees:
        orphan = "agrees" if has_agrees else "disagrees"
        kept = []
        for card in valid:
            if card.get("type") == orphan:
                drop(card, f"{orphan} card has no validated counterpart")
            else:
                kept.append(card)
        valid = kept
    return valid


def validate_quote(
    claim: dict[str, Any], segments: list[dict[str, Any]], threshold: float = 0.8
) -> tuple[dict[str, Any] | None, float]:
    """Keep a quote found verbatim in the transcript, or replace it with the closest transcript window."""
    target = normalize_text(str(claim.get("quote", "")))
    full = normalize_text(" ".join(str(segment.get("text", "")) for segment in segments))
    if target and f" {target} " in f" {full} ":
        return dict(claim), 1.0
    if not target:
        return None, 0.0

    tokens: list[tuple[str, str]] = []
    for segment in segments:
        for original in str(segment.get("text", "")).split():
            normalized = normalize_text(original)
            if normalized:
                tokens.append((original, normalized))
    size_0 = len(target.split())
    delta = max(2, round(size_0 * 0.15))
    best: tuple[float, int, int] = (0.0, 0, 0)
    for size in range(max(1, size_0 - delta), size_0 + delta + 1):
        for start in range(0, len(tokens) - size + 1):
            candidate = " ".join(token[1] for token in tokens[start : start + size])
            score = difflib.SequenceMatcher(None, target, candidate).ratio()
            if score > best[0]:
                best = (score, start, start + size)
    if best[0] < threshold:
        return None, best[0]
    fixed = dict(claim)
    fixed["quote"] = " ".join(token[0] for token in tokens[best[1] : best[2]])
    fixed["quote_fixed"] = True
    return fixed, best[0]
