/**
 * LowCast Student Viewer Controller.
 * Decodes vector ink frames, reassembles progressive WebP slide chunks,
 * renders presentation stages, and displays the real-time telemetry HUD.
 */
import {
  EventType,
  EventHeader,
  SlideQuality,
  ActiveConfig,
  decodeStrokeStart,
  decodeDeltaPoints,
  decodeStrokeEnd,
  decodeSlideChange,
  decodeSlideData,
  decodePointer,
  decodeHeartbeat,
  decodeClear,
  decodeAudioChunk,
} from '@lowcast/shared';
import { NetworkClient } from './network.js';
import { TelemetryTracker } from './telemetry.js';
import { formatStrokeColor, drawSegment, renderFullStroke, ActiveStroke } from './ink.js';
import { getCurrentSession, refreshAuthSession, signOut } from './auth.js';
import { AudioPlayoutEngine } from './audio.js';

// DOM Elements
const statusBadge = document.getElementById('conn-status') as HTMLSpanElement;
const userBadge = document.getElementById('user-badge') as HTMLSpanElement | null;
const roomBadge = document.getElementById('room-badge') as HTMLSpanElement | null;
const btnSignOut = document.getElementById('btn-sign-out') as HTMLButtonElement | null;
const btnAudioToggle = document.getElementById('btn-audio-toggle') as HTMLButtonElement | null;
const studentEventLog = document.getElementById('student-event-log') as HTMLDivElement;
const btnClearLog = document.getElementById('btn-clear-log') as HTMLButtonElement;
const slideCanvas = document.getElementById('slide-canvas') as HTMLCanvasElement;
const inkCanvas = document.getElementById('ink-canvas') as HTMLCanvasElement;

const statTotalKbps = document.getElementById('stat-total-kbps') as HTMLSpanElement;
const statInkKbps = document.getElementById('stat-ink-kbps') as HTMLSpanElement;
const statSlidesKbps = document.getElementById('stat-slides-kbps') as HTMLSpanElement;
const statAudioKbps = document.getElementById('stat-audio-kbps') as HTMLSpanElement;
const statControlKbps = document.getElementById('stat-control-kbps') as HTMLSpanElement;
const statDriftMs = document.getElementById('stat-drift-ms') as HTMLSpanElement;
const statBufferMs = document.getElementById('stat-buffer-ms') as HTMLSpanElement;
const statLoss = document.getElementById('stat-loss') as HTMLSpanElement;

const slideCtx = slideCanvas.getContext('2d')!;
const inkCtx = inkCanvas.getContext('2d')!;

// Session & User Setup
const session = getCurrentSession();
const activeRoomCode = session?.user?.roomCode || 'room-101';
if (session && session.user) {
  if (userBadge) userBadge.textContent = `🧑‍🎓 ${session.user.name}`;
  if (roomBadge) roomBadge.textContent = `Room: ${activeRoomCode}`;
}

if (btnSignOut) {
  btnSignOut.addEventListener('click', async () => {
    await signOut();
    window.location.href = '/';
  });
}

const telemetry = new TelemetryTracker();
const client = new NetworkClient('student', {
  roomCode: activeRoomCode,
  token: session?.accessToken,
});
const audioPlayer = new AudioPlayoutEngine(ActiveConfig.playoutBufferMs);
const studentStartTime = performance.now();

// State
interface CachedSlide {
  preview?: HTMLImageElement;
  full?: HTMLImageElement;
}

const activeStrokes = new Map<number, ActiveStroke>();
const slideStrokes = new Map<number, ActiveStroke[]>();
const slideImageCache = new Map<number, CachedSlide>();
// slideIndex -> quality -> Map<chunkIndex, Uint8Array>
const slideChunkStore = new Map<number, Map<SlideQuality, Map<number, Uint8Array>>>();
let currentSlideIndex = 0;

/**
 * Updates UI connection state upon socket changes.
 * WHY: Warns students immediately if disconnection halts live lecture synchronization.
 */
function handleStatusChange(connected: boolean): void {
  if (connected) {
    statusBadge.textContent = 'Connected (Student)';
    statusBadge.className = 'badge badge-connected';
  } else {
    statusBadge.textContent = 'Disconnected';
    statusBadge.className = 'badge badge-disconnected';
    telemetry.incrementReconnect();
  }
}

/**
 * Logs event summary to student activity box.
 * WHY: Provides visible verification of packet sequence numbering and latency.
 */
