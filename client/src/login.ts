/**
 * LowCast Login & Sign-Up Page Controller.
 * Manages role selection (Teacher vs Student), form switching,
 * input validation, instant demo logins, and session redirection.
 */
import {
  UserRole,
  signUp,
  signIn,
  quickDemoLogin,
  getCurrentSession,
  signOut,
} from "./auth.js";

// DOM Elements
const authTabSignIn = document.getElementById(
  "tab-sign-in",
) as HTMLButtonElement;
const authTabSignUp = document.getElementById(
  "tab-sign-up",
) as HTMLButtonElement;
const formSignIn = document.getElementById("form-sign-in") as HTMLFormElement;
const formSignUp = document.getElementById("form-sign-up") as HTMLFormElement;

const roleCardTeacher = document.getElementById(
  "role-card-teacher",
) as HTMLDivElement;
const roleCardStudent = document.getElementById(
  "role-card-student",
) as HTMLDivElement;

const authAlert = document.getElementById("auth-alert") as HTMLDivElement;
const activeSessionCard = document.getElementById(
  "active-session-card",
) as HTMLDivElement;
const authFormContainer = document.getElementById(
  "auth-form-container",
) as HTMLDivElement;

const btnQuickTeacher = document.getElementById(
  "btn-quick-teacher",
) as HTMLButtonElement;
const btnQuickStudent = document.getElementById(
  "btn-quick-student",
) as HTMLButtonElement;

const activeUserName = document.getElementById(
  "active-user-name",
) as HTMLSpanElement;
const activeUserRole = document.getElementById(
  "active-user-role",
) as HTMLSpanElement;
const activeUserRoom = document.getElementById(
  "active-user-room",
) as HTMLSpanElement;
const btnContinueSession = document.getElementById(
  "btn-continue-session",
) as HTMLAnchorElement;
const btnSwitchAccount = document.getElementById(
  "btn-switch-account",
) as HTMLButtonElement;

// Inputs
const inputSignInEmail = document.getElementById(
  "signin-email",
) as HTMLInputElement;
const inputSignInPassword = document.getElementById(
  "signin-password",
) as HTMLInputElement;
const btnSignInSubmit = document.getElementById(
  "btn-signin-submit",
) as HTMLButtonElement;

const inputSignUpName = document.getElementById(
  "signup-name",
) as HTMLInputElement;
const inputSignUpEmail = document.getElementById(
  "signup-email",
) as HTMLInputElement;
const inputSignUpPassword = document.getElementById(
  "signup-password",
) as HTMLInputElement;
const inputSignUpRoom = document.getElementById(
  "signup-room",
) as HTMLInputElement;
const inputSignUpSubject = document.getElementById(
  "signup-subject",
) as HTMLInputElement;
const signupSubjectGroup = document.getElementById(
  "signup-subject-group",
) as HTMLDivElement;
const btnSignUpSubmit = document.getElementById(
  "btn-signup-submit",
) as HTMLButtonElement;

// State
let selectedRole: UserRole = "teacher";

/**
 * Shows an alert message with styling.
 */
function showAlert(message: string, isError: boolean): void {
  authAlert.textContent = message;
  authAlert.className = `auth-alert ${isError ? "auth-alert-error" : "auth-alert-success"}`;
  authAlert.style.display = "block";
}

/**
 * Clears any active alert message.
 */
function clearAlert(): void {
  authAlert.style.display = "none";
  authAlert.textContent = "";
}

/**
 * Updates UI to reflect the selected role.
 */
function setRole(role: UserRole): void {
  selectedRole = role;

  if (role === "teacher") {
    roleCardTeacher.classList.add("selected");
    roleCardStudent.classList.remove("selected");
    if (signupSubjectGroup) signupSubjectGroup.style.display = "block";
    if (btnSignInSubmit)
      btnSignInSubmit.textContent = "👨‍🏫 Sign In & Open Teacher Workspace";
    if (btnSignUpSubmit)
      btnSignUpSubmit.textContent = "👨‍🏫 Create Teacher Account & Launch";
  } else {
    roleCardStudent.classList.add("selected");
    roleCardTeacher.classList.remove("selected");
    if (signupSubjectGroup) signupSubjectGroup.style.display = "none";
    if (btnSignInSubmit)
      btnSignInSubmit.textContent = "🧑‍🎓 Sign In & Open Student Viewer";
    if (btnSignUpSubmit)
      btnSignUpSubmit.textContent = "🧑‍🎓 Create Student Account & Launch";
  }
}

