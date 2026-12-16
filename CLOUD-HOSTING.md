# Simmer Cloud Hosting Guide

Simmer is **free to self-host forever** with zero feature gates (`DEPLOYMENT_MODE=self_hosted`, the default).

For households that want Simmer without managing Docker, Postgres backups, HTTPS, or AI API keys, **Simmer Cloud** (`DEPLOYMENT_MODE=cloud`) runs the exact same open-source codebase as a flat-rate, **ad-free** hosted service with Stripe subscriptions and S3/R2 object storage.

---

## Core Promises (No Dark Patterns, No Lock-In)

1. **Zero ads, zero sponsored groceries, zero data selling.** Revenue comes solely from household subscriptions (`$6/month` by default).
2. **Every household starts with a 14-day free trial** (`CLOUD_TRIAL_DAYS=14`) — no credit card required to sign up.
3. **Data portability is never paywalled.** Even if a trial expires or a subscription is canceled:
   - Your recipes, pantry inventory, meal plans, grocery lists, and cook history remain **100% readable and editable**.
   - One-click full JSON export (`GET /api/account/export`) and account deletion (`DELETE /api/account`) stay **100% accessible forever**.
   - Only paid cloud AI endpoints (video recipe imports, recipe photo scans, and receipt scans) pause with HTTP `402` until the household subscribes — or exports and moves to a free self-hosted instance.

---

## Architecture Overview

| Component | Role | Notes |
|---|---|---|
| **Simmer API (`server/`)** | Express + TypeScript backend | `DEPLOYMENT_MODE=cloud` enables trial tracking & Stripe routes |
| **PostgreSQL 16** | Primary database | Includes `household_subscriptions` (`021_cloud_billing.sql`) |
| **Cloudflare R2 / S3** | Uploaded recipe photos | Signed with Node built-in `crypto` (AWS SigV4, zero SDKs) |
| **Stripe Billing** | Subscriptions & Customer Portal | REST API + HMAC-SHA256 webhook verification (zero SDKs) |
| **Media Worker (optional)** | Spoken-video extraction | `yt-dlp` + Whisper + keyframes via `MEDIA_WORKER_URL` |

---

## Step 1: Enable Cloud Mode & Run Migrations

Set the deployment variables in your production `.env`:

```env
DEPLOYMENT_MODE=cloud
CLOUD_PRICE_LABEL=$6/month
CLOUD_TRIAL_DAYS=14
CLIENT_URL=https://app.simmer.example.com
```

Make sure migrations are up to date (including `021_cloud_billing.sql`):

```bash
npm --prefix server run migrate
```

In `cloud` mode:
- `GET /api/auth/config` exposes `{ signupCodeRequired, deploymentMode: "cloud", cloudPriceLabel: "$6/month" }`.
- Every newly created household (`POST /api/auth/signup` without an `inviteCode`) automatically gets a `household_subscriptions` row with `plan = 'trial'`, `status = 'trialing'`, and `trial_ends_at = NOW() + 14 days`.
- Joining an existing household via invite code shares that household's subscription — one subscription covers the whole household.

---

## Step 2: Configure Stripe Billing

