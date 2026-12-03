/**
 * Binary protocol encoder and decoder for LowCast.
 * Uses compact binary framing (9-byte header) and delta-varint encoding
 * to minimize wire overhead under the 64 kbps budget.
 */
import {
  EventType,
  EventHeader,
  NormalizedPoint,
  StrokeStartPayload,
  StrokeEndPayload,
  ClearPayload,
  SlideChangePayload,
  SlideDataPayload,
  AudioChunkPayload,
  JoinPayload,
  CaptionPayload,
  AiRecapPayload,
  StudentAudioPayload,
  HandRaisePayload,
  ModerationAction,
  ModerationPayload,
  ParticipantInfo,
  RosterUpdatePayload,
  StudentStatusPayload,
  SlideQuality,
  ToolType,
} from "./types.js";

export const HEADER_SIZE_BYTES = 9;

/**
 * Packs an event into a binary frame:
 * WHY: Uniform 9-byte header gives O(1) framing without needing a JSON parser.
 */
export function packFrame(
  type: EventType,
  seq: number,
  timestamp: number,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const frame = new Uint8Array(HEADER_SIZE_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

  view.setUint8(0, type);
  view.setUint32(1, seq, false); // Big-endian uint32
  view.setUint32(5, timestamp, false); // Big-endian uint32

  if (payload.byteLength > 0) {
    frame.set(payload, HEADER_SIZE_BYTES);
  }
  return frame;
}

/**
 * Unpacks the 9-byte header from a frame.
 * WHY: Validates frame integrity before attempting deeper payload parsing.
 */
export function unpackHeader(frame: Uint8Array): EventHeader {
  if (frame.byteLength < HEADER_SIZE_BYTES) {
    throw new Error(`Frame too short: ${frame.byteLength} bytes`);
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return {
    type: view.getUint8(0) as EventType,
    seq: view.getUint32(1, false),
    timestamp: view.getUint32(5, false),
  };
}

/**
 * Extracts payload bytes from a binary frame.
 * WHY: Skips the 9-byte header to feed the payload directly to specialized decoders.
 */
export function extractPayload(frame: Uint8Array): Uint8Array {
  return frame.subarray(HEADER_SIZE_BYTES);
}

/**
 * Maps signed 32-bit int to unsigned ZigZag.
 * WHY: Small negative deltas (e.g. -1) become small positive integers (e.g. 1),
 * allowing LEB128 varints to compress them into 1 single byte instead of 5 bytes.
 */
export function encodeZigZag(n: number): number {
  return (n << 1) ^ (n >> 31);
}

/**
 * Decodes unsigned ZigZag back to signed 32-bit int.
 * WHY: Restores original negative delta coordinates on the student canvas.
 */
export function decodeZigZag(n: number): number {
  return (n >>> 1) ^ -(n & 1);
}

/**
 * Writes an unsigned integer as variable-length LEB128 bytes.
 * WHY: Numbers below 128 use 1 byte, avoiding the 4-byte penalty of standard uint32.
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
 * Reads an unsigned LEB128 varint from buffer.
 * WHY: Reconstructs coordinate differences without fixed-width byte wastage.
 */
export function readVarint(
  buffer: Uint8Array,
  offset: number,
): { value: number; bytesRead: number } {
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
    if (shift >= 35) throw new Error("Varint overflow");
  }
  throw new Error("Unexpected end of buffer while reading varint");
}

/**
 * Encodes STROKE_START payload (11 bytes).
 * WHY: Fixed-size binary structure packs color, width, tool, and origin compactly.
 */
export function encodeStrokeStart(p: StrokeStartPayload): Uint8Array {
  const buf = new Uint8Array(11);
  const view = new DataView(buf.buffer, buf.byteOffset, 11);
  view.setUint16(0, p.strokeId, false);
  view.setUint8(2, p.colorR);
  view.setUint8(3, p.colorG);
  view.setUint8(4, p.colorB);
  view.setUint8(5, p.strokeWidth);
  view.setUint8(6, p.tool);
  view.setUint16(7, Math.round(p.startX), false);
  view.setUint16(9, Math.round(p.startY), false);
  return buf;
}

/**
 * Decodes STROKE_START payload.
 * WHY: Initializes new stroke renderer on student canvas with matching tool attributes.
 */
export function decodeStrokeStart(buf: Uint8Array): StrokeStartPayload {
  if (buf.byteLength < 11) throw new Error("StrokeStart payload too short");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    strokeId: view.getUint16(0, false),
    colorR: view.getUint8(2),
    colorG: view.getUint8(3),
    colorB: view.getUint8(4),
    strokeWidth: view.getUint8(5),
    tool: view.getUint8(6) as ToolType,
    startX: view.getUint16(7, false),
    startY: view.getUint16(9, false),
  };
}

