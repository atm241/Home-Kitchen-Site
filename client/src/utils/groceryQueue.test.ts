import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPending, forgetPending, pendingCount, queueCheck, readPending, withPending } from './groceryQueue';

const noSignal = () => new AxiosError('Network Error', 'ERR_NETWORK');
const httpError = (status: number) =>
  new AxiosError('Request failed', 'ERR_BAD_RESPONSE', undefined, undefined, {
    status, statusText: '', data: {}, headers: {}, config: { headers: new AxiosHeaders() },
  });

describe('grocery check-off queue', () => {
  beforeEach(() => forgetPending());

  it('keeps the latest tap per item and shows it over the server copy', () => {
    queueCheck(1, true);
    queueCheck(2, true);
    queueCheck(1, false);
    expect(readPending()).toEqual({ 1: false, 2: true });
    const items = [{ id: 1, is_purchased: true }, { id: 2, is_purchased: false }, { id: 3, is_purchased: false }];
    expect(withPending(items)).toEqual([
      { id: 1, is_purchased: false }, { id: 2, is_purchased: true }, { id: 3, is_purchased: false },
    ]);
  });

  it('sends everything and empties the queue', async () => {
    queueCheck(1, true);
    queueCheck(2, false);
    const send = vi.fn().mockResolvedValue({});
    expect(await flushPending(send)).toEqual({ sent: 2, dropped: 0, offline: false });
    expect(send.mock.calls).toEqual([[1, true], [2, false]]);
    expect(pendingCount()).toBe(0);
  });

  it('keeps what it could not send when there is no signal', async () => {
    queueCheck(1, true);
    queueCheck(2, true);
    const send = vi.fn().mockResolvedValueOnce({}).mockRejectedValue(noSignal());
    expect(await flushPending(send)).toEqual({ sent: 1, dropped: 0, offline: true });
    expect(readPending()).toEqual({ 2: true });
  });

  it('drops check-offs for items that are gone, but retries server errors', async () => {
    queueCheck(1, true);
    queueCheck(2, true);
    const send = vi.fn().mockRejectedValueOnce(httpError(404)).mockRejectedValueOnce(httpError(502));
    expect(await flushPending(send)).toEqual({ sent: 0, dropped: 1, offline: true });
    expect(readPending()).toEqual({ 2: true });
  });

  it('does not lose a tap made while a flush is running', async () => {
    queueCheck(1, true);
    let release!: () => void;
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { release = r; }))
      .mockResolvedValue({});
    const first = flushPending(send);
    queueCheck(1, false); // tapped again before the first send finished
    const second = flushPending(send);
    release();
    expect(await first).toBe(await second);
    expect(send.mock.calls).toEqual([[1, true], [1, false]]);
    expect(pendingCount()).toBe(0);
  });
});
