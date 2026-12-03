# LowCast

🚀 **Live Demo:** https://h3-problem-client.vercel.app/

LowCast is an ultra-low bandwidth live classroom platform operating under a strict **64 kbps per-student ceiling** (with a **32 kbps** degraded fallback mode). Instead of streaming heavy raster video, LowCast decouples lectures into synchronized binary streams: **Opus speech (master clock)**, **delta-compressed vector ink**, **progressive WebP slides**, and **Gemini AI live captions, recaps, and Q&A**.

---

## Key Features

- **Strict 64 kbps / 32 kbps Per-Student Governor** ([`BandwidthGovernor`](server/src/governor.ts))
  - Priority token-bucket pacing guarantees audio never starves under congestion:
    1. **P0 — Audio:** `AUDIO_CHUNK`, `STUDENT_AUDIO`
    2. **P1 — Control & AI:** `SLIDE_CHANGE`, `CLEAR`, `HEARTBEAT`, `JOIN`, `CAPTION`, `AI_RECAP`, `HAND_RAISE`, `MODERATION`, `ROSTER_UPDATE`, `STUDENT_STATUS`
    3. **P2 — Vector Ink & Pointer:** `STROKE_START`, `STROKE_POINTS`, `STROKE_END`, `POINTER`
    4. **P3 — Slide Assets:** Progressive `SLIDE_DATA` WebP chunks
  - Supports runtime switching between `64 kbps` and `32 kbps` profiles via the Teacher Studio or `POST /config/bandwidth`, plus automatic server-side congestion degradation and recovery.
- **Audio Master Clock & 250 ms Playout Buffer** ([`audio.ts`](client/src/audio.ts))
  - WebCodecs `AudioEncoder` / `AudioDecoder` streaming mono 48 kHz Opus frames (`24 kbps / 40 ms` in 64k mode; `16 kbps / 60 ms` in 32k mode) with VAD/DTX silence gating into 2-byte keepalives.
  - Student `AudioWorklet` ring-buffer playout drives the presentation timeline so ink and slide flips stay synchronized with speech.
- **Delta-Compressed Vector Ink** ([`protocol.ts`](shared/src/protocol.ts), [`rdp.ts`](shared/src/rdp.ts), [`ink.ts`](client/src/ink.ts))
  - Pen, highlighter, and eraser strokes normalized onto a resolution-independent `0..65535` 16-bit coordinate grid.
  - Ramer-Douglas-Peucker (RDP) curve simplification + ZigZag LEB128 delta-varint batch encoding, reconstructed on students with quadratic Bézier smoothing.
- **Progressive WebP Slides & Offline/Refresh Caching** ([`slides.ts`](client/src/slides.ts), [`storage.ts`](client/src/storage.ts))
  - In-browser PDF (`pdfjs-dist`) and PNG/JPEG/WebP conversion into fast previews and adaptive full-quality WebP binaries.
  - VAD-aware slide trickle yields bandwidth while the teacher is actively speaking and caches decoded slides in IndexedDB on both teacher and student clients.
- **Late-Join Recovery** ([`state.ts`](server/src/state.ts))
  - Rolling in-memory `LectureStore` sends the active slide state, AI recap, preview WebP, active slide strokes, full WebP, and background slides so late joiners catch up in seconds without replaying the entire lecture log.
- **Classroom Moderation & Two-Way Student Voice** ([`relay.ts`](server/src/relay.ts))
  - Hand-raising, per-student or room-wide mic permissions, single-speaker floor control (`16 kbps` Opus), host-approval waiting room, and kick/re-admit controls.
- **Gemini AI Classroom Companion** ([`gemini.ts`](server/src/gemini.ts))
  - Optional server-side `GeminiRoomAssistant` wraps raw Opus packets into OggOpus and grounds prompts with the active slide WebP for live captions, rolling slide recaps, and student Q&A (`POST /ai/ask`).
- **Real-Time Telemetry HUD** ([`telemetry.ts`](client/src/telemetry.ts))
  - Live per-stream kbps breakdown (`Audio`, `Ink`, `Slides`, `Total / Cap`), audio-visual drift, playout buffer depth, and sequence-tracked packet loss, alongside server-side audit metrics at `GET /stats`.
- **Supabase Auth & Persistence (Optional)** ([`supabase.ts`](server/src/supabase.ts), [`schema.sql`](supabase/schema.sql))
  - Supports Supabase JWT verification, Postgres room/event archival, and private `slides` bucket backups, while also offering 1-click **Demo Teacher** and **Demo Student** access with zero external setup.