/**
 * Encodes delta points using ZigZag LEB128 varints.
 * WHY: Delta compression shrinks 100ms drawing bursts by >70% compared to absolute coords.
 */
export function encodeDeltaPoints(
  strokeId: number,
  lastPoint: NormalizedPoint,
  points: NormalizedPoint[],
): Uint8Array {
  const clamped = points.length > 255 ? points.slice(0, 255) : points;
  const bytes: number[] = [];
  bytes.push((strokeId >> 8) & 0xff, strokeId & 0xff, clamped.length & 0xff);

  let curX = Math.round(lastPoint.x);
  let curY = Math.round(lastPoint.y);

  for (const pt of clamped) {
    const tx = Math.round(pt.x);
    const ty = Math.round(pt.y);
    writeVarint(encodeZigZag(tx - curX), bytes);
    writeVarint(encodeZigZag(ty - curY), bytes);
    curX = tx;
    curY = ty;
  }
  return new Uint8Array(bytes);
}

/**
 * Decodes delta points given the reference starting point.
 * WHY: Accumulates relative deltas to reconstruct continuous drawing path accurately.
 */
export function decodeDeltaPoints(
  payload: Uint8Array,
  ref: NormalizedPoint,
): { strokeId: number; points: NormalizedPoint[] } {
  if (payload.length < 3) throw new Error("Delta points payload too short");
  const strokeId = (payload[0] << 8) | payload[1];
  const count = payload[2];

  let offset = 3;
  let curX = ref.x;
  let curY = ref.y;
  const points: NormalizedPoint[] = [];

  for (let i = 0; i < count; i++) {
    const rx = readVarint(payload, offset);
    offset += rx.bytesRead;
    const ry = readVarint(payload, offset);
    offset += ry.bytesRead;
    curX += decodeZigZag(rx.value);
    curY += decodeZigZag(ry.value);
    points.push({ x: curX, y: curY });
  }
  return { strokeId, points };
}

/**
 * Encodes STROKE_END payload (6 bytes).
 * WHY: Locks final pen position and seals stroke path in memory.
 */
export function encodeStrokeEnd(p: StrokeEndPayload): Uint8Array {
  const buf = new Uint8Array(6);
  const view = new DataView(buf.buffer, buf.byteOffset, 6);
  view.setUint16(0, p.strokeId, false);
  view.setUint16(2, Math.round(p.endX), false);
  view.setUint16(4, Math.round(p.endY), false);
  return buf;
}

/**
 * Decodes STROKE_END payload.
 * WHY: Finalizes stroke path rendering and prevents stray line segments.
 */
export function decodeStrokeEnd(buf: Uint8Array): StrokeEndPayload {
  if (buf.byteLength < 6) throw new Error("StrokeEnd payload too short");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    strokeId: view.getUint16(0, false),
    endX: view.getUint16(2, false),
    endY: view.getUint16(4, false),
  };
}

/**
 * Encodes CLEAR payload (1 byte).
 * WHY: Minimal 1-byte instruction to wipe current or all slides.
 */
export function encodeClear(p: ClearPayload): Uint8Array {
  return new Uint8Array([p.scope & 0xff]);
}

/**
 * Decodes CLEAR payload.
 * WHY: Informs student whiteboard to flush vector stroke cache.
 */
export function decodeClear(buf: Uint8Array): ClearPayload {
  if (buf.byteLength < 1) throw new Error("Clear payload too short");
  return { scope: buf[0] };
}

