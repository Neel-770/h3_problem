/**
 * LowCast Teacher Workspace Controller.
 * Manages stylus/touch/mouse vector ink capture, RDP simplification,
 * delta-encoding, slide upload (PNG/PDF -> WebP), and binary event dispatch.
 */
import {
  EventType,
  SlideQuality,
  ToolType,
  NormalizedPoint,
  ActiveConfig,
  DEFAULT_CONFIG,
  LOW_BANDWIDTH_32K_CONFIG,
  updateActiveConfig,
  encodeStrokeStart,
  encodeDeltaPoints,
  encodeStrokeEnd,
  encodeClear,
  encodeSlideChange,
  encodeSlideData,
  encodeAudioChunk,
} from "@lowcast/shared";
import { NetworkClient } from "./network.js";
import { TelemetryTracker } from "./telemetry.js";
import {
  SlidePage,
  processImageFile,
  processPdfFile,
  chunkSlideData,
} from "./slides.js";
import { saveSession, loadSession, clearSession } from "./storage.js";
import { getCurrentSession, refreshAuthSession, signOut } from "./auth.js";
import { uploadSlideBackup } from "./supabase.js";
import { AudioCapturer } from "./audio.js";
import {
  normalizePoint,
  formatStrokeColor,
  drawSegment,
  renderFullStroke,
  processRawPoints,
  ActiveStroke,
} from "./ink.js";

// DOM elements
const statusBadge = document.getElementById("conn-status") as HTMLSpanElement;
const userBadge = document.getElementById(
  "user-badge",
) as HTMLSpanElement | null;
const roomBadge = document.getElementById(
  "room-badge",
) as HTMLSpanElement | null;
const btnSignOut = document.getElementById(
  "btn-sign-out",
) as HTMLButtonElement | null;
const statAudioKbps = document.getElementById(
  "stat-audio-kbps",
) as HTMLSpanElement;
const statInkKbps = document.getElementById("stat-ink-kbps") as HTMLSpanElement;
const statSlideKbps = document.getElementById(
  "stat-slide-kbps",
) as HTMLSpanElement;
const statTotalKbps = document.getElementById(
  "stat-total-kbps",
) as HTMLSpanElement;
const statCapLabel = document.getElementById(
  "stat-cap-label",
) as HTMLSpanElement;
const slideInfo = document.getElementById("slide-info") as HTMLSpanElement;
const slideCounterBadge = document.getElementById(
  "slide-counter-badge",
) as HTMLSpanElement;
const dispatchLog = document.getElementById("dispatch-log") as HTMLDivElement;
const fileSlides = document.getElementById("file-slides") as HTMLInputElement;
const btnPrevSlide = document.getElementById(
  "btn-prev-slide",
) as HTMLButtonElement;
const btnNextSlide = document.getElementById(
  "btn-next-slide",
) as HTMLButtonElement;
const btnResetSlides = document.getElementById(
  "btn-reset-slides",
) as HTMLButtonElement;
const btnMicToggle = document.getElementById(
  "btn-mic-toggle",
) as HTMLButtonElement;
const selectBandwidthMode = document.getElementById(
  "select-bandwidth-mode",
) as HTMLSelectElement;
const btnClearCanvas = document.getElementById(
  "btn-clear-canvas",
) as HTMLButtonElement;
const selectWidth = document.getElementById(
  "select-width",
) as HTMLSelectElement;
const slideCanvas = document.getElementById(
  "slide-canvas",
) as HTMLCanvasElement;
const inkCanvas = document.getElementById("ink-canvas") as HTMLCanvasElement;

const slideCtx = slideCanvas.getContext("2d")!;
const inkCtx = inkCanvas.getContext("2d")!;

// Session & User Setup
const session = getCurrentSession();
const activeRoomCode = session?.user?.roomCode || "room-101";
if (session && session.user) {
  if (userBadge) userBadge.textContent = `👨‍🏫 ${session.user.name}`;
  if (roomBadge) roomBadge.textContent = `Room: ${activeRoomCode}`;
}

if (btnSignOut) {
  btnSignOut.addEventListener("click", async () => {
    await signOut();
    window.location.href = "/";
  });
}

