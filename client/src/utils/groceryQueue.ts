// Check-offs made on the grocery list while the phone has no signal.
//
// The service worker already serves the last copy of the list offline, but
// ticking an item off is a write and needs the server. So a check-off is saved
// here first (in localStorage, so it survives the app being closed in the
// store), shown straight away, and sent when the server can be reached.
//
// A check-off sets an item to checked or unchecked (it isn't a toggle), so
// sending one late or twice is harmless.
import axios from 'axios';

const STORAGE_KEY = 'simmer_pending_grocery_checks';

/** Item id → the checked state still to be sent. */
export type PendingChecks = Record<string, boolean>;

export function readPending(): PendingChecks {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writePending(pending: PendingChecks) {
  if (Object.keys(pending).length === 0) localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
}

export function queueCheck(id: number, isPurchased: boolean) {
  writePending({ ...readPending(), [id]: isPurchased });
}

/** Forgets a sent check-off, unless the item has been tapped again since. */
function settle(id: string, sent: boolean) {
  const pending = readPending();
  if (pending[id] === sent) {
    delete pending[id];
    writePending(pending);
  }
}

export function forgetPending() {
  localStorage.removeItem(STORAGE_KEY);
}

export const pendingCount = () => Object.keys(readPending()).length;

/** Shows check-offs that haven't reached the server yet on top of what it sent. */
export function withPending<T extends { id: number; is_purchased: boolean }>(items: T[]): T[] {
  const pending = readPending();
  if (Object.keys(pending).length === 0) return items;
  return items.map((item) =>
    String(item.id) in pending ? { ...item, is_purchased: pending[item.id] } : item
  );
}

/** True when the request never got an answer (no signal, server down). */
export const isNetworkError = (error: unknown) => axios.isAxiosError(error) && !error.response;

export interface FlushResult {
  /** Check-offs the server took. */
  sent: number;
  /** Check-offs the server refused (the item was removed meanwhile). */
  dropped: number;
  /** The server couldn't be reached; what's left stays saved. */
  offline: boolean;
}

type Send = (id: number, isPurchased: boolean) => Promise<unknown>;

async function flushOnce(send: Send): Promise<FlushResult> {
  const result: FlushResult = { sent: 0, dropped: 0, offline: false };
  for (const [id, value] of Object.entries(readPending())) {
    try {
      await send(Number(id), value);
      result.sent++;
      settle(id, value);
    } catch (error) {
      if (isNetworkError(error)) {
        result.offline = true;
        break;
      }
      const status = axios.isAxiosError(error) ? error.response?.status ?? 0 : 0;
      if (status >= 400 && status < 500) {
        // Removed from the list by someone else, or not ours: nothing to retry.
        result.dropped++;
        settle(id, value);
      } else {
        // The server had a problem; keep it and try again on the next sync.
        result.offline = true;
        break;
      }
    }
  }
  return result;
}

let running: Promise<FlushResult> | null = null;
let again = false;

/**
 * Sends every saved check-off, oldest first. Only one flush runs at a time; a
 * call made while one is running makes it go round again, so a tap during a
 * flush is never left behind.
 */
export function flushPending(send: Send): Promise<FlushResult> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    const total: FlushResult = { sent: 0, dropped: 0, offline: false };
    do {
      again = false;
      const r = await flushOnce(send);
      total.sent += r.sent;
      total.dropped += r.dropped;
      total.offline = r.offline;
    } while (again && !total.offline);
    return total;
  })().finally(() => {
    running = null;
  });
  return running;
}
