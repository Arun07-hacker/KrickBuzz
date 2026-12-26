import * as webpush from 'web-push';
import { matchEvents } from '../events.js';
import { logger } from '../logger.js';
import { PushSubscription } from '../models/index.js';

let configured = false;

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

export async function savePushSubscription({ endpoint, keys, matchId = 'demo', userId = null }) {
  const doc = await PushSubscription.findOneAndUpdate(
    { endpoint },
    { $set: { endpoint, keys, matchId, userId } },
    { upsert: true, new: true }
  ).lean();
  return { id: String(doc._id), endpoint: doc.endpoint, matchId: doc.matchId };
}

export async function removePushSubscription(endpoint) {
  const res = await PushSubscription.deleteOne({ endpoint });
  return { deletedCount: res.deletedCount || 0 };
}

/**
 * Dispatches a Web Push alert to all subscribers of `matchId` when a wicket falls.
 * Automatically removes expired/invalid endpoints (HTTP 404/410).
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
            statusCode: code,
            error: err instanceof Error ? err.message : String(err)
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