function logStudentEvent(header: EventHeader, detail: string): void {
  const entry = document.createElement('div');
  entry.className = 'log-entry';
  const typeName = EventType[header.type] || `0x${header.type.toString(16)}`;
  entry.innerHTML = `<span class="log-time">[#${header.seq}|${header.timestamp}ms]</span> <span class="log-type">${typeName}</span> <span class="log-info">${detail}</span>`;
  studentEventLog.prepend(entry);
  if (studentEventLog.children.length > 50) {
    studentEventLog.lastElementChild?.remove();
  }
}

/**
 * Renders an image element onto the background slide canvas.
 */
function renderImageToSlideCanvas(img: HTMLImageElement): void {
  slideCtx.fillStyle = '#ffffff';
  slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
  slideCtx.imageSmoothingEnabled = true;
  slideCtx.imageSmoothingQuality = 'high';
  slideCtx.drawImage(img, 0, 0, slideCanvas.width, slideCanvas.height);
}

/**
 * Renders an immediate slide transition placeholder while new slide image trickles in.
 * WHY: Clears the old slide immediately and displays interactive streaming progress.
 */
function renderSlidePlaceholder(
  slideNumber: number,
  totalSlides?: number,
  receivedChunks?: number,
  totalChunks?: number,
  qualityName?: string
): void {
  slideCtx.fillStyle = '#0f172a';
  slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
  slideCtx.fillStyle = '#38bdf8';
  slideCtx.font = 'bold 26px sans-serif';
  slideCtx.textAlign = 'center';
  const label = totalSlides ? `Slide ${slideNumber} of ${totalSlides}` : `Slide ${slideNumber}`;
  slideCtx.fillText(label, slideCanvas.width / 2, slideCanvas.height / 2 - 25);

  if (totalChunks && receivedChunks !== undefined && totalChunks > 0) {
    const pct = Math.min(100, Math.round((receivedChunks / totalChunks) * 100));
    slideCtx.fillStyle = '#94a3b8';
    slideCtx.font = '16px sans-serif';
    slideCtx.fillText(`Streaming ${qualityName || 'slide'}... ${pct}% (${receivedChunks}/${totalChunks} chunks)`, slideCanvas.width / 2, slideCanvas.height / 2 + 15);

    const barW = 240;
    const barH = 6;
    const barX = (slideCanvas.width - barW) / 2;
    const barY = slideCanvas.height / 2 + 32;
    slideCtx.fillStyle = '#334155';
    slideCtx.fillRect(barX, barY, barW, barH);
    slideCtx.fillStyle = '#38bdf8';
    slideCtx.fillRect(barX, barY, (barW * pct) / 100, barH);
  } else {
    slideCtx.fillStyle = '#94a3b8';
    slideCtx.font = '16px sans-serif';
    slideCtx.fillText('Loading presentation visuals...', slideCanvas.width / 2, slideCanvas.height / 2 + 25);
  }
}

/**
 * Handles SLIDE_CHANGE events from teacher.
 * WHY: Switches slide view, checks cache for 0ms transitions, and isolates ink per slide.
 */
function handleSlideChange(header: EventHeader, payload: Uint8Array): void {
  const change = decodeSlideChange(payload);
  currentSlideIndex = change.slideIndex;

  // 1. Clear active ink layer for new slide
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  activeStrokes.clear();

  // 2. Restore any saved strokes belonging to this slide
  const existingStrokes = slideStrokes.get(currentSlideIndex);
  if (existingStrokes) {
    for (const stroke of existingStrokes) {
      renderFullStroke(inkCtx, stroke);
      activeStrokes.set(stroke.id, stroke);
    }
  }

  // 3. If teacher switched to whiteboard mode, paint clean white background
  if (change.slideId === 'whiteboard') {
    slideCtx.fillStyle = '#ffffff';
    slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
    logStudentEvent(header, 'Whiteboard Mode (Clean Canvas)');
    return;
  }

  // 4. Check if slide image is already cached (instant 0ms transition!)
  const cached = slideImageCache.get(currentSlideIndex);
  if (cached?.full) {
    renderImageToSlideCanvas(cached.full);
    logStudentEvent(header, `Slide ${change.slideIndex + 1}/${change.totalSlides} (Instant: Full Cached)`);
  } else if (cached?.preview) {
    renderImageToSlideCanvas(cached.preview);
    logStudentEvent(header, `Slide ${change.slideIndex + 1}/${change.totalSlides} (Instant: Preview Cached)`);
  } else {
    // Wipe previous slide immediately so new slide's ink NEVER paints over old content
    const qualMap = slideChunkStore.get(currentSlideIndex);
    const prevChunks = qualMap?.get(SlideQuality.PREVIEW);
    if (prevChunks && prevChunks.size > 0) {
      renderSlidePlaceholder(change.slideIndex + 1, change.totalSlides, prevChunks.size, prevChunks.size + 1, 'Preview');
    } else {
      renderSlidePlaceholder(change.slideIndex + 1, change.totalSlides);
    }
    logStudentEvent(header, `Slide ${change.slideIndex + 1}/${change.totalSlides} (Trickle Loading...)`);
  }
}

