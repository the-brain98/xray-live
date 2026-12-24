const DEFAULT_SERVER = "http://127.0.0.1:8787";
const STATE_KEY = "tabStates";
const queues = new Map();
const posting = new Set();

chrome.runtime.onInstalled.addListener(async () => {
  const saved = await chrome.storage.local.get(["serverUrl", "showPopups"]);
  const defaults = {};
  if (!saved.serverUrl) defaults.serverUrl = DEFAULT_SERVER;
  if (typeof saved.showPopups !== "boolean") defaults.showPopups = true;
  if (Object.keys(defaults).length) await chrome.storage.local.set(defaults);
});

chrome.action.onClicked.addListener((tab) => {
  // Start both user-gesture-gated operations before yielding the action event.
  const streamIdPromise = tab.id
    ? chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }).catch(() => null)
    : Promise.resolve(null);
  const panelPromise = tab.id
    ? chrome.sidePanel.open({ tabId: tab.id }).catch(() => {})
    : Promise.resolve();
  void handleActionClick(tab, panelPromise, streamIdPromise);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void stopTab(tabId, true);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "GET_TAB_STATE") {
    getTabState(message.tabId).then((state) => sendResponse({ state }));
    return true;
  }

  if (message.type === "TOGGLE_TAB") {
    void toggleFromPanel(message.tabId, message.turnOn, message.streamId || null).then(sendResponse);
    return true;
  }

  if (message.type === "CAPTION_BATCH") {
    const tabId = sender.tab?.id;
    if (tabId != null) void receiveSegments(tabId, message.segments || []);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "SEEK_MEDIA") {
    void seekMedia(message.tabId, message.mediaTime);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "RESULT_ARRIVED") {
    void showResultToast(message.tabId, message.claim, message.result);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "AUDIO_ERROR") {
    void updateStatus(message.tabId, message.message || "Audio capture failed", "error");
    return false;
  }

  return false;
});

async function handleActionClick(tab, panelPromise, streamIdPromise) {
  if (!tab.id) return;
  await panelPromise;

  const current = await getTabState(tab.id);
  if (current?.on) {
    await stopTab(tab.id);
    return;
  }
  await startTab(tab, streamIdPromise);
}

async function toggleFromPanel(tabId, turnOn, streamId) {
  if (!tabId) return { ok: false, error: "No active tab" };
  const state = await getTabState(tabId);
  const shouldStart = typeof turnOn === "boolean" ? turnOn : !state?.on;
  if (!shouldStart) {
    await stopTab(tabId);
    return { ok: true };
  }
  const tab = await chrome.tabs.get(tabId);
  return startTab(tab, Promise.resolve(streamId));
}

