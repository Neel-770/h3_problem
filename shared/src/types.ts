/**
 * Core type definitions for LowCast protocol, events, and telemetry.
 */

/** Binary Event Type Discriminator (1 byte uint8) */
export enum EventType {
  SLIDE_CHANGE  = 0x01,
  STROKE_START  = 0x02,
  STROKE_POINTS = 0x03,
  STROKE_END    = 0x04,
  CLEAR         = 0x05,
  POINTER       = 0x06,
  AUDIO_CHUNK   = 0x07,
  SNAPSHOT      = 0x08,
  HEARTBEAT     = 0x09,
  JOIN          = 0x0A,
}

/** Participant connection role */
export enum Role {
  TEACHER = 'teacher',
  STUDENT = 'student',
}

/** Common header present on every wire event frame (9 bytes total) */
export interface EventHeader {
  /** Event type identifier (1 byte uint8) */
  type: EventType;
  /** Monotonically increasing sequence number assigned by server (4 bytes uint32) */
  seq: number;
  /** Milliseconds since lecture start according to teacher clock (4 bytes uint32) */
  timestamp: number;
}

/** Parsed lecture event representation */
export interface LectureEvent<T = Uint8Array> {
  header: EventHeader;
  payload: T;
}

/** Point in normalized space [0..65535] */
export interface NormalizedPoint {
  x: number;
  y: number;
}

/** STROKE_START payload structure */
export interface StrokeStartPayload {
  strokeId: number;
  colorRgb: number;     // 24-bit RGB (e.g. 0xFF0000 for red)
  width: number;        // Line width in px
  tool: number;         // 0 = pen, 1 = highlighter, 2 = eraser
  startX: number;       // Normalized 0..65535
  startY: number;       // Normalized 0..65535
}

/** STROKE_POINTS payload structure (delta encoded varints) */
export interface StrokePointsPayload {
  strokeId: number;
  points: NormalizedPoint[];
}

/** STROKE_END payload structure */
export interface StrokeEndPayload {
  strokeId: number;
  endX: number;
  endY: number;
}

/** SLIDE_CHANGE payload structure */
export interface SlideChangePayload {
  slideIndex: number;
  totalSlides: number;
  slideId: string;
}

/** POINTER payload structure */
export interface PointerPayload {
  visible: boolean;
  x: number;
  y: number;
}

/** HEARTBEAT payload structure */
export interface HeartbeatPayload {
  serverTime: number;
  playoutTargetTime: number;
}

/** Telemetry snapshot reported and rendered on UI */
export interface TelemetryMetrics {
  audioKbps: number;
  inkKbps: number;
  slidesKbps: number;
  controlKbps: number;
  totalKbps: number;
  capKbps: number;
  driftMs: number;
  bufferLevelMs: number;
  packetLossPercent: number;
  reconnectCount: number;
}
