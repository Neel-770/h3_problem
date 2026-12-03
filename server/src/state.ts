/**
 * Rolling state and in-memory event-sourcing log for LowCast.
 * Tracks sequence numbers, active slide assets, and builds
 * catch-up snapshots for late-joining students.
 */
import {
  EventType,
  EventHeader,
  ActiveConfig,
  unpackHeader,
  decodeSlideChange,
  decodeSlideData,
  decodeClear,
} from "@lowcast/shared";

export interface LectureState {
  currentSlideIndex: number;
  totalSlides: number;
  currentSlideId: string;
  lastSlideChangeFrame: Uint8Array | null;
  slideStrokes: Map<number, Map<number, Uint8Array[]>>; // slideIndex -> strokeId -> frames
  slideChunks: Map<number, Map<string, Uint8Array>>; // slideIndex -> chunkKey -> frame
  recentAudioFrames: Uint8Array[];
  lastAiRecapFrame: Uint8Array | null;
}

export interface ActiveSpeakerInfo {
  key: string;
  name: string;
  lastVoiceAt: number;
}

export class LectureStore {
  private nextSeq: number = 1;
  private readonly eventLog: Uint8Array[] = [];
  public allowAllMics = false;
  public requireApproval = false;
  public readonly kickedUsers = new Map<string, string>(); // clientKey -> displayName
  public readonly admittedUsers = new Set<string>();
  public readonly micAllowedUsers = new Set<string>();
  public activeSpeaker: ActiveSpeakerInfo | null = null;

  private readonly state: LectureState = {
    currentSlideIndex: 0,
    totalSlides: 1,
    currentSlideId: "slide-0",
    lastSlideChangeFrame: null,
    slideStrokes: new Map(),
    slideChunks: new Map(),
    recentAudioFrames: [],
    lastAiRecapFrame: null,
  };

  /**
   * Assigns sequential ID and appends frame to event log.
   * WHY: Central sequence stamping guarantees monotonic ordering across all peers.
   */
  public recordAndAssignSequence(frame: Uint8Array): {
    seq: number;
    header: EventHeader;
  } {
    const header = unpackHeader(frame);
    const assignedSeq = this.nextSeq++;

    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    view.setUint32(1, assignedSeq, false);
    header.seq = assignedSeq;

    this.updateRollingState(header.type, frame);

    // Keep persistent eventLog bounded and exclude high-rate ephemeral frames to prevent OOM at scale
    if (
      header.type !== EventType.AUDIO_CHUNK &&
      header.type !== EventType.STUDENT_AUDIO &&
      header.type !== EventType.HEARTBEAT &&
      header.type !== EventType.POINTER
    ) {
      this.eventLog.push(new Uint8Array(frame));
      if (this.eventLog.length > 4000) {
        this.eventLog.shift();
      }
    }
    return { seq: assignedSeq, header };
  }

  public isKicked(clientKey: string): boolean {
    return this.kickedUsers.has(clientKey);
  }

  public kickUser(clientKey: string, name: string): void {
    this.kickedUsers.set(clientKey, name);
    this.admittedUsers.delete(clientKey);
    this.micAllowedUsers.delete(clientKey);
    if (this.activeSpeaker?.key === clientKey) {
      this.activeSpeaker = null;
    }
  }

  public allowUser(clientKey: string): void {
    this.kickedUsers.delete(clientKey);
    this.admittedUsers.add(clientKey);
  }

  public isAdmitted(clientKey: string): boolean {
    if (this.kickedUsers.has(clientKey)) return false;
    if (!this.requireApproval) return true;
    return this.admittedUsers.has(clientKey);
  }

  public isMicAllowed(clientKey: string): boolean {
    return this.allowAllMics || this.micAllowedUsers.has(clientKey);
  }

  public setMicAllowed(clientKey: string, allowed: boolean): void {
    if (allowed) {
      this.micAllowedUsers.add(clientKey);
    } else {
      this.micAllowedUsers.delete(clientKey);
      if (this.activeSpeaker?.key === clientKey && !this.allowAllMics) {
        this.activeSpeaker = null;
      }
    }
  }