/**
 * Encodes SLIDE_CHANGE payload.
 * WHY: Lightweight notification to switch presentation slide index.
 */
export function encodeSlideChange(p: SlideChangePayload): Uint8Array {
  const titleBytes = new TextEncoder().encode(p.slideId).subarray(0, 255);
  const buf = new Uint8Array(5 + titleBytes.length);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint16(0, p.slideIndex, false);
  view.setUint16(2, p.totalSlides, false);
  view.setUint8(4, titleBytes.length);
  buf.set(titleBytes, 5);
  return buf;
}

/**
 * Decodes SLIDE_CHANGE payload.
 * WHY: Updates presentation stage index and selects background slide asset.
 */
export function decodeSlideChange(buf: Uint8Array): SlideChangePayload {
  if (buf.byteLength < 5) throw new Error("SlideChange payload too short");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const slideIndex = view.getUint16(0, false);
  const totalSlides = view.getUint16(2, false);
  const idLen = view.getUint8(4);
  if (buf.byteLength < 5 + idLen) {
    throw new Error("SlideChange slideId truncated");
  }
  const slideId = new TextDecoder().decode(buf.subarray(5, 5 + idLen));
  return { slideIndex, totalSlides, slideId };
}

/**
 * Encodes SLIDE_DATA chunk payload.
 * WHY: Chunks large WebP images so they trickle without choking audio frames.
 */
export function encodeSlideData(p: SlideDataPayload): Uint8Array {
  const buf = new Uint8Array(7 + p.data.byteLength);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint16(0, p.slideIndex, false);
  view.setUint8(2, p.quality);
  view.setUint16(3, p.chunkIndex, false);
  view.setUint16(5, p.totalChunks, false);
  buf.set(p.data, 7);
  return buf;
}

/**
 * Decodes SLIDE_DATA chunk payload.
 * WHY: Reassembles chunked WebP images progressively in student browser.
 */
export function decodeSlideData(buf: Uint8Array): SlideDataPayload {
  if (buf.byteLength < 7) throw new Error("SlideData payload too short");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    slideIndex: view.getUint16(0, false),
    quality: view.getUint8(2) as SlideQuality,
    chunkIndex: view.getUint16(3, false),
    totalChunks: view.getUint16(5, false),
    data: buf.subarray(7),
  };
}

/**
 * Encodes POINTER payload (5 bytes).
 * WHY: Provides laser tracking coordinates with minimal packet overhead.
 */
export function encodePointer(
  visible: boolean,
  x: number,
  y: number,
): Uint8Array {
  const buf = new Uint8Array(5);
  const view = new DataView(buf.buffer, buf.byteOffset, 5);
  view.setUint8(0, visible ? 1 : 0);
  view.setUint16(1, Math.min(65535, Math.max(0, Math.round(x))), false);
  view.setUint16(3, Math.min(65535, Math.max(0, Math.round(y))), false);
  return buf;
}

/**
 * Decodes POINTER payload.
 * WHY: Updates laser pointer dot coordinates on student canvas.
 */
export function decodePointer(buf: Uint8Array): {
  visible: boolean;
  x: number;
  y: number;
} {
  if (buf.byteLength < 5) throw new Error("Pointer payload too short");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    visible: view.getUint8(0) === 1,
    x: view.getUint16(1, false),
    y: view.getUint16(3, false),
  };
}

/**
 * Encodes HEARTBEAT payload (8 bytes).
 * WHY: Synchronizes student clock with server without pulling bulky NTP frames.
 */
export function encodeHeartbeat(
  serverTime: number,
  playoutTargetTime: number,
): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer, buf.byteOffset, 8);
  view.setUint32(0, serverTime, false);
  view.setUint32(4, playoutTargetTime, false);
  return buf;
}

/**
 * Decodes HEARTBEAT payload.
 * WHY: Calculates roundtrip latency and drift for the live telemetry HUD.
 */
export function decodeHeartbeat(buf: Uint8Array): {
  serverTime: number;
  playoutTargetTime: number;
} {
  if (buf.byteLength < 8) throw new Error("Heartbeat payload too short");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    serverTime: view.getUint32(0, false),
    playoutTargetTime: view.getUint32(4, false),
  };
}

