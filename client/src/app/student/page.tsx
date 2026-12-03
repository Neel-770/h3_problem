"use client";

import { useEffect, useRef, useState, useCallback, FormEvent } from "react";
import { useRouter } from "next/navigation";
import {
  Radio,
  GraduationCap,
  Volume2,
  VolumeX,
  Captions,
  Sparkles,
  Terminal,
  Maximize2,
  Minimize2,
  PhoneOff,
  Send,
  X,
  Trash2,
  Zap,
  Mic,
  MicOff,
  Hand,
  UserX,
  Clock,
  ArrowLeft,
  RefreshCw,
} from "lucide-react";
import {
  EventType,
  EventHeader,
  SlideQuality,
  ToolType,
  ActiveConfig,
  DEFAULT_CONFIG,
  TelemetryMetrics,
  StudentStatusPayload,
  decodeStrokeStart,
  decodeDeltaPoints,
  decodeStrokeEnd,
  decodeSlideChange,
  decodeSlideData,
  decodePointer,
  decodeHeartbeat,
  decodeClear,
  decodeAudioChunk,
  decodeCaption,
  decodeAiRecap,
  decodeStudentAudio,
  decodeStudentStatus,
  encodeHandRaise,
  encodeStudentAudio,
} from "@lowcast/shared";
import { NetworkClient } from "@/network";
import { TelemetryTracker } from "@/telemetry";
import { AudioCapturer, AudioPlayoutEngine } from "@/audio";
import {
  formatStrokeColor,
  drawSegment,
  drawSmoothSegment,
  renderFullStroke,
  ActiveStroke,
} from "@/ink";
import {
  saveStudentSlide,
  loadStudentSlides,
  clearStudentSlides,
} from "@/storage";
import { getCurrentSession, refreshAuthSession, signOut } from "@/auth";

interface CachedSlide {
  preview?: CanvasImageSource;
  full?: CanvasImageSource;
  fromIdb?: boolean;
}

interface QueuedVisualEvent {
  header: EventHeader;
  payload: Uint8Array;
  enqueuedAt: number;
}

interface StudentLogItem {
  id: number;
  seq: number;
  timestamp: number;
  typeName: string;
  detail: string;
}

function getStableClientId(userId?: string, isDemo?: boolean): string {
  if (userId && !isDemo) return userId;
  try {
    const existing = sessionStorage.getItem("lowcast_tab_uid");
    if (existing) return existing;
    const created = `stu_${Math.random().toString(36).slice(2, 9)}`;
    sessionStorage.setItem("lowcast_tab_uid", created);
    return created;
  } catch {
    return `stu_${Math.random().toString(36).slice(2, 9)}`;
  }
}

