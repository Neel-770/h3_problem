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
  DEFAULT_CONFIG,
  encodeStrokeStart,
  encodeDeltaPoints,
  encodeStrokeEnd,
  encodeClear,
  encodeSlideChange,
  encodeSlideData,
} from '@lowcast/shared';
import { NetworkClient } from './network.js';
import { TelemetryTracker } from './telemetry.js';
import { SlidePage, processImageFile, processPdfFile, chunkSlideData } from './slides.js';
import {
  normalizePoint,
  formatStrokeColor,
  drawSegment,
  processRawPoints,
  ActiveStroke,
} from './ink.js';

// DOM elements
const statusBadge = document.getElementById('conn-status') as HTMLSpanElement;
const statInkKbps = document.getElementById('stat-ink-kbps') as HTMLSpanElement;
const statSlideKbps = document.getElementById('stat-slide-kbps') as HTMLSpanElement;
const statTotalKbps = document.getElementById('stat-total-kbps') as HTMLSpanElement;
const slideInfo = document.getElementById('slide-info') as HTMLSpanElement;
const slideCounterBadge = document.getElementById('slide-counter-badge') as HTMLSpanElement;
const dispatchLog = document.getElementById('dispatch-log') as HTMLDivElement;
const fileSlides = document.getElementById('file-slides') as HTMLInputElement;
const btnPrevSlide = document.getElementById('btn-prev-slide') as HTMLButtonElement;
const btnNextSlide = document.getElementById('btn-next-slide') as HTMLButtonElement;
const btnClearCanvas = document.getElementById('btn-clear-canvas') as HTMLButtonElement;
const selectWidth = document.getElementById('select-width') as HTMLSelectElement;
const slideCanvas = document.getElementById('slide-canvas') as HTMLCanvasElement;
const inkCanvas = document.getElementById('ink-canvas') as HTMLCanvasElement;

const slideCtx = slideCanvas.getContext('2d')!;
const inkCtx = inkCanvas.getContext('2d')!;

// State variables
const client = new NetworkClient('teacher');
const telemetry = new TelemetryTracker();
const lectureStartTime = performance.now();

let slides: SlidePage[] = [];
let currentSlideIndex = 0;
let currentTool = ToolType.PEN;
let currentColorRGB = { r: 0, g: 0, b: 0 };
let currentWidth = 4;

let nextStrokeId = 1;
let activeStroke: ActiveStroke | null = null;
let rawPointBuffer: NormalizedPoint[] = [];
let lastSentPoint: NormalizedPoint | null = null;
let inkBatchTimer: number | null = null;
let activeSlideTransferId = 0;

/**
 * Updates UI connection state upon socket changes.
 * WHY: Teacher must immediately know if drawing packets are dropping due to disconnection.
 */
function handleConnectionStatus(connected: boolean): void {
  if (connected) {
    statusBadge.textContent = 'Connected (Teacher)';
    statusBadge.className = 'badge badge-connected';
  } else {
    statusBadge.textContent = 'Disconnected';
    statusBadge.className = 'badge badge-disconnected';
  }
}

/**
 * Appends formatted message to teacher screen activity log.
 * WHY: Provides visible verification of binary frames leaving the browser.
 */
function logActivity(type: string, detail: string): void {
  const entry = document.createElement('div');
  entry.className = 'log-entry';
  const time = new Date().toLocaleTimeString();
  entry.innerHTML = `<span class="log-time">[${time}]</span> <span class="log-type">${type}</span> <span class="log-info">${detail}</span>`;
  dispatchLog.prepend(entry);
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
    color: formatStrokeColor(currentColorRGB.r, currentColorRGB.g, currentColorRGB.b, currentTool),
    width: currentWidth,
    tool: currentTool,
    points: [pt],
  };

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

  const simplified = processRawPoints(rawPointBuffer, DEFAULT_CONFIG.rdpTolerance);
  // Remove reference point if already sent
  const pointsToSend = simplified.slice(1);
  if (pointsToSend.length === 0) return;

  const payload = encodeDeltaPoints(activeStroke.id, lastSentPoint, pointsToSend);
  const now = Math.round(performance.now() - lectureStartTime);

  client.send(EventType.STROKE_POINTS, now, payload);
  telemetry.recordFrame(EventType.STROKE_POINTS, 9 + payload.length);

  lastSentPoint = pointsToSend[pointsToSend.length - 1];
  rawPointBuffer = [lastSentPoint];
}

/**
 * Starts 100ms batch interval timer for active drawing.
 * WHY: Batching limits network packet frequency to 10Hz, preventing packet flooding.
 */
function startInkBatcher(): void {
  if (inkBatchTimer) return;
  inkBatchTimer = window.setInterval(flushInkBatch, DEFAULT_CONFIG.inkBatchIntervalMs);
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
  const payload = encodeStrokeEnd({ strokeId: activeStroke.id, endX: pt.x, endY: pt.y });
  const now = Math.round(performance.now() - lectureStartTime);

  client.send(EventType.STROKE_END, now, payload);
  telemetry.recordFrame(EventType.STROKE_END, 9 + payload.length);
  logActivity('STROKE', `Dispatched Stroke #${activeStroke.id} (${activeStroke.points.length} pts)`);

  activeStroke = null;
  lastSentPoint = null;
  rawPointBuffer = [];
}

/**
 * Wipes canvas and transmits CLEAR event to all students.
 * WHY: Gives teacher an instant clean slate without changing the current slide.
 */
