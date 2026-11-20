# LowCast Binary Wire Protocol Specification

**Version:** 1.0.0  
**Target Environment:** 64 kbps hard total bandwidth ceiling per student  
**Clock Authority:** Compressed Audio Stream (Master Clock)  
**Encoding:** Binary Big-Endian Frames with LEB128 ZigZag Delta-Varints  

---

## 1. Protocol Architecture & Design Principles

LowCast replaces video streaming with an event-sourced binary protocol. Instead of transmitting high-bitrate raster video (which easily exceeds 500–2,000 kbps), LowCast synchronizes three independent streams within a **hard 64 kbps total per-student ceiling**:
1. **Audio**: Low-bitrate Opus speech frames.
2. **Vector Ink**: High-frequency pen movements simplified using Ramer-Douglas-Peucker (RDP) and compressed with delta-encoded ZigZag varints.
3. **Slides**: WebP images uploaded by the teacher and trickle-fed via a token bucket governor at background priority.

### Core Invariants
- **Zero JSON on the wire for real-time events:** Every millisecond and byte counts.
- **Audio is the master clock:** All visual events (ink, slide flips, laser pointer) carry the teacher's timestamp and are scheduled against student audio playback position using a configurable **250 ms playout buffer**.
- **Bandwidth Governor Priority Order:**  
  $$\text{Audio (P0)} > \text{Control/Heartbeat (P1)} > \text{Vector Ink (P2)} > \text{Slide Assets (P3)}$$
  Under network pressure, slide transmission sheds first, followed by ink point decimation. **Audio is never degraded or dropped.**

---

## 2. Universal Binary Frame Header (9 Bytes)

All frames sent over the WebSocket connection share an identical, lightweight 9-byte header:

```
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|   Type (1B)   |             Sequence Number (4B, BE)          |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|       ...     |             Teacher Timestamp (4B, BE)        |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|       ...     | Payload Data (0 to N bytes) ...               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| Byte Offset | Field | Type | Description |
|---|---|---|---|
| `0` | **Event Type** | `uint8` | Identifies the event discriminant (`0x01` through `0x0A`). |
| `1 .. 4` | **Sequence Number** | `uint32` (BE) | Monotonically increasing sequence ID assigned by the relay server for packet loss detection and event-log ordering. |
| `5 .. 8` | **Teacher Timestamp** | `uint32` (BE) | Elapsed milliseconds since lecture start ($t_0$) according to the teacher's clock. Used for audio-clock synchronization. |
| `9 .. End` | **Payload** | `byte[]` | Event-specific binary payload (length determined by WebSocket frame boundary: `frame.byteLength - 9`). |

---

## 3. Event Type Definitions & Payload Byte Layouts

### 3.1 `SLIDE_CHANGE` (`0x01`)
Announces transition to a new slide.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| slideIndex        | 0                  | 2 bytes (uint16) | Current slide index (0-based)|
| totalSlides       | 2                  | 2 bytes (uint16) | Total slide count           |
| slideIdLength (L) | 4                  | 1 byte  (uint8)  | Length of slide identifier  |
| slideId           | 5                  | L bytes (UTF-8)  | Unique hash or ID of slide  |
+-------------------+--------------------+------------------+-----------------------------+
```
*Total Payload Size:* $5 + L$ bytes (typically 15–25 bytes).

---

