import { useEffect, useState } from 'react';
import { apiRequest } from '../api.js';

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
 * Opt-in Web Push wicket alerts toggle (feature-detected, VAPID-backed).
 * Renders nothing when the browser does not support Push API or when the
 * server has no VAPID keys configured (no fake/placeholder buttons).
 */
export default function PushToggle({ matchId = 'demo' }) {
  const supported =
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;

  const [vapidKey, setVapidKey] = useState(null);
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);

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
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        await apiRequest('/api/push/unsubscribe', {
          method: 'POST',
          body: { endpoint: existing.endpoint }
        }).catch(() => {});
        await existing.unsubscribe();
        setSubscribed(false);
      } else {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') return;
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidKey)
        });
        const json = sub.toJSON();
        await apiRequest('/api/push/subscribe', {
          method: 'POST',
          body: { endpoint: json.endpoint, keys: json.keys, matchId }
        });
        setSubscribed(true);
      }
    } catch {
      // Fail quietly; user can retry.
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className={`btn-ghost btn-sm ${subscribed ? 'is-subscribed' : ''}`}
      onClick={handleToggle}
      disabled={busy}
      aria-pressed={subscribed}
      title={subscribed ? 'Disable wicket push alerts' : 'Enable wicket push alerts'}
    >
      {subscribed ? 'Alerts On' : 'Alerts'}
    </button>
  );
}
