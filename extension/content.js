(() => {
  if (globalThis.__xrayLiveLoaded) return;
  globalThis.__xrayLiveLoaded = true;

  let capture = null;
  let pending = [];
  let batchTimer = null;
  let toastHost = null;
  let toastTimer = null;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === "START_CAPTIONS") {
      stopCapture();
      capture = message.source === "youtube-captions"
        ? startYouTubeCaptions()
        : startTextTrackCaptions();
      startBatching();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "STOP_CAPTIONS") {
      stopCapture();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "START_TRACKING") {
      void startTracking();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "STOP_TRACKING") {
      stopTracking();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "SEEK_MEDIA") {
      const media = findSeekableMedia();
      if (media && Number.isFinite(message.mediaTime)) {
        media.currentTime = Math.max(0, message.mediaTime);
        void media.play().catch(() => {});
      }
      sendResponse({ ok: Boolean(media) });
      return false;
    }

    if (message.type === "SHOW_RESULT_TOAST") {
      showToast(message.topic, message.cards || []);
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  function startBatching() {
    clearInterval(batchTimer);
    batchTimer = setInterval(() => {
      const segments = pending;
      pending = [];
      chrome.runtime.sendMessage({ type: "CAPTION_BATCH", segments }).catch(() => {
        pending.unshift(...segments);
      });
    }, 2000);
  }

  function emit(text) {
    const clean = normalizeText(stripTags(text));
    if (!clean) return;
    const previous = pending[pending.length - 1];
    if (previous?.text === clean) return;
    const media = findMainMedia();
    pending.push({
      text: clean,
      media_time: media && Number.isFinite(media.currentTime) ? media.currentTime : null,
      wall_time: Date.now() / 1000
    });
  }

  function startYouTubeCaptions() {
    let observer = null;
    let observedContainer = null;
    let pageObserver = null;
    let stableTimer = null;
    let rolling = "";
    let rollingSince = 0;
    let lastEmitted = "";
    let stopped = false;
    let lastButton = null;
    let captionEnableRequested = false;

    const finalize = () => {
      clearTimeout(stableTimer);
      stableTimer = null;
      const text = normalizeText(rolling);
      if (!text) return;
      const fresh = newPart(text, lastEmitted);
      if (fresh) emit(fresh);
      lastEmitted = text;
      rollingSince = Date.now();
    };

    const readWindow = (container) => {
      const text = normalizeText(
        [...container.querySelectorAll(".ytp-caption-segment")]
          .map((node) => node.textContent || "")
          .join(" ")
      );
      if (!text) {
        if (rolling) finalize();
        rolling = "";
        return;
      }
      if (text === rolling) return;
      // Fast talkers never pause 1.2s, and old lines scroll out of the 2-line window.
      // Save what we have when the top of the window changes, or at least every 4s.
      const scrolled = rolling && !text.startsWith(rolling.slice(0, 24));
      if (rolling && (scrolled || Date.now() - rollingSince > 4000)) finalize();
      if (!rolling || scrolled) rollingSince = Date.now();
      rolling = text;
      clearTimeout(stableTimer);
      stableTimer = setTimeout(finalize, 1200);
    };

    const attach = () => {
      if (stopped) return;
      const button = document.querySelector(".ytp-subtitles-button");
      if (button !== lastButton) {
        lastButton = button;
        captionEnableRequested = false;
      }
      if (button?.getAttribute("aria-pressed") === "true") captionEnableRequested = false;
      if (button?.getAttribute("aria-pressed") === "false" && !captionEnableRequested) {
        captionEnableRequested = true;
        button.click();
      }
      const container = document.querySelector(".ytp-caption-window-container");
      if (!container || container === observedContainer) return;
      observer?.disconnect();
      observedContainer = container;
      observer = new MutationObserver(() => readWindow(container));
      observer.observe(container, { childList: true, subtree: true, characterData: true });
      readWindow(container);
    };

    attach();
    pageObserver = new MutationObserver(attach);
    pageObserver.observe(document.documentElement, { childList: true, subtree: true });

    return () => {
      stopped = true;
      if (rolling) finalize();
      clearTimeout(stableTimer);
      observer?.disconnect();
      observedContainer = null;
      pageObserver?.disconnect();
    };
  }

  function startTextTrackCaptions() {
    const mediaElements = [...document.querySelectorAll("video, audio")];
    const candidates = [];
    for (const media of mediaElements) {
      for (const track of media.textTracks) {
        const kind = String(track.kind || "").toLowerCase();
        if (kind !== "captions" && kind !== "subtitles") continue;
        const language = String(track.language || "").toLowerCase();
        const score = (language.startsWith("en") ? 100 : 0) + (!language ? 10 : 0) +
          (track.mode === "showing" ? 5 : 0);
        candidates.push({ media, track, score });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const selected = candidates[0];
    if (!selected) return () => {};

    const previousMode = selected.track.mode;
    const seen = new Set();
    selected.track.mode = "hidden";
    const onCueChange = () => {
      const text = normalizeText(
        [...(selected.track.activeCues || [])]
          .map((cue) => stripTags(cue.text || ""))
          .join(" ")
      );
      if (!text || seen.has(text)) return;
      seen.add(text);
      if (seen.size > 200) seen.delete(seen.values().next().value);
      emit(text);
    };
    selected.track.addEventListener("cuechange", onCueChange);
    onCueChange();
    return () => {
      selected.track.removeEventListener("cuechange", onCueChange);
      selected.track.mode = previousMode;
    };
  }

  function stopCapture() {
    capture?.();
    capture = null;
    clearInterval(batchTimer);
    batchTimer = null;
    if (pending.length) {
      const segments = pending;
      pending = [];
      chrome.runtime.sendMessage({ type: "CAPTION_BATCH", segments }).catch(() => {});
    }
  }

  function findMainMedia() {
    const videos = [...document.querySelectorAll("video")]
      .filter((video) => !video.paused && !video.ended && isVisible(video))
      .sort((a, b) => visibleArea(b) - visibleArea(a));
    if (videos[0]) return videos[0];
    return [...document.querySelectorAll("audio")]
      .find((audio) => !audio.paused && !audio.ended) || null;
  }

  function findSeekableMedia() {
    const playing = findMainMedia();
    if (playing) return playing;
    const videos = [...document.querySelectorAll("video")]
      .filter((video) => !video.ended && isVisible(video))
      .sort((a, b) => visibleArea(b) - visibleArea(a));
    return videos[0] || [...document.querySelectorAll("audio")].find((audio) => !audio.ended) || null;
  }

  function isVisible(element) {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 1 && rect.height > 1 && style.display !== "none" &&
      style.visibility !== "hidden" && Number(style.opacity || 1) > 0;
  }

  function visibleArea(element) {
    const rect = element.getBoundingClientRect();
    const width = Math.max(0, Math.min(innerWidth, rect.right) - Math.max(0, rect.left));
    const height = Math.max(0, Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top));
    return width * height;
  }

  function newPart(text, previous) {
    if (!previous) return text;
    if (text === previous || previous.includes(text)) return "";
    if (text.startsWith(previous)) return normalizeText(text.slice(previous.length));
    const oldWords = previous.split(" ");
    const newWords = text.split(" ");
    const limit = Math.min(oldWords.length, newWords.length);
    for (let count = limit; count > 0; count -= 1) {
      if (oldWords.slice(-count).join(" ") === newWords.slice(0, count).join(" ")) {
        return newWords.slice(count).join(" ");
      }
    }
    return text;
  }

  function stripTags(value) {
    const doc = new DOMParser().parseFromString(String(value || ""), "text/html");
    return doc.body.textContent || "";
  }

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function showToast(topic, cards) {
    if (!cards.length) return;
    toastHost?.remove();
    clearTimeout(toastTimer);

    const sourceCount = new Set(cards.map((card) => card.url).filter(Boolean)).size;
    const firstText = normalizeText(cards[0].text || cards[0].who || "Sources are ready");
    toastHost = document.createElement("div");
    toastHost.id = "xray-live-toast-host";
    toastHost.style.cssText = "all:initial;position:fixed;z-index:2147483647;pointer-events:none;";
    positionToast(toastHost);
    const shadow = toastHost.attachShadow({ mode: "closed" });
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <style>
        :host{all:initial}
        .toast{box-sizing:border-box;width:min(330px,calc(100vw - 28px));padding:14px 16px;background:rgba(7,7,10,.92);border:1px solid rgba(57,255,20,.52);border-radius:12px;color:#f5fff2;box-shadow:0 0 26px rgba(57,255,20,.18);font-family:"Share Tech Mono",ui-monospace,monospace;animation:in .2s ease-out}
        .top{color:#39ff14;font:700 12px Impact,sans-serif;letter-spacing:1.7px;text-transform:uppercase}.topic{margin:5px 0 7px;font-size:15px;font-weight:700}.text{color:#c9c9d3;font-size:12px;line-height:1.45}
        @keyframes in{from{opacity:0;transform:translateY(-8px)}to{opacity:1;transform:none}}
      </style>
      <div class="toast"><div class="top">X-RAY · ${sourceCount} ${sourceCount === 1 ? "source" : "sources"}</div><div class="topic"></div><div class="text"></div></div>`;
    wrap.querySelector(".topic").textContent = topic || "Source check";
    wrap.querySelector(".text").textContent = firstText;
    shadow.append(wrap);
    document.documentElement.append(toastHost);
    toastTimer = setTimeout(() => {
      toastHost?.remove();
      toastHost = null;
    }, 6000);
  }

  function positionToast(host) {
    const media = findSeekableMedia();
    if (!media || media.tagName === "AUDIO") {
      host.style.top = "16px";
      host.style.right = "16px";
      return;
    }
    const player = media.closest(".html5-video-player") || media;
    const rect = player.getBoundingClientRect();
    host.style.top = `${Math.max(12, rect.top + 16)}px`;
    host.style.right = `${Math.max(12, innerWidth - rect.right + 16)}px`;
  }

  // ---------------------------------------------------------------- face + hand tracking overlay
  // A transparent extension iframe (tracker.html) sits exactly over the video picture. We post it
  // downscaled frames ~12x/s; it runs MediaPipe and draws. Extension origin = its own CSP, so the
  // WASM loader works even on pages like YouTube that would block it.
  let tracker = null;

  async function startTracking() {
    const { showTracking } = await chrome.storage.local.get(["showTracking"]);
    if (showTracking === false || tracker) return;
    const frame = document.createElement("iframe");
    frame.src = chrome.runtime.getURL("tracker.html");
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("allowtransparency", "true");
    frame.style.cssText = "all:initial;position:fixed;z-index:2147483646;border:0;pointer-events:none;" +
      "background:transparent;color-scheme:normal;display:none;";
    tracker = { frame, ready: false, video: null, raf: 0, lastSent: 0, failed: false };
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow) return;
      if (event.data?.type === "XRAY_TRACKER_READY") tracker && (tracker.ready = true);
      if (event.data?.type === "XRAY_TRACKER_ERROR") {
        console.warn("[X-RAY] tracking unavailable:", event.data.message);
        stopTracking();
      }
    };
    tracker.onMessage = onMessage;
    window.addEventListener("message", onMessage);
    mountTracker();
    tracker.onFullscreen = () => mountTracker();
    document.addEventListener("fullscreenchange", tracker.onFullscreen);
    tracker.raf = requestAnimationFrame(pumpFrames);
  }

  function mountTracker() {
    if (!tracker) return;
    (document.fullscreenElement || document.documentElement).append(tracker.frame);
  }

  function stopTracking() {
    if (!tracker) return;
    cancelAnimationFrame(tracker.raf);
    window.removeEventListener("message", tracker.onMessage);
    document.removeEventListener("fullscreenchange", tracker.onFullscreen);
    tracker.frame.remove();
    tracker = null;
  }

  // the part of the <video> box that actually shows picture (object-fit: contain letterboxing)
  function pictureRect(video) {
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return r;
    const scale = Math.min(r.width / vw, r.height / vh);
    const w = vw * scale, h = vh * scale;
    return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
  }

  async function pumpFrames(now) {
    if (!tracker) return;
    tracker.raf = requestAnimationFrame(pumpFrames);
    const video = findSeekableMedia();
    const frame = tracker.frame;
    if (!video || video.tagName !== "VIDEO" || !video.videoWidth || tracker.failed) {
      frame.style.display = "none";
      return;
    }
    const rect = pictureRect(video);
    frame.style.display = "block";
    frame.style.left = `${rect.left}px`;
    frame.style.top = `${rect.top}px`;
    frame.style.width = `${rect.width}px`;
    frame.style.height = `${rect.height}px`;
    if (!tracker.ready || video.paused || now - tracker.lastSent < 80) return;   // ~12 fps
    tracker.lastSent = now;
    try {
      const width = Math.min(640, video.videoWidth);
      const bitmap = await createImageBitmap(video, {
        resizeWidth: width, resizeHeight: Math.round(width * video.videoHeight / video.videoWidth), resizeQuality: "low"
      });
      frame.contentWindow?.postMessage({ type: "XRAY_FRAME", bitmap }, "*", [bitmap]);
    } catch (error) {
      // cross-origin video without CORS can't be read: just skip the overlay on that page
      tracker.failed = true;
      console.warn("[X-RAY] can't read video frames on this page:", error?.message || error);
    }
  }
})();
