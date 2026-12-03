/**
 * Authentication and Session Management for LowCast.
 * Integrates Supabase Auth when configured, while keeping 1-click demo mode available.
 */
import { supabase, isSupabaseConfigured } from './supabase.js';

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

export interface AuthSession {
  user: User;
  loginTime: number;
  accessToken?: string;
  isDemo?: boolean;
}

const STORAGE_SESSION_KEY = 'lowcast_auth_session';

const DEMO_USERS: Record<UserRole, User> = {
  teacher: {
    id: 'usr_teacher_demo',
    name: 'Prof. Elena Vance',
    email: 'teacher@lowcast.io',
    role: 'teacher',
    roomCode: 'room-101',
    subject: 'Distributed Systems & Signal Theory',
    createdAt: Date.now() - 86400000,
  },
  student: {
    id: 'usr_student_demo',
    name: 'Alex Rivera',
    email: 'student@lowcast.io',
    role: 'student',
    roomCode: 'room-101',
    createdAt: Date.now() - 43200000,
  },
};

function mapSupabaseUser(supaUser: {
  id: string;
  email?: string;
  created_at?: string;
  user_metadata?: Record<string, unknown>;
}): User {
  const meta = supaUser.user_metadata || {};
  const role: UserRole = meta.role === 'teacher' ? 'teacher' : 'student';
  return {
    id: supaUser.id,
    name: (typeof meta.name === 'string' && meta.name) || supaUser.email?.split('@')[0] || 'LowCast User',
    email: supaUser.email || '',
    role,
    roomCode: (typeof meta.room_code === 'string' && meta.room_code) || 'room-101',
    subject: typeof meta.subject === 'string' ? meta.subject : undefined,
    createdAt: supaUser.created_at ? new Date(supaUser.created_at).getTime() : Date.now(),
  };
}

/**
 * Registers a new user account via Supabase Auth.
 */
export async function signUp(params: {
  name: string;
  email: string;
  password: string;
  role: UserRole;
  roomCode?: string;
  subject?: string;
}): Promise<{ success: boolean; error?: string; user?: User; needsConfirmation?: boolean }> {
  const normalizedEmail = params.email.trim().toLowerCase();
  const name = params.name.trim();
  const roomCode = (params.roomCode || 'room-101').trim() || 'room-101';

  if (!name) return { success: false, error: 'Please enter your full name.' };
  if (!normalizedEmail || !normalizedEmail.includes('@')) {
    return { success: false, error: 'Please enter a valid email address.' };
  }
  if (!params.password || params.password.length < 6) {
    return { success: false, error: 'Password must be at least 6 characters long.' };
  }

  if (!isSupabaseConfigured() || !supabase) {
    const localUser: User = {
      id: `usr_${Date.now()}`,
      name,
      email: normalizedEmail,
      role: params.role,
      roomCode,
      subject: params.role === 'teacher' ? params.subject?.trim() : undefined,
      createdAt: Date.now(),
    };
    setCurrentSession(localUser, undefined, true);
    return { success: true, user: localUser };
  }

  const { data, error } = await supabase.auth.signUp({
    email: normalizedEmail,
    password: params.password,
    options: {
      data: {
        name,
        role: params.role,
        room_code: roomCode,
        subject: params.role === 'teacher' ? (params.subject?.trim() || 'General Lecture') : undefined,
      },
    },
  });

  if (error) {
    return { success: false, error: error.message };
  }

  if (!data.user) {
    return { success: false, error: 'Registration failed. Please try again.' };
  }

  const user = mapSupabaseUser(data.user);

  if (data.session) {
    setCurrentSession(user, data.session.access_token, false);
    // Best-effort profile upsert (safe if schema.sql hasn't been run yet)
    void supabase.from('profiles').upsert({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      room_code: user.roomCode,
      subject: user.subject,
    });
    return { success: true, user };
  }

  return {
    success: true,
    user,
    needsConfirmation: true,
  };
}

/**
 * Authenticates an existing user account via Supabase Auth.
 */
export async function signIn(
  email: string,
  password: string,
  preferredRole?: UserRole
): Promise<{ success: boolean; error?: string; user?: User }> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return { success: false, error: 'Please enter your email address.' };
  if (!password) return { success: false, error: 'Please enter your password.' };

  if (!isSupabaseConfigured() || !supabase) {
    const demo = preferredRole === 'student' ? DEMO_USERS.student : DEMO_USERS.teacher;
    setCurrentSession({ ...demo, email: normalizedEmail }, undefined, true);
    return { success: true, user: demo };
  }

  const { data, error } = await supabase.auth.signInWithPassword({
    email: normalizedEmail,
    password,
  });

  if (error || !data.user || !data.session) {
    return { success: false, error: error?.message || 'Invalid email or password.' };
  }

  // Update role metadata if user explicitly switched role card on login
  if (preferredRole && data.user.user_metadata?.role !== preferredRole) {
    await supabase.auth.updateUser({ data: { role: preferredRole } });
    data.user.user_metadata = { ...data.user.user_metadata, role: preferredRole };
  }

  const user = mapSupabaseUser(data.user);
  setCurrentSession(user, data.session.access_token, false);
  return { success: true, user };
}

/**
 * Instant 1-click demo login for fast hackathon tests.
 */
export function quickDemoLogin(role: UserRole): User {
  const user = { ...DEMO_USERS[role] };
  setCurrentSession(user, undefined, true);
  return user;
}

/**
 * Retrieves the currently active cached session synchronously.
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
 * Refreshes cached session from Supabase if signed in via Supabase Auth.
 */
export async function refreshAuthSession(): Promise<AuthSession | null> {
  const cached = getCurrentSession();
  if (!supabase || cached?.isDemo) return cached;

  try {
    const { data } = await supabase.auth.getSession();
    if (data.session?.user) {
      const user = mapSupabaseUser(data.session.user);
      setCurrentSession(user, data.session.access_token, false);
      return getCurrentSession();
    }
  } catch {
    // Keep cached fallback
  }
  return cached;
}

/**
 * Stores the active session in localStorage.
 */
export function setCurrentSession(user: User, accessToken?: string, isDemo = false): void {
  try {
    const session: AuthSession = {
      user,
      loginTime: Date.now(),
      accessToken,
      isDemo,
    };
    localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(session));
  } catch (err) {
    console.error('[Auth] Failed to set current session:', err);
  }
}

/**
 * Clears current session on logout.
 */
export async function signOut(): Promise<void> {
  try {
    localStorage.removeItem(STORAGE_SESSION_KEY);
    if (supabase) {
      await supabase.auth.signOut();
    }
  } catch (err) {
    console.error('[Auth] Failed to sign out:', err);
  }
}
