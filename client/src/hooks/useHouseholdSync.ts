import { useEffect, useRef } from 'react';
import { eventsApi, getToken, type SyncTopic } from '../services/api';

/** Waits between reconnect attempts; the last one repeats. */
export const RECONNECT_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];

/**
 * Calls `onSync` when someone else in the household changes one of `topics`
 * (another phone checks off a grocery item, say), so the page can refresh
 * straight away instead of waiting for its next poll.
 *
 * The server stream is opened with a one-time ticket, so each reconnect asks
 * for a new one. Dropped connections retry with backoff, and right away when
 * the signal comes back. After a reconnect `onSync` runs once for every topic,
 * because changes made while disconnected were never announced.
 *
 * Does nothing where EventSource is missing (tests, old browsers) or nobody is
 * signed in; pages keep their own polling as the fallback.
 */
export function useHouseholdSync(topics: SyncTopic[], onSync: (topic: SyncTopic) => void) {
  const onSyncRef = useRef(onSync);
  useEffect(() => {
    onSyncRef.current = onSync;
  });

  // A fresh array literal each render shouldn't reconnect.
  const topicKey = Array.from(new Set(topics)).sort().join(',');

  useEffect(() => {
    if (typeof EventSource === 'undefined' || !getToken()) return;
    const wanted = new Set(topicKey.split(',').filter(Boolean) as SyncTopic[]);

    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let everConnected = false;
    let connecting = false;
    let stopped = false;

    const close = () => {
      source?.close();
      source = null;
    };

    const clearTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };

    const scheduleReconnect = () => {
      if (stopped || timer !== undefined) return;
      const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
      attempt++;
      timer = setTimeout(() => {
        timer = undefined;
        void connect();
      }, delay);
    };

    const connect = async () => {
      if (stopped || connecting) return;
      // Signed out in another tab: there's nothing to listen for any more.
      if (!getToken()) return;
      connecting = true;
      close();
      try {
        const { data } = await eventsApi.ticket();
        if (stopped) return;
        const es = new EventSource(`/api/events?ticket=${encodeURIComponent(data.ticket)}`);
        source = es;
        es.addEventListener('connected', () => {
          attempt = 0;
          if (everConnected) wanted.forEach((topic) => onSyncRef.current(topic));
          everConnected = true;
        });
        es.addEventListener('sync', (event) => {
          try {
            const { topic } = JSON.parse((event as MessageEvent<string>).data) as { topic?: SyncTopic };
            if (topic && wanted.has(topic)) onSyncRef.current(topic);
          } catch {
            // A malformed message; ignore it.
          }
        });
        // The ticket was single-use, so EventSource's own retry would be
        // refused. Close it and start over with a new ticket.
        es.onerror = () => {
          if (source !== es) return;
          close();
          scheduleReconnect();
        };
      } catch {
        scheduleReconnect();
      } finally {
        connecting = false;
      }
    };

    const onOnline = () => {
      clearTimer();
      attempt = 0;
      if (!source) void connect();
    };

    window.addEventListener('online', onOnline);
    void connect();

    return () => {
      stopped = true;
      clearTimer();
      close();
      window.removeEventListener('online', onOnline);
    };
  }, [topicKey]);
}
