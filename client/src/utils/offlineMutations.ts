// Items added to the grocery list while the phone has no signal.
//
// Like check-offs (groceryQueue.ts), an add is saved here first, in
// localStorage so it survives the app being closed in the store, shown on the
// list straight away under a negative temporary id, and sent once the server
// can be reached. Unlike a check-off, an add is not idempotent: each one is
// removed from the queue as soon as the server has taken it, so it's sent once.
import axios from 'axios';
import type { GroceryItem } from '../types';
import { isNetworkError, type FlushResult } from './groceryQueue';

const STORAGE_KEY = 'simmer_pending_grocery_adds';

export interface GroceryAddInput {
  ingredient_name: string;
  quantity: number;
  unit: string;
  week_start_date: string;
}

export interface PendingAdd extends GroceryAddInput {
  /** Negative, so it can never collide with a real item id. */
  tempId: number;
}

function readAdds(): PendingAdd[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(raw)
      ? raw.filter((a): a is PendingAdd => a && typeof a.tempId === 'number' && typeof a.ingredient_name === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeAdds(adds: PendingAdd[]) {
  if (adds.length === 0) localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, JSON.stringify(adds));
}

/** True for the stand-in items shown while an add waits for signal. */
export const isPendingItem = (item: { id: number }) => item.id < 0;

const toItem = (add: PendingAdd): GroceryItem => ({
  id: add.tempId,
  ingredient_id: add.tempId,
  ingredient_name: add.ingredient_name,
  quantity: add.quantity,
  unit: add.unit,
  is_purchased: false,
  week_start_date: add.week_start_date,
});

/** Saves an add for later and returns the item to show in its place meanwhile. */
export function queueGroceryAdd(input: GroceryAddInput): GroceryItem {
  const adds = readAdds();
  const lowest = adds.reduce((min, a) => Math.min(min, a.tempId), 0);
  const add: PendingAdd = { ...input, tempId: Math.min(-Date.now(), lowest - 1) };
  writeAdds([...adds, add]);
  return toItem(add);
}

/** The unsent adds for one week's list, as list items. */
export const listPendingAdds = (weekStartDate: string): GroceryItem[] =>
  readAdds().filter((a) => a.week_start_date === weekStartDate).map(toItem);

export const pendingAddCount = () => readAdds().length;

/** Drops an unsent add (removed from the list before it ever reached the server). */
export function removePendingAdd(tempId: number) {
  writeAdds(readAdds().filter((a) => a.tempId !== tempId));
}

export function forgetPendingAdds() {
  localStorage.removeItem(STORAGE_KEY);
}

type Send = (data: GroceryAddInput) => Promise<unknown>;

async function flushOnce(send: Send): Promise<FlushResult> {
  const result: FlushResult = { sent: 0, dropped: 0, offline: false };
  for (const add of readAdds()) {
    // Removed from the list while an earlier add was being sent.
    if (!readAdds().some((a) => a.tempId === add.tempId)) continue;
    const { tempId, ...data } = add;
    try {
      await send(data);
      result.sent++;
      removePendingAdd(tempId);
    } catch (error) {
      if (isNetworkError(error)) {
        result.offline = true;
        break;
      }
      const status = axios.isAxiosError(error) ? error.response?.status ?? 0 : 0;
      if (status >= 400 && status < 500) {
        // The server won't ever take this one; retrying can't help.
        result.dropped++;
        removePendingAdd(tempId);
      } else {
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
 * Sends every saved add, oldest first. Only one flush runs at a time, so an
 * add is never sent twice; a call made during a flush makes it go round again.
 */
export function flushPendingAdds(send: Send): Promise<FlushResult> {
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
