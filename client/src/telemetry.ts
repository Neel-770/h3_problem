/**
 * Real-time telemetry calculator for LowCast.
 * Tracks per-stream throughput (audio, ink, slides, control),
 * total throughput vs cap, clock drift, buffer levels, and packet loss.
 */
import { EventType, TelemetryMetrics, ActiveConfig } from "@lowcast/shared";

export class TelemetryTracker {
  private audioBytes = 0;
  private inkBytes = 0;
  private slidesBytes = 0;
  private controlBytes = 0;
  private lastCalculationTime = performance.now();

  private audioKbps = 0;
  private inkKbps = 0;
  private slidesKbps = 0;
  private controlKbps = 0;
  private driftMs = 0;
  private bufferLevelMs = ActiveConfig.playoutBufferMs;
  private expectedNextSeq = 0;
  private readonly missingSeqs = new Set<number>();
  private totalReceivedPackets = 0;
  private reconnectCount = 0;

  /**
   * Records an incoming or outgoing frame for bandwidth calculation.
   */
  public recordFrame(type: EventType, byteCount: number, seq?: number): void {
    switch (type) {
      case EventType.AUDIO_CHUNK:
      case EventType.STUDENT_AUDIO:
        this.audioBytes += byteCount;
        break;
      case EventType.STROKE_START:
      case EventType.STROKE_POINTS:
      case EventType.STROKE_END:
      case EventType.CLEAR:
        this.inkBytes += byteCount;
        break;
      case EventType.SLIDE_CHANGE:
      case EventType.SLIDE_DATA:
        this.slidesBytes += byteCount;
        break;
      case EventType.POINTER:
      case EventType.HEARTBEAT:
      case EventType.SNAPSHOT:
      case EventType.JOIN:
      default:
        this.controlBytes += byteCount;
        break;
    }

    if (seq !== undefined && seq > 0) {
      this.totalReceivedPackets++;
      if (this.expectedNextSeq === 0) {
        this.expectedNextSeq = seq + 1;
      } else if (this.missingSeqs.has(seq)) {
        // Out-of-order lower-priority frame (e.g. P3 slide chunk) arrived after P0 audio
        this.missingSeqs.delete(seq);
      } else if (seq > this.expectedNextSeq) {
        const gap = seq - this.expectedNextSeq;
        if (gap < 1000) {
          for (
            let s = this.expectedNextSeq;
            s < seq && this.missingSeqs.size < 2000;
            s++
          ) {
            this.missingSeqs.add(s);
          }
        }
        this.expectedNextSeq = seq + 1;
      } else if (seq === this.expectedNextSeq) {
        this.expectedNextSeq = seq + 1;
      }
    }
  }

  public recordDrift(drift: number): void {
    this.driftMs = Math.round(drift);
  }

  public recordBuffer(bufferMs: number): void {
    this.bufferLevelMs = Math.round(bufferMs);
  }

  public incrementReconnect(): void {
    this.reconnectCount++;
  }

  /**
   * Recalculates rolling kbps rates (called e.g. every 500-1000ms).
   */
  public tick(): TelemetryMetrics {
    const now = performance.now();
    const elapsedSec = (now - this.lastCalculationTime) / 1000;

    if (elapsedSec >= 0.5) {
      // kbps = (bytes * 8) / (seconds * 1000)
      this.audioKbps = (this.audioBytes * 8) / (elapsedSec * 1000);
      this.inkKbps = (this.inkBytes * 8) / (elapsedSec * 1000);
      this.slidesKbps = (this.slidesBytes * 8) / (elapsedSec * 1000);
      this.controlKbps = (this.controlBytes * 8) / (elapsedSec * 1000);

      // Reset interval byte buckets
      this.audioBytes = 0;
      this.inkBytes = 0;
      this.slidesBytes = 0;
      this.controlBytes = 0;
      this.lastCalculationTime = now;
    }

    const totalKbps =
      this.audioKbps + this.inkKbps + this.slidesKbps + this.controlKbps;
    const lostCount = this.missingSeqs.size;
    const lossPercent =
      this.totalReceivedPackets > 0
        ? (lostCount / (this.totalReceivedPackets + lostCount)) * 100
        : 0;

    return {
      audioKbps: Number(this.audioKbps.toFixed(2)),
      inkKbps: Number(this.inkKbps.toFixed(2)),
      slidesKbps: Number(this.slidesKbps.toFixed(2)),
      controlKbps: Number(this.controlKbps.toFixed(2)),
      totalKbps: Number(totalKbps.toFixed(2)),
      capKbps: ActiveConfig.totalBandwidthCapBps / 1000,
      driftMs: this.driftMs,
      bufferLevelMs: this.bufferLevelMs,
      packetLossPercent: Number(lossPercent.toFixed(1)),
      reconnectCount: this.reconnectCount,
    };
  }
}
