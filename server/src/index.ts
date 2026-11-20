/**
 * LowCast Relay Server Entry Point.
 * Initializes WebSocket server on the configured port, registers clients,
 * and coordinates lecture event broadcast.
 */
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { DEFAULT_CONFIG } from '@lowcast/shared';
import { LectureStore } from './state.js';
import { RelayServer } from './relay.js';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : DEFAULT_CONFIG.network.wsPort;

// Create standard HTTP server
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('LowCast Relay Server is running.\n');
});

// Attach WebSocket server
const wss = new WebSocketServer({ server });
const store = new LectureStore();
const relay = new RelayServer(store);

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const roleParam = url.searchParams.get('role');
  const role = roleParam === 'teacher' ? 'teacher' : 'student';

  relay.registerClient(ws, role);
});

// Periodic heartbeat to maintain connection and clock baseline
setInterval(() => {
  relay.broadcastHeartbeat();
}, DEFAULT_CONFIG.heartbeatIntervalMs);

server.listen(PORT, () => {
  console.log(`\n🚀 [LowCast Server] Running on http://localhost:${PORT}`);
  console.log(`📡 WebSocket endpoint: ws://localhost:${PORT}`);
  console.log(`⏱️ Bandwidth cap: ${DEFAULT_CONFIG.totalBandwidthCapBps / 1000} kbps`);
  console.log(`🎧 Playout buffer: ${DEFAULT_CONFIG.playoutBufferMs} ms\n`);
});
