/**
 * Low-bitrate Opus Audio Capture (Teacher) and 250ms Ring-Buffer AudioWorklet Playout (Student).
 * Uses Web Audio API + WebCodecs (AudioEncoder / AudioDecoder) with raw Opus frames
 * + VAD/DTX silence gating so audio fits cleanly under 24 kbps (64k) or 16 kbps (32k).
 */
import { AUDIO_CODEC_OPUS, AUDIO_CODEC_SILENT } from "@lowcast/shared";

const MIC_WORKLET_SOURCE = `
class LowCastMicProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetSamples = (options.processorOptions && options.processorOptions.targetSamples) || 1920;
    this.buffer = new Float32Array(this.targetSamples);
    this.offset = 0;

    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'setTargetSamples' && e.data.samples > 0) {
        this.targetSamples = e.data.samples;
        this.buffer = new Float32Array(this.targetSamples);
        this.offset = 0;
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;
    const channel = input[0];

    let i = 0;
    while (i < channel.length) {
      const remaining = this.targetSamples - this.offset;
      const copyCount = Math.min(remaining, channel.length - i);
      this.buffer.set(channel.subarray(i, i + copyCount), this.offset);
      this.offset += copyCount;
      i += copyCount;

      if (this.offset >= this.targetSamples) {
        const out = this.buffer;
        this.port.postMessage(out, [out.buffer]);
        this.buffer = new Float32Array(this.targetSamples);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('lowcast-mic-processor', LowCastMicProcessor);
`;

const PLAYOUT_WORKLET_SOURCE = `
class LowCastPlayoutProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const capacity = (options.processorOptions && options.processorOptions.capacitySamples) || 48000;
    this.targetBufferSamples = (options.processorOptions && options.processorOptions.targetBufferSamples) || 12000;
    this.ring = new Float32Array(capacity);
    this.capacity = capacity;
    this.writePtr = 0;
    this.readPtr = 0;
    this.available = 0;
    this.isBuffering = true;
    this.reportTick = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (msg.type === 'pcm' && msg.samples) {
        const samples = msg.samples;
        // Drop oldest samples if buffer overflows (> 1s) to prevent runaway latency
        if (this.available + samples.length > this.capacity) {
          const overflow = this.available + samples.length - this.capacity;
          this.readPtr = (this.readPtr + overflow) % this.capacity;
          this.available -= overflow;
        }
        for (let i = 0; i < samples.length; i++) {
          this.ring[this.writePtr] = samples[i];
          this.writePtr = (this.writePtr + 1) % this.capacity;
        }
        this.available += samples.length;
        // Trim excess drift if clock skew pushes buffer > 2x target (500ms)
        const maxHealthySamples = Math.min(this.capacity, this.targetBufferSamples * 2);
        if (!this.isBuffering && this.available > maxHealthySamples) {
          const trimTo = this.targetBufferSamples + 1920;
          const drop = this.available - trimTo;
          this.readPtr = (this.readPtr + drop) % this.capacity;
          this.available = trimTo;
        }
        const wasBuffering = this.isBuffering;
        if (this.isBuffering && this.available >= this.targetBufferSamples) {
          this.isBuffering = false;
        }
        if (wasBuffering !== this.isBuffering) {
          this.port.postMessage({ type: 'stats', available: this.available, isBuffering: this.isBuffering });
        }
      } else if (msg.type === 'reset') {
        this.writePtr = 0;
        this.readPtr = 0;
        this.available = 0;
        this.isBuffering = true;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const channel = output[0];

    const wasBuffering = this.isBuffering;
    if (this.isBuffering || this.available < channel.length) {
      channel.fill(0);
      if (!this.isBuffering && this.available === 0) {
        this.isBuffering = true;
      }
    } else {
      for (let i = 0; i < channel.length; i++) {
        channel[i] = this.ring[this.readPtr];
        this.readPtr = (this.readPtr + 1) % this.capacity;
      }
      this.available -= channel.length;
    }

    this.reportTick++;
    if (wasBuffering !== this.isBuffering || this.reportTick >= 8) {
      this.reportTick = 0;
      this.port.postMessage({ type: 'stats', available: this.available, isBuffering: this.isBuffering });
    }
    return true;
  }
}
registerProcessor('lowcast-playout-processor', LowCastPlayoutProcessor);
`;

