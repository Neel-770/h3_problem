/**
 * IndexedDB storage manager for LowCast Teacher Workspace.
 * Persists loaded slides and active slide index across page reloads
 * so that refreshing the browser never loses presentation state.
 */
import { SlidePage } from "./slides.js";
import { ActiveStroke } from "./ink.js";

const DB_NAME = "lowcast_teacher_db";
const DB_VERSION = 6;
const STORE_NAME = "lecture_state";
const STUDENT_SLIDE_STORE = "student_slides";

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error("IndexedDB open timed out"));
    }, 1500);

    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      } else if (event.oldVersion < 6) {
        req.transaction?.objectStore(STORE_NAME).clear();
      }
      if (!db.objectStoreNames.contains(STUDENT_SLIDE_STORE)) {
        db.createObjectStore(STUDENT_SLIDE_STORE);
      } else if (event.oldVersion < 6) {
        req.transaction?.objectStore(STUDENT_SLIDE_STORE).clear();
      }
    };
    req.onsuccess = () => {
      window.clearTimeout(timer);
      const db = req.result;
      db.onversionchange = () => {
        db.close();
      };
      resolve(db);
    };
    req.onblocked = () => {
      window.clearTimeout(timer);
      reject(new Error("IndexedDB upgrade blocked by another tab"));
    };
    req.onerror = () => {
      window.clearTimeout(timer);
      reject(req.error);
    };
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
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(session, "active_session");
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } catch (err) {
    console.warn("[Storage] Failed to save session:", err);
  } finally {
    db?.close();
  }
}

/**
 * Retrieves previously saved presentation session from IndexedDB.
 */
export async function loadSession(): Promise<StoredSession | null> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get("active_session");
    return await new Promise<StoredSession | null>((res, rej) => {
      req.onsuccess = () => res((req.result as StoredSession) || null);
      req.onerror = () => rej(req.error);
    });
  } catch (err) {
    console.warn("[Storage] Failed to load session:", err);
    return null;
  } finally {
    db?.close();
  }
}

/**
 * Deletes saved session from IndexedDB when lecture is reset.
 */
export async function clearSession(): Promise<void> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete("active_session");
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } catch (err) {
    console.warn("[Storage] Failed to clear session:", err);
  } finally {
    db?.close();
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
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    const tx = db.transaction(STUDENT_SLIDE_STORE, "readwrite");
    const key = `${roomCode}:${slideIndex}:${quality}`;
    tx.objectStore(STUDENT_SLIDE_STORE).put(
      { roomCode, slideIndex, quality, webpBytes },
      key,
    );
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } catch {
    // Non-fatal
  } finally {
    db?.close();
  }
}

export async function loadStudentSlides(
  roomCode: string,
): Promise<CachedSlideRecord[]> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    const tx = db.transaction(STUDENT_SLIDE_STORE, "readonly");
    const req = tx.objectStore(STUDENT_SLIDE_STORE).getAll();
    const all = await new Promise<CachedSlideRecord[]>((res, rej) => {
      req.onsuccess = () => res((req.result as CachedSlideRecord[]) || []);
      req.onerror = () => rej(req.error);
    });
    return all.filter((item) => item.roomCode === roomCode);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export async function clearStudentSlides(roomCode: string): Promise<void> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    const tx = db.transaction(STUDENT_SLIDE_STORE, "readwrite");
    const store = tx.objectStore(STUDENT_SLIDE_STORE);
    const req = store.getAllKeys();
    await new Promise<void>((res, rej) => {
      req.onsuccess = () => {
        for (const k of req.result) {
          if (typeof k === "string" && k.startsWith(`${roomCode}:`)) {
            store.delete(k);
          }
        }
      };
      req.onerror = () => rej(req.error);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } catch {
    // Non-fatal
  } finally {
    db?.close();
  }
}
