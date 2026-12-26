import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { validateBody } from '../middleware/validate.js';
import {
  getVapidPublicKey,
  isAllowedPushEndpoint,
  isPushConfigured,
  removePushSubscription,
  savePushSubscription
} from '../services/push.js';

const endpointSchema = z
  .string()
  .trim()
  .min(12, 'Valid push endpoint URL is required')
  .max(2048, 'Push endpoint URL is too long')
  .refine(isAllowedPushEndpoint, {
    message: 'Push endpoint must be a supported HTTPS browser push service'
  });

const subscribeSchema = z.object({
  endpoint: endpointSchema,
  keys: z.object({
    p256dh: z.string().min(16, 'Valid p256dh key is required').max(256),
    auth: z.string().min(8, 'Valid auth key is required').max(128)
  }),
  matchId: z.string().trim().min(1).max(64).optional().default('demo')
});

const unsubscribeSchema = z.object({
  endpoint: endpointSchema
});

export function createPushRouter(options = {}) {
  const router = Router();
  const pushRateLimiter =
    options.rateLimiter ||
    createRateLimiter({
      windowMs: 60_000,
      max: 10,
      prefix: 'push',
      keyFn: (req) => req.user?.id || req.ip || 'anonymous',
      message: 'Too many push subscription updates. Please wait a minute.'
    });

  router.get('/vapid-public-key', (_req, res) => {
    res.status(200).json({
      enabled: isPushConfigured(),
      publicKey: isPushConfigured() ? getVapidPublicKey() : null
    });
  });

  router.post(
    '/subscribe',
    requireAuth,
    pushRateLimiter,
    validateBody(subscribeSchema),
    async (req, res, next) => {
      try {
        const saved = await savePushSubscription({
          endpoint: req.body.endpoint,
          keys: req.body.keys,
          matchId: req.body.matchId,
          userId: req.user.id
        });
        res.status(201).json({ subscribed: true, matchId: saved.matchId });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/unsubscribe',
    requireAuth,
    pushRateLimiter,
    validateBody(unsubscribeSchema),
    async (req, res, next) => {
      try {
        const result = await removePushSubscription(req.body.endpoint, req.user.id);
        res.status(200).json({ unsubscribed: true, removed: result.deletedCount > 0 });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

export const pushRouter = createPushRouter();
