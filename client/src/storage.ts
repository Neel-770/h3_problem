/**
 * IndexedDB storage manager for LowCast Teacher Workspace.
 * Persists loaded slides and active slide index across page reloads
 * so that refreshing the browser never loses presentation state.
 */
import { SlidePage } from "./slides.js";
import { ActiveStroke } from "./ink.js";

const DB_NAME = "lowcast_teacher_db";
const DB_VERSION = 3;
const STORE_NAME = "lecture_state";
const STUDENT_SLIDE_STORE = "student_slides";

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      } else if (event.oldVersion < 3) {
        req.transaction?.objectStore(STORE_NAME).clear();
      }
      if (!db.objectStoreNames.contains(STUDENT_SLIDE_STORE)) {
        db.createObjectStore(STUDENT_SLIDE_STORE);
      } else if (event.oldVersion < 3) {
        req.transaction?.objectStore(STUDENT_SLIDE_STORE).clear();
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export interface StoredSession {
  slides: SlidePage[];
  currentSlideIndex: number;
  slideStrokes?: [number, ActiveStroke[]][];
}

/**
 * Saves presentation slides and stroke state to IndexedDB.
 */
export async function saveSession(session: StoredSession): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(session, "active_session");
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch (err) {
    console.warn("[Storage] Failed to save session:", err);
  }
}

/**
 * Retrieves previously saved presentation session from IndexedDB.
 */
export async function loadSession(): Promise<StoredSession | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get("active_session");
    return await new Promise<StoredSession | null>((res, rej) => {
      req.onsuccess = () => res((req.result as StoredSession) || null);
      req.onerror = () => rej(req.error);
    });
  } catch (err) {
    console.warn("[Storage] Failed to load session:", err);
    return null;
  }
}

/**
 * Deletes saved session from IndexedDB when lecture is reset.
 */
export async function clearSession(): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete("active_session");
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch (err) {
    console.warn("[Storage] Failed to clear session:", err);
  }
}

export interface CachedSlideRecord {
  roomCode: string;
  slideIndex: number;
  quality: number;
  webpBytes: Uint8Array;
}

export async function saveStudentSlide(
  roomCode: string,
  slideIndex: number,
  quality: number,
  webpBytes: Uint8Array,
): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STUDENT_SLIDE_STORE, "readwrite");
    const key = `${roomCode}:${slideIndex}:${quality}`;
    tx.objectStore(STUDENT_SLIDE_STORE).put(
      { roomCode, slideIndex, quality, webpBytes },
      key,
    );
  } catch {
    // Non-fatal
  }
}

export async function loadStudentSlides(
  roomCode: string,
): Promise<CachedSlideRecord[]> {
  try {
    const db = await openDB();
    const tx = db.transaction(STUDENT_SLIDE_STORE, "readonly");
    const req = tx.objectStore(STUDENT_SLIDE_STORE).getAll();
    const all = await new Promise<CachedSlideRecord[]>((res, rej) => {
      req.onsuccess = () => res((req.result as CachedSlideRecord[]) || []);
      req.onerror = () => rej(req.error);
    });
    return all.filter((item) => item.roomCode === roomCode);
  } catch {
    return [];
  }
}

export async function clearStudentSlides(roomCode: string): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STUDENT_SLIDE_STORE, "readwrite");
    const store = tx.objectStore(STUDENT_SLIDE_STORE);
    const req = store.getAllKeys();
    req.onsuccess = () => {
      for (const k of req.result) {
        if (typeof k === "string" && k.startsWith(`${roomCode}:`)) {
          store.delete(k);
        }
      }
    };
  } catch {
    // Non-fatal
  }
}
