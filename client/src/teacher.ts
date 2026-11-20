/**
 * LowCast Teacher Workspace Controller.
 * Manages slide upload, audio capture, ink canvas, and event dispatch.
 */
import { EventType, encodeStringPayload, encodePointerPayload } from '@lowcast/shared';
import { NetworkClient } from './network.js';

const statusBadge = document.getElementById('conn-status') as HTMLSpanElement;
const framesSentEl = document.getElementById('frames-sent') as HTMLSpanElement;
const bytesSentEl = document.getElementById('bytes-sent') as HTMLSpanElement;
const dispatchLog = document.getElementById('dispatch-log') as HTMLDivElement;
const btnSendTest = document.getElementById('btn-send-test') as HTMLButtonElement;
const btnSendPointer = document.getElementById('btn-send-pointer') as HTMLButtonElement;
const btnClearLog = document.getElementById('btn-clear-log') as HTMLButtonElement;
const canvas = document.getElementById('teacher-canvas') as HTMLCanvasElement;

const startTime = performance.now();
let framesSent = 0;
let totalBytesSent = 0;
let testSlideCounter = 1;

const client = new NetworkClient('teacher');

client.onStatus((connected) => {
  if (connected) {
    statusBadge.textContent = 'Connected (Teacher)';
    statusBadge.className = 'badge badge-connected';
  } else {
    statusBadge.textContent = 'Disconnected';
    statusBadge.className = 'badge badge-disconnected';
  }
});

function logDispatch(type: string, info: string): void {
  const entry = document.createElement('div');
  entry.className = 'log-entry';
  const time = new Date().toLocaleTimeString();
  entry.innerHTML = `
    <span class="log-time">[${time}]</span>
    <span class="log-type">${type}</span>
    <span class="log-info">${info}</span>
  `;
  dispatchLog.prepend(entry);
}

function updateStats(byteCount: number): void {
  framesSent++;
  totalBytesSent += byteCount;
  framesSentEl.textContent = framesSent.toString();
  bytesSentEl.textContent = `${totalBytesSent} B`;
}

// Button handler: Send test SLIDE_CHANGE event
btnSendTest.addEventListener('click', () => {
  const elapsedMs = Math.round(performance.now() - startTime);
  const slideTitle = `Slide #${testSlideCounter}: Introduction to Distributed Systems`;
  testSlideCounter++;

  // Encode SLIDE_CHANGE payload:
  // [slideIndex: 2B, totalSlides: 2B, idLen: 1B, id: string]
  const titleBytes = encodeStringPayload(slideTitle);
  const payload = new Uint8Array(5 + titleBytes.length);
  const view = new DataView(payload.buffer);
  view.setUint16(0, testSlideCounter - 1, false);
  view.setUint16(2, 10, false);
  view.setUint8(4, titleBytes.length);
  payload.set(titleBytes, 5);

  const ok = client.send(EventType.SLIDE_CHANGE, elapsedMs, payload);
  if (ok) {
    const frameSize = 9 + payload.length;
    updateStats(frameSize);
    logDispatch('SLIDE_CHANGE', `Dispatched "${slideTitle}" (${frameSize} bytes total, ${payload.length}B payload)`);
  }
});

// Button handler: Send test POINTER pulse event
btnSendPointer.addEventListener('click', () => {
  const elapsedMs = Math.round(performance.now() - startTime);
  const x = Math.round(Math.random() * 65535);
  const y = Math.round(Math.random() * 65535);

  const payload = encodePointerPayload(true, x, y);
  const ok = client.send(EventType.POINTER, elapsedMs, payload);
  if (ok) {
    const frameSize = 9 + payload.length;
    updateStats(frameSize);
    logDispatch('POINTER', `Dispatched Pointer at (${x}, ${y}) [${frameSize} bytes]`);
  }
});

btnClearLog.addEventListener('click', () => {
  dispatchLog.innerHTML = '';
});

// Canvas placeholder setup
if (canvas) {
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#64748b';
    ctx.font = '24px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Teacher Canvas Area — Ready for Phase 2 Vector Ink Capture', canvas.width / 2, canvas.height / 2);
  }
}

// Connect immediately
client.connect();
