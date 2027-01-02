import cron, { type ScheduledTask } from 'node-cron';
import { db } from '../db.js';
import { isUserSober, type Drink, type Profile } from '../utils/bac.js';
import { decryptData } from '../utils/crypto.js';
import { isValidPushEndpoint } from '../utils/pushValidation.js';
import { vapidConfigured, webpush } from '../utils/vapid.js';
import { logger } from '../utils/logger.js';

const scheduledTasks: ScheduledTask[] = [];
let activeRunPromise: Promise<void> | null = null;

const CHECK_ALERTS_LOCK_ID = 8675309;
const USER_BATCH_SIZE = 100;
const PUSH_CONCURRENCY = 10;
const PUSH_TIMEOUT_MS = 10_000;

interface SubRow {
  user_id: string;
  subscription: webpush.PushSubscription;
  endpoint: string;
}

interface UserRow {
  id: string;
  profile: unknown;
  drinks: unknown;
  is_sober: boolean | null;
  updated_at: string;
}

async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next !== undefined) {
        await worker(next);
      }
    }
  });
  await Promise.all(workers);
}

export async function checkAlertsInternal() {
  if (!vapidConfigured) return;

  let lockClient;
  try {
    lockClient = await db.connect();
    const lockResult = await lockClient.query('SELECT pg_try_advisory_lock($1) as acquired', [CHECK_ALERTS_LOCK_ID]);
    if (!lockResult.rows[0]?.acquired) {
      logger.debug('Another instance is currently checking alerts; skipping.');
      return;
    }

    try {
      logger.info('Checking BAC levels for active users');

      let offset = 0;
      let totalAlertsSent = 0;

      while (true) {
        // Fetch active (or unknown-state) users who actually have push subscriptions, in bounded batches
        const { rows: users } = await db.query(
          `SELECT u.id, u.profile, u.drinks, u.is_sober, u.updated_at
           FROM sipwise_user_data u
           WHERE (u.is_sober = false OR u.is_sober IS NULL)
             AND EXISTS (SELECT 1 FROM sipwise_push_subscriptions p WHERE p.user_id = u.id)
           ORDER BY u.id
           LIMIT $1 OFFSET $2`,
          [USER_BATCH_SIZE, offset],
        ) as { rows: UserRow[] };

        if (users.length === 0) break;

        const batchUserIds = users.map((u) => u.id);
        const { rows: subscriptions } = await db.query(
          'SELECT user_id, subscription, endpoint FROM sipwise_push_subscriptions WHERE user_id = ANY($1)',
          [batchUserIds],
        ) as { rows: SubRow[] };

        const subsByUser = new Map<string, SubRow[]>();
        for (const sub of subscriptions) {
          const list = subsByUser.get(sub.user_id) ?? [];
          list.push(sub);
          subsByUser.set(sub.user_id, list);
        }

        const expiredEndpoints: string[] = [];
        const soberTransitions: { id: string; updatedAt: string }[] = [];
        const activeTransitions: { id: string; updatedAt: string }[] = [];

        const pushTasks: { user: UserRow; subs: SubRow[] }[] = [];

        for (const user of users) {
          if (!user.profile || !user.drinks) continue;

          let profile: Profile | null;
          let drinks: Drink[];
          try {
            profile = decryptData(user.profile, user.id, 'profile') as Profile | null;
            drinks = (decryptData(user.drinks, user.id, 'drinks') as Drink[]) || [];
          } catch (err) {
            logger.error({ err, userId: user.id }, 'Failed to decrypt user data in checkAlerts; skipping user');
            continue;
          }

          if (!profile) continue;

          const wasSober = user.is_sober === true;
          const isSoberNow = isUserSober(drinks, profile);

          if (isSoberNow && !wasSober) {
            pushTasks.push({ user, subs: subsByUser.get(user.id) ?? [] });
          } else if (!isSoberNow && user.is_sober === null) {
            activeTransitions.push({ id: user.id, updatedAt: user.updated_at });
          }
        }

        // Send push notifications with bounded concurrency and per-request timeout
        await runWithConcurrency(pushTasks, PUSH_CONCURRENCY, async ({ user, subs }) => {
          let deliveredOrGone = false;

          for (const sub of subs) {
            const targetEndpoint = sub.subscription?.endpoint || sub.endpoint;
            if (!isValidPushEndpoint(targetEndpoint)) {
              logger.warn({ userId: user.id }, 'Skipping and removing invalid/unsafe push endpoint');
              expiredEndpoints.push(sub.endpoint);
              continue;
            }

            try {
              await webpush.sendNotification(
                sub.subscription,
                JSON.stringify({
                  title: 'Sober Alert!',
                  body: 'Your estimated BAC is now back to 0.00%. You are sober!',
                }),
                { timeout: PUSH_TIMEOUT_MS },
              );
              totalAlertsSent++;
              deliveredOrGone = true;
            } catch (err: unknown) {
              logger.error({ err, userId: user.id }, 'Failed to send push notification');
              const statusCode = err && typeof err === 'object' && 'statusCode' in err
                ? (err as Record<string, unknown>).statusCode
                : undefined;
              if (statusCode === 410 || statusCode === 404) {
                expiredEndpoints.push(sub.endpoint);
                deliveredOrGone = true;
              }
            }
          }

          if (deliveredOrGone || subs.length === 0) {
            soberTransitions.push({ id: user.id, updatedAt: user.updated_at });
          }
        });

        // Batch-delete expired push subscriptions
        if (expiredEndpoints.length > 0) {
          await db.query(
            'DELETE FROM sipwise_push_subscriptions WHERE endpoint = ANY($1)',
            [Array.from(new Set(expiredEndpoints))],
          );
        }

        // Optimistically update is_sober ONLY if updated_at hasn't changed while pushes were in flight
        for (const item of soberTransitions) {
          await db.query(
            'UPDATE sipwise_user_data SET is_sober = true WHERE id = $1 AND updated_at = $2',
            [item.id, item.updatedAt],
          );
        }
        for (const item of activeTransitions) {
          await db.query(
            'UPDATE sipwise_user_data SET is_sober = false WHERE id = $1 AND updated_at = $2',
            [item.id, item.updatedAt],
          );
        }

        if (users.length < USER_BATCH_SIZE) break;
        offset += USER_BATCH_SIZE;
      }

      if (totalAlertsSent > 0) {
        logger.info({ alertsSent: totalAlertsSent }, 'Sent sober alerts');
      }
    } finally {
      await lockClient.query('SELECT pg_advisory_unlock($1)', [CHECK_ALERTS_LOCK_ID]).catch(() => {});
    }
  } catch (err) {
    logger.error({ err }, 'Error checking alerts');
  } finally {
    lockClient?.release();
  }
}

