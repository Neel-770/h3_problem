/**
 * Per-student Token-Bucket Bandwidth Governor for LowCast.
 * Enforces strict priority ordering under the 64 kbps (or 32 kbps) ceiling:
 *   P0: AUDIO_CHUNK (never dropped; sent first)
 *   P1: Control (SLIDE_CHANGE, CLEAR, HEARTBEAT, JOIN, SNAPSHOT)
 *   P2: Vector Ink & Pointer (STROKE_*, POINTER)
 *   P3: Slide Assets (SLIDE_DATA chunks — sheds/pauses first under pressure)
 */
import { EventType } from "@lowcast/shared";

export type PriorityLevel = 0 | 1 | 2 | 3;

interface QueuedFrame {
  type: EventType;
  frame: Uint8Array;
}

export class BandwidthGovernor {
  private readonly queues: [
    QueuedFrame[],
    QueuedFrame[],
    QueuedFrame[],
    QueuedFrame[],
  ] = [[], [], [], []];
  private rateBytesPerSec: number;
  private maxBurstBytes: number;
  private tokens: number;
  private lastRefillMs: number;
  private drainTimer: NodeJS.Timeout | null = null;
  private readonly onSend: (frame: Uint8Array) => boolean;
  private readonly getSocketBufferedBytes?: () => number;

  public droppedFrames = 0;

  constructor(
    capBps: number,
    onSend: (frame: Uint8Array) => boolean,
    getSocketBufferedBytes?: () => number,
  ) {
    this.rateBytesPerSec = capBps / 8;
    // Keep idle burst compact (~40ms) so 1-second throughput stays strictly under the cap,
    // while dynamically allowing head-of-line larger frames (e.g. 1416 B slide chunks) to earn tokens.
    this.maxBurstBytes = Math.max(256, Math.round(this.rateBytesPerSec * 0.04));
    this.tokens = 0;
    this.lastRefillMs = Date.now();
    this.onSend = onSend;
    this.getSocketBufferedBytes = getSocketBufferedBytes;
  }

  /**
   * Dynamically updates the bandwidth ceiling (e.g. switching between 64 kbps and 32 kbps).
   */
  public setCapBps(capBps: number): void {
    this.rateBytesPerSec = capBps / 8;
    this.maxBurstBytes = Math.max(256, Math.round(this.rateBytesPerSec * 0.04));
    this.tokens = Math.min(
      this.tokens,
      Math.max(this.maxBurstBytes, this.getHeadFrameBytes()),
    );
  }

  private getHeadFrameBytes(): number {
    for (let p = 0; p < 4; p++) {
      if (this.queues[p].length > 0) {
        return Math.min(this.queues[p][0].frame.byteLength, 65_536);
      }
    }
    return 0;
  }

  /**
   * Maps EventType to governor priority P0..P3.
   */
  public static getPriority(type: EventType): PriorityLevel {
    switch (type) {
      case EventType.AUDIO_CHUNK:
      case EventType.STUDENT_AUDIO:
        return 0;
      case EventType.SLIDE_CHANGE:
      case EventType.CLEAR:
      case EventType.HEARTBEAT:
      case EventType.JOIN:
      case EventType.SNAPSHOT:
      case EventType.CAPTION:
      case EventType.AI_RECAP:
      case EventType.HAND_RAISE:
      case EventType.MODERATION:
      case EventType.ROSTER_UPDATE:
      case EventType.STUDENT_STATUS:
        return 1;
      case EventType.STROKE_START:
      case EventType.STROKE_POINTS:
      case EventType.STROKE_END:
      case EventType.POINTER:
        return 2;
      case EventType.SLIDE_DATA:
      default:
        return 3;
    }
  }

  /**
   * Enqueues a binary frame into the appropriate priority queue and drains available tokens.
   */
  public enqueue(type: EventType, frame: Uint8Array): void {
    const prio = BandwidthGovernor.getPriority(type);

    // Coalesce stale pointer updates so queued cursor moves never lag behind audio
    if (type === EventType.POINTER) {
      const p2 = this.queues[2];
      for (let i = p2.length - 1; i >= 0; i--) {
        if (p2[i].type === EventType.POINTER) {
          p2.splice(i, 1);
          this.droppedFrames++;
        }
      }
    }

    // Bound slide backlog without leaving half-chunks of a slide orphaned
    if (prio === 3 && this.queues[3].length >= 1200) {
      const oldest = this.queues[3][0]?.frame;
      if (oldest && oldest.byteLength >= 12) {
        const dropSlideIdx = (oldest[9] << 8) | oldest[10];
        const dropQuality = oldest[11];
        for (let i = this.queues[3].length - 1; i >= 0; i--) {
          const f = this.queues[3][i].frame;
          if (
            f.byteLength >= 12 &&
            ((f[9] << 8) | f[10]) === dropSlideIdx &&
            f[11] === dropQuality
          ) {
            this.queues[3].splice(i, 1);
            this.droppedFrames++;
          }
        }
      } else {
        this.queues[3].shift();
        this.droppedFrames++;
      }
    }

    // Bound stale audio backlog (> 3s) if socket stalled completely
    if (prio === 0 && this.queues[0].length >= 100) {
      this.queues[0].shift();
      this.droppedFrames++;
    }

    this.queues[prio].push({ type, frame });
    this.drain();
  }

  private refillTokens(): void {
    const now = Date.now();
    const elapsedMs = now - this.lastRefillMs;
    if (elapsedMs > 0) {
      const added = (elapsedMs * this.rateBytesPerSec) / 1000;
      const cap = Math.max(this.maxBurstBytes, this.getHeadFrameBytes());
      this.tokens = Math.min(cap, this.tokens + added);
      this.lastRefillMs = now;
    }
  }

  private hasPending(): boolean {
    return (
      this.queues[0].length > 0 ||
      this.queues[1].length > 0 ||
      this.queues[2].length > 0 ||
      this.queues[3].length > 0
    );
  }

  /**
   * Sends highest-priority frames while token budget allows.
   * Schedules a 10ms timer if frames remain queued waiting for tokens.
   */
  public drain(): void {
    this.refillTokens();

    outer: for (let p = 0; p < 4; p++) {
      // TCP bufferbloat guard: hold P2/P3 if socket send buffer > 8 KB so P0 audio stays unblocked
      if (
        p >= 2 &&
        this.getSocketBufferedBytes &&
        this.getSocketBufferedBytes() > 8192
      ) {
        break outer;
      }
      const q = this.queues[p];
      while (q.length > 0) {
        const next = q[0];
        if (this.tokens >= next.frame.byteLength) {
          q.shift();
          this.tokens -= next.frame.byteLength;
          const ok = this.onSend(next.frame);
          if (!ok) {
            this.clear();
            return;
          }
        } else {
          // Strict priority: lower-priority queues cannot jump ahead when higher-priority waits for tokens
          break outer;
        }
      }
    }

    if (this.hasPending()) {
      if (!this.drainTimer) {
        this.drainTimer = setInterval(() => {
          this.drain();
        }, 10);
      }
    } else if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }

  public getQueuedBytes(): number {
    let total = 0;
    for (const q of this.queues) {
      for (const item of q) {
        total += item.frame.byteLength;
      }
    }
    return total;
  }

  public clear(): void {
    for (const q of this.queues) q.length = 0;
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }
}
