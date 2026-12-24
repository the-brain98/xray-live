"""
xray_live.py - the local server behind the X-RAY LIVE browser extension.

The extension sends the captions of whatever is playing in a tab. This server:
  1. spots checkable claims and non-answers in the rolling transcript (a warm Claude Haiku process, ~1-3s)
  2. researches each claim in two passes that run at the same time:
       quick: Haiku + 1 web search  -> context/fact cards, usually ~10-20s   (sent as status "partial")
       deep:  Sonnet + web search   -> quote + agrees/disagrees pair         (sent as status "done")
  3. runs every card through credibility.py
     (link must load, quotes must be verbatim on the linked page, agrees/disagrees only as a pair)
  4. streams claims and cards back to the side panel (Server-Sent Events)

It uses YOUR Claude Code login (the `claude` command) for all model calls.

Speed notes:
  - a fresh `claude -p` call can spend ~20s just starting up (plugins, connectors). So every Claude
    process here starts lean (no MCP servers, no user settings, no skills) and AHEAD of time (warm).
  - the claim detector is one long-lived process fed over stream-json: ~1-2s per check once warm.
  - research processes are pre-started in small pools and used once each (fresh context per claim).
  - newest claims are researched first; starting a new session drops the old session's queue.

Run (Python 3.10+, no packages to install):
  python3 server/xray_live.py                     # http://127.0.0.1:8787
  python3 server/xray_live.py --no-deep           # lighter: quick pass only
  OPENAI_API_KEY=... python3 server/xray_live.py  # experimental: audio mode for pages without captions
"""
from __future__ import annotations

import argparse, concurrent.futures, difflib, itertools, json, logging, os, queue
import secrets, shutil, subprocess, sys, threading, time, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import credibility  # noqa: E402

VERSION = "0.2"
LOG = logging.getLogger("xray_live")

ap = argparse.ArgumentParser(description="X-RAY LIVE local server")
ap.add_argument("--port", type=int, default=8787)
ap.add_argument("--host", default="127.0.0.1")
ap.add_argument("--claude", default=shutil.which("claude") or "~/.local/bin/claude",
                help="path to the Claude Code CLI (default: `claude` on PATH)")
ap.add_argument("--detect-model", default="haiku")
ap.add_argument("--quick-model", default="haiku")
ap.add_argument("--deep-model", default="sonnet")
ap.add_argument("--quick-workers", type=int, default=3)
ap.add_argument("--deep-workers", type=int, default=2)
ap.add_argument("--no-deep", action="store_true", help="only run the quick pass (lighter on a slow Mac)")
ap.add_argument("--min-new-words", type=int, default=12)   # check for claims after this many new words...
ap.add_argument("--idle-flush", type=float, default=2.5)    # ...or after this many quiet seconds
ap.add_argument("--window-words", type=int, default=220)   # recent transcript the detector sees
ap.add_argument("--url-timeout", type=float, default=5.0)
ap.add_argument("--max-claim-age", type=float, default=240)  # skip research for claims queued longer than this
ARGS: argparse.Namespace

# Lean flags: no MCP connectors, no user/project settings (plugins, hooks), no skills, no saved session.
LEAN = ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "",
        "--disable-slash-commands", "--no-session-persistence"]

DETECT_SYSTEM = """You watch a live transcript of a public figure (press conference, hearing, podcast, interview, rally).
Each message has ALREADY FOUND claims and the RECENT transcript. Find NEW statements in the recent transcript worth checking:
- "checkable": a concrete factual claim, number, record, policy status, or attribution that public sources can confirm or contradict
- "non-answer": the speaker is addressing something specific and talks without saying anything concrete
Skip greetings, applause lines and pure opinion with nothing checkable, and anything in ALREADY FOUND.
Reply with ONLY a JSON array (empty array if nothing new): [{"quote": "exact words copied from the transcript", "topic": "2-4 word label", "label": "checkable" | "non-answer"}]
Quotes must be copied word-for-word, 6-40 words. At most 3 items. Reply instantly, no commentary."""

