"use client";

import { useEffect, useRef } from "react";

export default function StudentPage() {
  const initialized = useRef(false);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    void import("@/student");
  }, []);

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
            id="user-badge"
            className="badge"
            style={{
              background: "rgba(6, 182, 212, 0.2)",
              color: "#22d3ee",
              border: "1px solid #06b6d4",
            }}
          >
            🧑‍🎓 Alex Rivera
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
            id="btn-audio-toggle"
            className="btn"
            style={{
              padding: "0.25rem 0.65rem",
              fontSize: "0.8rem",
              cursor: "pointer",
              background: "#0f766e",
            }}
          >
            🔊 Enable Audio
          </button>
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

      {/* Real-time telemetry bar */}
      <div className="telemetry-bar">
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
          <span className="telemetry-label">Ink:</span>
          <span
            id="stat-ink-kbps"
            className="telemetry-value"
            style={{ color: "#38bdf8" }}
          >
            0.00 kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Slides:</span>
          <span id="stat-slides-kbps" className="telemetry-value">
            0.00 kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Audio:</span>
          <span id="stat-audio-kbps" className="telemetry-value">
            0.00 kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Control:</span>
          <span id="stat-control-kbps" className="telemetry-value">
            0.00 kbps
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Drift:</span>
          <span id="stat-drift-ms" className="telemetry-value">
            0 ms
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Buffer:</span>
          <span id="stat-buffer-ms" className="telemetry-value">
            250 ms
          </span>
        </div>
        <div className="telemetry-item">
          <span className="telemetry-label">Packet Loss:</span>
          <span id="stat-loss" className="telemetry-value">
            0.0%
          </span>
        </div>
      </div>

      <main className="container">
        {/* Synchronized Presentation Stage (Dual Canvas) */}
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
            {/* Ink layer (foreground) */}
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
                pointerEvents: "none",
              }}
            />
          </div>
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
              id="btn-clear-log"
              className="btn btn-secondary"
              style={{ padding: "0.2rem 0.6rem", fontSize: "0.8rem" }}
            >
              Clear Feed
            </button>
          </div>
          <div
            id="student-event-log"
            className="log-box"
            style={{ maxHeight: "180px" }}
          />
        </div>
      </main>
    </>
  );
}
