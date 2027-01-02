import { serve } from "https://deno.land/std@0.224.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0"
import webpush from "npm:web-push@3.6.7"
import { isUserSober, normalizeTimestamp, type Drink, type Profile } from "../_shared/bac.ts"

const VAPID_PUBLIC_KEY = Deno.env.get('VITE_VAPID_PUBLIC_KEY') || Deno.env.get('VAPID_PUBLIC_KEY');
const VAPID_PRIVATE_KEY = Deno.env.get('VAPID_PRIVATE_KEY');
const VAPID_CONTACT_EMAIL = Deno.env.get('VAPID_CONTACT_EMAIL') || 'mailto:support@sipwise.app';

let vapidReady = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_CONTACT_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    vapidReady = true;
  } catch (err) {
    console.error('Invalid VAPID configuration:', err);
  }
}

const ALLOWED_PUSH_HOST_PATTERNS: RegExp[] = [
  /(^|\.)fcm\.googleapis\.com$/i,
  /(^|\.)android\.googleapis\.com$/i,
  /(^|\.)push\.services\.mozilla\.com$/i,
  /(^|\.)web\.push\.apple\.com$/i,
  /(^|\.)notify\.windows\.com$/i,
  /(^|\.)push\.apple\.com$/i,
];

function isValidPushEndpoint(raw: string): boolean {
  if (!raw || raw.length > 2048) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && ALLOWED_PUSH_HOST_PATTERNS.some((p) => p.test(u.hostname));
  } catch {
    return false;
  }
}

async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const ab = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

const USER_BATCH_SIZE = 100;
const PUSH_CONCURRENCY = 10;
const PUSH_TIMEOUT_MS = 10_000;

async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next !== undefined) await worker(next);
    }
  });
  await Promise.all(workers);
}

