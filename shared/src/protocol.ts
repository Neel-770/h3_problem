/**
 * Binary protocol encoder and decoder for LowCast.
 * Uses compact binary framing (9-byte header) and delta-varint encoding
 * for high-density streams (vector ink) under the 64 kbps budget.
 */
import { EventType, EventHeader, NormalizedPoint } from './types.js';

export const HEADER_SIZE_BYTES = 9;

/**
 * Packs an event into a binary frame:
 * [0..0] : EventType (1 byte)
 * [1..4] : Sequence Number (4 bytes uint32 Big-Endian)
 * [5..8] : Timestamp in ms (4 bytes uint32 Big-Endian)
 * [9..N] : Payload bytes
 */
export function packFrame(
  type: EventType,
  seq: number,
  timestamp: number,
  payload: Uint8Array = new Uint8Array(0)
): Uint8Array {
  const frame = new Uint8Array(HEADER_SIZE_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

  // Write header
  view.setUint8(0, type);
  view.setUint32(1, seq, false);        // Big-endian uint32
  view.setUint32(5, timestamp, false);  // Big-endian uint32

  // Write payload
  if (payload.byteLength > 0) {
    frame.set(payload, HEADER_SIZE_BYTES);
  }

  return frame;
}

/**
 * Unpacks the 9-byte header from an incoming binary frame.
 */
export function unpackHeader(frame: Uint8Array): EventHeader {
  if (frame.byteLength < HEADER_SIZE_BYTES) {
    throw new Error(`Frame too short: ${frame.byteLength} bytes (expected >= ${HEADER_SIZE_BYTES})`);
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const type = view.getUint8(0) as EventType;
  const seq = view.getUint32(1, false);
  const timestamp = view.getUint32(5, false);

  return { type, seq, timestamp };
}

/**
 * Extracts payload slice from a binary frame (skips 9-byte header).
 */
export function extractPayload(frame: Uint8Array): Uint8Array {
  return frame.subarray(HEADER_SIZE_BYTES);
}

// ============================================================================
// Varint & ZigZag Encoding Utilities (Compact Delta-Compression for Ink)
// ============================================================================

/**
 * Encodes signed 32-bit int to unsigned using ZigZag mapping:
 * 0 -> 0, -1 -> 1, 1 -> 2, -2 -> 3, 2 -> 4...
 */
export function encodeZigZag(n: number): number {
  return (n << 1) ^ (n >> 31);
}

/**
 * Decodes unsigned ZigZag back to signed 32-bit int.
 */
export function decodeZigZag(n: number): number {
  return (n >>> 1) ^ -(n & 1);
}

/**
 * Writes an unsigned integer as a variable-length byte sequence (LEB128).
 * Appends bytes to the provided array.
 */
export function writeVarint(value: number, out: number[]): void {
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v & 0x7f);
}

/**
 * Reads an unsigned varint from a Uint8Array starting at offset.
 * Returns { value, bytesRead }.
 */
export function readVarint(buffer: Uint8Array, offset: number): { value: number; bytesRead: number } {
  let value = 0;
  let shift = 0;
  let bytesRead = 0;

  while (offset + bytesRead < buffer.length) {
    const byte = buffer[offset + bytesRead];
    bytesRead++;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: value >>> 0, bytesRead };
    }
    shift += 7;
    if (shift >= 35) {
      throw new Error('Varint overflow');
    }
  }

  throw new Error('Unexpected end of buffer while reading varint');
}

// ============================================================================
// Payload Encoders & Decoders
// ============================================================================

/**
 * Encodes a generic UTF-8 string payload (used for test messages and slide IDs).
 */
export function encodeStringPayload(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Decodes a generic UTF-8 string payload.
 */
export function decodeStringPayload(payload: Uint8Array): string {
  return new TextDecoder().decode(payload);
}

/**
 * Encodes POINTER payload: [visible: 1 byte, x: 2 bytes uint16, y: 2 bytes uint16] (5 bytes total)
 */
export function encodePointerPayload(visible: boolean, x: number, y: number): Uint8Array {
  const buf = new Uint8Array(5);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint8(0, visible ? 1 : 0);
  view.setUint16(1, Math.min(65535, Math.max(0, Math.round(x))), false);
  view.setUint16(3, Math.min(65535, Math.max(0, Math.round(y))), false);
  return buf;
}

/**
 * Decodes POINTER payload.
 */
export function decodePointerPayload(payload: Uint8Array): { visible: boolean; x: number; y: number } {
  if (payload.byteLength < 5) throw new Error('Pointer payload too short');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    visible: view.getUint8(0) === 1,
    x: view.getUint16(1, false),
    y: view.getUint16(3, false),
  };
}

/**
 * Encodes HEARTBEAT payload: [serverTime: 4 bytes uint32, playoutTargetTime: 4 bytes uint32] (8 bytes)
 */
export function encodeHeartbeatPayload(serverTime: number, playoutTargetTime: number): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint32(0, serverTime, false);
  view.setUint32(4, playoutTargetTime, false);
  return buf;
}

/**
 * Decodes HEARTBEAT payload.
 */
export function decodeHeartbeatPayload(payload: Uint8Array): { serverTime: number; playoutTargetTime: number } {
  if (payload.byteLength < 8) throw new Error('Heartbeat payload too short');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    serverTime: view.getUint32(0, false),
    playoutTargetTime: view.getUint32(4, false),
  };
}

/**
 * Encodes delta-compressed stroke points:
 * [strokeId: 2 bytes uint16, count: 1 byte uint8, varints(dx, dy)...]
 */
export function encodeDeltaPoints(strokeId: number, lastPoint: NormalizedPoint, points: NormalizedPoint[]): Uint8Array {
  const bytes: number[] = [];
  // Stroke ID (2 bytes big-endian)
  bytes.push((strokeId >> 8) & 0xff, strokeId & 0xff);
  // Count
  bytes.push(points.length & 0xff);

  let currentX = Math.round(lastPoint.x);
  let currentY = Math.round(lastPoint.y);

  for (const pt of points) {
    const targetX = Math.round(pt.x);
    const targetY = Math.round(pt.y);
    const dx = targetX - currentX;
    const dy = targetY - currentY;

    writeVarint(encodeZigZag(dx), bytes);
    writeVarint(encodeZigZag(dy), bytes);

    currentX = targetX;
    currentY = targetY;
  }

  return new Uint8Array(bytes);
}

/**
 * Decodes delta-compressed stroke points given reference start point.
 */
export function decodeDeltaPoints(payload: Uint8Array, referencePoint: NormalizedPoint): {
  strokeId: number;
  points: NormalizedPoint[];
} {
  if (payload.length < 3) throw new Error('Delta points payload too short');
  const strokeId = (payload[0] << 8) | payload[1];
  const count = payload[2];

  let offset = 3;
  let currentX = referencePoint.x;
  let currentY = referencePoint.y;
  const points: NormalizedPoint[] = [];

  for (let i = 0; i < count; i++) {
    const rx = readVarint(payload, offset);
    offset += rx.bytesRead;
    const ry = readVarint(payload, offset);
    offset += ry.bytesRead;

    const dx = decodeZigZag(rx.value);
    const dy = decodeZigZag(ry.value);

    currentX += dx;
    currentY += dy;
    points.push({ x: currentX, y: currentY });
  }

  return { strokeId, points };
}
