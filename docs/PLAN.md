# LowCast: System Plan and Architecture

## 1. Project Overview
LowCast is a low-bandwidth, event-sourced live lecture presentation system designed to operate under a strict **64 kbps hard cap per student**. Instead of transmitting raw or compressed video frames, the system decouples lecture content into three lightweight streams:
1. **Audio**: Low-bitrate Opus speech (Master clock).
2. **Vector Ink**: Pen strokes captured as coordinates, simplified via RDP (Ramer-Douglas-Peucker), delta-varint compressed, and batched every ~100 ms.
3. **Slides**: WebP slide images trickle-fed through a server-side token bucket bandwidth governor.

---

## 2. Monorepo Folder Structure

```
h3_problem/
├── package.json              # Monorepo workspaces & dev scripts
├── tsconfig.base.json        # Shared TypeScript compiler options
├── .gitignore
├── docs/
│   ├── PROTOCOL.md           # Wire protocol specification & 64k/32k budgets
│   └── PLAN.md               # Architecture, roadmap, and milestone plan
├── shared/                   # Shared types, config, and binary protocol
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── config.ts         # Central tunable parameters (caps, buffers, ports)
│       ├── types.ts          # Event types, payload models, telemetry interfaces
│       ├── protocol.ts       # 9-byte header framing, varint & zigzag codec
│       └── index.ts          # Module export aggregator
├── server/                   # Node.js WebSocket relay and bandwidth governor
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts          # Server entry point, HTTP & WS initialization
│       ├── relay.ts          # Connection registry, seq numbering, event fan-out
│       ├── state.ts          # Event-log rolling state & late-join snapshot
│       └── governor.ts       # Token-bucket bandwidth governor per student
├── client/                   # Vite + Vanilla TypeScript + HTML Canvas
│   ├── package.json
│   ├── tsconfig.json
│   ├── vite.config.ts
│   ├── index.html            # Landing / navigation page
│   ├── teacher.html          # Teacher workspace (slides, pen, mic capture)
│   ├── student.html          # Student workspace (canvas replay, audio sync)
│   └── src/
│       ├── teacher.ts        # Teacher event capture & dispatch
│       ├── student.ts        # Student jitter buffer, playout, canvas renderer
│       ├── telemetry.ts      # Real-time HUD (kbps, drift, buffer metrics)
│       └── network.ts        # WebSocket binary client with auto-reconnect
└── tools/
    └── dev.js                # Zero-dependency multi-process dev runner
```

---

## 3. Milestones & 24-Hour Hackathon Roadmap

### Phase 1: Foundation & Scaffolding (Hours 0 – 3) — [CURRENT]
- [x] Monorepo setup with `/shared`, `/server`, `/client`, `/tools`, and `/docs`.
- [x] Binary framing protocol (9-byte header, delta varints, event enums).
- [x] Exhaustive protocol specification and bandwidth budget (`/docs/PROTOCOL.md`).
- [x] End-to-end scaffold with working WebSocket relay connecting Teacher and Student pages.
- [x] Test event verified over binary WebSocket frames.

### Phase 2: Vector Ink Pipeline (Hours 3 – 7)
- HTML Canvas capture on Teacher page (PointerEvents with pressure/smoothing).
- Ramer-Douglas-Peucker (RDP) trajectory simplification.
- Delta ZigZag LEB128 varint batch compression (~100 ms batch window).
- Student canvas renderer with smooth Bézier curve reconstruction.

### Phase 3: Audio Master Clock & Synchronization (Hours 7 – 11)
- Web Audio API microphone capture on Teacher page (Opus mono @ 24 kbps).
- Audio streaming packetization in 50 ms slices.
- Student Web Audio jitter/playout buffer (~250 ms target).
- Audio-time scheduler for visual events (ink + slides).
- Drift measurement HUD ensuring drift $< 300\text{ ms}$.

### Phase 4: Slides & Bandwidth Governor (Hours 11 – 15)
- PDF/Image slide ingestion $\rightarrow$ WebP conversion with preview thumbnailing.
- Per-student token-bucket bandwidth governor (P0: Audio, P1: Control, P2: Ink, P3: Slides).
- Hard ceiling enforcement at 64 kbps (and toggle for 32 kbps contingency).

### Phase 5: Late Join & Event-Log Persistence (Hours 15 – 19)
- Rolling state snapshot generator on relay server.
- Late-join handshake delivering slide state + ink in $< 5\text{ seconds}$.
- Append-only event-log file writer on disk (`/records/lecture-<id>.log`).
- Replay mode feeding saved event logs through student renderer.

### Phase 6: Telemetry HUD, Polish & Defense Readiness (Hours 19 – 24)
- Live on-screen telemetry dashboard (per-stream kbps, drift ms, loss %, buffer ms).
- Automated bandwidth compliance validation suite.
- Clean code review & documentation walk-through for judge quiz defense.