export default function StudentPage() {
  const router = useRouter();

  // UI state
  const [userName, setUserName] = useState("Alex Rivera");
  const [roomCode, setRoomCode] = useState("room-101");
  const [connected, setConnected] = useState(false);
  const [audioMuted, setAudioMuted] = useState(false);
  const [audioSuspended, setAudioSuspended] = useState(false);
  const [micState, setMicState] = useState<"off" | "live" | "muted">("off");
  const [showCaptions, setShowCaptions] = useState(true);
  const [drawerTab, setDrawerTab] = useState<"ai" | "logs" | null>(null);
  const [hasUnreadAi, setHasUnreadAi] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [studentStatus, setStudentStatus] = useState<StudentStatusPayload>({
    yourId: "",
    admitted: true,
    kicked: false,
    micAllowed: false,
    allowAllMics: false,
    handRaised: false,
    activeSpeakerId: "",
    activeSpeakerName: "",
  });

  const [liveCaption, setLiveCaption] = useState(
    "Waiting for teacher voice...",
  );
  const [aiRecap, setAiRecap] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [askingAi, setAskingAi] = useState(false);
  const [aiAnswer, setAiAnswer] = useState<string | null>(null);
  const [logs, setLogs] = useState<StudentLogItem[]>([]);
  const [metrics, setMetrics] = useState<TelemetryMetrics>({
    audioKbps: 0,
    inkKbps: 0,
    slidesKbps: 0,
    controlKbps: 0,
    totalKbps: 0,
    capKbps: 64,
    driftMs: 0,
    bufferLevelMs: 250,
    packetLossPercent: 0,
    reconnectCount: 0,
  });

  // DOM & engine refs
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const slideCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const inkCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const clientRef = useRef<NetworkClient | null>(null);
  const telemetryRef = useRef<TelemetryTracker>(new TelemetryTracker());
  const audioPlayerRef = useRef<AudioPlayoutEngine | null>(null);
  const peerAudioPlayerRef = useRef<AudioPlayoutEngine | null>(null);
  const studentCapturerRef = useRef<AudioCapturer | null>(null);
  const studentStartTimeRef = useRef<number>(0);
  const roomCodeRef = useRef("room-101");
  const clientIdRef = useRef("");
  const statusRef = useRef<StudentStatusPayload>(studentStatus);
  const logIdRef = useRef(1);

  // Render & sync state refs
  const activeStrokesRef = useRef<Map<number, ActiveStroke>>(new Map());
  const slideStrokesRef = useRef<Map<number, ActiveStroke[]>>(new Map());
  const slideImageCacheRef = useRef<Map<number, CachedSlide>>(new Map());
  const slideChunkStoreRef = useRef<
    Map<number, Map<SlideQuality, Map<number, Uint8Array>>>
  >(new Map());
  const slideChunkTotalsRef = useRef<Map<string, number>>(new Map());
  const deckEpochRef = useRef(0);
  const pointerDotRef = useRef<HTMLDivElement | null>(null);
  const hadConnectedRef = useRef(false);
  const currentSlideIndexRef = useRef(0);
  const visualPlayoutQueueRef = useRef<QueuedVisualEvent[]>([]);

  const logStudentEvent = useCallback((header: EventHeader, detail: string) => {
    const typeName = EventType[header.type] || `0x${header.type.toString(16)}`;
    const id = logIdRef.current++;
    setLogs((prev) =>
      [
        { id, seq: header.seq, timestamp: header.timestamp, typeName, detail },
        ...prev,
      ].slice(0, 50),
    );
  }, []);

  const renderImageToSlideCanvas = useCallback((img: CanvasImageSource) => {
    const canvas = slideCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  }, []);

  const renderSlidePlaceholder = useCallback(
    (
      slideNumber: number,
      totalSlides?: number,
      receivedChunks?: number,
      totalChunks?: number,
      qualityName?: string,
    ) => {
      const canvas = slideCanvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;

      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#38bdf8";
      ctx.font = "bold 26px sans-serif";
      ctx.textAlign = "center";
      const label = totalSlides
        ? `Slide ${slideNumber} of ${totalSlides}`
        : `Slide ${slideNumber}`;
      ctx.fillText(label, canvas.width / 2, canvas.height / 2 - 25);

      if (totalChunks && receivedChunks !== undefined && totalChunks > 0) {
        const pct = Math.min(
          100,
          Math.round((receivedChunks / totalChunks) * 100),
        );
        ctx.fillStyle = "#94a3b8";
        ctx.font = "16px sans-serif";
        ctx.fillText(
          `Streaming ${qualityName || "slide"}... ${pct}% (${receivedChunks}/${totalChunks} chunks)`,
          canvas.width / 2,
          canvas.height / 2 + 15,
        );

        const barW = 240;
        const barH = 6;
        const barX = (canvas.width - barW) / 2;
        const barY = canvas.height / 2 + 32;
        ctx.fillStyle = "#334155";
        ctx.fillRect(barX, barY, barW, barH);
        ctx.fillStyle = "#38bdf8";
        ctx.fillRect(barX, barY, (barW * pct) / 100, barH);
      } else {
        ctx.fillStyle = "#94a3b8";
        ctx.font = "16px sans-serif";
        ctx.fillText(
          "Loading presentation visuals...",
          canvas.width / 2,
          canvas.height / 2 + 25,
        );
      }
    },
    [],
  );

  const handleSlideChange = useCallback(
    (header: EventHeader, payload: Uint8Array) => {
      const change = decodeSlideChange(payload);
      currentSlideIndexRef.current = change.slideIndex;

      const inkCanvas = inkCanvasRef.current;
      const inkCtx = inkCanvas?.getContext("2d");
      if (inkCanvas && inkCtx) {
        inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
        activeStrokesRef.current.clear();

        const existingStrokes = slideStrokesRef.current.get(change.slideIndex);
        if (existingStrokes) {
          for (const stroke of existingStrokes) {
            renderFullStroke(inkCtx, stroke);
            activeStrokesRef.current.set(stroke.id, stroke);
          }
        }
      }

      if (pointerDotRef.current) {
        pointerDotRef.current.style.display = "none";
      }

      if (change.slideId === "whiteboard") {
        const slideCanvas = slideCanvasRef.current;
        const slideCtx = slideCanvas?.getContext("2d");
        if (slideCanvas && slideCtx) {
          slideCtx.fillStyle = "#ffffff";
          slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
        }
        logStudentEvent(header, "Whiteboard Mode (Clean Canvas)");
        return;
      }

      const cached = slideImageCacheRef.current.get(change.slideIndex);
      if (cached?.full) {
        renderImageToSlideCanvas(cached.full);
        logStudentEvent(
          header,
          `Slide ${change.slideIndex + 1}/${change.totalSlides} (Instant: Full Cached)`,
        );
      } else if (cached?.preview) {
        renderImageToSlideCanvas(cached.preview);
        logStudentEvent(
          header,
          `Slide ${change.slideIndex + 1}/${change.totalSlides} (Instant: Preview Cached)`,
        );
      } else {
        const qualMap = slideChunkStoreRef.current.get(change.slideIndex);
        const prevChunks = qualMap?.get(SlideQuality.PREVIEW);
        const storedTotal = slideChunkTotalsRef.current.get(
          `${change.slideIndex}-${SlideQuality.PREVIEW}`,
        );
        if (prevChunks && prevChunks.size > 0) {
          renderSlidePlaceholder(
            change.slideIndex + 1,
            change.totalSlides,
            prevChunks.size,
            storedTotal || prevChunks.size + 1,
            "Preview",
          );
        } else {
          renderSlidePlaceholder(change.slideIndex + 1, change.totalSlides);
        }
        logStudentEvent(
          header,
          `Slide ${change.slideIndex + 1}/${change.totalSlides} (Trickle Loading...)`,
        );
      }
    },
    [logStudentEvent, renderImageToSlideCanvas, renderSlidePlaceholder],
  );

  const handleSlideData = useCallback(
    (header: EventHeader, payload: Uint8Array) => {
      const data = decodeSlideData(payload);
      const existingCache = slideImageCacheRef.current.get(data.slideIndex);
      if (existingCache && !existingCache.fromIdb) {
        if (existingCache.full) return;
        if (data.quality === SlideQuality.PREVIEW && existingCache.preview)
          return;
      }

      if (!slideChunkStoreRef.current.has(data.slideIndex)) {
        slideChunkStoreRef.current.set(data.slideIndex, new Map());
      }
      const qualMap = slideChunkStoreRef.current.get(data.slideIndex)!;
      if (!qualMap.has(data.quality)) {
        qualMap.set(data.quality, new Map());
      }
      const chunks = qualMap.get(data.quality)!;

      if (
        data.chunkIndex === 0 &&
        chunks.size > 0 &&
        chunks.size < data.totalChunks
      ) {
        chunks.clear();
      }
      chunks.set(data.chunkIndex, data.data);
      slideChunkTotalsRef.current.set(
        `${data.slideIndex}-${data.quality}`,
        data.totalChunks,
      );

      if (
        data.slideIndex === currentSlideIndexRef.current &&
        (!existingCache ||
          existingCache.fromIdb ||
          (!existingCache.full && !existingCache.preview))
      ) {
        const qName =
          data.quality === SlideQuality.PREVIEW ? "Preview" : "Visuals";
        renderSlidePlaceholder(
          data.slideIndex + 1,
          undefined,
          chunks.size,
          data.totalChunks,
          qName,
        );
      }

      if (chunks.size !== data.totalChunks) return;

      let totalLen = 0;
      const sortedChunks: Uint8Array[] = [];
      for (let i = 0; i < data.totalChunks; i++) {
        const c = chunks.get(i);
        if (!c) return;
        sortedChunks.push(c);
        totalLen += c.byteLength;
      }

      const merged = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of sortedChunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }

      const decodeEpoch = deckEpochRef.current;
      const blob = new Blob([merged], { type: "image/webp" });
      const applyDecodedImage = (img: CanvasImageSource) => {
        if (deckEpochRef.current !== decodeEpoch) {
          qualMap.delete(data.quality);
          return;
        }
        if (!slideImageCacheRef.current.has(data.slideIndex)) {
          slideImageCacheRef.current.set(data.slideIndex, {});
        }
        const entry = slideImageCacheRef.current.get(data.slideIndex)!;
        if (entry.fromIdb) {
          entry.preview = undefined;
          entry.full = undefined;
          entry.fromIdb = false;
        }
        if (data.quality === SlideQuality.FULL) entry.full = img;
        else entry.preview = img;

        void saveStudentSlide(
          roomCodeRef.current,
          data.slideIndex,
          data.quality,
          merged,
        );
        qualMap.delete(data.quality);

        if (
          data.slideIndex === currentSlideIndexRef.current &&
          (data.quality === SlideQuality.FULL || !entry.full)
        ) {
          renderImageToSlideCanvas(img);
          logStudentEvent(
            header,
            `Rendered Slide #${data.slideIndex + 1} (${data.quality === SlideQuality.PREVIEW ? "Preview" : "Full"})`,
          );
        }
      };

      const decodeViaImageElement = () => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          applyDecodedImage(img);
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          qualMap.delete(data.quality);
        };
        img.src = url;
      };

      if (typeof createImageBitmap === "function") {
        void createImageBitmap(blob)
          .then(applyDecodedImage)
          .catch(decodeViaImageElement);
      } else {
        decodeViaImageElement();
      }
    },
    [logStudentEvent, renderImageToSlideCanvas, renderSlidePlaceholder],
  );

  const applyVisualEvent = useCallback(
    (header: EventHeader, payload: Uint8Array) => {
      const inkCanvas = inkCanvasRef.current;
      const inkCtx = inkCanvas?.getContext("2d");

      switch (header.type) {
        case EventType.SLIDE_CHANGE:
          handleSlideChange(header, payload);
          break;
        case EventType.STROKE_START: {
          const s = decodeStrokeStart(payload);
          const stroke: ActiveStroke = {
            id: s.strokeId,
            color: formatStrokeColor(s.colorR, s.colorG, s.colorB, s.tool),
            width: s.strokeWidth,
            tool: s.tool,
            points: [{ x: s.startX, y: s.startY }],
          };
          activeStrokesRef.current.set(s.strokeId, stroke);
          const slideIdx = currentSlideIndexRef.current;
          if (!slideStrokesRef.current.has(slideIdx)) {
            slideStrokesRef.current.set(slideIdx, []);
          }
          slideStrokesRef.current.get(slideIdx)!.push(stroke);
          break;
        }
        case EventType.STROKE_POINTS: {
          if (!inkCtx || payload.length < 2) break;
          const strokeId = (payload[0] << 8) | payload[1];
          const stroke = activeStrokesRef.current.get(strokeId);
          if (!stroke || stroke.points.length === 0) break;

          const ref = stroke.points[stroke.points.length - 1];
          const { points } = decodeDeltaPoints(payload, ref);
          for (const pt of points) {
            if (stroke.points.length >= 2) {
              drawSmoothSegment(
                inkCtx,
                stroke.points[stroke.points.length - 2],
                stroke.points[stroke.points.length - 1],
                pt,
                stroke,
              );
            } else {
              const p0 = stroke.points[0];
              const mid = {
                x: Math.round((p0.x + pt.x) / 2),
                y: Math.round((p0.y + pt.y) / 2),
              };
              drawSegment(inkCtx, p0, mid, stroke);
            }
            stroke.points.push(pt);
          }
          break;
        }
        case EventType.STROKE_END: {
          if (!inkCtx || !inkCanvas) break;
          const e = decodeStrokeEnd(payload);
          const stroke = activeStrokesRef.current.get(e.strokeId);
          if (!stroke || stroke.points.length === 0) break;
          const endPt = { x: e.endX, y: e.endY };
          if (stroke.points.length >= 2) {
            const p0 = stroke.points[stroke.points.length - 2];
            const p1 = stroke.points[stroke.points.length - 1];
            drawSmoothSegment(inkCtx, p0, p1, endPt, stroke);
            const mid = {
              x: Math.round((p1.x + endPt.x) / 2),
              y: Math.round((p1.y + endPt.y) / 2),
            };
            drawSegment(inkCtx, mid, endPt, stroke);
          } else {
            drawSegment(inkCtx, stroke.points[0], endPt, stroke);
          }
          stroke.points.push(endPt);

          if (stroke.tool === ToolType.HIGHLIGHTER) {
            inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
            const existing = slideStrokesRef.current.get(
              currentSlideIndexRef.current,
            );
            if (existing) {
              for (const s of existing) renderFullStroke(inkCtx, s);
            }
          }
          break;
        }
        case EventType.CLEAR: {
          const scope = payload.length > 0 ? decodeClear(payload).scope : 0;
          if (inkCanvas && inkCtx)
            inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
          activeStrokesRef.current.clear();
          if (pointerDotRef.current) {
            pointerDotRef.current.style.display = "none";
          }

          if (scope === 1) {
            slideStrokesRef.current.clear();
            slideImageCacheRef.current.clear();
            slideChunkStoreRef.current.clear();
            slideChunkTotalsRef.current.clear();
            void clearStudentSlides(roomCodeRef.current);
            const slideCanvas = slideCanvasRef.current;
            const slideCtx = slideCanvas?.getContext("2d");
            if (slideCanvas && slideCtx) {
              slideCtx.fillStyle = "#ffffff";
              slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
            }
          } else {
            slideStrokesRef.current.delete(currentSlideIndexRef.current);
          }
          break;
        }
        case EventType.POINTER: {
          const dot = pointerDotRef.current;
          if (!dot) break;
          const { visible, x, y } = decodePointer(payload);
          if (!visible) {
            dot.style.display = "none";
            break;
          }
          dot.style.display = "block";
          dot.style.left = `${(x / 65535) * 100}%`;
          dot.style.top = `${(y / 65535) * 100}%`;
          break;
        }
      }
    },
    [handleSlideChange],
  );

  // Sync fullscreen state & 'F' shortcut
  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        const el = stageContainerRef.current;
        if (!el) return;
        if (!document.fullscreenElement)
          void el.requestFullscreen().catch(() => {});
        else void document.exitFullscreen().catch(() => {});
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Mount-once initialization
  useEffect(() => {
    studentStartTimeRef.current = performance.now();

    const session = getCurrentSession();
    const activeRoom = session?.user?.roomCode || "room-101";
    const displayName = session?.user?.name || "Alex Rivera";
    const stableId = getStableClientId(session?.user?.id, session?.isDemo);
    roomCodeRef.current = activeRoom;
    clientIdRef.current = stableId;
    setRoomCode(activeRoom);
    setUserName(displayName);

    const slideCanvas = slideCanvasRef.current;
    const slideCtx = slideCanvas?.getContext("2d");
    if (slideCanvas && slideCtx) {
      slideCtx.fillStyle = "#ffffff";
      slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
    }

    // Audio is always enabled automatically on entry
    const player = new AudioPlayoutEngine(ActiveConfig.playoutBufferMs);
    const peerPlayer = new AudioPlayoutEngine(ActiveConfig.playoutBufferMs);
    audioPlayerRef.current = player;
    peerAudioPlayerRef.current = peerPlayer;

    const unlockAudio = () => {
      void player.resumeIfSuspended().then((running) => {
        if (running) {
          setAudioSuspended(false);
        }
      });
    };

    void player
      .enable()
      .then(() => {
        const sharedCtx = player.getAudioContext();
        if (sharedCtx) {
          void peerPlayer.enable(sharedCtx).catch(() => {});
        }
        if (!player.isContextRunning()) {
          setAudioSuspended(true);
        }
      })
      .catch(() => {
        // Unsupported browser WebCodecs audio; visuals continue seamlessly
      });

    window.addEventListener("pointerdown", unlockAudio, { passive: true });
    window.addEventListener("keydown", unlockAudio, { passive: true });
    window.addEventListener("touchstart", unlockAudio, { passive: true });

    // Student question mic capturer (16 kbps Opus + VAD)
    const capturer = new AudioCapturer(
      16_000,
      40,
      (opusBytes, durationMs, codecId) => {
        const speakerId = statusRef.current.yourId || clientIdRef.current;
        const now = Math.round(performance.now() - studentStartTimeRef.current);
        const payload = encodeStudentAudio({
          codecId,
          durationMs,
          speakerId,
          data: opusBytes,
        });
        if (clientRef.current?.send(EventType.STUDENT_AUDIO, now, payload)) {
          telemetryRef.current.recordFrame(
            EventType.STUDENT_AUDIO,
            9 + payload.length,
          );
        }
      },
    );
    studentCapturerRef.current = capturer;

    const client = new NetworkClient("student", {
      roomCode: activeRoom,
      token: session?.accessToken,
      displayName,
      clientId: stableId,
    });
    clientRef.current = client;

    const unsubStatus = client.onStatus((isConn, closeCode) => {
      setConnected(isConn);
      if (isConn) {
        if (hadConnectedRef.current) {
          telemetryRef.current.incrementReconnect();
          player.resetClock();
          peerPlayer.resetClock();
        }
        hadConnectedRef.current = true;
      } else {
        if (closeCode === 4003) {
          capturer.stop();
          setMicState("off");
          setStudentStatus((prev) => ({
            ...prev,
            kicked: true,
            admitted: false,
            micAllowed: false,
          }));
        }
      }
    });

    const unsubFrame = client.onFrame((header, payload, raw) => {
      telemetryRef.current.recordFrame(header.type, raw.byteLength, header.seq);

      switch (header.type) {
        case EventType.STUDENT_STATUS: {
          const st = decodeStudentStatus(payload);
          statusRef.current = st;
          setStudentStatus(st);
          if (
            (!st.micAllowed || st.kicked || !st.admitted) &&
            capturer.isRunning()
          ) {
            capturer.stop();
            setMicState("off");
          }
          break;
        }
        case EventType.AUDIO_CHUNK: {
          const audio = decodeAudioChunk(payload);
          player.pushFrame(
            header.timestamp,
            audio.durationMs,
            audio.data,
            audio.codecId,
          );
          break;
        }
        case EventType.STUDENT_AUDIO: {
          const audio = decodeStudentAudio(payload);
          peerPlayer.resetForSpeaker(audio.speakerId);
          peerPlayer.pushFrame(
            header.timestamp,
            audio.durationMs,
            audio.data,
            audio.codecId,
          );
          break;
        }
        case EventType.CAPTION: {
          const cap = decodeCaption(payload);
          setLiveCaption(cap.text);
          logStudentEvent(header, `Caption: ${cap.text}`);
          break;
        }
        case EventType.AI_RECAP: {
          const recap = decodeAiRecap(payload);
          setAiRecap(recap.summary);
          setHasUnreadAi(true);
          logStudentEvent(header, `AI Recap (Slide #${recap.slideIndex + 1})`);
          break;
        }
        case EventType.SLIDE_DATA:
          handleSlideData(header, payload);
          break;
        case EventType.CLEAR: {
          const scope = payload.length > 0 ? decodeClear(payload).scope : 0;
          if (scope === 1) {
            // Immediately clear slide cache & bump epoch so incoming SLIDE_DATA for the new deck is never dropped
            deckEpochRef.current++;
            slideImageCacheRef.current.clear();
            slideChunkStoreRef.current.clear();
            slideChunkTotalsRef.current.clear();
            void clearStudentSlides(roomCodeRef.current);
          }
          visualPlayoutQueueRef.current.push({
            header,
            payload: new Uint8Array(payload),
            enqueuedAt: performance.now(),
          });
          break;
        }
        case EventType.SLIDE_CHANGE:
        case EventType.STROKE_START:
        case EventType.STROKE_POINTS:
        case EventType.STROKE_END:
        case EventType.POINTER:
          visualPlayoutQueueRef.current.push({
            header,
            payload: new Uint8Array(payload),
            enqueuedAt: performance.now(),
          });
          break;
        case EventType.HEARTBEAT: {
          decodeHeartbeat(payload);
          if (!player.isAudioActive()) {
            telemetryRef.current.recordDrift(0);
          }
          break;
        }
      }
    });

    let rafId = 0;
    const runVisualSyncLoop = () => {
      const now = performance.now();
      const queue = visualPlayoutQueueRef.current;
      const clockMs = player.isAudioActive()
        ? player.getLectureClockMs()
        : null;

      while (queue.length > 0) {
        const next = queue[0];
        const waitedTooLong = now - next.enqueuedAt >= 450;
        if (
          clockMs === null ||
          next.header.timestamp === 0 ||
          next.header.timestamp <= clockMs + 15 ||
          waitedTooLong
        ) {
          queue.shift();
          if (clockMs !== null && next.header.timestamp > 0) {
            const delta = Math.round(Math.abs(clockMs - next.header.timestamp));
            if (delta < 5000) {
              telemetryRef.current.recordDrift(delta);
            }
          }
          applyVisualEvent(next.header, next.payload);
        } else {
          break;
        }
      }
      rafId = requestAnimationFrame(runVisualSyncLoop);
    };
    rafId = requestAnimationFrame(runVisualSyncLoop);

    const telemetryInterval = window.setInterval(() => {
      telemetryRef.current.recordBuffer(player.getBufferLevelMs());
      setMetrics(telemetryRef.current.tick());
      if (player.isContextRunning()) {
        setAudioSuspended(false);
      }
    }, 500);

    // Hydrate IndexedDB slide cache for 0-byte recovery on refresh/reconnect
    void loadStudentSlides(activeRoom).then((records) => {
      for (const rec of records) {
        const blob = new Blob([rec.webpBytes as unknown as BlobPart], {
          type: "image/webp",
        });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          if (!slideImageCacheRef.current.has(rec.slideIndex)) {
            slideImageCacheRef.current.set(rec.slideIndex, { fromIdb: true });
          }
          const entry = slideImageCacheRef.current.get(rec.slideIndex)!;
          if (entry.fromIdb === undefined) return;
          if (rec.quality === SlideQuality.FULL) entry.full = img;
          else entry.preview = img;

          if (
            rec.slideIndex === currentSlideIndexRef.current &&
            (rec.quality === SlideQuality.FULL || !entry.full)
          ) {
            renderImageToSlideCanvas(img);
          }
        };
        img.onerror = () => URL.revokeObjectURL(url);
        img.src = url;
      }
    });

    void refreshAuthSession().then((fresh) => {
      if (fresh?.accessToken) client.setToken(fresh.accessToken);
      client.connect();
    });

    return () => {
      cancelAnimationFrame(rafId);
      window.clearInterval(telemetryInterval);
      window.removeEventListener("pointerdown", unlockAudio);
      window.removeEventListener("keydown", unlockAudio);
      window.removeEventListener("touchstart", unlockAudio);
      unsubStatus();
      unsubFrame();
      capturer.stop();
      peerPlayer.stop();
      player.stop();
      client.close();
    };
  }, [
    applyVisualEvent,
    handleSlideData,
    logStudentEvent,
    renderImageToSlideCanvas,
  ]);

  const handleToggleSpeakerMute = () => {
    const player = audioPlayerRef.current;
    const peerPlayer = peerAudioPlayerRef.current;
    if (!player) return;
    void player.resumeIfSuspended().then((running) => {
      if (running) setAudioSuspended(false);
    });
    const nextMuted = !player.isMuted();
    player.setMuted(nextMuted);
    peerPlayer?.setMuted(nextMuted);
    setAudioMuted(nextMuted);
  };

  const handleToggleStudentMic = async () => {
    if (!studentStatus.micAllowed) return;
    const capturer = studentCapturerRef.current;
    if (!capturer) return;

    if (!capturer.isRunning()) {
      try {
        await capturer.start();
        setMicState("live");
      } catch (err) {
        alert(
          err instanceof Error ? err.message : "Microphone permission denied",
        );
      }
      return;
    }

    const nextMuted = !capturer.isMuted();
    capturer.setMuted(nextMuted);
    setMicState(nextMuted ? "muted" : "live");
  };

  const handleToggleHandRaise = () => {
    const next = !studentStatus.handRaised;
    const now = Math.round(performance.now() - studentStartTimeRef.current);
    clientRef.current?.send(
      EventType.HAND_RAISE,
      now,
      encodeHandRaise({ raised: next }),
    );
    setStudentStatus((prev) => ({ ...prev, handRaised: next }));
  };

  const handleToggleFullscreen = async () => {
    const el = stageContainerRef.current;
    if (!el) return;
    try {
      if (!document.fullscreenElement) {
        await el.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore fullscreen rejection if browser blocks it
    }
  };

  const handleAskGemini = async (e: FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q) return;

    setAskingAi(true);
    setAiAnswer("Thinking...");

    const apiBase =
      process.env.NEXT_PUBLIC_API_URL ||
      `${window.location.protocol}//${window.location.hostname || "localhost"}:${DEFAULT_CONFIG.network.wsPort}`;
    try {
      const res = await fetch(`${apiBase.replace(/\/$/, "")}/ai/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomCode: roomCodeRef.current, question: q }),
      });
      const data = (await res.json()) as { answer?: string; error?: string };
      setAiAnswer(data.answer || data.error || "No response.");
    } catch {
      setAiAnswer("Failed to reach LowCast AI endpoint.");
    } finally {
      setAskingAi(false);
    }
  };

  const toggleDrawer = (tab: "ai" | "logs") => {
    setDrawerTab((prev) => {
      const next = prev === tab ? null : tab;
      if (next === "ai") setHasUnreadAi(false);
      return next;
    });
  };

  const totalColor =
    metrics.totalKbps > 60
      ? "var(--accent-red)"
      : metrics.totalKbps > 50
        ? "var(--accent-amber)"
        : "var(--accent-cyan)";

  const isYouSpeaking =
    Boolean(studentStatus.activeSpeakerId) &&
    studentStatus.activeSpeakerId === studentStatus.yourId;

  return (
    <div className="meeting-shell">
      {/* Top Meeting Header */}
      <header className="meeting-topbar">
        <div className="meeting-topbar-group">
          <div className="logo">
            <span className="logo-icon">
              <Radio size={18} strokeWidth={2.2} />
            </span>
            <span>LowCast</span>
          </div>
          <span className="badge badge-neutral">Room: {roomCode}</span>
          <span
            className={`badge ${connected ? "badge-connected" : "badge-disconnected"}`}
          >
            <span className="status-dot" />
            {studentStatus.kicked
              ? "Removed"
              : !studentStatus.admitted
                ? "Waiting"
                : connected
                  ? "Connected"
                  : "Reconnecting"}
          </span>
        </div>

        <div className="telemetry-strip">
          <div className="telemetry-item">
            <span className="telemetry-label">Total:</span>
            <span className="telemetry-value" style={{ color: totalColor }}>
              {metrics.totalKbps.toFixed(1)}/{metrics.capKbps} kbps
            </span>
          </div>
          <div className="telemetry-item">
            <span className="telemetry-label">Audio:</span>
            <span className="telemetry-value">
              {metrics.audioKbps.toFixed(1)}
            </span>
          </div>
          <div className="telemetry-item">
            <span className="telemetry-label">Ink:</span>
            <span className="telemetry-value">
              {metrics.inkKbps.toFixed(1)}
            </span>
          </div>
          <div className="telemetry-item">
            <span className="telemetry-label">Slides:</span>
            <span className="telemetry-value">
              {metrics.slidesKbps.toFixed(1)}
            </span>
          </div>
          <div className="telemetry-item">
            <span className="telemetry-label">Drift:</span>
            <span className="telemetry-value">{metrics.driftMs}ms</span>
          </div>
          <div className="telemetry-item">
            <span className="telemetry-label">Buf:</span>
            <span className="telemetry-value">{metrics.bufferLevelMs}ms</span>
          </div>
          <div className="telemetry-item">
            <span className="telemetry-label">Loss:</span>
            <span className="telemetry-value">
              {metrics.packetLossPercent.toFixed(1)}%
            </span>
          </div>
        </div>

        <div className="meeting-topbar-group">
          <span className="badge badge-role">
            <GraduationCap size={13} />
            {userName}
          </span>
        </div>
      </header>

      {/* Main Presentation Stage + Collapsible Drawer */}
      <main className="meeting-main" style={{ position: "relative" }}>
        <div ref={stageContainerRef} className="stage-container student-stage">
          <div
            className="stage-viewport"
            onDoubleClick={() => void handleToggleFullscreen()}
          >
            <div className="stage-frame">
              <canvas
                ref={slideCanvasRef}
                width={2560}
                height={1440}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  height: "100%",
                }}
              />
              <canvas
                ref={inkCanvasRef}
                width={2560}
                height={1440}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  height: "100%",
                  pointerEvents: "none",
                }}
              />
              <div
                ref={pointerDotRef}
                style={{
                  display: "none",
                  position: "absolute",
                  width: "14px",
                  height: "14px",
                  borderRadius: "9999px",
                  backgroundColor: "rgba(239, 68, 68, 0.92)",
                  boxShadow: "0 0 10px 3px rgba(239, 68, 68, 0.55)",
                  transform: "translate(-50%, -50%)",
                  pointerEvents: "none",
                  zIndex: 10,
                }}
              />
            </div>

            <div className="stage-overlay-topright">
              {studentStatus.activeSpeakerName && (
                <span
                  className="stage-pill-btn"
                  style={{
                    borderColor: "rgba(16, 185, 129, 0.55)",
                    color: "#34d399",
                    cursor: "default",
                  }}
                >
                  <Mic size={13} />
                  <span>
                    {isYouSpeaking
                      ? "You are speaking"
                      : `Speaking: ${studentStatus.activeSpeakerName}`}
                  </span>
                </span>
              )}
              {audioSuspended && !audioMuted && (
                <button
                  type="button"
                  onClick={() =>
                    void audioPlayerRef.current
                      ?.resumeIfSuspended()
                      .then((running) => {
                        if (running) setAudioSuspended(false);
                      })
                  }
                  className="stage-pill-btn"
                  style={{
                    borderColor: "var(--accent-amber)",
                    color: "#fbbf24",
                  }}
                >
                  <Volume2 size={14} />
                  <span>Click anywhere to unmute browser audio</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleToggleFullscreen()}
                className="stage-pill-btn"
                title={isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
              >
                {isFullscreen ? (
                  <Minimize2 size={14} />
                ) : (
                  <Maximize2 size={14} />
                )}
                <span>{isFullscreen ? "Exit" : "Fullscreen"}</span>
              </button>
            </div>

            {showCaptions && (
              <div className="captions-overlay">
                <Captions
                  size={15}
                  style={{ color: "#34d399", flexShrink: 0 }}
                />
                <span>{liveCaption}</span>
              </div>
            )}
          </div>

          {/* Kicked or Waiting Room Overlay */}
          {(studentStatus.kicked || !studentStatus.admitted) && (
            <div
              style={{
                position: "absolute",
                inset: 0,
                backgroundColor: "rgba(9, 13, 22, 0.94)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "1.5rem",
                zIndex: 30,
              }}
            >
              <div
                className="card"
                style={{
                  maxWidth: "420px",
                  width: "100%",
                  textAlign: "center",
                  marginBottom: 0,
                }}
              >
                <div
                  className="role-card-icon"
                  style={{
                    width: 48,
                    height: 48,
                    marginBottom: "0.75rem",
                    color: studentStatus.kicked
                      ? "var(--accent-red)"
                      : "var(--accent-amber)",
                  }}
                >
                  {studentStatus.kicked ? (
                    <UserX size={24} />
                  ) : (
                    <Clock size={24} />
                  )}
                </div>
                <h2 style={{ fontSize: "1.15rem", marginBottom: "0.4rem" }}>
                  {studentStatus.kicked
                    ? "Removed from Classroom"
                    : "Waiting for Host Approval"}
                </h2>
                <p
                  style={{
                    fontSize: "0.86rem",
                    color: "var(--text-muted)",
                    marginBottom: "1.1rem",
                  }}
                >
                  {studentStatus.kicked
                    ? `The host removed you from ${roomCode}. You can rejoin once the host allows you back.`
                    : `The host has enabled approval for ${roomCode}. You will enter automatically once admitted.`}
                </p>
                <div
                  style={{
                    display: "flex",
                    gap: "0.6rem",
                    justifyContent: "center",
                  }}
                >
                  {studentStatus.kicked && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => clientRef.current?.connect()}
                    >
                      <RefreshCw size={15} />
                      <span>Try Rejoining</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void signOut().then(() => router.push("/"))}
                  >
                    <ArrowLeft size={15} />
                    <span>Return to Lobby</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {drawerTab && (
          <aside className="meeting-drawer">
            <div className="drawer-header">
              <div
                style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}
              >
                {drawerTab === "ai" ? (
                  <>
                    <Sparkles
                      size={15}
                      style={{ color: "var(--accent-cyan)" }}
                    />
                    <span>AI Companion</span>
                  </>
                ) : (
                  <>
                    <Terminal
                      size={15}
                      style={{ color: "var(--accent-cyan)" }}
                    />
                    <span>Binary Event Stream</span>
                  </>
                )}
              </div>
              <button
                type="button"
                className="icon-close-btn"
                onClick={() => setDrawerTab(null)}
                aria-label="Close side panel"
              >
                <X size={16} />
              </button>
            </div>

            <div className="drawer-tabs">
              <button
                type="button"
                className={`drawer-tab ${drawerTab === "ai" ? "active" : ""}`}
                onClick={() => {
                  setDrawerTab("ai");
                  setHasUnreadAi(false);
                }}
              >
                <Sparkles size={14} />
                <span>AI Notes</span>
              </button>
              <button
                type="button"
                className={`drawer-tab ${drawerTab === "logs" ? "active" : ""}`}
                onClick={() => setDrawerTab("logs")}
              >
                <Terminal size={14} />
                <span>Packet Log</span>
              </button>
            </div>

            {drawerTab === "ai" ? (
              <div className="drawer-body">
                {aiRecap ? (
                  <div
                    style={{
                      background: "rgba(6, 182, 212, 0.08)",
                      border: "1px solid rgba(6, 182, 212, 0.3)",
                      borderRadius: "0.45rem",
                      padding: "0.7rem",
                      fontSize: "0.82rem",
                      whiteSpace: "pre-line",
                    }}
                  >
                    <div
                      style={{
                        color: "var(--accent-cyan)",
                        fontWeight: 600,
                        display: "flex",
                        alignItems: "center",
                        gap: "0.35rem",
                        marginBottom: "0.3rem",
                      }}
                    >
                      <Zap size={14} />
                      <span>What You Missed (Recap)</span>
                    </div>
                    <div style={{ color: "#e2e8f0" }}>{aiRecap}</div>
                  </div>
                ) : (
                  <div
                    style={{
                      fontSize: "0.8rem",
                      color: "var(--text-muted)",
                      padding: "0.65rem",
                      border: "1px dashed var(--border-color)",
                      borderRadius: "0.45rem",
                    }}
                  >
                    Ask questions about the current slide or lecture anytime
                    below.
                  </div>
                )}

                {aiAnswer && (
                  <div
                    style={{
                      fontSize: "0.82rem",
                      color: "#e2e8f0",
                      background: "rgba(9, 13, 22, 0.7)",
                      border: "1px solid var(--border-color)",
                      padding: "0.65rem",
                      borderRadius: "0.45rem",
                      whiteSpace: "pre-line",
                    }}
                  >
                    {aiAnswer}
                  </div>
                )}

                <form
                  onSubmit={(e) => void handleAskGemini(e)}
                  style={{
                    marginTop: "auto",
                    display: "flex",
                    gap: "0.45rem",
                  }}
                >
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Ask about this slide..."
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    style={{
                      flex: 1,
                      padding: "0.5rem 0.65rem",
                      fontSize: "0.82rem",
                    }}
                  />
                  <button
                    type="submit"
                    disabled={askingAi}
                    className="btn"
                    style={{ padding: "0.5rem 0.75rem" }}
                    aria-label="Send question"
                  >
                    <Send size={15} />
                  </button>
                </form>
              </div>
            ) : (
              <div className="drawer-body">
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <span
                    style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}
                  >
                    Control: {metrics.controlKbps.toFixed(2)} kbps
                  </span>
                  <button
                    type="button"
                    onClick={() => setLogs([])}
                    className="tool-btn"
                  >
                    <Trash2 size={13} />
                    <span>Clear</span>
                  </button>
                </div>
                <div className="log-box">
                  {logs.map((item) => (
                    <div key={item.id} className="log-entry">
                      <span className="log-time">
                        [#{item.seq}|{item.timestamp}ms]
                      </span>
                      <span className="log-type">{item.typeName}</span>
                      <span className="log-info">{item.detail}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </aside>
        )}
      </main>

      {/* Bottom Meeting Control Dock */}
      <footer className="meeting-dock">
        <div className="dock-group dock-hide-mobile">
          <span
            style={{
              fontSize: "0.78rem",
              color: "var(--text-muted)",
              fontFamily: "ui-monospace, monospace",
            }}
          >
            {roomCode} · {metrics.capKbps} kbps cap
          </span>
        </div>

        <div className="dock-group">
          <button
            type="button"
            onClick={handleToggleSpeakerMute}
            className={`dock-btn ${audioMuted ? "dock-btn-warn" : "dock-btn-live"}`}
            title={audioMuted ? "Unmute speaker" : "Mute speaker"}
          >
            {audioMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
            <span>{audioMuted ? "Audio Muted" : "Audio Live"}</span>
          </button>

          <button
            type="button"
            onClick={handleToggleHandRaise}
            disabled={!studentStatus.admitted || studentStatus.kicked}
            className={`dock-btn ${studentStatus.handRaised ? "dock-btn-warn" : ""}`}
            title="Raise hand to ask a question"
          >
            <Hand size={16} />
            <span>
              {studentStatus.handRaised ? "Hand Raised" : "Raise Hand"}
            </span>
          </button>

          <button
            type="button"
            onClick={() => void handleToggleStudentMic()}
            disabled={
              !studentStatus.micAllowed ||
              !studentStatus.admitted ||
              studentStatus.kicked
            }
            className={`dock-btn ${
              !studentStatus.micAllowed
                ? ""
                : micState === "live"
                  ? "dock-btn-live"
                  : micState === "muted"
                    ? "dock-btn-warn"
                    : "dock-btn-active"
            }`}
            title={
              studentStatus.micAllowed
                ? "Speak to ask the teacher a question (16 kbps Opus)"
                : "Mic locked — raise hand or wait for host permission"
            }
          >
            {!studentStatus.micAllowed || micState === "muted" ? (
              <MicOff size={16} />
            ) : (
              <Mic size={16} />
            )}
            <span>
              {!studentStatus.micAllowed
                ? "Mic Locked"
                : micState === "live"
                  ? "Mic Live"
                  : micState === "muted"
                    ? "Mic Muted"
                    : "Ask Question"}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setShowCaptions((v) => !v)}
            className={`dock-btn ${showCaptions ? "dock-btn-active" : ""}`}
            title="Toggle live captions"
          >
            <Captions size={16} />
            <span>Captions</span>
          </button>

          <button
            type="button"
            onClick={() => toggleDrawer("ai")}
            className={`dock-btn ${drawerTab === "ai" ? "dock-btn-active" : ""}`}
            title="AI Companion & Recap"
          >
            <Sparkles size={16} />
            <span>AI Notes</span>
            {hasUnreadAi && <span className="unread-dot" />}
          </button>

          <button
            type="button"
            onClick={() => toggleDrawer("logs")}
            className={`dock-btn ${drawerTab === "logs" ? "dock-btn-active" : ""}`}
            title="Packet Stream & Telemetry"
          >
            <Terminal size={16} />
            <span>Stream</span>
          </button>

          <button
            type="button"
            onClick={() => void handleToggleFullscreen()}
            className={`dock-btn ${isFullscreen ? "dock-btn-active" : ""}`}
            title={isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
          >
            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            <span>{isFullscreen ? "Exit Fullscreen" : "Fullscreen"}</span>
          </button>

          <button
            type="button"
            onClick={() => void signOut().then(() => router.push("/"))}
            className="dock-btn dock-btn-danger"
            title="Leave Classroom"
          >
            <PhoneOff size={16} />
            <span>Leave</span>
          </button>
        </div>

        <div className="dock-group dock-hide-mobile">
          <span
            style={{
              fontSize: "0.78rem",
              color: "var(--text-muted)",
              fontFamily: "ui-monospace, monospace",
            }}
          >
            Playout: {metrics.bufferLevelMs} ms
          </span>
        </div>
      </footer>
    </div>
  );
}
