import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BillingStatus } from '../../services/api';
import CloudPlanSection from './CloudPlanSection';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  createCheckout: vi.fn(),
  createPortal: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  billingApi: {
    status: mocks.status,
    createCheckout: mocks.createCheckout,
    createPortal: mocks.createPortal,
  },
  errorMessage: (_: unknown, fallback: string) => fallback,
}));

const baseStatus = (overrides: Partial<BillingStatus> = {}): BillingStatus => ({
  deployment_mode: 'cloud',
  billing_configured: true,
  price_label: '$6/month',
  subscription: {
    plan: 'trial',
    status: 'trialing',
    active: true,
    trial_ends_at: '2026-12-22T00:00:00Z',
    days_left_in_trial: 12,
    current_period_end: null,
    cancel_at_period_end: false,
  },
  ai_limits: {
    video: { used: 1, limit: 5 },
    photo: { used: 2, limit: 10 },
    receipt: { used: 0, limit: 10 },
  },
  ...overrides,
});

describe('CloudPlanSection', () => {
  const originalLocation = window.location;
  let assignMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    assignMock = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign: assignMock },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  });

  it('renders nothing when deployment_mode is self_hosted', async () => {
    mocks.status.mockResolvedValue({
      data: baseStatus({ deployment_mode: 'self_hosted' }),
    });

    const { container } = render(<CloudPlanSection />);
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when billing status request fails', async () => {
    mocks.status.mockRejectedValue(new Error('404'));

    const { container } = render(<CloudPlanSection />);
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
  });

  it('renders trial status, AI usage counts, and opens checkout on Subscribe click', async () => {
    mocks.status.mockResolvedValue({ data: baseStatus() });
    mocks.createCheckout.mockResolvedValue({
      data: { url: 'https://checkout.stripe.com/c/pay/test_session' },
    });

    render(<CloudPlanSection />);

    expect(await screen.findByText('Hosting & Plan')).toBeInTheDocument();
    expect(screen.getByText('Free trial · 12 days left')).toBeInTheDocument();
    expect(screen.getByText('Video: 1/5')).toBeInTheDocument();
    expect(screen.getByText('Photo: 2/10')).toBeInTheDocument();
    expect(screen.getByText('Receipt: 0/10')).toBeInTheDocument();
    expect(
      screen.getByText(
        "No ads, ever. Your household's recipes stay yours — export anytime to self-host for free."
      )
    ).toBeInTheDocument();

    const subscribeButton = screen.getByRole('button', {
      name: /Subscribe — \$6\/month \(Ad-free\)/,
    });
    fireEvent.click(subscribeButton);

    await waitFor(() => expect(mocks.createCheckout).toHaveBeenCalledTimes(1));
    expect(assignMock).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/test_session');
  });

  it('renders active Simmer Cloud status and opens portal on Manage subscription click', async () => {
    mocks.status.mockResolvedValue({
      data: baseStatus({
        subscription: {
          plan: 'cloud',
          status: 'active',
          active: true,
          trial_ends_at: null,
          days_left_in_trial: null,
          current_period_end: '2027-01-15T00:00:00Z',
          cancel_at_period_end: false,
        },
      }),
    });
    mocks.createPortal.mockResolvedValue({
      data: { url: 'https://billing.stripe.com/p/session/test_portal' },
    });

    render(<CloudPlanSection />);

    expect(await screen.findByText('Simmer Cloud · Ad-free')).toBeInTheDocument();
    expect(screen.getByText(/Renews on/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Manage subscription/ }));

    await waitFor(() => expect(mocks.createPortal).toHaveBeenCalledTimes(1));
    expect(assignMock).toHaveBeenCalledWith('https://billing.stripe.com/p/session/test_portal');
  });

  it('shows Ends on date when active cloud plan is set to cancel at period end', async () => {
    mocks.status.mockResolvedValue({
      data: baseStatus({
        subscription: {
          plan: 'cloud',
          status: 'active',
          active: true,
          trial_ends_at: null,
          days_left_in_trial: null,
          current_period_end: '2027-01-15T00:00:00Z',
          cancel_at_period_end: true,
        },
      }),
    });

    render(<CloudPlanSection />);

    expect(await screen.findByText('Simmer Cloud · Ad-free')).toBeInTheDocument();
    expect(screen.getByText(/Ends on/)).toBeInTheDocument();
  });

  it('renders expired trial state with zero-lock-in export note when active is false', async () => {
    mocks.status.mockResolvedValue({
      data: baseStatus({
        subscription: {
          plan: 'trial',
          status: 'expired',
          active: false,
          trial_ends_at: '2026-12-01T00:00:00Z',
          days_left_in_trial: 0,
          current_period_end: null,
          cancel_at_period_end: false,
        },
      }),
    });

    render(<CloudPlanSection />);

    expect(await screen.findByText('Trial ended')).toBeInTheDocument();
    expect(
      screen.getByText(
        "No ads, ever. Your household's recipes stay yours — export anytime to self-host for free."
      )
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Subscribe — \$6\/month \(Ad-free\)/ })
    ).toBeInTheDocument();
  });

  it('renders payment issue badge and Manage subscription button for past_due', async () => {
    mocks.status.mockResolvedValue({
      data: baseStatus({
        subscription: {
          plan: 'past_due',
          status: 'past_due',
          active: false,
          trial_ends_at: null,
          days_left_in_trial: null,
          current_period_end: null,
          cancel_at_period_end: false,
        },
      }),
    });

    render(<CloudPlanSection />);

    expect(await screen.findByText('Payment issue')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Manage subscription/ })).toBeInTheDocument();
  });
});