CARD_RULES = """Every card needs a real "url" that appeared in your search results. Text says what the source says;
never write verdicts ("true", "false", "misleading", "claim holds", "accurate"). Reply with ONLY JSON: {"cards": [...]}"""

QUICK_PROMPT = """Fast source check. Do exactly ONE web search, then answer immediately.
Spoken live in "{title}": "{quote}" (topic: {topic}{nonanswer})
Return 1-2 cards: {{"type": "context" | "fact", "text": "<=20 words", "source_title": "...", "url": "https://...", "kind": "fact"}}
{rules}"""

DEEP_PROMPT = """Research this statement spoken live in "{title}": "{quote}" (topic: {topic}{nonanswer})
Use up to 3 web searches. Basic context is handled elsewhere; return only these if you find them:
- {{"type": "quote", "who": "named person", "text": "verbatim words found on the linked page", "url": "https://...", "kind": "opinion"}}
- a PAIR from named credible sources when the claim is debated:
  {{"type": "agrees", "who": "...", "text": "...", "url": "https://...", "kind": "opinion"}} and
  {{"type": "disagrees", "who": "...", "text": "...", "url": "https://...", "kind": "opinion"}}
- {{"type": "fact", "text": "<=20 words", "url": "https://...", "kind": "fact"}} for a key number or record
Return an empty list if nothing solid. {rules}"""

NONANSWER_HINT = "; the speaker did not answer directly, so give context on what the actual situation or open question is"


def norm(text: str) -> str:
    return credibility.normalize_text(text)


# ---------------------------------------------------------------- warm Claude processes
class ClaudeProc:
    """One long-lived `claude -p` speaking stream-json. Startup happens at spawn, off the critical path."""

    def __init__(self, model: str, tools: tuple[str, ...] = (), system: str | None = None):
        cmd = [os.path.expanduser(ARGS.claude), "-p", "--input-format", "stream-json",
               "--output-format", "stream-json", "--verbose", "--model", model, *LEAN]
        if tools:
            cmd += ["--tools", ",".join(tools), "--allowedTools", ",".join(tools)]
        else:
            cmd += ["--tools", ""]
        if system:
            cmd += ["--append-system-prompt", system]
        self.model, self.turns, self.spawned = model, 0, time.time()
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, text=True, bufsize=1, cwd="/tmp")
        self.results: queue.Queue = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        for line in self.proc.stdout:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "result":
                self.results.put(event)
        self.results.put(None)

    def alive(self) -> bool:
        return self.proc.poll() is None

    def ask(self, text: str, timeout: float) -> Any:
        self.proc.stdin.write(json.dumps({"type": "user", "message": {"role": "user", "content": text}}) + "\n")
        self.proc.stdin.flush()
        try:
            event = self.results.get(timeout=timeout)
        except queue.Empty:
            self.close()
            raise TimeoutError(f"{self.model} took longer than {timeout:.0f}s")
        if event is None:
            raise RuntimeError(f"{self.model} process exited")
        if event.get("is_error"):
            raise RuntimeError(str(event.get("result"))[:200])
        self.turns += 1
        return credibility.json_from_text(str(event.get("result", "")))

    def close(self) -> None:
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.terminate()
        except OSError:
            pass


class WarmPool:
    """Keeps `size` processes started and idle. take() hands one out and starts a replacement."""

    def __init__(self, size: int, **kwargs):
        self.kwargs, self.idle = kwargs, queue.Queue()
        for _ in range(size):
            self.idle.put(ClaudeProc(**kwargs))

    def take(self) -> ClaudeProc:
        proc = None
        while proc is None or not proc.alive():
            try:
                proc = self.idle.get_nowait()
            except queue.Empty:
                proc = ClaudeProc(**self.kwargs)        # pool ran dry: cold start
        self.idle.put(ClaudeProc(**self.kwargs))        # replace it right away
        return proc


