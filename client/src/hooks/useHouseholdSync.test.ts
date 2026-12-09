import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearToken, setToken, type SyncTopic } from '../services/api';
import { RECONNECT_DELAYS_MS, useHouseholdSync } from './useHouseholdSync';

const mocks = vi.hoisted(() => ({ ticket: vi.fn() }));

vi.mock('../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/api')>();
  return { ...actual, eventsApi: { ticket: mocks.ticket } };
});

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  onerror: ((this: EventSource, ev: Event) => unknown) | null = null;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, data?: unknown) {
    const event = new MessageEvent(type, {
      data: typeof data === 'string' ? data : JSON.stringify(data ?? {}),
    });
    this.listeners.get(type)?.forEach((fn) => fn(event));
  }

  fail() {
    this.onerror?.call(this as unknown as EventSource, new Event('error'));
  }

  close() {
    this.closed = true;
  }
}

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('useHouseholdSync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    localStorage.clear();
    setToken('auth-token');
    mocks.ticket.mockReset();
    mocks.ticket.mockResolvedValue({ data: { ticket: 'tkt+1/abc' } });
  });

  afterEach(() => {
    clearToken();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('fetches a ticket, opens EventSource, filters topics, and cleans up on unmount', async () => {
    const onSync = vi.fn();
    const { unmount } = renderHook(() => useHouseholdSync(['grocery'], onSync));

    await flushMicrotasks();

    expect(mocks.ticket).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0];
    expect(es.url).toBe('/api/events?ticket=tkt%2B1%2Fabc');

    es.emit('connected', { ok: true });
    expect(onSync).not.toHaveBeenCalled();

    // Non-matching topic and malformed JSON are ignored.
    es.emit('sync', { topic: 'pantry', ts: 1 });
    es.emit('sync', 'not-json');
    expect(onSync).not.toHaveBeenCalled();

    // Matching topic invokes onSync.
    es.emit('sync', { topic: 'grocery', ts: 2 });
    expect(onSync).toHaveBeenCalledTimes(1);
    expect(onSync).toHaveBeenCalledWith('grocery');

    unmount();
    expect(es.closed).toBe(true);
  });

  it('no-ops when EventSource is unavailable or user is signed out', async () => {
    const onSync = vi.fn();

    clearToken();
    const { unmount: unmountSignedOut } = renderHook(() => useHouseholdSync(['grocery'], onSync));
    await flushMicrotasks();
    expect(mocks.ticket).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(0);
    unmountSignedOut();

    setToken('auth-token');
    vi.stubGlobal('EventSource', undefined);
    const { unmount: unmountNoEs } = renderHook(() => useHouseholdSync(['grocery'], onSync));
    await flushMicrotasks();
    expect(mocks.ticket).not.toHaveBeenCalled();
    unmountNoEs();
  });

  it('reconnects with backoff on error, syncs after reconnecting, and reconnects immediately on online', async () => {
    const onSync = vi.fn();
    mocks.ticket
      .mockResolvedValueOnce({ data: { ticket: 'first' } })
      .mockResolvedValueOnce({ data: { ticket: 'second' } })
      .mockResolvedValueOnce({ data: { ticket: 'third' } });

    const topics: SyncTopic[] = ['pantry', 'leftovers'];
    const { unmount } = renderHook(() => useHouseholdSync(topics, onSync));
    await flushMicrotasks();

    const firstEs = FakeEventSource.instances[0];
    firstEs.emit('connected', { ok: true });

    // Simulate drop -> closes stream and waits RECONNECT_DELAYS_MS[0] before fetching a fresh ticket.
    firstEs.fail();
    expect(firstEs.closed).toBe(true);
    expect(mocks.ticket).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
    });
    expect(mocks.ticket).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.instances).toHaveLength(2);
    const secondEs = FakeEventSource.instances[1];
    expect(secondEs.url).toBe('/api/events?ticket=second');

    // Reconnecting refreshes every subscribed topic once so missed updates are picked up.
    secondEs.emit('connected', { ok: true });
    expect(onSync).toHaveBeenCalledWith('pantry');
    expect(onSync).toHaveBeenCalledWith('leftovers');

    // Another drop, then immediate reconnect when browser fires online.
    secondEs.fail();
    expect(secondEs.closed).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.ticket).toHaveBeenCalledTimes(3);
    expect(FakeEventSource.instances).toHaveLength(3);
    expect(FakeEventSource.instances[2].url).toBe('/api/events?ticket=third');

    unmount();
    expect(FakeEventSource.instances[2].closed).toBe(true);
  });
});
