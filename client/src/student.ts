/**
 * LowCast Student Viewer Controller.
 * Manages event receiving, audio-clock synchronization,
 * canvas rendering, and real-time telemetry HUD.
 */
import {
  EventType,
  EventHeader,
  decodeStringPayload,
  decodePointerPayload,
  decodeHeartbeatPayload,
} from '@lowcast/shared';
import { NetworkClient } from './network.js';
import { TelemetryTracker } from './telemetry.js';

// DOM elements
const statusBadge = document.getElementById('conn-status') as HTMLSpanElement;
const studentEventLog = document.getElementById('student-event-log') as HTMLDivElement;
const btnClearLog = document.getElementById('btn-clear-log') as HTMLButtonElement;
const canvas = document.getElementById('student-canvas') as HTMLCanvasElement;

// Telemetry DOM elements
const statTotalKbps = document.getElementById('stat-total-kbps') as HTMLSpanElement;
const statAudioKbps = document.getElementById('stat-audio-kbps') as HTMLSpanElement;
const statInkKbps = document.getElementById('stat-ink-kbps') as HTMLSpanElement;
const statSlidesKbps = document.getElementById('stat-slides-kbps') as HTMLSpanElement;
const statControlKbps = document.getElementById('stat-control-kbps') as HTMLSpanElement;
const statDriftMs = document.getElementById('stat-drift-ms') as HTMLSpanElement;
const statBufferMs = document.getElementById('stat-buffer-ms') as HTMLSpanElement;
const statLoss = document.getElementById('stat-loss') as HTMLSpanElement;

const telemetry = new TelemetryTracker();
const client = new NetworkClient('student');
const studentStartTime = performance.now();

// Connection status handler
client.onStatus((connected) => {
  if (connected) {
    statusBadge.textContent = 'Connected (Student)';
    statusBadge.className = 'badge badge-connected';
  } else {
    statusBadge.textContent = 'Disconnected';
    statusBadge.className = 'badge badge-disconnected';
    telemetry.incrementReconnect();
  }
});

// Periodic telemetry UI refresh (twice per second)
setInterval(() => {
  const m = telemetry.tick();
  statTotalKbps.textContent = `${m.totalKbps.toFixed(2)} kbps`;
  statAudioKbps.textContent = `${m.audioKbps.toFixed(2)} kbps`;
  statInkKbps.textContent = `${m.inkKbps.toFixed(2)} kbps`;
  statSlidesKbps.textContent = `${m.slidesKbps.toFixed(2)} kbps`;
  statControlKbps.textContent = `${m.controlKbps.toFixed(2)} kbps`;
  statDriftMs.textContent = `${m.driftMs} ms`;
  statBufferMs.textContent = `${m.bufferLevelMs} ms`;
  statLoss.textContent = `${m.packetLossPercent.toFixed(1)}%`;

  // Color warning if total approaches 64 kbps cap
  if (m.totalKbps > 60) {
    statTotalKbps.style.color = 'var(--accent-red)';
  } else if (m.totalKbps > 50) {
    statTotalKbps.style.color = 'var(--accent-amber)';
  } else {
    statTotalKbps.style.color = 'var(--accent-cyan)';
  }
}, 500);

function logStudentEvent(header: EventHeader, info: string): void {
  const entry = document.createElement('div');
  entry.className = 'log-entry';
  const typeName = EventType[header.type] || `UNKNOWN(0x${header.type.toString(16)})`;
  entry.innerHTML = `
    <span class="log-time">[Seq #${header.seq} | T+${header.timestamp}ms]</span>
    <span class="log-type">${typeName}</span>
    <span class="log-info">${info}</span>
  `;
  studentEventLog.prepend(entry);
}

// Canvas rendering helper
function renderCanvasStatus(title: string, subtitle: string): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = '#1e293b';
  ctx.font = 'bold 28px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(title, canvas.width / 2, canvas.height / 2 - 20);

  ctx.fillStyle = '#64748b';
  ctx.font = '18px sans-serif';
  ctx.fillText(subtitle, canvas.width / 2, canvas.height / 2 + 25);
}

// Initial canvas draw
renderCanvasStatus('LowCast Presentation Stage', 'Awaiting live lecture stream from teacher...');

// Event frame receiver
client.onFrame((header, payload, rawFrame) => {
  telemetry.recordFrame(header.type, rawFrame.byteLength, header.seq);

  switch (header.type) {
    case EventType.SLIDE_CHANGE: {
      if (payload.byteLength >= 5) {
        const view = new DataView(payload.buffer, payload.byteOffset);
        const slideIdx = view.getUint16(0, false);
        const totalSlides = view.getUint16(2, false);
        const idLen = view.getUint8(4);
        const title = decodeStringPayload(payload.subarray(5, 5 + idLen));

        logStudentEvent(header, `Slide changed to ${slideIdx + 1}/${totalSlides}: "${title}"`);
        renderCanvasStatus(`Slide ${slideIdx + 1}: ${title}`, `Synchronized via event sequence #${header.seq}`);
      }
      break;
    }

    case EventType.POINTER: {
      const { visible, x, y } = decodePointerPayload(payload);
      logStudentEvent(header, `Pointer ${visible ? 'Visible' : 'Hidden'} at (${x}, ${y})`);

      // Render laser dot on canvas
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const px = (x / 65535) * canvas.width;
          const py = (y / 65535) * canvas.height;
          ctx.beginPath();
          ctx.arc(px, py, 6, 0, Math.PI * 2);
          ctx.fillStyle = '#ef4444';
          ctx.fill();
        }
      }
      break;
    }

    case EventType.HEARTBEAT: {
      const { serverTime } = decodeHeartbeatPayload(payload);
      const studentElapsed = Math.round(performance.now() - studentStartTime);
      const calculatedDrift = Math.abs(studentElapsed - serverTime);
      telemetry.recordDrift(calculatedDrift);
      // Suppress logging heartbeats to avoid cluttering event feed
      break;
    }

    default:
      logStudentEvent(header, `Received payload of ${payload.byteLength} bytes`);
      break;
  }
});

btnClearLog.addEventListener('click', () => {
  studentEventLog.innerHTML = '';
});

// Connect immediately
client.connect();
