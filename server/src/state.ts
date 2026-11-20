/**
 * Rolling state and in-memory event-sourcing log for LowCast.
 * Tracks sequence numbers, active slide assets, and builds
 * catch-up snapshots for late-joining students.
 */
import { EventType, EventHeader, unpackHeader, decodeSlideChange, decodeSlideData } from '@lowcast/shared';

export interface LectureState {
  currentSlideIndex: number;
  totalSlides: number;
  currentSlideId: string;
  activeStrokes: Map<number, Uint8Array[]>;
  slideChunks: Map<number, Map<string, Uint8Array>>; // slideIndex -> chunkKey -> frame
}

export class LectureStore {
  private nextSeq: number = 1;
  private readonly eventLog: Uint8Array[] = [];
  private readonly state: LectureState = {
    currentSlideIndex: 0,
    totalSlides: 1,
    currentSlideId: 'slide-0',
    activeStrokes: new Map(),
    slideChunks: new Map(),
  };

  /**
   * Assigns sequential ID and appends frame to event log.
   * WHY: Central sequence stamping guarantees monotonic ordering across all peers.
   */
  public recordAndAssignSequence(frame: Uint8Array): { seq: number; header: EventHeader } {
    const header = unpackHeader(frame);
    const assignedSeq = this.nextSeq++;

    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    view.setUint32(1, assignedSeq, false);
    header.seq = assignedSeq;

    this.updateRollingState(header.type, frame);
    this.eventLog.push(new Uint8Array(frame));
    return { seq: assignedSeq, header };
  }

  /**
   * Updates in-memory rolling state based on event type.
   * WHY: Enables O(1) state reconstruction for late joiners without replaying from t=0.
   */
  private updateRollingState(type: EventType, frame: Uint8Array): void {
    const payload = frame.subarray(9);
    switch (type) {
      case EventType.SLIDE_CHANGE:
        this.handleSlideChange(payload);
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
      case EventType.CLEAR:
        this.state.activeStrokes.clear();
        break;
      default:
        break;
    }
  }

  /**
   * Caches current slide metadata and resets active drawing vectors.
   * WHY: Previous slide strokes should not bleed into the newly displayed slide.
   */
  private handleSlideChange(payload: Uint8Array): void {
    const sc = decodeSlideChange(payload);
    this.state.currentSlideIndex = sc.slideIndex;
    this.state.totalSlides = sc.totalSlides;
    this.state.currentSlideId = sc.slideId;
    this.state.activeStrokes.clear();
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
    const key = `${sd.quality}-${sd.chunkIndex}`;
    this.state.slideChunks.get(sd.slideIndex)!.set(key, new Uint8Array(frame));
  }

  /**
   * Registers a new active stroke in rolling state.
   * WHY: Tracks ink elements so late joiners don't see an empty canvas.
   */
  private handleStrokeStart(payload: Uint8Array, frame: Uint8Array): void {
    if (payload.byteLength >= 2) {
      const strokeId = (payload[0] << 8) | payload[1];
      this.state.activeStrokes.set(strokeId, [new Uint8Array(frame)]);
    }
  }

  /**
   * Appends movement points or stroke endings to the active stroke log.
   * WHY: Preserves full vector trajectory continuity for late-joiner replay.
   */
  private handleStrokeAppend(payload: Uint8Array, frame: Uint8Array): void {
    if (payload.byteLength >= 2) {
      const strokeId = (payload[0] << 8) | payload[1];
      const strokeList = this.state.activeStrokes.get(strokeId);
      if (strokeList) {
        strokeList.push(new Uint8Array(frame));
      }
    }
  }

  /**
   * Generates catch-up frames for late joiners: current slide + active strokes.
   * WHY: Late joiners must see the lecture state in <5 seconds without 30-min log replay.
   */
  public getCatchupFrames(): Uint8Array[] {
    const frames: Uint8Array[] = [];

    // 1. Send all slide chunks for the current slide
    const currentSlideChunks = this.state.slideChunks.get(this.state.currentSlideIndex);
    if (currentSlideChunks) {
      for (const chunkFrame of currentSlideChunks.values()) {
        frames.push(chunkFrame);
      }
    }

    // 2. Send all active strokes on the current slide in order
    for (const strokeFrames of this.state.activeStrokes.values()) {
      for (const f of strokeFrames) {
        frames.push(f);
      }
    }

    return frames;
  }

  public getCurrentSeq(): number {
    return this.nextSeq;
  }

  public getEventLog(): readonly Uint8Array[] {
    return this.eventLog;
  }
}
