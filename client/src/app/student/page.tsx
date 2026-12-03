"use client";

import { useEffect, useRef, useState, useCallback, FormEvent } from "react";
import { useRouter } from "next/navigation";
import {
  EventType,
  EventHeader,
  SlideQuality,
  ActiveConfig,
  DEFAULT_CONFIG,
  TelemetryMetrics,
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
} from "@lowcast/shared";
import { NetworkClient } from "@/network";
import { TelemetryTracker } from "@/telemetry";
import { AudioPlayoutEngine } from "@/audio";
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

export default function StudentPage() {
  const router = useRouter();

  // UI state
  const [userName, setUserName] = useState("Alex Rivera");
  const [roomCode, setRoomCode] = useState("room-101");
  const [connected, setConnected] = useState(false);
  const [audioState, setAudioState] = useState<"off" | "on" | "muted">("off");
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
  const slideCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const inkCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const clientRef = useRef<NetworkClient | null>(null);
  const telemetryRef = useRef<TelemetryTracker>(new TelemetryTracker());
  const audioPlayerRef = useRef<AudioPlayoutEngine | null>(null);
  const studentStartTimeRef = useRef<number>(0);
  const roomCodeRef = useRef("room-101");
  const logIdRef = useRef(1);

  // Render & sync state refs
  const activeStrokesRef = useRef<Map<number, ActiveStroke>>(new Map());
  const slideStrokesRef = useRef<Map<number, ActiveStroke[]>>(new Map());
  const slideImageCacheRef = useRef<Map<number, CachedSlide>>(new Map());
  const slideChunkStoreRef = useRef<
    Map<number, Map<SlideQuality, Map<number, Uint8Array>>>
  >(new Map());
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
        if (prevChunks && prevChunks.size > 0) {
          renderSlidePlaceholder(
            change.slideIndex + 1,
            change.totalSlides,
            prevChunks.size,
            prevChunks.size + 1,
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
      if (existingCache?.full) return;
      if (data.quality === SlideQuality.PREVIEW && existingCache?.preview)
        return;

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

      if (
        data.slideIndex === currentSlideIndexRef.current &&
        !existingCache?.full &&
        !existingCache?.preview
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

      const blob = new Blob([merged], { type: "image/webp" });
      const applyDecodedImage = (img: CanvasImageSource) => {
        if (!slideImageCacheRef.current.has(data.slideIndex)) {
          slideImageCacheRef.current.set(data.slideIndex, {});
        }
        const entry = slideImageCacheRef.current.get(data.slideIndex)!;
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

      if (typeof createImageBitmap === "function") {
        void createImageBitmap(blob)
          .then(applyDecodedImage)
          .catch(() => {
            // Fallback to Image element
          });
      } else {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          applyDecodedImage(img);
        };
        img.onerror = () => URL.revokeObjectURL(url);
        img.src = url;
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
          if (!inkCtx) break;
          const e = decodeStrokeEnd(payload);
          const stroke = activeStrokesRef.current.get(e.strokeId);
          if (!stroke || stroke.points.length === 0) break;
          const endPt = { x: e.endX, y: e.endY };
          if (stroke.points.length >= 2) {
            const p0 = stroke.points[stroke.points.length - 2];
            const p1 = stroke.points[stroke.points.length - 1];
            const mid = {
              x: Math.round((p0.x + p1.x) / 2),
              y: Math.round((p0.y + p1.y) / 2),
            };
            drawSegment(inkCtx, mid, endPt, stroke);
          } else {
            drawSegment(inkCtx, stroke.points[0], endPt, stroke);
          }
          stroke.points.push(endPt);
          break;
        }
        case EventType.CLEAR: {
          const scope = payload.length > 0 ? decodeClear(payload).scope : 0;
          if (inkCanvas && inkCtx)
            inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
          activeStrokesRef.current.clear();

          if (scope === 1) {
            slideStrokesRef.current.clear();
            slideImageCacheRef.current.clear();
            slideChunkStoreRef.current.clear();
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
          if (!inkCanvas || !inkCtx) break;
          const { visible, x, y } = decodePointer(payload);
          if (!visible) break;
          const px = (x / 65535) * inkCanvas.width;
          const py = (y / 65535) * inkCanvas.height;
          inkCtx.save();
          inkCtx.beginPath();
          inkCtx.arc(px, py, 6, 0, Math.PI * 2);
          inkCtx.fillStyle = "#ef4444";
          inkCtx.fill();
          inkCtx.restore();
          break;
        }
      }
    },
    [handleSlideChange],
  );

  // Mount-once initialization for WebSocket, AudioPlayoutEngine, IndexedDB cache, and rAF playout loop
  useEffect(() => {
    studentStartTimeRef.current = performance.now();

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
    }

    const player = new AudioPlayoutEngine(ActiveConfig.playoutBufferMs);
    audioPlayerRef.current = player;

    const client = new NetworkClient("student", {
      roomCode: activeRoom,
      token: session?.accessToken,
    });
    clientRef.current = client;

    const unsubStatus = client.onStatus((isConn) => {
      setConnected(isConn);
      if (!isConn) telemetryRef.current.incrementReconnect();
    });

    const unsubFrame = client.onFrame((header, payload, raw) => {
      telemetryRef.current.recordFrame(header.type, raw.byteLength, header.seq);

      switch (header.type) {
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
        case EventType.CAPTION: {
          const cap = decodeCaption(payload);
          setLiveCaption(cap.text);
          logStudentEvent(header, `Caption: ${cap.text}`);
          break;
        }
        case EventType.AI_RECAP: {
          const recap = decodeAiRecap(payload);
          setAiRecap(recap.summary);
          logStudentEvent(header, `AI Recap (Slide #${recap.slideIndex + 1})`);
          break;
        }
        case EventType.SLIDE_DATA:
          handleSlideData(header, payload);
          break;
        case EventType.SLIDE_CHANGE:
        case EventType.STROKE_START:
        case EventType.STROKE_POINTS:
        case EventType.STROKE_END:
        case EventType.CLEAR:
        case EventType.POINTER:
          visualPlayoutQueueRef.current.push({
            header,
            payload: new Uint8Array(payload),
            enqueuedAt: performance.now(),
          });
          break;
        case EventType.HEARTBEAT: {
          const { serverTime } = decodeHeartbeat(payload);
          if (!player.isAudioActive()) {
            const elapsed = Math.round(
              performance.now() - studentStartTimeRef.current,
            );
            telemetryRef.current.recordDrift(Math.abs(elapsed - serverTime));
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
            telemetryRef.current.recordDrift(
              Math.round(Math.abs(clockMs - next.header.timestamp)),
            );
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
            slideImageCacheRef.current.set(rec.slideIndex, {});
          }
          const entry = slideImageCacheRef.current.get(rec.slideIndex)!;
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
      unsubStatus();
      unsubFrame();
      player.stop();
      client.close();
    };
  }, [
    applyVisualEvent,
    handleSlideData,
    logStudentEvent,
    renderImageToSlideCanvas,
  ]);

  const handleToggleAudio = async () => {
    const player = audioPlayerRef.current;
    if (!player) return;

    if (!player.isEnabled()) {
      try {
        await player.enable();
        setAudioState("on");
      } catch (err) {
        alert(
          err instanceof Error
            ? err.message
            : "WebCodecs audio playout is not supported.",
        );
      }
      return;
    }

    const nextMuted = !player.isMuted();
    player.setMuted(nextMuted);
    setAudioState(nextMuted ? "muted" : "on");
  };

  const handleAskGemini = async (e: FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q) return;

    setAskingAi(true);
    setAiAnswer("Asking Gemini...");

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

  const totalColor =
    metrics.totalKbps > 60
      ? "var(--accent-red)"
      : metrics.totalKbps > 50
        ? "var(--accent-amber)"
        : "var(--accent-cyan)";

  return (
    <>
      <header>
        <div className="logo">🧑‍🎓 LowCast Student Viewer</div>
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
              background: "rgba(6, 182, 212, 0.2)",
              color: "#22d3ee",
              border: "1px solid #06b6d4",
            }}
          >
            🧑‍🎓 {userName}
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
            {connected ? "Connected (Student)" : "Disconnected"}
          </span>
          <button
            onClick={() => void handleToggleAudio()}
            className="btn"
            style={{
              padding: "0.25rem 0.65rem",
              fontSize: "0.8rem",
              cursor: "pointer",
              background:
                audioState === "on"
                  ? "#15803d"
                  : audioState === "muted"
                    ? "#b45309"
                    : "#0f766e",
            }}
          >
            {audioState === "on"
              ? "🔊 Audio On (Mute)"
              : audioState === "muted"
                ? "🔇 Audio Muted (Unmute)"
                : "🔊 Enable Audio"}
          </button>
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
          <span className="telemetry-label">Total Bandwidth:</span>
          <span className="telemetry-value" style={{ color: totalColor }}>
            {metrics.totalKbps.toFixed(2)} kbps
          </span>
          <span style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>
            / {metrics.capKbps} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Ink:</span>
          <span className="telemetry-value" style={{ color: "#38bdf8" }}>
            {metrics.inkKbps.toFixed(2)} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Slides:</span>
          <span className="telemetry-value">
            {metrics.slidesKbps.toFixed(2)} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Audio:</span>
          <span className="telemetry-value">
            {metrics.audioKbps.toFixed(2)} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Control:</span>
          <span className="telemetry-value">
            {metrics.controlKbps.toFixed(2)} kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Drift:</span>
          <span className="telemetry-value">{metrics.driftMs} ms</span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Buffer:</span>
          <span className="telemetry-value">{metrics.bufferLevelMs} ms</span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Packet Loss:</span>
          <span className="telemetry-value">
            {metrics.packetLossPercent.toFixed(1)}%
          </span>
        </div>
      </div>

      <main className="container">
        <div className="card" style={{ padding: "0.5rem" }}>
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
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: "100%",
                pointerEvents: "none",
              }}
            />
          </div>
        </div>

        <div
          className="card"
          style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}
        >
          <div
            style={{ fontSize: "0.85rem", color: "#34d399", fontWeight: 600 }}
          >
            ✨ Live Captions:
            <span
              style={{
                color: "var(--text-primary)",
                fontWeight: 400,
                marginLeft: "0.5rem",
              }}
            >
              {liveCaption}
            </span>
          </div>

          {aiRecap && (
            <div
              style={{
                background: "rgba(56, 189, 248, 0.08)",
                border: "1px solid rgba(56, 189, 248, 0.3)",
                borderRadius: "0.375rem",
                padding: "0.65rem 0.85rem",
                fontSize: "0.85rem",
                whiteSpace: "pre-line",
              }}
            >
              <strong style={{ color: "#38bdf8" }}>
                ⚡ What You Missed (Gemini Recap):
              </strong>
              <div style={{ marginTop: "0.25rem", color: "#e2e8f0" }}>
                {aiRecap}
              </div>
            </div>
          )}

          <form
            onSubmit={(e) => void handleAskGemini(e)}
            style={{
              display: "flex",
              gap: "0.5rem",
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <input
              type="text"
              className="form-input"
              placeholder="Ask Gemini about the active slide or lecture..."
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              style={{ flex: 1, minWidth: "200px", margin: 0 }}
            />
            <button type="submit" disabled={askingAi} className="btn">
              {askingAi ? "Thinking..." : "Ask Gemini"}
            </button>
          </form>

          {aiAnswer && (
            <div
              style={{
                fontSize: "0.85rem",
                color: "#cbd5e1",
                background: "rgba(15, 23, 42, 0.6)",
                padding: "0.5rem 0.75rem",
                borderRadius: "0.375rem",
              }}
            >
              {aiAnswer}
            </div>
          )}
        </div>

        <div className="card">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "0.5rem",
            }}
          >
            <h4 style={{ fontSize: "0.9rem", color: "var(--text-muted)" }}>
              Live Event Stream (Binary Frame Receiver):
            </h4>
            <button
              onClick={() => setLogs([])}
              className="btn btn-secondary"
              style={{ padding: "0.2rem 0.6rem", fontSize: "0.8rem" }}
            >
              Clear Feed
            </button>
          </div>
          <div className="log-box" style={{ maxHeight: "180px" }}>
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
      </main>
    </>
  );
}