### 3.2 `STROKE_START` (`0x02`)
Begins a new vector stroke on the active slide canvas.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| strokeId          | 0                  | 2 bytes (uint16) | Unique stroke ID (0..65535) |
| colorR            | 2                  | 1 byte  (uint8)  | Red channel (0..255)        |
| colorG            | 3                  | 1 byte  (uint8)  | Green channel (0..255)      |
| colorB            | 4                  | 1 byte  (uint8)  | Blue channel (0..255)       |
| strokeWidth       | 5                  | 1 byte  (uint8)  | Stroke line width in pixels |
| toolType          | 6                  | 1 byte  (uint8)  | 0: Pen, 1: Highlighter, 2: Eraser |
| startX            | 7                  | 2 bytes (uint16) | Normalized X (0..65535)     |
| startY            | 9                  | 2 bytes (uint16) | Normalized Y (0..65535)     |
+-------------------+--------------------+------------------+-----------------------------+
```
*Total Payload Size:* 11 bytes fixed.

---

### 3.3 `STROKE_POINTS` (`0x03`)
Batched intermediate movement points along an active stroke. Transmitted at ~100 ms intervals.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| strokeId          | 0                  | 2 bytes (uint16) | References active stroke ID |
| pointCount (K)    | 2                  | 1 byte  (uint8)  | Number of points in batch   |
| deltas            | 3                  | Variable         | K pairs of ZigZag LEB128    |
|                   |                    |                  | varints: (dx_i, dy_i)       |
+-------------------+--------------------+------------------+-----------------------------+
```

#### Point Delta Compression Algorithm:
1. Coordinates are normalized to a fixed virtual grid: $X, Y \in [0, 65535]$.
2. For point $i$, calculate differences from point $i-1$:  
   $$\Delta x_i = x_i - x_{i-1}, \quad \Delta y_i = y_i - y_{i-1}$$
3. Map signed integers to unsigned space via ZigZag encoding:  
   $$\text{ZigZag}(v) = (v \ll 1) \oplus (v \gg 31)$$
4. Serialize unsigned integers using standard LEB128 varints. Small movements ($\pm 63$ units) consume only **1 byte** per axis!
*Typical Payload Size:* $3 + (K \times 2 \text{ to } 4 \text{ bytes})$. For 5 simplified points: ~13–20 bytes.

---

### 3.4 `STROKE_END` (`0x04`)
Concludes an active stroke and anchors the final position.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| strokeId          | 0                  | 2 bytes (uint16) | Stroke ID being finished    |
| finalX            | 2                  | 2 bytes (uint16) | Final normalized X          |
| finalY            | 4                  | 2 bytes (uint16) | Final normalized Y          |
+-------------------+--------------------+------------------+-----------------------------+
```
*Total Payload Size:* 6 bytes fixed.

---

### 3.5 `CLEAR` (`0x05`)
Clears strokes from the board.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| clearScope        | 0                  | 1 byte  (uint8)  | 0: Clear current slide ink  |
|                   |                    |                  | 1: Clear all slides ink     |
+-------------------+--------------------+------------------+-----------------------------+
```
*Total Payload Size:* 1 byte fixed.

---

### 3.6 `POINTER` (`0x06`)
Real-time teacher laser pointer / cursor location.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| visible           | 0                  | 1 byte  (uint8)  | 0: Inactive/Hidden, 1: Visible|
| pointerX          | 1                  | 2 bytes (uint16) | Normalized X (0..65535)     |
| pointerY          | 3                  | 2 bytes (uint16) | Normalized Y (0..65535)     |
+-------------------+--------------------+------------------+-----------------------------+
```
*Total Payload Size:* 5 bytes fixed.

---

### 3.7 `AUDIO_CHUNK` (`0x07`)
Carries compressed Opus voice frames. This is the **master clock source**.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| codecId           | 0                  | 1 byte  (uint8)  | 0: Opus Voice (mono, 48kHz) |
| durationMs        | 1                  | 1 byte  (uint8)  | Frame audio span (e.g., 50ms)|
| opusData          | 2                  | Variable         | Raw Opus encoded frame data |
+-------------------+--------------------+------------------+-----------------------------+
```
*Typical Payload Size:* At 24 kbps target with 50 ms frames: $\frac{24,000 \text{ bps} \times 0.05 \text{ s}}{8 \text{ bits/byte}} = 150 \text{ bytes}$.  
Total payload = $2 + 150 = 152$ bytes.

---