function resampleLinear(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate) return input;
  const outLen = Math.round((input.length * toRate) / fromRate);
  const out = new Float32Array(outLen);
  const ratio = (input.length - 1) / Math.max(1, outLen - 1);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const next = Math.min(idx + 1, input.length - 1);
    out[i] = input[idx] * (1 - frac) + input[next] * frac;
  }
  return out;
}

export type AudioFrameCallback = (
  opusBytes: Uint8Array,
  durationMs: number,
  codecId: number,
) => void;

/**
 * Teacher microphone capture & Opus encoder with VAD silence gating.
 */
export class AudioCapturer {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private encoder: AudioEncoder | null = null;
  private workletUrl: string | null = null;
  private bitrateBps: number;
  private durationMs: number;
  private muted = false;
  private running = false;
  private frameCounter = 0;
  private totalSamplesEncoded = 0;
  private actualSampleRate = 48000;
  private silentFramesCount = 0;
  private lastSilentKeepaliveAt = 0;
  private readonly onFrame: AudioFrameCallback;

  constructor(
    bitrateBps: number,
    durationMs: number,
    onFrame: AudioFrameCallback,
  ) {
    this.bitrateBps = bitrateBps;
    this.durationMs = durationMs;
    this.onFrame = onFrame;
  }

  public static isSupported(): boolean {
    return (
      typeof AudioEncoder !== "undefined" &&
      typeof AudioData !== "undefined" &&
      typeof navigator !== "undefined" &&
      !!navigator.mediaDevices?.getUserMedia
    );
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
  }

  /**
   * Starts microphone capture and Opus encoding.
   */
  public async start(): Promise<void> {
    if (this.running) return;
    if (!AudioCapturer.isSupported()) {
      throw new Error(
        "WebCodecs AudioEncoder is not supported in this browser (use Chrome/Edge/Firefox).",
      );
    }

    this.muted = false;
    this.frameCounter = 0;
    this.totalSamplesEncoded = 0;
    this.silentFramesCount = 0;
    this.lastSilentKeepaliveAt = 0;

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 48000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    try {
      this.ctx = new AudioContext({ sampleRate: 48000 });
    } catch {
      this.ctx = new AudioContext();
    }
    this.actualSampleRate = this.ctx.sampleRate;
    await this.ctx.resume();

    const blob = new Blob([MIC_WORKLET_SOURCE], {
      type: "application/javascript",
    });
    this.workletUrl = URL.createObjectURL(blob);
    await this.ctx.audioWorklet.addModule(this.workletUrl);

    this.configureEncoder();

    const targetSamples = Math.round(
      (this.actualSampleRate * this.durationMs) / 1000,
    );
    this.workletNode = new AudioWorkletNode(this.ctx, "lowcast-mic-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: { targetSamples },
    });

    this.workletNode.port.onmessage = (e: MessageEvent<Float32Array>) => {
      if (
        !this.running ||
        this.muted ||
        !this.encoder ||
        this.encoder.state !== "configured"
      ) {
        return;
      }

      const rawSamples = e.data;
      let sumSq = 0;
      for (let i = 0; i < rawSamples.length; i++) {
        sumSq += rawSamples[i] * rawSamples[i];
      }
      const rms = Math.sqrt(sumSq / rawSamples.length);

      // VAD with 6-frame (~240ms) hangover before gating silence into 2-byte keepalives
      if (rms < 0.0035) {
        this.silentFramesCount++;
        if (this.silentFramesCount > 6) {
          const nowMs = performance.now();
          if (nowMs - this.lastSilentKeepaliveAt >= 240) {
            this.lastSilentKeepaliveAt = nowMs;
            this.onFrame(
              new Uint8Array(0),
              this.durationMs,
              AUDIO_CODEC_SILENT,
            );
          }
          this.frameCounter++;
          return;
        }
      } else {
        this.silentFramesCount = 0;
      }

      const samples =
        this.actualSampleRate === 48000
          ? rawSamples
          : resampleLinear(rawSamples, this.actualSampleRate, 48000);
      const timestampUs = Math.round(
        (this.totalSamplesEncoded * 1_000_000) / 48000,
      );
      this.totalSamplesEncoded += samples.length;
      this.frameCounter++;

      const audioData = new AudioData({
        format: "f32",
        sampleRate: 48000,
        numberOfFrames: samples.length,
        numberOfChannels: 1,
        timestamp: timestampUs,
        data: samples as unknown as BufferSource,
      });

      try {
        this.encoder.encode(audioData);
      } finally {
        audioData.close();
      }
    };

