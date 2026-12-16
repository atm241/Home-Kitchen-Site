// Simmer Cloud mode, Stripe billing webhooks, AI quota gating, and S3/R2 SigV4 signing.
import crypto from 'crypto';
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { DEFAULT_SUPPORT_URL } from '../src/config/deployment';
import pool from '../src/config/database';
import { reserveAiCall } from '../src/services/aiQuota';
import { verifyStripeWebhookSignature } from '../src/services/stripeService';
import { buildSigV4Headers } from '../src/services/storageAdapter';
import { app, signUp, createRecipe } from './helpers';

function signStripePayload(payload: string, secret: string, timestampSec = Math.floor(Date.now() / 1000)): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${payload}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

afterEach(() => {
  process.env.DEPLOYMENT_MODE = 'self_hosted';
  process.env.CLOUD_PRICE_LABEL = '';
  process.env.CLOUD_TRIAL_DAYS = '';
  process.env.STRIPE_SECRET_KEY = '';
  process.env.STRIPE_PRICE_ID = '';
  process.env.STRIPE_WEBHOOK_SECRET = '';
});

describe('self-hosted mode (default)', () => {
  it('stays completely free and active with zero paywalls', async () => {
    const configRes = await request(app).get('/api/auth/config');
    expect(configRes.status).toBe(200);
    expect(configRes.body).toEqual({
      signupCodeRequired: false,
      deploymentMode: 'self_hosted',
      supportUrl: DEFAULT_SUPPORT_URL,
    });

    const user = await signUp();
    const statusRes = await user.api.get('/api/billing/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      deployment_mode: 'self_hosted',
      billing_configured: false,
      price_label: '$6/month',
      subscription: {
        plan: 'free',
        status: 'self_hosted',
        active: true,
        trial_ends_at: null,
        days_left_in_trial: null,
        current_period_end: null,
        cancel_at_period_end: false,
      },
      ai_limits: {
        video: { used: 0, limit: 25 },
        photo: { used: 0, limit: 20 },
        receipt: { used: 0, limit: 30 },
      },
    });

    // Checkout is refused in self-hosted mode.
    const checkoutRes = await user.api.post('/api/billing/checkout');
    expect(checkoutRes.status).toBe(400);

    // No subscription row is created and AI reservation works freely.
    const subRow = await pool.query('SELECT * FROM household_subscriptions WHERE household_id = $1', [user.householdId]);
    expect(subRow.rows).toHaveLength(0);
    await expect(reserveAiCall(user.householdId, 'video')).resolves.toBeUndefined();
  });
});

