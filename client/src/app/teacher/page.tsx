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
  EventType,
  SlideQuality,
  ToolType,
  NormalizedPoint,
  ActiveConfig,
  DEFAULT_CONFIG,
  LOW_BANDWIDTH_32K_CONFIG,
  TelemetryMetrics,
  updateActiveConfig,
  encodeStrokeStart,
  encodeDeltaPoints,
  encodeStrokeEnd,
  encodeClear,
  encodeSlideChange,
  encodeSlideData,
  encodeAudioChunk,
} from "@lowcast/shared";
import { NetworkClient } from "@/network";
import { TelemetryTracker } from "@/telemetry";
import { AudioCapturer } from "@/audio";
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
    bg: "#000",
    fg: "#fff",
  },
  {
    id: "red",
    label: "Red",
    tool: ToolType.PEN,
    rgb: { r: 239, g: 68, b: 68 },
    bg: "#ef4444",
    fg: "#fff",
  },
  {
    id: "blue",
    label: "Blue",
    tool: ToolType.PEN,
    rgb: { r: 59, g: 130, b: 246 },
    bg: "#3b82f6",
    fg: "#fff",
  },
  {
    id: "green",
    label: "Green",
    tool: ToolType.PEN,
    rgb: { r: 16, g: 185, b: 129 },
    bg: "#10b981",
    fg: "#fff",
  },
  {
    id: "highlight",
    label: "Highlight",
    tool: ToolType.HIGHLIGHTER,
    rgb: { r: 245, g: 158, b: 11 },
    bg: "#f59e0b",
    fg: "#000",
  },
  {
    id: "eraser",
    label: "Eraser",
    tool: ToolType.ERASER,
    rgb: { r: 0, g: 0, b: 0 },
    bg: "#64748b",
    fg: "#fff",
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
  const [logs, setLogs] = useState<LogItem[]>([]);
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

  // DOM & engine refs (kept outside React render loop for 60fps canvas/audio performance)
  const slideCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const inkCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const clientRef = useRef<NetworkClient | null>(null);
  const telemetryRef = useRef<TelemetryTracker>(new TelemetryTracker());
  const audioCapturerRef = useRef<AudioCapturer | null>(null);
  const lectureStartTimeRef = useRef<number>(0);

  // Mutable lecture state refs
  const slidesRef = useRef<SlidePage[]>([]);
  const currentSlideIndexRef = useRef(0);
  const slideStrokesRef = useRef<Map<number, ActiveStroke[]>>(new Map());
  const transmittedQualitiesRef = useRef<Set<string>>(new Set());
  const isTrickleLoopRunningRef = useRef(false);
  const trickleWakeRef = useRef<(() => void) | null>(null);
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
      void saveSession({
        slides: slidesRef.current,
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

      const blob = new Blob([webpBytes as unknown as BlobPart], {
        type: "image/webp",
      });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        if (currentSlideIndexRef.current === expectedSlideIndex) {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
        URL.revokeObjectURL(url);
      };
      img.src = url;
    },
    [],
  );

  const runSlideTrickleLoop = useCallback(async () => {
    if (isTrickleLoopRunningRef.current) return;
    isTrickleLoopRunningRef.current = true;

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

      const chunkSize = 1024;
      while (slidesRef.current.length > 0 && clientRef.current) {
        const task = getNextTask();
        if (!task) {
          break;
        }

        const { slide, quality } = task;
        const dataBytes =
          quality === SlideQuality.PREVIEW ? slide.previewWebP : slide.fullWebP;
        if (!dataBytes || dataBytes.byteLength === 0) {
          transmittedQualitiesRef.current.add(`${slide.index}-${quality}`);
          continue;
        }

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
        for (const chunk of chunks) {
          if (
            currentSlideIndexRef.current !== startSlideIndex ||
            !clientRef.current
          ) {
            allDispatched = false;
            break;
          }
          const payload = encodeSlideData(chunk);
          const now = Math.round(
            performance.now() - lectureStartTimeRef.current,
          );
          clientRef.current.send(EventType.SLIDE_DATA, now, payload);
          telemetryRef.current.recordFrame(
            EventType.SLIDE_DATA,
            9 + payload.length,
          );

          const micActive =
            !!audioCapturerRef.current?.isRunning() &&
            !audioCapturerRef.current?.isMuted();
          const effectiveTrickleBps = micActive
            ? Math.min(
                ActiveConfig.slideTrickleRateBps,
                Math.max(
                  8_000,
                  ActiveConfig.totalBandwidthCapBps -
                    ActiveConfig.audioBitrateBps -
                    12_000,
                ),
              )
            : ActiveConfig.slideTrickleRateBps;
          const chunkDelayMs = Math.round(
            (chunkSize * 8 * 1000) / effectiveTrickleBps,
          );
          await interruptibleSleep(chunkDelayMs);
        }

        if (allDispatched) {
          transmittedQualitiesRef.current.add(`${slide.index}-${quality}`);
        }
      }
    } finally {
      isTrickleLoopRunningRef.current = false;
    }
  }, []);

  const activateSlide = useCallback(
    (index: number) => {
      const slides = slidesRef.current;
      if (index < 0 || index >= slides.length) return;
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
      logActivity,
      renderSlideToBackground,
      runSlideTrickleLoop,
    ],
  );

  // Mount-once initialization for WebSocket, AudioCapturer, blank canvas, and IndexedDB restore
  useEffect(() => {
    lectureStartTimeRef.current = performance.now();

    const session = getCurrentSession();
    const activeRoom = session?.user?.roomCode || "room-101";
    roomCodeRef.current = activeRoom;
    setRoomCode(activeRoom);
    if (session?.user) {
      setUserName(session.user.name);
    }

    const slideCanvas = slideCanvasRef.current;
    const slideCtx = slideCanvas?.getContext("2d");
    if (slideCanvas && slideCtx) {
      slideCtx.fillStyle = "#ffffff";
      slideCtx.fillRect(0, 0, slideCanvas.width, slideCanvas.height);
      slideCtx.fillStyle = "#64748b";
      slideCtx.font = "24px sans-serif";
      slideCtx.textAlign = "center";
      slideCtx.fillText(
        'No Slides Loaded — Use "Upload Slides" or Draw Below',
        slideCanvas.width / 2,
        slideCanvas.height / 2,
      );
    }

    const client = new NetworkClient("teacher", {
      roomCode: activeRoom,
      token: session?.accessToken,
    });
    clientRef.current = client;
    const unsubStatus = client.onStatus((isConn) => setConnected(isConn));

    const capturer = new AudioCapturer(
      ActiveConfig.audioBitrateBps,
      ActiveConfig.audioChunkDurationMs,
      (opusBytes, durationMs, codecId) => {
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
        if (saved.slideStrokes) {
          for (const [sIdx, strokes] of saved.slideStrokes) {
            slideStrokesRef.current.set(sIdx, strokes);
          }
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
      window.clearInterval(telemetryInterval);
      if (inkBatchTimerRef.current)
        window.clearInterval(inkBatchTimerRef.current);
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      capturer.stop();
      client.close();
    };
  }, [activateSlide, logActivity]);

  const flushInkBatch = useCallback(() => {
    const stroke = activeStrokeRef.current;
    const lastPt = lastSentPointRef.current;
    if (!stroke || rawPointBufferRef.current.length <= 1 || !lastPt) return;

    const simplified = processRawPoints(
      rawPointBufferRef.current,
      ActiveConfig.rdpTolerance,
    );
    const pointsToSend = simplified.slice(1);
    if (pointsToSend.length === 0) return;

    const payload = encodeDeltaPoints(stroke.id, lastPt, pointsToSend);
    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    clientRef.current?.send(EventType.STROKE_POINTS, now, payload);
    telemetryRef.current.recordFrame(
      EventType.STROKE_POINTS,
      9 + payload.length,
    );

    const tail = pointsToSend[pointsToSend.length - 1];
    lastSentPointRef.current = tail;
    rawPointBufferRef.current = [tail];
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = inkCanvasRef.current;
    if (!canvas) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);

    const pt = normalizePoint(canvas, e.clientX, e.clientY);
    const strokeId = nextStrokeIdRef.current++;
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
    const ctx = canvas?.getContext("2d");
    if (!stroke || !canvas) return;
    e.preventDefault();

    const pt = normalizePoint(canvas, e.clientX, e.clientY);
    const lastPt = stroke.points[stroke.points.length - 1];
    if (ctx && lastPt) {
      drawSegment(ctx, lastPt, pt, stroke);
    }
    stroke.points.push(pt);
    rawPointBufferRef.current.push(pt);

    flushInkBatch();
    if (inkBatchTimerRef.current) {
      window.clearInterval(inkBatchTimerRef.current);
      inkBatchTimerRef.current = null;
    }

    const payload = encodeStrokeEnd({
      strokeId: stroke.id,
      endX: pt.x,
      endY: pt.y,
    });
    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    clientRef.current?.send(EventType.STROKE_END, now, payload);
    telemetryRef.current.recordFrame(EventType.STROKE_END, 9 + payload.length);
    logActivity(
      "STROKE",
      `Dispatched Stroke #${stroke.id} (${stroke.points.length} pts)`,
    );

    activeStrokeRef.current = null;
    lastSentPointRef.current = null;
    rawPointBufferRef.current = [];
    debouncedSaveSession();
  };

  const handleFilesSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const fileList = Array.from(files);
    e.target.value = "";

    const now = Math.round(performance.now() - lectureStartTimeRef.current);
    clientRef.current?.send(EventType.CLEAR, now, encodeClear({ scope: 1 }));

    slidesRef.current = [];
    slideStrokesRef.current.clear();
    transmittedQualitiesRef.current.clear();
    logActivity(
      "SLIDE",
      `Processing ${fileList.length} presentation file(s)...`,
    );

    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      if (file.type === "application/pdf") {
        const pdfSlides = await processPdfFile(file);
        slidesRef.current.push(...pdfSlides);
      } else {
        const imgSlide = await processImageFile(file, slidesRef.current.length);
        slidesRef.current.push(imgSlide);
      }
    }

    logActivity(
      "SLIDE",
      `Loaded ${slidesRef.current.length} slide pages successfully (Background prefetch active)`,
    );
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
    await saveSession({
      slides: slidesRef.current,
      currentSlideIndex: 0,
      slideStrokes: [],
    });
    activateSlide(0);
  };

  const handleResetSlides = async () => {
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
        'Whiteboard Mode — Use "Upload Slides" or Draw Below',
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

  return (
    <>
      <header>
        <div className="logo">👨‍🏫 LowCast Teacher Console</div>
        <div
          style={{
            display: "flex",
            gap: "0.75rem",
            alignItems: "center",
            flexWrap: "wrap",
          }}
        >
          <span
            className="badge"
            style={{
              background: "rgba(59, 130, 246, 0.2)",
              color: "#60a5fa",
              border: "1px solid #3b82f6",
            }}
          >
            👨‍🏫 {userName}
          </span>
          <span
            className="badge"
            style={{
              background: "rgba(148, 163, 184, 0.15)",
              color: "#cbd5e1",
              border: "1px solid #475569",
            }}
          >
            Room: {roomCode}
          </span>
          <span
            className={`badge ${connected ? "badge-connected" : "badge-disconnected"}`}
          >
            {connected ? "Connected (Teacher)" : "Disconnected"}
          </span>
          <button
            onClick={() => void signOut().then(() => router.push("/"))}
            className="btn btn-secondary"
            style={{
              padding: "0.25rem 0.65rem",
              fontSize: "0.8rem",
              cursor: "pointer",
            }}
          >
            🚪 Sign Out
          </button>
        </div>
      </header>

      <div className="telemetry-bar">
        <div className="telemetry-item">
          <span className="telemetry-label">Audio Bitrate:</span>
          <span className="telemetry-value" style={{ color: "#34d399" }}>
            {metrics.audioKbps.toFixed(2)} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Ink Bitrate:</span>
          <span className="telemetry-value">
            {metrics.inkKbps.toFixed(2)} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Slide Bitrate:</span>
          <span className="telemetry-value">
            {metrics.slidesKbps.toFixed(2)} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Total Bandwidth:</span>
          <span className="telemetry-value">
            {metrics.totalKbps.toFixed(2)} kbps
          </span>
          <span style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>
            / {capKbps} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Active Slide:</span>
          <span className="telemetry-value">{slideText}</span>
        </div>
      </div>

      <main className="container">
        <div
          className="card"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "1rem",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div
            style={{
              display: "flex",
              gap: "0.5rem",
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <label
              className="btn"
              style={{
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "0.4rem",
              }}
            >
              📁 Upload Slides (PNG/PDF)
              <input
                type="file"
                accept="image/png,image/jpeg,application/pdf"
                multiple
                onChange={(e) => void handleFilesSelected(e)}
                style={{ display: "none" }}
              />
            </label>
            <button
              onClick={() => activateSlide(currentSlideIndexRef.current - 1)}
              className="btn btn-secondary"
            >
              ◀ Prev
            </button>
            <span
              style={{ fontWeight: 600, minWidth: "60px", textAlign: "center" }}
            >
              {slideText}
            </span>
            <button
              onClick={() => activateSlide(currentSlideIndexRef.current + 1)}
              className="btn btn-secondary"
            >
              Next ▶
            </button>
            <button
              onClick={() => void handleResetSlides()}
              className="btn btn-secondary"
              style={{ background: "#334155" }}
              title="Remove loaded presentation and reset to blank whiteboard"
            >
              🔄 Reset Slides
            </button>
            <button
              onClick={() => void handleToggleMic()}
              className="btn btn-secondary"
              style={{
                background:
                  micState === "live"
                    ? "#15803d"
                    : micState === "muted"
                      ? "#b45309"
                      : "#0f766e",
              }}
              title="Start or mute 24 kbps Opus microphone stream"
            >
              {micState === "live"
                ? "🎤 Live Mic (Mute)"
                : micState === "muted"
                  ? "🔇 Muted (Unmute)"
                  : "🎤 Start Mic"}
            </button>
            <select
              value={String(capKbps)}
              onChange={(e) =>
                void handleBandwidthChange(e.target.value === "32" ? 32 : 64)
              }
              style={{
                background: "var(--bg-card)",
                color: "white",
                border: "1px solid var(--border-color)",
                padding: "0.4rem",
                borderRadius: "0.25rem",
              }}
              title="Switch bandwidth governor ceiling"
            >
              <option value="64">Cap: 64 kbps</option>
              <option value="32">Cap: 32 kbps (Degraded)</option>
            </select>
          </div>

          <div
            style={{
              display: "flex",
              gap: "0.5rem",
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", gap: "0.25rem", flexWrap: "wrap" }}>
              {TOOL_OPTIONS.map((t) => (
                <button
                  key={t.id}
                  className={`tool-btn ${activeToolId === t.id ? "active" : ""}`}
                  style={{ background: t.bg, color: t.fg }}
                  onClick={() => {
                    setActiveToolId(t.id);
                    toolRef.current = {
                      ...toolRef.current,
                      tool: t.tool,
                      rgb: t.rgb,
                    };
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <select
              value={String(strokeWidth)}
              onChange={(e) => {
                const w = parseInt(e.target.value, 10);
                setStrokeWidth(w);
                toolRef.current.width = w;
              }}
              style={{
                background: "var(--bg-card)",
                color: "white",
                border: "1px solid var(--border-color)",
                padding: "0.4rem",
                borderRadius: "0.25rem",
              }}
            >
              <option value="2">Fine (2px)</option>
              <option value="4">Medium (4px)</option>
              <option value="8">Bold (8px)</option>
            </select>

            <button
              onClick={handleClearInk}
              className="btn btn-secondary"
              style={{ background: "#7f1d1d" }}
            >
              🗑️ Clear Ink
            </button>
          </div>
        </div>

        <div
          className="card"
          style={{ padding: "0.5rem", position: "relative" }}
        >
          <div
            style={{
              position: "relative",
              width: "100%",
              aspectRatio: "16 / 9",
              background: "#ffffff",
              borderRadius: "0.375rem",
              overflow: "hidden",
            }}
          >
            <canvas
              ref={slideCanvasRef}
              width={1920}
              height={1080}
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
              width={1920}
              height={1080}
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

        <div className="card">
          <h4
            style={{
              fontSize: "0.9rem",
              color: "var(--text-muted)",
              marginBottom: "0.5rem",
            }}
          >
            Teacher Dispatch Log:
          </h4>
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
      </main>
    </>
  );
}