function checkAlerts() {
  if (activeRunPromise) return;
  activeRunPromise = checkAlertsInternal().finally(() => {
    activeRunPromise = null;
  });
}

async function cleanupIdempotencyKeys() {
  try {
    const { rowCount } = await db.query(
      "DELETE FROM sipwise_idempotency_keys WHERE created_at < now() - interval '7 days'",
    );
    if (rowCount && rowCount > 0) {
      logger.info({ deleted: rowCount }, 'Cleaned up expired idempotency keys');
    }
  } catch (err) {
    logger.error({ err }, 'Error cleaning up idempotency keys');
  }
}

async function cleanupRateLimitEntries() {
  try {
    const { rowCount } = await db.query(
      "DELETE FROM sipwise_rate_limits WHERE window_start < now() - interval '2 hours'",
    );
    if (rowCount && rowCount > 0) {
      logger.info({ deleted: rowCount }, 'Cleaned up stale rate limit entries');
    }
  } catch (err) {
    logger.error({ err }, 'Error cleaning up rate limit entries');
  }
}

async function cleanupTokenBlacklist() {
  try {
    const { rowCount } = await db.query(
      'DELETE FROM sipwise_token_blacklist WHERE expires_at < now()',
    );
    if (rowCount && rowCount > 0) {
      logger.info({ deleted: rowCount }, 'Cleaned up expired token blacklist entries');
    }
  } catch (err) {
    logger.error({ err }, 'Error cleaning up token blacklist');
  }
}

async function cleanupLogsAndAudit() {
  try {
    const errRes = await db.query(
      "DELETE FROM sipwise_error_logs WHERE created_at < now() - interval '30 days'",
    );
    const auditRes = await db.query(
      "DELETE FROM sipwise_audit_trail WHERE created_at < now() - interval '90 days'",
    );
    if ((errRes.rowCount ?? 0) > 0 || (auditRes.rowCount ?? 0) > 0) {
      logger.info(
        { deletedErrors: errRes.rowCount ?? 0, deletedAudit: auditRes.rowCount ?? 0 },
        'Cleaned up expired error logs and audit trail',
      );
    }
  } catch (err) {
    logger.error({ err }, 'Error cleaning up error logs and audit trail');
  }
}

export function startCron() {
  scheduledTasks.push(cron.schedule('*/5 * * * *', checkAlerts));
  scheduledTasks.push(cron.schedule('0 3 * * *', cleanupIdempotencyKeys));
  scheduledTasks.push(cron.schedule('30 3 * * *', cleanupLogsAndAudit));
  scheduledTasks.push(cron.schedule('0 * * * *', cleanupRateLimitEntries));
  scheduledTasks.push(cron.schedule('0 * * * *', cleanupTokenBlacklist));

  logger.info('Cron jobs scheduled (alerts/5min, idempotency+logs/daily, rate-limits+blacklist/hourly)');
}

export async function stopCron() {
  for (const task of scheduledTasks) {
    task.stop();
  }
  scheduledTasks.length = 0;
  if (activeRunPromise) {
    await activeRunPromise.catch(() => {});
  }
}