class Detector:
    """Shared, long-lived claim spotter. Recycled every 25 turns so its context stays small."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = self._new()
        self.next = self._new()

    def _new(self) -> ClaudeProc:
        return ClaudeProc(model=ARGS.detect_model, system=DETECT_SYSTEM)

    def ask(self, text: str) -> Any:
        with self.lock:
            if self.proc.turns >= 25 or not self.proc.alive():
                self.proc.close()
                self.proc, self.next = self.next, self._new()
            try:
                return self.proc.ask(text, timeout=45)
            except Exception:
                self.proc.close()
                self.proc, self.next = self.next, self._new()
                raise


# ---------------------------------------------------------------- sessions
class Session:
    def __init__(self, sid: str, url: str, title: str, source: str):
        self.id, self.url, self.title, self.source = sid, url, title, source
        self.segments: list[dict[str, Any]] = []
        self.claims: dict[str, dict[str, Any]] = {}
        self.backlog: list[dict[str, Any]] = []            # replayed to late subscribers
        self.subscribers: list[queue.Queue] = []
        self.lock = threading.Lock()
        self.new_words = 0
        self.last_input = 0.0
        self.oldest_unchecked = 0.0                         # arrival time of the oldest words not yet checked
        self.wake = threading.Event()
        self.closed = False
        self.claim_ids = itertools.count(1)
        threading.Thread(target=self._detector_loop, daemon=True, name=f"detect-{sid}").start()

    def close(self) -> None:
        self.closed = True
        self.wake.set()

    # ---- events ----
    def emit(self, event: dict[str, Any]) -> None:
        with self.lock:
            if event["type"] != "transcript":
                self.backlog.append(event)
            subs = list(self.subscribers)
        for q in subs:
            q.put(event)

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue()
        with self.lock:
            for event in self.backlog:
                q.put(event)
            self.subscribers.append(q)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self.lock:
            if q in self.subscribers:
                self.subscribers.remove(q)

    # ---- transcript in ----
    def add_segments(self, segments: list[dict[str, Any]]) -> None:
        now = time.time()
        clean = []
        for seg in segments:
            text = " ".join(str(seg.get("text", "")).split())
            if text:
                clean.append({"text": text, "media_time": seg.get("media_time"), "arrived": now})
        if not clean:
            return
        with self.lock:
            self.segments.extend(clean)
            if self.new_words == 0:
                self.oldest_unchecked = now
            self.new_words += sum(len(s["text"].split()) for s in clean)
            self.last_input = now
        for s in clean:
            self.emit({"type": "transcript", "text": s["text"], "media_time": s["media_time"]})
        self.wake.set()

    # ---- claim detection ----
    def _window(self) -> list[dict[str, Any]]:
        out, words = [], 0
        with self.lock:
            for seg in reversed(self.segments):
                out.append(seg)
                words += len(seg["text"].split())
                if words >= ARGS.window_words:
                    break
        return list(reversed(out))

    def _detector_loop(self) -> None:
        while not self.closed:
            self.wake.wait(timeout=0.5)
            self.wake.clear()
            with self.lock:
                pending = self.new_words
                quiet = time.time() - self.last_input
                heard_at = self.oldest_unchecked
            if self.closed or pending == 0 or (pending < ARGS.min_new_words and quiet < ARGS.idle_flush):
                continue
            with self.lock:
                self.new_words = 0
            try:
                self._detect(heard_at)
            except Exception as exc:  # keep listening even if one detection fails
                LOG.warning("detect failed: %s", exc)
                self.emit({"type": "status", "message": f"Claim check hiccup: {exc}"[:160], "level": "warn"})

    def _detect(self, heard_at: float) -> None:
        window = self._window()
        if not window:
            return
        lines = []
        for seg in window:
            t = seg["media_time"]
            stamp = f"[{int(t // 60):02d}:{int(t % 60):02d}] " if isinstance(t, (int, float)) else ""
            lines.append(stamp + seg["text"])
        found = "\n".join(f"- {c['quote']}" for c in list(self.claims.values())[-12:]) or "(none)"
        t0 = time.time()
        result = DETECTOR.ask(f"ALREADY FOUND:\n{found}\n\nRECENT TRANSCRIPT:\n" + "\n".join(lines))
        LOG.info("[%s] detect %.1fs (words waited %.1fs) -> %d claims", self.id, time.time() - t0,
                 time.time() - heard_at, len(result) if isinstance(result, list) else 0)
        if isinstance(result, list):
            for item in result[:3]:
                if isinstance(item, dict):
                    self._add_claim(item, window, heard_at)

    def _add_claim(self, item: dict[str, Any], window: list[dict[str, Any]], heard_at: float) -> None:
        if self.closed:
            return
        label = item.get("label") if item.get("label") in ("checkable", "non-answer") else "checkable"
        moment = {"quote": str(item.get("quote", "")), "topic": str(item.get("topic", ""))[:60]}
        fixed, score = credibility.validate_quote(moment, window)       # the quote must really be in the transcript
        if not fixed:
            LOG.info("claim dropped, quote not in transcript (%.2f): %s", score, moment["quote"])
            return
        q = norm(fixed["quote"])
        with self.lock:
            if any(difflib.SequenceMatcher(None, q, norm(c["quote"])).ratio() > 0.8
                   for c in self.claims.values()):
                return                                           # already have this one
            cid = f"c{next(self.claim_ids)}"
            claim = {"claim_id": cid, "quote": fixed["quote"], "topic": moment["topic"], "label": label,
                     "media_time": locate(fixed["quote"], window), "status": "checking"}
            self.claims[cid] = claim
        claim["_t"] = {"heard": heard_at, "claim": time.time()}
        claim["_cards"], claim["_passes"] = [], set()
        LOG.info("[%s] %s claim at +%.1fs after words arrived: %s", self.id, cid,
                 time.time() - heard_at, fixed["quote"][:90])
        self.emit({"type": "claim", **{k: v for k, v in claim.items() if not k.startswith("_")}})
        order = (-time.time(), next(SEQ))                        # newest first; SEQ breaks ties
        QUICK_Q.put((*order, self, claim))
        if not ARGS.no_deep:
            DEEP_Q.put((*order, self, claim))


def locate(quote: str, window: list[dict[str, Any]]) -> float | None:
    """media_time of the segment where the quote starts (best match on its first words)."""
    head = " ".join(norm(quote).split()[:6])
    best, best_t = 0.0, None
    for seg in window:
        if seg["media_time"] is None:
            continue
        score = difflib.SequenceMatcher(None, head, norm(seg["text"])[: len(head) + 20]).ratio()
        if head and head in norm(seg["text"]):
            score = 2.0
        if score > best:
            best, best_t = score, seg["media_time"]
    return best_t


# ---------------------------------------------------------------- research (two passes, newest first)
URLS: credibility.URLChecker
URL_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=8)
SEQ = itertools.count()
QUICK_Q: queue.PriorityQueue = queue.PriorityQueue()
DEEP_Q: queue.PriorityQueue = queue.PriorityQueue()


def validate(cards: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Check every link in parallel first (the slow part), then apply credibility.py's rules from the cache."""
    urls = {c.get("url") for c in cards if isinstance(c.get("url"), str) and c["url"].startswith("http")}
    list(URL_POOL.map(URLS, urls))
    dropped: list[dict[str, Any]] = []
    valid = credibility.validate_cards(cards, URLS, dropped, page_text=URLS.page_text)
    for d in dropped:
        LOG.info("  dropped card (%s): %s", d["reason"], d["item"].get("url"))
    return valid, dropped


