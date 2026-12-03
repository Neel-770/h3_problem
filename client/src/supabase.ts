/**
 * Client-side Supabase SDK wrapper for LowCast.
 * Uses ONLY the public publishable key (never the secret key).
 */
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { SlideQuality } from "@lowcast/shared";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "";

export const supabase: SupabaseClient | null =
  SUPABASE_URL && SUPABASE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_KEY)
    : null;

export function isSupabaseConfigured(): boolean {
  return supabase !== null;
}

/**
 * Backs up compressed WebP slides to Supabase Storage ('slides' bucket) asynchronously.
 * Safe no-op if unauthenticated (e.g. local demo mode) or Storage policy restricts access.
 */
export async function uploadSlideBackup(
  roomCode: string,
  slideIndex: number,
  quality: SlideQuality,
  webpBytes: Uint8Array,
): Promise<void> {
  if (!supabase) return;
  try {
    const { data } = await supabase.auth.getSession();
    if (!data.session) return;

    const qualityTag = quality === SlideQuality.PREVIEW ? "preview" : "full";
    const path = `${roomCode}/slide-${slideIndex}-${qualityTag}.webp`;
    await supabase.storage
      .from("slides")
      .upload(path, webpBytes as unknown as BlobPart, {
        contentType: "image/webp",
        upsert: true,
      });
  } catch {
    // Non-fatal: real-time slide streaming continues via binary WebSocket
  }
}
