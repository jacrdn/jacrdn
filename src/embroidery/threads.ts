// Brother thread palette: loading and nearest-thread matching (CIEDE2000).
import { ciede2000, hexToLab, type Lab } from "./color";

export interface Thread {
  catalog: string;
  name: string;
  hex: string;
  brand?: string;
  pec_index?: number;
  lab: Lab;
}

let threadsPromise: Promise<Thread[]> | null = null;
let threadsCache: Thread[] = [];

export function loadThreads(): Promise<Thread[]> {
  if (!threadsPromise) {
    threadsPromise = fetch("/embroidery/brother-threads.json")
      .then((r) => {
        if (!r.ok) throw new Error(`threads ${r.status}`);
        return r.json();
      })
      .then((d: { threads: Omit<Thread, "lab">[] }) => {
        threadsCache = d.threads.map((t) => ({ ...t, lab: hexToLab(t.hex) }));
        return threadsCache;
      })
      .catch((e) => {
        threadsPromise = null;
        throw e;
      });
  }
  return threadsPromise;
}

export function getThreads(): Thread[] {
  return threadsCache;
}

export function threadByCatalog(catalog: string): Thread | undefined {
  return threadsCache.find((t) => t.catalog === catalog);
}

/** Threads sorted by CIEDE2000 distance to a Lab color (nearest first). */
export function rankThreads(lab: Lab, threads: Thread[] = threadsCache): { thread: Thread; de: number }[] {
  return threads
    .map((thread) => ({ thread, de: ciede2000(lab, thread.lab) }))
    .sort((a, b) => a.de - b.de);
}

export function nearestThread(lab: Lab, threads: Thread[] = threadsCache): Thread {
  let best = threads[0];
  let bestD = Infinity;
  for (const t of threads) {
    const d = ciede2000(lab, t.lab);
    if (d < bestD) {
      bestD = d;
      best = t;
    }
  }
  return best;
}

export function threadLabel(t: { catalog: string; name: string }): string {
  return `Brother #${t.catalog} ${t.name}`;
}
