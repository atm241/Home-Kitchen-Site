// Stripe billing integration for Simmer Cloud using zero external SDKs
// (Node built-in crypto for webhook HMAC verification + axios for Stripe REST).
import crypto from 'crypto';
import axios from 'axios';
import pool from '../config/database';
import { isCloudMode } from '../config/deployment';

export type SubscriptionPlan = 'trial' | 'cloud' | 'free' | 'past_due' | 'canceled';

export interface SubscriptionStatus {
  plan: SubscriptionPlan;
  status: string;
  active: boolean;
  trial_ends_at: string | null;
  days_left_in_trial: number | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
}

export interface StripeEvent {
  id?: string;
  type: string;
  data?: {
    object?: Record<string, any>;
  };
}

const WEBHOOK_TOLERANCE_SECONDS = 300;

function stripeApiBase(): string {
  return (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');
}

export function isBillingConfigured(): boolean {
  return Boolean((process.env.STRIPE_SECRET_KEY || '').trim() && (process.env.STRIPE_PRICE_ID || '').trim());
}

/**
 * Verify Stripe's `stripe-signature` HMAC-SHA256 header against raw request bytes.
 * Checks timestamp freshness (within 300s) and compares every `v1` digest using
 * constant-time comparison.
 */
export function verifyStripeWebhookSignature(
  rawBody: Buffer,
  sigHeader: string | undefined,
  secret: string,
  nowSec?: number
): boolean {
  if (!sigHeader || !secret || !Buffer.isBuffer(rawBody)) return false;

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of sigHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(val)) return false;
      timestamp = Number(val);
    } else if (key === 'v1' && val) {
      signatures.push(val.toLowerCase());
    }
  }

  if (timestamp === null || !Number.isFinite(timestamp) || signatures.length === 0) {
    return false;
  }

  const now = nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > WEBHOOK_TOLERANCE_SECONDS) {
    return false;
  }

  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expected = crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');

  for (const sig of signatures) {
    const sigBuf = Buffer.from(sig, 'utf8');
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

export async function createCheckoutSession(params: {
  householdId: number;
  email?: string | null;
  customerId?: string | null;
  successUrl: string;
  cancelUrl: string;
}): Promise<{ url: string; id: string }> {
  const secretKey = (process.env.STRIPE_SECRET_KEY || '').trim();
  const priceId = (process.env.STRIPE_PRICE_ID || '').trim();
  if (!secretKey || !priceId) {
    throw new Error('Stripe billing is not configured');
  }

  const form = new URLSearchParams();
  form.set('mode', 'subscription');
  form.set('line_items[0][price]', priceId);
  form.set('line_items[0][quantity]', '1');
  form.set('success_url', params.successUrl);
  form.set('cancel_url', params.cancelUrl);
  form.set('client_reference_id', String(params.householdId));
  form.set('metadata[household_id]', String(params.householdId));
  form.set('subscription_data[metadata][household_id]', String(params.householdId));
  if (params.customerId) {
    form.set('customer', params.customerId);
  } else if (params.email) {
    form.set('customer_email', params.email);
  }

  const res = await axios.post(`${stripeApiBase()}/v1/checkout/sessions`, form.toString(), {
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    timeout: 15000,
  });

  return {
    url: String(res.data.url),
    id: String(res.data.id),
  };
}

export async function createPortalSession(params: {
  customerId: string;
  returnUrl: string;
}): Promise<{ url: string }> {
  const secretKey = (process.env.STRIPE_SECRET_KEY || '').trim();
  if (!secretKey) {
    throw new Error('Stripe billing is not configured');
  }

  const form = new URLSearchParams();
  form.set('customer', params.customerId);
  form.set('return_url', params.returnUrl);

  const res = await axios.post(`${stripeApiBase()}/v1/billing_portal/sessions`, form.toString(), {
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    timeout: 15000,
  });

  return { url: String(res.data.url) };
}

export async function getStripeCustomerId(householdId: number): Promise<string | null> {
  const result = await pool.query(
    'SELECT stripe_customer_id FROM household_subscriptions WHERE household_id = $1',
    [householdId]
  );
  return result.rows[0]?.stripe_customer_id ?? null;
}

export async function getHouseholdSubscriptionStatus(householdId: number): Promise<SubscriptionStatus> {
  if (!isCloudMode()) {
    return {
      plan: 'free',
      status: 'self_hosted',
      active: true,
      trial_ends_at: null,
      days_left_in_trial: null,
      current_period_end: null,
      cancel_at_period_end: false,
    };
  }

  const result = await pool.query(
    `SELECT plan, status, trial_ends_at, current_period_end, cancel_at_period_end
     FROM household_subscriptions
     WHERE household_id = $1`,
    [householdId]
  );

  if (result.rows.length === 0) {
    return {
      plan: 'trial',
      status: 'expired',
      active: false,
      trial_ends_at: null,
      days_left_in_trial: 0,
      current_period_end: null,
      cancel_at_period_end: false,
    };
  }

  const row = result.rows[0];
  const plan = row.plan as SubscriptionPlan;
  const nowMs = Date.now();
  const trialEnds = row.trial_ends_at ? new Date(row.trial_ends_at) : null;
  const trialActive = trialEnds !== null && trialEnds.getTime() > nowMs;
  const daysLeft = trialEnds !== null
    ? Math.max(0, Math.ceil((trialEnds.getTime() - nowMs) / (24 * 60 * 60 * 1000)))
    : null;
  const currentPeriodEnd = row.current_period_end ? new Date(row.current_period_end) : null;

  const active =
    (plan === 'cloud' && (row.status === 'active' || row.status === 'trialing')) ||
    (plan === 'trial' && trialActive) ||
    plan === 'free';

  const effectiveStatus = plan === 'trial' && !trialActive && row.status === 'trialing'
    ? 'expired'
    : String(row.status);

  return {
    plan,
    status: effectiveStatus,
    active,
    trial_ends_at: trialEnds ? trialEnds.toISOString() : null,
    days_left_in_trial: daysLeft,
    current_period_end: currentPeriodEnd ? currentPeriodEnd.toISOString() : null,
    cancel_at_period_end: Boolean(row.cancel_at_period_end),
  };
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function extractId(field: unknown): string | null {
  if (typeof field === 'string' && field.trim()) return field.trim();
  if (field && typeof field === 'object' && typeof (field as any).id === 'string') {
    return (field as any).id.trim() || null;
  }
  return null;
}

function unixToDate(val: unknown): Date | null {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return new Date(val * 1000);
  }
  return null;
}

async function resolveHouseholdId(
  obj: Record<string, any>,
  customerId: string | null,
  subscriptionId: string | null
): Promise<number | null> {
  const fromMeta =
    parsePositiveInt(obj.metadata?.household_id) ??
    parsePositiveInt(obj.client_reference_id) ??
    parsePositiveInt(obj.subscription_details?.metadata?.household_id) ??
    parsePositiveInt(obj.parent?.subscription_details?.metadata?.household_id);
  if (fromMeta) return fromMeta;

  if (subscriptionId) {
    const bySub = await pool.query(
      'SELECT household_id FROM household_subscriptions WHERE stripe_subscription_id = $1 LIMIT 1',
      [subscriptionId]
    );
    if (bySub.rows.length > 0) return bySub.rows[0].household_id;
  }

  if (customerId) {
    const byCust = await pool.query(
      'SELECT household_id FROM household_subscriptions WHERE stripe_customer_id = $1 LIMIT 1',
      [customerId]
    );
    if (byCust.rows.length > 0) return byCust.rows[0].household_id;
  }

  return null;
}

function planForStripeStatus(stripeStatus: string): SubscriptionPlan {
  switch (stripeStatus) {
    case 'active':
    case 'trialing':
      return 'cloud';
    case 'past_due':
    case 'unpaid':
    case 'incomplete':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
    case 'paused':
      return 'canceled';
    default:
      return 'cloud';
  }
}

export async function applyStripeEvent(event: StripeEvent): Promise<{ handled: boolean; householdId?: number }> {
  const obj = event?.data?.object;
  if (!obj || typeof obj !== 'object') return { handled: false };

  const type = event.type;
  const customerId = extractId(obj.customer);
  const subscriptionId =
    type.startsWith('customer.subscription.') ? extractId(obj.id) : extractId(obj.subscription);

  if (
    type !== 'checkout.session.completed' &&
    type !== 'customer.subscription.created' &&
    type !== 'customer.subscription.updated' &&
    type !== 'customer.subscription.deleted' &&
    type !== 'invoice.payment_failed'
  ) {
    return { handled: false };
  }

  const householdId = await resolveHouseholdId(obj, customerId, subscriptionId);
  if (!householdId) return { handled: false };

  const exists = await pool.query('SELECT 1 FROM households WHERE id = $1', [householdId]);
  if (exists.rows.length === 0) return { handled: false };

  if (type === 'checkout.session.completed') {
    await pool.query(
      `INSERT INTO household_subscriptions (
         household_id, plan, status, stripe_customer_id, stripe_subscription_id, cancel_at_period_end, updated_at
       ) VALUES ($1, 'cloud', 'active', $2, $3, FALSE, CURRENT_TIMESTAMP)
       ON CONFLICT (household_id) DO UPDATE SET
         plan = 'cloud',
         status = 'active',
         stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, household_subscriptions.stripe_customer_id),
         stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, household_subscriptions.stripe_subscription_id),
         cancel_at_period_end = FALSE,
         updated_at = CURRENT_TIMESTAMP`,
      [householdId, customerId, subscriptionId]
    );
    return { handled: true, householdId };
  }

  if (type === 'customer.subscription.created' || type === 'customer.subscription.updated') {
    const stripeStatus = typeof obj.status === 'string' && obj.status ? obj.status : 'active';
    const plan = planForStripeStatus(stripeStatus);
    const currentPeriodEnd =
      unixToDate(obj.current_period_end) ?? unixToDate(obj.items?.data?.[0]?.current_period_end);
    const trialEndsAt = unixToDate(obj.trial_end);
    const cancelAtPeriodEnd = Boolean(obj.cancel_at_period_end);

    await pool.query(
      `INSERT INTO household_subscriptions (
         household_id, plan, status, stripe_customer_id, stripe_subscription_id,
         trial_ends_at, current_period_end, cancel_at_period_end, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
       ON CONFLICT (household_id) DO UPDATE SET
         plan = EXCLUDED.plan,
         status = EXCLUDED.status,
         stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, household_subscriptions.stripe_customer_id),
         stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, household_subscriptions.stripe_subscription_id),
         trial_ends_at = COALESCE(EXCLUDED.trial_ends_at, household_subscriptions.trial_ends_at),
         current_period_end = COALESCE(EXCLUDED.current_period_end, household_subscriptions.current_period_end),
         cancel_at_period_end = EXCLUDED.cancel_at_period_end,
         updated_at = CURRENT_TIMESTAMP`,
      [householdId, plan, stripeStatus, customerId, subscriptionId, trialEndsAt, currentPeriodEnd, cancelAtPeriodEnd]
    );
    return { handled: true, householdId };
  }

  if (type === 'customer.subscription.deleted') {
    const currentPeriodEnd = unixToDate(obj.current_period_end);
    await pool.query(
      `INSERT INTO household_subscriptions (
         household_id, plan, status, stripe_customer_id, stripe_subscription_id,
         current_period_end, cancel_at_period_end, updated_at
       ) VALUES ($1, 'canceled', 'canceled', $2, $3, $4, FALSE, CURRENT_TIMESTAMP)
       ON CONFLICT (household_id) DO UPDATE SET
         plan = 'canceled',
         status = 'canceled',
         stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, household_subscriptions.stripe_customer_id),
         stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, household_subscriptions.stripe_subscription_id),
         current_period_end = COALESCE(EXCLUDED.current_period_end, household_subscriptions.current_period_end),
         cancel_at_period_end = FALSE,
         updated_at = CURRENT_TIMESTAMP`,
      [householdId, customerId, subscriptionId, currentPeriodEnd]
    );
    return { handled: true, householdId };
  }

  // invoice.payment_failed
  await pool.query(
    `INSERT INTO household_subscriptions (
       household_id, plan, status, stripe_customer_id, stripe_subscription_id, updated_at
     ) VALUES ($1, 'past_due', 'past_due', $2, $3, CURRENT_TIMESTAMP)
     ON CONFLICT (household_id) DO UPDATE SET
       plan = 'past_due',
       status = 'past_due',
       stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, household_subscriptions.stripe_customer_id),
       stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, household_subscriptions.stripe_subscription_id),
       updated_at = CURRENT_TIMESTAMP`,
    [householdId, customerId, subscriptionId]
  );
  return { handled: true, householdId };
}
