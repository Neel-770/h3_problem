/**
 * Unit tests for LowCast binary wire codecs and RDP curve simplification.
 * Uses Node.js native test runner (node:test) to avoid extra testing dependencies.
 */
import { describe, it } from "node:test";
import assert from "node:assert";
import {
  EventType,
  SlideQuality,
  ToolType,
  packFrame,
  unpackHeader,
  encodeZigZag,
  decodeZigZag,
  writeVarint,
  readVarint,
  encodeStrokeStart,
  decodeStrokeStart,
  encodeDeltaPoints,
  decodeDeltaPoints,
  encodeStrokeEnd,
  decodeStrokeEnd,
  encodeClear,
  decodeClear,
  encodeSlideChange,
  decodeSlideChange,
  encodeSlideData,
  decodeSlideData,
  encodePointer,
  decodePointer,
  encodeHeartbeat,
  decodeHeartbeat,
  encodeAudioChunk,
  decodeAudioChunk,
  encodeJoin,
  decodeJoin,
  encodeCaption,
  decodeCaption,
  encodeAiRecap,
  decodeAiRecap,
  encodeStudentAudio,
  decodeStudentAudio,
  encodeHandRaise,
  decodeHandRaise,
  encodeModeration,
  decodeModeration,
  encodeRosterUpdate,
  decodeRosterUpdate,
  encodeStudentStatus,
  decodeStudentStatus,
  ModerationAction,
  AUDIO_CODEC_SILENT,
  simplifyRDP,
  perpendicularDistance,
} from "../src/index.js";

describe("Binary Header & Varint Codecs", () => {
  it("should round-trip 9-byte header framing", () => {
    // WHY: Sequence ordering and microsecond sync depend on exact header round-tripping
    const payload = new Uint8Array([10, 20, 30]);
    const frame = packFrame(EventType.STROKE_START, 42, 1050, payload);
    const header = unpackHeader(frame);

    assert.strictEqual(header.type, EventType.STROKE_START);
    assert.strictEqual(header.seq, 42);
    assert.strictEqual(header.timestamp, 1050);
  });

  it("should round-trip ZigZag encoding for positive and negative numbers", () => {
    // WHY: Ensures drawing deltas can move left/up (negative) without bit truncation
    const testValues = [0, -1, 1, -2, 2, -100, 100, -32768, 32767];
    for (const val of testValues) {
      assert.strictEqual(decodeZigZag(encodeZigZag(val)), val);
    }
  });

  it("should round-trip LEB128 varints across single and multi-byte boundaries", () => {
    // WHY: Verifies small deltas use 1 byte while large jumps don't overflow
    const testValues = [0, 1, 127, 128, 255, 16383, 16384, 65535];
    for (const val of testValues) {
      const bytes: number[] = [];
      writeVarint(val, bytes);
      const res = readVarint(new Uint8Array(bytes), 0);
      assert.strictEqual(res.value, val);
    }
  });
});

describe("Stroke Payload Codecs", () => {
  it("should round-trip STROKE_START payload", () => {
    // WHY: Verifies pen color, width, and origin coordinates maintain 16-bit fidelity
    const input = {
      strokeId: 101,
      colorR: 255,
      colorG: 128,
      colorB: 0,
      strokeWidth: 4,
      tool: ToolType.PEN,
      startX: 12000,
      startY: 24000,
    };
    const decoded = decodeStrokeStart(encodeStrokeStart(input));
    assert.deepStrictEqual(decoded, input);
  });

  it("should round-trip STROKE_POINTS delta compression", () => {
    // WHY: Verifies batched points are reconstructed relative to the prior point accurately
    const refPoint = { x: 1000, y: 1000 };
    const points = [
      { x: 1005, y: 1008 },
      { x: 1012, y: 1002 },
      { x: 1020, y: 1015 },
    ];
    const encoded = encodeDeltaPoints(77, refPoint, points);
    const decoded = decodeDeltaPoints(encoded, refPoint);

    assert.strictEqual(decoded.strokeId, 77);
    assert.deepStrictEqual(decoded.points, points);
  });

  it("should round-trip STROKE_END and CLEAR payloads", () => {
    // WHY: Guarantees stroke completion and whiteboard clearing are atomic
    const endInput = { strokeId: 77, endX: 1050, endY: 1060 };
    assert.deepStrictEqual(
      decodeStrokeEnd(encodeStrokeEnd(endInput)),
      endInput,
    );

    const clearInput = { scope: 0 };
    assert.deepStrictEqual(decodeClear(encodeClear(clearInput)), clearInput);
  });
});

