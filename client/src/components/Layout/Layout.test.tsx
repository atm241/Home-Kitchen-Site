import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Layout from './Layout';

const mocks = vi.hoisted(() => ({ config: vi.fn() }));

vi.mock('../../services/api', () => ({
  authApi: { config: mocks.config },
  errorMessage: () => 'error',
  setToken: vi.fn(),
}));
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, name: 'Pat Cook', email: 'pat@example.test' },
    household: { id: 1, name: 'Home', inviteCode: 'ABC123' },
    logout: vi.fn(),
    refreshHousehold: vi.fn(),
  }),
}));
vi.mock('../Account/AccountDialog', () => ({ default: () => null }));

const openMenu = async () => {
  render(<MemoryRouter><Layout><p>page</p></Layout></MemoryRouter>);
  await waitFor(() => expect(mocks.config).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: 'Account' }));
};

describe('Support Simmer link', () => {
  beforeEach(() => vi.clearAllMocks());

  it('opens the support page in a new tab', async () => {
    mocks.config.mockResolvedValue({ data: { signupCodeRequired: false, supportUrl: 'https://ko-fi.com/example' } });
    await openMenu();
    const link = await screen.findByRole('link', { name: /Support Simmer/ });
    expect(link).toHaveAttribute('href', 'https://ko-fi.com/example');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('is left out when the server hides it', async () => {
    mocks.config.mockResolvedValue({ data: { signupCodeRequired: false } });
    await openMenu();
    expect(screen.getByText('Log out')).toBeInTheDocument();
    expect(screen.queryByText(/Support Simmer/)).not.toBeInTheDocument();
  });
});
