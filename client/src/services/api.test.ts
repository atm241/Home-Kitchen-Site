import { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api, { getToken, setToken } from './api';

// Answers every request with the given status instead of touching the network.
const respondWith = (status: number) => async (config: InternalAxiosRequestConfig) => {
  const response = { status, statusText: '', data: {}, headers: {}, config };
  throw new AxiosError('failed', String(status), config, null, response);
};

describe('a 401 from the server', () => {
  const deleteCache = vi.fn(() => Promise.resolve(true));

  beforeEach(() => {
    vi.stubGlobal('caches', { delete: deleteCache });
    // Stand-in for window.location so the redirect to /login can be seen.
    vi.stubGlobal('location', { href: '/grocery' });
    deleteCache.mockClear();
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('signs out and drops the offline copy of the account data', async () => {
    setToken('expired');
    await expect(api.get('/grocery', { adapter: respondWith(401) })).rejects.toThrow();
    expect(getToken()).toBeNull();
    expect(deleteCache).toHaveBeenCalledWith('api-fallback');
    expect(window.location.href).toBe('/login');
  });

  it('leaves the cache alone for other errors', async () => {
    setToken('valid');
    await expect(api.get('/grocery', { adapter: respondWith(500) })).rejects.toThrow();
    expect(getToken()).toBe('valid');
    expect(deleteCache).not.toHaveBeenCalled();
  });
});