def research_worker(pass_name: str, q: queue.PriorityQueue, pool: WarmPool, template: str) -> None:
    while True:
        _, _, session, claim = q.get()
        cid = claim["claim_id"]
        if session.closed or time.time() - claim["_t"]["claim"] > ARGS.max_claim_age:
            LOG.info("[%s] %s %s skipped (session closed or claim too old)", session.id, cid, pass_name)
            continue
        t0 = time.time()
        cards: list[dict[str, Any]] = []
        try:
            proc = pool.take()
            try:
                result = proc.ask(template.format(
                    title=session.title or "a live video", quote=claim["quote"], topic=claim["topic"],
                    nonanswer=NONANSWER_HINT if claim["label"] == "non-answer" else "", rules=CARD_RULES),
                    timeout=90 if pass_name == "quick" else 180)
            finally:
                proc.close()
            raw = result.get("cards", []) if isinstance(result, dict) else result
            cards = [c for c in raw or [] if isinstance(c, dict)]
        except Exception as exc:
            LOG.warning("[%s] %s %s pass failed: %s", session.id, cid, pass_name, exc)
        t1 = time.time()
        finish(session, claim, pass_name, cards, t0, t1)


def finish(session: Session, claim: dict[str, Any], pass_name: str, cards: list[dict[str, Any]],
           t0: float, t1: float) -> None:
    with session.lock:
        seen = {(c.get("type"), c.get("url")) for c in claim["_cards"]}
        claim["_cards"] += [c for c in cards if (c.get("type"), c.get("url")) not in seen]
        claim["_passes"].add(pass_name)
        merged = list(claim["_cards"])
        done = claim["_passes"] >= ({"quick"} if ARGS.no_deep else {"quick", "deep"})
    valid, dropped = validate(merged)
    t2 = time.time()
    status = "done" if done else "partial"
    claim["status"] = status
    LOG.info("[%s] %s %s pass: research %.1fs, link checks %.1fs, %d cards (%d dropped) | "
             "+%.1fs after words arrived", session.id, claim["claim_id"], pass_name, t1 - t0, t2 - t1,
             len(valid), len(dropped), t2 - claim["_t"]["heard"])
    session.emit({"type": "result", "claim_id": claim["claim_id"], "status": status, "cards": valid,
                  "dropped": len(dropped), "seconds": round(t2 - claim["_t"]["claim"], 1)})