// State variables
const client = new NetworkClient("teacher", {
  roomCode: activeRoomCode,
  token: session?.accessToken,
});
const telemetry = new TelemetryTracker();
const lectureStartTime = performance.now();

const audioCapturer = new AudioCapturer(
  ActiveConfig.audioBitrateBps,
  ActiveConfig.audioChunkDurationMs,
  (opusBytes, durationMs) => {
    const now = Math.round(performance.now() - lectureStartTime);
    const payload = encodeAudioChunk({
      codecId: 0,
      durationMs,
      data: opusBytes,
    });
    client.send(EventType.AUDIO_CHUNK, now, payload);
    telemetry.recordFrame(EventType.AUDIO_CHUNK, 9 + payload.length);
  },
);

let slides: SlidePage[] = [];
let currentSlideIndex = 0;
let currentTool = ToolType.PEN;
let currentColorRGB = { r: 0, g: 0, b: 0 };
let currentWidth = 4;

const slideStrokes = new Map<number, ActiveStroke[]>();
const transmittedQualities = new Set<string>(); // "slideIndex-quality"
let isTrickleLoopRunning = false;

let nextStrokeId = 1;
let activeStroke: ActiveStroke | null = null;
let rawPointBuffer: NormalizedPoint[] = [];
let lastSentPoint: NormalizedPoint | null = null;
let inkBatchTimer: number | null = null;

/**
 * Updates UI connection state upon socket changes.
 * WHY: Teacher must immediately know if drawing packets are dropping due to disconnection.
 */
function handleConnectionStatus(connected: boolean): void {
  if (connected) {
    statusBadge.textContent = "Connected (Teacher)";
    statusBadge.className = "badge badge-connected";
  } else {
    statusBadge.textContent = "Disconnected";
    statusBadge.className = "badge badge-disconnected";
  }
}

/**
 * Appends formatted message to teacher screen activity log.
 * WHY: Provides visible verification of binary frames leaving the browser.
 */
function logActivity(type: string, detail: string): void {
  const entry = document.createElement("div");
  entry.className = "log-entry";
  const time = new Date().toLocaleTimeString();
  entry.innerHTML = `<span class="log-time">[${time}]</span> <span class="log-type">${type}</span> <span class="log-info">${detail}</span>`;
  dispatchLog.prepend(entry);
  if (dispatchLog.children.length > 50) {
    dispatchLog.lastElementChild?.remove();
  }
}

/**
 * Handles pointerdown to begin an ink stroke.
 * WHY: Sends STROKE_START immediately to anchor tool properties before points stream.
 */
function onPointerDown(e: PointerEvent): void {
  e.preventDefault();
  const pt = normalizePoint(inkCanvas, e.clientX, e.clientY);
  const strokeId = nextStrokeId++;

  activeStroke = {
    id: strokeId,
    color: formatStrokeColor(
      currentColorRGB.r,
      currentColorRGB.g,
      currentColorRGB.b,
      currentTool,
    ),
    width: currentWidth,
    tool: currentTool,
    points: [pt],
  };

  if (!slideStrokes.has(currentSlideIndex)) {
    slideStrokes.set(currentSlideIndex, []);
  }
  slideStrokes.get(currentSlideIndex)!.push(activeStroke);

  rawPointBuffer = [pt];
  lastSentPoint = pt;

  const payload = encodeStrokeStart({
    strokeId,
    colorR: currentColorRGB.r,
    colorG: currentColorRGB.g,
    colorB: currentColorRGB.b,
    strokeWidth: currentWidth,
    tool: currentTool,
    startX: pt.x,
    startY: pt.y,
  });

  const now = Math.round(performance.now() - lectureStartTime);
  client.send(EventType.STROKE_START, now, payload);
  telemetry.recordFrame(EventType.STROKE_START, 9 + payload.length);

  startInkBatcher();
}

/**
 * Handles pointermove to accumulate drawing points and render local feedback.
 * WHY: Local rendering is immediate (0ms lag) while points buffer for 100ms batching.
 */