/**
 * Reassembles chunked WebP images and renders to background canvas.
 * WHY: Preview renders immediately (<500ms); full quality replaces it seamlessly in background.
 */
function handleSlideData(header: EventHeader, payload: Uint8Array): void {
  const data = decodeSlideData(payload);

  // 1. If full quality is already cached, or preview is already cached when data is preview, skip redundant work!
  const existingCache = slideImageCache.get(data.slideIndex);
  if (existingCache?.full) return;
  if (data.quality === SlideQuality.PREVIEW && existingCache?.preview) return;

  if (!slideChunkStore.has(data.slideIndex)) {
    slideChunkStore.set(data.slideIndex, new Map());
  }
  const qualMap = slideChunkStore.get(data.slideIndex)!;
  if (!qualMap.has(data.quality)) {
    qualMap.set(data.quality, new Map());
  }
  const chunks = qualMap.get(data.quality)!;

  // On chunk 0, if incomplete chunks were previously stored from an aborted transfer, reset to prevent corruption
  if (data.chunkIndex === 0 && chunks.size > 0 && chunks.size < data.totalChunks) {
    chunks.clear();
  }
  chunks.set(data.chunkIndex, data.data);

  // If student is currently viewing this slide and neither full nor preview is rendered yet, show live progress!
  if (data.slideIndex === currentSlideIndex && !existingCache?.full && !existingCache?.preview) {
    const qName = data.quality === SlideQuality.PREVIEW ? 'Preview' : 'Visuals';
    renderSlidePlaceholder(data.slideIndex + 1, undefined, chunks.size, data.totalChunks, qName);
  }

  // If all chunks arrived, verify completeness and assemble WebP
  if (chunks.size === data.totalChunks) {
    let isComplete = true;
    for (let i = 0; i < data.totalChunks; i++) {
      if (!chunks.has(i)) {
        isComplete = false;
        break;
      }
    }

    if (isComplete) {
      assembleWebP(chunks, data.totalChunks, (img) => {
        if (!slideImageCache.has(data.slideIndex)) {
          slideImageCache.set(data.slideIndex, {});
        }
        const cacheEntry = slideImageCache.get(data.slideIndex)!;
        if (data.quality === SlideQuality.FULL) {
          cacheEntry.full = img;
        } else {
          cacheEntry.preview = img;
        }

        // Clean up assembled chunks from memory to prevent memory leaks and re-assembly storms
        qualMap.delete(data.quality);

        // If student is currently viewing this slide, update background
        if (data.slideIndex === currentSlideIndex) {
          if (data.quality === SlideQuality.FULL || !cacheEntry.full) {
            renderImageToSlideCanvas(img);
            const qName = data.quality === SlideQuality.PREVIEW ? 'Preview' : 'Full';
            logStudentEvent(header, `Rendered Slide #${data.slideIndex + 1} (${qName})`);
          }
        }
      });
    }
  }
}

/**
 * Merges chunks into a single WebP Blob and creates an HTMLImageElement.
 * WHY: Decouples binary reassembly from canvas painting.
 */
