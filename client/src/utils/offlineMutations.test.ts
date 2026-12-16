import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flushPendingAdds,
  forgetPendingAdds,
  isPendingItem,
  listPendingAdds,
  pendingAddCount,
  queueGroceryAdd,
  removePendingAdd,
} from './offlineMutations';

const noSignal = () => new AxiosError('Network Error', 'ERR_NETWORK');
const httpError = (status: number) =>
  new AxiosError('Request failed', 'ERR_BAD_RESPONSE', undefined, undefined, {
    status,
    statusText: '',
    data: {},
    headers: {},
    config: { headers: new AxiosHeaders() },
  });

describe('offline grocery add queue', () => {
  beforeEach(() => {
    localStorage.clear();
    forgetPendingAdds();
  });

  it('queues adds with distinct negative temp IDs and filters optimistic items by week', () => {
    const milk = queueGroceryAdd({ ingredient_name: 'Milk', quantity: 1, unit: 'gallon', week_start_date: '2026-12-06' });
    const eggs = queueGroceryAdd({ ingredient_name: 'Eggs', quantity: 12, unit: 'unit', week_start_date: '2026-12-06' });
    const oats = queueGroceryAdd({ ingredient_name: 'Oats', quantity: 1, unit: 'pound', week_start_date: '2026-12-13' });

    expect(isPendingItem(milk)).toBe(true);
    expect(isPendingItem(eggs)).toBe(true);
    expect(milk.id).toBeLessThan(0);
    expect(eggs.id).not.toBe(milk.id);
    expect(pendingAddCount()).toBe(3);

    const thisWeek = listPendingAdds('2026-12-06');
    expect(thisWeek.map((i) => i.ingredient_name)).toEqual(['Milk', 'Eggs']);
    expect(listPendingAdds('2026-12-13').map((i) => i.ingredient_name)).toEqual(['Oats']);
    expect(oats.is_purchased).toBe(false);
  });

  it('removes a single unsent add by tempId', () => {
    const milk = queueGroceryAdd({ ingredient_name: 'Milk', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' });
    queueGroceryAdd({ ingredient_name: 'Bread', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' });

    removePendingAdd(milk.id);

    expect(pendingAddCount()).toBe(1);
    expect(listPendingAdds('2026-12-06').map((i) => i.ingredient_name)).toEqual(['Bread']);
  });

  it('flushes queued adds in order and empties the queue on success', async () => {
    const first = { ingredient_name: 'Milk', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' };
    const second = { ingredient_name: 'Bread', quantity: 2, unit: 'unit', week_start_date: '2026-12-06' };
    queueGroceryAdd(first);
    queueGroceryAdd(second);

    const send = vi.fn().mockResolvedValue({});
    expect(await flushPendingAdds(send)).toEqual({ sent: 2, dropped: 0, offline: false });
    expect(send.mock.calls).toEqual([[first], [second]]);
    expect(pendingAddCount()).toBe(0);
  });

  it('keeps unsent adds when offline or encountering a network error', async () => {
    queueGroceryAdd({ ingredient_name: 'Milk', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' });
    queueGroceryAdd({ ingredient_name: 'Bread', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' });

    const send = vi.fn().mockResolvedValueOnce({}).mockRejectedValue(noSignal());
    expect(await flushPendingAdds(send)).toEqual({ sent: 1, dropped: 0, offline: true });
    expect(listPendingAdds('2026-12-06').map((i) => i.ingredient_name)).toEqual(['Bread']);
  });

  it('drops adds rejected with 4xx, but keeps adds that fail with 5xx', async () => {
    queueGroceryAdd({ ingredient_name: 'Bad', quantity: 0, unit: 'unit', week_start_date: '2026-12-06' });
    queueGroceryAdd({ ingredient_name: 'RetryMe', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' });

    const send = vi.fn().mockRejectedValueOnce(httpError(400)).mockRejectedValueOnce(httpError(503));
    expect(await flushPendingAdds(send)).toEqual({ sent: 0, dropped: 1, offline: true });
    expect(listPendingAdds('2026-12-06').map((i) => i.ingredient_name)).toEqual(['RetryMe']);
  });

  it('runs a follow-up pass without double-sending when a flush is triggered mid-flight', async () => {
    const first = { ingredient_name: 'Milk', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' };
    const second = { ingredient_name: 'Cheese', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' };
    queueGroceryAdd(first);

    let release!: () => void;
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }))
      .mockResolvedValue({});

    const firstFlush = flushPendingAdds(send);
    queueGroceryAdd(second);
    const secondFlush = flushPendingAdds(send);

    release();
    expect(await firstFlush).toBe(await secondFlush);
    expect(send.mock.calls).toEqual([[first], [second]]);
    expect(pendingAddCount()).toBe(0);
  });

  it('clears all queued adds on forgetPendingAdds', () => {
    queueGroceryAdd({ ingredient_name: 'Milk', quantity: 1, unit: 'unit', week_start_date: '2026-12-06' });
    expect(pendingAddCount()).toBe(1);

    forgetPendingAdds();

    expect(pendingAddCount()).toBe(0);
    expect(listPendingAdds('2026-12-06')).toEqual([]);
  });
});
