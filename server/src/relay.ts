/**
 * Real-time WebSocket relay for LowCast.
 * Receives teacher binary frames, stamps sequence numbers,
 * isolates rooms, enforces per-student 64k/32k priority token-bucket pacing,
 * and fans out frames to connected students.
 */
import { WebSocket } from "ws";
import {
  EventType,
  ActiveConfig,
  DEFAULT_CONFIG,
  LOW_BANDWIDTH_32K_CONFIG,
  updateActiveConfig,
  packFrame,
  unpackHeader,
  decodeJoin,
} from "@lowcast/shared";
import { LectureStore } from "./state.js";
import { BandwidthGovernor } from "./governor.js";
import { GeminiRoomAssistant } from "./gemini.js";
import {
  verifySupabaseToken,
  persistRoomState,
  archiveLectureEvent,
  isSupabaseAdminReady,
} from "./supabase.js";

export interface ClientConnectOptions {
  role: "teacher" | "student";
  roomCode: string;
  token?: string;
}

interface ClientSession {
  ws: WebSocket;
  role: "teacher" | "student";
  roomCode: string;
  userId?: string;
  id: string;
  bytesSent: number;
  lastBytesSent: number;
  measuredKbps: number;
  catchupDone: boolean;
  governor?: BandwidthGovernor;
}

export class RelayServer {
  private readonly stores = new Map<string, LectureStore>();
  private readonly clients = new Set<ClientSession>();
  private lectureStartTime = Date.now();
  private lastStatsCalcTime = Date.now();
  private congestedTicks = 0;
  private clearTicks = 0;
  private autoDegraded = false;
  private readonly gemini: GeminiRoomAssistant;

  constructor(defaultStore?: LectureStore) {
    if (defaultStore) {
      this.stores.set("room-101", defaultStore);
    }

    this.gemini = new GeminiRoomAssistant((roomCode, type, frame) => {
      this.fanoutToStudents(roomCode, frame, type);
    });

    // Recalculate real-time per-client bandwidth every 1 second
    setInterval(() => {
      this.calculateThroughput();
    }, 1000);
  }

  private getStore(roomCode: string): LectureStore {
    const key = roomCode || "room-101";
    let store = this.stores.get(key);
    if (!store) {
      store = new LectureStore();
      this.stores.set(key, store);
    }
    return store;
  }

  private attachGovernor(session: ClientSession): void {
    if (session.governor) return;
    session.governor = new BandwidthGovernor(
      ActiveConfig.totalBandwidthCapBps,
      (frame) => {
        if (session.ws.readyState !== WebSocket.OPEN) return false;
        session.ws.send(frame, { binary: true });
        session.bytesSent += frame.byteLength;
        return true;
      },
      () => session.ws.bufferedAmount,
    );
  }

  /**
   * Switches active bandwidth ceiling (64 kbps <-> 32 kbps) across server and all governors.
   */
  public setBandwidthMode(capKbps: 64 | 32): void {
    updateActiveConfig(
      capKbps === 32 ? LOW_BANDWIDTH_32K_CONFIG : DEFAULT_CONFIG,
    );
    for (const client of this.clients) {
      client.governor?.setCapBps(ActiveConfig.totalBandwidthCapBps);
    }
    console.log(
      `[Relay] Bandwidth cap switched to ${ActiveConfig.totalBandwidthCapBps / 1000} kbps`,
    );
  }

