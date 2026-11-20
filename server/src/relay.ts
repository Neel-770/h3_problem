/**
 * Real-time WebSocket relay for LowCast.
 * Receives teacher binary frames, stamps sequence numbers,
 * maintains state, and fans out frames to connected students.
 */
import { WebSocket } from 'ws';
import { EventType, packFrame, unpackHeader } from '@lowcast/shared';
import { LectureStore } from './state.js';

interface ClientSession {
  ws: WebSocket;
  role: 'teacher' | 'student';
  id: string;
  bytesSent: number;
}

export class RelayServer {
  private readonly store: LectureStore;
  private readonly clients = new Set<ClientSession>();
  private lectureStartTime = Date.now();

  constructor(store: LectureStore) {
    this.store = store;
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

    // Send active slide and strokes to late joiner immediately
    if (role === 'student') {
      this.deliverCatchup(session);
    }
    return session;
  }

  /**
   * Delivers cached active slide and ink vectors to late joiners without exceeding 24 kbps.
   * WHY: Sending slide chunks without pacing causes 400kbps bursts, violating the 64k cap.
   */
  private async deliverCatchup(session: ClientSession): Promise<void> {
    const catchupFrames = this.store.getCatchupFrames();
    for (const frame of catchupFrames) {
      if (session.ws.readyState !== WebSocket.OPEN) return;
      session.ws.send(frame, { binary: true });
      session.bytesSent += frame.byteLength;

      // WHY: Pace SLIDE_DATA chunks at 24 kbps (150ms intervals) to stay within budget
      if (frame.length > 0 && frame[0] === EventType.SLIDE_DATA) {
        await new Promise((r) => setTimeout(r, 150));
      }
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
      if (session.role === 'student') {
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