function assembleWebP(
  chunks: Map<number, Uint8Array>,
  totalChunks: number,
  onLoaded: (img: HTMLImageElement) => void
): void {
  const sortedChunks: Uint8Array[] = [];
  for (let i = 0; i < totalChunks; i++) {
    const c = chunks.get(i);
    if (!c) {
      console.warn(`[Student] Missing chunk ${i}/${totalChunks}`);
      return;
    }
    sortedChunks.push(c);
  }
  const blob = new Blob(sortedChunks as unknown as BlobPart[], { type: 'image/webp' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    onLoaded(img);
  };
  img.onerror = (err) => {
    console.error('[Student] WebP image assembly failed:', err);
    URL.revokeObjectURL(url);
  };
  img.src = url;
}

/**
 * Handles STROKE_START to initialize new vector path.
 * WHY: Caches stroke styling attributes so subsequent delta points render accurately.
 */
function handleStrokeStart(payload: Uint8Array): void {
  const s = decodeStrokeStart(payload);
  const stroke: ActiveStroke = {
    id: s.strokeId,
    color: formatStrokeColor(s.colorR, s.colorG, s.colorB, s.tool),
    width: s.strokeWidth,
    tool: s.tool,
    points: [{ x: s.startX, y: s.startY }],
  };
  activeStrokes.set(s.strokeId, stroke);

  // Record stroke under current active slide
  if (!slideStrokes.has(currentSlideIndex)) {
    slideStrokes.set(currentSlideIndex, []);
  }
  slideStrokes.get(currentSlideIndex)!.push(stroke);
}

/**
 * Handles STROKE_POINTS to append points and draw live line segments.
 * WHY: Draws increments directly onto the canvas to eliminate latency.
 */
function handleStrokePoints(payload: Uint8Array): void {
  if (payload.length < 2) return;
  const strokeId = (payload[0] << 8) | payload[1];
  const stroke = activeStrokes.get(strokeId);
  if (!stroke || stroke.points.length === 0) return;

  const ref = stroke.points[stroke.points.length - 1];
  const { points } = decodeDeltaPoints(payload, ref);

  let prev = ref;
  for (const pt of points) {
    drawSegment(inkCtx, prev, pt, stroke);
    stroke.points.push(pt);
    prev = pt;
  }
}

/**
 * Handles STROKE_END to anchor final stroke coordinate.
 * WHY: Ensures exact stroke termination matching teacher stylus liftoff.
 */
function handleStrokeEnd(payload: Uint8Array): void {
  const e = decodeStrokeEnd(payload);
  const stroke = activeStrokes.get(e.strokeId);
  if (!stroke || stroke.points.length === 0) return;

  const last = stroke.points[stroke.points.length - 1];
  const endPt = { x: e.endX, y: e.endY };
  drawSegment(inkCtx, last, endPt, stroke);
  stroke.points.push(endPt);
}

/**
 * Handles CLEAR event from teacher.
 * WHY: Flushes current active drawing vectors (scope=0) or resets entire presentation to white (scope=1).
 */
function handleClear(payload?: Uint8Array): void {
  const scope = payload && payload.length > 0 ? decodeClear(payload).scope : 0;
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  activeStrokes.clear();

  if (scope === 1) {
    // Teacher wiped all slides/presentation: reset student whiteboard to clean white
    slideStrokes.clear();
    slideImageCache.clear();
    slideChunkStore.clear();
    slideCtx.fillStyle = '#ffffff';
    slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
  } else {
    slideStrokes.delete(currentSlideIndex);
  }
}

/**
 * Handles POINTER event to render teacher laser pointer indicator.
 * WHY: Gives visual focus to specific diagram regions without drawing permanent ink.
 */
function handlePointer(payload: Uint8Array): void {
  const { visible, x, y } = decodePointer(payload);
  if (!visible) return;
  const px = (x / 65535) * inkCanvas.width;
  const py = (y / 65535) * inkCanvas.height;

  inkCtx.save();
  inkCtx.beginPath();
  inkCtx.arc(px, py, 6, 0, Math.PI * 2);
  inkCtx.fillStyle = '#ef4444';
  inkCtx.fill();
  inkCtx.restore();
}

interface QueuedVisualEvent {
  header: EventHeader;
  payload: Uint8Array;
}

const visualPlayoutQueue: QueuedVisualEvent[] = [];

function applyVisualEvent(header: EventHeader, payload: Uint8Array): void {
  switch (header.type) {
    case EventType.SLIDE_CHANGE:
      handleSlideChange(header, payload);
      break;
    case EventType.STROKE_START:
      handleStrokeStart(payload);
      break;
    case EventType.STROKE_POINTS:
      handleStrokePoints(payload);
      break;
    case EventType.STROKE_END:
      handleStrokeEnd(payload);
      break;
    case EventType.CLEAR:
      handleClear(payload);
      break;
    case EventType.POINTER:
      handlePointer(payload);
      break;
  }
}

/**
 * Audio-Master-Clock Visual Playout Loop.
 * Aligns ink/slide transitions with the 250ms audio playout clock when audio is active.
 */
function runVisualPlayoutLoop(): void {
  const audioActive = audioPlayer.isAudioActive();
  const audioClockMs = audioPlayer.getLectureClockMs();

  while (visualPlayoutQueue.length > 0) {
    const next = visualPlayoutQueue[0];
    if (!audioActive || audioClockMs === null) {
      visualPlayoutQueue.shift();
      applyVisualEvent(next.header, next.payload);
      continue;
    }

    const deltaMs = next.header.timestamp - audioClockMs;
    // Render if event timestamp reached audio clock, OR if it's stale catch-up (>2s away)
    if (deltaMs <= 0 || Math.abs(deltaMs) > 2000) {
      visualPlayoutQueue.shift();
      applyVisualEvent(next.header, next.payload);
      if (Math.abs(deltaMs) <= 2000) {
        telemetry.recordDrift(Math.abs(audioClockMs - next.header.timestamp));
      }
    } else {
      break;
    }
  }

  requestAnimationFrame(runVisualPlayoutLoop);
}

requestAnimationFrame(runVisualPlayoutLoop);

if (btnAudioToggle) {
  btnAudioToggle.addEventListener('click', async () => {
    if (!audioPlayer.isEnabled()) {
      try {
        await audioPlayer.enable();
        btnAudioToggle.textContent = '🔊 Audio On (Mute)';
        btnAudioToggle.style.background = '#15803d';
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to initialize audio playback';
        alert(msg);
      }
      return;
    }

    const nextMuted = !audioPlayer.isMuted();
    audioPlayer.setMuted(nextMuted);
    btnAudioToggle.textContent = nextMuted ? '🔇 Audio Muted (Unmute)' : '🔊 Audio On (Mute)';
    btnAudioToggle.style.background = nextMuted ? '#b45309' : '#15803d';
  });
}

/**
 * Main frame dispatch router.
 * WHY: Fast discriminator dispatch based on 1-byte header type field.
 */
client.onFrame((header, payload, raw) => {
  telemetry.recordFrame(header.type, raw.byteLength, header.seq);

  switch (header.type) {
    case EventType.AUDIO_CHUNK: {
      const audio = decodeAudioChunk(payload);
      audioPlayer.pushFrame(header.timestamp, audio.durationMs, audio.data);
      break;
    }
    case EventType.SLIDE_DATA:
      handleSlideData(header, payload);
      break;
    case EventType.SLIDE_CHANGE:
    case EventType.STROKE_START:
    case EventType.STROKE_POINTS:
    case EventType.STROKE_END:
    case EventType.CLEAR:
    case EventType.POINTER:
      visualPlayoutQueue.push({ header, payload: new Uint8Array(payload) });
      break;
    case EventType.HEARTBEAT: {
      const { serverTime } = decodeHeartbeat(payload);
      if (!audioPlayer.isAudioActive()) {
        const studentElapsed = Math.round(performance.now() - studentStartTime);
        telemetry.recordDrift(Math.abs(studentElapsed - serverTime));
      }
      break;
    }
  }
});

client.onStatus(handleStatusChange);
btnClearLog.addEventListener('click', () => { studentEventLog.innerHTML = ''; });

// Periodic telemetry UI refresh (twice per second)
setInterval(() => {
  telemetry.recordBuffer(audioPlayer.getBufferLevelMs());
  const m = telemetry.tick();
  statTotalKbps.textContent = `${m.totalKbps.toFixed(2)} kbps`;
  statInkKbps.textContent = `${m.inkKbps.toFixed(2)} kbps`;
  statSlidesKbps.textContent = `${m.slidesKbps.toFixed(2)} kbps`;
  statAudioKbps.textContent = `${m.audioKbps.toFixed(2)} kbps`;
  statControlKbps.textContent = `${m.controlKbps.toFixed(2)} kbps`;
  statDriftMs.textContent = `${m.driftMs} ms`;
  statBufferMs.textContent = `${m.bufferLevelMs} ms`;
  statLoss.textContent = `${m.packetLossPercent.toFixed(1)}%`;

  statTotalKbps.style.color = m.totalKbps > 60 ? 'var(--accent-red)' : m.totalKbps > 50 ? 'var(--accent-amber)' : 'var(--accent-cyan)';
}, 500);

// Initialize blank slide canvas
slideCtx.fillStyle = '#ffffff';
slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);

void refreshAuthSession().then((fresh) => {
  if (fresh?.accessToken) {
    client.setToken(fresh.accessToken);
  }
  client.connect();
});
