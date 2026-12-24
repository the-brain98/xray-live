const recordings = new Map();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "START_AUDIO_CAPTURE") {
    startCapture(message).then(
      () => sendResponse({ ok: true }),
      (error) => {
        reportError(message.tabId, `Audio capture failed: ${error?.message || error}`);
        sendResponse({ ok: false, error: String(error?.message || error) });
      }
    );
    return true;
  }

  if (message.type === "STOP_AUDIO_CAPTURE") {
    stopCapture(message.tabId);
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

async function startCapture({ tabId, streamId, sessionId, serverUrl }) {
  stopCapture(tabId);
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId
      }
    },
    video: false
  });

  const audioContext = new AudioContext();
  const source = audioContext.createMediaStreamSource(stream);
  source.connect(audioContext.destination);
  await audioContext.resume();

  const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? "audio/webm;codecs=opus"
    : "audio/webm";
  // A new recorder every 5s: with a timeslice, only the FIRST chunk carries the WebM header,
  // so later chunks can't be decoded on their own by speech-to-text. Restarting gives whole files.
  const recorder = new MediaRecorder(stream, { mimeType });
  const state = {
    recorder,
    mimeType,
    cycleTimer: null,
    stream,
    audioContext,
    source,
    sessionId,
    serverUrl,
    stopped: false,
    chunks: [],
    uploading: false,
    retryCount: 0,
    retryAt: 0,
    retryTimer: null,
    lastErrorReport: 0
  };
  recordings.set(tabId, state);

  const startSegment = () => {
    if (state.stopped) return;
    const rec = state.recorder.state === "inactive" && !state.recorder._used
      ? state.recorder
      : new MediaRecorder(stream, { mimeType });
    rec._used = true;
    state.recorder = rec;
    rec.addEventListener("dataavailable", (event) => {
      if (event.data.size && !state.stopped) {
        state.chunks.push(event.data);
        state.chunks = state.chunks.slice(-12);
        void drainChunks(tabId, state);
      }
    });
    rec.addEventListener("error", (event) => {
      reportError(tabId, `Audio recording error: ${event.error?.message || "unknown error"}`);
    });
    rec.start();
  };
  startSegment();
  state.cycleTimer = setInterval(() => {
    if (state.stopped) return;
    const finished = state.recorder;
    if (finished.state !== "inactive") finished.stop();   // emits one complete WebM file
    startSegment();
  }, 5000);
}

async function drainChunks(tabId, state) {
  if (state.uploading || state.stopped || !state.chunks.length) return;
  const wait = state.retryAt - Date.now();
  if (wait > 0) {
    clearTimeout(state.retryTimer);
    state.retryTimer = setTimeout(() => void drainChunks(tabId, state), wait);
    return;
  }
  state.uploading = true;
  try {
    const response = await fetch(
      `${state.serverUrl}/audio?session_id=${encodeURIComponent(state.sessionId)}`,
      {
        method: "POST",
        headers: { "Content-Type": state.mimeType || "audio/webm;codecs=opus" },
        body: state.chunks[0]
      }
    );
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const body = await response.json();
        detail = body.error || detail;
      } catch (_) {}
      throw new Error(response.status === 501
        ? "Audio mode needs speech-to-text set up on the server."
        : `Audio upload failed: ${detail}`);
    }
    state.chunks.shift();
    state.retryCount = 0;
    state.retryAt = 0;
  } catch (error) {
    state.retryCount += 1;
    const delay = Math.min(30000, 1000 * (2 ** Math.min(state.retryCount - 1, 5)));
    state.retryAt = Date.now() + delay;
    if (Date.now() - state.lastErrorReport > 30000 || state.lastErrorReport === 0) {
      state.lastErrorReport = Date.now();
      reportError(tabId, String(error?.message || "Server unreachable · retrying audio"));
    }
  } finally {
    state.uploading = false;
    if (!state.stopped && state.chunks.length) void drainChunks(tabId, state);
  }
}

function stopCapture(tabId) {
  const state = recordings.get(tabId);
  if (!state) return;
  state.stopped = true;
  clearTimeout(state.retryTimer);
  clearInterval(state.cycleTimer);
  if (state.recorder.state !== "inactive") state.recorder.stop();
  state.stream.getTracks().forEach((track) => track.stop());
  state.source.disconnect();
  void state.audioContext.close();
  recordings.delete(tabId);
}

function reportError(tabId, message) {
  chrome.runtime.sendMessage({ type: "AUDIO_ERROR", tabId, message }).catch(() => {});
}
