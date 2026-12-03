"use client";

import { useEffect, useState, FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  Radio,
  Presentation,
  GraduationCap,
  LogIn,
  UserPlus,
  Zap,
  Clock,
  RefreshCw,
  ArrowRight,
  UserCheck,
  LogOut,
  ShieldCheck,
} from "lucide-react";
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

  const [signinEmail, setSigninEmail] = useState("teacher@lowcast.io");
  const [signinPassword, setSigninPassword] = useState("teacher123");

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
      message: `Welcome back, ${result.user?.name}. Joining room...`,
      isError: false,
    });
    setTimeout(() => {
      router.push(targetRole === "teacher" ? "/teacher" : "/student");
    }, 250);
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
          "Account created. Please check your email to confirm your address, then sign in.",
        isError: false,
      });
      setTab("signin");
      return;
    }

    setAlert({
      message: "Account created. Entering meeting room...",
      isError: false,
    });
    setTimeout(() => {
      router.push(role === "teacher" ? "/teacher" : "/student");
    }, 250);
  };

  const handleQuickDemo = (demoRole: UserRole) => {
    const user = quickDemoLogin(demoRole);
    setAlert({
      message: `Signed in as ${user.name}. Joining room...`,
      isError: false,
    });
    setTimeout(() => {
      router.push(demoRole === "teacher" ? "/teacher" : "/student");
    }, 200);
  };

  const handleSwitchAccount = async () => {
    await signOut();
    setSession(null);
    setAlert(null);
  };

  return (
    <>
      <header>
        <div className="logo">
          <span className="logo-icon">
            <Radio size={20} strokeWidth={2.2} />
          </span>
          <span>LowCast</span>
        </div>
        <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
          <span className="badge badge-connected">
            <ShieldCheck size={13} />
            64 kbps Cap
          </span>
        </div>
      </header>

      <main className="container">
        <div style={{ textAlign: "center", marginBottom: "1.5rem" }}>
          <h1
            style={{
              fontSize: "1.95rem",
              fontWeight: 800,
              marginBottom: "0.4rem",
              letterSpacing: "-0.02em",
            }}
          >
            LowCast Live Classroom
          </h1>
          <p
            style={{
              color: "var(--text-muted)",
              maxWidth: "560px",
              margin: "0 auto",
              fontSize: "0.95rem",
            }}
          >
            Synchronized slides, vector whiteboard, and voice built for{" "}
            <strong style={{ color: "var(--text-primary)" }}>
              64 kbps networks
            </strong>
            .
          </p>
        </div>

        <div className="auth-wrapper">
          {session && session.user ? (
            <div className="session-card">
              <div
                className="role-card-icon"
                style={{ width: 48, height: 48, marginBottom: "0.75rem" }}
              >
                <UserCheck size={24} />
              </div>
              <h2 style={{ fontSize: "1.25rem", marginBottom: "0.25rem" }}>
                Ready to join,{" "}
                <span style={{ color: "var(--accent-cyan)" }}>
                  {session.user.name}
                </span>
              </h2>
              <div
                style={{
                  display: "flex",
                  justifyContent: "center",
                  gap: "0.55rem",
                  margin: "0.75rem 0 1.25rem 0",
                }}
              >
                <span className="badge badge-role">
                  {session.user.role === "teacher" ? (
                    <Presentation size={13} />
                  ) : (
                    <GraduationCap size={13} />
                  )}
                  {session.user.role === "teacher" ? "Host / Teacher" : "Student"}
                </span>
                <span className="badge badge-neutral">
                  Room: {session.user.roomCode || "room-101"}
                </span>
              </div>

              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.65rem",
                }}
              >
                <Link
                  href={
                    session.user.role === "teacher" ? "/teacher" : "/student"
                  }
                  className="btn"
                  style={{
                    textDecoration: "none",
                    padding: "0.7rem",
                    fontSize: "0.98rem",
                  }}
                >
                  <span>
                    Join{" "}
                    {session.user.role === "teacher"
                      ? "Teacher Studio"
                      : "Classroom"}
                  </span>
                  <ArrowRight size={17} />
                </Link>
                <button
                  onClick={() => void handleSwitchAccount()}
                  className="btn btn-secondary"
                  style={{ fontSize: "0.86rem" }}
                >
                  <LogOut size={15} />
                  <span>Switch Account</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="card" style={{ padding: "1.5rem" }}>
              <div className="auth-tabs">
                <button
                  type="button"
                  className={`auth-tab ${tab === "signin" ? "active" : ""}`}
                  onClick={() => {
                    setTab("signin");
                    setAlert(null);
                  }}
                >
                  <LogIn size={16} />
                  <span>Sign In</span>
                </button>
                <button
                  type="button"
                  className={`auth-tab ${tab === "signup" ? "active" : ""}`}
                  onClick={() => {
                    setTab("signup");
                    setAlert(null);
                  }}
                >
                  <UserPlus size={16} />
                  <span>Create Account</span>
                </button>
              </div>

              {alert && (
                <div
                  className={`auth-alert ${alert.isError ? "auth-alert-error" : "auth-alert-success"}`}
                >
                  {alert.message}
                </div>
              )}

              <label
                className="form-label"
                style={{
                  textAlign: "left",
                  marginBottom: "0.45rem",
                  fontWeight: 600,
                }}
              >
                Select Meeting Role
              </label>
              <div className="role-selector">
                <div
                  className={`role-card ${role === "teacher" ? "selected" : ""}`}
                  onClick={() => handleSelectRole("teacher")}
                >
                  <span className="role-card-icon">
                    <Presentation size={20} />
                  </span>
                  <div className="role-card-title">Teacher / Host</div>
                  <div className="role-card-desc">
                    Present slides, annotate &amp; stream voice
                  </div>
                </div>
                <div
                  className={`role-card ${role === "student" ? "selected" : ""}`}
                  onClick={() => handleSelectRole("student")}
                >
                  <span className="role-card-icon">
                    <GraduationCap size={20} />
                  </span>
                  <div className="role-card-title">Student / Viewer</div>
                  <div className="role-card-desc">
                    Join synced lecture under 64 kbps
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
                        marginBottom: "0.3rem",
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
                          fontSize: "0.74rem",
                          color: "var(--text-muted)",
                        }}
                      >
                        Demo:{" "}
                        {role === "teacher" ? "teacher123" : "student123"}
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
                      padding: "0.7rem",
                      fontSize: "0.96rem",
                      marginTop: "0.35rem",
                    }}
                  >
                    {role === "teacher" ? (
                      <Presentation size={17} />
                    ) : (
                      <GraduationCap size={17} />
                    )}
                    <span>
                      {role === "teacher"
                        ? "Sign In & Start Session"
                        : "Sign In & Join Session"}
                    </span>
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
                      placeholder="At least 6 characters"
                      value={signupPassword}
                      onChange={(e) => setSignupPassword(e.target.value)}
                      autoComplete="new-password"
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label" htmlFor="signup-room">
                      Room Code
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
                        Subject / Course (Optional)
                      </label>
                      <input
                        type="text"
                        id="signup-subject"
                        className="form-input"
                        placeholder="e.g. Computer Networks"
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
                      padding: "0.7rem",
                      fontSize: "0.96rem",
                      marginTop: "0.35rem",
                    }}
                  >
                    <UserPlus size={17} />
                    <span>
                      {role === "teacher"
                        ? "Create Host Account & Launch"
                        : "Create Student Account & Join"}
                    </span>
                  </button>
                </form>
              )}

              <div className="quick-demo-box">
                <div
                  style={{
                    fontSize: "0.78rem",
                    color: "var(--text-muted)",
                    marginBottom: "0.55rem",
                    fontWeight: 500,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "0.35rem",
                  }}
                >
                  <Zap size={14} style={{ color: "var(--accent-amber)" }} />
                  <span>Quick Demo Access</span>
                </div>
                <div
                  style={{
                    display: "flex",
                    gap: "0.6rem",
                    justifyContent: "center",
                    flexWrap: "wrap",
                  }}
                >
                  <button
                    type="button"
                    className="btn-quick"
                    onClick={() => handleQuickDemo("teacher")}
                  >
                    <Presentation size={15} />
                    <span>Demo Teacher</span>
                  </button>
                  <button
                    type="button"
                    className="btn-quick"
                    onClick={() => handleQuickDemo("student")}
                  >
                    <GraduationCap size={15} />
                    <span>Demo Student</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(250px, 1fr))",
            gap: "0.9rem",
          }}
        >
          <div className="card" style={{ marginBottom: 0 }}>
            <h3
              style={{
                color: "var(--accent-cyan)",
                marginBottom: "0.35rem",
                fontSize: "0.95rem",
                display: "flex",
                alignItems: "center",
                gap: "0.45rem",
              }}
            >
              <Zap size={16} />
              <span>64 kbps Strict Budget</span>
            </h3>
            <p style={{ color: "var(--text-muted)", fontSize: "0.82rem" }}>
              Prioritized governor: Audio (P0) &gt; Control (P1) &gt; Vector Ink
              (P2) &gt; Slides (P3).
            </p>
          </div>
          <div className="card" style={{ marginBottom: 0 }}>
            <h3
              style={{
                color: "var(--accent-cyan)",
                marginBottom: "0.35rem",
                fontSize: "0.95rem",
                display: "flex",
                alignItems: "center",
                gap: "0.45rem",
              }}
            >
              <Clock size={16} />
              <span>&lt; 300 ms Audio-Ink Drift</span>
            </h3>
            <p style={{ color: "var(--text-muted)", fontSize: "0.82rem" }}>
              Audio acts as master clock with a 250 ms playout buffer for
              jitter-free sync.
            </p>
          </div>
          <div className="card" style={{ marginBottom: 0 }}>
            <h3
              style={{
                color: "var(--accent-cyan)",
                marginBottom: "0.35rem",
                fontSize: "0.95rem",
                display: "flex",
                alignItems: "center",
                gap: "0.45rem",
              }}
            >
              <RefreshCw size={16} />
              <span>&lt; 5s Late Join Recovery</span>
            </h3>
            <p style={{ color: "var(--text-muted)", fontSize: "0.82rem" }}>
              Late joiners receive active slide + strokes immediately without
              full history replay.
            </p>
          </div>
        </div>
      </main>
    </>
  );
}