    const source = this.ctx.createMediaStreamSource(this.stream);
    const silence = this.ctx.createGain();
    silence.gain.value = 0;

    source.connect(this.workletNode);
    this.workletNode.connect(silence);
    silence.connect(this.ctx.destination);

    this.running = true;
  }

  private configureEncoder(): void {
    if (this.encoder && this.encoder.state !== "closed") {
      this.encoder.close();
    }

    const activeDurationMs = this.durationMs;
    this.encoder = new AudioEncoder({
      output: (chunk: EncodedAudioChunk) => {
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        const chunkMs = chunk.duration
          ? Math.round(chunk.duration / 1000)
          : activeDurationMs;
        this.onFrame(bytes, chunkMs || activeDurationMs, AUDIO_CODEC_OPUS);
      },
      error: (err: DOMException) => {
        console.error("[AudioCapturer] Encoder error:", err);
      },
    });

    this.encoder.configure({
      codec: "opus",
      sampleRate: 48000,
      numberOfChannels: 1,
      bitrate: this.bitrateBps,
      opus: {
        application: "voip",
        frameDuration: activeDurationMs * 1000,
      },
    } as AudioEncoderConfig);
  }

  /**
   * Dynamically switches bitrate & frame duration (e.g. 24 kbps / 40ms <-> 16 kbps / 60ms).
   */
  public setProfile(bitrateBps: number, durationMs: number): void {
    this.bitrateBps = bitrateBps;
    this.durationMs = durationMs;
    if (!this.running) return;

    const targetSamples = Math.round(
      (this.actualSampleRate * durationMs) / 1000,
    );
    this.workletNode?.port.postMessage({
      type: "setTargetSamples",
      samples: targetSamples,
    });
    this.configureEncoder();
  }

  public stop(): void {
    this.running = false;
    this.muted = false;
    this.frameCounter = 0;
    this.totalSamplesEncoded = 0;
    this.silentFramesCount = 0;
    this.lastSilentKeepaliveAt = 0;
    try {
      this.workletNode?.disconnect();
    } catch {
      // ignore
    }
    this.workletNode = null;

    if (this.encoder && this.encoder.state !== "closed") {
      this.encoder.close();
    }
    this.encoder = null;

    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }

    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }

    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
  }
}

interface PendingDecodeMeta {
  teacherTsMs: number;
  durationMs: number;
}

const registeredPlayoutWorklets = new WeakMap<AudioContext, Promise<void>>();

/**
 * Opus decoder + 250ms ring-buffer AudioWorklet playout acting as lecture Master Clock.
 */
export class AudioPlayoutEngine {
  private ctx: AudioContext | null = null;
  private ownsCtx = true;
  private decoder: AudioDecoder | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletUrl: string | null = null;
  private enabled = false;
  private muted = false;
  private gainNode: GainNode | null = null;

  private readonly targetBufferMs: number;
  private readonly pendingMeta: PendingDecodeMeta[] = [];
  private actualSampleRate = 48000;
  private bufferedSamples = 0;
  private isBuffering = true;

  private anchorCtxTime = 0;
  private anchorTeacherTs = 0;
  private hasAnchor = false;
  private lastEnqueuedTeacherTs = -1;
  private decodeTimestampUs = 0;
  private lastAudioArrivalMs = 0;
  private currentSpeakerId = "";
  private lastDecoderRecoveryAt = 0;

  constructor(targetBufferMs = 250) {
    this.targetBufferMs = targetBufferMs;
  }

  public resetClock(): void {
    this.hasAnchor = false;
    this.lastEnqueuedTeacherTs = -1;
    this.pendingMeta.length = 0;
    try {
      this.workletNode?.port.postMessage({ type: "reset" });
    } catch {
      // ignore
    }
  }

