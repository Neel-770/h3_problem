/**
 * Real-time WebSocket relay for LowCast.
 * Receives teacher binary frames, stamps sequence numbers,
 * isolates rooms, enforces per-student 64k/32k priority token-bucket pacing,
 * manages classroom moderation (mic permissions, floor control, kick/allow),
 * and fans out frames to connected students.
 */
import { WebSocket } from "ws";
import {
  EventType,
  AUDIO_CODEC_SILENT,
  ActiveConfig,
  DEFAULT_CONFIG,
  LOW_BANDWIDTH_32K_CONFIG,
  ModerationAction,
  ParticipantInfo,
  updateActiveConfig,
  packFrame,
  unpackHeader,
  decodeJoin,
  decodeHandRaise,
  decodeModeration,
  decodeStudentAudio,
  encodeStudentAudio,
  encodeRosterUpdate,
  encodeStudentStatus,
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
  name?: string;
  uid?: string;
}

interface ClientSession {
  ws: WebSocket;
  role: "teacher" | "student";
  roomCode: string;
  userId?: string;
  id: string;
  clientKey: string;
  name: string;
  handRaised: boolean;
  admitted: boolean;
  kicked: boolean;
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

    // Recalculate real-time per-client bandwidth and expire stale student speaker locks every 1s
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
  public setBandwidthMode(capKbps: 64 | 32, isAuto = false): void {
    if (!isAuto) {
      this.autoDegraded = false;
      this.congestedTicks = 0;
      this.clearTicks = 0;
    }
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
        client.admitted &&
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
        this.setBandwidthMode(32, true);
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
          this.setBandwidthMode(64, true);
          console.log(
            "[Relay] Auto-recovered to 64 kbps after congestion cleared",
          );
        }
      }
    }

    // Release active student speaker floor if silent/disconnected > 1.8s
    for (const [roomCode, store] of this.stores.entries()) {
      if (store.activeSpeaker && now - store.activeSpeaker.lastVoiceAt > 1800) {
        store.activeSpeaker = null;
        this.broadcastStudentStatuses(roomCode);
        this.sendRosterToTeachers(roomCode);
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
      clientKey: c.clientKey,
      name: c.name,
      role: c.role,
      roomCode: c.roomCode,
      admitted: c.admitted,
      micAllowed:
        c.role === "student"
          ? this.getStore(c.roomCode).isMicAllowed(c.clientKey)
          : true,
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
    const id = Math.random().toString(36).slice(2, 9);
    const session: ClientSession = {
      ws,
      role: opts.role,
      roomCode: opts.roomCode || "room-101",
      id,
      clientKey: opts.uid || id,
      name:
        opts.name?.trim() ||
        (opts.role === "teacher" ? "Host" : `Student-${id.slice(0, 4)}`),
      handRaised: false,
      admitted: opts.role === "teacher",
      kicked: false,
      bytesSent: 0,
      lastBytesSent: 0,
      measuredKbps: 0,
      catchupDone: false,
    };
    this.clients.add(session);

    if (session.role === "student") {
      this.evaluateStudentAccess(session);
    } else {
      this.sendRosterToTeacher(session);
    }

    // Verify Supabase JWT asynchronously if supplied
    if (opts.token) {
      verifySupabaseToken(opts.token).then((verified) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!verified) {
          if (isSupabaseAdminReady()) {
            ws.close(4001, "Invalid authentication token");
          }
          return;
        }
        const prevKey = session.clientKey;
        const prevRoom = session.roomCode;
        session.userId = verified.id;
        session.clientKey = verified.id;
        session.role = verified.role;
        if (verified.roomCode && !opts.roomCode) {
          session.roomCode = verified.roomCode;
        }
        if (session.clientKey !== prevKey || session.roomCode !== prevRoom) {
          session.catchupDone = false;
        }
        if (session.role === "teacher") {
          session.admitted = true;
          session.kicked = false;
          session.governor?.clear();
          session.governor = undefined;
          this.sendRosterToTeacher(session);
        } else {
          this.evaluateStudentAccess(session);
        }
      });
    }

    ws.on("message", (data: Buffer | ArrayBuffer, isBinary: boolean) => {
      this.handleMessage(session, data, isBinary);
    });

    ws.on("close", () => {
      session.governor?.clear();
      this.clients.delete(session);
      const store = this.stores.get(session.roomCode);
      const hasOtherTab = Array.from(this.clients).some(
        (c) =>
          c.roomCode === session.roomCode &&
          c.clientKey === session.clientKey &&
          c.role === session.role,
      );
      if (!hasOtherTab && store?.activeSpeaker?.key === session.clientKey) {
        store.activeSpeaker = null;
        this.broadcastStudentStatuses(session.roomCode);
      }
      if (session.role === "student") {
        this.sendRosterToTeachers(session.roomCode);
      }
    });

    ws.on("error", (err) => {
      console.error(`[Relay] Socket error on ${session.id}:`, err);
    });

    return session;
  }

  private evaluateStudentAccess(session: ClientSession): void {
    if (session.role !== "student") return;
    const store = this.getStore(session.roomCode);

    if (store.isKicked(session.clientKey)) {
      session.kicked = true;
      session.admitted = false;
      session.governor?.clear();
      this.sendStudentStatus(session);
      this.sendRosterToTeachers(session.roomCode);
      setTimeout(() => {
        if (session.ws.readyState === WebSocket.OPEN) {
          session.ws.close(4003, "Removed by host");
        }
      }, 200);
      return;
    }

    session.kicked = false;
    session.admitted = store.isAdmitted(session.clientKey);
    this.attachGovernor(session);
    this.sendStudentStatus(session);

    if (session.admitted && !session.catchupDone) {
      this.deliverCatchup(session);
    }
    this.sendRosterToTeachers(session.roomCode);
  }

  private sendStudentStatus(session: ClientSession): void {
    if (
      session.role !== "student" ||
      session.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const store = this.getStore(session.roomCode);
    const payload = encodeStudentStatus({
      yourId: session.clientKey,
      admitted: session.admitted,
      kicked: session.kicked,
      micAllowed: store.isMicAllowed(session.clientKey),
      allowAllMics: store.allowAllMics,
      handRaised: session.handRaised,
      activeSpeakerId: store.activeSpeaker?.key ?? "",
      activeSpeakerName: store.activeSpeaker?.name ?? "",
    });
    const frame = packFrame(
      EventType.STUDENT_STATUS,
      0,
      Date.now() - this.lectureStartTime,
      payload,
    );
    if (session.governor && session.admitted && !session.kicked) {
      session.governor.enqueue(EventType.STUDENT_STATUS, frame);
    } else {
      session.ws.send(frame, { binary: true });
      session.bytesSent += frame.byteLength;
    }
  }

  private broadcastStudentStatuses(roomCode: string): void {
    for (const client of this.clients) {
      if (
        client.role === "student" &&
        client.roomCode === roomCode &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        this.sendStudentStatus(client);
      }
    }
  }

  private buildRosterFrame(roomCode: string): Uint8Array {
    const store = this.getStore(roomCode);
    const byKey = new Map<string, ParticipantInfo>();

    for (const client of this.clients) {
      if (client.role !== "student" || client.roomCode !== roomCode) continue;
      const prev = byKey.get(client.clientKey);
      byKey.set(client.clientKey, {
        id: client.clientKey,
        name: client.name,
        micAllowed: store.isMicAllowed(client.clientKey),
        handRaised: Boolean(prev?.handRaised || client.handRaised),
        admitted: Boolean(prev?.admitted || client.admitted),
        speaking: store.activeSpeaker?.key === client.clientKey,
        kicked: Boolean(prev?.kicked || client.kicked),
      });
    }

    for (const [kickedKey, kickedName] of store.kickedUsers.entries()) {
      if (!byKey.has(kickedKey)) {
        byKey.set(kickedKey, {
          id: kickedKey,
          name: kickedName,
          micAllowed: false,
          handRaised: false,
          admitted: false,
          speaking: false,
          kicked: true,
        });
      }
    }

    const payload = encodeRosterUpdate({
      allowAllMics: store.allowAllMics,
      requireApproval: store.requireApproval,
      activeSpeakerId: store.activeSpeaker?.key ?? "",
      participants: Array.from(byKey.values()),
    });

    return packFrame(
      EventType.ROSTER_UPDATE,
      0,
      Date.now() - this.lectureStartTime,
      payload,
    );
  }

  private sendRosterToTeacher(session: ClientSession): void {
    if (
      session.role !== "teacher" ||
      session.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const frame = this.buildRosterFrame(session.roomCode);
    session.ws.send(frame, { binary: true });
    session.bytesSent += frame.byteLength;
  }

  private sendRosterToTeachers(roomCode: string): void {
    const frame = this.buildRosterFrame(roomCode);
    for (const client of this.clients) {
      if (
        client.role === "teacher" &&
        client.roomCode === roomCode &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        client.ws.send(frame, { binary: true });
        client.bytesSent += frame.byteLength;
      }
    }
  }

  /**
   * Enqueues cached active slide and ink vectors through the student's 64k/32k priority governor.
   * WHY: Live P0 audio automatically preempts P3 catch-up slide chunks under the same hard cap.
   */
  private deliverCatchup(session: ClientSession): void {
    if (session.catchupDone || session.role !== "student" || !session.admitted)
      return;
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

      if (session.role === "student") {
        this.handleStudentMessage(
          session,
          header.type,
          header.timestamp,
          bytes.subarray(9),
        );
        return;
      }

      if (session.role === "teacher") {
        if (header.type === EventType.MODERATION) {
          this.handleModerationCommand(session, bytes.subarray(9));
          return;
        }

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

  private handleStudentMessage(
    session: ClientSession,
    type: EventType,
    timestamp: number,
    payload: Uint8Array,
  ): void {
    if (!session.admitted || session.kicked) return;
    const store = this.getStore(session.roomCode);

    if (type === EventType.HAND_RAISE) {
      const hr = decodeHandRaise(payload);
      session.handRaised = hr.raised;
      this.sendStudentStatus(session);
      this.sendRosterToTeachers(session.roomCode);
      return;
    }

    if (type === EventType.STUDENT_AUDIO) {
      if (!store.isMicAllowed(session.clientKey)) return;

      const audio = decodeStudentAudio(payload);
      const now = Date.now();

      if (audio.codecId === AUDIO_CODEC_SILENT || audio.data.byteLength === 0) {
        if (
          store.activeSpeaker?.key === session.clientKey &&
          now - store.activeSpeaker.lastVoiceAt > 1200
        ) {
          store.activeSpeaker = null;
          this.broadcastStudentStatuses(session.roomCode);
          this.sendRosterToTeachers(session.roomCode);
        }
        return;
      }

      // Enforce 1 active student speaker at a time so total downlink stays strictly <= 64 kbps
      if (
        store.activeSpeaker &&
        store.activeSpeaker.key !== session.clientKey &&
        now - store.activeSpeaker.lastVoiceAt <= 1500
      ) {
        return;
      }

      const speakerChanged = store.activeSpeaker?.key !== session.clientKey;
      store.activeSpeaker = {
        key: session.clientKey,
        name: session.name,
        lastVoiceAt: now,
      };
      if (speakerChanged) {
        this.broadcastStudentStatuses(session.roomCode);
        this.sendRosterToTeachers(session.roomCode);
      }

      const verifiedPayload = encodeStudentAudio({
        codecId: audio.codecId,
        durationMs: audio.durationMs,
        speakerId: session.clientKey,
        data: audio.data,
      });
      const outFrame = packFrame(
        EventType.STUDENT_AUDIO,
        0,
        timestamp,
        verifiedPayload,
      );

      // Send to teacher(s) and other admitted students in the room
      for (const client of this.clients) {
        if (
          client.roomCode !== session.roomCode ||
          client.ws.readyState !== WebSocket.OPEN
        ) {
          continue;
        }
        if (client.role === "teacher") {
          client.ws.send(outFrame, { binary: true });
          client.bytesSent += outFrame.byteLength;
        } else if (client !== session && client.admitted && !client.kicked) {
          this.attachGovernor(client);
          client.governor!.enqueue(
            EventType.STUDENT_AUDIO,
            new Uint8Array(outFrame),
          );
        }
      }
    }
  }

  private handleModerationCommand(
    session: ClientSession,
    payload: Uint8Array,
  ): void {
    const cmd = decodeModeration(payload);
    const store = this.getStore(session.roomCode);

    switch (cmd.action) {
      case ModerationAction.ALLOW_MIC_ONE: {
        store.setMicAllowed(cmd.targetId, cmd.enabled);
        for (const client of this.clients) {
          if (
            client.role === "student" &&
            client.roomCode === session.roomCode &&
            client.clientKey === cmd.targetId
          ) {
            if (cmd.enabled) client.handRaised = false;
            this.sendStudentStatus(client);
          }
        }
        this.sendRosterToTeachers(session.roomCode);
        break;
      }
      case ModerationAction.ALLOW_MIC_ALL: {
        store.allowAllMics = cmd.enabled;
        if (
          !cmd.enabled &&
          store.activeSpeaker &&
          !store.isMicAllowed(store.activeSpeaker.key)
        ) {
          store.activeSpeaker = null;
        }
        this.broadcastStudentStatuses(session.roomCode);
        this.sendRosterToTeachers(session.roomCode);
        break;
      }
      case ModerationAction.KICK_STUDENT: {
        let targetName = cmd.targetId;
        for (const client of this.clients) {
          if (
            client.role === "student" &&
            client.roomCode === session.roomCode &&
            client.clientKey === cmd.targetId
          ) {
            targetName = client.name;
            break;
          }
        }
        store.kickUser(cmd.targetId, targetName);
        for (const client of this.clients) {
          if (
            client.role === "student" &&
            client.roomCode === session.roomCode &&
            client.clientKey === cmd.targetId
          ) {
            client.kicked = true;
            client.admitted = false;
            client.governor?.clear();
            this.sendStudentStatus(client);
            setTimeout(() => {
              if (client.ws.readyState === WebSocket.OPEN) {
                client.ws.close(4003, "Removed by host");
              }
            }, 150);
          }
        }
        this.broadcastStudentStatuses(session.roomCode);
        this.sendRosterToTeachers(session.roomCode);
        break;
      }
      case ModerationAction.ALLOW_STUDENT: {
        store.allowUser(cmd.targetId);
        for (const client of this.clients) {
          if (
            client.role === "student" &&
            client.roomCode === session.roomCode &&
            client.clientKey === cmd.targetId
          ) {
            client.kicked = false;
            client.admitted = true;
            this.attachGovernor(client);
            this.sendStudentStatus(client);
            if (!client.catchupDone) {
              this.deliverCatchup(client);
            }
          }
        }
        this.sendRosterToTeachers(session.roomCode);
        break;
      }
      case ModerationAction.SET_ADMISSION_MODE: {
        store.requireApproval = cmd.enabled;
        if (cmd.enabled) {
          for (const client of this.clients) {
            if (
              client.role === "student" &&
              client.roomCode === session.roomCode &&
              client.admitted &&
              !client.kicked
            ) {
              store.allowUser(client.clientKey);
            }
          }
        }
        this.sendRosterToTeachers(session.roomCode);
        break;
      }
    }
  }

  /**
   * Updates session role, room, and display identity upon JOIN handshake.
   */
  private handleJoinHandshake(
    session: ClientSession,
    payload: Uint8Array,
  ): void {
    if (payload.byteLength < 3) return;
    const join = decodeJoin(payload);

    const prevRoom = session.roomCode;
    const prevKey = session.clientKey;

    // Only allow JOIN to set role if not locked by a verified Supabase token
    if (!session.userId) {
      session.role = join.role;
      if (join.clientId) {
        session.clientKey = join.clientId;
      }
    }
    if (join.roomCode) {
      session.roomCode = join.roomCode;
    }
    if (join.displayName) {
      session.name = join.displayName;
    }
    if (session.roomCode !== prevRoom || session.clientKey !== prevKey) {
      session.catchupDone = false;
    }

    if (session.role === "teacher") {
      session.admitted = true;
      session.kicked = false;
      session.governor?.clear();
      session.governor = undefined;
      this.sendRosterToTeacher(session);
    } else {
      this.evaluateStudentAccess(session);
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
        client.admitted &&
        !client.kicked &&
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
          if (!client.admitted || client.kicked) continue;
          this.attachGovernor(client);
          client.governor!.enqueue(EventType.HEARTBEAT, frame);
        } else {
          client.ws.send(frame, { binary: true });
        }
      }
    }
  }
}
