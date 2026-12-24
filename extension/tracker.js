// X-RAY face + hand tracking overlay (drawing side).
// Runs inside an extension-origin iframe laid exactly over the video's picture. content.js posts
// downscaled video frames (ImageBitmap); we hand them to tracker_worker.js (MediaPipe, off-thread)
// one at a time and draw the latest result on every animation frame, so drawing never freezes.
// Style rule: light, not overdone. Faint face contour + brackets, green lips that brighten when the
// mouth is moving ("SPEAKING"), thin purple hand skeletons. Labels stay factual.
import { FaceLandmarker, HandLandmarker } from "./vendor/mediapipe/vision_bundle.mjs";  // line maps only

const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
const GREEN = "57,255,20";
const PURPLE = "180,79,255";
const WHITE = "235,235,240";
const FRESH_MS = 1500;         // no new result for this long (paused or stalled): draw nothing.
                               // Camera cuts clear instantly anyway: the next result has no faces.
const LEAD_CAP_MS = 120;       // how far ahead we extrapolate head motion to hide detection lag

const faceWorker = new Worker(new URL("tracker_worker.js#face", location.href));
const handWorker = new Worker(new URL("tracker_worker.js#hands", location.href));
let faceBusy = true;           // until "ready"
let handBusy = true;
let readySent = false;
let tracks = [];               // faces matched across results: {pts, vx, vy, jaw[], sentAt}
let handSets = [];             // latest hand landmarks
let handsAt = 0;
let lastResultAt = 0;

faceWorker.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === "error") { parent.postMessage({ type: "XRAY_TRACKER_ERROR", message: msg.message }, "*"); return; }
  faceBusy = false;
  if (msg.type === "ready" && !readySent) { readySent = true; parent.postMessage({ type: "XRAY_TRACKER_READY" }, "*"); }
  if (msg.type !== "result") return;
  lastResultAt = performance.now();
  updateTracks(msg.faces, msg.jaw, msg.sentAt);
  parent.postMessage({ type: "XRAY_TRACKER_STATS", faces: msg.faces.length, hands: handSets.length, ms: msg.ms,
    nose: msg.faces[0] ? +msg.faces[0][1].x.toFixed(3) : null }, "*");
};
handWorker.onmessage = (event) => {
  const msg = event.data;
  handBusy = false;                                      // hands are optional: errors just mean no hands
  if (msg.type === "result") { handSets = msg.hands; handsAt = performance.now(); }
};
faceWorker.onerror = (event) => parent.postMessage({ type: "XRAY_TRACKER_ERROR", message: event.message || "worker failed" }, "*");

window.addEventListener("message", (event) => {
  if (event.source !== parent) return;
  const data = event.data;
  if (data?.type === "XRAY_CLEAR") { tracks = []; handSets = []; lastResultAt = 0; return; }
  if (data?.type !== "XRAY_FRAME") return;
  void route(data.bitmap);
});

// each worker takes a frame only when it's free: never fall behind, just skip frames
async function route(bitmap) {
  const sentAt = performance.now();
  if (!handBusy) {
    handBusy = true;
    const copy = faceBusy ? bitmap : await createImageBitmap(bitmap);
    handWorker.postMessage({ bitmap: copy, sentAt }, [copy]);
    if (copy === bitmap) return;
  }
  if (!faceBusy) {
    faceBusy = true;
    faceWorker.postMessage({ bitmap, sentAt }, [bitmap]);
    return;
  }
  bitmap.close();
}

function updateTracks(faces, jaw, sentAt) {
  const next = [];
  faces.forEach((lm, i) => {
    const x = lm[1].x, y = lm[1].y;                      // nose tip
    let best = null, bestD = 0.08;
    for (const t of tracks) {
      const d = Math.hypot(t.pts[1].x - x, t.pts[1].y - y);
      if (!next.includes(t) && d < bestD) { best = t; bestD = d; }
    }
    const t = best || { pts: lm, vx: 0, vy: 0, jaw: [], sentAt };
    if (best) {                                          // head velocity (per ms), smoothed
      const dt = Math.max(1, sentAt - t.sentAt);
      t.vx = 0.5 * t.vx + 0.5 * (x - t.pts[1].x) / dt;
      t.vy = 0.5 * t.vy + 0.5 * (y - t.pts[1].y) / dt;
      t.pts = lm.map((p, j) => ({ x: t.pts[j].x + 0.75 * (p.x - t.pts[j].x), y: t.pts[j].y + 0.75 * (p.y - t.pts[j].y) }));
    }
    t.sentAt = sentAt;
    t.jaw.push(jaw[i] ?? 0); if (t.jaw.length > 6) t.jaw.shift();
    next.push(t);
  });
  tracks = next;                                         // faces not seen this frame vanish immediately
}

function speaking(t) {
  if (t.jaw.length < 4) return false;
  const mean = t.jaw.reduce((a, b) => a + b, 0) / t.jaw.length;
  const sd = Math.sqrt(t.jaw.reduce((a, b) => a + (b - mean) ** 2, 0) / t.jaw.length);
  return sd > 0.035;                                      // moving mouth, not just an open one
}

