/**
 * Server-side Gemini Multimodal & Live Caption Companion for LowCast.
 * - Runs 1 Gemini stream/request per active room (not per student).
 * - Wraps raw 40ms Opus packets into minimal OggOpus for audio transcription.
 * - Broadcasts <1 kbps CAPTION and AI_RECAP frames through BandwidthGovernor.
 * - Answers student Slide + Ink Q&A via POST /ai/ask.
 */
import {
  EventType,
  AUDIO_CODEC_SILENT,
  decodeAudioChunk,
  encodeCaption,
  encodeAiRecap,
  packFrame,
} from "@lowcast/shared";
import { LectureStore } from "./state.js";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

export function isGeminiReady(): boolean {
  return GEMINI_API_KEY.length > 0;
}

// Standard Ogg CRC-32 lookup table (polynomial 0x04c11db7, non-reflected)
const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000) !== 0 ? (r << 1) ^ 0x04c11db7 : r << 1;
    }
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc32(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ data[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function buildOggPage(
  packets: Uint8Array[],
  granulePos: bigint,
  serial: number,
  pageSeq: number,
  headerType: number,
): Uint8Array {
  const segments: number[] = [];
  let bodyLen = 0;
  for (const pkt of packets) {
    bodyLen += pkt.byteLength;
    let remaining = pkt.byteLength;
    while (remaining >= 255) {
      segments.push(255);
      remaining -= 255;
    }
    segments.push(remaining);
  }

  const page = new Uint8Array(27 + segments.length + bodyLen);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  page[4] = 0; // version
  page[5] = headerType;
  view.setBigUint64(6, granulePos, true);
  view.setUint32(14, serial, true);
  view.setUint32(18, pageSeq, true);
  view.setUint32(22, 0, true); // CRC placeholder
  page[26] = segments.length;
  for (let i = 0; i < segments.length; i++) {
    page[27 + i] = segments[i];
  }

  let offset = 27 + segments.length;
  for (const pkt of packets) {
    page.set(pkt, offset);
    offset += pkt.byteLength;
  }

  view.setUint32(22, oggCrc32(page), true);
  return page;
}

/**
 * Wraps raw 48kHz mono Opus frames into a valid OggOpus container for Gemini audio input.
 */
export function wrapOpusFramesToOgg(
  frames: Uint8Array[],
  durationMs = 40,
): Uint8Array {
  const serial = 0x4c4f5743; // "LOWC"
  const opusHead = new Uint8Array(19);
  const hv = new DataView(opusHead.buffer);
  opusHead.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
  opusHead[8] = 1; // version
  opusHead[9] = 1; // mono
  hv.setUint16(10, 312, true); // pre-skip
  hv.setUint32(12, 48000, true);
  hv.setInt16(16, 0, true);
  opusHead[18] = 0;

  const vendor = new TextEncoder().encode("LowCast");
  const opusTags = new Uint8Array(8 + 4 + vendor.byteLength + 4);
  const tv = new DataView(opusTags.buffer);
  opusTags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0); // "OpusTags"
  tv.setUint32(8, vendor.byteLength, true);
  opusTags.set(vendor, 12);
  tv.setUint32(12 + vendor.byteLength, 0, true);

  const pages: Uint8Array[] = [
    buildOggPage([opusHead], 0n, serial, 0, 0x02),
    buildOggPage([opusTags], 0n, serial, 1, 0x00),
  ];

  const samplesPerFrame = BigInt(Math.round((48000 * durationMs) / 1000));
  let pageSeq = 2;
  let granulePos = 0n;
  let batch: Uint8Array[] = [];
  let batchSegments = 0;

  for (let i = 0; i < frames.length; i++) {
    const pkt = frames[i];
    const segs = Math.floor(pkt.byteLength / 255) + 1;
    if (batch.length > 0 && batchSegments + segs > 255) {
      pages.push(buildOggPage(batch, granulePos, serial, pageSeq++, 0x00));
      batch = [];
      batchSegments = 0;
    }
    batch.push(pkt);
    batchSegments += segs;
    granulePos += samplesPerFrame;
  }

  if (batch.length > 0 || pages.length === 2) {
    pages.push(buildOggPage(batch, granulePos, serial, pageSeq, 0x04));
  }

  let totalBytes = 0;
  for (const p of pages) totalBytes += p.byteLength;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const p of pages) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

interface RoomAiContext {
  pendingOpusFrames: Uint8Array[];
  frameDurationMs: number;
  recentTranscripts: string[];
  recapBullets: string[];
  inFlight: boolean;
  lastRunAt: number;
}

export class GeminiRoomAssistant {
  private readonly rooms = new Map<string, RoomAiContext>();
  private readonly onBroadcast: (
    roomCode: string,
    type: EventType,
    frame: Uint8Array,
  ) => void;

  constructor(
    onBroadcast: (roomCode: string, type: EventType, frame: Uint8Array) => void,
  ) {
    this.onBroadcast = onBroadcast;
  }

  private getRoom(roomCode: string): RoomAiContext {
    let ctx = this.rooms.get(roomCode);
    if (!ctx) {
      ctx = {
        pendingOpusFrames: [],
        frameDurationMs: 40,
        recentTranscripts: [],
        recapBullets: [],
        inFlight: false,
        lastRunAt: Date.now(),
      };
      this.rooms.set(roomCode, ctx);
    }
    return ctx;
  }

  public resetRoom(roomCode: string): void {
    this.rooms.delete(roomCode);
  }

  public ingestAudioFrame(
    roomCode: string,
    payload: Uint8Array,
    store: LectureStore,
  ): void {
    if (!isGeminiReady()) return;

    const decoded = decodeAudioChunk(payload);
    const room = this.getRoom(roomCode);
    const elapsed = Date.now() - room.lastRunAt;
    if (
      decoded.codecId === AUDIO_CODEC_SILENT ||
      decoded.data.byteLength === 0
    ) {
      if (
        !room.inFlight &&
        room.pendingOpusFrames.length >= 15 &&
        elapsed >= 1500
      ) {
        void this.flushAudioBatch(roomCode, room, store);
      }
      return;
    }

    room.frameDurationMs = decoded.durationMs || 40;
    room.pendingOpusFrames.push(new Uint8Array(decoded.data));

    // Process roughly every ~4 seconds without overlapping API calls
    if (
      !room.inFlight &&
      room.pendingOpusFrames.length >= 60 &&
      elapsed >= 4000
    ) {
      void this.flushAudioBatch(roomCode, room, store);
    }
  }

  private async flushAudioBatch(
    roomCode: string,
    room: RoomAiContext,
    store: LectureStore,
  ): Promise<void> {
    room.inFlight = true;
    room.lastRunAt = Date.now();
    const frames = room.pendingOpusFrames.splice(
      0,
      room.pendingOpusFrames.length,
    );

    try {
      const oggBytes = wrapOpusFramesToOgg(frames, room.frameDurationMs);
      const audioB64 = Buffer.from(oggBytes).toString("base64");
      const slideWebP = store.getActiveSlidePreviewWebP();
      const { slideIndex } = store.getSlideSummary();

      const parts: Array<Record<string, unknown>> = [
        {
          text:
            "Transcribe this short live lecture audio clip concisely. " +
            'Return strict JSON: {"caption": "<short spoken caption>", "recapBullet": "<1 concise key takeaway or empty string>"}.',
        },
        { inlineData: { mimeType: "audio/ogg", data: audioB64 } },
      ];

      if (slideWebP) {
        parts.push({
          inlineData: {
            mimeType: "image/webp",
            data: Buffer.from(slideWebP).toString("base64"),
          },
        });
      }

      const result = await this.callGemini(parts, true);
      if (!result.text) return;

      const cleanedJson = result.text
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "");
      const parsed = JSON.parse(cleanedJson) as {
        caption?: string;
        recapBullet?: string;
      };
      const captionText = (parsed.caption || "").trim();
      if (captionText) {
        room.recentTranscripts.push(captionText);
        if (room.recentTranscripts.length > 20) room.recentTranscripts.shift();

        const captionPayload = encodeCaption({
          isFinal: true,
          lang: "en",
          text: captionText,
        });
        const captionFrame = packFrame(
          EventType.CAPTION,
          0,
          Date.now(),
          captionPayload,
        );
        store.recordAndAssignSequence(captionFrame);
        this.onBroadcast(roomCode, EventType.CAPTION, captionFrame);
      }

      const bullet = (parsed.recapBullet || "").trim();
      if (bullet) {
        room.recapBullets.push(`• ${bullet}`);
        if (room.recapBullets.length > 4) room.recapBullets.shift();

        const recapPayload = encodeAiRecap({
          slideIndex,
          summary: room.recapBullets.join("\n"),
        });
        const recapFrame = packFrame(
          EventType.AI_RECAP,
          0,
          Date.now(),
          recapPayload,
        );
        store.recordAndAssignSequence(recapFrame);
        this.onBroadcast(roomCode, EventType.AI_RECAP, recapFrame);
      }
    } catch (err) {
      console.warn("[Gemini] Live caption batch skipped:", err);
    } finally {
      room.inFlight = false;
    }
  }

  public async answerQuestion(
    roomCode: string,
    question: string,
    store: LectureStore,
  ): Promise<string> {
    if (!isGeminiReady()) {
      return "Gemini API key is not configured on the relay server (set GEMINI_API_KEY in .env).";
    }

    const room = this.getRoom(roomCode);
    const slideWebP = store.getActiveSlidePreviewWebP();
    const { slideIndex, totalSlides } = store.getSlideSummary();
    const transcriptContext = room.recentTranscripts.slice(-10).join(" ");

    const textPrompt =
      `You are LowCast AI, a helpful and concise classroom assistant. Active slide: ${slideIndex + 1}/${totalSlides}.\n` +
      (transcriptContext
        ? `Recent teacher speech: "${transcriptContext}"\n`
        : "") +
      (!slideWebP && !transcriptContext
        ? "Note: No slide image or speech transcript is loaded yet, so answer the student's question directly from general knowledge unless they ask specifically about slide contents.\n"
        : "") +
      `Student question: "${question}"\nAnswer clearly in 2-4 short sentences.`;

    const parts: Array<Record<string, unknown>> = [{ text: textPrompt }];
    if (slideWebP) {
      parts.push({
        inlineData: {
          mimeType: "image/webp",
          data: Buffer.from(slideWebP).toString("base64"),
        },
      });
    }

    let result = await this.callGemini(parts, false);

    // Fallback to text-only if the selected Gemini model rejects inline WebP (HTTP 400)
    if (!result.text && slideWebP && result.status === 400) {
      result = await this.callGemini([{ text: textPrompt }], false);
    }

    if (result.text) return result.text;
    return result.error || "Sorry, I could not generate an answer right now.";
  }

  private async callGemini(
    parts: Array<Record<string, unknown>>,
    jsonMode: boolean,
  ): Promise<{ text: string | null; status?: number; error?: string }> {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const generationConfig: Record<string, unknown> = {
      temperature: 0.2,
      maxOutputTokens: 1024,
      ...(jsonMode ? { responseMimeType: "application/json" } : {}),
      ...(GEMINI_MODEL.includes("2.5-flash")
        ? { thinkingConfig: { thinkingBudget: 0 } }
        : {}),
    };
    const body: Record<string, unknown> = {
      contents: [{ role: "user", parts }],
      generationConfig,
    };

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });

      if (!res.ok) {
        const errBody = await res.text();
        console.warn(`[Gemini] HTTP ${res.status}: ${errBody}`);
        let apiMsg = `HTTP ${res.status}`;
        try {
          const parsedErr = JSON.parse(errBody) as {
            error?: { message?: string };
          };
          if (parsedErr.error?.message) {
            apiMsg = `HTTP ${res.status}: ${parsedErr.error.message}`;
          }
        } catch {
          // Keep status code only
        }
        return { text: null, status: res.status, error: `AI error (${apiMsg})` };
      }

      const data = (await res.json()) as {
        candidates?: Array<{
          finishReason?: string;
          content?: {
            parts?: Array<{ text?: string; thought?: boolean }>;
          };
        }>;
      };
      const candidate = data.candidates?.[0];
      const outParts = candidate?.content?.parts || [];
      const textParts = outParts
        .filter((p) => typeof p.text === "string" && !p.thought)
        .map((p) => p.text!.trim())
        .filter(Boolean);
      const fallbackParts = outParts
        .filter((p) => typeof p.text === "string")
        .map((p) => p.text!.trim())
        .filter(Boolean);

      const text = (textParts.length > 0 ? textParts : fallbackParts).join("\n");
      if (!text) {
        const reason = candidate?.finishReason || "EMPTY";
        return {
          text: null,
          error: `AI returned no text (reason: ${reason}).`,
        };
      }
      return { text };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn("[Gemini] Request error:", msg);
      return { text: null, error: `AI request failed: ${msg}` };
    }
  }
}