serve(async (req: Request) => {
  try {
    const cronSecret = Deno.env.get('CRON_SECRET');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    if (!cronSecret && !serviceRoleKey) {
      return new Response(JSON.stringify({ error: 'Server misconfigured: missing CRON_SECRET' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const authHeader = req.headers.get('authorization') || '';
    const customCronHeader = req.headers.get('x-cron-secret') || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();

    const isAuthorized =
      Boolean(cronSecret && ((customCronHeader && await timingSafeEqualStr(customCronHeader, cronSecret)) || (token && await timingSafeEqualStr(token, cronSecret)))) ||
      Boolean(serviceRoleKey && token && await timingSafeEqualStr(token, serviceRoleKey));

    if (!isAuthorized) {
      return new Response(JSON.stringify({ error: 'Unauthorized access' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (!vapidReady) {
      return new Response(JSON.stringify({ error: 'VAPID keys not configured.' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    // Acquire distributed lease lock to prevent overlapping runs sending duplicate notifications
    const { data: lockAcquired, error: lockErr } = await supabase.rpc('acquire_cron_lock', {
      p_name: 'check_alerts',
      p_ttl_seconds: 240,
    });
    if (lockErr) {
      console.error('Failed to acquire cron lock:', lockErr);
      return new Response(JSON.stringify({ error: 'Lock service unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (!lockAcquired) {
      return new Response(JSON.stringify({ success: true, message: 'Another check-alerts run is already in progress.' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    try {
    const { data: subscriptionsData, error: subError } = await supabase
      .from('push_subscriptions')
      .select('user_id, subscription, endpoint');

    if (subError || !subscriptionsData) {
      console.error('Error fetching subscriptions:', subError);
      return new Response(JSON.stringify({ error: 'Error fetching subscriptions' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const subsByUser = new Map<string, typeof subscriptionsData>();
    for (const sub of subscriptionsData) {
      if (!sub.user_id) continue;
      const list = subsByUser.get(sub.user_id) ?? [];
      list.push(sub);
      subsByUser.set(sub.user_id, list);
    }

    const userIds = [...subsByUser.keys()];
    if (userIds.length === 0) {
      return new Response(JSON.stringify({ success: true, message: 'No users with push subscriptions.' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    let checkedUsers = 0;
    let alertsSent = 0;
    const expiredEndpoints: string[] = [];

    // Chunk userIds to avoid PostgREST 414 URI Too Long errors
    for (let i = 0; i < userIds.length; i += USER_BATCH_SIZE) {
      const chunkIds = userIds.slice(i, i + USER_BATCH_SIZE);
      const { data: usersData, error: userError } = await supabase
        .from('user_data')
        .select('id, profile, drinks, is_sober, updated_at')
        .in('id', chunkIds);

      if (userError || !usersData) {
        console.error('Error fetching user data chunk:', userError);
        continue;
      }

      checkedUsers += usersData.length;

      const pushTasks: { user: typeof usersData[number]; subs: typeof subscriptionsData }[] = [];
      const activeTransitions: { id: string; updatedAt: string }[] = [];
      const soberTransitions: { id: string; updatedAt: string }[] = [];

      for (const user of usersData) {
        if (!user.profile || !user.drinks) continue;

        const rawDrinks = Array.isArray(user.drinks) ? (user.drinks as Drink[]) : [];
        const normalizedDrinks = rawDrinks
          .map((d) => {
            const ts = normalizeTimestamp(d.timestamp);
            return ts === null ? null : { ...d, timestamp: ts };
          })
          .filter((d): d is Drink & { timestamp: number } => d !== null);

        const wasSober = user.is_sober ?? true;
        const isSoberNow = isUserSober(normalizedDrinks, user.profile as Profile);

        let mostRecentDrinkTime = 0;
        for (const d of normalizedDrinks) {
          if (d.timestamp > mostRecentDrinkTime) mostRecentDrinkTime = d.timestamp;
        }
        const hasRecentDrink = (Date.now() - mostRecentDrinkTime) < 24 * 3_600_000;

        if (isSoberNow && (!wasSober || (hasRecentDrink && user.is_sober === null))) {
          pushTasks.push({ user, subs: subsByUser.get(user.id) ?? [] });
        } else if (!isSoberNow && wasSober) {
          activeTransitions.push({ id: user.id, updatedAt: user.updated_at });
        }
      }

      await runWithConcurrency(pushTasks, PUSH_CONCURRENCY, async ({ user, subs }) => {
        let deliveredOrGone = false;

        for (const sub of subs) {
          const targetEndpoint = sub.subscription?.endpoint || sub.endpoint;
          if (!isValidPushEndpoint(targetEndpoint)) {
            expiredEndpoints.push(sub.endpoint);
            continue;
          }

          try {
            await webpush.sendNotification(
              sub.subscription,
              JSON.stringify({
                title: 'Sober Alert! 🎉',
                body: 'Your estimated BAC is now back to 0.00%. You are sober!',
              }),
              { timeout: PUSH_TIMEOUT_MS },
            );
            alertsSent++;
            deliveredOrGone = true;
          } catch (err: unknown) {
            console.error('Failed to send notification:', err);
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

      // Optimistic updates guarded by updated_at to avoid clobbering newly logged drinks
      for (const item of soberTransitions) {
        await supabase
          .from('user_data')
          .update({ is_sober: true })
          .eq('id', item.id)
          .eq('updated_at', item.updatedAt);
      }
      for (const item of activeTransitions) {
        await supabase
          .from('user_data')
          .update({ is_sober: false })
          .eq('id', item.id)
          .eq('updated_at', item.updatedAt);
      }
    }

    if (expiredEndpoints.length > 0) {
      const uniqueExpired = Array.from(new Set(expiredEndpoints));
      for (let i = 0; i < uniqueExpired.length; i += 100) {
        await supabase.from('push_subscriptions').delete().in('endpoint', uniqueExpired.slice(i, i + 100));
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: `Checked ${checkedUsers} users. Sent ${alertsSent} alerts.`,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );
    } finally {
      await supabase.rpc('release_cron_lock', { p_name: 'check_alerts' });
    }
  } catch (err) {
    console.error('Unhandled error in check-alerts:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
});