// ---------------------------------------------------------------- drawing
function resize() {
  const dpr = devicePixelRatio || 1;
  const w = Math.round(innerWidth * dpr), h = Math.round(innerHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  return { w, h, dpr };
}

function path(pts, connections, W, H, ox, oy) {
  ctx.beginPath();
  for (const { start, end } of connections) {
    ctx.moveTo((pts[start].x + ox) * W, (pts[start].y + oy) * H);
    ctx.lineTo((pts[end].x + ox) * W, (pts[end].y + oy) * H);
  }
}

function brackets(pts, W, H, dpr, ox, oy, rgb, alpha) {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  const pad = 0.12 * (x1 - x0);
  const L = Math.min((x1 - x0) * W, (y1 - y0) * H) * 0.16;
  const [a, b, c, d] = [(x0 - pad + ox) * W, (y0 - pad + oy) * H, (x1 + pad + ox) * W, (y1 + pad + oy) * H];
  ctx.strokeStyle = `rgba(${rgb},${alpha})`;
  ctx.lineWidth = 1.5 * dpr;
  ctx.beginPath();
  ctx.moveTo(a, b + L); ctx.lineTo(a, b); ctx.lineTo(a + L, b);
  ctx.moveTo(c - L, b); ctx.lineTo(c, b); ctx.lineTo(c, b + L);
  ctx.moveTo(c, d - L); ctx.lineTo(c, d); ctx.lineTo(c - L, d);
  ctx.moveTo(a + L, d); ctx.lineTo(a, d); ctx.lineTo(a, d - L);
  ctx.stroke();
  return { a, b, c, d };
}

function draw() {
  requestAnimationFrame(draw);
  const { w: W, h: H, dpr } = resize();
  ctx.clearRect(0, 0, W, H);
  const now = performance.now();
  if (!lastResultAt || now - lastResultAt > FRESH_MS) return;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const t of tracks) {
    const pts = t.pts;
    const lead = Math.min(now - t.sentAt, LEAD_CAP_MS);
    const ox = Math.max(-0.03, Math.min(0.03, t.vx * lead));
    const oy = Math.max(-0.03, Math.min(0.03, t.vy * lead));
    const talking = speaking(t);
    ctx.shadowBlur = 0;
    ctx.lineWidth = 1 * dpr;
    ctx.strokeStyle = `rgba(${WHITE},0.16)`;
    path(pts, FaceLandmarker.FACE_LANDMARKS_FACE_OVAL, W, H, ox, oy); ctx.stroke();
    ctx.strokeStyle = `rgba(${WHITE},0.22)`;
    for (const part of [FaceLandmarker.FACE_LANDMARKS_LEFT_EYE, FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE,
      FaceLandmarker.FACE_LANDMARKS_LEFT_EYEBROW, FaceLandmarker.FACE_LANDMARKS_RIGHT_EYEBROW]) {
      path(pts, part, W, H, ox, oy); ctx.stroke();
    }
    const box = brackets(pts, W, H, dpr, ox, oy, talking ? GREEN : WHITE, talking ? 0.7 : 0.3);
    // the lips: the part that sells "it's reading lips"
    ctx.shadowColor = `rgba(${GREEN},0.9)`;
    ctx.shadowBlur = (talking ? 10 : 4) * dpr;
    ctx.lineWidth = (talking ? 1.8 : 1.3) * dpr;
    ctx.strokeStyle = `rgba(${GREEN},${talking ? 0.95 : 0.5})`;
    path(pts, FaceLandmarker.FACE_LANDMARKS_LIPS, W, H, ox, oy); ctx.stroke();
    ctx.shadowBlur = 0;
    if (talking) {
      const size = Math.max(9, Math.min(13, (box.c - box.a) / dpr / 9)) * dpr;
      ctx.font = `${size}px "Share Tech Mono", ui-monospace, monospace`;
      ctx.fillStyle = `rgba(${GREEN},0.95)`;
      ctx.textBaseline = "top";
      ctx.fillText("● SPEAKING", box.a, box.d + 4 * dpr);
    }
  }

  if (now - handsAt < FRESH_MS) {
    ctx.shadowColor = `rgba(${PURPLE},0.8)`;
    for (const lm of handSets) {
      ctx.shadowBlur = 4 * dpr;
      ctx.lineWidth = 1.3 * dpr;
      ctx.strokeStyle = `rgba(${PURPLE},0.6)`;
      path(lm, HandLandmarker.HAND_CONNECTIONS, W, H, 0, 0); ctx.stroke();
      ctx.fillStyle = `rgba(${PURPLE},0.9)`;
      for (const i of [4, 8, 12, 16, 20]) {
        ctx.beginPath(); ctx.arc(lm[i].x * W, lm[i].y * H, 2.2 * dpr, 0, Math.PI * 2); ctx.fill();
      }
    }
    ctx.shadowBlur = 0;
  }
}

requestAnimationFrame(draw);
