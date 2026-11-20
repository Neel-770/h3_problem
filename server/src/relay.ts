/**
 * Real-time WebSocket relay for LowCast.
 * Receives teacher binary event frames, stamps server sequence numbers,
 * appends to the store, and fans out to connected student clients.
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
   * Registers a newly connected client.
   */
  public registerClient(ws: WebSocket, role: 'teacher' | 'student'): ClientSession {
    const session: ClientSession = {
      ws,
      role,
      id: Math.random().toString(36).slice(2, 9),
      bytesSent: 0,
    };
    this.clients.add(session);

    console.log(`[Relay] Registered new ${role} (id: ${session.id}, total clients: ${this.clients.size})`);

    ws.on('message', (data: Buffer | ArrayBuffer, isBinary: boolean) => {
      this.handleMessage(session, data, isBinary);
    });

    ws.on('close', () => {
      this.clients.delete(session);
      console.log(`[Relay] Client disconnected (${session.role} ${session.id}, remaining: ${this.clients.size})`);
    });

    ws.on('error', (err) => {
      console.error(`[Relay] WebSocket error on client ${session.id}:`, err);
    });

    return session;
  }

  /**
   * Handles incoming message from client.
   */
  private handleMessage(session: ClientSession, rawData: Buffer | ArrayBuffer, _isBinary: boolean): void {
    const bytes = new Uint8Array(rawData as ArrayBuffer);
    if (bytes.byteLength < 9) {
      console.warn(`[Relay] Ignored malformed message of length ${bytes.byteLength} from ${session.id}`);
      return;
    }

    try {
      const header = unpackHeader(bytes);

      if (header.type === EventType.JOIN) {
        // Handshake packet: byte 9 indicates role (0 = student, 1 = teacher)
        if (bytes.length > 9) {
          session.role = bytes[9] === 1 ? 'teacher' : 'student';
          console.log(`[Relay] Handshake updated role for ${session.id} to ${session.role}`);
        }
        return;
      }

      // If from teacher, stamp sequence number, record, and fan out to students
      if (session.role === 'teacher') {
        const { seq } = this.store.recordAndAssignSequence(bytes);
        console.log(`[Relay] Teacher event ${EventType[header.type]} (#${seq}, ${bytes.byteLength} bytes) -> fanning out`);
        this.fanoutToStudents(bytes);
      } else {
        console.warn(`[Relay] Ignoring non-teacher event dispatch from student ${session.id}`);
      }
    } catch (err) {
      console.error(`[Relay] Error handling message from ${session.id}:`, err);
    }
  }

  /**
   * Fans out binary event frame to all connected students.
   */
  public fanoutToStudents(frame: Uint8Array): void {
    let studentCount = 0;
    for (const client of this.clients) {
      if (client.role === 'student' && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(frame, { binary: true });
        client.bytesSent += frame.byteLength;
        studentCount++;
      }
    }
  }

  /**
   * Broadcasts periodic heartbeat to synchronize clocks.
   */
  public broadcastHeartbeat(): void {
    const elapsedMs = Date.now() - this.lectureStartTime;
    // Heartbeat payload: [serverTime: 4B, playoutTargetTime: 4B]
    const payload = new Uint8Array(8);
    const view = new DataView(payload.buffer);
    view.setUint32(0, elapsedMs, false);
    view.setUint32(4, Math.max(0, elapsedMs - 250), false); // 250ms target playout delay

    const frame = packFrame(EventType.HEARTBEAT, 0, elapsedMs, payload);
    const { seq } = this.store.recordAndAssignSequence(frame);

    for (const client of this.clients) {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(frame, { binary: true });
      }
    }
  }

  public getConnectedCount(): { teachers: number; students: number } {
    let teachers = 0;
    let students = 0;
    for (const c of this.clients) {
      if (c.role === 'teacher') teachers++;
      else students++;
    }
    return { teachers, students };
  }
}
