import React, { useEffect, useState } from 'react';
import {
  billingApi,
  errorMessage,
  type BillingStatus,
  type BillingSubscription,
} from '../../services/api';
import Icon from '../Icon/Icon';
import layout from '../Layout/Layout.module.css';
import styles from './AccountDialog.module.css';

type BadgeTone = 'sage' | 'primary' | 'danger' | 'muted';

const BADGE_CLASS: Record<BadgeTone, string> = {
  sage: styles.planBadgeSage,
  primary: styles.planBadgePrimary,
  danger: styles.planBadgeDanger,
  muted: styles.planBadgeMuted,
};

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(parsed);
}

function getPlanBadge(sub: BillingSubscription): { label: string; tone: BadgeTone } {
  if (sub.plan === 'cloud' && sub.active) {
    return { label: 'Simmer Cloud · Ad-free', tone: 'sage' };
  }
  if (sub.plan === 'trial' && sub.active) {
    const days = sub.days_left_in_trial;
    const label =
      days === null
        ? 'Free trial'
        : `Free trial · ${days} ${days === 1 ? 'day' : 'days'} left`;
    return { label, tone: 'primary' };
  }
  if (sub.plan === 'past_due') {
    return { label: 'Payment issue', tone: 'danger' };
  }
  if (sub.plan === 'trial' || (sub.plan === 'free' && !sub.active)) {
    return { label: 'Trial ended', tone: 'danger' };
  }
  return { label: 'Subscription ended', tone: 'muted' };
}

/** Hosting & subscription details for Simmer Cloud households. Renders nothing in self-hosted mode. */
const CloudPlanSection: React.FC = () => {
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    billingApi
      .status()
      .then((res) => {
        if (!cancelled) setStatus(res.data);
      })
      .catch(() => {
        // Ignore errors so self-hosted or older backends never break AccountDialog.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!status || status.deployment_mode !== 'cloud') {
    return null;
  }

  const { subscription, ai_limits, billing_configured, price_label } = status;
  const badge = getPlanBadge(subscription);
  const periodEndFormatted =
    subscription.plan === 'cloud' && subscription.active
      ? formatDate(subscription.current_period_end)
      : null;
  const isManagedPlan =
    (subscription.plan === 'cloud' && subscription.active) || subscription.plan === 'past_due';

  const handleAction = async () => {
    setError('');
    setBusy(true);
    try {
      const res = isManagedPlan
        ? await billingApi.createPortal()
        : await billingApi.createCheckout();
      window.location.assign(res.data.url);
    } catch (err) {
      setError(errorMessage(err, 'Could not open billing page. Please try again.'));
      setBusy(false);
    }
  };

  return (
    <section className={styles.section}>
      <h3>Hosting &amp; Plan</h3>

      <div className={styles.planRow}>
        <span className={`${styles.planBadge} ${BADGE_CLASS[badge.tone]}`}>
          {badge.label}
        </span>
        {periodEndFormatted && (
          <span className={styles.planMeta}>
            {subscription.cancel_at_period_end
              ? `Ends on ${periodEndFormatted}`
              : `Renews on ${periodEndFormatted}`}
          </span>
        )}
      </div>

      <div className={styles.quotaRow} aria-label="Daily AI usage">
        <span className={styles.quotaChip}>
          Video: {ai_limits.video.used}/{ai_limits.video.limit}
        </span>
        <span className={styles.quotaChip}>
          Photo: {ai_limits.photo.used}/{ai_limits.photo.limit}
        </span>
        <span className={styles.quotaChip}>
          Receipt: {ai_limits.receipt.used}/{ai_limits.receipt.limit}
        </span>
      </div>

      {billing_configured && (
        <button
          type="button"
          className={isManagedPlan ? 'btn btn-secondary' : 'btn btn-primary'}
          onClick={handleAction}
          disabled={busy}
        >
          <Icon name={isManagedPlan ? 'external' : 'sparkle'} size={16} />{' '}
          {busy
            ? 'Opening…'
            : isManagedPlan
              ? 'Manage subscription'
              : `Subscribe — ${price_label} (Ad-free)`}
        </button>
      )}

      {error && (
        <div className={layout.passwordError} role="alert">
          {error}
        </div>
      )}

      <p className={styles.reassurance}>
        No ads, ever. Your household&apos;s recipes stay yours — export anytime to self-host for free.
      </p>
    </section>
  );
};

export default CloudPlanSection;