function onPointerMove(e: PointerEvent): void {
  if (!activeStroke) return;
  e.preventDefault();

  const pt = normalizePoint(inkCanvas, e.clientX, e.clientY);
  const prevPt = activeStroke.points[activeStroke.points.length - 1];

  drawSegment(inkCtx, prevPt, pt, activeStroke);
  activeStroke.points.push(pt);
  rawPointBuffer.push(pt);
}

/**
 * Simplifies and delta-encodes accumulated points, then transmits over WebSocket.
 * WHY: RDP drops ~70% of points; delta-varint packs the rest into 1-2 bytes per coord.
 */
function flushInkBatch(): void {
  if (!activeStroke || rawPointBuffer.length <= 1 || !lastSentPoint) return;

  const simplified = processRawPoints(
    rawPointBuffer,
    ActiveConfig.rdpTolerance,
  );
  // Remove reference point if already sent
  const pointsToSend = simplified.slice(1);
  if (pointsToSend.length === 0) return;

  const payload = encodeDeltaPoints(
    activeStroke.id,
    lastSentPoint,
    pointsToSend,
  );
  const now = Math.round(performance.now() - lectureStartTime);

  client.send(EventType.STROKE_POINTS, now, payload);
  telemetry.recordFrame(EventType.STROKE_POINTS, 9 + payload.length);

  lastSentPoint = pointsToSend[pointsToSend.length - 1];
  rawPointBuffer = [lastSentPoint];
}

/**
 * Starts batch interval timer for active drawing.
 * WHY: Batching limits network packet frequency to <=10Hz, preventing packet flooding.
 */
function startInkBatcher(): void {
  if (inkBatchTimer) return;
  inkBatchTimer = window.setInterval(
    flushInkBatch,
    ActiveConfig.inkBatchIntervalMs,
  );
}

/**
 * Handles pointerup/pointercancel to finalize stroke.
 * WHY: Flushes trailing points and transmits STROKE_END to close vector path on peers.
 */
function onPointerUp(e: PointerEvent): void {
  if (!activeStroke) return;
  e.preventDefault();

  flushInkBatch();
  if (inkBatchTimer) {
    clearInterval(inkBatchTimer);
    inkBatchTimer = null;
  }

  const pt = normalizePoint(inkCanvas, e.clientX, e.clientY);
  const payload = encodeStrokeEnd({
    strokeId: activeStroke.id,
    endX: pt.x,
    endY: pt.y,
  });
  const now = Math.round(performance.now() - lectureStartTime);

  client.send(EventType.STROKE_END, now, payload);
  telemetry.recordFrame(EventType.STROKE_END, 9 + payload.length);
  logActivity(
    "STROKE",
    `Dispatched Stroke #${activeStroke.id} (${activeStroke.points.length} pts)`,
  );

  activeStroke = null;
  lastSentPoint = null;
  rawPointBuffer = [];
}

/**
 * Wipes canvas and transmits CLEAR event to all students.
 * WHY: Gives teacher an instant clean slate for current slide without affecting other slides.
 */
function clearWhiteboard(): void {
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  slideStrokes.delete(currentSlideIndex);
  const payload = encodeClear({ scope: 0 });
  const now = Math.round(performance.now() - lectureStartTime);

  client.send(EventType.CLEAR, now, payload);
  telemetry.recordFrame(EventType.CLEAR, 9 + payload.length);
  logActivity("CLEAR", `Cleared slide ${currentSlideIndex + 1} ink`);

  saveSession({
    slides,
    currentSlideIndex,
    slideStrokes: Array.from(slideStrokes.entries()),
  });
}

let activeTeacherRenderIndex = -1;
let saveSessionTimer: number | null = null;

/**
 * Debounces presentation state saving to IndexedDB.
 * WHY: Avoids redundant heavy IndexedDB writes during rapid slide switching.
 */
function debouncedSaveSession(): void {
  if (saveSessionTimer) clearTimeout(saveSessionTimer);
  saveSessionTimer = window.setTimeout(() => {
    saveSession({
      slides,
      currentSlideIndex,
      slideStrokes: Array.from(slideStrokes.entries()),
    });
  }, 300);
}

