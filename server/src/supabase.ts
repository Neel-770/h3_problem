/**
 * Server-side Supabase integration for LowCast.
 * Verifies user JWTs on WebSocket connections, ensures the 'slides' Storage bucket exists,
 * and optionally persists room state and lecture events to Postgres.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

// Load root .env in local development if present
const rootEnvPath = path.resolve(process.cwd(), '..', '.env');
const localEnvPath = path.resolve(process.cwd(), '.env');
for (const envPath of [localEnvPath, rootEnvPath]) {
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(envPath);
    } catch {
      // Ignore parse errors or already-loaded variables
    }
  }
}

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || '';

let supabaseAdmin: SupabaseClient | null = null;
let schemaWarned = false;

if (SUPABASE_URL && SUPABASE_SECRET_KEY) {
  supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

export interface VerifiedUser {
  id: string;
  email?: string;
  role: 'teacher' | 'student';
  roomCode?: string;
}

export function isSupabaseAdminReady(): boolean {
  return supabaseAdmin !== null;
}

/**
 * Verifies a Supabase user access token (JWT) using the server secret client.
 */
export async function verifySupabaseToken(token: string): Promise<VerifiedUser | null> {
  if (!supabaseAdmin || !token) return null;
  try {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data.user) return null;

    const meta = (data.user.user_metadata || {}) as Record<string, unknown>;
    const role = meta.role === 'teacher' ? 'teacher' : 'student';
    const roomCode = typeof meta.room_code === 'string' && meta.room_code.trim()
      ? meta.room_code.trim()
      : undefined;

    return {
      id: data.user.id,
      email: data.user.email,
      role,
      roomCode,
    };
  } catch (err) {
    console.warn('[Supabase] Token verification error:', err);
    return null;
  }
}

/**
 * Ensures the 'slides' Storage bucket exists on Supabase.
 */
export async function ensureSlidesBucket(): Promise<void> {
  if (!supabaseAdmin) return;
  try {
    const { data: buckets, error } = await supabaseAdmin.storage.listBuckets();
    if (error) {
      console.warn('[Supabase] Could not list storage buckets:', error.message);
      return;
    }
    const exists = buckets?.some((b) => b.name === 'slides');
    if (!exists) {
      const { error: createErr } = await supabaseAdmin.storage.createBucket('slides', {
        public: false,
      });
      if (createErr) {
        console.warn('[Supabase] Failed to create slides bucket:', createErr.message);
      } else {
        console.log('[Supabase] Created private "slides" Storage bucket');
      }
    }
  } catch (err) {
    console.warn('[Supabase] Storage check skipped:', err);
  }
}

/**
 * Persists room slide state to Postgres (non-blocking).
 * Gracefully no-ops if supabase/schema.sql hasn't been applied yet.
 */
export async function persistRoomState(
  roomCode: string,
  slideIndex: number,
  totalSlides: number,
  bandwidthCapKbps: number
): Promise<void> {
  if (!supabaseAdmin) return;
  try {
    const { error } = await supabaseAdmin
      .from('rooms')
      .upsert(
        {
          code: roomCode,
          active_slide_index: slideIndex,
          total_slides: totalSlides,
          bandwidth_cap_kbps: bandwidthCapKbps,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'code' }
      );
    if (error && !schemaWarned) {
      schemaWarned = true;
      console.warn('[Supabase] Postgres persistence inactive (run supabase/schema.sql in SQL Editor):', error.message);
    }
  } catch {
    // Non-fatal in real-time relay path
  }
}

/**
 * Archives non-ephemeral lecture events (slides, strokes, clear) to Postgres.
 */
export async function archiveLectureEvent(
  roomCode: string,
  seq: number,
  eventType: number,
  teacherTs: number,
  payload: Uint8Array
): Promise<void> {
  if (!supabaseAdmin) return;
  try {
    const payloadB64 = Buffer.from(payload).toString('base64');
    const { error } = await supabaseAdmin.from('lecture_events').insert({
      room_code: roomCode,
      seq,
      event_type: eventType,
      teacher_ts: teacherTs,
      payload_b64: payloadB64,
    });
    if (error && !schemaWarned) {
      schemaWarned = true;
      console.warn('[Supabase] Event archive inactive (run supabase/schema.sql in SQL Editor):', error.message);
    }
  } catch {
    // Non-fatal
  }
}
