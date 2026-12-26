import { Router } from 'express';
import { z } from 'zod';
import { validateBody } from '../middleware/validate.js';
import {
  getVapidPublicKey,
  isPushConfigured,
  removePushSubscription,
  savePushSubscription
} from '../services/push.js';

const subscribeSchema = z.object({
  endpoint: z
    .string()
    .url('Valid push endpoint URL is required')
    .refine((u) => u.startsWith('https://') || u.startsWith('http://localhost') || u.startsWith('http://127.0.0.1'), {
      message: 'Push endpoint must use HTTPS'
    }),
  keys: z.object({
    p256dh: z.string().min(16, 'Valid p256dh key is required'),
    auth: z.string().min(8, 'Valid auth key is required')
  }),
  matchId: z.string().trim().min(1).max(64).optional().default('demo')
});

const unsubscribeSchema = z.object({
  endpoint: z.string().url('Valid push endpoint URL is required')
});

export const pushRouter = Router();

pushRouter.get('/vapid-public-key', (_req, res) => {
  res.status(200).json({
    enabled: isPushConfigured(),
    publicKey: isPushConfigured() ? getVapidPublicKey() : null
  });
});

pushRouter.post('/subscribe', validateBody(subscribeSchema), async (req, res, next) => {
  try {
    const saved = await savePushSubscription({
      endpoint: req.body.endpoint,
      keys: req.body.keys,
      matchId: req.body.matchId,
      userId: req.user?.id || null
    });
    res.status(201).json({ subscribed: true, subscription: saved });
  } catch (err) {
    next(err);
  }
});

pushRouter.post('/unsubscribe', validateBody(unsubscribeSchema), async (req, res, next) => {
  try {
    const result = await removePushSubscription(req.body.endpoint);
    res.status(200).json({ unsubscribed: true, removed: result.deletedCount > 0 });
  } catch (err) {
    next(err);
  }
});
