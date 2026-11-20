/**
 * LowCast Student Viewer Controller.
 * Decodes vector ink frames, reassembles progressive WebP slide chunks,
 * renders presentation stages, and displays the real-time telemetry HUD.
 */
import {
  EventType,
  EventHeader,
  SlideQuality,
  decodeStrokeStart,
  decodeDeltaPoints,
  decodeStrokeEnd,
  decodeSlideChange,
  decodeSlideData,
  decodePointer,
  decodeHeartbeat,
} from '@lowcast/shared';
import { NetworkClient } from './network.js';
import { TelemetryTracker } from './telemetry.js';
import { formatStrokeColor, drawSegment, ActiveStroke } from './ink.js';

// DOM Elements
const statusBadge = document.getElementById('conn-status') as HTMLSpanElement;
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

const telemetry = new TelemetryTracker();
const client = new NetworkClient('student');
const studentStartTime = performance.now();

// State
const activeStrokes = new Map<number, ActiveStroke>();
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
}

/**
 * Handles SLIDE_CHANGE events from teacher.
 * WHY: Switches slide view and resets ink canvas for the new slide presentation.
 */
function handleSlideChange(header: EventHeader, payload: Uint8Array): void {
  const change = decodeSlideChange(payload);
  currentSlideIndex = change.slideIndex;

  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  activeStrokes.clear();

  logStudentEvent(header, `Slide ${change.slideIndex + 1}/${change.totalSlides} ("${change.slideId}")`);
}

/**
 * Reassembles chunked WebP images and renders to background canvas.
 * WHY: Preview renders immediately (<1s); full quality replaces it seamlessly.
 */
function handleSlideData(header: EventHeader, payload: Uint8Array): void {
  const data = decodeSlideData(payload);
  if (!slideChunkStore.has(data.slideIndex)) {
    slideChunkStore.set(data.slideIndex, new Map());
  }
  const qualMap = slideChunkStore.get(data.slideIndex)!;
  if (!qualMap.has(data.quality)) {
    qualMap.set(data.quality, new Map());
  }
  const chunks = qualMap.get(data.quality)!;
  chunks.set(data.chunkIndex, data.data);

  // If all chunks arrived, combine and render
  if (chunks.size === data.totalChunks && data.slideIndex === currentSlideIndex) {
    assembleAndRenderWebP(chunks);
    const qName = data.quality === SlideQuality.PREVIEW ? 'Preview' : 'Full';
    logStudentEvent(header, `Rendered Slide #${data.slideIndex + 1} (${qName} Quality)`);
  }
}

/**
 * Merges chunks into a single WebP Blob and paints background canvas.
 * WHY: Decouples slide decoding from main thread rendering.
 */
function assembleAndRenderWebP(chunks: Map<number, Uint8Array>): void {
  const sortedChunks: Uint8Array[] = [];
  for (let i = 0; i < chunks.size; i++) {
    sortedChunks.push(chunks.get(i)!);
  }
  const blob = new Blob(sortedChunks as unknown as BlobPart[], { type: 'image/webp' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    slideCtx.fillStyle = '#ffffff';
    slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
    slideCtx.drawImage(img, 0, 0, slideCanvas.width, slideCanvas.height);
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
 * WHY: Flushes current active drawing vectors when teacher wipes whiteboard.
 */
function handleClear(): void {
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  activeStrokes.clear();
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

/**
 * Main frame dispatch router.
 * WHY: Fast discriminator dispatch based on 1-byte header type field.
 */
client.onFrame((header, payload, raw) => {
  telemetry.recordFrame(header.type, raw.byteLength, header.seq);

  switch (header.type) {
    case EventType.SLIDE_CHANGE:
      handleSlideChange(header, payload);
      break;
    case EventType.SLIDE_DATA:
      handleSlideData(header, payload);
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
      handleClear();
      break;
    case EventType.POINTER:
      handlePointer(payload);
      break;
    case EventType.HEARTBEAT: {
      const { serverTime } = decodeHeartbeat(payload);
      const studentElapsed = Math.round(performance.now() - studentStartTime);
      telemetry.recordDrift(Math.abs(studentElapsed - serverTime));
      break;
    }
  }
});

client.onStatus(handleStatusChange);
btnClearLog.addEventListener('click', () => { studentEventLog.innerHTML = ''; });

// Periodic telemetry UI refresh (twice per second)
setInterval(() => {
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

client.connect();
