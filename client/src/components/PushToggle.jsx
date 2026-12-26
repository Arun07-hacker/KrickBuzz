import { useEffect, useState } from 'react';
import { apiRequest } from '../api.js';
import { useAuth } from '../context/AuthContext.jsx';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

/**
 * Opt-in Web Push wicket alerts toggle (feature-detected, authenticated, VAPID-backed).
 * Renders nothing when Push API is unsupported or server VAPID keys are unset.
 */
export default function PushToggle({ matchId = 'demo' }) {
  const { user, token } = useAuth();
  const supported =
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;

  const [vapidKey, setVapidKey] = useState(null);
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!supported) return undefined;
    let active = true;

    apiRequest('/api/push/vapid-public-key')
      .then((data) => {
        if (!active || !data?.enabled || !data?.publicKey) return;
        setVapidKey(data.publicKey);
        return navigator.serviceWorker.getRegistration().then((reg) =>
          reg?.pushManager?.getSubscription().then((sub) => {
            if (active) setSubscribed(Boolean(sub));
          })
        );
      })
      .catch(() => {
        // Ignore when offline or push endpoint unavailable.
      });

    return () => {
      active = false;
    };
  }, [supported]);

  if (!supported || !vapidKey) return null;

  async function handleToggle() {
    if (busy) return;
    if (!user || !token) {
      setNotice('Sign in to enable wicket alerts.');
      return;
    }

    setBusy(true);
    setNotice('');
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        await apiRequest('/api/push/unsubscribe', {
          method: 'POST',
          token,
          body: { endpoint: existing.endpoint }
        });
        await existing.unsubscribe();
        setSubscribed(false);
        setNotice('Wicket alerts disabled.');
      } else {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          setNotice('Notification permission denied in browser settings.');
          return;
        }
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidKey)
        });
        const json = sub.toJSON();
        await apiRequest('/api/push/subscribe', {
          method: 'POST',
          token,
          body: { endpoint: json.endpoint, keys: json.keys, matchId }
        });
        setSubscribed(true);
        setNotice('Wicket alerts enabled.');
      }
    } catch (err) {
      setNotice(err?.message || 'Could not update wicket alerts.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="push-toggle-wrap">
      <button
        type="button"
        className={`btn-ghost btn-sm ${subscribed ? 'is-subscribed' : ''}`}
        onClick={handleToggle}
        disabled={busy}
        aria-pressed={subscribed}
        aria-label={
          !user
            ? 'Sign in to enable wicket push alerts'
            : subscribed
              ? 'Disable wicket push alerts'
              : 'Enable wicket push alerts'
        }
        title={
          !user
            ? 'Sign in to enable wicket push alerts'
            : subscribed
              ? 'Disable wicket push alerts'
              : 'Enable wicket push alerts'
        }
      >
        {busy ? 'Saving...' : subscribed ? 'Alerts On' : 'Alerts'}
      </button>
      {notice && (
        <span className="sr-only" role="status" aria-live="polite">
          {notice}
        </span>
      )}
    </span>
  );
}