/**
 * Renders slide WebP binary to background canvas.
 * WHY: Keeps slide rendering on separate layer underneath interactive pen strokes.
 * Discards stale out-of-order renders if teacher rapidly clicks next/prev.
 */
function renderSlideToBackground(
  webpBytes: Uint8Array,
  slideIndex: number,
): void {
  activeTeacherRenderIndex = slideIndex;
  const blob = new Blob([webpBytes] as unknown as BlobPart[], {
    type: "image/webp",
  });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    if (activeTeacherRenderIndex !== slideIndex) return;
    slideCtx.fillStyle = "#ffffff";
    slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
    slideCtx.drawImage(img, 0, 0, slideCanvas.width, slideCanvas.height);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
  };
  img.src = url;
}

/**
 * Transmits a single slide data chunk and records telemetry.
 * WHY: Modular chunk sender keeps functions strictly under 40 lines.
 */
function sendSlideChunk(chunk: any): void {
  const now = Math.round(performance.now() - lectureStartTime);
  const payload = encodeSlideData(chunk);
  client.send(EventType.SLIDE_DATA, now, payload);
  telemetry.recordFrame(EventType.SLIDE_DATA, 9 + payload.length);
}

/**
 * Determines the next slide and quality to trickle-transmit.
 * Hierarchy:
 * P0: Active Slide Preview (instant visual feedback on current slide)
 * P1: Active Slide Full (sharp visuals on current slide)
 * P2: ALL Other Slides PREVIEWS (bidirectional lookahead/lookbehind)!
 *     WHY: Previews are tiny (~4-6 KB). Prefetching all previews first guarantees
 *     that ANY future slide flip (forward or backward) transitions in 0ms without delays!
 * P3: Adjacent Slides Full (current + 1, current - 1)
 * P4: Remaining Slides Full
 */
function getNextSlideToTransmit(): {
  slide: SlidePage;
  quality: SlideQuality;
} | null {
  if (slides.length === 0) return null;

  // 1. P0: Active slide preview thumbnail
  const activeSlide = slides[currentSlideIndex];
  if (
    activeSlide &&
    !transmittedQualities.has(`${activeSlide.index}-${SlideQuality.PREVIEW}`)
  ) {
    return { slide: activeSlide, quality: SlideQuality.PREVIEW };
  }

  // 2. P1: Active slide full quality WebP
  if (
    activeSlide &&
    !transmittedQualities.has(`${activeSlide.index}-${SlideQuality.FULL}`)
  ) {
    return { slide: activeSlide, quality: SlideQuality.FULL };
  }

  // 3. P2: Fast bidirectional PREVIEWS for ALL other slides!
  for (let offset = 1; offset < slides.length; offset++) {
    // Check next slide (+offset)
    const nextIdx = (currentSlideIndex + offset) % slides.length;
    const nextSlide = slides[nextIdx];
    if (
      nextSlide &&
      !transmittedQualities.has(`${nextSlide.index}-${SlideQuality.PREVIEW}`)
    ) {
      return { slide: nextSlide, quality: SlideQuality.PREVIEW };
    }

    // Check previous slide (-offset)
    const prevIdx =
      (currentSlideIndex - offset + slides.length) % slides.length;
    const prevSlide = slides[prevIdx];
    if (
      prevSlide &&
      !transmittedQualities.has(`${prevSlide.index}-${SlideQuality.PREVIEW}`)
    ) {
      return { slide: prevSlide, quality: SlideQuality.PREVIEW };
    }
  }

  // 4. P3: Full quality prefetch for adjacent and remaining slides
  for (let offset = 1; offset < slides.length; offset++) {
    const nextIdx = (currentSlideIndex + offset) % slides.length;
    const nextSlide = slides[nextIdx];
    if (
      nextSlide &&
      !transmittedQualities.has(`${nextSlide.index}-${SlideQuality.FULL}`)
    ) {
      return { slide: nextSlide, quality: SlideQuality.FULL };
    }

    const prevIdx =
      (currentSlideIndex - offset + slides.length) % slides.length;
    const prevSlide = slides[prevIdx];
    if (
      prevSlide &&
      !transmittedQualities.has(`${prevSlide.index}-${SlideQuality.FULL}`)
    ) {
      return { slide: prevSlide, quality: SlideQuality.FULL };
    }
  }

  return null;
}

