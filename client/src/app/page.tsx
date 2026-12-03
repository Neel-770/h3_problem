"use client";

import { useEffect, useRef } from "react";

export default function HomePage() {
  const initialized = useRef(false);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    void import("@/login");
  }, []);

  return (
    <>
      <header>
        <div className="logo">📡 LowCast</div>
        <div style={{ display: "flex", gap: "0.75rem", alignItems: "center" }}>
          <span className="badge badge-connected">Hard 64 kbps Budget</span>
        </div>
      </header>

      <main className="container">
        <div style={{ textAlign: "center", marginBottom: "2rem" }}>
          <h1
            style={{
              fontSize: "2.25rem",
              fontWeight: 800,
              marginBottom: "0.5rem",
              letterSpacing: "-0.02em",
            }}
          >
            LowCast Live Lecture Platform
          </h1>
          <p
            style={{
              color: "var(--text-muted)",
              maxWidth: "620px",
              margin: "0 auto",
              fontSize: "1rem",
            }}
          >
            Ultra-low bandwidth synchronized classroom running under a strict{" "}
            <strong>64 kbps total per-student ceiling</strong>.
          </p>
        </div>

        <div className="auth-wrapper">
          {/* Active Session Card (shown if already logged in) */}
          <div
            id="active-session-card"
            className="session-card"
            style={{ display: "none" }}
          >
            <div style={{ fontSize: "2.5rem", marginBottom: "0.5rem" }}>👋</div>
            <h2 style={{ fontSize: "1.35rem", marginBottom: "0.25rem" }}>
              Welcome back,{" "}
              <span
                id="active-user-name"
                style={{ color: "var(--accent-cyan)" }}
              >
                User
              </span>
              !
            </h2>
            <div
              style={{
                display: "flex",
                justifyContent: "center",
                gap: "0.75rem",
                margin: "0.75rem 0 1.5rem 0",
              }}
            >
              <span
                id="active-user-role"
                className="badge"
                style={{
                  background: "rgba(59, 130, 246, 0.2)",
                  color: "#60a5fa",
                  border: "1px solid #3b82f6",
                }}
              >
                Role
              </span>
              <span
                id="active-user-room"
                className="badge"
                style={{
                  background: "rgba(148, 163, 184, 0.2)",
                  color: "#cbd5e1",
                  border: "1px solid #475569",
                }}
              >
                Room: room-101
              </span>
            </div>

            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "0.75rem",
              }}
            >
              <a
                id="btn-continue-session"
                href="/teacher"
                className="btn"
                style={{
                  textDecoration: "none",
                  padding: "0.75rem",
                  fontSize: "1.05rem",
                }}
              >
                Launch Classroom ▶
              </a>
              <button
                id="btn-switch-account"
                className="btn btn-secondary"
                style={{ fontSize: "0.9rem" }}
              >
                Sign In with a Different Account
              </button>
            </div>
          </div>

          {/* Auth Form Container */}
          <div
            id="auth-form-container"
            className="card"
            style={{ padding: "1.75rem" }}
          >
            {/* Tabs: Sign In vs Sign Up */}
            <div className="auth-tabs">
              <button
                id="tab-sign-in"
                className="auth-tab active"
                type="button"
              >
                Sign In
              </button>
              <button id="tab-sign-up" className="auth-tab" type="button">
                Create Account
              </button>
            </div>

            {/* Alert notification container */}
            <div id="auth-alert" className="auth-alert" />

            {/* Role Selector (Teacher vs Student) */}
            <label
              className="form-label"
              style={{
                textAlign: "left",
                marginBottom: "0.5rem",
                fontWeight: 600,
              }}
            >
              Choose Your Role:
            </label>
            <div className="role-selector">
              <div id="role-card-teacher" className="role-card selected">
                <span className="role-card-icon">👨‍🏫</span>
                <div className="role-card-title">Teacher / Host</div>
                <div className="role-card-desc">
                  Broadcast slides, draw vector ink &amp; stream voice
                </div>
              </div>
              <div id="role-card-student" className="role-card">
                <span className="role-card-icon">🧑‍🎓</span>
                <div className="role-card-title">Student / Viewer</div>
                <div className="role-card-desc">
                  Synchronized whiteboard &amp; audio under 64 kbps
                </div>
              </div>
            </div>

            {/* Sign In Form */}
            <form id="form-sign-in">
              <div className="form-group">
                <label className="form-label" htmlFor="signin-email">
                  Email Address
                </label>
                <input
                  type="email"
                  id="signin-email"
                  className="form-input"
                  placeholder="teacher@lowcast.io"
                  defaultValue="teacher@lowcast.io"
                  required
                  autoComplete="email"
                />
              </div>

              <div className="form-group">
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: "0.35rem",
                  }}
                >
                  <label
                    className="form-label"
                    htmlFor="signin-password"
                    style={{ marginBottom: 0 }}
                  >
                    Password
                  </label>
                  <span
                    style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}
                  >
                    (Demo: teacher123)
                  </span>
                </div>
                <input
                  type="password"
                  id="signin-password"
                  className="form-input"
                  placeholder="••••••••"
                  defaultValue="teacher123"
                  required
                  autoComplete="current-password"
                />
              </div>

              <button
                id="btn-signin-submit"
                type="submit"
                className="btn"
                style={{
                  width: "100%",
                  padding: "0.75rem",
                  fontSize: "1.05rem",
                  marginTop: "0.5rem",
                }}
              >
                👨‍🏫 Sign In &amp; Open Teacher Workspace
              </button>
            </form>

            {/* Sign Up Form */}
            <form id="form-sign-up" style={{ display: "none" }}>
              <div className="form-group">
                <label className="form-label" htmlFor="signup-name">
                  Full Name
                </label>
                <input
                  type="text"
                  id="signup-name"
                  className="form-input"
                  placeholder="e.g. Dr. Alan Turing"
                  autoComplete="name"
                />
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="signup-email">
                  Email Address
                </label>
                <input
                  type="email"
                  id="signup-email"
                  className="form-input"
                  placeholder="name@university.edu"
                  autoComplete="email"
                />
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="signup-password">
                  Password
                </label>
                <input
                  type="password"
                  id="signup-password"
                  className="form-input"
                  placeholder="At least 4 characters"
                  autoComplete="new-password"
                />
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="signup-room">
                  Lecture Room Code
                </label>
                <input
                  type="text"
                  id="signup-room"
                  className="form-input"
                  placeholder="room-101"
                  defaultValue="room-101"
                />
              </div>

              <div id="signup-subject-group" className="form-group">
                <label className="form-label" htmlFor="signup-subject">
                  Subject / Course Name (Optional)
                </label>
                <input
                  type="text"
                  id="signup-subject"
                  className="form-input"
                  placeholder="e.g. Introduction to Computer Science"
                />
              </div>

              <button
                id="btn-signup-submit"
                type="submit"
                className="btn"
                style={{
                  width: "100%",
                  padding: "0.75rem",
                  fontSize: "1.05rem",
                  marginTop: "0.5rem",
                }}
              >
                👨‍🏫 Create Teacher Account &amp; Launch
              </button>
            </form>

            {/* Quick 1-Click Demo Logins */}
            <div className="quick-demo-box">
              <div
                style={{
                  fontSize: "0.8rem",
                  color: "var(--text-muted)",
                  marginBottom: "0.65rem",
                  fontWeight: 500,
                }}
              >
                ⚡ Quick Demo Logins (Instant Test)
              </div>
              <div
                style={{
                  display: "flex",
                  gap: "0.75rem",
                  justifyContent: "center",
                  flexWrap: "wrap",
                }}
              >
                <button
                  id="btn-quick-teacher"
                  type="button"
                  className="btn-quick"
                >
                  👨‍🏫 Sign In as Demo Teacher
                </button>
                <button
                  id="btn-quick-student"
                  type="button"
                  className="btn-quick"
                >
                  🧑‍🎓 Sign In as Demo Student
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Feature Highlight Badges */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
            gap: "1rem",
            marginTop: "1rem",
          }}
        >
          <div className="card">
            <h3
              style={{
                color: "var(--accent-cyan)",
                marginBottom: "0.5rem",
                fontSize: "1.05rem",
              }}
            >
              ⚡ 64 kbps Strict Budget
            </h3>
            <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
              Prioritized bandwidth governor: Audio (P0) &gt; Control (P1) &gt;
              Vector Ink (P2) &gt; Slides (P3).
            </p>
          </div>
          <div className="card">
            <h3
              style={{
                color: "var(--accent-cyan)",
                marginBottom: "0.5rem",
                fontSize: "1.05rem",
              }}
            >
              ⏱️ &lt; 300 ms Audio-Ink Drift
            </h3>
            <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
              Audio serves as master clock. Vector strokes and slides schedule
              against audio playback with a 250 ms playout buffer.
            </p>
          </div>
          <div className="card">
            <h3
              style={{
                color: "var(--accent-cyan)",
                marginBottom: "0.5rem",
                fontSize: "1.05rem",
              }}
            >
              🔄 &lt; 5s Late Join Recovery
            </h3>
            <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
              Late joining students receive a fast rolling snapshot containing
              current slide and ink without downloading entire lecture history.
            </p>
          </div>
        </div>
      </main>
    </>
  );
}
