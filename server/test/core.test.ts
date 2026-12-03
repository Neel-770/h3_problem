import { describe, it } from "node:test";
import assert from "node:assert";
import {
  EventType,
  SlideQuality,
  packFrame,
  encodeSlideChange,
  encodeSlideData,
  decodeSlideData,
} from "@lowcast/shared";
import { BandwidthGovernor } from "../src/governor.js";
import { LectureStore } from "../src/state.js";
import { wrapOpusFramesToOgg } from "../src/gemini.js";
import { TelemetryTracker } from "../../client/src/telemetry.js";

describe("BandwidthGovernor", () => {
  it("delivers >1200B slide frames in 32 kbps mode without deadlocking", async () => {
    const sent: Uint8Array[] = [];
    const gov = new BandwidthGovernor(32_000, (f) => {
      sent.push(f);
      return true;
    });

    const bigChunk = encodeSlideData({
      slideIndex: 0,
      quality: SlideQuality.FULL,
      chunkIndex: 0,
      totalChunks: 1,
      data: new Uint8Array(1400).fill(0x2a),
    });
    const frame = packFrame(EventType.SLIDE_DATA, 1, 100, bigChunk);
    assert.strictEqual(frame.byteLength, 1416);

    gov.enqueue(EventType.SLIDE_DATA, frame);
    assert.strictEqual(sent.length, 0);

    await new Promise((r) => setTimeout(r, 420));
    gov.clear();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].byteLength, 1416);
  });

  it("drops an entire (slideIndex, quality) group on P3 overflow instead of leaving partial slides", () => {
    const sent: Uint8Array[] = [];
    const gov = new BandwidthGovernor(64_000, (f) => {
      sent.push(f);
      return true;
    });

    // Enqueue 1200 chunks of slide 0 preview (each 100B so >= 1200 queued triggers eviction)
    for (let i = 0; i < 1205; i++) {
      const slideIdx = i < 10 ? 0 : i;
      const payload = encodeSlideData({
        slideIndex: slideIdx,
        quality: SlideQuality.PREVIEW,
        chunkIndex: i < 10 ? i : 0,
        totalChunks: i < 10 ? 10 : 1,
        data: new Uint8Array(200).fill(1),
      });
      gov.enqueue(
        EventType.SLIDE_DATA,
        packFrame(EventType.SLIDE_DATA, i + 1, 100, payload),
      );
    }
    gov.clear();
    assert.ok(gov.droppedFrames >= 10);
  });
});

describe("LectureStore", () => {
  it("purges stale trailing chunks when chunkIndex 0 of same slide/quality arrives", () => {
    const store = new LectureStore();
    for (let i = 0; i < 3; i++) {
      const p = encodeSlideData({
        slideIndex: 0,
        quality: SlideQuality.FULL,
        chunkIndex: i,
        totalChunks: 3,
        data: new Uint8Array([i]),
      });
      store.recordAndAssignSequence(packFrame(EventType.SLIDE_DATA, 0, 10, p));
    }

    // Replace slide 0 FULL with a 1-chunk slide
    const replacement = encodeSlideData({
      slideIndex: 0,
      quality: SlideQuality.FULL,
      chunkIndex: 0,
      totalChunks: 1,
      data: new Uint8Array([99]),
    });
    store.recordAndAssignSequence(
      packFrame(EventType.SLIDE_DATA, 0, 20, replacement),
    );

    const catchup = store.getCatchupFrames();
    const slideFrames = catchup.filter((f) => f[0] === EventType.SLIDE_DATA);
    assert.strictEqual(slideFrames.length, 1);
    const decoded = decodeSlideData(slideFrames[0].subarray(9));
    assert.strictEqual(decoded.data[0], 99);
  });

  it("falls back to FULL quality WebP in getActiveSlidePreviewWebP when PREVIEW was skipped", () => {
    const store = new LectureStore();
    const fullBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]);
    const p = encodeSlideData({
      slideIndex: 0,
      quality: SlideQuality.FULL,
      chunkIndex: 0,
      totalChunks: 1,
      data: fullBytes,
    });
    store.recordAndAssignSequence(packFrame(EventType.SLIDE_DATA, 0, 10, p));
    assert.deepStrictEqual(store.getActiveSlidePreviewWebP(), fullBytes);
  });

  it("includes background slides in catchup frames for late joiners", () => {
    const store = new LectureStore();
    const p0 = encodeSlideData({
      slideIndex: 0,
      quality: SlideQuality.PREVIEW,
      chunkIndex: 0,
      totalChunks: 1,
      data: new Uint8Array([1, 2]),
    });
    const p1 = encodeSlideData({
      slideIndex: 1,
      quality: SlideQuality.PREVIEW,
      chunkIndex: 0,
      totalChunks: 1,
      data: new Uint8Array([3, 4]),
    });
    store.recordAndAssignSequence(packFrame(EventType.SLIDE_DATA, 0, 10, p0));
    store.recordAndAssignSequence(packFrame(EventType.SLIDE_DATA, 0, 20, p1));
    store.recordAndAssignSequence(
      packFrame(
        EventType.SLIDE_CHANGE,
        0,
        30,
        encodeSlideChange({
          slideIndex: 1,
          totalSlides: 2,
          slideId: "slide-2",
        }),
      ),
    );

    const catchup = store.getCatchupFrames();
    const slideIndices = catchup
      .filter((f) => f[0] === EventType.SLIDE_DATA)
      .map((f) => decodeSlideData(f.subarray(9)).slideIndex);
    assert.deepStrictEqual(slideIndices, [1, 0]);
  });
});

describe("Gemini OggOpus Wrapper", () => {
  it("splits >255 Opus frames across multiple Ogg pages without uint8 segment overflow", () => {
    const frames = Array.from({ length: 300 }, () =>
      new Uint8Array(40).fill(7),
    );
    const ogg = wrapOpusFramesToOgg(frames, 40);

    let offset = 0;
    let pageCount = 0;
    while (offset < ogg.byteLength) {
      assert.strictEqual(
        String.fromCharCode(...ogg.subarray(offset, offset + 4)),
        "OggS",
      );
      const segCount = ogg[offset + 26];
      assert.ok(segCount <= 255);
      let bodyLen = 0;
      for (let i = 0; i < segCount; i++) {
        bodyLen += ogg[offset + 27 + i];
      }
      offset += 27 + segCount + bodyLen;
      pageCount++;
    }
    assert.strictEqual(offset, ogg.byteLength);
    assert.ok(pageCount >= 4); // OpusHead + OpusTags + >= 2 audio pages
  });
});

describe("TelemetryTracker", () => {
  it("does not count priority-reordered P3 frames or late-join initial seq as packet loss", () => {
    const tracker = new TelemetryTracker();
    // Late-join initial live seq=500, followed by older catchup seq=10
    tracker.recordFrame(EventType.AUDIO_CHUNK, 160, 500);
    tracker.recordFrame(EventType.SLIDE_DATA, 500, 10);
    // P0 seq=502 arrives before P3 seq=501
    tracker.recordFrame(EventType.AUDIO_CHUNK, 160, 502);
    tracker.recordFrame(EventType.SLIDE_DATA, 500, 501);

    const metrics = tracker.tick();
    assert.strictEqual(metrics.packetLossPercent, 0);
  });
});