function clearWhiteboard(): void {
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  const payload = encodeClear({ scope: 0 });
  const now = Math.round(performance.now() - lectureStartTime);

  client.send(EventType.CLEAR, now, payload);
  telemetry.recordFrame(EventType.CLEAR, 9 + payload.length);
  logActivity('CLEAR', 'Cleared current slide ink');
}

/**
 * Renders slide WebP binary to background canvas.
 * WHY: Keeps slide rendering on separate layer underneath interactive pen strokes.
 */
function renderSlideToBackground(webpBytes: Uint8Array): void {
  const blob = new Blob([webpBytes] as unknown as BlobPart[], { type: 'image/webp' });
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
 * Sends slide image chunks paced strictly at 24 kbps.
 * WHY: Pacing prevents bandwidth spikes from blowing past the 64 kbps hard cap.
 */
async function transmitSlideChunks(slide: SlidePage, transferId: number): Promise<void> {
  const chunkSize = 512;
  const chunkDelayMs = Math.round((chunkSize * 8 * 1000) / DEFAULT_CONFIG.slideTrickleRateBps);

  const previewChunks = chunkSlideData(slide.index, SlideQuality.PREVIEW, slide.previewWebP, chunkSize);
  for (const chunk of previewChunks) {
    if (transferId !== activeSlideTransferId) return;
    sendSlideChunk(chunk);
    await new Promise((r) => setTimeout(r, chunkDelayMs));
  }

  const fullChunks = chunkSlideData(slide.index, SlideQuality.FULL, slide.fullWebP, chunkSize);
  for (const chunk of fullChunks) {
    if (transferId !== activeSlideTransferId) return;
    sendSlideChunk(chunk);
    await new Promise((r) => setTimeout(r, chunkDelayMs));
  }
}

/**
 * Switches active slide and triggers progressive transmission.
 * WHY: Students must switch view and receive new slide assets in sequence.
 */
async function activateSlide(index: number): Promise<void> {
  if (index < 0 || index >= slides.length) return;
  currentSlideIndex = index;
  activeSlideTransferId++;
  const currentTransferId = activeSlideTransferId;

  const slide = slides[index];
  renderSlideToBackground(slide.fullWebP);
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);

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
  logActivity('SLIDE_CHANGE', `Switched to slide ${slideText}`);

  await transmitSlideChunks(slide, currentTransferId);
}

/**
 * Handles slide file upload (PNG/JPEG/PDF).
 * WHY: Ingests teacher presentation materials directly without server conversion.
 */
async function onSlideFilesSelected(e: Event): Promise<void> {
  const files = (e.target as HTMLInputElement).files;
  if (!files || files.length === 0) return;

  slides = [];
  logActivity('SLIDE', `Processing ${files.length} presentation file(s)...`);

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (file.type === 'application/pdf') {
      const pdfSlides = await processPdfFile(file);
      slides.push(...pdfSlides);
    } else {
      const imgSlide = await processImageFile(file, slides.length);
      slides.push(imgSlide);
    }
  }

  logActivity('SLIDE', `Loaded ${slides.length} slide pages successfully`);
  activateSlide(0);
}

/**
 * Setup tool buttons (pen colors, highlighter, eraser).
 * WHY: Configures tool properties for vector stroke packet serialization.
 */
function setupToolControls(): void {
  const toolButtons = document.querySelectorAll('.tool-btn');
  toolButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      toolButtons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');

      const tool = btn.getAttribute('data-tool');
      if (tool === 'eraser') {
        currentTool = ToolType.ERASER;
      } else if (tool === 'highlighter') {
        currentTool = ToolType.HIGHLIGHTER;
        currentColorRGB = { r: 245, g: 158, b: 11 };
      } else {
        currentTool = ToolType.PEN;
        const colorStr = btn.getAttribute('data-color') || '0,0,0';
        const [r, g, b] = colorStr.split(',').map(Number);
        currentColorRGB = { r, g, b };
      }
    });
  });

  selectWidth.addEventListener('change', () => {
    currentWidth = parseInt(selectWidth.value, 10);
  });
}

// Attach event listeners
client.onStatus(handleConnectionStatus);
fileSlides.addEventListener('change', onSlideFilesSelected);
btnPrevSlide.addEventListener('click', () => activateSlide(currentSlideIndex - 1));
btnNextSlide.addEventListener('click', () => activateSlide(currentSlideIndex + 1));
btnClearCanvas.addEventListener('click', clearWhiteboard);

inkCanvas.addEventListener('pointerdown', onPointerDown);
inkCanvas.addEventListener('pointermove', onPointerMove);
inkCanvas.addEventListener('pointerup', onPointerUp);
inkCanvas.addEventListener('pointercancel', onPointerUp);

setupToolControls();

// Initialize default blank slide
slideCtx.fillStyle = '#ffffff';
slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
slideCtx.fillStyle = '#64748b';
slideCtx.font = '24px sans-serif';
slideCtx.textAlign = 'center';
slideCtx.fillText('No Slides Loaded — Use "Upload Slides" or Draw Below', slideCanvas.width / 2, slideCanvas.height / 2);

// Telemetry tick interval (twice per second)
setInterval(() => {
  const m = telemetry.tick();
  statInkKbps.textContent = `${m.inkKbps.toFixed(2)} kbps`;
  statSlideKbps.textContent = `${m.slidesKbps.toFixed(2)} kbps`;
  statTotalKbps.textContent = `${m.totalKbps.toFixed(2)} kbps`;
}, 500);

client.connect();