/**
 * Switches between Sign In and Sign Up tabs.
 */
function setTab(tab: "signin" | "signup"): void {
  clearAlert();

  if (tab === "signin") {
    authTabSignIn.classList.add("active");
    authTabSignUp.classList.remove("active");
    formSignIn.style.display = "block";
    formSignUp.style.display = "none";
  } else {
    authTabSignUp.classList.add("active");
    authTabSignIn.classList.remove("active");
    formSignIn.style.display = "none";
    formSignUp.style.display = "block";
  }
}

/**
 * Redirects to the appropriate destination based on role.
 */
function redirectToRole(role: UserRole): void {
  window.location.href = role === "teacher" ? "/teacher" : "/student";
}

/**
 * Checks and renders active session if one exists.
 */
function checkActiveSession(): void {
  const session = getCurrentSession();
  if (session && session.user) {
    activeSessionCard.style.display = "block";
    authFormContainer.style.display = "none";

    activeUserName.textContent = session.user.name;
    activeUserRole.textContent =
      session.user.role === "teacher" ? "👨‍🏫 Teacher" : "🧑‍🎓 Student";
    activeUserRoom.textContent = `Room: ${session.user.roomCode || "room-101"}`;

    btnContinueSession.href =
      session.user.role === "teacher" ? "/teacher" : "/student";
    btnContinueSession.textContent =
      session.user.role === "teacher"
        ? "👨‍🏫 Launch Teacher Workspace ▶"
        : "🧑‍🎓 Launch Student Viewer ▶";
  } else {
    activeSessionCard.style.display = "none";
    authFormContainer.style.display = "block";
  }
}

// Event Listeners
authTabSignIn.addEventListener("click", () => setTab("signin"));
authTabSignUp.addEventListener("click", () => setTab("signup"));

roleCardTeacher.addEventListener("click", () => setRole("teacher"));
roleCardStudent.addEventListener("click", () => setRole("student"));

// Sign In Form Submission
formSignIn.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAlert();

  const email = inputSignInEmail.value;
  const password = inputSignInPassword.value;

  const result = await signIn(email, password, selectedRole);
  if (!result.success) {
    showAlert(result.error || "Failed to sign in.", true);
    return;
  }

  showAlert(
    `Welcome back, ${result.user?.name}! Launching classroom...`,
    false,
  );
  setTimeout(() => {
    redirectToRole(result.user?.role || selectedRole);
  }, 400);
});

// Sign Up Form Submission
formSignUp.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAlert();

  const name = inputSignUpName.value;
  const email = inputSignUpEmail.value;
  const password = inputSignUpPassword.value;
  const roomCode = inputSignUpRoom.value || "room-101";
  const subject = inputSignUpSubject?.value || "";

  const result = await signUp({
    name,
    email,
    password,
    role: selectedRole,
    roomCode,
    subject,
  });

  if (!result.success) {
    showAlert(result.error || "Failed to create account.", true);
    return;
  }

  if (result.needsConfirmation) {
    showAlert(
      "Account created! Please check your email to confirm your address, then sign in.",
      false,
    );
    setTab("signin");
    return;
  }

  showAlert("Account created successfully! Entering classroom...", false);
  setTimeout(() => {
    redirectToRole(selectedRole);
  }, 400);
});

// Quick Demo Login Buttons
btnQuickTeacher.addEventListener("click", () => {
  const user = quickDemoLogin("teacher");
  showAlert(`Logged in as demo teacher: ${user.name}. Redirecting...`, false);
  setTimeout(() => {
    redirectToRole("teacher");
  }, 350);
});

btnQuickStudent.addEventListener("click", () => {
  const user = quickDemoLogin("student");
  showAlert(`Logged in as demo student: ${user.name}. Redirecting...`, false);
  setTimeout(() => {
    redirectToRole("student");
  }, 350);
});

// Switch Account / Sign Out
btnSwitchAccount.addEventListener("click", async () => {
  await signOut();
  checkActiveSession();
  clearAlert();
});

// Initialize on page load
setRole("teacher");
setTab("signin");
checkActiveSession();