# ---------------------------------------------------------------- optional speech-to-text
def stt_enabled() -> bool:
    return bool(os.environ.get("OPENAI_API_KEY"))


def transcribe(audio: bytes) -> str:
    boundary = "xray" + secrets.token_hex(8)
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n'.encode(),
        f'--{boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\nen\r\n'.encode(),
        (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="chunk.webm"\r\n'
         f'Content-Type: audio/webm\r\n\r\n').encode() + audio + b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ]
    req = urllib.request.Request(
        "https://api.openai.com/v1/audio/transcriptions", data=b"".join(parts), method="POST",
        headers={"Authorization": f"Bearer {os.environ['OPENAI_API_KEY']}",
                 "Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp).get("text", "").strip()


# ---------------------------------------------------------------- HTTP
SESSIONS: dict[str, Session] = {}
DETECTOR: Detector
CLAUDE_PROBLEM: str | None = None       # set if the warm-up shows Claude Code can't run (e.g. not logged in)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *a):  # quiet access log
        LOG.debug(fmt, *a)

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, code: int, body: dict[str, Any]) -> None:
        data = json.dumps(body).encode()
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self) -> bytes:
        return self.rfile.read(int(self.headers.get("Content-Length") or 0))

    def _session(self, sid: str | None) -> Session | None:
        s = SESSIONS.get(sid or "")
        if not s:
            self._json(404, {"error": "unknown session_id"})
        return s

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(url.query)
        if url.path == "/health":
            return self._json(200, {"ok": True, "version": VERSION, "stt": stt_enabled(),
                                    "claude": CLAUDE_PROBLEM or "ok"})
        if url.path == "/events":
            s = self._session((qs.get("session_id") or [None])[0])
            if s:
                self._stream(s)
            return
        self._json(404, {"error": "not found"})

    def _stream(self, s: Session) -> None:
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        q = s.subscribe()
        try:
            self.wfile.write(b'data: {"type":"status","message":"Listening","level":"info"}\n\n')
            self.wfile.flush()
            while True:
                try:
                    event = q.get(timeout=15)
                    self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
                except queue.Empty:
                    self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            s.unsubscribe(q)
            self.close_connection = True

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(url.query)
        if url.path == "/audio":
            raw = self._body()
            s = self._session((qs.get("session_id") or [None])[0])
            if not s:
                return
            if not stt_enabled():
                return self._json(501, {"error": "no speech-to-text configured"})
            threading.Thread(target=self._transcribe_chunk, args=(s, raw), daemon=True).start()
            return self._json(200, {"ok": True})
        try:
            body = json.loads(self._body() or b"{}")
        except json.JSONDecodeError:
            return self._json(400, {"error": "bad json"})
        if url.path == "/session":
            for old in SESSIONS.values():   # one person, one live feed: drop older sessions' queued work
                old.close()
            sid = "s_" + secrets.token_hex(3)
            SESSIONS[sid] = Session(sid, str(body.get("url", "")), str(body.get("title", "")),
                                    str(body.get("source", "")))
            LOG.info("session %s: %s (%s)", sid, body.get("title"), body.get("source"))
            if CLAUDE_PROBLEM:
                SESSIONS[sid].emit({"type": "status", "message": CLAUDE_PROBLEM, "level": "error"})
            return self._json(200, {"session_id": sid})
        if url.path == "/transcript":
            s = self._session(body.get("session_id"))
            if s:
                s.add_segments(body.get("segments") or [])
                self._json(200, {"ok": True})
            return
        self._json(404, {"error": "not found"})

    @staticmethod
    def _transcribe_chunk(s: Session, raw: bytes) -> None:
        try:
            text = transcribe(raw)
            if text:
                s.add_segments([{"text": text, "media_time": None}])
        except Exception as exc:
            s.emit({"type": "status", "message": f"Speech-to-text failed: {exc}"[:200], "level": "warn"})


