"use client";

import { useEffect, useRef } from "react";

export default function TeacherPage() {
  const initialized = useRef(false);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    void import("@/teacher");
  }, []);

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
            id="user-badge"
            className="badge"
            style={{
              background: "rgba(59, 130, 246, 0.2)",
              color: "#60a5fa",
              border: "1px solid #3b82f6",
            }}
          >
            👨‍🏫 Prof. Elena Vance
          </span>
          <span
            id="room-badge"
            className="badge"
            style={{
              background: "rgba(148, 163, 184, 0.15)",
              color: "#cbd5e1",
              border: "1px solid #475569",
            }}
          >
            Room: room-101
          </span>
          <span id="conn-status" className="badge badge-disconnected">
            Connecting...
          </span>
          <button
            id="btn-sign-out"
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
          <span
            id="stat-audio-kbps"
            className="telemetry-value"
            style={{ color: "#34d399" }}
          >
            0.00 kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Ink Bitrate:</span>
          <span id="stat-ink-kbps" className="telemetry-value">
            0.00 kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Slide Bitrate:</span>
          <span id="stat-slide-kbps" className="telemetry-value">
            0.00 kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Total Bandwidth:</span>
          <span id="stat-total-kbps" className="telemetry-value">
            0.00 kbps
          </span>
          <span
            id="stat-cap-label"
            style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}
          >
            / 64 kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Active Slide:</span>
          <span id="slide-info" className="telemetry-value">
            1 / 1
          </span>
        </div>
      </div>

      <main className="container">
        {/* Toolbar for Slide and Inking controls */}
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
          {/* Slide Upload & Navigation */}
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
                id="file-slides"
                accept="image/png,image/jpeg,application/pdf"
                multiple
                style={{ display: "none" }}
              />
            </label>
            <button id="btn-prev-slide" className="btn btn-secondary">
              ◀ Prev
            </button>
            <span
              id="slide-counter-badge"
              style={{ fontWeight: 600, minWidth: "60px", textAlign: "center" }}
            >
              1 / 1
            </span>
            <button id="btn-next-slide" className="btn btn-secondary">
              Next ▶
            </button>
            <button
              id="btn-reset-slides"
              className="btn btn-secondary"
              style={{ background: "#334155" }}
              title="Remove loaded presentation and reset to blank whiteboard"
            >
              🔄 Reset Slides
            </button>
            <button
              id="btn-mic-toggle"
              className="btn btn-secondary"
              style={{ background: "#0f766e" }}
              title="Start or mute 24 kbps Opus microphone stream"
            >
              🎤 Start Mic
            </button>
            <select
              id="select-bandwidth-mode"
              defaultValue="64"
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

          {/* Inking Tools: Pen Colors, Highlighter, Eraser, Clear */}
          <div
            style={{
              display: "flex",
              gap: "0.5rem",
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", gap: "0.25rem" }}>
              <button
                className="tool-btn active"
                data-tool="pen"
                data-color="0,0,0"
                style={{ background: "#000", color: "#fff" }}
              >
                Black
              </button>
              <button
                className="tool-btn"
                data-tool="pen"
                data-color="239,68,68"
                style={{ background: "#ef4444", color: "#fff" }}
              >
                Red
              </button>
              <button
                className="tool-btn"
                data-tool="pen"
                data-color="59,130,246"
                style={{ background: "#3b82f6", color: "#fff" }}
              >
                Blue
              </button>
              <button
                className="tool-btn"
                data-tool="pen"
                data-color="16,185,129"
                style={{ background: "#10b981", color: "#fff" }}
              >
                Green
              </button>
              <button
                className="tool-btn"
                data-tool="highlighter"
                data-color="245,158,11"
                style={{ background: "#f59e0b", color: "#000" }}
              >
                Highlight
              </button>
              <button
                className="tool-btn"
                data-tool="eraser"
                style={{ background: "#64748b", color: "#fff" }}
              >
                Eraser
              </button>
            </div>

            <select
              id="select-width"
              defaultValue="4"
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
              id="btn-clear-canvas"
              className="btn btn-secondary"
              style={{ background: "#7f1d1d" }}
            >
              🗑️ Clear Ink
            </button>
          </div>
        </div>

        {/* Dual Layer Canvas Presentation Stage */}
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
            {/* Slide layer (background) */}
            <canvas
              id="slide-canvas"
              width={1280}
              height={720}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: "100%",
              }}
            />
            {/* Ink layer (foreground, captures touch/stylus/mouse) */}
            <canvas
              id="ink-canvas"
              width={1280}
              height={720}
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

        {/* Dispatch Log */}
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
          <div id="dispatch-log" className="log-box" />
        </div>
      </main>
    </>
  );
}
