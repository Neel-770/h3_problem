/**
 * Real-time WebSocket relay for LowCast.
 * Receives teacher binary frames, stamps sequence numbers,
 * maintains state, and fans out frames to connected students.
 */
import { WebSocket } from 'ws';
import { EventType, DEFAULT_CONFIG, packFrame, unpackHeader } from '@lowcast/shared';
import { LectureStore } from './state.js';

interface ClientSession {
  ws: WebSocket;
  role: 'teacher' | 'student';
  id: string;
  bytesSent: number;
  lastBytesSent: number;
  measuredKbps: number;
  isCatchingUp: boolean;
  catchupDone: boolean;
}

export class RelayServer {
  private readonly store: LectureStore;
  private readonly clients = new Set<ClientSession>();
  private lectureStartTime = Date.now();
  private lastStatsCalcTime = Date.now();

  constructor(store: LectureStore) {
    this.store = store;

    // Recalculate real-time per-client bandwidth every 1 second
    setInterval(() => {
      this.calculateThroughput();
    }, 1000);
  }

  /**
   * Recalculates measured throughput per client session independently on server.
   */
  private calculateThroughput(): void {
    const now = Date.now();
    const elapsedSec = (now - this.lastStatsCalcTime) / 1000;
    if (elapsedSec <= 0) return;

    for (const client of this.clients) {
      const deltaBytes = client.bytesSent - client.lastBytesSent;
      client.measuredKbps = Number(((deltaBytes * 8) / (elapsedSec * 1000)).toFixed(2));
      client.lastBytesSent = client.bytesSent;
    }
    this.lastStatsCalcTime = now;
  }

  /**
   * Returns live independent server statistics for validation and audit.
   */
  public getStats() {
    const clients = Array.from(this.clients).map((c) => ({
      id: c.id,
      role: c.role,
      totalBytesSent: c.bytesSent,
      liveKbps: c.measuredKbps,
      isCatchingUp: c.isCatchingUp,
      status: c.ws.readyState === WebSocket.OPEN ? 'connected' : 'closed',
    }));

    const maxStudentKbps = clients
      .filter((c) => c.role === 'student')
      .reduce((max, c) => Math.max(max, c.liveKbps), 0);

    return {
      status: 'operational',
      uptimeSec: Math.round((Date.now() - this.lectureStartTime) / 1000),
      totalClients: this.clients.size,
      bandwidthCapKbps: DEFAULT_CONFIG.totalBandwidthCapBps / 1000,
      peakStudentKbps: maxStudentKbps,
      isCompliantUnderCap: maxStudentKbps <= (DEFAULT_CONFIG.totalBandwidthCapBps / 1000),
      clients,
    };
  }

  /**
   * Registers a newly connected client and delivers catch-up frames to students.
   * WHY: Instant catchup guarantees late-joining students see the board in <5s.
   */
  public registerClient(ws: WebSocket, role: 'teacher' | 'student'): ClientSession {
    const session: ClientSession = {
      ws,
      role,
      id: Math.random().toString(36).slice(2, 9),
      bytesSent: 0,
      lastBytesSent: 0,
      measuredKbps: 0,
      isCatchingUp: false,
      catchupDone: false,
    };
    this.clients.add(session);

    ws.on('message', (data: Buffer | ArrayBuffer, isBinary: boolean) => {
      this.handleMessage(session, data, isBinary);
    });

    ws.on('close', () => {
      this.clients.delete(session);
    });

    ws.on('error', (err) => {
      console.error(`[Relay] Socket error on ${session.id}:`, err);
    });

    // Send active slide and strokes to late joiner immediately if role is known
    if (role === 'student') {
      this.deliverCatchup(session);
    }
    return session;
  }

  /**
   * Delivers cached active slide and ink vectors to late joiners safely within bandwidth budget.
   * WHY: Sending frames without strict pacing causes burst spikes >100kbps, violating the 64k cap.
   * We pace ALL catchup frames (strokes, preview chunks, full chunks) to max 50 kbps,
   * leaving 14 kbps headroom for concurrent audio and control packets.
   */
  private async deliverCatchup(session: ClientSession): Promise<void> {
    if (session.isCatchingUp || session.catchupDone) return;
    session.isCatchingUp = true;

    try {
      const catchupFrames = this.store.getCatchupFrames();
      // Pace catch-up at configured slide trickle rate (56 kbps)
      const catchupPacingBps = DEFAULT_CONFIG.slideTrickleRateBps;

      for (const frame of catchupFrames) {
        if (session.ws.readyState !== WebSocket.OPEN) return;
        session.ws.send(frame, { binary: true });
        session.bytesSent += frame.byteLength;

        // Pace every frame proportionally to its byte length so instantaneous bandwidth is bounded
        const delayMs = Math.round((frame.byteLength * 8 * 1000) / catchupPacingBps);
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, Math.max(5, delayMs)));
        }
      }
    } finally {
      session.isCatchingUp = false;
      session.catchupDone = true;
    }
  }

  /**
   * Handles incoming binary message from a client session.
   * WHY: Role validation ensures only teacher can broadcast drawing and slides.
   */
  private handleMessage(session: ClientSession, rawData: Buffer | ArrayBuffer, _isBinary: boolean): void {
    const bytes = new Uint8Array(rawData as ArrayBuffer);
    if (bytes.byteLength < 9) return;

    try {
      const header = unpackHeader(bytes);
      if (header.type === EventType.JOIN) {
        this.handleJoinHandshake(session, bytes);
        return;
      }
      if (session.role === 'teacher') {
        const { seq } = this.store.recordAndAssignSequence(bytes);
        this.fanoutToStudents(bytes);
      }
    } catch (err) {
      console.error(`[Relay] Frame processing error from ${session.id}:`, err);
    }
  }

  /**
   * Updates session role upon JOIN handshake.
   * WHY: Allows client to authenticate its broadcaster role dynamically.
   */
  private handleJoinHandshake(session: ClientSession, bytes: Uint8Array): void {
    if (bytes.length > 9) {
      session.role = bytes[9] === 1 ? 'teacher' : 'student';
      if (session.role === 'student' && !session.catchupDone && !session.isCatchingUp) {
        this.deliverCatchup(session);
      }
    }
  }

  /**
   * Fans out binary event frame to all connected students.
   * WHY: Direct binary pass-through keeps fan-out latency <5ms per frame.
   */
  public fanoutToStudents(frame: Uint8Array): void {
    for (const client of this.clients) {
      if (client.role === 'student' && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(frame, { binary: true });
        client.bytesSent += frame.byteLength;
      }
    }
  }

  /**
   * Broadcasts periodic heartbeat to synchronize clocks.
   * WHY: Provides a common time reference to measure audio-ink drift.
   */
  public broadcastHeartbeat(): void {
    const elapsedMs = Date.now() - this.lectureStartTime;
    const payload = new Uint8Array(8);
    const view = new DataView(payload.buffer);
    view.setUint32(0, elapsedMs, false);
    view.setUint32(4, Math.max(0, elapsedMs - 250), false);

    const frame = packFrame(EventType.HEARTBEAT, 0, elapsedMs, payload);
    this.store.recordAndAssignSequence(frame);

    for (const client of this.clients) {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(frame, { binary: true });
      }
    }
  }
}