def main() -> None:
    global ARGS, DETECTOR, URLS
    ARGS = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    claude = os.path.expanduser(ARGS.claude)
    if not (os.path.isfile(claude) and os.access(claude, os.X_OK)):
        sys.exit("Can't find the Claude Code CLI (`claude`). Install it and log in "
                 "(https://docs.claude.com/en/docs/claude-code), or pass --claude /path/to/claude.")
    URLS = credibility.URLChecker(timeout=ARGS.url_timeout)
    # take the port first: a second copy exits here before starting any Claude processes
    try:
        server = ThreadingHTTPServer((ARGS.host, ARGS.port), Handler)
    except OSError as exc:
        if exc.errno in (48, 98):                            # address already in use (macOS, Linux)
            sys.exit(f"Port {ARGS.port} is already in use: the X-RAY server is probably already running. "
                     f"Check http://{ARGS.host}:{ARGS.port}/health, or use --port.")
        raise
    t0 = time.time()
    DETECTOR = Detector()
    quick_pool = WarmPool(ARGS.quick_workers, model=ARGS.quick_model, tools=("WebSearch",))
    for _ in range(ARGS.quick_workers):
        threading.Thread(target=research_worker, args=("quick", QUICK_Q, quick_pool, QUICK_PROMPT),
                         daemon=True).start()
    if not ARGS.no_deep:
        deep_pool = WarmPool(ARGS.deep_workers, model=ARGS.deep_model, tools=("WebSearch", "WebFetch"))
        for _ in range(ARGS.deep_workers):
            threading.Thread(target=research_worker, args=("deep", DEEP_Q, deep_pool, DEEP_PROMPT),
                             daemon=True).start()
    # warm-up: the first answer from a fresh process includes its startup, so pay that now
    def warm_up() -> None:
        global CLAUDE_PROBLEM
        try:
            DETECTOR.ask("ALREADY FOUND:\n(none)\n\nRECENT TRANSCRIPT:\nHello everyone.")
            CLAUDE_PROBLEM = None
            LOG.info("detector warm in %.1fs. Ready: press START in the X-RAY side panel.", time.time() - t0)
        except Exception as exc:
            CLAUDE_PROBLEM = ("Claude Code is not logged in. Run `claude` in a terminal, log in, then restart "
                              "this server." if "log" in str(exc).lower() else f"Claude Code failed to start: {exc}")
            LOG.error("\n\n  %s\n", CLAUDE_PROBLEM)
    threading.Thread(target=warm_up, daemon=True).start()
    server.daemon_threads = True
    LOG.info("X-RAY LIVE server v%s on http://%s:%d  (speech-to-text: %s)", VERSION, ARGS.host, ARGS.port,
             "on" if stt_enabled() else "off, captions only")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
