/**
 * IndexedDB storage manager for LowCast Teacher Workspace.
 * Persists loaded slides and active slide index across page reloads
 * so that refreshing the browser never loses presentation state.
 */
import { SlidePage } from './slides.js';
import { ActiveStroke } from './ink.js';

const DB_NAME = 'lowcast_teacher_db';
const DB_VERSION = 1;
const STORE_NAME = 'lecture_state';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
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
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(session, 'active_session');
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch (err) {
    console.warn('[Storage] Failed to save session:', err);
  }
}

/**
 * Retrieves previously saved presentation session from IndexedDB.
 */
export async function loadSession(): Promise<StoredSession | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get('active_session');
    return await new Promise<StoredSession | null>((res, rej) => {
      req.onsuccess = () => res((req.result as StoredSession) || null);
      req.onerror = () => rej(req.error);
    });
  } catch (err) {
    console.warn('[Storage] Failed to load session:', err);
    return null;
  }
}

/**
 * Deletes saved session from IndexedDB when lecture is reset.
 */
export async function clearSession(): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete('active_session');
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch (err) {
    console.warn('[Storage] Failed to clear session:', err);
  }
}