/**
 * Encodes AUDIO_CHUNK payload (2-byte header + Opus frame).
 * WHY: Keeps per-frame audio overhead to 2 bytes (11 bytes total with 9B frame header).
 */
export function encodeAudioChunk(p: AudioChunkPayload): Uint8Array {
  const buf = new Uint8Array(2 + p.data.byteLength);
  buf[0] = p.codecId & 0xff;
  buf[1] = p.durationMs & 0xff;
  buf.set(p.data, 2);
  return buf;
}

/**
 * Decodes AUDIO_CHUNK payload.
 */
export function decodeAudioChunk(buf: Uint8Array): AudioChunkPayload {
  if (buf.byteLength < 2) throw new Error("AudioChunk payload too short");
  return {
    codecId: buf[0],
    durationMs: buf[1],
    data: buf.subarray(2),
  };
}

/**
 * Encodes CAPTION payload: [flags:1B][langLen:1B][lang:N][text:M]
 */
export function encodeCaption(p: CaptionPayload): Uint8Array {
  const enc = new TextEncoder();
  const langBytes = enc.encode(p.lang.slice(0, 16));
  const textBytes = enc.encode(p.text);
  const buf = new Uint8Array(2 + langBytes.byteLength + textBytes.byteLength);
  buf[0] = p.isFinal ? 1 : 0;
  buf[1] = langBytes.byteLength;
  buf.set(langBytes, 2);
  buf.set(textBytes, 2 + langBytes.byteLength);
  return buf;
}

/**
 * Decodes CAPTION payload.
 */
export function decodeCaption(buf: Uint8Array): CaptionPayload {
  if (buf.byteLength < 2) throw new Error("Caption payload too short");
  const dec = new TextDecoder();
  const isFinal = buf[0] === 1;
  const langLen = buf[1];
  if (buf.byteLength < 2 + langLen) throw new Error("Caption lang truncated");
  const lang = dec.decode(buf.subarray(2, 2 + langLen));
  const text = dec.decode(buf.subarray(2 + langLen));
  return { isFinal, lang, text };
}

/**
 * Encodes AI_RECAP payload: [slideIndex:2B][summary:M]
 */
export function encodeAiRecap(p: AiRecapPayload): Uint8Array {
  const textBytes = new TextEncoder().encode(p.summary);
  const buf = new Uint8Array(2 + textBytes.byteLength);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint16(0, p.slideIndex, false);
  buf.set(textBytes, 2);
  return buf;
}

/**
 * Decodes AI_RECAP payload.
 */
export function decodeAiRecap(buf: Uint8Array): AiRecapPayload {
  if (buf.byteLength < 2) throw new Error("AiRecap payload too short");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    slideIndex: view.getUint16(0, false),
    summary: new TextDecoder().decode(buf.subarray(2)),
  };
}

/**
 * Encodes JOIN handshake payload.
 * Backwards-compatible with 3-byte [role, verHi, verLo], optional roomCode,
 * and optional displayName + clientId.
 */
export function encodeJoin(p: JoinPayload): Uint8Array {
  const enc = new TextEncoder();
  const roomBytes = p.roomCode
    ? enc.encode(p.roomCode).subarray(0, 255)
    : new Uint8Array(0);
  const nameBytes = p.displayName
    ? enc.encode(p.displayName).subarray(0, 255)
    : new Uint8Array(0);
  const idBytes = p.clientId
    ? enc.encode(p.clientId).subarray(0, 255)
    : new Uint8Array(0);

  const hasIdentity = nameBytes.byteLength > 0 || idBytes.byteLength > 0;
  const len = hasIdentity
    ? 4 +
      roomBytes.byteLength +
      1 +
      nameBytes.byteLength +
      1 +
      idBytes.byteLength
    : roomBytes.byteLength > 0
      ? 4 + roomBytes.byteLength
      : 3;

  const buf = new Uint8Array(len);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint8(0, p.role === "teacher" ? 1 : 0);
  view.setUint16(1, p.clientVersion, false);

  if (len > 3) {
    view.setUint8(3, roomBytes.byteLength);
    if (roomBytes.byteLength > 0) {
      buf.set(roomBytes, 4);
    }
    if (hasIdentity) {
      let offset = 4 + roomBytes.byteLength;
      buf[offset++] = nameBytes.byteLength;
      if (nameBytes.byteLength > 0) {
        buf.set(nameBytes, offset);
        offset += nameBytes.byteLength;
      }
      buf[offset++] = idBytes.byteLength;
      if (idBytes.byteLength > 0) {
        buf.set(idBytes, offset);
      }
    }
  }
  return buf;
}

