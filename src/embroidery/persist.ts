// Autosave to IndexedDB (idb-keyval). The image is stored as PNG bytes (ArrayBuffer,
// which Safari stores more reliably than Blob); everything else is plain JSON.
import { createStore, del, get, set, type UseStore } from "idb-keyval";

const KEY = "project-v1";
let store: UseStore | null = null;

function db(): UseStore {
  if (!store) store = createStore("embroidery-studio", "projects");
  return store;
}

export interface SavedProject {
  savedAt: number;
  imageVersion: number;
  image?: ArrayBuffer;
  state: Record<string, unknown>;
}

export async function loadProject(): Promise<SavedProject | undefined> {
  try {
    return await get<SavedProject>(KEY, db());
  } catch {
    return undefined;
  }
}

export async function saveProject(p: SavedProject): Promise<void> {
  try {
    await set(KEY, p, db());
  } catch {
    /* private mode or quota: autosave is best effort */
  }
}

export async function clearProject(): Promise<void> {
  try {
    await del(KEY, db());
  } catch {
    /* ignore */
  }
}
