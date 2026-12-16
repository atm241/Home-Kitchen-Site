import express, { Request, Response } from 'express';
import pool from '../config/database';
import { getDeploymentMode, isCloudMode, cloudPriceLabel } from '../config/deployment';
import { getAiUsageSummary } from '../services/aiQuota';
import {
  isBillingConfigured,
  verifyStripeWebhookSignature,
  createCheckoutSession,
  createPortalSession,
  getHouseholdSubscriptionStatus,
  getStripeCustomerId,
  applyStripeEvent,
  StripeEvent,
} from '../services/stripeService';

const router = express.Router();

function resolveSafeOrigin(req: Request): string {
  const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const reqOrigin = (req.header('origin') || '').trim().replace(/\/+$/, '');
  if (reqOrigin && allowedOrigins.includes(reqOrigin)) {
    return reqOrigin;
  }
  return allowedOrigins[0] || 'http://localhost:3000';
}

/**
 * Mounted BEFORE express.json() in app.ts with `express.raw({ type: 'application/json' })`
 * so Stripe's HMAC signature is checked over the untouched wire bytes.
 */
export async function stripeWebhookHandler(req: Request, res: Response): Promise<void> {
  const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    res.status(503).json({ error: 'Stripe webhook secret is not configured' });
    return;
  }

  if (!Buffer.isBuffer(req.body)) {
    res.status(400).json({ error: 'Raw JSON body is required' });
    return;
  }

  const sig = req.header('stripe-signature');
  if (!verifyStripeWebhookSignature(req.body, sig, webhookSecret)) {
    res.status(400).json({ error: 'Invalid Stripe webhook signature' });
    return;
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(req.body.toString('utf8'));
  } catch {
    res.status(400).json({ error: 'Invalid webhook JSON payload' });
    return;
  }

  try {
    await applyStripeEvent(event);
    res.json({ received: true });
  } catch (error) {
    console.error('Error processing Stripe webhook:', error);
    res.status(500).json({ error: 'Failed to process Stripe webhook' });
  }
}

router.get('/status', async (req: Request, res: Response) => {
  try {
    const [subscription, aiLimits] = await Promise.all([
      getHouseholdSubscriptionStatus(req.householdId!),
      getAiUsageSummary(req.householdId!),
    ]);

    res.json({
      deployment_mode: getDeploymentMode(),
      billing_configured: isBillingConfigured(),
      price_label: cloudPriceLabel(),
      subscription,
      ai_limits: aiLimits,
    });
  } catch (error) {
    console.error('Error fetching billing status:', error);
    res.status(500).json({ error: 'Failed to fetch billing status' });
  }
});

router.post('/checkout', async (req: Request, res: Response) => {
  try {
    if (!isCloudMode()) {
      return res.status(400).json({ error: 'Billing is only available in Simmer Cloud mode' });
    }
    if (!isBillingConfigured()) {
      return res.status(503).json({ error: 'Stripe billing is not configured on this server' });
    }

    const origin = resolveSafeOrigin(req);
    const [userRes, customerId] = await Promise.all([
      pool.query('SELECT email FROM users WHERE id = $1', [req.userId]),
      getStripeCustomerId(req.householdId!),
    ]);
    const email: string | null = userRes.rows[0]?.email ?? null;

    const session = await createCheckoutSession({
      householdId: req.householdId!,
      email,
      customerId,
      successUrl: `${origin}/?billing=success`,
      cancelUrl: `${origin}/?billing=canceled`,
    });

    res.json({ url: session.url });
  } catch (error) {
    console.error('Error creating Stripe checkout session:', error);
    res.status(500).json({ error: 'Failed to start checkout session' });
  }
});

router.post('/portal', async (req: Request, res: Response) => {
  try {
    if (!isCloudMode()) {
      return res.status(400).json({ error: 'Billing is only available in Simmer Cloud mode' });
    }
    if (!isBillingConfigured()) {
      return res.status(503).json({ error: 'Stripe billing is not configured on this server' });
    }

    const customerId = await getStripeCustomerId(req.householdId!);
    if (!customerId) {
      return res.status(400).json({ error: 'No billing account found for this household yet' });
    }

    const origin = resolveSafeOrigin(req);
    const session = await createPortalSession({
      customerId,
      returnUrl: `${origin}/`,
    });

    res.json({ url: session.url });
  } catch (error) {
    console.error('Error creating Stripe portal session:', error);
    res.status(500).json({ error: 'Failed to open billing portal' });
  }
});

export default router;