/**
 * Decodes JOIN handshake payload.
 */
export function decodeJoin(buf: Uint8Array): JoinPayload {
  if (buf.byteLength < 3) throw new Error("Join payload too short");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const dec = new TextDecoder();
  const role = view.getUint8(0) === 1 ? "teacher" : "student";
  const clientVersion = view.getUint16(1, false);
  let roomCode: string | undefined;
  let offset = 3;
  if (buf.byteLength >= 4) {
    const roomLen = view.getUint8(3);
    offset = 4;
    if (buf.byteLength < offset + roomLen) {
      throw new Error("Join roomCode truncated");
    }
    if (roomLen > 0) {
      roomCode = dec.decode(buf.subarray(offset, offset + roomLen));
      offset += roomLen;
    }
  }

  const res: JoinPayload = { role, clientVersion, roomCode };
  if (offset < buf.byteLength) {
    const nameLen = buf[offset++];
    if (buf.byteLength < offset + nameLen) {
      throw new Error("Join displayName truncated");
    }
    if (nameLen > 0) {
      res.displayName = dec.decode(buf.subarray(offset, offset + nameLen));
      offset += nameLen;
    }
    if (offset < buf.byteLength) {
      const idLen = buf[offset++];
      if (buf.byteLength < offset + idLen) {
        throw new Error("Join clientId truncated");
      }
      if (idLen > 0) {
        res.clientId = dec.decode(buf.subarray(offset, offset + idLen));
      }
    }
  }
  return res;
}

/**
 * Encodes STUDENT_AUDIO payload: [codecId:1B][durationMs:1B][speakerIdLen:1B][speakerId][opusData]
 */
export function encodeStudentAudio(p: StudentAudioPayload): Uint8Array {
  const idBytes = new TextEncoder().encode(p.speakerId).subarray(0, 255);
  const buf = new Uint8Array(3 + idBytes.byteLength + p.data.byteLength);
  buf[0] = p.codecId & 0xff;
  buf[1] = p.durationMs & 0xff;
  buf[2] = idBytes.byteLength;
  if (idBytes.byteLength > 0) buf.set(idBytes, 3);
  if (p.data.byteLength > 0) buf.set(p.data, 3 + idBytes.byteLength);
  return buf;
}

/**
 * Decodes STUDENT_AUDIO payload.
 */
export function decodeStudentAudio(buf: Uint8Array): StudentAudioPayload {
  if (buf.byteLength < 3) throw new Error("StudentAudio payload too short");
  const codecId = buf[0];
  const durationMs = buf[1];
  const idLen = buf[2];
  if (buf.byteLength < 3 + idLen) {
    throw new Error("StudentAudio speakerId truncated");
  }
  const speakerId = new TextDecoder().decode(buf.subarray(3, 3 + idLen));
  return {
    codecId,
    durationMs,
    speakerId,
    data: buf.subarray(3 + idLen),
  };
}

/**
 * Encodes HAND_RAISE payload (1 byte).
 */
export function encodeHandRaise(p: HandRaisePayload): Uint8Array {
  return new Uint8Array([p.raised ? 1 : 0]);
}

/**
 * Decodes HAND_RAISE payload.
 */
export function decodeHandRaise(buf: Uint8Array): HandRaisePayload {
  if (buf.byteLength < 1) throw new Error("HandRaise payload too short");
  return { raised: buf[0] === 1 };
}

/**
 * Encodes MODERATION command: [action:1B][enabled:1B][targetIdLen:1B][targetId]
 */
