/**
 * LowCast Relay Server Entry Point.
 * Initializes HTTP + WebSocket server, Supabase admin verification/storage check,
 * bandwidth mode endpoint, and periodic clock-sync heartbeats.
 */
import http from "node:http";
import { WebSocketServer } from "ws";
import { ActiveConfig, DEFAULT_CONFIG } from "@lowcast/shared";
import { ensureSlidesBucket, isSupabaseAdminReady } from "./supabase.js";
import { isGeminiReady } from "./gemini.js";
import { LectureStore } from "./state.js";
import { RelayServer } from "./relay.js";

const PORT = process.env.PORT
  ? parseInt(process.env.PORT, 10)
  : DEFAULT_CONFIG.network.wsPort;
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";

const store = new LectureStore();
const relay = new RelayServer(store);

// Ensure Supabase storage bucket exists (non-blocking)
void ensureSlidesBucket();

const server = http.createServer((req, res) => {
  const url = new URL(
    req.url || "/",
    `http://${req.headers.host || "localhost"}`,
  );

  res.setHeader("Access-Control-Allow-Origin", CORS_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === "/stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(relay.getStats(), null, 2));
    return;
  }

  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        supabase: isSupabaseAdminReady(),
        gemini: isGeminiReady(),
      }),
    );
    return;
  }

  if (url.pathname === "/ai/ask" && req.method === "POST") {
    let body = "";
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      body += chunk;
      if (body.length > 65_536) {
        tooLarge = true;
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Request body too large" }));
      }
    });
    req.on("end", async () => {
      if (tooLarge) return;
      try {
        const parsed = JSON.parse(body || "{}") as {
          roomCode?: string;
          question?: string;
        };
        const question = (parsed.question || "").trim();
        if (!question) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Question is required" }));
          return;
        }
        const answer = await relay.askAi(
          parsed.roomCode || "room-101",
          question,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ answer }));
      } catch {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "AI request failed" }));
      }
    });
    return;
  }

  if (url.pathname === "/config/bandwidth" && req.method === "POST") {
    let body = "";
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      body += chunk;
      if (body.length > 8192) {
        tooLarge = true;
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Request body too large" }));
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        const parsed = JSON.parse(body || "{}") as { capKbps?: number };
        const cap = parsed.capKbps === 32 ? 32 : 64;
        relay.setBandwidthMode(cap);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ capKbps: cap }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON body" }));
      }
    });
    return;
  }

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end(
    "LowCast Relay Server is running. Visit /stats for real-time audit metrics.\n",
  );
});

const wss = new WebSocketServer({ server, perMessageDeflate: false });

wss.on("connection", (ws, req) => {
  const url = new URL(
    req.url || "/",
    `http://${req.headers.host || "localhost"}`,
  );
  const roleParam = url.searchParams.get("role");
  const role = roleParam === "teacher" ? "teacher" : "student";
  const roomCode = url.searchParams.get("room") || "room-101";
  const token = url.searchParams.get("token") || undefined;
  const name = url.searchParams.get("name") || undefined;
  const uid = url.searchParams.get("uid") || undefined;

  relay.registerClient(ws, { role, roomCode, token, name, uid });
});

// Periodic heartbeat to maintain connection and clock baseline
setInterval(() => {
  relay.broadcastHeartbeat();
}, DEFAULT_CONFIG.heartbeatIntervalMs);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`\n🚀 [LowCast Server] Running on http://localhost:${PORT}`);
  console.log(`📡 WebSocket endpoint: ws://localhost:${PORT}`);
  console.log(
    `⏱️ Bandwidth cap: ${ActiveConfig.totalBandwidthCapBps / 1000} kbps (Token-Bucket Governor active)`,
  );
  console.log(`🎧 Playout buffer: ${ActiveConfig.playoutBufferMs} ms`);
  console.log(
    `🔐 Supabase Admin: ${isSupabaseAdminReady() ? "Configured" : "Offline/Demo mode"}\n`,
  );
});