describe('Simmer Cloud mode', () => {
  it('creates a 14-day trial on signup, reports usage, and gates only AI when trial expires', async () => {
    process.env.DEPLOYMENT_MODE = 'cloud';
    process.env.CLOUD_PRICE_LABEL = '$6/month';

    const configRes = await request(app).get('/api/auth/config');
    expect(configRes.status).toBe(200);
    expect(configRes.body).toEqual({
      signupCodeRequired: false,
      deploymentMode: 'cloud',
      cloudPriceLabel: '$6/month',
    });

    const user = await signUp();
    await createRecipe(user, 'Cloud Pasta');

    // During active trial, AI calls work and increment usage counts.
    await expect(reserveAiCall(user.householdId, 'video')).resolves.toBeUndefined();
    await expect(reserveAiCall(user.householdId, 'photo')).resolves.toBeUndefined();

    const statusRes = await user.api.get('/api/billing/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.deployment_mode).toBe('cloud');
    expect(statusRes.body.billing_configured).toBe(false);
    expect(statusRes.body.subscription).toMatchObject({
      plan: 'trial',
      status: 'trialing',
      active: true,
      cancel_at_period_end: false,
    });
    expect(statusRes.body.subscription.trial_ends_at).toBeTruthy();
    expect(statusRes.body.subscription.days_left_in_trial).toBeGreaterThanOrEqual(13);
    expect(statusRes.body.subscription.days_left_in_trial).toBeLessThanOrEqual(15);
    expect(statusRes.body.ai_limits).toEqual({
      video: { used: 1, limit: 25 },
      photo: { used: 1, limit: 20 },
      receipt: { used: 0, limit: 30 },
    });

    // Without Stripe keys, checkout returns 503.
    const checkoutUnconfigured = await user.api.post('/api/billing/checkout');
    expect(checkoutUnconfigured.status).toBe(503);

    // Expire the trial.
    await pool.query(
      `UPDATE household_subscriptions
       SET trial_ends_at = CURRENT_TIMESTAMP - INTERVAL '1 hour'
       WHERE household_id = $1`,
      [user.householdId]
    );

    const expiredStatus = await user.api.get('/api/billing/status');
    expect(expiredStatus.status).toBe(200);
    expect(expiredStatus.body.subscription.active).toBe(false);
    expect(expiredStatus.body.subscription.days_left_in_trial).toBe(0);

    // AI calls are blocked with 402.
    await expect(reserveAiCall(user.householdId, 'video')).rejects.toMatchObject({
      status: 402,
      message: expect.stringMatching(/trial has ended.*Hosting & Plan.*export/i),
    });

    const parsePhotoRes = await user.api
      .post('/api/recipes/parse-photo')
      .send({ image: 'aGVsbG8=', mediaType: 'image/png' });
    expect(parsePhotoRes.status).toBe(402);
    expect(parsePhotoRes.body.error).toMatch(/trial has ended/i);

    // Core recipes & full data export remain 100% accessible!
    const recipesRes = await user.api.get('/api/recipes');
    expect(recipesRes.status).toBe(200);
    expect(recipesRes.body.map((r: { name: string }) => r.name)).toContain('Cloud Pasta');

    const newRecipeRes = await user.api.post('/api/recipes').send({ name: 'Still Editable Soup', servings: 4 });
    expect(newRecipeRes.status).toBe(201);

    const exportRes = await user.api.get('/api/account/export');
    expect(exportRes.status).toBe(200);
    expect(exportRes.body.recipes.map((r: { name: string }) => r.name)).toEqual(
      expect.arrayContaining(['Cloud Pasta', 'Still Editable Soup'])
    );
  });
});

describe('Stripe webhook signature verification & lifecycle transitions', () => {
  const SECRET = 'whsec_test_simmer_cloud_secret_123';

  it('verifies valid HMAC signatures and rejects tampered bodies, expired timestamps, and wrong secrets', () => {
    const raw = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' }), 'utf8');
    const now = 1760000000;
    const validHeader = signStripePayload(raw.toString('utf8'), SECRET, now);

    expect(verifyStripeWebhookSignature(raw, validHeader, SECRET, now)).toBe(true);
    expect(verifyStripeWebhookSignature(raw, validHeader, SECRET, now + 299)).toBe(true);

    // Tampered body
    const tampered = Buffer.from(raw.toString('utf8').replace('evt_1', 'evt_2'), 'utf8');
    expect(verifyStripeWebhookSignature(tampered, validHeader, SECRET, now)).toBe(false);

    // Expired timestamp (> 300s)
    expect(verifyStripeWebhookSignature(raw, validHeader, SECRET, now + 301)).toBe(false);
    expect(verifyStripeWebhookSignature(raw, validHeader, SECRET, now - 301)).toBe(false);

    // Wrong secret
    expect(verifyStripeWebhookSignature(raw, validHeader, 'whsec_wrong_secret', now)).toBe(false);

    // Missing / malformed header
    expect(verifyStripeWebhookSignature(raw, undefined, SECRET, now)).toBe(false);
    expect(verifyStripeWebhookSignature(raw, 't=abc,v1=deadbeef', SECRET, now)).toBe(false);
  });

  it('processes checkout.session.completed, invoice.payment_failed, subscription.updated, and subscription.deleted', async () => {
    process.env.DEPLOYMENT_MODE = 'cloud';
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;

    const user = await signUp();
    // Expire trial first so we can prove checkout re-activates AI calls.
    await pool.query(
      `UPDATE household_subscriptions SET trial_ends_at = CURRENT_TIMESTAMP - INTERVAL '2 days' WHERE household_id = $1`,
      [user.householdId]
    );
    await expect(reserveAiCall(user.householdId, 'receipt')).rejects.toMatchObject({ status: 402 });

    const sendWebhook = async (event: object, sigOverride?: string) => {
      const payload = JSON.stringify(event);
      const sig = sigOverride ?? signStripePayload(payload, SECRET);
      return request(app)
        .post('/api/billing/webhook')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', sig)
        .send(payload);
    };

    // Invalid signature is rejected with 400.
    const badRes = await sendWebhook({ id: 'evt_bad', type: 'checkout.session.completed' }, 't=123,v1=0000');
    expect(badRes.status).toBe(400);

    // 1. checkout.session.completed -> plan: 'cloud', status: 'active'
    const checkoutRes = await sendWebhook({
      id: 'evt_checkout',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_123',
          client_reference_id: String(user.householdId),
          customer: 'cus_test_123',
          subscription: 'sub_test_123',
          metadata: { household_id: String(user.householdId) },
        },
      },
    });
    expect(checkoutRes.status).toBe(200);
    expect(checkoutRes.body).toEqual({ received: true });

    let billing = await user.api.get('/api/billing/status');
    expect(billing.body.subscription).toMatchObject({
      plan: 'cloud',
      status: 'active',
      active: true,
      cancel_at_period_end: false,
    });
    await expect(reserveAiCall(user.householdId, 'receipt')).resolves.toBeUndefined();

    // 2. invoice.payment_failed -> plan: 'past_due', status: 'past_due', active: false
    const failedRes = await sendWebhook({
      id: 'evt_inv_failed',
      type: 'invoice.payment_failed',
      data: {
        object: {
          id: 'in_test_123',
          customer: 'cus_test_123',
          subscription: 'sub_test_123',
        },
      },
    });
    expect(failedRes.status).toBe(200);

    billing = await user.api.get('/api/billing/status');
    expect(billing.body.subscription).toMatchObject({
      plan: 'past_due',
      status: 'past_due',
      active: false,
    });
    await expect(reserveAiCall(user.householdId, 'receipt')).rejects.toMatchObject({ status: 402 });

    // 3. customer.subscription.updated -> back to active with cancel_at_period_end
    const periodEndSec = Math.floor(Date.now() / 1000) + 15 * 86400;
    const updatedRes = await sendWebhook({
      id: 'evt_sub_updated',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_test_123',
          customer: 'cus_test_123',
          status: 'active',
          current_period_end: periodEndSec,
          cancel_at_period_end: true,
          metadata: { household_id: String(user.householdId) },
        },
      },
    });
    expect(updatedRes.status).toBe(200);

    billing = await user.api.get('/api/billing/status');
    expect(billing.body.subscription).toMatchObject({
      plan: 'cloud',
      status: 'active',
      active: true,
      cancel_at_period_end: true,
    });
    expect(billing.body.subscription.current_period_end).toBe(new Date(periodEndSec * 1000).toISOString());

    // 4. customer.subscription.deleted -> plan: 'canceled', status: 'canceled', active: false
    const deletedRes = await sendWebhook({
      id: 'evt_sub_deleted',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_test_123',
          customer: 'cus_test_123',
          status: 'canceled',
          metadata: { household_id: String(user.householdId) },
        },
      },
    });
    expect(deletedRes.status).toBe(200);

    billing = await user.api.get('/api/billing/status');
    expect(billing.body.subscription).toMatchObject({
      plan: 'canceled',
      status: 'canceled',
      active: false,
      cancel_at_period_end: false,
    });
  });
});