### 2.1 Create a Product & Recurring Price
1. In the [Stripe Dashboard](https://dashboard.stripe.com/), go to **Product catalog → Add product**.
2. Name: **Simmer Cloud** (e.g., `$6.00 USD / month`, recurring).
3. Copy the Price ID (`price_...`) into `STRIPE_PRICE_ID`.
4. Copy your restricted or secret API key (`sk_live_...` or `sk_test_...`) into `STRIPE_SECRET_KEY`.

### 2.2 Enable the Stripe Customer Portal
1. In Stripe Dashboard, go to **Settings → Billing → Customer portal**.
2. Activate the portal link and allow customers to update payment methods, view invoices, and cancel subscriptions.
3. Simmer calls `POST /api/billing/portal` to open this portal directly from **Account → Hosting & Plan**.

### 2.3 Register the Webhook Endpoint
1. In Stripe Dashboard, go to **Developers → Webhooks → Add endpoint**.
2. Endpoint URL:
   ```text
   https://api.simmer.example.com/api/billing/webhook
   ```
3. Subscribe to these 5 events:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.payment_failed`
4. Copy the Signing Secret (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`.

> **Important:** `POST /api/billing/webhook` is mounted with `express.raw({ type: 'application/json' })` *before* `express.json()` so Stripe's `stripe-signature` HMAC-SHA256 digest is verified against the exact raw wire bytes with a 300-second replay tolerance window. If you run nginx or a reverse proxy in front of Simmer, forward `/api/billing/webhook` without modifying the request body.

### 2.4 Environment Variables
```env
STRIPE_SECRET_KEY=sk_live_...
STRIPE_PRICE_ID=price_...
STRIPE_WEBHOOK_SECRET=whsec_...
```

---

## Step 3: Configure Cloudflare R2 (or S3 / Backblaze B2 / MinIO)

By default, recipe photos are saved to `server/uploads` on local disk. For stateless containers or multi-replica cloud deployments, enable the built-in AWS SigV4 storage adapter by setting all five required `S3_*` variables:

```env
S3_BUCKET=simmer-uploads
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
S3_REGION=auto
S3_ACCESS_KEY_ID=<r2-access-key-id>
S3_SECRET_ACCESS_KEY=<r2-secret-access-key>
S3_PUBLIC_URL=https://media.simmer.example.com
```

### Cloudflare R2 Setup Checklist
1. Create an R2 bucket (e.g. `simmer-uploads`).
2. Attach a custom domain (e.g. `media.simmer.example.com`) with public read access (Cloudflare R2 charges **$0 egress**).
3. Create an R2 API token with **Object Read & Write** scoped strictly to `simmer-uploads`.
4. Set `S3_REGION=auto` for R2 (or your AWS/B2 region such as `us-east-1`).

When configured:
- New recipe uploads, archive photos, and video thumbnails are uploaded via SigV4-signed `PUT` to `${S3_ENDPOINT}/${S3_BUCKET}/uploads/<filename>` and stored in Postgres as `${S3_PUBLIC_URL}/uploads/<filename>`.
- Deleting or replacing a recipe photo (or deleting the last member of a household) issues a SigV4-signed `DELETE` once no recipe references that URL.
- Any legacy `/uploads/...` files still fall back gracefully to local cleanup.

---

## Step 4: Configure AI Provider & Daily Caps

Choose any supported provider (`anthropic`, `openai`, `gemini`, or `ollama`) and tune daily per-household rolling 24-hour caps so a single runaway client cannot spike your AI bill:

```env
AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
AI_DAILY_LIMIT_VIDEO=25
AI_DAILY_LIMIT_PHOTO=20
AI_DAILY_LIMIT_RECEIPT=30
```

Households can see their live rolling 24-hour usage in **Account → Hosting & Plan** (`GET /api/billing/status`).

---

## Transparent Unit Economics (at $6/month per Household)

Why $6/month works cleanly without ads or venture burn:

| Line Item | Typical Monthly Cost / Active Household | Notes |
|---|---|---|
| **Stripe processing** (2.9% + $0.30) | ~$0.47 | Standard US card fee on $6.00 |
| **AI imports** (recipes, photos, receipts) | ~$0.30 – $1.10 | Typical household imports 15–40 items/mo; daily caps bound worst-case abuse |
| **Photo storage & bandwidth (Cloudflare R2)** | < $0.02 | $0.015/GB-mo storage, $0 egress |
| **Compute + Managed Postgres + Backups** | ~$0.25 – $0.60 | Amortized across households (lightweight Node + Postgres footprint) |
| **Total direct COGS** | **~$1.05 – $2.20** | **~63% – 82% gross margin** |

Even heavy households stay well under $6/month, while self-hosters keep 100% of Simmer for free on their own hardware.