/**
 * Continuous priority-based background slide trickle engine.
 * Paces slide transfers strictly at slideTrickleRateBps (56 kbps).
 * Preempts background transfers immediately if the teacher flips to any other slide.
 */
async function runSlideTrickleLoop(): Promise<void> {
  if (isTrickleLoopRunning) return;
  isTrickleLoopRunning = true;

  try {
    const chunkSize = 1024;

    while (slides.length > 0) {
      const task = getNextSlideToTransmit();
      if (!task) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }

      const { slide, quality } = task;
      const dataBytes =
        quality === SlideQuality.PREVIEW ? slide.previewWebP : slide.fullWebP;
      if (!dataBytes || dataBytes.byteLength === 0) {
        transmittedQualities.add(`${slide.index}-${quality}`);
        continue;
      }

      const chunks = chunkSlideData(slide.index, quality, dataBytes, chunkSize);
      if (chunks.length === 0) {
        transmittedQualities.add(`${slide.index}-${quality}`);
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }

      const startSlideIndex = currentSlideIndex;
      let allDispatched = true;
      for (const chunk of chunks) {
        // Preemption: ONLY break if teacher navigated to a different slide while this task was transmitting!
        if (currentSlideIndex !== startSlideIndex) {
          allDispatched = false;
          break;
        }

        sendSlideChunk(chunk);
        const chunkDelayMs = Math.round(
          (chunkSize * 8 * 1000) / ActiveConfig.slideTrickleRateBps,
        );
        await new Promise((r) => setTimeout(r, chunkDelayMs));
      }

      if (allDispatched) {
        transmittedQualities.add(`${slide.index}-${quality}`);
      }
    }
  } catch (err) {
    console.error("[Teacher] Slide trickle loop error:", err);
  } finally {
    isTrickleLoopRunning = false;
  }
}

/**
 * Switches active slide, updates canvas & ink layers, and broadcasts SLIDE_CHANGE.
 * WHY: Restores existing ink for this slide and triggers prioritized transmission.
 */
function activateSlide(index: number): void {
  if (index < 0 || index >= slides.length) return;
  currentSlideIndex = index;

  const slide = slides[index];
  renderSlideToBackground(slide.fullWebP, index);
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);

  // Restore any previous strokes on this slide
  const existing = slideStrokes.get(currentSlideIndex);
  if (existing) {
    for (const stroke of existing) {
      renderFullStroke(inkCtx, stroke);
    }
  }

  const slideText = `${index + 1} / ${slides.length}`;
  slideInfo.textContent = slideText;
  slideCounterBadge.textContent = slideText;

  const now = Math.round(performance.now() - lectureStartTime);
  const changePayload = encodeSlideChange({
    slideIndex: index,
    totalSlides: slides.length,
    slideId: `slide-${index + 1}`,
  });
  client.send(EventType.SLIDE_CHANGE, now, changePayload);
  telemetry.recordFrame(EventType.SLIDE_CHANGE, 9 + changePayload.length);
  logActivity("SLIDE_CHANGE", `Switched to slide ${slideText}`);

  // Save active presentation state to IndexedDB with debouncing
  debouncedSaveSession();

  // Wake up or continue trickle loop
  runSlideTrickleLoop();
}

/**
 * Handles slide file upload (PNG/JPEG/PDF).
 * WHY: Ingests teacher presentation materials and kicks off background prefetching.
 */
