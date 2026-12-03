"use client";

import { useEffect, useState, FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  UserRole,
  AuthSession,
  signIn,
  signUp,
  quickDemoLogin,
  getCurrentSession,
  signOut,
} from "@/auth";

export default function HomePage() {
  const router = useRouter();
  const [session, setSession] = useState<AuthSession | null>(null);
  const [tab, setTab] = useState<"signin" | "signup">("signin");
  const [role, setRole] = useState<UserRole>("teacher");
  const [alert, setAlert] = useState<{
    message: string;
    isError: boolean;
  } | null>(null);

  // Sign In form state
  const [signinEmail, setSigninEmail] = useState("teacher@lowcast.io");
  const [signinPassword, setSigninPassword] = useState("teacher123");

  // Sign Up form state
  const [signupName, setSignupName] = useState("");
  const [signupEmail, setSignupEmail] = useState("");
  const [signupPassword, setSignupPassword] = useState("");
  const [signupRoom, setSignupRoom] = useState("room-101");
  const [signupSubject, setSignupSubject] = useState("");

  useEffect(() => {
    setSession(getCurrentSession());
  }, []);

  const handleSelectRole = (nextRole: UserRole) => {
    setRole(nextRole);
    if (nextRole === "teacher") {
      setSigninEmail("teacher@lowcast.io");
      setSigninPassword("teacher123");
    } else {
      setSigninEmail("student@lowcast.io");
      setSigninPassword("student123");
    }
  };

  const handleSignInSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAlert(null);

    const result = await signIn(signinEmail, signinPassword, role);
    if (!result.success) {
      setAlert({
        message: result.error || "Failed to sign in.",
        isError: true,
      });
      return;
    }

    const targetRole = result.user?.role || role;
    setAlert({
      message: `Welcome back, ${result.user?.name}! Launching classroom...`,
      isError: false,
    });
    setTimeout(() => {
      router.push(targetRole === "teacher" ? "/teacher" : "/student");
    }, 350);
  };

  const handleSignUpSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAlert(null);

    const result = await signUp({
      name: signupName,
      email: signupEmail,
      password: signupPassword,
      role,
      roomCode: signupRoom || "room-101",
      subject: signupSubject,
    });

    if (!result.success) {
      setAlert({
        message: result.error || "Failed to create account.",
        isError: true,
      });
      return;
    }

    if (result.needsConfirmation) {
      setAlert({
        message:
          "Account created! Please check your email to confirm your address, then sign in.",
        isError: false,
      });
      setTab("signin");
      return;
    }

    setAlert({
      message: "Account created successfully! Entering classroom...",
      isError: false,
    });
    setTimeout(() => {
      router.push(role === "teacher" ? "/teacher" : "/student");
    }, 350);
  };

  const handleQuickDemo = (demoRole: UserRole) => {
    const user = quickDemoLogin(demoRole);
    setAlert({
      message: `Logged in as demo ${demoRole}: ${user.name}. Redirecting...`,
      isError: false,
    });
    setTimeout(() => {
      router.push(demoRole === "teacher" ? "/teacher" : "/student");
    }, 300);
  };

  const handleSwitchAccount = async () => {
    await signOut();
    setSession(null);
    setAlert(null);
  };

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
          {session && session.user ? (
            <div className="session-card">
              <div style={{ fontSize: "2.5rem", marginBottom: "0.5rem" }}>
                👋
              </div>
              <h2 style={{ fontSize: "1.35rem", marginBottom: "0.25rem" }}>
                Welcome back,{" "}
                <span style={{ color: "var(--accent-cyan)" }}>
                  {session.user.name}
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
                  className="badge"
                  style={{
                    background: "rgba(59, 130, 246, 0.2)",
                    color: "#60a5fa",
                    border: "1px solid #3b82f6",
                  }}
                >
                  {session.user.role === "teacher"
                    ? "👨‍🏫 Teacher"
                    : "🧑‍🎓 Student"}
                </span>
                <span
                  className="badge"
                  style={{
                    background: "rgba(148, 163, 184, 0.2)",
                    color: "#cbd5e1",
                    border: "1px solid #475569",
                  }}
                >
                  Room: {session.user.roomCode || "room-101"}
                </span>
              </div>

              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.75rem",
                }}
              >
                <Link
                  href={
                    session.user.role === "teacher" ? "/teacher" : "/student"
                  }
                  className="btn"
                  style={{
                    textDecoration: "none",
                    padding: "0.75rem",
                    fontSize: "1.05rem",
                  }}
                >
                  Launch{" "}
                  {session.user.role === "teacher"
                    ? "Teacher Workspace"
                    : "Student Viewer"}{" "}
                  ▶
                </Link>
                <button
                  onClick={() => void handleSwitchAccount()}
                  className="btn btn-secondary"
                  style={{ fontSize: "0.9rem" }}
                >
                  Sign In with a Different Account
                </button>
              </div>
            </div>
          ) : (
            <div className="card" style={{ padding: "1.75rem" }}>
              <div className="auth-tabs">
                <button
                  type="button"
                  className={`auth-tab ${tab === "signin" ? "active" : ""}`}
                  onClick={() => {
                    setTab("signin");
                    setAlert(null);
                  }}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  className={`auth-tab ${tab === "signup" ? "active" : ""}`}
                  onClick={() => {
                    setTab("signup");
                    setAlert(null);
                  }}
                >
                  Create Account
                </button>
              </div>

              {alert && (
                <div
                  className={`auth-alert ${alert.isError ? "auth-alert-error" : "auth-alert-success"}`}
                  style={{ display: "block" }}
                >
                  {alert.message}
                </div>
              )}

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
                <div
                  className={`role-card ${role === "teacher" ? "selected" : ""}`}
                  onClick={() => handleSelectRole("teacher")}
                >
                  <span className="role-card-icon">👨‍🏫</span>
                  <div className="role-card-title">Teacher / Host</div>
                  <div className="role-card-desc">
                    Broadcast slides, draw vector ink &amp; stream voice
                  </div>
                </div>
                <div
                  className={`role-card ${role === "student" ? "selected" : ""}`}
                  onClick={() => handleSelectRole("student")}
                >
                  <span className="role-card-icon">🧑‍🎓</span>
                  <div className="role-card-title">Student / Viewer</div>
                  <div className="role-card-desc">
                    Synchronized whiteboard &amp; audio under 64 kbps
                  </div>
                </div>
              </div>

              {tab === "signin" ? (
                <form onSubmit={(e) => void handleSignInSubmit(e)}>
                  <div className="form-group">
                    <label className="form-label" htmlFor="signin-email">
                      Email Address
                    </label>
                    <input
                      type="email"
                      id="signin-email"
                      className="form-input"
                      placeholder="teacher@lowcast.io"
                      value={signinEmail}
                      onChange={(e) => setSigninEmail(e.target.value)}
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
                        style={{
                          fontSize: "0.75rem",
                          color: "var(--text-muted)",
                        }}
                      >
                        (Demo:{" "}
                        {role === "teacher" ? "teacher123" : "student123"})
                      </span>
                    </div>
                    <input
                      type="password"
                      id="signin-password"
                      className="form-input"
                      placeholder="••••••••"
                      value={signinPassword}
                      onChange={(e) => setSigninPassword(e.target.value)}
                      required
                      autoComplete="current-password"
                    />
                  </div>

                  <button
                    type="submit"
                    className="btn"
                    style={{
                      width: "100%",
                      padding: "0.75rem",
                      fontSize: "1.05rem",
                      marginTop: "0.5rem",
                    }}
                  >
                    {role === "teacher"
                      ? "👨‍🏫 Sign In & Open Teacher Workspace"
                      : "🧑‍🎓 Sign In & Open Student Viewer"}
                  </button>
                </form>
              ) : (
                <form onSubmit={(e) => void handleSignUpSubmit(e)}>
                  <div className="form-group">
                    <label className="form-label" htmlFor="signup-name">
                      Full Name
                    </label>
                    <input
                      type="text"
                      id="signup-name"
                      className="form-input"
                      placeholder="e.g. Dr. Alan Turing"
                      value={signupName}
                      onChange={(e) => setSignupName(e.target.value)}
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
                      value={signupEmail}
                      onChange={(e) => setSignupEmail(e.target.value)}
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
                      value={signupPassword}
                      onChange={(e) => setSignupPassword(e.target.value)}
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
                      value={signupRoom}
                      onChange={(e) => setSignupRoom(e.target.value)}
                    />
                  </div>

                  {role === "teacher" && (
                    <div className="form-group">
                      <label className="form-label" htmlFor="signup-subject">
                        Subject / Course Name (Optional)
                      </label>
                      <input
                        type="text"
                        id="signup-subject"
                        className="form-input"
                        placeholder="e.g. Introduction to Computer Science"
                        value={signupSubject}
                        onChange={(e) => setSignupSubject(e.target.value)}
                      />
                    </div>
                  )}

                  <button
                    type="submit"
                    className="btn"
                    style={{
                      width: "100%",
                      padding: "0.75rem",
                      fontSize: "1.05rem",
                      marginTop: "0.5rem",
                    }}
                  >
                    {role === "teacher"
                      ? "👨‍🏫 Create Teacher Account & Launch"
                      : "🧑‍🎓 Create Student Account & Launch"}
                  </button>
                </form>
              )}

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
                    type="button"
                    className="btn-quick"
                    onClick={() => handleQuickDemo("teacher")}
                  >
                    👨‍🏫 Sign In as Demo Teacher
                  </button>
                  <button
                    type="button"
                    className="btn-quick"
                    onClick={() => handleQuickDemo("student")}
                  >
                    🧑‍🎓 Sign In as Demo Student
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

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
