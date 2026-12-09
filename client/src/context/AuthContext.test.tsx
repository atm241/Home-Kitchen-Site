import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './AuthContext';
import { getToken, setToken } from '../services/api';
import { queueCheck, pendingCount } from '../utils/groceryQueue';

const mocks = vi.hoisted(() => ({ me: vi.fn() }));

vi.mock('../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/api')>();
  return { ...actual, authApi: { me: mocks.me } };
});

let logout: () => void = () => {};
const Probe = () => {
  const auth = useAuth();
  logout = auth.logout;
  return <span>{auth.loading ? 'loading' : auth.user?.name ?? 'signed out'}</span>;
};

describe('logout', () => {
  const deleteCache = vi.fn(() => Promise.resolve(true));

  beforeEach(() => {
    vi.stubGlobal('caches', { delete: deleteCache });
    deleteCache.mockClear();
    localStorage.clear();
    mocks.me.mockResolvedValue({
      data: { user: { id: 1, email: 'a@example.com', name: 'Alex' }, household: { id: 1, name: 'Home', inviteCode: 'X' } },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('forgets the token, unsent check-offs and the offline API cache', async () => {
    setToken('token');
    queueCheck(7, true);
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByText('Alex')).toBeInTheDocument());

    act(() => logout());

    expect(screen.getByText('signed out')).toBeInTheDocument();
    expect(getToken()).toBeNull();
    expect(pendingCount()).toBe(0);
    expect(deleteCache).toHaveBeenCalledWith('api-fallback');
  });

  it('still logs out where Cache Storage is unavailable', async () => {
    vi.stubGlobal('caches', undefined);
    setToken('token');
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByText('Alex')).toBeInTheDocument());

    act(() => logout());

    expect(screen.getByText('signed out')).toBeInTheDocument();
    expect(getToken()).toBeNull();
  });
});