async function onSlideFilesSelected(e: Event): Promise<void> {
  const files = (e.target as HTMLInputElement).files;
  if (!files || files.length === 0) return;

  // Clear previous presentation from server and students before loading new materials
  const now = Math.round(performance.now() - lectureStartTime);
  const clearPayload = encodeClear({ scope: 1 });
  client.send(EventType.CLEAR, now, clearPayload);

  slides = [];
  slideStrokes.clear();
  transmittedQualities.clear();
  logActivity("SLIDE", `Processing ${files.length} presentation file(s)...`);

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (file.type === "application/pdf") {
      const pdfSlides = await processPdfFile(file);
      slides.push(...pdfSlides);
    } else {
      const imgSlide = await processImageFile(file, slides.length);
      slides.push(imgSlide);
    }
  }

  logActivity(
    "SLIDE",
    `Loaded ${slides.length} slide pages successfully (Background prefetch active)`,
  );
  for (const s of slides) {
    void uploadSlideBackup(
      activeRoomCode,
      s.index,
      SlideQuality.PREVIEW,
      s.previewWebP,
    );
    void uploadSlideBackup(
      activeRoomCode,
      s.index,
      SlideQuality.FULL,
      s.fullWebP,
    );
  }
  await saveSession({ slides, currentSlideIndex: 0, slideStrokes: [] });
  activateSlide(0);
}

/**
 * Clears all slides, wipes local storage, and broadcasts global reset.
 * WHY: Returns teacher, server, and students to a synchronized blank whiteboard.
 */
async function resetAllSlides(): Promise<void> {
  slides = [];
  currentSlideIndex = 0;
  slideStrokes.clear();
  transmittedQualities.clear();
  await clearSession();

  // Render clean whiteboard
  slideCtx.fillStyle = "#ffffff";
  slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
  slideCtx.fillStyle = "#64748b";
  slideCtx.font = "24px sans-serif";
  slideCtx.textAlign = "center";
  slideCtx.fillText(
    'Whiteboard Mode — Use "Upload Slides" or Draw Below',
    slideCanvas.width / 2,
    slideCanvas.height / 2,
  );
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);

  slideInfo.textContent = "1 / 1";
  slideCounterBadge.textContent = "1 / 1";

  const now = Math.round(performance.now() - lectureStartTime);
  const clearPayload = encodeClear({ scope: 1 });
  client.send(EventType.CLEAR, now, clearPayload);

  const changePayload = encodeSlideChange({
    slideIndex: 0,
    totalSlides: 1,
    slideId: "whiteboard",
  });
  client.send(EventType.SLIDE_CHANGE, now, changePayload);
  logActivity("RESET", "Reset presentation to clean whiteboard");
}

/**
 * Restores previous presentation session from IndexedDB.
 * WHY: Prevents teacher from losing slides when refreshing or reloading browser!
 */
async function restoreSavedSession(): Promise<void> {
  const session = await loadSession();
  if (session && session.slides && session.slides.length > 0) {
    slides = session.slides;
    currentSlideIndex = Math.min(
      session.currentSlideIndex || 0,
      slides.length - 1,
    );
    if (session.slideStrokes) {
      for (const [idx, strokes] of session.slideStrokes) {
        slideStrokes.set(idx, strokes);
      }
    }
    logActivity(
      "RESTORE",
      `Restored ${slides.length} slide(s) from previous session`,
    );
    activateSlide(currentSlideIndex);
  }
}

/**
 * Setup tool buttons (pen colors, highlighter, eraser).
 * WHY: Configures tool properties for vector stroke packet serialization.
 */
function setupToolControls(): void {
  const toolButtons = document.querySelectorAll(".tool-btn");
  toolButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      toolButtons.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");

      const tool = btn.getAttribute("data-tool");
      if (tool === "eraser") {
        currentTool = ToolType.ERASER;
      } else if (tool === "highlighter") {
        currentTool = ToolType.HIGHLIGHTER;
        currentColorRGB = { r: 245, g: 158, b: 11 };
      } else {
        currentTool = ToolType.PEN;
        const colorStr = btn.getAttribute("data-color") || "0,0,0";
        const [r, g, b] = colorStr.split(",").map(Number);
        currentColorRGB = { r, g, b };
      }
    });
  });

  selectWidth.addEventListener("change", () => {
    currentWidth = parseInt(selectWidth.value, 10);
  });
}