  public resetForSpeaker(speakerId: string): void {
    if (this.currentSpeakerId === speakerId) return;
    this.currentSpeakerId = speakerId;
    this.lastEnqueuedTeacherTs = -1;
    this.pendingMeta.length = 0;
    if (this.decoder && this.decoder.state !== "closed") {
      try {
        this.decoder.close();
      } catch {
        // ignore
      }
      this.initDecoder();
    }
  }

  public static isSupported(): boolean {
    return (
      typeof AudioDecoder !== "undefined" &&
      typeof EncodedAudioChunk !== "undefined"
    );
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  /**
   * Returns true if audio has arrived recently and is actively driving playback.
   */
  public isAudioActive(): boolean {
    return (
      this.enabled &&
      this.hasAnchor &&
      performance.now() - this.lastAudioArrivalMs < 2000
    );
  }

  public async enable(sharedCtx?: AudioContext): Promise<void> {
    if (!AudioPlayoutEngine.isSupported()) {
      throw new Error(
        "WebCodecs AudioDecoder is not supported in this browser.",
      );
    }

    if (!this.ctx) {
      if (sharedCtx) {
        this.ctx = sharedCtx;
        this.ownsCtx = false;
      } else {
        this.ownsCtx = true;
        try {
          this.ctx = new AudioContext({ sampleRate: 48000 });
        } catch {
          this.ctx = new AudioContext();
        }
      }
      this.actualSampleRate = this.ctx.sampleRate;
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : 1;
      this.gainNode.connect(this.ctx.destination);

      let modulePromise = registeredPlayoutWorklets.get(this.ctx);
      if (!modulePromise) {
        const blob = new Blob([PLAYOUT_WORKLET_SOURCE], {
          type: "application/javascript",
        });
        this.workletUrl = URL.createObjectURL(blob);
        modulePromise = this.ctx.audioWorklet.addModule(this.workletUrl);
        registeredPlayoutWorklets.set(this.ctx, modulePromise);
      }
      await modulePromise;

      const targetBufferSamples = Math.round(
        (this.actualSampleRate * this.targetBufferMs) / 1000,
      );
      this.workletNode = new AudioWorkletNode(
        this.ctx,
        "lowcast-playout-processor",
        {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: {
            capacitySamples: this.actualSampleRate, // 1s circular buffer
            targetBufferSamples,
          },
        },
      );
      this.workletNode.port.onmessage = (
        e: MessageEvent<{
          type: string;
          available: number;
          isBuffering: boolean;
        }>,
      ) => {
        if (e.data?.type === "stats") {
          this.bufferedSamples = e.data.available;
          this.isBuffering = e.data.isBuffering;
        }
      };
      this.workletNode.connect(this.gainNode);
    }
    if (!this.decoder || this.decoder.state === "closed") {
      this.initDecoder();
    }
    this.enabled = true;

    if (this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {});
    }
  }

  public isContextRunning(): boolean {
    return this.ctx?.state === "running";
  }

