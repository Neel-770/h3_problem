/**
 * Core type definitions for LowCast protocol, events, and telemetry.
 * All binary representations are tailored for maximum byte compactness under 64 kbps.
 */

/** Binary Event Type Discriminator (1 byte uint8) */
export enum EventType {
  SLIDE_CHANGE = 0x01,
  STROKE_START = 0x02,
  STROKE_POINTS = 0x03,
  STROKE_END = 0x04,
  CLEAR = 0x05,
  POINTER = 0x06,
  AUDIO_CHUNK = 0x07,
  SNAPSHOT = 0x08,
  HEARTBEAT = 0x09,
  JOIN = 0x0a,
  SLIDE_DATA = 0x0b,
  CAPTION = 0x0c,
  AI_RECAP = 0x0d,
}

/** Slide image quality level (1 byte uint8) */
export enum SlideQuality {
  PREVIEW = 0, // WHY: Fast low-res preview arrives in <1s for instant student feedback
  FULL = 1, // WHY: Progressive full-res WebP trickles slowly in background
}

/** Drawing tool types (1 byte uint8) */
export enum ToolType {
  PEN = 0,
  HIGHLIGHTER = 1,
  ERASER = 2,
}

/** Participant connection role */
export enum Role {
  TEACHER = "teacher",
  STUDENT = "student",
}

/** Common header on every wire event frame (9 bytes total) */
export interface EventHeader {
  type: EventType;
  seq: number;
  timestamp: number;
}

/** Point in normalized space [0..65535] */
export interface NormalizedPoint {
  x: number;
  y: number;
}

/** STROKE_START payload: 11 bytes fixed */
export interface StrokeStartPayload {
  strokeId: number; // uint16
  colorR: number; // uint8
  colorG: number; // uint8
  colorB: number; // uint8
  strokeWidth: number; // uint8
  tool: ToolType; // uint8
  startX: number; // uint16
  startY: number; // uint16
}

/** STROKE_POINTS payload: batched delta-encoded points */
export interface StrokePointsPayload {
  strokeId: number;
  points: NormalizedPoint[];
}

/** STROKE_END payload: 6 bytes fixed */
export interface StrokeEndPayload {
  strokeId: number; // uint16
  endX: number; // uint16
  endY: number; // uint16
}

/** CLEAR payload: 1 byte fixed */
export interface ClearPayload {
  scope: number; // uint8: 0 = current slide, 1 = all slides
}

/** SLIDE_CHANGE payload */
export interface SlideChangePayload {
  slideIndex: number; // uint16
  totalSlides: number; // uint16
  slideId: string; // UTF-8 identifier
}

/** SLIDE_DATA chunk payload */
export interface SlideDataPayload {
  slideIndex: number; // uint16
  quality: SlideQuality; // uint8
  chunkIndex: number; // uint16
  totalChunks: number; // uint16
  data: Uint8Array; // WebP raw image chunk bytes
}

/** POINTER payload */
export interface PointerPayload {
  visible: boolean;
  x: number;
  y: number;
}

/** HEARTBEAT payload */
export interface HeartbeatPayload {
  serverTime: number;
  playoutTargetTime: number;
}

export const AUDIO_CODEC_OPUS = 0;
export const AUDIO_CODEC_SILENT = 0x80;

/** AUDIO_CHUNK payload: 2-byte header + raw Opus frame (0 bytes if SILENT keepalive) */
export interface AudioChunkPayload {
  codecId: number; // uint8: 0 = Opus mono 48kHz, 0x80 = DTX silent keepalive
  durationMs: number; // uint8: frame span in ms (e.g. 40 or 60)
  data: Uint8Array; // Raw Opus encoded frame bytes
}

/** CAPTION payload: compact UTF-8 live caption/translation frame */
export interface CaptionPayload {
  isFinal: boolean;
  lang: string; // e.g. 'en', 'hi'
  text: string;
}

/** AI_RECAP payload: late-joiner summary for active slide */
export interface AiRecapPayload {
  slideIndex: number; // uint16
  summary: string; // UTF-8 markdown/bullets
}

/** JOIN handshake payload */
export interface JoinPayload {
  role: "student" | "teacher";
  clientVersion: number;
  roomCode?: string;
}

/** Telemetry metrics reported and rendered on UI */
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
