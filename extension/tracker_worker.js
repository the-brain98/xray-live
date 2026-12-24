// X-RAY tracking worker: runs MediaPipe off the drawing thread so the overlay never freezes.
// Classic worker (not module) so MediaPipe's WASM loader can use importScripts.
// CPU delegate on purpose: on an older dual-core laptop the GPU path took 61s for its first frame
// and 0.2-0.5s after; CPU was ~0.14s per face frame with no warm-up stall.
self.exports = {};
importScripts("vendor/mediapipe/vision_bundle_cjs.js");
const { FilesetResolver, FaceLandmarker, HandLandmarker } = self.exports;

// Two copies of this worker run side by side: "#face" (every frame) and "#hands" (slower model),
// so a slow hand frame never delays the lips.
const MODE = self.location.hash === "#hands" ? "hands" : "face";
let task = null;
let lastTs = 0;

(async () => {
  const base = new URL(".", self.location.href).href;
  const fileset = await FilesetResolver.forVisionTasks(base + "vendor/mediapipe/wasm");
  const opts = (model, extra) => ({
    baseOptions: { modelAssetPath: base + model, delegate: "CPU" }, runningMode: "VIDEO", ...extra
  });
  // one task per worker (MediaPipe's loader clears its WASM factory after each load: "ModuleFactory not set")
  task = MODE === "face"
    ? await FaceLandmarker.createFromOptions(fileset, opts("models/face_landmarker.task",
      { numFaces: 4, outputFaceBlendshapes: true }))
    : await HandLandmarker.createFromOptions(fileset, opts("models/hand_landmarker.task",
      { numHands: 4, minHandDetectionConfidence: 0.35, minHandPresenceConfidence: 0.35, minTrackingConfidence: 0.35 }));
  postMessage({ type: "ready" });
})().catch((error) => postMessage({ type: "error", message: String(error?.message || error) }));

self.onmessage = (event) => {
  const { bitmap, sentAt } = event.data;
  if (!task) { bitmap.close(); postMessage({ type: "skip" }); return; }
  const t0 = performance.now();
  const ts = Math.max(t0, lastTs + 1);                    // MediaPipe needs increasing timestamps
  lastTs = ts;
  try {
    if (MODE === "face") {
      const f = task.detectForVideo(bitmap, ts);
      const jaw = (f.faceBlendshapes || []).map((b) =>
        b.categories.find((c) => c.categoryName === "jawOpen")?.score ?? 0);
      postMessage({ type: "result", faces: f.faceLandmarks || [], jaw, sentAt, ms: Math.round(performance.now() - t0) });
    } else {
      postMessage({ type: "result", hands: task.detectForVideo(bitmap, ts).landmarks || [], sentAt,
        ms: Math.round(performance.now() - t0) });
    }
  } catch (error) {
    postMessage({ type: "skip", error: String(error?.message || error) });
  } finally {
    bitmap.close();
  }
};