  public async resumeIfSuspended(): Promise<boolean> {
    if (!this.ctx) return false;
    if (this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch {
        return false;
      }
    }
    return this.ctx.state === "running";
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(muted ? 0 : 1, this.ctx.currentTime);
    }
  }

  public getAudioContext(): AudioContext | null {
    return this.ctx;
  }

  private initDecoder(): void {
    this.decoder = new AudioDecoder({
      output: (audioData: AudioData) => {
        const meta = this.pendingMeta.shift() ?? {
          teacherTsMs: 0,
          durationMs: 40,
        };
        this.handleDecodedAudio(audioData, meta);
      },
      error: (err: DOMException) => {
        console.warn("[AudioPlayout] Decoder error, resetting:", err);
        this.pendingMeta.length = 0;
        const now = performance.now();
        if (
          this.enabled &&
          this.ctx &&
          now - this.lastDecoderRecoveryAt > 250
        ) {
          this.lastDecoderRecoveryAt = now;
          try {
            if (this.decoder && this.decoder.state !== "closed") {
              this.decoder.close();
            }
          } catch {
            // ignore
          }
          this.initDecoder();
        }
      },
    });

    this.decoder.configure({
      codec: "opus",
      sampleRate: 48000,
      numberOfChannels: 1,
    });
  }

  /**
   * Feeds a received Opus AUDIO_CHUNK (or DTX silent keepalive) into the decoder/worklet ring buffer.
   */
  public pushFrame(
    teacherTsMs: number,
    durationMs: number,
    opusData: Uint8Array,
    codecId = AUDIO_CODEC_OPUS,
  ): void {
    this.lastAudioArrivalMs = performance.now();
    if (!this.enabled || !this.ctx) return;

    if (codecId === AUDIO_CODEC_SILENT || opusData.byteLength === 0) {
      if (this.hasAnchor) {
        const bufferedSec = this.bufferedSamples / this.actualSampleRate;
        this.anchorTeacherTs = teacherTsMs;
        this.anchorCtxTime = this.ctx.currentTime + bufferedSec;
      }
      return;
    }

    if (!this.decoder || this.decoder.state !== "configured") return;

    if (
      this.lastEnqueuedTeacherTs >= 0 &&
      teacherTsMs <= this.lastEnqueuedTeacherTs &&
      this.lastEnqueuedTeacherTs - teacherTsMs < 500
    ) {
      return;
    }
    this.lastEnqueuedTeacherTs = teacherTsMs;

    this.pendingMeta.push({ teacherTsMs, durationMs });
    const chunk = new EncodedAudioChunk({
      type: "key",
      timestamp: this.decodeTimestampUs,
      duration: durationMs * 1000,
      data: opusData as unknown as BufferSource,
    });
    this.decodeTimestampUs += durationMs * 1000;

    try {
      this.decoder.decode(chunk);
    } catch (err) {
      console.warn("[AudioPlayout] Decode rejected frame:", err);
      this.pendingMeta.pop();
    }
  }

  private handleDecodedAudio(
    audioData: AudioData,
    meta: PendingDecodeMeta,
  ): void {
    if (!this.ctx || !this.workletNode) {
      audioData.close();
      return;
    }

    const frames = audioData.numberOfFrames;
    const pcm48k = new Float32Array(frames);
    try {
      audioData.copyTo(pcm48k, { planeIndex: 0, format: "f32-planar" });
    } catch {
      audioData.copyTo(pcm48k, { planeIndex: 0, format: "f32" });
    } finally {
      audioData.close();
    }

    const pcm =
      this.actualSampleRate === 48000
        ? pcm48k
        : resampleLinear(pcm48k, 48000, this.actualSampleRate);

    this.workletNode.port.postMessage({ type: "pcm", samples: pcm }, [
      pcm.buffer,
    ]);

    const targetSamples = Math.round(
      (this.actualSampleRate * this.targetBufferMs) / 1000,
    );
    const effectiveSamples = this.isBuffering
      ? Math.max(this.bufferedSamples + pcm.length, targetSamples)
      : this.bufferedSamples + pcm.length;
    const bufferedSec = effectiveSamples / this.actualSampleRate;
    this.anchorCtxTime = this.ctx.currentTime + bufferedSec;
    this.anchorTeacherTs = meta.teacherTsMs;
    this.hasAnchor = true;
  }

  /**
   * Returns current teacher lecture clock (ms) synchronized to audio speaker output.
   */
  public getLectureClockMs(): number | null {
    if (!this.ctx || !this.hasAnchor) return null;
    return (
      this.anchorTeacherTs + (this.ctx.currentTime - this.anchorCtxTime) * 1000
    );
  }

  /**
   * Returns current queued audio jitter buffer depth in ms.
   */
  public getBufferLevelMs(): number {
    if (!this.enabled) return this.targetBufferMs;
    return Math.max(
      0,
      Math.round((this.bufferedSamples / this.actualSampleRate) * 1000),
    );
  }

  public stop(): void {
    this.enabled = false;
    this.hasAnchor = false;
    this.pendingMeta.length = 0;
    try {
      this.workletNode?.port.postMessage({ type: "reset" });
      this.workletNode?.disconnect();
    } catch {
      // ignore
    }
    this.workletNode = null;
    if (this.decoder && this.decoder.state !== "closed") {
      this.decoder.close();
    }
    this.decoder = null;
    if (this.ctx) {
      if (this.ownsCtx) {
        void this.ctx.close();
      }
      this.ctx = null;
    }
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
  }
}
