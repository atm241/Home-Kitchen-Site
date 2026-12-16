import React, { useEffect, useState } from 'react';
import { errorMessage, pushApi, type PushConfig } from '../../services/api';
import Icon from '../Icon/Icon';
import layout from '../Layout/Layout.module.css';
import styles from './AccountDialog.module.css';

/** 6 AM through 10 PM. */
const HOURS = Array.from({ length: 17 }, (_, i) => i + 6);
const hourLabel = (h: number) => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;

const browserTimezone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

/** Push needs a service worker, the Push API, and a secure (HTTPS) page. */
export const pushSupported = () =>
  typeof window !== 'undefined' &&
  window.isSecureContext &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window;

// VAPID keys come base64url-encoded; pushManager.subscribe wants the bytes.
const keyBytes = (base64url: string) => {
  const base64 = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
};

// The service worker is only registered in production builds; without one
// there's nothing to receive a push. Check getRegistration() first so dev
// builds fail fast instead of hanging forever on serviceWorker.ready.
const pushManager = async () => {
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) throw new Error('Push alerts need the installed app. Reload the page and try again.');
  const ready = await navigator.serviceWorker.ready;
  return ready.pushManager;
};

type Busy = 'toggle' | 'hour' | 'test' | null;

/** Turning daily reminders and household alerts on or off for this device. */
const PushAlertsSection: React.FC = () => {
  const supported = pushSupported();
  const [config, setConfig] = useState<PushConfig | null>(null);
  // Whether this browser (not just some device on the account) is subscribed.
  const [enabledHere, setEnabledHere] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await pushApi.config();
        const subscription = await navigator.serviceWorker.getRegistration()
          .then((r) => r?.pushManager.getSubscription() ?? null)
          .catch(() => null);
        if (cancelled) return;
        setConfig(data);
        setEnabledHere(Boolean(data.subscribed && subscription));
      } catch {
        if (!cancelled) setError("Couldn't load your alert settings.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [supported]);

  const run = async (kind: Exclude<Busy, null>, action: () => Promise<string | void>) => {
    setError('');
    setMessage('');
    setBusy(kind);
    try {
      const done = await action();
      if (done) setMessage(done);
    } catch (err) {
      setError(err instanceof Error && !('isAxiosError' in err)
        ? err.message
        : errorMessage(err, 'Something went wrong. Please try again.'));
    } finally {
      setBusy(null);
    }
  };

  const enable = () => run('toggle', async () => {
    if (!config?.publicKey) throw new Error("Push alerts aren't set up on this server yet.");
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      throw new Error('Notifications are blocked for this site. Allow them in your browser settings, then try again.');
    }
    const manager = await pushManager();
    const subscription = (await manager.getSubscription()) ?? await manager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(config.publicKey),
    });
    const { endpoint, keys } = subscription.toJSON();
    if (!endpoint || !keys?.p256dh || !keys?.auth) throw new Error("This browser didn't return a usable subscription.");
    const { data } = await pushApi.subscribe({
      subscription: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
      notifyHour: config.notifyHour,
      timezone: browserTimezone(),
    });
    setConfig({ ...config, subscribed: data.subscribed, notifyHour: data.notifyHour, timezone: data.timezone });
    setEnabledHere(true);
    return 'Push alerts are on for this device.';
  });

  const disable = () => run('toggle', async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    const endpoint = subscription?.endpoint;
    await subscription?.unsubscribe();
    const { data } = await pushApi.unsubscribe(endpoint);
    if (config) setConfig({ ...config, subscribed: data.subscribed });
    setEnabledHere(false);
    return 'Push alerts are off for this device.';
  });

  const changeHour = (notifyHour: number) => run('hour', async () => {
    const { data } = await pushApi.updatePreferences({ notifyHour, timezone: browserTimezone() });
    if (config) setConfig({ ...config, notifyHour: data.notifyHour, timezone: data.timezone });
    return `Daily reminder set for ${hourLabel(data.notifyHour)}.`;
  });

  const sendTest = () => run('test', async () => {
    const { data } = await pushApi.sendTest();
    return data.sent > 0
      ? `Test alert sent to ${data.sent} device${data.sent === 1 ? '' : 's'}.`
      : 'No devices are signed up for alerts yet.';
  });

  return (
    <section className={styles.section}>
      <h3>Reminders &amp; Push Alerts</h3>
      <p className={layout.passwordHint}>
        A daily heads-up about food that's about to expire, plus alerts when your household changes the list.
      </p>

      {!supported ? (
        <p className={styles.note}>Push alerts require HTTPS (like Tailscale) and a supported browser.</p>
      ) : !config ? (
        !error && <p className={styles.note}>Checking this device…</p>
      ) : !config.configured ? (
        <p className={styles.note}>Push alerts aren't set up on this server yet.</p>
      ) : (
        <>
          <button
            className="btn btn-secondary"
            onClick={enabledHere ? disable : enable}
            disabled={busy !== null}
            aria-pressed={enabledHere}
          >
            <Icon name={enabledHere ? 'x' : 'check'} size={16} />{' '}
            {busy === 'toggle'
              ? enabledHere ? 'Turning off…' : 'Turning on…'
              : enabledHere ? 'Disable push alerts' : 'Enable push alerts'}
          </button>

          {enabledHere && (
            <>
              <label className={styles.inlineField}>
                Daily reminder at
                <select
                  value={config.notifyHour}
                  onChange={(e) => changeHour(Number(e.target.value))}
                  disabled={busy !== null}
                >
                  {HOURS.map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                </select>
              </label>
              <button className="btn btn-ghost" onClick={sendTest} disabled={busy !== null}>
                {busy === 'test' ? 'Sending…' : 'Send test alert'}
              </button>
            </>
          )}
        </>
      )}

      {message && <div className={layout.passwordSuccess} role="status">{message}</div>}
      {error && <div className={layout.passwordError} role="alert">{error}</div>}
    </section>
  );
};

export default PushAlertsSection;
