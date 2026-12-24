const DEFAULT_SERVER = "http://127.0.0.1:8787";

const ui = {
  power: document.querySelector("#powerButton"),
  settings: document.querySelector("#settingsButton"),
  dialog: document.querySelector("#settingsDialog"),
  form: document.querySelector("#settingsForm"),
  serverUrl: document.querySelector("#serverUrl"),
  showPopups: document.querySelector("#showPopups"),
  showTracking: document.querySelector("#showTracking"),
  statusText: document.querySelector("#statusText"),
  statusDot: document.querySelector("#statusDot"),
  source: document.querySelector("#sourceLabel"),
  transcript: document.querySelector("#transcript"),
  claims: document.querySelector("#claims"),
  claimCount: document.querySelector("#claimCount")
};

let tabId = null;
let state = null;
let events = null;
let transcriptLines = [];
const claims = new Map();

void initialize();

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "TAB_STATE_CHANGED" && message.tabId === tabId) {
    applyState(message.state);
  }
});

chrome.tabs.onActivated.addListener(() => void loadActiveTab());
chrome.tabs.onUpdated.addListener((updatedTabId, changeInfo) => {
  if (updatedTabId === tabId && changeInfo.status === "complete") void loadActiveTab();
});

ui.power.addEventListener("click", async () => {
  if (!tabId) return;
  ui.power.disabled = true;
  const turnOn = !state?.on;
  let streamId = null;
  if (turnOn) {
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    } catch (_) {}
  }
  await chrome.runtime.sendMessage({ type: "TOGGLE_TAB", tabId, turnOn, streamId });
  ui.power.disabled = false;
});

ui.settings.addEventListener("click", async () => {
  const settings = await chrome.storage.local.get(["serverUrl", "showPopups", "showTracking"]);
  ui.showTracking.checked = settings.showTracking !== false;
  ui.serverUrl.value = settings.serverUrl || DEFAULT_SERVER;
  ui.showPopups.checked = settings.showPopups !== false;
  ui.dialog.showModal();
});

ui.form.addEventListener("submit", async (event) => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const serverUrl = ui.serverUrl.value.trim().replace(/\/+$/, "") || DEFAULT_SERVER;
  await chrome.storage.local.set({ serverUrl, showPopups: ui.showPopups.checked, showTracking: ui.showTracking.checked });
  if (tabId != null) {
    chrome.tabs.sendMessage(tabId, { type: ui.showTracking.checked && state?.on ? "START_TRACKING" : "STOP_TRACKING" }).catch(() => {});
  }
  ui.dialog.close();
});

async function initialize() {
  const settings = await chrome.storage.local.get(["serverUrl", "showPopups"]);
  if (!settings.serverUrl || typeof settings.showPopups !== "boolean") {
    await chrome.storage.local.set({
      serverUrl: settings.serverUrl || DEFAULT_SERVER,
      showPopups: typeof settings.showPopups === "boolean" ? settings.showPopups : true
    });
  }
  await loadActiveTab();
}

async function loadActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  if (tabId !== tab.id) {
    tabId = tab.id;
    resetFeed();
  }
  const response = await chrome.runtime.sendMessage({ type: "GET_TAB_STATE", tabId });
  applyState(response?.state || null);
}

function applyState(nextState) {
  const previousSession = state?.session_id;
  state = nextState;
  const on = Boolean(state?.on);
  ui.power.textContent = on ? "STOP" : "START";
  ui.power.classList.toggle("on", on);
  ui.statusText.textContent = state?.status || "Off";
  ui.statusDot.className = "status-dot";
  if (on) ui.statusDot.classList.add("on");
  if (state?.level === "warn") ui.statusDot.classList.add("warn");
  if (state?.level === "error") ui.statusDot.classList.add("error");
  ui.source.textContent = sourceName(state?.source);

  if (!on) {
    closeEvents();
  } else if (state.session_id && state.session_id !== previousSession) {
    resetFeed();
    connectEvents();
  } else if (state.session_id && !events) {
    connectEvents();
  }
}

function connectEvents() {
  closeEvents();
  if (!state?.session_id || !state?.server_url) return;
  const url = `${state.server_url}/events?session_id=${encodeURIComponent(state.session_id)}`;
  events = new EventSource(url);
  events.onmessage = (event) => {
    try {
      handleEvent(JSON.parse(event.data));
    } catch (_) {}
  };
  events.onerror = () => {
    if (state?.on) setLocalStatus("Server connection lost · reconnecting", "warn");
  };
  events.onopen = () => {
    if (state?.on) setLocalStatus(state.source === "audio" ? "Listening · audio mode" : "Listening", "info");
  };
}

function closeEvents() {
  events?.close();
  events = null;
}

function handleEvent(event) {
  if (event.type === "transcript") {
    addTranscript(event.text);
    return;
  }
  if (event.type === "claim") {
    claims.set(event.claim_id, { ...event, cards: [], status: event.status || "checking" });
    renderClaims();
    return;
  }
  if (event.type === "result") {
    const claim = claims.get(event.claim_id);
    if (!claim) return;
    const updated = { ...claim, ...event };
    claims.set(event.claim_id, updated);
    renderClaims();
    chrome.runtime.sendMessage({ type: "RESULT_ARRIVED", tabId, claim, result: event }).catch(() => {});
    return;
  }
  if (event.type === "status") setLocalStatus(event.message, event.level);
}

function addTranscript(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean || transcriptLines[transcriptLines.length - 1] === clean) return;
  transcriptLines.push(clean);
  transcriptLines = transcriptLines.slice(-3);
  ui.transcript.classList.remove("empty-state");
  ui.transcript.replaceChildren(...transcriptLines.map((line) => {
    const node = document.createElement("p");
    node.className = "transcript-line";
    node.textContent = line;
    return node;
  }));
}