export function encodeModeration(p: ModerationPayload): Uint8Array {
  const idBytes = new TextEncoder().encode(p.targetId).subarray(0, 255);
  const buf = new Uint8Array(3 + idBytes.byteLength);
  buf[0] = p.action & 0xff;
  buf[1] = p.enabled ? 1 : 0;
  buf[2] = idBytes.byteLength;
  if (idBytes.byteLength > 0) buf.set(idBytes, 3);
  return buf;
}

/**
 * Decodes MODERATION command.
 */
export function decodeModeration(buf: Uint8Array): ModerationPayload {
  if (buf.byteLength < 3) throw new Error("Moderation payload too short");
  const action = buf[0] as ModerationAction;
  const enabled = buf[1] === 1;
  const idLen = buf[2];
  if (buf.byteLength < 3 + idLen) {
    throw new Error("Moderation targetId truncated");
  }
  const targetId = new TextDecoder().decode(buf.subarray(3, 3 + idLen));
  return { action, targetId, enabled };
}

/**
 * Encodes ROSTER_UPDATE payload sent to teacher.
 */
export function encodeRosterUpdate(p: RosterUpdatePayload): Uint8Array {
  const enc = new TextEncoder();
  const activeBytes = enc.encode(p.activeSpeakerId).subarray(0, 255);
  const encodedEntries = p.participants.map((u) => {
    const idBytes = enc.encode(u.id).subarray(0, 255);
    const nameBytes = enc.encode(u.name).subarray(0, 255);
    const flags =
      (u.micAllowed ? 1 : 0) |
      (u.handRaised ? 2 : 0) |
      (u.admitted ? 4 : 0) |
      (u.speaking ? 8 : 0) |
      (u.kicked ? 16 : 0);
    return { idBytes, nameBytes, flags };
  });

  let totalLen = 5 + activeBytes.byteLength;
  for (const e of encodedEntries) {
    totalLen += 3 + e.idBytes.byteLength + e.nameBytes.byteLength;
  }

  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  buf[0] = (p.allowAllMics ? 1 : 0) | (p.requireApproval ? 2 : 0);
  buf[1] = activeBytes.byteLength;
  let offset = 2;
  if (activeBytes.byteLength > 0) {
    buf.set(activeBytes, offset);
    offset += activeBytes.byteLength;
  }
  view.setUint16(offset, encodedEntries.length, false);
  offset += 2;
  // Reserve 1 byte version/reserved = 0 for clean alignment
  buf[offset++] = 0;

  for (const e of encodedEntries) {
    buf[offset++] = e.idBytes.byteLength;
    if (e.idBytes.byteLength > 0) {
      buf.set(e.idBytes, offset);
      offset += e.idBytes.byteLength;
    }
    buf[offset++] = e.nameBytes.byteLength;
    if (e.nameBytes.byteLength > 0) {
      buf.set(e.nameBytes, offset);
      offset += e.nameBytes.byteLength;
    }
    buf[offset++] = e.flags;
  }
  return buf;
}

/**
 * Decodes ROSTER_UPDATE payload.
 */
export function decodeRosterUpdate(buf: Uint8Array): RosterUpdatePayload {
  if (buf.byteLength < 5) throw new Error("RosterUpdate payload too short");
  const dec = new TextDecoder();
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const roomFlags = buf[0];
  const allowAllMics = (roomFlags & 1) !== 0;
  const requireApproval = (roomFlags & 2) !== 0;
  const activeLen = buf[1];
  let offset = 2;
  if (buf.byteLength < offset + activeLen + 3) {
    throw new Error("RosterUpdate header truncated");
  }
  const activeSpeakerId =
    activeLen > 0 ? dec.decode(buf.subarray(offset, offset + activeLen)) : "";
  offset += activeLen;

  const count = view.getUint16(offset, false);
  offset += 2;
  offset += 1; // reserved

  const participants: ParticipantInfo[] = [];
  for (let i = 0; i < count && offset < buf.byteLength; i++) {
    const idLen = buf[offset++];
    if (buf.byteLength < offset + idLen + 1) {
      throw new Error("RosterUpdate participant id truncated");
    }
    const id = dec.decode(buf.subarray(offset, offset + idLen));
    offset += idLen;
    const nameLen = buf[offset++];
    if (buf.byteLength < offset + nameLen + 1) {
      throw new Error("RosterUpdate participant name truncated");
    }
    const name = dec.decode(buf.subarray(offset, offset + nameLen));
    offset += nameLen;
    const flags = buf[offset++];
    participants.push({
      id,
      name,
      micAllowed: (flags & 1) !== 0,
      handRaised: (flags & 2) !== 0,
      admitted: (flags & 4) !== 0,
      speaking: (flags & 8) !== 0,
      kicked: (flags & 16) !== 0,
    });
  }

  return { allowAllMics, requireApproval, activeSpeakerId, participants };
}

