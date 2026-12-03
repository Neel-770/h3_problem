"use client";

import {
  useEffect,
  useRef,
  useState,
  useCallback,
  ChangeEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { useRouter } from "next/navigation";
import {
  Radio,
  Presentation,
  Upload,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Mic,
  MicOff,
  Trash2,
  Highlighter,
  Eraser,
  Maximize2,
  Minimize2,
  Terminal,
  PhoneOff,
  X,
  Users,
  Hand,
  UserCheck,
  UserX,
  Volume2,
  Lock,
  Unlock,
} from "lucide-react";
import {
  EventType,
  SlideQuality,
  ToolType,
  NormalizedPoint,
  ActiveConfig,
  DEFAULT_CONFIG,
  LOW_BANDWIDTH_32K_CONFIG,
  TelemetryMetrics,
  ModerationAction,
  ParticipantInfo,
  RosterUpdatePayload,
  updateActiveConfig,
  encodeStrokeStart,
  encodeDeltaPoints,
  encodeStrokeEnd,
  encodeClear,
  encodeSlideChange,
  encodeSlideData,
  encodeAudioChunk,
  encodeModeration,
  decodeRosterUpdate,
  decodeStudentAudio,
} from "@lowcast/shared";
import { NetworkClient } from "@/network";
import { TelemetryTracker } from "@/telemetry";
import { AudioCapturer, AudioPlayoutEngine } from "@/audio";
import {
  SlidePage,
  processImageFile,
  processPdfFile,
  chunkSlideData,
} from "@/slides";
import { saveSession, loadSession, clearSession } from "@/storage";
import { getCurrentSession, refreshAuthSession, signOut } from "@/auth";
import { uploadSlideBackup } from "@/supabase";
import {
  normalizePoint,
  formatStrokeColor,
  drawSegment,
  renderFullStroke,
  processRawPoints,
  ActiveStroke,
} from "@/ink";

interface LogItem {
  id: number;
  time: string;
  type: string;
  detail: string;
}

const TOOL_OPTIONS = [
  {
    id: "black",
    label: "Black",
    tool: ToolType.PEN,
    rgb: { r: 0, g: 0, b: 0 },
    swatch: "#000000",
  },
  {
    id: "red",
    label: "Red",
    tool: ToolType.PEN,
    rgb: { r: 239, g: 68, b: 68 },
    swatch: "#ef4444",
  },
  {
    id: "blue",
    label: "Blue",
    tool: ToolType.PEN,
    rgb: { r: 59, g: 130, b: 246 },
    swatch: "#3b82f6",
  },
  {
    id: "green",
    label: "Green",
    tool: ToolType.PEN,
    rgb: { r: 16, g: 185, b: 129 },
    swatch: "#10b981",
  },
  {
    id: "highlight",
    label: "Highlight",
    tool: ToolType.HIGHLIGHTER,
    rgb: { r: 245, g: 158, b: 11 },
    swatch: "#f59e0b",
  },
  {
    id: "eraser",
    label: "Eraser",
    tool: ToolType.ERASER,
    rgb: { r: 0, g: 0, b: 0 },
    swatch: "#64748b",
  },
] as const;

export default function TeacherPage() {
  const router = useRouter();

  // UI state
  const [userName, setUserName] = useState("Prof. Elena Vance");
  const [roomCode, setRoomCode] = useState("room-101");
  const [connected, setConnected] = useState(false);
  const [capKbps, setCapKbps] = useState<64 | 32>(64);
  const [slideText, setSlideText] = useState("1 / 1");
  const [activeToolId, setActiveToolId] = useState<string>("black");
  const [strokeWidth, setStrokeWidth] = useState(4);
  const [micState, setMicState] = useState<"off" | "live" | "muted">("off");
  const [drawerTab, setDrawerTab] = useState<"participants" | "logs" | null>(
    null,
  );
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [roster, setRoster] = useState<RosterUpdatePayload>({
    allowAllMics: false,
    requireApproval: false,
    activeSpeakerId: "",
    participants: [],
  });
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
  const audioCapturerRef = useRef<AudioCapturer | null>(null);
  const studentAudioPlayerRef = useRef<AudioPlayoutEngine | null>(null);
  const lectureStartTimeRef = useRef<number>(0);

  // Mutable lecture state refs
  const slidesRef = useRef<SlidePage[]>([]);
  const currentSlideIndexRef = useRef(0);
  const slideStrokesRef = useRef<Map<number, ActiveStroke[]>>(new Map());
  const transmittedQualitiesRef = useRef<Set<string>>(new Set());
  const isTrickleLoopRunningRef = useRef(false);
  const pendingTrickleRef = useRef(false);
  const deckGenerationRef = useRef(0);
  const trickleWakeRef = useRef<(() => void) | null>(null);
  const lastVoiceSentAtRef = useRef<number>(0);
  const roomCodeRef = useRef("room-101");
  const logIdRef = useRef(1);

  // Tool & drawing refs
  const toolRef = useRef<{
    tool: ToolType;
    rgb: { r: number; g: number; b: number };
    width: number;
  }>({
    tool: ToolType.PEN,
    rgb: { r: 0, g: 0, b: 0 },
    width: 4,
  });
  const nextStrokeIdRef = useRef(1);
  const activeStrokeRef = useRef<ActiveStroke | null>(null);
  const rawPointBufferRef = useRef<NormalizedPoint[]>([]);
  const lastSentPointRef = useRef<NormalizedPoint | null>(null);
  const inkBatchTimerRef = useRef<number | null>(null);
  const saveTimerRef = useRef<number | null>(null);

  const logActivity = useCallback((type: string, detail: string) => {
    const time = new Date().toLocaleTimeString();
    const id = logIdRef.current++;
    setLogs((prev) => [{ id, time, type, detail }, ...prev].slice(0, 50));
  }, []);

  const debouncedSaveSession = useCallback(() => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      const compactSlides = slidesRef.current.map(
        ({ localWebP: _drop, ...rest }) => rest,
      );
      void saveSession({
        slides: compactSlides,
        currentSlideIndex: currentSlideIndexRef.current,
        slideStrokes: Array.from(slideStrokesRef.current.entries()),
      });
    }, 800);
  }, []);

  const renderSlideToBackground = useCallback(
    (webpBytes: Uint8Array, expectedSlideIndex: number) => {
      const canvas = slideCanvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;

      const mime =
        webpBytes[0] === 0x89 && webpBytes[1] === 0x50
          ? "image/png"
          : "image/webp";
      const blob = new Blob([webpBytes as unknown as BlobPart], {
        type: mime,
      });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        if (currentSlideIndexRef.current === expectedSlideIndex) {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
        URL.revokeObjectURL(url);
      };
      img.src = url;
    },
    [],
  );

  const runSlideTrickleLoop = useCallback(async () => {
    if (isTrickleLoopRunningRef.current) {
      pendingTrickleRef.current = true;
      return;
    }
    isTrickleLoopRunningRef.current = true;
    const myGen = deckGenerationRef.current;

    const getNextTask = (): {
      slide: SlidePage;
      quality: SlideQuality;
    } | null => {
      const slides = slidesRef.current;
      const cur = currentSlideIndexRef.current;
      const transmitted = transmittedQualitiesRef.current;
      if (slides.length === 0) return null;

      if (!transmitted.has(`${cur}-${SlideQuality.PREVIEW}`)) {
        return { slide: slides[cur], quality: SlideQuality.PREVIEW };
      }
      if (!transmitted.has(`${cur}-${SlideQuality.FULL}`)) {
        return { slide: slides[cur], quality: SlideQuality.FULL };
      }
      const nextIdx = cur + 1;
      if (
        nextIdx < slides.length &&
        !transmitted.has(`${nextIdx}-${SlideQuality.PREVIEW}`)
      ) {
        return { slide: slides[nextIdx], quality: SlideQuality.PREVIEW };
      }
      for (let i = 0; i < slides.length; i++) {
        if (!transmitted.has(`${i}-${SlideQuality.PREVIEW}`))
          return { slide: slides[i], quality: SlideQuality.PREVIEW };
        if (!transmitted.has(`${i}-${SlideQuality.FULL}`))
          return { slide: slides[i], quality: SlideQuality.FULL };
      }
      return null;
    };

    try {
      const interruptibleSleep = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = window.setTimeout(() => {
            trickleWakeRef.current = null;
            resolve();
          }, ms);
          trickleWakeRef.current = () => {
            window.clearTimeout(timer);
            trickleWakeRef.current = null;
            resolve();
          };
        });

      while (
        slidesRef.current.length > 0 &&
        clientRef.current &&
        deckGenerationRef.current === myGen
      ) {
        const task = getNextTask();
        if (!task) {
          break;
        }

        const { slide, quality } = task;
        // Skip redundant PREVIEW if FULL slide is already small (<= 24 KB -> arrives in ~3s directly!)
        if (
          quality === SlideQuality.PREVIEW &&
          slide.fullWebP.byteLength <= 24_000
        ) {
          transmittedQualitiesRef.current.add(
            `${slide.index}-${SlideQuality.PREVIEW}`,
          );
          await new Promise((r) => setTimeout(r, 0));
          continue;
        }
        const dataBytes =
          quality === SlideQuality.PREVIEW ? slide.previewWebP : slide.fullWebP;
        if (!dataBytes || dataBytes.byteLength === 0) {
          transmittedQualitiesRef.current.add(`${slide.index}-${quality}`);
          await new Promise((r) => setTimeout(r, 0));
          continue;
        }

        const chunkSize =
          ActiveConfig.totalBandwidthCapBps <= 32_000 ? 900 : 1400;
        const chunks = chunkSlideData(
          slide.index,
          quality,
          dataBytes,
          chunkSize,
        );
        if (chunks.length === 0) {
          transmittedQualitiesRef.current.add(`${slide.index}-${quality}`);
          await new Promise((r) => setTimeout(r, 20));
          continue;
        }

        const startSlideIndex = currentSlideIndexRef.current;
        let allDispatched = true;
        let sendFailed = false;
        for (const chunk of chunks) {
          if (
            currentSlideIndexRef.current !== startSlideIndex ||
            deckGenerationRef.current !== myGen ||
            !clientRef.current
          ) {
            allDispatched = false;
            break;
          }
          const payload = encodeSlideData(chunk);
          const now = Math.round(
            performance.now() - lectureStartTimeRef.current,
          );
          const sent = clientRef.current.send(
            EventType.SLIDE_DATA,
            now,
            payload,
          );
          if (!sent) {
            allDispatched = false;
            sendFailed = true;
            break;
          }
          telemetryRef.current.recordFrame(
            EventType.SLIDE_DATA,
            9 + payload.length,
          );

          // VAD-aware trickle pacing: use 58 kbps when silent/idle, yield to 34 kbps (or 10 kbps in 32k) during active speech
          const micActivelySpeaking =
            !!audioCapturerRef.current?.isRunning() &&
            !audioCapturerRef.current?.isMuted() &&
            performance.now() - lastVoiceSentAtRef.current < 450;
          const idleCeiling = Math.min(
            58_000,
            Math.max(
              ActiveConfig.slideTrickleRateBps,
              ActiveConfig.totalBandwidthCapBps - 6_000,
            ),
          );
          const effectiveTrickleBps = micActivelySpeaking
            ? Math.max(
                10_000,
                ActiveConfig.totalBandwidthCapBps -
                  ActiveConfig.audioBitrateBps -
                  6_000,
              )
            : idleCeiling;
          const chunkDelayMs = Math.round(
            (chunkSize * 8 * 1000) / effectiveTrickleBps,
          );
          await interruptibleSleep(chunkDelayMs);
        }

        if (allDispatched && deckGenerationRef.current === myGen) {
          transmittedQualitiesRef.current.add(`${slide.index}-${quality}`);
        } else if (
          sendFailed ||
          !clientRef.current ||
          deckGenerationRef.current !== myGen
        ) {
          pendingTrickleRef.current = false;
          break;
        }
      }
    } finally {
      isTrickleLoopRunningRef.current = false;
      if (pendingTrickleRef.current && slidesRef.current.length > 0) {
        pendingTrickleRef.current = false;
        void runSlideTrickleLoop();
      }
    }
  }, []);

  const flushInkBatch = useCallback(() => {
    const stroke = activeStrokeRef.current;
    let lastPt = lastSentPointRef.current;
    if (!stroke || rawPointBufferRef.current.length <= 1 || !lastPt) return;

    const simplified = processRawPoints(
      rawPointBufferRef.current,
      ActiveConfig.rdpTolerance,
    );
    const pointsToSend = simplified.slice(1);
    if (pointsToSend.length === 0) return;

    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    for (let i = 0; i < pointsToSend.length; i += 255) {
      const batch = pointsToSend.slice(i, i + 255);
      const payload = encodeDeltaPoints(stroke.id, lastPt, batch);
      clientRef.current?.send(EventType.STROKE_POINTS, now, payload);
      telemetryRef.current.recordFrame(
        EventType.STROKE_POINTS,
        9 + payload.length,
      );
      lastPt = batch[batch.length - 1];
    }

    lastSentPointRef.current = lastPt;
    rawPointBufferRef.current = [lastPt];
  }, []);

  const finalizeActiveStroke = useCallback(
    (finalPt?: NormalizedPoint) => {
      const stroke = activeStrokeRef.current;
      if (!stroke) return;

      const pt = finalPt ?? stroke.points[stroke.points.length - 1];
      if (pt) {
        const lastPt = stroke.points[stroke.points.length - 1];
        const inkCanvas = inkCanvasRef.current;
        const ctx = inkCanvas?.getContext("2d");
        if (finalPt && ctx && lastPt) {
          drawSegment(ctx, lastPt, pt, stroke);
        }
        if (finalPt) {
          stroke.points.push(pt);
          rawPointBufferRef.current.push(pt);
        }
      }

      flushInkBatch();
      if (inkBatchTimerRef.current) {
        window.clearInterval(inkBatchTimerRef.current);
        inkBatchTimerRef.current = null;
      }

      const endPt = pt ?? { x: 0, y: 0 };
      const payload = encodeStrokeEnd({
        strokeId: stroke.id,
        endX: endPt.x,
        endY: endPt.y,
      });
      const now = Math.round(performance.now() - lectureStartTimeRef.current);
      clientRef.current?.send(EventType.STROKE_END, now, payload);
      telemetryRef.current.recordFrame(
        EventType.STROKE_END,
        9 + payload.length,
      );
      logActivity(
        "STROKE",
        `Dispatched Stroke #${stroke.id} (${stroke.points.length} pts)`,
      );

      // Re-render current slide strokes cleanly when highlighter finishes so alpha doesn't stack on segments
      if (stroke.tool === ToolType.HIGHLIGHTER) {
        const inkCanvas = inkCanvasRef.current;
        const inkCtx = inkCanvas?.getContext("2d");
        if (inkCanvas && inkCtx) {
          inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
          const existing = slideStrokesRef.current.get(
            currentSlideIndexRef.current,
          );
          if (existing) {
            for (const s of existing) renderFullStroke(inkCtx, s);
          }
        }
      }

      activeStrokeRef.current = null;
      lastSentPointRef.current = null;
      rawPointBufferRef.current = [];
      debouncedSaveSession();
    },
    [debouncedSaveSession, flushInkBatch, logActivity],
  );

  const activateSlide = useCallback(
    (index: number) => {
      const slides = slidesRef.current;
      if (index < 0 || index >= slides.length) return;
      finalizeActiveStroke();
      currentSlideIndexRef.current = index;
      trickleWakeRef.current?.();

      const slide = slides[index];
      renderSlideToBackground(slide.localWebP ?? slide.fullWebP, index);

      const inkCanvas = inkCanvasRef.current;
      const inkCtx = inkCanvas?.getContext("2d");
      if (inkCanvas && inkCtx) {
        inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
        const existing = slideStrokesRef.current.get(index);
        if (existing) {
          for (const stroke of existing) renderFullStroke(inkCtx, stroke);
        }
      }

      const nextText = `${index + 1} / ${slides.length}`;
      setSlideText(nextText);

      const now = Math.round(performance.now() - lectureStartTimeRef.current);
      const changePayload = encodeSlideChange({
        slideIndex: index,
        totalSlides: slides.length,
        slideId: `slide-${index + 1}`,
      });
      clientRef.current?.send(EventType.SLIDE_CHANGE, now, changePayload);
      telemetryRef.current.recordFrame(
        EventType.SLIDE_CHANGE,
        9 + changePayload.length,
      );
      logActivity("SLIDE_CHANGE", `Switched to slide ${nextText}`);

      debouncedSaveSession();
      void runSlideTrickleLoop();
    },
    [
      debouncedSaveSession,
      finalizeActiveStroke,
      logActivity,
      renderSlideToBackground,
      runSlideTrickleLoop,
    ],
  );

  // Sync fullscreen state & keyboard slide/fullscreen shortcuts
  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        activateSlide(currentSlideIndexRef.current + 1);
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        activateSlide(currentSlideIndexRef.current - 1);
      } else if (e.key === "f" || e.key === "F") {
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
  }, [activateSlide]);

  // Mount-once initialization
  useEffect(() => {
    lectureStartTimeRef.current = performance.now();
    nextStrokeIdRef.current = (Date.now() % 30_000) + 1;

    const session = getCurrentSession();
    const activeRoom = session?.user?.roomCode || "room-101";
    const displayName = session?.user?.name || "Prof. Elena Vance";
    roomCodeRef.current = activeRoom;
    setRoomCode(activeRoom);
    setUserName(displayName);

    const slideCanvas = slideCanvasRef.current;
    const slideCtx = slideCanvas?.getContext("2d");
    if (slideCanvas && slideCtx) {
      slideCtx.fillStyle = "#ffffff";
      slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
      slideCtx.fillStyle = "#64748b";
      slideCtx.font = "24px sans-serif";
      slideCtx.textAlign = "center";
      slideCtx.fillText(
        "Whiteboard Ready — Upload Slides or Draw Here",
        slideCanvas.width / 2,
        slideCanvas.height / 2,
      );
    }

    const client = new NetworkClient("teacher", {
      roomCode: activeRoom,
      token: session?.accessToken,
      displayName,
      clientId: session?.user?.id,
    });
    clientRef.current = client;
    const unsubStatus = client.onStatus((isConn) => {
      setConnected(isConn);
      if (isConn && slidesRef.current.length > 0) {
        transmittedQualitiesRef.current.clear();
        const idx = currentSlideIndexRef.current;
        const now = Math.round(performance.now() - lectureStartTimeRef.current);
        client.send(
          EventType.SLIDE_CHANGE,
          now,
          encodeSlideChange({
            slideIndex: idx,
            totalSlides: slidesRef.current.length,
            slideId: `slide-${idx + 1}`,
          }),
        );
        void runSlideTrickleLoop();
      }
    });

    // Teacher audio player so host can hear student questions
    const studentPlayer = new AudioPlayoutEngine(ActiveConfig.playoutBufferMs);
    studentAudioPlayerRef.current = studentPlayer;
    void studentPlayer.enable().catch(() => {});

    const unlockTeacherSpeaker = () => {
      void studentPlayer.resumeIfSuspended();
    };
    window.addEventListener("pointerdown", unlockTeacherSpeaker, {
      passive: true,
    });
    window.addEventListener("keydown", unlockTeacherSpeaker, { passive: true });

    const unsubFrame = client.onFrame((header, payload) => {
      if (header.type === EventType.ROSTER_UPDATE) {
        setRoster(decodeRosterUpdate(payload));
        return;
      }
      if (header.type === EventType.STUDENT_AUDIO) {
        const audio = decodeStudentAudio(payload);
        studentPlayer.resetForSpeaker(audio.speakerId);
        studentPlayer.pushFrame(
          header.timestamp,
          audio.durationMs,
          audio.data,
          audio.codecId,
        );
      }
    });

    const capturer = new AudioCapturer(
      ActiveConfig.audioBitrateBps,
      ActiveConfig.audioChunkDurationMs,
      (opusBytes, durationMs, codecId) => {
        if (opusBytes.byteLength > 0) {
          lastVoiceSentAtRef.current = performance.now();
        }
        const now = Math.round(performance.now() - lectureStartTimeRef.current);
        const payload = encodeAudioChunk({
          codecId,
          durationMs,
          data: opusBytes,
        });
        if (client.send(EventType.AUDIO_CHUNK, now, payload)) {
          telemetryRef.current.recordFrame(
            EventType.AUDIO_CHUNK,
            9 + payload.length,
          );
        }
      },
    );
    audioCapturerRef.current = capturer;

    const telemetryInterval = window.setInterval(() => {
      setMetrics(telemetryRef.current.tick());
    }, 500);

    void refreshAuthSession().then((fresh) => {
      if (fresh?.accessToken) client.setToken(fresh.accessToken);
      client.connect();
    });

    void loadSession().then((saved) => {
      if (saved?.slides && saved.slides.length > 0) {
        slidesRef.current = saved.slides;
        const idx = Math.min(
          saved.currentSlideIndex || 0,
          saved.slides.length - 1,
        );
        let maxStrokeId = 0;
        if (saved.slideStrokes) {
          for (const [sIdx, strokes] of saved.slideStrokes) {
            slideStrokesRef.current.set(sIdx, strokes);
            for (const s of strokes) {
              if (s.id > maxStrokeId) maxStrokeId = s.id;
            }
          }
        }
        if (maxStrokeId > 0) {
          nextStrokeIdRef.current = (maxStrokeId % 65535) + 1;
        }
        logActivity(
          "RESTORE",
          `Restored ${saved.slides.length} slide(s) from previous session`,
        );
        activateSlide(idx);
      }
    });

    return () => {
      unsubStatus();
      unsubFrame();
      window.removeEventListener("pointerdown", unlockTeacherSpeaker);
      window.removeEventListener("keydown", unlockTeacherSpeaker);
      window.clearInterval(telemetryInterval);
      if (inkBatchTimerRef.current)
        window.clearInterval(inkBatchTimerRef.current);
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      studentPlayer.stop();
      capturer.stop();
      client.close();
    };
  }, [activateSlide, logActivity, runSlideTrickleLoop]);

  const sendModeration = (
    action: ModerationAction,
    targetId: string,
    enabled: boolean,
  ) => {
    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    const payload = encodeModeration({ action, targetId, enabled });
    clientRef.current?.send(EventType.MODERATION, now, payload);
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = inkCanvasRef.current;
    if (!canvas) return;
    e.preventDefault();
    if (activeStrokeRef.current) {
      finalizeActiveStroke();
    }
    canvas.setPointerCapture(e.pointerId);

    const pt = normalizePoint(canvas, e.clientX, e.clientY);
    const strokeId = ((nextStrokeIdRef.current++ - 1) % 65535) + 1;
    const { tool, rgb, width } = toolRef.current;

    const stroke: ActiveStroke = {
      id: strokeId,
      color: formatStrokeColor(rgb.r, rgb.g, rgb.b, tool),
      width,
      tool,
      points: [pt],
    };
    activeStrokeRef.current = stroke;

    const curSlide = currentSlideIndexRef.current;
    if (!slideStrokesRef.current.has(curSlide)) {
      slideStrokesRef.current.set(curSlide, []);
    }
    slideStrokesRef.current.get(curSlide)!.push(stroke);

    rawPointBufferRef.current = [pt];
    lastSentPointRef.current = pt;

    const payload = encodeStrokeStart({
      strokeId,
      colorR: rgb.r,
      colorG: rgb.g,
      colorB: rgb.b,
      strokeWidth: width,
      tool,
      startX: pt.x,
      startY: pt.y,
    });
    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    clientRef.current?.send(EventType.STROKE_START, now, payload);
    telemetryRef.current.recordFrame(
      EventType.STROKE_START,
      9 + payload.length,
    );

    if (!inkBatchTimerRef.current) {
      inkBatchTimerRef.current = window.setInterval(
        flushInkBatch,
        ActiveConfig.inkBatchIntervalMs,
      );
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const stroke = activeStrokeRef.current;
    const canvas = inkCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!stroke || !canvas || !ctx) return;
    e.preventDefault();

    const pt = normalizePoint(canvas, e.clientX, e.clientY);
    const prevPt = stroke.points[stroke.points.length - 1];
    drawSegment(ctx, prevPt, pt, stroke);
    stroke.points.push(pt);
    rawPointBufferRef.current.push(pt);
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const stroke = activeStrokeRef.current;
    const canvas = inkCanvasRef.current;
    if (!stroke || !canvas) return;
    e.preventDefault();

    const pt = normalizePoint(canvas, e.clientX, e.clientY);
    finalizeActiveStroke(pt);
  };

  const ingestSlideFiles = async (fileList: File[]) => {
    if (fileList.length === 0) return;

    finalizeActiveStroke();
    deckGenerationRef.current++;
    trickleWakeRef.current?.();

    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    clientRef.current?.send(EventType.CLEAR, now, encodeClear({ scope: 1 }));

    slidesRef.current = [];
    slideStrokesRef.current.clear();
    transmittedQualitiesRef.current.clear();
    setUploadProgress(`Loading ${fileList.length} file(s)...`);
    logActivity(
      "SLIDE",
      `Processing ${fileList.length} presentation file(s)...`,
    );

    try {
      for (let i = 0; i < fileList.length; i++) {
        const file = fileList[i];
        const lowerName = file.name.toLowerCase();
        if (file.type === "application/pdf" || lowerName.endsWith(".pdf")) {
          const pdfSlides = await processPdfFile(
            file,
            (cur, total) => {
              setUploadProgress(`Rendering PDF ${cur}/${total}...`);
            },
            slidesRef.current.length,
          );
          slidesRef.current.push(...pdfSlides);
        } else if (
          file.type.startsWith("image/") ||
          /\.(png|jpe?g|webp)$/i.test(lowerName)
        ) {
          setUploadProgress(`Processing image ${i + 1}/${fileList.length}...`);
          const imgSlide = await processImageFile(
            file,
            slidesRef.current.length,
          );
          slidesRef.current.push(imgSlide);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[Teacher] Slide processing error:", err);
      logActivity("SLIDE_ERR", `Upload failed: ${msg}`);
      alert(`Slide upload failed: ${msg}`);
    } finally {
      setUploadProgress(null);
    }

    if (slidesRef.current.length === 0) return;

    logActivity(
      "SLIDE",
      `Loaded ${slidesRef.current.length} slide pages successfully (Background prefetch active)`,
    );
    activateSlide(0);

    for (const s of slidesRef.current) {
      void uploadSlideBackup(
        roomCodeRef.current,
        s.index,
        SlideQuality.PREVIEW,
        s.previewWebP,
      );
      void uploadSlideBackup(
        roomCodeRef.current,
        s.index,
        SlideQuality.FULL,
        s.fullWebP,
      );
    }
    const compactSlides = slidesRef.current.map(
      ({ localWebP: _drop, ...rest }) => rest,
    );
    void saveSession({
      slides: compactSlides,
      currentSlideIndex: 0,
      slideStrokes: [],
    });
  };

  const handleFilesSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const fileList = Array.from(files);
    e.target.value = "";
    await ingestSlideFiles(fileList);
  };

  const handleResetSlides = async () => {
    finalizeActiveStroke();
    deckGenerationRef.current++;
    trickleWakeRef.current?.();
    slidesRef.current = [];
    currentSlideIndexRef.current = 0;
    slideStrokesRef.current.clear();
    transmittedQualitiesRef.current.clear();
    await clearSession();

    const slideCanvas = slideCanvasRef.current;
    const slideCtx = slideCanvas?.getContext("2d");
    if (slideCanvas && slideCtx) {
      slideCtx.fillStyle = "#ffffff";
      slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
      slideCtx.fillStyle = "#64748b";
      slideCtx.font = "24px sans-serif";
      slideCtx.textAlign = "center";
      slideCtx.fillText(
        "Whiteboard Mode — Upload Slides or Draw Here",
        slideCanvas.width / 2,
        slideCanvas.height / 2,
      );
    }
    const inkCanvas = inkCanvasRef.current;
    inkCanvas
      ?.getContext("2d")
      ?.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
    setSlideText("1 / 1");

    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    clientRef.current?.send(EventType.CLEAR, now, encodeClear({ scope: 1 }));
    clientRef.current?.send(
      EventType.SLIDE_CHANGE,
      now,
      encodeSlideChange({
        slideIndex: 0,
        totalSlides: 1,
        slideId: "whiteboard",
      }),
    );
    logActivity("RESET", "Reset presentation to clean whiteboard");
  };

  const handleClearInk = () => {
    const inkCanvas = inkCanvasRef.current;
    inkCanvas
      ?.getContext("2d")
      ?.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
    slideStrokesRef.current.delete(currentSlideIndexRef.current);

    const payload = encodeClear({ scope: 0 });
    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    clientRef.current?.send(EventType.CLEAR, now, payload);
    telemetryRef.current.recordFrame(EventType.CLEAR, 9 + payload.length);
    logActivity(
      "CLEAR",
      `Cleared slide ${currentSlideIndexRef.current + 1} ink`,
    );
    debouncedSaveSession();
  };

  const handleToggleMic = async () => {
    const capturer = audioCapturerRef.current;
    if (!capturer) return;

    if (!capturer.isRunning()) {
      try {
        await capturer.start();
        setMicState("live");
        logActivity(
          "AUDIO",
          `Streaming ${ActiveConfig.audioBitrateBps / 1000} kbps Opus (${ActiveConfig.audioChunkDurationMs}ms frames)`,
        );
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Microphone access denied";
        logActivity("AUDIO_ERR", msg);
        alert(msg);
      }
      return;
    }

    const nextMuted = !capturer.isMuted();
    capturer.setMuted(nextMuted);
    setMicState(nextMuted ? "muted" : "live");
    logActivity("AUDIO", nextMuted ? "Microphone muted" : "Microphone unmuted");
  };

  const handleBandwidthChange = async (nextCap: 64 | 32) => {
    setCapKbps(nextCap);
    updateActiveConfig(
      nextCap === 32 ? LOW_BANDWIDTH_32K_CONFIG : DEFAULT_CONFIG,
    );
    audioCapturerRef.current?.setProfile(
      ActiveConfig.audioBitrateBps,
      ActiveConfig.audioChunkDurationMs,
    );

    const apiBase =
      process.env.NEXT_PUBLIC_API_URL ||
      `${window.location.protocol}//${window.location.hostname || "localhost"}:${DEFAULT_CONFIG.network.wsPort}`;
    try {
      await fetch(`${apiBase.replace(/\/$/, "")}/config/bandwidth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capKbps: nextCap }),
      });
      logActivity("GOVERNOR", `Switched network cap to ${nextCap} kbps`);
    } catch {
      logActivity(
        "GOVERNOR",
        `Local profile set to ${nextCap} kbps (server update failed)`,
      );
    }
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

  const activeStudents = roster.participants.filter(
    (p: ParticipantInfo) => p.admitted && !p.kicked,
  );
  const waitingOrKicked = roster.participants.filter(
    (p: ParticipantInfo) => !p.admitted || p.kicked,
  );
  const speakingStudent = roster.participants.find(
    (p: ParticipantInfo) => p.speaking,
  );
  const needsAttention = roster.participants.some(
    (p: ParticipantInfo) => p.handRaised || (!p.admitted && !p.kicked),
  );

  return (
    <div className="meeting-shell">
      {/* Top Studio Header */}
      <header className="meeting-topbar">
        <div className="meeting-topbar-group">
          <div className="logo">
            <span className="logo-icon">
              <Radio size={18} strokeWidth={2.2} />
            </span>
            <span>LowCast Studio</span>
          </div>
          <span className="badge badge-neutral">Room: {roomCode}</span>
          <span
            className={`badge ${connected ? "badge-connected" : "badge-disconnected"}`}
          >
            <span className="status-dot" />
            {connected ? "Live" : "Reconnecting"}
          </span>
        </div>

        <div className="telemetry-strip">
          <div className="telemetry-item">
            <span className="telemetry-label">Total:</span>
            <span className="telemetry-value">
              {metrics.totalKbps.toFixed(1)}/{capKbps} kbps
            </span>
          </div>
          <div className="telemetry-item">
            <span className="telemetry-label">Audio:</span>
            <span className="telemetry-value" style={{ color: "#34d399" }}>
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
            <span className="telemetry-label">Slide:</span>
            <span className="telemetry-value">{slideText}</span>
          </div>
        </div>

        <div className="meeting-topbar-group">
          <span className="badge badge-role">
            <Presentation size={13} />
            {userName}
          </span>
        </div>
      </header>

      {/* Main Stage + Collapsible Drawer */}
      <main className="meeting-main">
        <div ref={stageContainerRef} className="stage-container">
          <div className="teacher-toolbar">
            <div
              style={{
                display: "flex",
                gap: "0.35rem",
                flexWrap: "wrap",
                alignItems: "center",
              }}
            >
              {TOOL_OPTIONS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`tool-btn ${activeToolId === t.id ? "active" : ""}`}
                  onClick={() => {
                    setActiveToolId(t.id);
                    toolRef.current = {
                      ...toolRef.current,
                      tool: t.tool,
                      rgb: t.rgb,
                    };
                  }}
                >
                  {t.id === "highlight" ? (
                    <Highlighter size={13} style={{ color: t.swatch }} />
                  ) : t.id === "eraser" ? (
                    <Eraser size={13} />
                  ) : (
                    <span
                      className="color-swatch"
                      style={{ backgroundColor: t.swatch }}
                    />
                  )}
                  <span>{t.label}</span>
                </button>
              ))}

              <select
                value={String(strokeWidth)}
                onChange={(e) => {
                  const w = parseInt(e.target.value, 10);
                  setStrokeWidth(w);
                  toolRef.current.width = w;
                }}
                className="compact-select"
                aria-label="Stroke width"
              >
                <option value="2">2px</option>
                <option value="4">4px</option>
                <option value="8">8px</option>
              </select>

              <button
                type="button"
                onClick={handleClearInk}
                className="tool-btn"
                style={{
                  borderColor: "rgba(239, 68, 68, 0.4)",
                  color: "#fca5a5",
                }}
              >
                <Trash2 size={13} />
                <span>Clear</span>
              </button>
            </div>

            <div
              style={{ display: "flex", gap: "0.35rem", alignItems: "center" }}
            >
              {speakingStudent && (
                <span
                  className="badge badge-connected"
                  style={{ textTransform: "none" }}
                >
                  <Volume2 size={12} />
                  <span>{speakingStudent.name}</span>
                </span>
              )}
              <button
                type="button"
                onClick={() => activateSlide(currentSlideIndexRef.current - 1)}
                className="tool-btn"
                title="Previous slide"
              >
                <ChevronLeft size={14} />
              </button>
              <span
                style={{
                  fontSize: "0.78rem",
                  fontWeight: 600,
                  minWidth: "46px",
                  textAlign: "center",
                }}
              >
                {slideText}
              </span>
              <button
                type="button"
                onClick={() => activateSlide(currentSlideIndexRef.current + 1)}
                className="tool-btn"
                title="Next slide"
              >
                <ChevronRight size={14} />
              </button>

              {uploadProgress && (
                <span
                  style={{
                    fontSize: "0.75rem",
                    color: "var(--accent-cyan)",
                    fontWeight: 600,
                    padding: "0 0.35rem",
                  }}
                >
                  {uploadProgress}
                </span>
              )}
              <button
                type="button"
                onClick={() => void handleToggleFullscreen()}
                className="tool-btn"
                title={
                  isFullscreen
                    ? "Exit Slides Fullscreen (F)"
                    : "Slides Fullscreen (F)"
                }
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "0.25rem",
                }}
              >
                {isFullscreen ? (
                  <Minimize2 size={13} />
                ) : (
                  <Maximize2 size={13} />
                )}
                <span>{isFullscreen ? "Exit" : "Fullscreen"}</span>
              </button>
            </div>
          </div>

          <div
            className="stage-viewport"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const dropped = Array.from(e.dataTransfer.files);
              if (dropped.length > 0) void ingestSlideFiles(dropped);
            }}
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
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  height: "100%",
                  touchAction: "none",
                  cursor: "crosshair",
                }}
              />
            </div>
          </div>
        </div>

        {drawerTab && (
          <aside className="meeting-drawer">
            <div className="drawer-header">
              <div
                style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}
              >
                {drawerTab === "participants" ? (
                  <>
                    <Users size={15} style={{ color: "var(--accent-cyan)" }} />
                    <span>Participants ({activeStudents.length})</span>
                  </>
                ) : (
                  <>
                    <Terminal
                      size={15}
                      style={{ color: "var(--accent-cyan)" }}
                    />
                    <span>Dispatch Log</span>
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
                className={`drawer-tab ${drawerTab === "participants" ? "active" : ""}`}
                onClick={() => setDrawerTab("participants")}
              >
                <Users size={14} />
                <span>People ({activeStudents.length})</span>
              </button>
              <button
                type="button"
                className={`drawer-tab ${drawerTab === "logs" ? "active" : ""}`}
                onClick={() => setDrawerTab("logs")}
              >
                <Terminal size={14} />
                <span>Logs</span>
              </button>
            </div>

            {drawerTab === "participants" ? (
              <div className="drawer-body">
                {/* Room-wide Permission Toggles */}
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.45rem",
                  }}
                >
                  <button
                    type="button"
                    onClick={() =>
                      sendModeration(
                        ModerationAction.ALLOW_MIC_ALL,
                        "",
                        !roster.allowAllMics,
                      )
                    }
                    className={`tool-btn ${roster.allowAllMics ? "active" : ""}`}
                    style={{
                      justifyContent: "space-between",
                      padding: "0.48rem 0.65rem",
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "0.4rem",
                      }}
                    >
                      {roster.allowAllMics ? (
                        <Mic size={14} />
                      ) : (
                        <MicOff size={14} />
                      )}
                      <span>Allow All Student Mics</span>
                    </span>
                    <span>{roster.allowAllMics ? "ON" : "OFF"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      sendModeration(
                        ModerationAction.SET_ADMISSION_MODE,
                        "",
                        !roster.requireApproval,
                      )
                    }
                    className={`tool-btn ${roster.requireApproval ? "active" : ""}`}
                    style={{
                      justifyContent: "space-between",
                      padding: "0.48rem 0.65rem",
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "0.4rem",
                      }}
                    >
                      {roster.requireApproval ? (
                        <Lock size={14} />
                      ) : (
                        <Unlock size={14} />
                      )}
                      <span>Require Host Approval</span>
                    </span>
                    <span>{roster.requireApproval ? "ON" : "OFF"}</span>
                  </button>
                </div>

                {/* Waiting / Removed List */}
                {waitingOrKicked.length > 0 && (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "0.4rem",
                    }}
                  >
                    <div
                      style={{
                        fontSize: "0.74rem",
                        fontWeight: 600,
                        color: "var(--text-muted)",
                        textTransform: "uppercase",
                      }}
                    >
                      Waiting / Removed ({waitingOrKicked.length})
                    </div>
                    {waitingOrKicked.map((p) => (
                      <div key={p.id} className="participant-row">
                        <div style={{ minWidth: 0 }}>
                          <div className="participant-name">{p.name}</div>
                          <div
                            style={{
                              fontSize: "0.7rem",
                              color: p.kicked ? "#f87171" : "#fbbf24",
                            }}
                          >
                            {p.kicked ? "Removed" : "Waiting to join"}
                          </div>
                        </div>
                        <div className="participant-actions">
                          <button
                            type="button"
                            onClick={() =>
                              sendModeration(
                                ModerationAction.ALLOW_STUDENT,
                                p.id,
                                true,
                              )
                            }
                            className="mini-icon-btn active"
                            title="Allow student into room"
                          >
                            <UserCheck size={13} />
                            <span>Allow</span>
                          </button>
                          {!p.kicked && (
                            <button
                              type="button"
                              onClick={() =>
                                sendModeration(
                                  ModerationAction.KICK_STUDENT,
                                  p.id,
                                  true,
                                )
                              }
                              className="mini-icon-btn danger"
                              title="Deny / Remove student"
                            >
                              <UserX size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Active Students */}
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.4rem",
                  }}
                >
                  <div
                    style={{
                      fontSize: "0.74rem",
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      textTransform: "uppercase",
                    }}
                  >
                    In Classroom ({activeStudents.length})
                  </div>
                  {activeStudents.length === 0 ? (
                    <div
                      style={{
                        fontSize: "0.8rem",
                        color: "var(--text-muted)",
                        padding: "0.6rem",
                        border: "1px dashed var(--border-color)",
                        borderRadius: "0.45rem",
                      }}
                    >
                      No students connected in {roomCode} yet.
                    </div>
                  ) : (
                    activeStudents.map((p) => (
                      <div key={p.id} className="participant-row">
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "0.4rem",
                            minWidth: 0,
                          }}
                        >
                          <span className="participant-name">{p.name}</span>
                          {p.handRaised && (
                            <Hand
                              size={13}
                              style={{
                                color: "var(--accent-amber)",
                                flexShrink: 0,
                              }}
                            />
                          )}
                          {p.speaking && (
                            <Volume2
                              size={13}
                              style={{ color: "#34d399", flexShrink: 0 }}
                            />
                          )}
                        </div>
                        <div className="participant-actions">
                          <button
                            type="button"
                            onClick={() =>
                              sendModeration(
                                ModerationAction.ALLOW_MIC_ONE,
                                p.id,
                                !p.micAllowed,
                              )
                            }
                            className={`mini-icon-btn ${p.micAllowed ? "active" : ""}`}
                            title={
                              p.micAllowed
                                ? "Revoke student mic"
                                : "Allow student mic"
                            }
                          >
                            {p.micAllowed ? (
                              <Mic size={13} />
                            ) : (
                              <MicOff size={13} />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              sendModeration(
                                ModerationAction.KICK_STUDENT,
                                p.id,
                                true,
                              )
                            }
                            className="mini-icon-btn danger"
                            title="Kick student"
                          >
                            <UserX size={13} />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <div className="drawer-body">
                <div className="log-box">
                  {logs.map((item) => (
                    <div key={item.id} className="log-entry">
                      <span className="log-time">[{item.time}]</span>
                      <span className="log-type">{item.type}</span>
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
        <div className="dock-group">
          <label className="dock-btn" style={{ cursor: "pointer" }}>
            <Upload size={15} />
            <span>Upload Slides</span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,application/pdf"
              multiple
              onChange={(e) => void handleFilesSelected(e)}
              style={{ display: "none" }}
            />
          </label>
          <button
            type="button"
            onClick={() => void handleResetSlides()}
            className="dock-btn"
            title="Reset slides to blank whiteboard"
          >
            <RotateCcw size={15} />
            <span>Reset</span>
          </button>
        </div>

        <div className="dock-group">
          <button
            type="button"
            onClick={() => void handleToggleMic()}
            className={`dock-btn ${
              micState === "live"
                ? "dock-btn-live"
                : micState === "muted"
                  ? "dock-btn-warn"
                  : ""
            }`}
            title="Start or mute Opus microphone stream"
          >
            {micState === "muted" ? <MicOff size={16} /> : <Mic size={16} />}
            <span>
              {micState === "live"
                ? "Mic Live"
                : micState === "muted"
                  ? "Mic Muted"
                  : "Start Mic"}
            </span>
          </button>

          <select
            value={String(capKbps)}
            onChange={(e) =>
              void handleBandwidthChange(e.target.value === "32" ? 32 : 64)
            }
            className="compact-select"
            title="Switch bandwidth governor ceiling"
            style={{ borderRadius: "9999px", padding: "0.46rem 0.75rem" }}
          >
            <option value="64">Cap: 64 kbps</option>
            <option value="32">Cap: 32 kbps</option>
          </select>

          <button
            type="button"
            onClick={() =>
              setDrawerTab((v) =>
                v === "participants" ? null : "participants",
              )
            }
            className={`dock-btn ${drawerTab === "participants" ? "dock-btn-active" : ""}`}
            title="Manage students & mic permissions"
          >
            <Users size={16} />
            <span>People ({activeStudents.length})</span>
            {needsAttention && <span className="unread-dot" />}
          </button>

          <button
            type="button"
            onClick={() => setDrawerTab((v) => (v === "logs" ? null : "logs"))}
            className={`dock-btn ${drawerTab === "logs" ? "dock-btn-active" : ""}`}
            title="Toggle Dispatch Log"
          >
            <Terminal size={16} />
            <span>Logs</span>
          </button>

          <button
            type="button"
            onClick={() => void handleToggleFullscreen()}
            className={`dock-btn ${isFullscreen ? "dock-btn-active" : ""}`}
            title={isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
          >
            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            <span>{isFullscreen ? "Exit" : "Fullscreen"}</span>
          </button>

          <button
            type="button"
            onClick={() => void signOut().then(() => router.push("/"))}
            className="dock-btn dock-btn-danger"
            title="End Session"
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
            {roomCode} · {capKbps} kbps cap
          </span>
        </div>
      </footer>
    </div>
  );
}