---

## Bandwidth Profiles

Configured centrally in [`shared/src/config.ts`](shared/src/config.ts):

| Parameter                    | 64 kbps Default                       | 32 kbps Degraded           |
| ---------------------------- | ------------------------------------- | -------------------------- |
| **Total Per-Student Cap**    | `64 kbps`                             | `32 kbps`                  |
| **Opus Audio Target**        | `24 kbps` (`40 ms` frames)            | `16 kbps` (`60 ms` frames) |
| **Ink Batch Interval**       | `50 ms`                               | `150 ms`                   |
| **RDP Simplification (`ε`)** | `1.0`                                 | `2.5`                      |
| **Playout Buffer**           | `250 ms`                              | `250 ms`                   |
| **Slide Trickle Ceiling**    | `52 kbps` (capped at `64 kbps` total) | `8 kbps`                   |

---

## Monorepo Structure

```text
h3/
├── shared/          # Binary wire protocol (9B header + ZigZag varints), RDP, config, types, & tests
├── server/          # Node.js HTTP + WebSocket relay, BandwidthGovernor, LectureStore, Gemini, Supabase
├── client/          # Next.js 15 App Router UI (/ , /teacher, /student), WebCodecs audio, PDF.js slides
├── supabase/        # Optional PostgreSQL schema, RLS policies, and storage bucket setup
├── tools/           # Multi-process dev runner (dev.js) and WS end-to-end verifier (verify-scaffold.js)
└── docs/            # Protocol specification (PROTOCOL.md), architecture plan, and technical overview
```

---

## Quick Start (Local Development)

### Prerequisites

- **Node.js 20.12+** (or **Node.js 22+**) with `npm`, or **Bun**

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment (Optional)

LowCast runs immediately in **Demo Mode** without any API keys. To enable Supabase Auth/Storage or Gemini AI captions & Q&A, copy `.env.example`:

```bash
cp .env.example .env
cp .env.example client/.env.local
```

Key variables (see [`.env.example`](.env.example)):

- **Server (`.env`):** `PORT` (default `4000`), `CORS_ORIGIN` (default `http://localhost:5173`), `GEMINI_API_KEY`, `GEMINI_MODEL` (default `gemini-2.5-flash`), `SUPABASE_URL`, `SUPABASE_SECRET_KEY`.
- **Client (`client/.env.local`):** `NEXT_PUBLIC_WS_URL`, `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`.

If using Supabase persistence/storage, run [`supabase/schema.sql`](supabase/schema.sql) once in your Supabase SQL Editor.

### 3. Build & Run Dev Servers

```bash
npm run build
npm run dev
```

- **Client UI:** `http://localhost:5173` (Lobby `/`, Teacher Studio `/teacher`, Student Classroom `/student`)
- **Relay Server & WebSocket:** `http://localhost:4000` / `ws://localhost:4000`

_(With Bun, you can also run `bun run --cwd server dev` and `bun run --cwd client dev` in separate terminals.)_

---

## Verification & Testing

- **Run unit & integration tests** (protocol codecs, RDP, governor, rolling state, OggOpus wrapper, telemetry):
  ```bash
  bun test shared/test/protocol.test.ts server/test/core.test.ts
  # or: npm test
  ```
- **Run end-to-end WebSocket pipeline verification** (while server is running on port `4000`):
  ```bash
  node tools/verify-scaffold.js
  ```
- **Typecheck & production build:**
  ```bash
  npm run build
  ```

---

## Server HTTP Endpoints

| Endpoint            | Method | Description                                                                                        |
| ------------------- | ------ | -------------------------------------------------------------------------------------------------- |
| `/health`           | `GET`  | Server health plus Supabase Admin and Gemini readiness status                                      |
| `/stats`            | `GET`  | Live per-client throughput (`liveKbps`), queued/dropped frames, and cap compliance                 |
| `/config/bandwidth` | `POST` | Switch active bandwidth cap (`{ "capKbps": 64 \| 32 }`)                                            |
| `/ai/ask`           | `POST` | Ask Gemini AI a question grounded on active room transcript & slide (`{ "roomCode", "question" }`) |

---

## Documentation

- [Binary Wire Protocol Specification](docs/PROTOCOL.md)
- [System Plan & Architecture](docs/PLAN.md)
- [Technical Explanation PDF](docs/LowCast_Technical_Explanation.pdf)
