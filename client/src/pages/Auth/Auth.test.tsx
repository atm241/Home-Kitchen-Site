import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Auth from './Auth';

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  login: vi.fn(),
  signup: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  authApi: { config: mocks.config },
  errorMessage: (_: unknown, fallback: string) => fallback,
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    login: mocks.login,
    signup: mocks.signup,
  }),
}));

describe('Auth cloud signup note', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hides the cloud note in self_hosted mode', async () => {
    mocks.config.mockResolvedValue({
      data: { signupCodeRequired: false, deploymentMode: 'self_hosted' },
    });

    render(
      <MemoryRouter>
        <Auth />
      </MemoryRouter>
    );

    await waitFor(() => expect(mocks.config).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Sign Up' }));

    expect(screen.queryByText(/Hosted by Simmer/)).not.toBeInTheDocument();
  });

  it('shows the cloud note on Sign Up for a new household in cloud mode and hides it when joining', async () => {
    mocks.config.mockResolvedValue({
      data: {
        signupCodeRequired: false,
        deploymentMode: 'cloud',
        cloudPriceLabel: '$6/month',
      },
    });

    render(
      <MemoryRouter>
        <Auth />
      </MemoryRouter>
    );

    await waitFor(() => expect(mocks.config).toHaveBeenCalledTimes(1));
    // Hidden on Log In tab
    expect(screen.queryByText(/Hosted by Simmer/)).not.toBeInTheDocument();

    // Shown on Sign Up tab for a new household
    fireEvent.click(screen.getByRole('button', { name: 'Sign Up' }));
    expect(
      screen.getByText(
        'Hosted by Simmer · 14-day free trial, then $6/month per household · Zero ads · Export & self-host anytime.'
      )
    ).toBeInTheDocument();

    // Hidden when joining an existing household via invite code
    fireEvent.click(screen.getByLabelText(/Joining an existing household/i));
    expect(screen.queryByText(/Hosted by Simmer/)).not.toBeInTheDocument();
  });
});