### 3.8 `SNAPSHOT` (`0x08`)
Immediate state catch-up payload transmitted to late joiners upon connection.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| currentSlideIndex | 0                  | 2 bytes (uint16) | Current slide index         |
| totalSlides       | 2                  | 2 bytes (uint16) | Total presentation slides   |
| activeStrokeCount | 4                  | 2 bytes (uint16) | Number of strokes on slide  |
| strokesDataLength | 6                  | 4 bytes (uint32) | Total bytes of strokes log  |
| serializedStrokes | 10                 | Variable         | Compact array of active     |
|                   |                    |                  | strokes (definitions+points)|
| recentAudioLength | 10 + strokesLen    | 4 bytes (uint32) | Audio catchup byte length   |
| recentAudioBytes  | 14 + strokesLen    | Variable         | Last 2-3 sec audio history  |
+-------------------+--------------------+------------------+-----------------------------+
```
*Late Joiner Target:* Entire snapshot transferred and parsed in $< 3.5\text{ seconds}$ at 64 kbps (max snapshot size: $\sim 28\text{ KB}$).

---

### 3.9 `HEARTBEAT` (`0x09`)
Bidirectional telemetry, round-trip time (RTT) estimation, and buffer synchronization.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| serverTime        | 0                  | 4 bytes (uint32) | Server millisecond clock    |
| playoutTargetTime | 4                  | 4 bytes (uint32) | Target client render clock  |
+-------------------+--------------------+------------------+-----------------------------+
```
*Total Payload Size:* 8 bytes fixed.

---

### 3.10 `JOIN` (`0x0A`)
Initial client connection handshake.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| role              | 0                  | 1 byte  (uint8)  | 0: Student, 1: Teacher      |
| clientVersion     | 1                  | 2 bytes (uint16) | Protocol version (100 = 1.0)|
+-------------------+--------------------+------------------+-----------------------------+
```
*Total Payload Size:* 3 bytes fixed.

---

### 3.11 `SLIDE_DATA` (`0x0B`)
Progressive, chunked WebP slide transmission. Low-quality preview arrives first (<1s), followed by full-quality background trickle.

```
+-------------------+--------------------+------------------+-----------------------------+
| Field             | Offset from Payload| Size / Type      | Description                 |
+-------------------+--------------------+------------------+-----------------------------+
| slideIndex        | 0                  | 2 bytes (uint16) | Target slide index          |
| quality           | 2                  | 1 byte  (uint8)  | 0: Preview (~2KB), 1: Full  |
| chunkIndex        | 3                  | 2 bytes (uint16) | 0-indexed chunk number      |
| totalChunks       | 5                  | 2 bytes (uint16) | Total chunks in this image  |
| chunkData         | 7                  | Variable         | Raw WebP chunk bytes        |
+-------------------+--------------------+------------------+-----------------------------+
```
*Total Payload Size:* $7 + \text{chunkData.length}$ bytes (typically 512–1024 bytes per chunk).

---

## 4. Bandwidth Budget Table (Real Numbers under 64 kbps)

The table below breaks down the strict bit budget for continuous presentation under the **64,000 bps (8,000 bytes/sec)** hard ceiling:

| Stream Component | Frequency / Interval | Packet Payload | Header | Total Frame Size | Bitrate (kbps) | Budget Share |
|---|---|---|---|---|---|---|
| **Audio (Opus Voice)** | 20 packets/s (50 ms frames) | 150 bytes | 9 bytes | 159 bytes | **25.44 kbps** | 39.8 % |
| **Vector Ink (Active Drawing)** | 10 packets/s (100 ms batch) | 35 bytes | 9 bytes | 44 bytes | **3.52 kbps** | 5.5 % |
| **Pointer (Laser Tracking)** | 10 packets/s (while moving) | 5 bytes | 9 bytes | 14 bytes | **1.12 kbps** | 1.8 % |
| **Control / Heartbeat** | 1 packet/s (telemetry & sync) | 8 bytes | 9 bytes | 17 bytes | **0.14 kbps** | 0.2 % |
| **Slide Background Trickle** | Continuous token bucket | Chunked | 9 bytes | Dynamic | **24.00 kbps** | 37.5 % |
| **WS / Framing Overhead** | Per frame boundary | ~2–4 bytes | – | ~48 B/s | **0.78 kbps** | 1.2 % |
| **Safety Headroom Reserve**| N/A | – | – | – | **9.00 kbps** | 14.0 % |
| **TOTAL** | — | — | — | — | **64.00 kbps** | **100.0 %** |

### Slide Delivery Math
- An optimized presentation slide compressed to WebP at $1280 \times 720$ averages **18 KB to 25 KB**.
- At a trickle rate of $24 \text{ kbps} = 3,000 \text{ bytes/sec}$:
  $$\text{Slide Delivery Time} = \frac{22,000 \text{ bytes}}{3,000 \text{ bytes/sec}} \approx 7.3 \text{ seconds}$$
- When a slide flip occurs:
  1. Low-resolution preview thumbnail ($< 4 \text{ KB}$) is sent first $\rightarrow$ arrives in **1.3 seconds**.
  2. Full-resolution progressive refinement completes in the background.
  3. Audio and ink remain 100% uninterrupted without any stutter.

---

## 5. Hour 12 Degraded Mode: 32 kbps Contingency Profile

If the hackathon organizers impose a 32 kbps challenge at Hour 12:

| Component | 64 kbps Normal Profile | 32 kbps Degraded Profile | Method of Shedding |
|---|---|---|---|
| **Audio** | 24 kbps (50 ms frames) | **16 kbps (60 ms frames)** | Switch Opus encoder to 16 kbps speech mode |
| **Ink Batching** | 100 ms interval, RDP $\epsilon = 1.0$ | **160 ms interval, RDP $\epsilon = 2.5$** | Aggressive decimation, delta encoding |
| **Ink Bitrate** | ~3.5 kbps | **~1.8 kbps** | Saves ~1.7 kbps |
| **Pointer** | 10 Hz (1.1 kbps) | **4 Hz (0.45 kbps)** | Halved sampling rate |
| **Slide Trickle**| 24.0 kbps | **8.0 kbps** | Throttle token bucket; use 800px WebP preview |
| **Headroom** | 9.0 kbps | **4.2 kbps** | Safe margin against packet jitter |
| **Total** | **64.0 kbps** | **31.45 kbps** | Fully satisfies $\le 32 \text{ kbps}$ cap |

---

## 6. Audio-Clock Synchronization & Playout Buffer

```
 Teacher Canvas           Relay Server                Student Playout Engine
   (Clock T_t)             (Seq Order)                     (Audio Clock)
        │                       │                                │
