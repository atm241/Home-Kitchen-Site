// Live household sync.
//
// When one person changes the grocery list, pantry, meal plan or leftovers,
// everyone else in the household who has the app open is told which part
// changed, so their screen can refetch it. Clients listen over Server-Sent
// Events (routes/events.ts); this module keeps the listeners and the
// one-time tickets they connect with.
//
// Everything is in memory: there is a single server process, and a client
// that misses an event while reconnecting simply refetches on reconnect.
import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';

export type SyncTopic = 'grocery' | 'pantry' | 'meals' | 'leftovers';

export interface SyncEvent {
  topic: SyncTopic;
  ts: number;
  actorUserId?: number;
}

export type SyncListener = (event: SyncEvent) => void;

const listeners = new Map<number, Set<SyncListener>>();

/** Start receiving a household's sync events. Returns the unsubscribe function. */
export function onHouseholdSync(householdId: number, listener: SyncListener): () => void {
  let set = listeners.get(householdId);
  if (!set) listeners.set(householdId, (set = new Set()));
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0 && listeners.get(householdId) === set) listeners.delete(householdId);
  };
}

/** Tell every open client in the household that `topic` changed. */
export function emitHouseholdSync(householdId: number, topic: SyncTopic, actorUserId?: number): void {
  const set = listeners.get(householdId);
  if (!set) return;
  const event: SyncEvent = { topic, ts: Date.now(), actorUserId };
  for (const listener of [...set]) {
    try {
      listener(event);
    } catch (error) {
      console.warn('Household sync listener failed:', (error as Error).message);
    }
  }
}

/**
 * Router middleware: after any successful (2xx) non-GET request, emit the
 * topic(s) for it. The topic function may return null for requests that
 * don't change anything shared (e.g. parsing a receipt photo).
 */
export function syncOnSuccess(
  topics: SyncTopic | SyncTopic[] | ((req: Request) => SyncTopic | SyncTopic[] | null)
) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    // Resolve now: req.path is relative to the router only while inside it.
    const resolved = typeof topics === 'function' ? topics(req) : topics;
    if (resolved) {
      res.on('finish', () => {
        if (res.statusCode < 200 || res.statusCode >= 300 || !req.householdId) return;
        for (const topic of Array.isArray(resolved) ? resolved : [resolved]) {
          emitHouseholdSync(req.householdId, topic, req.userId);
        }
      });
    }
    next();
  };
}

// ---------------------------------------------------------------------------
// One-time connection tickets.
//
// EventSource can't send an Authorization header, and a JWT in a URL ends up
// in proxy and browser logs. So the client trades its login for a ticket
// (POST /api/events/ticket) and opens the stream with that instead. A ticket
// works once, within a minute.
// ---------------------------------------------------------------------------

const TICKET_TTL_MS = 60 * 1000;

interface Ticket {
  userId: number;
  householdId: number;
  expiresAt: number;
}

const tickets = new Map<string, Ticket>();

function pruneTickets(now: number) {
  for (const [key, ticket] of tickets) {
    if (ticket.expiresAt <= now) tickets.delete(key);
  }
}

export function issueEventTicket(userId: number, householdId: number): string {
  const now = Date.now();
  pruneTickets(now);
  const ticket = crypto.randomBytes(24).toString('base64url');
  tickets.set(ticket, { userId, householdId, expiresAt: now + TICKET_TTL_MS });
  return ticket;
}

/** The ticket's owner, or null if it is unknown, used or expired. Single use. */
export function consumeEventTicket(ticket: unknown): { userId: number; householdId: number } | null {
  if (typeof ticket !== 'string' || !ticket) return null;
  const found = tickets.get(ticket);
  if (!found) return null;
  tickets.delete(ticket);
  if (found.expiresAt <= Date.now()) return null;
  return { userId: found.userId, householdId: found.householdId };
}