async function toggleMicrophone(): Promise<void> {
  if (!audioCapturer.isRunning()) {
    try {
      await audioCapturer.start();
      btnMicToggle.textContent = "🎤 Live Mic (Mute)";
      btnMicToggle.style.background = "#15803d";
      logActivity(
        "AUDIO",
        `Streaming ${ActiveConfig.audioBitrateBps / 1000} kbps Opus (${ActiveConfig.audioChunkDurationMs}ms frames)`,
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Microphone access denied";
      logActivity("AUDIO_ERR", msg);
      alert(msg);
    }
    return;
  }

  const nextMuted = !audioCapturer.isMuted();
  audioCapturer.setMuted(nextMuted);
  if (nextMuted) {
    btnMicToggle.textContent = "🔇 Muted (Unmute)";
    btnMicToggle.style.background = "#b45309";
    logActivity("AUDIO", "Microphone muted");
  } else {
    btnMicToggle.textContent = "🎤 Live Mic (Mute)";
    btnMicToggle.style.background = "#15803d";
    logActivity("AUDIO", "Microphone unmuted");
  }
}

async function applyBandwidthMode(capKbps: 64 | 32): Promise<void> {
  updateActiveConfig(
    capKbps === 32 ? LOW_BANDWIDTH_32K_CONFIG : DEFAULT_CONFIG,
  );
  statCapLabel.textContent = `/ ${capKbps} kbps`;
  audioCapturer.setProfile(
    ActiveConfig.audioBitrateBps,
    ActiveConfig.audioChunkDurationMs,
  );

  const apiBase =
    process.env.NEXT_PUBLIC_API_URL ||
    `${window.location.protocol}//${window.location.hostname || "localhost"}:${DEFAULT_CONFIG.network.wsPort}`;
  try {
    await fetch(`${apiBase.replace(/\/$/, "")}/config/bandwidth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capKbps }),
    });
    logActivity("GOVERNOR", `Switched network cap to ${capKbps} kbps`);
  } catch {
    logActivity(
      "GOVERNOR",
      `Local profile set to ${capKbps} kbps (server update failed)`,
    );
  }
}

// Attach event listeners
client.onStatus(handleConnectionStatus);
fileSlides.addEventListener("change", onSlideFilesSelected);
btnPrevSlide.addEventListener("click", () =>
  activateSlide(currentSlideIndex - 1),
);
btnNextSlide.addEventListener("click", () =>
  activateSlide(currentSlideIndex + 1),
);
btnResetSlides.addEventListener("click", resetAllSlides);
btnMicToggle.addEventListener("click", () => {
  void toggleMicrophone();
});
selectBandwidthMode.addEventListener("change", () => {
  const cap = selectBandwidthMode.value === "32" ? 32 : 64;
  void applyBandwidthMode(cap);
});
btnClearCanvas.addEventListener("click", clearWhiteboard);

inkCanvas.addEventListener("pointerdown", onPointerDown);
inkCanvas.addEventListener("pointermove", onPointerMove);
inkCanvas.addEventListener("pointerup", onPointerUp);
inkCanvas.addEventListener("pointercancel", onPointerUp);

setupToolControls();

// Initialize default blank slide
slideCtx.fillStyle = "#ffffff";
slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
slideCtx.fillStyle = "#64748b";
slideCtx.font = "24px sans-serif";
slideCtx.textAlign = "center";
slideCtx.fillText(
  'No Slides Loaded — Use "Upload Slides" or Draw Below',
  slideCanvas.width / 2,
  slideCanvas.height / 2,
);

// Telemetry tick interval (twice per second)
setInterval(() => {
  const m = telemetry.tick();
  statAudioKbps.textContent = `${m.audioKbps.toFixed(2)} kbps`;
  statInkKbps.textContent = `${m.inkKbps.toFixed(2)} kbps`;
  statSlideKbps.textContent = `${m.slidesKbps.toFixed(2)} kbps`;
  statTotalKbps.textContent = `${m.totalKbps.toFixed(2)} kbps`;
}, 500);

void refreshAuthSession().then((fresh) => {
  if (fresh?.accessToken) {
    client.setToken(fresh.accessToken);
  }
  client.connect();
});

// Restore previously loaded presentation if teacher refreshed the page
restoreSavedSession();