[Ink / Slide Event]             │                                │
 (Timestamp T_e)                │                                │
        ├────── WS Frame ──────>│                                │
        │                       ├────────── WS Frame ───────────>│
        │                       │                                │ (Enters Jitter Buffer)
        │                       │                                │
        │                       │                                │ Playout Condition:
        │                       │                                │ T_audio_play >= T_e - PlayBuffer
        │                       │                                │
        │                       │                                ├─► Render to Canvas
```

1. **Audio Master Clock:** The Web Audio API playback context (`audioCtx.currentTime`) drives presentation timeline.
2. **Playout Buffer:** A fixed queue delay of **$250 \text{ ms}$** ensures zero audio underruns over jittery networks.
3. **Drift Calculation:**
   $$\text{Drift} = |(T_{\text{audio\_current}} - T_{\text{audio\_start}}) - (T_{\text{event\_render}} - T_{\text{event\_start}})|$$
   The client telemetry guarantees drift remains strictly $< 300\text{ ms}$.

---

## 7. Late-Join Recovery Flow (< 5 Seconds)

1. Student connects $\rightarrow$ Sends `JOIN` (`role: STUDENT`).
2. Server immediately responds with single `SNAPSHOT` (`0x08`) containing:
   - Current slide ID & index.
   - Vector array of all non-erased strokes on active slide.
   - Last 2 seconds of audio buffer.
3. Server transitions student directly to real-time event stream starting from sequence $N + 1$.
4. Total latency to fully visible state: **$< 2.5 \text{ seconds}$** over a throttled 64 kbps link.
