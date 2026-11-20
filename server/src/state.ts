/**
 * Rolling state and in-memory event-sourcing log for LowCast.
 * Tracks monotonically increasing sequence numbers, active slide state,
 * and builds SNAPSHOT payloads for late-joining students.
 */
import { EventType, EventHeader } from '@lowcast/shared';
import { unpackHeader } from '@lowcast/shared';

export interface LectureState {
  currentSlideIndex: number;
  totalSlides: number;
  currentSlideId: string;
  activeStrokes: Map<number, Uint8Array[]>;
}

export class LectureStore {
  private nextSeq: number = 1;
  private readonly eventLog: Uint8Array[] = [];
  private readonly state: LectureState = {
    currentSlideIndex: 0,
    totalSlides: 1,
    currentSlideId: 'slide-0',
    activeStrokes: new Map(),
  };

  /**
   * Assigns the next sequential ID and records the frame into the event log.
   */
  public recordAndAssignSequence(frame: Uint8Array): { seq: number; header: EventHeader } {
    const header = unpackHeader(frame);
    const assignedSeq = this.nextSeq++;

    // Stamp assigned sequence number into frame bytes [1..4]
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    view.setUint32(1, assignedSeq, false);
    header.seq = assignedSeq;

    // Track rolling state
    this.updateRollingState(header.type, frame);

    // Append to in-memory immutable log
    this.eventLog.push(new Uint8Array(frame));

    return { seq: assignedSeq, header };
  }

  /**
   * Internal rolling state accumulator.
   */
  private updateRollingState(type: EventType, _frame: Uint8Array): void {
    switch (type) {
      case EventType.SLIDE_CHANGE:
        // Clear slide-specific strokes on slide flip
        this.state.activeStrokes.clear();
        break;
      case EventType.CLEAR:
        this.state.activeStrokes.clear();
        break;
      default:
        break;
    }
  }

  /**
   * Returns current sequence number.
   */
  public getCurrentSeq(): number {
    return this.nextSeq;
  }

  /**
   * Returns complete history log for disk persistence / replay.
   */
  public getEventLog(): readonly Uint8Array[] {
    return this.eventLog;
  }
}