function renderClaims() {
  const ordered = [...claims.values()].reverse();
  ui.claimCount.textContent = String(ordered.length);
  if (!ordered.length) {
    ui.claims.className = "claims empty-state";
    ui.claims.textContent = state?.on
      ? "Listening. Checkable claims show up here within a few seconds."
      : "Press START on any video with captions.";
    return;
  }
  ui.claims.className = "claims";
  ui.claims.replaceChildren(...ordered.map(renderClaim));
}

function renderClaim(claim) {
  const article = document.createElement("article");
  article.className = "claim";

  const top = document.createElement("div");
  top.className = "claim-top";
  const topic = document.createElement("div");
  topic.className = "topic";
  topic.textContent = claim.topic || "Claim";
  const timestamp = document.createElement("button");
  timestamp.type = "button";
  timestamp.className = "timestamp";
  timestamp.textContent = formatTime(claim.media_time);
  timestamp.title = "Seek to this moment";
  timestamp.disabled = !Number.isFinite(claim.media_time);
  timestamp.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "SEEK_MEDIA", tabId, mediaTime: claim.media_time }).catch(() => {});
  });
  top.append(topic, timestamp);

  const quote = document.createElement("div");
  quote.className = "quote";
  quote.textContent = claim.quote || "";
  article.append(top, quote);

  if (claim.label === "non-answer") {
    const neutral = document.createElement("span");
    neutral.className = "neutral-chip";
    neutral.textContent = "NO DIRECT ANSWER";
    article.append(neutral);
  }

  if (claim.status === "checking") {
    const checking = document.createElement("div");
    checking.className = "claim-state checking";
    checking.textContent = "CHECKING SOURCES…";
    article.append(checking);
  } else if (claim.status === "failed") {
    const failed = document.createElement("div");
    failed.className = "claim-state";
    failed.textContent = "COULDN'T FIND SOLID SOURCES FOR THIS ONE";
    article.append(failed);
  } else {
    const cards = renderCards(claim.cards || []);
    if (cards.childElementCount) {
      article.append(cards);
      if (claim.status === "partial") {
        const more = document.createElement("div");
        more.className = "claim-state checking more";
        more.textContent = "MORE SOURCES COMING…";
        article.append(more);
      }
    } else if (claim.status === "partial") {
      const checking = document.createElement("div");
      checking.className = "claim-state checking";
      checking.textContent = "DIGGING DEEPER…";
      article.append(checking);
    } else {
      const none = document.createElement("div");
      none.className = "claim-state";
      none.textContent = claim.label === "non-answer" ? "NOTHING SPECIFIC TO CHECK" : "NO SOURCES PASSED OUR CHECKS";
      article.append(none);
    }
  }
  return article;
}

function renderCards(cards) {
  const wrap = document.createElement("div");
  wrap.className = "cards";
  cards = cards.filter((card) => card && isHttpUrl(card.url));
  const consumed = new Set();
  cards.forEach((card, index) => {
    if (consumed.has(index)) return;
    if (card.type === "agrees" || card.type === "disagrees") {
      const opposite = card.type === "agrees" ? "disagrees" : "agrees";
      const pairIndex = cards.findIndex((candidate, i) => i > index && !consumed.has(i) && candidate.type === opposite);
      if (pairIndex < 0) return;
      consumed.add(index);
      consumed.add(pairIndex);
      const pair = document.createElement("div");
      pair.className = "pair";
      const pairCards = card.type === "agrees" ? [card, cards[pairIndex]] : [cards[pairIndex], card];
      pair.append(...pairCards.map(renderCard));
      wrap.append(pair);
      return;
    }
    consumed.add(index);
    wrap.append(renderCard(card));
  });
  return wrap;
}

function renderCard(card) {
  const link = document.createElement("a");
  link.className = `source-card ${card.kind === "opinion" ? "opinion" : "fact"}`;
  link.href = card.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";

  const meta = document.createElement("div");
  meta.className = "card-meta";
  const type = document.createElement("span");
  type.className = `chip ${card.type || "context"}`;
  type.textContent = String(card.type || "context").toUpperCase();
  const kind = document.createElement("span");
  kind.className = "kind";
  kind.textContent = "OPINION";
  meta.append(type);
  if (card.kind === "opinion") meta.append(kind);   // facts are the default; only flag opinions
  link.append(meta);

  if (card.who) {
    const who = document.createElement("div");
    who.className = "who";
    who.textContent = card.who;
    link.append(who);
  }
  const text = document.createElement("div");
  text.className = "card-text";
  text.textContent = card.text || "Open source";
  link.append(text);

  const domain = document.createElement("div");
  domain.className = "domain";
  domain.textContent = domainFor(card.url);
  link.append(domain);
  return link;
}

function resetFeed() {
  transcriptLines = [];
  claims.clear();
  ui.transcript.className = "transcript empty-state";
  ui.transcript.textContent = "Captions from this tab show up here.";
  renderClaims();
  closeEvents();
}

function setLocalStatus(message, level = "info") {
  ui.statusText.textContent = message || "Listening";
  ui.statusDot.className = "status-dot";
  if (state?.on && level === "info") ui.statusDot.classList.add("on");
  if (level === "warn") ui.statusDot.classList.add("warn");
  if (level === "error") ui.statusDot.classList.add("error");
}

function sourceName(source) {
  return ({
    "youtube-captions": "YOUTUBE CC",
    texttrack: "TEXT TRACK",
    audio: "AUDIO",
    none: "NO SOURCE"
  })[source] || "OFF";
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return "--:--";
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}

function domainFor(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch (_) {
    return "source";
  }
}

function isHttpUrl(url) {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch (_) {
    return false;
  }
}