describe("Slide Codecs", () => {
  it("should round-trip SLIDE_CHANGE payload", () => {
    // WHY: Presentation navigation depends on matching slide index and title
    const input = {
      slideIndex: 3,
      totalSlides: 12,
      slideId: "slide-distributed-sys",
    };
    assert.deepStrictEqual(decodeSlideChange(encodeSlideChange(input)), input);
  });

  it("should round-trip chunked SLIDE_DATA payload", () => {
    // WHY: Slide delivery requires chunk index and raw WebP bytes to remain identical
    const chunkBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x12, 0x34]);
    const input = {
      slideIndex: 1,
      quality: SlideQuality.PREVIEW,
      chunkIndex: 0,
      totalChunks: 4,
      data: chunkBytes,
    };
    const decoded = decodeSlideData(encodeSlideData(input));
    assert.strictEqual(decoded.slideIndex, input.slideIndex);
    assert.strictEqual(decoded.quality, input.quality);
    assert.strictEqual(decoded.chunkIndex, input.chunkIndex);
    assert.strictEqual(decoded.totalChunks, input.totalChunks);
    assert.deepStrictEqual(decoded.data, chunkBytes);
  });
});

describe("Telemetry & Sync Codecs", () => {
  it("should round-trip POINTER and HEARTBEAT payloads", () => {
    // WHY: Laser pointer and clock synchronization must not drift in coordinate space
    const pointer = { visible: true, x: 32000, y: 48000 };
    assert.deepStrictEqual(
      decodePointer(encodePointer(pointer.visible, pointer.x, pointer.y)),
      pointer,
    );

    const hb = { serverTime: 50000, playoutTargetTime: 49750 };
    assert.deepStrictEqual(
      decodeHeartbeat(encodeHeartbeat(hb.serverTime, hb.playoutTargetTime)),
      hb,
    );
  });

  it("should round-trip AUDIO_CHUNK and JOIN payloads", () => {
    const opus = new Uint8Array([0xf8, 0xff, 0xfe, 0x11, 0x22, 0x33]);
    const audio = decodeAudioChunk(
      encodeAudioChunk({ codecId: 0, durationMs: 40, data: opus }),
    );
    assert.strictEqual(audio.codecId, 0);
    assert.strictEqual(audio.durationMs, 40);
    assert.deepStrictEqual(audio.data, opus);

    const silentAudio = decodeAudioChunk(
      encodeAudioChunk({
        codecId: AUDIO_CODEC_SILENT,
        durationMs: 40,
        data: new Uint8Array(0),
      }),
    );
    assert.strictEqual(silentAudio.codecId, AUDIO_CODEC_SILENT);
    assert.strictEqual(silentAudio.data.byteLength, 0);

    const caption = {
      isFinal: true,
      lang: "en",
      text: "Let us derive Bayes theorem.",
    };
    assert.deepStrictEqual(decodeCaption(encodeCaption(caption)), caption);

    const recap = {
      slideIndex: 2,
      summary: "Covered gradient descent and learning rates.",
    };
    assert.deepStrictEqual(decodeAiRecap(encodeAiRecap(recap)), recap);

    const joinWithRoom = decodeJoin(
      encodeJoin({ role: "teacher", clientVersion: 100, roomCode: "room-101" }),
    );
    assert.deepStrictEqual(joinWithRoom, {
      role: "teacher",
      clientVersion: 100,
      roomCode: "room-101",
    });

    const legacyJoin = decodeJoin(new Uint8Array([0, 0, 100]));
    assert.deepStrictEqual(legacyJoin, {
      role: "student",
      clientVersion: 100,
      roomCode: undefined,
    });

    const joinWithIdentity = decodeJoin(
      encodeJoin({
        role: "student",
        clientVersion: 100,
        roomCode: "room-101",
        displayName: "Alex Rivera",
        clientId: "stu-42",
      }),
    );
    assert.deepStrictEqual(joinWithIdentity, {
      role: "student",
      clientVersion: 100,
      roomCode: "room-101",
      displayName: "Alex Rivera",
      clientId: "stu-42",
    });
  });

  it("should round-trip STUDENT_AUDIO, HAND_RAISE, MODERATION, ROSTER_UPDATE, and STUDENT_STATUS", () => {
    const opus = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const stAudio = decodeStudentAudio(
      encodeStudentAudio({
        codecId: 0,
        durationMs: 40,
        speakerId: "stu-42",
        data: opus,
      }),
    );
    assert.strictEqual(stAudio.codecId, 0);
    assert.strictEqual(stAudio.durationMs, 40);
    assert.strictEqual(stAudio.speakerId, "stu-42");
    assert.deepStrictEqual(stAudio.data, opus);

    assert.deepStrictEqual(decodeHandRaise(encodeHandRaise({ raised: true })), {
      raised: true,
    });

    const mod = {
      action: ModerationAction.ALLOW_MIC_ONE,
      targetId: "stu-42",
      enabled: true,
    };
    assert.deepStrictEqual(decodeModeration(encodeModeration(mod)), mod);

    const roster = {
      allowAllMics: false,
      requireApproval: true,
      activeSpeakerId: "stu-42",
      participants: [
        {
          id: "stu-42",
          name: "Alex Rivera",
          micAllowed: true,
          handRaised: true,
          admitted: true,
          speaking: true,
          kicked: false,
        },
        {
          id: "stu-99",
          name: "Sam Lee",
          micAllowed: false,
          handRaised: false,
          admitted: false,
          speaking: false,
          kicked: true,
        },
      ],
    };
    assert.deepStrictEqual(
      decodeRosterUpdate(encodeRosterUpdate(roster)),
      roster,
    );

    const status = {
      yourId: "stu-42",
      admitted: true,
      kicked: false,
      micAllowed: true,
      allowAllMics: false,
      handRaised: true,
      activeSpeakerId: "stu-42",
      activeSpeakerName: "Alex Rivera",
    };
    assert.deepStrictEqual(
      decodeStudentStatus(encodeStudentStatus(status)),
      status,
    );
  });
});