describe('AWS SigV4 storage signing helper', () => {
  it('produces deterministic, well-formed Authorization and x-amz-content-sha256 headers', () => {
    const body = Buffer.from('fake-png-bytes', 'utf8');
    const fixedDate = new Date('2026-12-08T15:30:45.000Z');
    const params = {
      method: 'PUT' as const,
      url: 'https://abc123.r2.cloudflarestorage.com/simmer-uploads/uploads/recipe-1.png',
      region: 'auto',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      body,
      contentType: 'image/png',
      now: fixedDate,
    };

    const h1 = buildSigV4Headers(params);
    const h2 = buildSigV4Headers(params);

    expect(h1).toEqual(h2);
    expect(h1['x-amz-date']).toBe('20261208T153045Z');
    expect(h1['x-amz-content-sha256']).toBe(crypto.createHash('sha256').update(body).digest('hex'));
    expect(h1['Content-Type']).toBe('image/png');
    expect(h1.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261208\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
    );

    // Changing payload or method alters the signature.
    const hDiffBody = buildSigV4Headers({ ...params, body: Buffer.from('other-bytes', 'utf8') });
    expect(hDiffBody.Authorization).not.toBe(h1.Authorization);
    expect(hDiffBody['x-amz-content-sha256']).not.toBe(h1['x-amz-content-sha256']);

    const hDelete = buildSigV4Headers({
      method: 'DELETE',
      url: params.url,
      region: 'auto',
      accessKeyId: params.accessKeyId,
      secretAccessKey: params.secretAccessKey,
      now: fixedDate,
    });
    expect(hDelete['x-amz-content-sha256']).toBe(crypto.createHash('sha256').update('').digest('hex'));
    expect(hDelete.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261208\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
    );
  });
});
