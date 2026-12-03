/**
 * Low-bitrate Opus Audio Capture (Teacher) and 250ms Jitter-Buffered Playout (Student).
 * Uses Web Audio API + WebCodecs (AudioEncoder / AudioDecoder) with raw Opus frames
 * so audio fits cleanly into 24 kbps (64k profile) or 16 kbps (32k profile).
 */

const WORKLET_SOURCE = `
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

export type AudioFrameCallback = (opusBytes: Uint8Array, durationMs: number) => void;

/**
 * Teacher microphone capture & Opus encoder.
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
  private readonly onFrame: AudioFrameCallback;

  constructor(bitrateBps: number, durationMs: number, onFrame: AudioFrameCallback) {
    this.bitrateBps = bitrateBps;
    this.durationMs = durationMs;
    this.onFrame = onFrame;
  }

  public static isSupported(): boolean {
    return (
      typeof AudioEncoder !== 'undefined' &&
      typeof AudioData !== 'undefined' &&
      typeof navigator !== 'undefined' &&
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
      throw new Error('WebCodecs AudioEncoder is not supported in this browser (use Chrome/Edge/Firefox).');
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 48000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.ctx = new AudioContext({ sampleRate: 48000 });
    await this.ctx.resume();

    const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
    this.workletUrl = URL.createObjectURL(blob);
    await this.ctx.audioWorklet.addModule(this.workletUrl);

    this.configureEncoder();

    const targetSamples = Math.round((48000 * this.durationMs) / 1000);
    this.workletNode = new AudioWorkletNode(this.ctx, 'lowcast-mic-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: { targetSamples },
    });

    this.workletNode.port.onmessage = (e: MessageEvent<Float32Array>) => {
      if (!this.running || this.muted || !this.encoder || this.encoder.state !== 'configured') {
        return;
      }
      const samples = e.data;
      const timestampUs = this.frameCounter * this.durationMs * 1000;
      this.frameCounter++;

      const audioData = new AudioData({
        format: 'f32',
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
    if (this.encoder && this.encoder.state !== 'closed') {
      this.encoder.close();
    }

    const activeDurationMs = this.durationMs;
    this.encoder = new AudioEncoder({
      output: (chunk: EncodedAudioChunk) => {
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        const chunkMs = chunk.duration ? Math.round(chunk.duration / 1000) : activeDurationMs;
        this.onFrame(bytes, chunkMs || activeDurationMs);
      },
      error: (err: DOMException) => {
        console.error('[AudioCapturer] Encoder error:', err);
      },
    });

    this.encoder.configure({
      codec: 'opus',
      sampleRate: 48000,
      numberOfChannels: 1,
      bitrate: this.bitrateBps,
      opus: {
        application: 'voip',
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

    const targetSamples = Math.round((48000 * durationMs) / 1000);
    this.workletNode?.port.postMessage({ type: 'setTargetSamples', samples: targetSamples });
    this.configureEncoder();
  }

  public stop(): void {
    this.running = false;
    try {
      this.workletNode?.disconnect();
    } catch {
      // ignore
    }
    this.workletNode = null;

    if (this.encoder && this.encoder.state !== 'closed') {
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

interface BufferedAudioChunk {
  buffer: AudioBuffer;
  teacherTsMs: number;
  durationMs: number;
}

/**
 * Student Opus decoder + 250ms playout jitter buffer acting as the lecture Master Clock.
 */
export class AudioPlayoutEngine {
  private ctx: AudioContext | null = null;
  private decoder: AudioDecoder | null = null;
  private enabled = false;
  private muted = false;
  private gainNode: GainNode | null = null;

  private readonly targetBufferMs: number;
  private readonly pendingMeta: PendingDecodeMeta[] = [];
  private readonly prebuffer: BufferedAudioChunk[] = [];
  private prebufferedMs = 0;
  private isBuffering = true;

  private nextPlayCtxTime = 0;
  private anchorCtxTime = 0;
  private anchorTeacherTs = 0;
  private hasAnchor = false;
  private lastEnqueuedTeacherTs = -1;
  private decodeTimestampUs = 0;
  private lastAudioArrivalMs = 0;

  constructor(targetBufferMs = 250) {
    this.targetBufferMs = targetBufferMs;
  }

  public static isSupported(): boolean {
    return typeof AudioDecoder !== 'undefined' && typeof EncodedAudioChunk !== 'undefined';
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
    return this.enabled && this.hasAnchor && performance.now() - this.lastAudioArrivalMs < 2000;
  }

  public async enable(): Promise<void> {
    if (!AudioPlayoutEngine.isSupported()) {
      throw new Error('WebCodecs AudioDecoder is not supported in this browser.');
    }

    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48000 });
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : 1;
      this.gainNode.connect(this.ctx.destination);
    }
    await this.ctx.resume();

    if (!this.decoder || this.decoder.state === 'closed') {
      this.initDecoder();
    }
    this.enabled = true;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(muted ? 0 : 1, this.ctx.currentTime);
    }
  }

  private initDecoder(): void {
    this.decoder = new AudioDecoder({
      output: (audioData: AudioData) => {
        const meta = this.pendingMeta.shift() ?? { teacherTsMs: 0, durationMs: 40 };
        this.handleDecodedAudio(audioData, meta);
      },
      error: (err: DOMException) => {
        console.warn('[AudioPlayout] Decoder error, resetting:', err);
        this.pendingMeta.length = 0;
      },
    });

    this.decoder.configure({
      codec: 'opus',
      sampleRate: 48000,
      numberOfChannels: 1,
    });
  }

  /**
   * Feeds a received Opus AUDIO_CHUNK into the decoder and 250ms jitter buffer.
   */
  public pushFrame(teacherTsMs: number, durationMs: number, opusData: Uint8Array): void {
    this.lastAudioArrivalMs = performance.now();
    if (!this.enabled || !this.decoder || this.decoder.state !== 'configured') return;

    // Deduplicate stale frames unless teacher clock reset (e.g. page reload)
    if (
      this.lastEnqueuedTeacherTs >= 0 &&
      teacherTsMs <= this.lastEnqueuedTeacherTs &&
      this.lastEnqueuedTeacherTs - teacherTsMs < 3000
    ) {
      return;
    }
    this.lastEnqueuedTeacherTs = teacherTsMs;

    this.pendingMeta.push({ teacherTsMs, durationMs });
    const chunk = new EncodedAudioChunk({
      type: 'key',
      timestamp: this.decodeTimestampUs,
      duration: durationMs * 1000,
      data: opusData as unknown as BufferSource,
    });
    this.decodeTimestampUs += durationMs * 1000;

    try {
      this.decoder.decode(chunk);
    } catch (err) {
      console.warn('[AudioPlayout] Decode rejected frame:', err);
      this.pendingMeta.pop();
    }
  }

  private handleDecodedAudio(audioData: AudioData, meta: PendingDecodeMeta): void {
    if (!this.ctx || !this.gainNode) {
      audioData.close();
      return;
    }

    const frames = audioData.numberOfFrames;
    const pcm = new Float32Array(frames);
    try {
      audioData.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
    } catch {
      audioData.copyTo(pcm, { planeIndex: 0, format: 'f32' });
    } finally {
      audioData.close();
    }

    const audioBuffer = this.ctx.createBuffer(1, frames, 48000);
    audioBuffer.copyToChannel(pcm, 0);

    if (this.isBuffering) {
      this.prebuffer.push({
        buffer: audioBuffer,
        teacherTsMs: meta.teacherTsMs,
        durationMs: meta.durationMs,
      });
      this.prebufferedMs += meta.durationMs;

      if (this.prebufferedMs >= this.targetBufferMs) {
        this.isBuffering = false;
        this.nextPlayCtxTime = this.ctx.currentTime + 0.02;
        while (this.prebuffer.length > 0) {
          this.scheduleChunk(this.prebuffer.shift()!);
        }
        this.prebufferedMs = 0;
      }
      return;
    }

    // Underrun recovery: re-enter jitter buffering if playout cursor fell behind
    if (this.ctx.currentTime > this.nextPlayCtxTime + 0.08) {
      this.isBuffering = true;
      this.prebuffer.push({
        buffer: audioBuffer,
        teacherTsMs: meta.teacherTsMs,
        durationMs: meta.durationMs,
      });
      this.prebufferedMs = meta.durationMs;
      return;
    }

    this.scheduleChunk({
      buffer: audioBuffer,
      teacherTsMs: meta.teacherTsMs,
      durationMs: meta.durationMs,
    });
  }

  private scheduleChunk(item: BufferedAudioChunk): void {
    if (!this.ctx || !this.gainNode) return;

    const startTime = Math.max(this.ctx.currentTime + 0.01, this.nextPlayCtxTime);
    const src = this.ctx.createBufferSource();
    src.buffer = item.buffer;
    src.connect(this.gainNode);
    src.start(startTime);

    this.anchorCtxTime = startTime;
    this.anchorTeacherTs = item.teacherTsMs;
    this.hasAnchor = true;
    this.nextPlayCtxTime = startTime + item.buffer.duration;
  }

  /**
   * Returns current teacher lecture clock (ms) synchronized to audio speaker output.
   */
  public getLectureClockMs(): number | null {
    if (!this.ctx || !this.hasAnchor) return null;
    return this.anchorTeacherTs + (this.ctx.currentTime - this.anchorCtxTime) * 1000;
  }

  /**
   * Returns current queued audio jitter buffer depth in ms.
   */
  public getBufferLevelMs(): number {
    if (!this.enabled) return this.targetBufferMs;
    if (this.isBuffering) return Math.round(this.prebufferedMs);
    if (!this.ctx) return 0;
    return Math.max(0, Math.round((this.nextPlayCtxTime - this.ctx.currentTime) * 1000));
  }

  public stop(): void {
    this.enabled = false;
    this.hasAnchor = false;
    this.prebuffer.length = 0;
    this.pendingMeta.length = 0;
    if (this.decoder && this.decoder.state !== 'closed') {
      this.decoder.close();
    }
    this.decoder = null;
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
