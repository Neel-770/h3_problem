/**
 * Authentication and Session Management for LowCast.
 * Supports Teacher and Student sign-up, login, persistent sessions,
 * and pre-configured 1-click demo accounts.
 */

export type UserRole = 'teacher' | 'student';

export interface User {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  roomCode: string;
  subject?: string;
  createdAt: number;
}

interface StoredUserAccount extends User {
  passwordHash: string; // Simple hash/storage for client mock authentication
}

export interface AuthSession {
  user: User;
  loginTime: number;
}

const STORAGE_USERS_KEY = 'lowcast_auth_users';
const STORAGE_SESSION_KEY = 'lowcast_auth_session';

// Default demo accounts seeded on first launch
const DEFAULT_DEMO_USERS: StoredUserAccount[] = [
  {
    id: 'usr_teacher_demo',
    name: 'Prof. Elena Vance',
    email: 'teacher@lowcast.io',
    passwordHash: 'teacher123',
    role: 'teacher',
    roomCode: 'room-101',
    subject: 'Distributed Systems & Signal Theory',
    createdAt: Date.now() - 86400000,
  },
  {
    id: 'usr_student_demo',
    name: 'Alex Rivera',
    email: 'student@lowcast.io',
    passwordHash: 'student123',
    role: 'student',
    roomCode: 'room-101',
    createdAt: Date.now() - 43200000,
  },
];

/**
 * Initializes and retrieves the registered user accounts from localStorage.
 */
export function getRegisteredUsers(): StoredUserAccount[] {
  try {
    const raw = localStorage.getItem(STORAGE_USERS_KEY);
    if (!raw) {
      localStorage.setItem(STORAGE_USERS_KEY, JSON.stringify(DEFAULT_DEMO_USERS));
      return DEFAULT_DEMO_USERS;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      localStorage.setItem(STORAGE_USERS_KEY, JSON.stringify(DEFAULT_DEMO_USERS));
      return DEFAULT_DEMO_USERS;
    }
    return parsed;
  } catch {
    return DEFAULT_DEMO_USERS;
  }
}

/**
 * Saves the user list to localStorage.
 */
function saveRegisteredUsers(users: StoredUserAccount[]): void {
  try {
    localStorage.setItem(STORAGE_USERS_KEY, JSON.stringify(users));
  } catch (err) {
    console.error('[Auth] Failed to save users:', err);
  }
}

/**
 * Registers a new user account.
 */
export function signUp(params: {
  name: string;
  email: string;
  password: string;
  role: UserRole;
  roomCode?: string;
  subject?: string;
}): { success: boolean; error?: string; user?: User } {
  const normalizedEmail = params.email.trim().toLowerCase();
  const name = params.name.trim();
  const roomCode = (params.roomCode || 'room-101').trim();

  if (!name) {
    return { success: false, error: 'Please enter your full name.' };
  }
  if (!normalizedEmail || !normalizedEmail.includes('@')) {
    return { success: false, error: 'Please enter a valid email address.' };
  }
  if (!params.password || params.password.length < 4) {
    return { success: false, error: 'Password must be at least 4 characters long.' };
  }

  const users = getRegisteredUsers();
  const existing = users.find((u) => u.email.toLowerCase() === normalizedEmail);
  if (existing) {
    return { success: false, error: 'An account with this email already exists. Please sign in.' };
  }

  const newUser: StoredUserAccount = {
    id: `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    name,
    email: normalizedEmail,
    passwordHash: params.password,
    role: params.role,
    roomCode: roomCode || 'room-101',
    subject: params.role === 'teacher' ? (params.subject?.trim() || 'General Lecture') : undefined,
    createdAt: Date.now(),
  };

  users.push(newUser);
  saveRegisteredUsers(users);

  const { passwordHash: _, ...publicUser } = newUser;
  setCurrentSession(publicUser);

  return { success: true, user: publicUser };
}

/**
 * Authenticates an existing user account.
 */
export function signIn(
  email: string,
  password: string,
  preferredRole?: UserRole
): { success: boolean; error?: string; user?: User } {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) {
    return { success: false, error: 'Please enter your email address.' };
  }
  if (!password) {
    return { success: false, error: 'Please enter your password.' };
  }

  const users = getRegisteredUsers();
  const account = users.find((u) => u.email.toLowerCase() === normalizedEmail);

  if (!account) {
    return {
      success: false,
      error: 'Account not found. Check your email or create a new account.',
    };
  }

  if (account.passwordHash !== password) {
    return { success: false, error: 'Incorrect password. Please try again.' };
  }

  // If role preference is explicitly provided and differs, update role
  if (preferredRole && account.role !== preferredRole) {
    account.role = preferredRole;
    saveRegisteredUsers(users);
  }

  const { passwordHash: _, ...publicUser } = account;
  setCurrentSession(publicUser);

  return { success: true, user: publicUser };
}

/**
 * Instant 1-click demo login for fast hackathon reviews and test sessions.
 */
export function quickDemoLogin(role: UserRole): User {
  const users = getRegisteredUsers();
  const demoAccount = users.find((u) => u.role === role) || (role === 'teacher' ? DEFAULT_DEMO_USERS[0] : DEFAULT_DEMO_USERS[1]);
  const { passwordHash: _, ...publicUser } = demoAccount;
  setCurrentSession(publicUser);
  return publicUser;
}

/**
 * Retrieves the currently active user session.
 */
export function getCurrentSession(): AuthSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as AuthSession;
  } catch {
    return null;
  }
}

/**
 * Sets the active session in localStorage.
 */
export function setCurrentSession(user: User): void {
  try {
    const session: AuthSession = {
      user,
      loginTime: Date.now(),
    };
    localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(session));
  } catch (err) {
    console.error('[Auth] Failed to set current session:', err);
  }
}

/**
 * Clears current session on logout.
 */
export function signOut(): void {
  try {
    localStorage.removeItem(STORAGE_SESSION_KEY);
  } catch (err) {
    console.error('[Auth] Failed to sign out:', err);
  }
}
