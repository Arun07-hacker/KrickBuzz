import net from 'node:net';
import * as webpush from 'web-push';
import { AppError } from '../errors.js';
import { matchEvents } from '../events.js';
import { logger } from '../logger.js';
import { PushSubscription } from '../models/index.js';
import { getMatchOrThrow } from './matches.js';

let configured = false;

const DEFAULT_ALLOWED_HOST_SUFFIXES = [
  '.push.services.mozilla.com',
  'updates.push.services.mozilla.com',
  'fcm.googleapis.com',
  'android.googleapis.com',
  '.push.apple.com',
  '.notify.windows.com'
];

function getAllowedPushHosts() {
  const extra = (process.env.PUSH_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [...DEFAULT_ALLOWED_HOST_SUFFIXES, ...extra];
}

function isPrivateOrLocalHostname(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')) {
    return true;
  }
  // Block ALL raw IP literals (IPv4 and IPv6) to prevent SSRF to internal networks.
  if (net.isIP(h) !== 0) return true;
  return false;
}

/**
 * Strictly validates that a Web Push endpoint targets an allowed HTTPS browser
 * push service (rejects HTTP, userinfo, non-443 ports, IP literals, localhost,
 * private domains, and unknown hosts).
 */
export function isAllowedPushEndpoint(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length < 12 || rawUrl.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHostname(host)) return false;

  const allowlist = getAllowedPushHosts();
  return allowlist.some((entry) => {
    if (entry.startsWith('.')) {
      return host.endsWith(entry) && host.length > entry.length;
    }
    return host === entry;
  });
}

export function getVapidPublicKey() {
  return (process.env.VAPID_PUBLIC_KEY || '').trim();
}

export function isPushConfigured() {
  const pub = getVapidPublicKey();
  const priv = (process.env.VAPID_PRIVATE_KEY || '').trim();
  return Boolean(pub && priv);
}

export function configureWebPush(webpushImpl = webpush) {
  const pub = getVapidPublicKey();
  const priv = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = (process.env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.local').trim();

  if (!pub || !priv) {
    configured = false;
    return false;
  }

  webpushImpl.setVapidDetails(subject, pub, priv);
  configured = true;
  logger.info('Web Push (VAPID) configured for wicket alerts');
  return true;
}

export async function savePushSubscription({ endpoint, keys, matchId = 'demo', userId }) {
  if (!userId) {
    throw new AppError(401, 'Authentication required', { code: 'UNAUTHORIZED' });
  }
  if (!isAllowedPushEndpoint(endpoint)) {
    throw new AppError(400, 'Push endpoint host is not allowed', { code: 'INVALID_PUSH_ENDPOINT' });
  }
  await getMatchOrThrow(matchId);

  const existing = await PushSubscription.findOne({ endpoint }).select('userId').lean();
  if (existing && existing.userId && String(existing.userId) !== String(userId)) {
    throw new AppError(403, 'Forbidden: subscription belongs to another user', {
      code: 'FORBIDDEN'
    });
  }

  const doc = await PushSubscription.findOneAndUpdate(
    { endpoint },
    { $set: { endpoint, keys, matchId, userId } },
    { upsert: true, new: true }
  ).lean();

  // Never return raw endpoint or subscription keys in API responses.
  return { id: String(doc._id), matchId: doc.matchId };
}

export async function removePushSubscription(endpoint, userId) {
  if (!userId) {
    throw new AppError(401, 'Authentication required', { code: 'UNAUTHORIZED' });
  }
  if (!isAllowedPushEndpoint(endpoint)) {
    throw new AppError(400, 'Push endpoint host is not allowed', { code: 'INVALID_PUSH_ENDPOINT' });
  }

  const existing = await PushSubscription.findOne({ endpoint }).select('userId').lean();
  if (!existing) {
    return { deletedCount: 0 };
  }
  if (!existing.userId || String(existing.userId) !== String(userId)) {
    throw new AppError(403, 'Forbidden: subscription belongs to another user', {
      code: 'FORBIDDEN'
    });
  }

  const res = await PushSubscription.deleteOne({ _id: existing._id, userId });
  return { deletedCount: res.deletedCount || 0 };
}

/**
 * Dispatches a Web Push alert to all subscribers of `matchId` when a wicket falls.
 * Re-validates every endpoint against the SSRF allowlist before outbound sending
 * and automatically removes expired/invalid endpoints (HTTP 404/410).
 * Never logs endpoint URLs or keys.
 */
export async function sendWicketPushNotifications({
  matchId,
  ball,
  webpushImpl = webpush
}) {
  if (!ball?.wicket && !ball?.isWicket) return { sent: 0, removed: 0, skipped: 'not_wicket' };
  if (!configured && !isPushConfigured()) {
    return { sent: 0, removed: 0, skipped: 'unconfigured' };
  }
  if (!configured && webpushImpl === webpush) {
    configureWebPush(webpushImpl);
  }

  const subs = await PushSubscription.find({ matchId }).lean();
  if (subs.length === 0) return { sent: 0, removed: 0 };

  const payload = JSON.stringify({
    title: 'WICKET!',
    body: `${ball.batter || 'Batter'} is ${ball.wicketKind || 'out'} off ${ball.bowler || 'Bowler'} (${ball.over}.${ball.ballInOver})`,
    url: `/match/${encodeURIComponent(matchId)}`,
    tag: `wicket-${matchId}-${ball.seq}`,
    seq: ball.seq
  });

  let sent = 0;
  let removed = 0;
  await Promise.all(
    subs.map(async (sub) => {
      // Defense-in-depth: block any disallowed/tampered endpoint before outbound request.
      if (!isAllowedPushEndpoint(sub.endpoint)) {
        await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
        removed += 1;
        return;
      }

      try {
        await webpushImpl.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          payload
        );
        sent += 1;
      } catch (err) {
        const code = err && typeof err === 'object' ? err.statusCode : undefined;
        if (code === 404 || code === 410) {
          await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
          removed += 1;
        } else {
          logger.warn('Failed to send wicket push notification', {
            matchId,
            seq: ball.seq,
            statusCode: code
          });
        }
      }
    })
  );

  return { sent, removed };
}

/**
 * Listens asynchronously for wicket deliveries and dispatches Web Push alerts.
 * Never blocks WebSocket broadcasting.
 */
export function startWicketPushWorker({ events = matchEvents, webpushImpl = webpush } = {}) {
  if (isPushConfigured()) {
    configureWebPush(webpushImpl);
  }
  const onBall = ({ matchId, ball }) => {
    if (!ball?.wicket && !ball?.isWicket) return;
    void sendWicketPushNotifications({ matchId, ball, webpushImpl }).catch((err) => {
      logger.warn('Wicket push worker failed', {
        matchId,
        error: err instanceof Error ? err.message : String(err)
      });
    });
  };
  events.on('ball', onBall);
  return () => events.off('ball', onBall);
}