  /**
   * Recalculates measured throughput per client session independently on server.
   */
  private calculateThroughput(): void {
    const now = Date.now();
    const elapsedSec = (now - this.lastStatsCalcTime) / 1000;
    if (elapsedSec <= 0) return;

    let anyCongested = false;
    for (const client of this.clients) {
      const deltaBytes = client.bytesSent - client.lastBytesSent;
      client.measuredKbps = Number(
        ((deltaBytes * 8) / (elapsedSec * 1000)).toFixed(2),
      );
      client.lastBytesSent = client.bytesSent;

      if (
        client.role === "student" &&
        (client.ws.bufferedAmount > 24_576 ||
          (client.governor?.getQueuedBytes() ?? 0) > 16_384)
      ) {
        anyCongested = true;
      }
    }

    if (anyCongested) {
      this.congestedTicks++;
      this.clearTicks = 0;
      if (
        !this.autoDegraded &&
        this.congestedTicks >= 3 &&
        ActiveConfig.totalBandwidthCapBps > 32_000
      ) {
        this.autoDegraded = true;
        this.setBandwidthMode(32);
        console.log(
          "[Relay] Auto-degraded to 32 kbps due to sustained student socket congestion",
        );
      }
    } else {
      this.congestedTicks = 0;
      if (this.autoDegraded) {
        this.clearTicks++;
        if (this.clearTicks >= 10) {
          this.autoDegraded = false;
          this.clearTicks = 0;
          this.setBandwidthMode(64);
          console.log(
            "[Relay] Auto-recovered to 64 kbps after congestion cleared",
          );
        }
      }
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
      roomCode: c.roomCode,
      totalBytesSent: c.bytesSent,
      liveKbps: c.measuredKbps,
      queuedBytes: c.governor?.getQueuedBytes() ?? 0,
      droppedFrames: c.governor?.droppedFrames ?? 0,
      status: c.ws.readyState === WebSocket.OPEN ? "connected" : "closed",
    }));

    const maxStudentKbps = clients
      .filter((c) => c.role === "student")
      .reduce((max, c) => Math.max(max, c.liveKbps), 0);

    const capKbps = ActiveConfig.totalBandwidthCapBps / 1000;

    return {
      status: "operational",
      uptimeSec: Math.round((Date.now() - this.lectureStartTime) / 1000),
      totalClients: this.clients.size,
      activeRooms: Array.from(this.stores.keys()),
      supabaseConnected: isSupabaseAdminReady(),
      bandwidthCapKbps: capKbps,
      peakStudentKbps: maxStudentKbps,
      isCompliantUnderCap: maxStudentKbps <= capKbps,
      clients,
    };
  }

  /**
   * Registers a newly connected client, verifies optional Supabase token, and delivers catch-up.
   */
  public registerClient(
    ws: WebSocket,
    opts: ClientConnectOptions,
  ): ClientSession {
    const session: ClientSession = {
      ws,
      role: opts.role,
      roomCode: opts.roomCode || "room-101",
      id: Math.random().toString(36).slice(2, 9),
      bytesSent: 0,
      lastBytesSent: 0,
      measuredKbps: 0,
      catchupDone: false,
    };
    this.clients.add(session);

    if (session.role === "student") {
      this.attachGovernor(session);
      this.deliverCatchup(session);
    }

    // Verify Supabase JWT asynchronously if supplied
    if (opts.token) {
      verifySupabaseToken(opts.token).then((verified) => {
        if (!verified || ws.readyState !== WebSocket.OPEN) return;
        session.userId = verified.id;
        session.role = verified.role;
        if (verified.roomCode && !opts.roomCode) {
          session.roomCode = verified.roomCode;
        }
        if (session.role === "teacher") {
          session.governor?.clear();
          session.governor = undefined;
        } else {
          this.attachGovernor(session);
          if (!session.catchupDone) {
            this.deliverCatchup(session);
          }
        }
      });
    }

    ws.on("message", (data: Buffer | ArrayBuffer, isBinary: boolean) => {
      this.handleMessage(session, data, isBinary);
    });

    ws.on("close", () => {
      session.governor?.clear();
      this.clients.delete(session);
    });

    ws.on("error", (err) => {
      console.error(`[Relay] Socket error on ${session.id}:`, err);
    });

    return session;
  }

  /**
   * Enqueues cached active slide and ink vectors through the student's 64k/32k priority governor.
   * WHY: Live P0 audio automatically preempts P3 catch-up slide chunks under the same hard cap.
   */
  private deliverCatchup(session: ClientSession): void {
    if (session.catchupDone || session.role !== "student") return;
    session.catchupDone = true;
    this.attachGovernor(session);

    const store = this.getStore(session.roomCode);
    const catchupFrames = store.getCatchupFrames();
    for (const frame of catchupFrames) {
      if (frame.byteLength < 9) continue;
      const header = unpackHeader(frame);
      session.governor!.enqueue(header.type, frame);
    }
  }

  /**
   * Handles incoming binary message from a client session.
   */
  private handleMessage(
    session: ClientSession,
    rawData: Buffer | ArrayBuffer,
    _isBinary: boolean,
  ): void {
    const bytes = new Uint8Array(rawData as ArrayBuffer);
    if (bytes.byteLength < 9) return;

    try {
      const header = unpackHeader(bytes);
      if (header.type === EventType.JOIN) {
        this.handleJoinHandshake(session, bytes.subarray(9));
        return;
      }

      if (session.role === "teacher") {
        const store = this.getStore(session.roomCode);
        const { seq } = store.recordAndAssignSequence(bytes);
        this.fanoutToStudents(session.roomCode, bytes, header.type);

        if (header.type === EventType.AUDIO_CHUNK) {
          this.gemini.ingestAudioFrame(
            session.roomCode,
            bytes.subarray(9),
            store,
          );
        } else if (
          header.type === EventType.CLEAR &&
          bytes.length >= 10 &&
          bytes[9] === 1
        ) {
          this.gemini.resetRoom(session.roomCode);
        }

        // Non-blocking Postgres archival for state-changing events (skip high-rate audio/pointer)
        if (
          header.type === EventType.SLIDE_CHANGE ||
          header.type === EventType.CLEAR
        ) {
          const summary = store.getSlideSummary();
          void persistRoomState(
            session.roomCode,
            summary.slideIndex,
            summary.totalSlides,
            ActiveConfig.totalBandwidthCapBps / 1000,
          );
        }
        if (
          header.type !== EventType.AUDIO_CHUNK &&
          header.type !== EventType.POINTER &&
          header.type !== EventType.HEARTBEAT
        ) {
          void archiveLectureEvent(
            session.roomCode,
            seq,
            header.type,
            header.timestamp,
            bytes.subarray(9),
          );
        }
      }
    } catch (err) {
      console.error(`[Relay] Frame processing error from ${session.id}:`, err);
    }
  }

  /**
   * Updates session role and room upon JOIN handshake.
   */
  private handleJoinHandshake(
    session: ClientSession,
    payload: Uint8Array,
  ): void {
    if (payload.byteLength < 3) return;
    const join = decodeJoin(payload);

    // Only allow JOIN to set role if not locked by a verified Supabase token
    if (!session.userId) {
      session.role = join.role;
    }
    if (join.roomCode) {
      session.roomCode = join.roomCode;
    }

    if (session.role === "teacher") {
      session.governor?.clear();
      session.governor = undefined;
    } else if (!session.catchupDone) {
      this.deliverCatchup(session);
    }
  }

  public async askAi(roomCode: string, question: string): Promise<string> {
    const store = this.getStore(roomCode);
    return this.gemini.answerQuestion(roomCode, question, store);
  }

  /**
   * Fans out binary event frame through each student's priority token-bucket governor.
   */
  public fanoutToStudents(
    roomCode: string,
    frame: Uint8Array,
    type: EventType,
  ): void {
    const copy = new Uint8Array(frame);
    for (const client of this.clients) {
      if (
        client.role === "student" &&
        client.roomCode === roomCode &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        this.attachGovernor(client);
        client.governor!.enqueue(type, copy);
      }
    }
  }

  /**
   * Broadcasts periodic heartbeat to synchronize clocks per active room.
   */
  public broadcastHeartbeat(): void {
    const elapsedMs = Date.now() - this.lectureStartTime;
    const payload = new Uint8Array(8);
    const view = new DataView(payload.buffer);
    view.setUint32(0, elapsedMs, false);
    view.setUint32(
      4,
      Math.max(0, elapsedMs - ActiveConfig.playoutBufferMs),
      false,
    );

    // Collect rooms with connected clients
    const activeRooms = new Set<string>();
    for (const client of this.clients) {
      activeRooms.add(client.roomCode);
    }

    for (const roomCode of activeRooms) {
      const store = this.getStore(roomCode);
      const frame = packFrame(EventType.HEARTBEAT, 0, elapsedMs, payload);
      store.recordAndAssignSequence(frame);

      for (const client of this.clients) {
        if (
          client.roomCode !== roomCode ||
          client.ws.readyState !== WebSocket.OPEN
        )
          continue;
        if (client.role === "student") {
          this.attachGovernor(client);
          client.governor!.enqueue(EventType.HEARTBEAT, frame);
        } else {
          client.ws.send(frame, { binary: true });
        }
      }
    }
  }
}