async function startTab(tab, streamIdPromise = Promise.resolve(null)) {
  const tabId = tab.id;
  if (!tabId) return { ok: false, error: "No active tab" };

  await setTabState(tabId, {
    on: false,
    starting: true,
    status: "Looking for captions…",
    level: "info",
    url: tab.url || "",
    title: tab.title || ""
  });

  try {
    const settings = await chrome.storage.local.get(["serverUrl"]);
    const serverUrl = normalizeServerUrl(settings.serverUrl || DEFAULT_SERVER);
    const [candidates, health] = await Promise.all([
      detectSources(tabId),
      fetchJson(`${serverUrl}/health`, { timeout: 4000 })
    ]);
    const chosen = chooseSource(candidates);

    let source = chosen?.source || "audio";
    let streamId = null;
    if (!health.ok) throw new Error("server-unreachable");

    if (source === "audio") {
      if (!health.data.stt) {
        await setTabState(tabId, {
          on: false,
          starting: false,
          source: "none",
          server_url: serverUrl,
          status: "No captions on this page. Audio mode needs speech-to-text set up on the server.",
          level: "warn"
        });
        await setBadge(tabId, false);
        return { ok: false, error: "stt-unavailable" };
      }
      streamId = await streamIdPromise;
      if (!streamId) throw new Error("Tab audio capture is not available on this page");
    }

    const session = await fetchJson(`${serverUrl}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: tab.url || "",
        title: tab.title || "",
        source
      }),
      timeout: 5000
    });
    if (!session.ok || !session.data.session_id) throw new Error("session-failed");

    const state = {
      on: true,
      starting: false,
      session_id: session.data.session_id,
      source,
      frame_id: chosen?.frameId ?? 0,
      server_url: serverUrl,
      url: tab.url || "",
      title: tab.title || "",
      status: source === "audio" ? "Listening · audio mode" : "Listening",
      level: "info",
      retry_at: 0,
      retry_count: 0,
      pending_segments: []
    };
    await setTabState(tabId, state);
    await setBadge(tabId, true);

    if (source === "audio") {
      await ensureOffscreenDocument();
      const audioStart = await chrome.runtime.sendMessage({
        type: "START_AUDIO_CAPTURE",
        tabId,
        streamId,
        sessionId: state.session_id,
        serverUrl
      });
      if (!audioStart?.ok) throw new Error(audioStart?.error || "Audio capture failed");
    } else {
      await sendToFrame(tabId, state.frame_id, {
        type: "START_CAPTIONS",
        source
      });
    }
    // face + hand overlay is a bonus layer: never let it block fact-checking
    sendToFrame(tabId, source === "audio" ? 0 : state.frame_id, { type: "START_TRACKING" }).catch(() => {});
    broadcastState(tabId, state);
    return { ok: true, state };
  } catch (error) {
    const serverMessage = /server-unreachable|session-failed|failed to fetch|networkerror|fetch/i.test(String(error?.message || error))
      ? "X-RAY server is not running. Start it with: python3 server/xray_live.py (see README), then press START again."
      : `Could not start X-RAY: ${friendlyError(error)}`;
    await setTabState(tabId, {
      on: false,
      starting: false,
      status: serverMessage,
      level: "error"
    });
    await setBadge(tabId, false);
    return { ok: false, error: serverMessage };
  }
}

async function stopTab(tabId, tabClosed = false) {
  const state = await getTabState(tabId);
  if (!tabClosed) {
    sendToFrame(tabId, state?.source === "audio" ? 0 : (state?.frame_id ?? 0), { type: "STOP_TRACKING" }).catch(() => {});
  }
  if (state?.source === "audio") {
    try {
      await chrome.runtime.sendMessage({ type: "STOP_AUDIO_CAPTURE", tabId });
    } catch (_) {}
  } else if (!tabClosed && state?.frame_id != null) {
    try {
      await sendToFrame(tabId, state.frame_id, { type: "STOP_CAPTIONS" });
    } catch (_) {}
  }
  queues.delete(tabId);
  posting.delete(tabId);
  if (tabClosed) {
    await removeTabState(tabId);
  } else {
    await setTabState(tabId, {
      ...state,
      on: false,
      starting: false,
      status: "Off",
      level: "info",
      pending_segments: []
    });
    await setBadge(tabId, false);
  }
}

async function detectSources(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: async () => {
        const isYouTube = /(^|\.)youtube\.com$/i.test(location.hostname) &&
          (/^\/watch/.test(location.pathname) || /^\/live(?:\/|$)/.test(location.pathname));
        let subtitleButton = document.querySelector(".ytp-subtitles-button");
        for (let attempt = 0; isYouTube && !subtitleButton && attempt < 8; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          subtitleButton = document.querySelector(".ytp-subtitles-button");
        }
        const youtubeAvailable = isYouTube && Boolean(subtitleButton) &&
          !subtitleButton.disabled && subtitleButton.getAttribute("aria-disabled") !== "true";
        const tracks = [...document.querySelectorAll("video, audio")].some((media) =>
          [...media.textTracks].some((track) => {
            const kind = String(track.kind || "").toLowerCase();
            const language = String(track.language || "").toLowerCase();
            return (kind === "captions" || kind === "subtitles") &&
              (language.startsWith("en") || !language);
          })
        );
        return { isYouTube, youtubeAvailable, hasTextTrack: tracks };
      }
    });
    return results.map((result) => ({ frameId: result.frameId, ...result.result }));
  } catch (_) {
    return [];
  }
}

function chooseSource(candidates) {
  const topYouTube = candidates.find((item) => item.frameId === 0 && item.youtubeAvailable);
  if (topYouTube) {
    return { source: "youtube-captions", frameId: topYouTube.frameId };
  }
  const track = candidates.find((item) => item.hasTextTrack);
  return track ? { source: "texttrack", frameId: track.frameId } : null;
}

async function receiveSegments(tabId, segments) {
  const state = await getTabState(tabId);
  if (!state?.on || state.source === "audio") return;
  const valid = segments
    .filter((segment) => segment && typeof segment.text === "string" && segment.text.trim())
    .map((segment) => ({
      text: segment.text.trim(),
      media_time: Number.isFinite(segment.media_time) ? segment.media_time : null,
      wall_time: Number.isFinite(segment.wall_time) ? segment.wall_time : Date.now() / 1000
    }));

  const queued = queues.get(tabId) || state.pending_segments || [];
  if (valid.length) {
    queued.push(...valid);
    queues.set(tabId, queued.slice(-250));
    await patchTabState(tabId, { pending_segments: queues.get(tabId) });
  } else if (!queued.length) {
    return;
  } else {
    queues.set(tabId, queued);
  }
  await flushSegments(tabId);
}

async function flushSegments(tabId) {
  if (posting.has(tabId)) return;
  const state = await getTabState(tabId);
  const queue = queues.get(tabId) || state?.pending_segments || [];
  if (!state?.on || !state.session_id || !queue.length) return;
  if ((state.retry_at || 0) > Date.now()) return;

  posting.add(tabId);
  const batch = queue.slice(0, 100);
  try {
    const response = await fetchJson(`${state.server_url}/transcript`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: state.session_id, segments: batch }),
      timeout: 6000
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    queue.splice(0, batch.length);
    queues.set(tabId, queue);
    await patchTabState(tabId, {
      pending_segments: queue,
      retry_count: 0,
      retry_at: 0,
      status: "Listening",
      level: "info"
    });
  } catch (_) {
    const retries = (state.retry_count || 0) + 1;
    const delay = Math.min(30000, 1000 * (2 ** Math.min(retries - 1, 5)));
    await patchTabState(tabId, {
      pending_segments: queue,
      retry_count: retries,
      retry_at: Date.now() + delay,
      status: "Server unreachable · retrying",
      level: "warn"
    });
  } finally {
    posting.delete(tabId);
  }
}

async function seekMedia(tabId, mediaTime) {
  const state = await getTabState(tabId);
  if (!state?.on || !Number.isFinite(mediaTime)) return;
  try {
    await sendToFrame(tabId, state.frame_id ?? 0, { type: "SEEK_MEDIA", mediaTime });
  } catch (_) {}
}

async function showResultToast(tabId, claim, result) {
  const settings = await chrome.storage.local.get(["showPopups"]);
  if (settings.showPopups === false || !result?.cards?.length) return;
  const state = await getTabState(tabId);
  if (!state?.on) return;
  try {
    await sendToFrame(tabId, state.frame_id ?? 0, {
      type: "SHOW_RESULT_TOAST",
      topic: claim?.topic || "Source check",
      cards: result.cards
    });
  } catch (_) {}
}

async function ensureOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL("offscreen.html")]
    });
    if (contexts.length) return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA"],
      justification: "Record tab audio in five-second chunks while preserving playback."
    });
  } catch (error) {
    if (!String(error?.message || error).includes("single offscreen")) throw error;
  }
}

async function sendToFrame(tabId, frameId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId });
  } catch (error) {
    // Tabs opened before the extension was installed/reloaded don't have content.js yet
    // (Chrome only injects on new page loads, and YouTube never reloads). Inject it now and retry.
    if (!/Receiving end does not exist|Could not establish connection/i.test(String(error?.message || error))) {
      throw error;
    }
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ["content.js"] });
    return chrome.tabs.sendMessage(tabId, message, { frameId });
  }
}

async function setBadge(tabId, on) {
  await chrome.action.setBadgeText({ tabId, text: on ? "ON" : "" });
  if (on) {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#18c814" });
    await chrome.action.setBadgeTextColor?.({ tabId, color: "#000000" });
  }
}

async function getAllStates() {
  const result = await chrome.storage.session.get(STATE_KEY);
  return result[STATE_KEY] || {};
}

async function getTabState(tabId) {
  const states = await getAllStates();
  return states[String(tabId)] || null;
}

async function setTabState(tabId, state) {
  const states = await getAllStates();
  states[String(tabId)] = state;
  await chrome.storage.session.set({ [STATE_KEY]: states });
  broadcastState(tabId, state);
  return state;
}

async function patchTabState(tabId, patch) {
  const state = (await getTabState(tabId)) || {};
  return setTabState(tabId, { ...state, ...patch });
}

async function removeTabState(tabId) {
  const states = await getAllStates();
  delete states[String(tabId)];
  await chrome.storage.session.set({ [STATE_KEY]: states });
}

function broadcastState(tabId, state) {
  void chrome.runtime.sendMessage({ type: "TAB_STATE_CHANGED", tabId, state }).catch(() => {});
}

async function updateStatus(tabId, status, level) {
  await patchTabState(tabId, { status, level });
}

function normalizeServerUrl(url) {
  return String(url || DEFAULT_SERVER).trim().replace(/\/+$/, "") || DEFAULT_SERVER;
}

function friendlyError(error) {
  const message = String(error?.message || error || "Unknown error");
  if (/Cannot access|Receiving end does not exist|chrome:\/\//i.test(message)) {
    return "Chrome cannot read this page";
  }
  return message;
}

async function fetchJson(url, options = {}) {
  const { timeout = 5000, ...fetchOptions } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...fetchOptions, signal: controller.signal });
    let data = {};
    try {
      data = await response.json();
    } catch (_) {}
    return { ok: response.ok, status: response.status, data };
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("server-unreachable");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