/**
 * Encodes STUDENT_STATUS payload sent to an individual student.
 */
export function encodeStudentStatus(p: StudentStatusPayload): Uint8Array {
  const enc = new TextEncoder();
  const yourIdBytes = enc.encode(p.yourId).subarray(0, 255);
  const spIdBytes = enc.encode(p.activeSpeakerId).subarray(0, 255);
  const spNameBytes = enc.encode(p.activeSpeakerName).subarray(0, 255);

  const buf = new Uint8Array(
    4 + yourIdBytes.byteLength + spIdBytes.byteLength + spNameBytes.byteLength,
  );
  const flags =
    (p.admitted ? 1 : 0) |
    (p.kicked ? 2 : 0) |
    (p.micAllowed ? 4 : 0) |
    (p.allowAllMics ? 8 : 0) |
    (p.handRaised ? 16 : 0);

  let offset = 0;
  buf[offset++] = flags;
  buf[offset++] = yourIdBytes.byteLength;
  if (yourIdBytes.byteLength > 0) {
    buf.set(yourIdBytes, offset);
    offset += yourIdBytes.byteLength;
  }
  buf[offset++] = spIdBytes.byteLength;
  if (spIdBytes.byteLength > 0) {
    buf.set(spIdBytes, offset);
    offset += spIdBytes.byteLength;
  }
  buf[offset++] = spNameBytes.byteLength;
  if (spNameBytes.byteLength > 0) {
    buf.set(spNameBytes, offset);
  }
  return buf;
}

/**
 * Decodes STUDENT_STATUS payload.
 */
export function decodeStudentStatus(buf: Uint8Array): StudentStatusPayload {
  if (buf.byteLength < 4) throw new Error("StudentStatus payload too short");
  const dec = new TextDecoder();
  let offset = 0;
  const flags = buf[offset++];
  const yourIdLen = buf[offset++];
  if (buf.byteLength < offset + yourIdLen + 2) {
    throw new Error("StudentStatus yourId truncated");
  }
  const yourId = dec.decode(buf.subarray(offset, offset + yourIdLen));
  offset += yourIdLen;
  const spIdLen = buf[offset++];
  if (buf.byteLength < offset + spIdLen + 1) {
    throw new Error("StudentStatus activeSpeakerId truncated");
  }
  const activeSpeakerId = dec.decode(buf.subarray(offset, offset + spIdLen));
  offset += spIdLen;
  const spNameLen = buf[offset++];
  if (buf.byteLength < offset + spNameLen) {
    throw new Error("StudentStatus activeSpeakerName truncated");
  }
  const activeSpeakerName = dec.decode(
    buf.subarray(offset, offset + spNameLen),
  );

  return {
    yourId,
    admitted: (flags & 1) !== 0,
    kicked: (flags & 2) !== 0,
    micAllowed: (flags & 4) !== 0,
    allowAllMics: (flags & 8) !== 0,
    handRaised: (flags & 16) !== 0,
    activeSpeakerId,
    activeSpeakerName,
  };
}

/**
 * Encodes a generic string payload.
 * WHY: Fallback for human-readable test payloads.
 */
export function encodeStringPayload(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Decodes a generic string payload.
 * WHY: Restores UTF-8 text from raw wire bytes.
 */
export function decodeStringPayload(payload: Uint8Array): string {
  return new TextDecoder().decode(payload);
}
