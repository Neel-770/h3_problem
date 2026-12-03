/**
 * Central configuration parameters for LowCast.
 * Everything tunable lives here so that network throttling,
 * quality degradation, and mid-event rule changes (e.g. 32 kbps cap)
 * can be adjusted in one place without code refactoring.
 */

export interface SystemConfig {
  /** Hard total bandwidth ceiling per student in bits per second (default: 64 kbps) */
  totalBandwidthCapBps: number;

  /** Target compressed audio stream bitrate in bits per second (default: 24 kbps) */
  audioBitrateBps: number;

  /** Audio chunk duration captured and transmitted per frame in milliseconds */
  audioChunkDurationMs: number;

  /** Frequency at which drawn ink points are batched and dispatched in milliseconds */
  inkBatchIntervalMs: number;

  /** Ramer-Douglas-Peucker curve simplification tolerance in normalized coordinate units */
  rdpTolerance: number;

  /** Student playout buffer delay in milliseconds to absorb jitter (Audio-master clock) */
  playoutBufferMs: number;

  /** Normalized coordinate grid width/height for cross-resolution ink representation */
  coordinateSpace: number;

  /** Frequency of telemetry and clock sync heartbeats in milliseconds */
  heartbeatIntervalMs: number;

  /** Maximum duration of audio history kept in memory for late joiner snapshot in seconds */
  lateJoinAudioHistorySec: number;

  /** Maximum slide transfer trickle bitrate in bits per second */
  slideTrickleRateBps: number;

  /** Network server configuration */
  network: {
    wsPort: number;
    wsPath: string;
    clientPort: number;
  };
}

/** Default operational parameters targeting 64 kbps hard cap */
export const DEFAULT_CONFIG: SystemConfig = {
  totalBandwidthCapBps: 64_000,    // 64 kbps total budget
  audioBitrateBps: 24_000,         // 24 kbps audio (Voice Opus)
  audioChunkDurationMs: 40,        // 40ms native Opus frames (25 packets/sec)
  inkBatchIntervalMs: 100,         // 100ms ink batching (10 packets/sec)
  rdpTolerance: 1.0,               // 1.0 px normalized tolerance
  playoutBufferMs: 250,            // 250ms target playout buffer
  coordinateSpace: 65535,          // 16-bit unsigned integer grid (0..65535)
  heartbeatIntervalMs: 1000,       // 1 second heartbeats
  lateJoinAudioHistorySec: 3.0,    // 3 seconds rolling audio buffer
  slideTrickleRateBps: 24_000,     // 24 kbps slide background trickle (leaves room for audio + ink under 64k cap)

  network: {
    wsPort: 4000,
    wsPath: '/lowcast-ws',
    clientPort: 5173,
  },
};

/** Degraded profile for 32 kbps emergency cap (e.g. Hour 12 challenge) */
export const LOW_BANDWIDTH_32K_CONFIG: SystemConfig = {
  ...DEFAULT_CONFIG,
  totalBandwidthCapBps: 32_000,
  audioBitrateBps: 16_000,         // Reduced to 16 kbps speech
  audioChunkDurationMs: 60,
  inkBatchIntervalMs: 150,         // Batched less frequently
  rdpTolerance: 2.5,               // More aggressive curve simplification
  slideTrickleRateBps: 8_000,      // Slower slide background transfer
};

/** Active runtime configuration reference */
export let ActiveConfig: SystemConfig = { ...DEFAULT_CONFIG };

/** Dynamically updates active configuration at runtime */
export function updateActiveConfig(overrides: Partial<SystemConfig>): void {
  ActiveConfig = {
    ...ActiveConfig,
    ...overrides,
    network: {
      ...ActiveConfig.network,
      ...(overrides.network || {}),
    },
  };
}