describe("Ramer-Douglas-Peucker (RDP) Simplification", () => {
  it("should reduce collinear points along a straight line to endpoints", () => {
    // WHY: Constant straight lines produce redundant packets that waste bandwidth
    const line = [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 20 },
      { x: 30, y: 30 },
      { x: 40, y: 40 },
    ];
    const simplified = simplifyRDP(line, 1.0);
    assert.strictEqual(simplified.length, 2);
    assert.deepStrictEqual(simplified[0], { x: 0, y: 0 });
    assert.deepStrictEqual(simplified[1], { x: 40, y: 40 });
  });

  it("should preserve sharp corners that exceed epsilon tolerance", () => {
    // WHY: Handwriting legibility requires preserving intentional sharp direction changes
    const corner = [
      { x: 0, y: 0 },
      { x: 50, y: 100 }, // Sharp peak
      { x: 100, y: 0 },
    ];
    const simplified = simplifyRDP(corner, 2.0);
    assert.strictEqual(simplified.length, 3);
    assert.deepStrictEqual(simplified[1], { x: 50, y: 100 });
  });

  it("should compute zero perpendicular distance for points directly on segment", () => {
    // WHY: Validates distance calculation correctness for collinear test cases
    const d = perpendicularDistance(
      { x: 5, y: 5 },
      { x: 0, y: 0 },
      { x: 10, y: 10 },
    );
    assert.ok(Math.abs(d) < 1e-6);
  });
});

describe("Protocol Edge Cases & Bounds Safety", () => {
  it("should clamp delta point batches to 255 points without uint8 wrap", () => {
    const ref = { x: 100, y: 100 };
    const manyPoints = Array.from({ length: 300 }, (_, i) => ({
      x: 100 + i,
      y: 100 + i,
    }));
    const encoded = encodeDeltaPoints(12, ref, manyPoints);
    const decoded = decodeDeltaPoints(encoded, ref);
    assert.strictEqual(decoded.points.length, 255);
    assert.deepStrictEqual(decoded.points[254], { x: 354, y: 354 });
  });

  it("should reject truncated SLIDE_CHANGE, JOIN, ROSTER_UPDATE, and STUDENT_STATUS frames", () => {
    const validSlide = encodeSlideChange({
      slideIndex: 1,
      totalSlides: 3,
      slideId: "slide-abc",
    });
    assert.throws(() => decodeSlideChange(validSlide.subarray(0, 7)));

    const validJoin = encodeJoin({
      role: "student",
      clientVersion: 100,
      roomCode: "room-long-name",
      displayName: "Alex",
    });
    assert.throws(() => decodeJoin(validJoin.subarray(0, 8)));

    const validRoster = encodeRosterUpdate({
      allowAllMics: false,
      requireApproval: true,
      activeSpeakerId: "stu-1",
      participants: [
        {
          id: "stu-1",
          name: "Alex",
          micAllowed: true,
          handRaised: false,
          admitted: true,
          speaking: false,
          kicked: false,
        },
      ],
    });
    assert.throws(() => decodeRosterUpdate(validRoster.subarray(0, 12)));

    const validStatus = encodeStudentStatus({
      yourId: "stu-1",
      admitted: true,
      kicked: false,
      micAllowed: false,
      allowAllMics: false,
      handRaised: false,
      activeSpeakerId: "stu-2",
      activeSpeakerName: "Sam",
    });
    assert.throws(() => decodeStudentStatus(validStatus.subarray(0, 6)));
  });
});