  /**
   * Updates in-memory rolling state based on event type.
   * WHY: Enables O(1) state reconstruction for late joiners without replaying from t=0.
   */
  private updateRollingState(type: EventType, frame: Uint8Array): void {
    const payload = frame.subarray(9);
    switch (type) {
      case EventType.SLIDE_CHANGE:
        this.handleSlideChange(payload, frame);
        break;
      case EventType.SLIDE_DATA:
        this.handleSlideData(payload, frame);
        break;
      case EventType.STROKE_START:
        this.handleStrokeStart(payload, frame);
        break;
      case EventType.STROKE_POINTS:
      case EventType.STROKE_END:
        this.handleStrokeAppend(payload, frame);
        break;
      case EventType.AUDIO_CHUNK: {
        const maxFrames = Math.max(
          10,
          Math.ceil(
            (ActiveConfig.lateJoinAudioHistorySec * 1000) /
              Math.max(20, ActiveConfig.audioChunkDurationMs),
          ),
        );
        this.state.recentAudioFrames.push(new Uint8Array(frame));
        if (this.state.recentAudioFrames.length > maxFrames) {
          this.state.recentAudioFrames.shift();
        }
        break;
      }
      case EventType.AI_RECAP:
        this.state.lastAiRecapFrame = new Uint8Array(frame);
        break;
      case EventType.CLEAR: {
        const c = decodeClear(payload);
        if (c.scope === 1) {
          // Reset entire lecture presentation state and all ink
          this.state.slideStrokes.clear();
          this.state.slideChunks.clear();
          this.state.recentAudioFrames = [];
          this.state.lastAiRecapFrame = null;
          this.state.lastSlideChangeFrame = null;
          this.state.totalSlides = 1;
          this.state.currentSlideIndex = 0;
        } else {
          this.state.slideStrokes.delete(this.state.currentSlideIndex);
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * Caches current slide metadata and updates active slide index.
   * WHY: Keeps slide tracking aligned so strokes associate with correct slide.
   */
  private handleSlideChange(payload: Uint8Array, frame: Uint8Array): void {
    const sc = decodeSlideChange(payload);
    this.state.currentSlideIndex = sc.slideIndex;
    this.state.totalSlides = sc.totalSlides;
    this.state.currentSlideId = sc.slideId;
    this.state.lastSlideChangeFrame = new Uint8Array(frame);
  }

  /**
   * Stores slide image chunk in memory.
   * WHY: Allows newly joined students to fetch current slide graphics immediately.
   */
  private handleSlideData(payload: Uint8Array, frame: Uint8Array): void {
    const sd = decodeSlideData(payload);
    if (!this.state.slideChunks.has(sd.slideIndex)) {
      this.state.slideChunks.set(sd.slideIndex, new Map());
    }
    const chunksMap = this.state.slideChunks.get(sd.slideIndex)!;
    const prefix = `${sd.quality}-`;
    if (sd.chunkIndex === 0) {
      for (const existingKey of Array.from(chunksMap.keys())) {
        if (existingKey.startsWith(prefix)) {
          chunksMap.delete(existingKey);
        }
      }
    }
    const key = `${sd.quality}-${sd.chunkIndex}`;
    chunksMap.set(key, new Uint8Array(frame));
  }

  /**
   * Registers a new active stroke in rolling state.
   * WHY: Tracks ink elements per slide so late joiners don't see an empty canvas.
   */
  private handleStrokeStart(payload: Uint8Array, frame: Uint8Array): void {
    if (payload.byteLength >= 2) {
      const strokeId = (payload[0] << 8) | payload[1];
      if (!this.state.slideStrokes.has(this.state.currentSlideIndex)) {
        this.state.slideStrokes.set(this.state.currentSlideIndex, new Map());
      }
      this.state.slideStrokes
        .get(this.state.currentSlideIndex)!
        .set(strokeId, [new Uint8Array(frame)]);
    }
  }

  /**
   * Appends movement points or stroke endings to the active stroke log.
   * WHY: Preserves full vector trajectory continuity for late-joiner replay.
   */
  private handleStrokeAppend(payload: Uint8Array, frame: Uint8Array): void {
    if (payload.byteLength >= 2) {
      const strokeId = (payload[0] << 8) | payload[1];
      const strokesMap = this.state.slideStrokes.get(
        this.state.currentSlideIndex,
      );
      const strokeList = strokesMap?.get(strokeId);
      if (strokeList) {
        strokeList.push(new Uint8Array(frame));
      }
    }
  }

  /**
   * Generates catch-up frames for late joiners: current slide + active strokes.
   * WHY: Late joiners must see the lecture state in <3 seconds without 30-min log replay.
   * Order of delivery:
   * 1. SLIDE_CHANGE (sets canvas slide number)
   * 2. Preview WebP chunks (loads fast ~1s visual presentation preview)
   * 3. Active strokes on current slide (renders all drawing annotations immediately)
   * 4. Full WebP chunks (progressively trickles in background to upgrade sharpness)
   */
  private getSortedChunkFrames(
    chunksMap: Map<string, Uint8Array> | undefined,
    quality: number,
  ): Uint8Array[] {
    if (!chunksMap) return [];
    const prefix = `${quality}-`;
    const entries: Array<{ idx: number; frame: Uint8Array }> = [];
    for (const [key, chunkFrame] of chunksMap.entries()) {
      if (!key.startsWith(prefix)) continue;
      const idx = parseInt(key.slice(prefix.length), 10);
      entries.push({ idx: Number.isNaN(idx) ? 0 : idx, frame: chunkFrame });
    }
    entries.sort((a, b) => a.idx - b.idx);
    return entries.map((e) => e.frame);
  }

  public getCatchupFrames(): Uint8Array[] {
    const frames: Uint8Array[] = [];

    // 1. Send active slide change first so student sets proper slide index
    if (this.state.lastSlideChangeFrame) {
      frames.push(this.state.lastSlideChangeFrame);
    }

    // 1b. Send rolling AI recap for instant late-joiner context
    if (this.state.lastAiRecapFrame) {
      frames.push(this.state.lastAiRecapFrame);
    }

    const curIdx = this.state.currentSlideIndex;
    const currentSlideChunks = this.state.slideChunks.get(curIdx);

    // 2. Send current slide PREVIEW chunks (quality = 0) first for instant visual feedback
    frames.push(...this.getSortedChunkFrames(currentSlideChunks, 0));

    // 3. Send all active strokes on the current slide in order so drawings appear right away
    const currentStrokes = this.state.slideStrokes.get(curIdx);
    if (currentStrokes) {
      for (const strokeFrames of currentStrokes.values()) {
        for (const f of strokeFrames) {
          frames.push(f);
        }
      }
    }

    // 4. Send current slide FULL quality chunks (quality = 1) trickling in background
    frames.push(...this.getSortedChunkFrames(currentSlideChunks, 1));

    // 5. Background-cache other slides (SLIDE_DATA carries explicit slideIndex)
    for (const [slideIdx, chunksMap] of this.state.slideChunks.entries()) {
      if (slideIdx === curIdx) continue;
      frames.push(...this.getSortedChunkFrames(chunksMap, 0));
      frames.push(...this.getSortedChunkFrames(chunksMap, 1));
    }

    return frames;
  }

  public getCurrentSeq(): number {
    return this.nextSeq;
  }

  public getSlideSummary(): { slideIndex: number; totalSlides: number } {
    return {
      slideIndex: this.state.currentSlideIndex,
      totalSlides: this.state.totalSlides,
    };
  }

  /**
   * Reassembles active slide PREVIEW (quality=0) or FULL (quality=1 fallback) WebP bytes for Gemini multimodal grounding.
   */
  public getActiveSlidePreviewWebP(): Uint8Array | null {
    const chunksMap = this.state.slideChunks.get(this.state.currentSlideIndex);
    if (!chunksMap) return null;

    for (const qualityPrefix of ["0-", "1-"]) {
      const decodedChunks: {
        index: number;
        total: number;
        data: Uint8Array;
      }[] = [];
      for (const [key, frame] of chunksMap.entries()) {
        if (!key.startsWith(qualityPrefix)) continue;
        const sd = decodeSlideData(frame.subarray(9));
        decodedChunks.push({
          index: sd.chunkIndex,
          total: sd.totalChunks,
          data: sd.data,
        });
      }
      if (decodedChunks.length === 0) continue;

      decodedChunks.sort((a, b) => a.index - b.index);
      const totalExpected = decodedChunks[0].total;
      if (decodedChunks.length < totalExpected) continue;

      let totalBytes = 0;
      for (const c of decodedChunks) totalBytes += c.data.byteLength;
      const out = new Uint8Array(totalBytes);
      let offset = 0;
      for (const c of decodedChunks) {
        out.set(c.data, offset);
        offset += c.data.byteLength;
      }
      return out;
    }
    return null;
  }

  public getEventLog(): readonly Uint8Array[] {
    return this.eventLog;
  }
}
