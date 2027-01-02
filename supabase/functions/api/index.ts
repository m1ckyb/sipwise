import { serve } from "https://deno.land/std@0.224.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0"
import {
  calculateBAC,
  calculateTimeToZero,
  estimateCalories,
  isUserSober,
  normalizeTimestamp,
  type Profile,
  type Drink,
} from "../_shared/bac.ts"

function parseAllowedOrigins(): string[] {
  const raw = Deno.env.get('ALLOWED_ORIGINS') || '';
  const origins: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      origins.push(new URL(trimmed).origin);
    } catch {
      // ignore malformed origin
    }
  }
  return origins;
}

function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') || '';
  const allowedOrigins = parseAllowedOrigins();
  const base: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-api-key, x-idempotency-key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin',
  };

  if (allowedOrigins.length === 0) {
    base['Access-Control-Allow-Origin'] = '*';
  } else if (origin && allowedOrigins.includes(origin)) {
    base['Access-Control-Allow-Origin'] = origin;
  }

  return base;
}

function getClientIp(req: Request): string {
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xRealIp = req.headers.get('x-real-ip')?.trim();
  if (xRealIp) return xRealIp;
  const xff = req.headers.get('x-forwarded-for')?.split(',').pop()?.trim();
  return xff || 'anon';
}

function normalizeDrinkList(drinks: Drink[]): (Drink & { timestamp: number })[] {
  const out: (Drink & { timestamp: number })[] = [];
  for (const d of drinks) {
    const ts = normalizeTimestamp(d.timestamp);
    if (ts === null) continue;
    out.push({ ...d, timestamp: ts });
  }
  return out;
}

serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: 'Method not allowed' }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 405 },
    );
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error('Missing environment variables: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // IP-based rate limit BEFORE API key lookup to prevent unauthenticated DB hammering
    const ip = getClientIp(req);
    const { data: ipRl, error: ipRlError } = await supabase.rpc('check_rate_limit', {
      p_key: `rate_limit_api_ip:${ip}`,
      p_max_requests: 60,
      p_window_seconds: 60,
    });
    if (ipRlError) {
      console.error('IP rate limit RPC failed:', ipRlError);
      return new Response(
        JSON.stringify({ error: 'Service temporarily unavailable' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 503 },
      );
    }
    if (ipRl && ipRl.allowed === false) {
      const retryAfter = Math.max(1, Math.ceil((ipRl.reset_at ?? 0) - Date.now() / 1000));
      return new Response(
        JSON.stringify({ error: 'Too many API requests. Rate limit exceeded (60 req/min per IP).' }),
        {
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'X-RateLimit-Limit': '60',
            'X-RateLimit-Remaining': '0',
            'Retry-After': String(retryAfter),
          },
          status: 429,
        },
      );
    }

    const apiKey = req.headers.get('x-api-key');
    if (!apiKey) {
      return new Response(
        JSON.stringify({ error: 'Missing x-api-key header' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 401 },
      );
    }

    const encoder = new TextEncoder();
    const hashBuffer = await crypto.subtle.digest('SHA-256', encoder.encode(apiKey));
    const keyHash = Array.from(new Uint8Array(hashBuffer)).map((b) => b.toString(16).padStart(2, '0')).join('');

    const { data: apiKeyData } = await supabase
      .from('api_keys')
      .select('id, user_id')
      .eq('key_hash', keyHash)
      .maybeSingle();

    if (!apiKeyData) {
      return new Response(
        JSON.stringify({ error: 'Invalid API key' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 401 },
      );
    }

    // Fire-and-forget last_used_at update off the critical path
    void supabase
      .from('api_keys')
      .update({ last_used_at: new Date().toISOString() })
      .eq('id', apiKeyData.id);

    const userId = apiKeyData.user_id;

    // Per-user rate limit
    const { data: rateLimitResult, error: rateLimitError } = await supabase.rpc('check_rate_limit', {
      p_key: `rate_limit:${userId}`,
      p_max_requests: 60,
      p_window_seconds: 60,
    });

    if (rateLimitError) {
      console.error('Rate limit RPC failed:', rateLimitError);
      return new Response(
        JSON.stringify({ error: 'Service temporarily unavailable' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 503 },
      );
    }

    const rlHeaders: Record<string, string> = {
      'X-RateLimit-Limit': '60',
      'X-RateLimit-Remaining': String(rateLimitResult?.remaining ?? 0),
    };

    if (rateLimitResult && rateLimitResult.allowed === false) {
      const retryAfter = Math.max(1, Math.ceil((rateLimitResult.reset_at ?? 0) - Date.now() / 1000));
      return new Response(
        JSON.stringify({ error: 'Too many requests. Rate limit exceeded (60 req/min).' }),
        {
          headers: { ...corsHeaders, ...rlHeaders, 'Retry-After': String(retryAfter), 'Content-Type': 'application/json' },
          status: 429,
        },
      );
    }

    const { data: userData, error: userError } = await supabase
      .from('user_data')
      .select('profile, drinks, updated_at')
      .eq('id', userId)
      .single();

    if (userError || !userData) {
      return new Response(
        JSON.stringify({ error: 'User data not found' }),
        { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 404 },
      );
    }

    const profile: Profile | null = userData.profile;
    if (!profile) {
      return new Response(
        JSON.stringify({ error: 'Profile not initialized. Please complete setup in frontend first.' }),
        { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
      );
    }

    const parsedDrinks = normalizeDrinkList(Array.isArray(userData.drinks) ? userData.drinks : []);
    const now = Date.now();
    const rawIdempotencyKey = req.method === 'POST' ? req.headers.get('x-idempotency-key')?.trim() : null;
    if (rawIdempotencyKey && rawIdempotencyKey.length > 128) {
      return new Response(
        JSON.stringify({ error: 'x-idempotency-key exceeds max length (128)' }),
        { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
      );
    }
    const idempotencyKey = rawIdempotencyKey || null;

    let addedDrink: (Drink & { timestamp: number; calories: number; timestamp_iso: string }) | undefined;

    if (req.method === 'POST') {
      if (idempotencyKey) {
        const { data: existingKey } = await supabase
          .from('idempotency_keys')
          .select('response_body')
          .eq('key', idempotencyKey)
          .eq('user_id', userId)
          .maybeSingle();

        if (existingKey?.response_body) {
          return new Response(
            JSON.stringify(existingKey.response_body),
            { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' } },
          );
        }
      }

      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return new Response(
          JSON.stringify({ error: 'Invalid JSON body' }),
          { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
        );
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return new Response(
          JSON.stringify({ error: 'Request body must be a JSON object' }),
          { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
        );
      }

      const b = body as Record<string, unknown>;
      if (b.action !== 'add_drink') {
        return new Response(
          JSON.stringify({ error: 'Unknown action' }),
          { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
        );
      }

      const volume = Number(b.volume);
      const abv = Number(b.abv);
      const parsedTs = b.timestamp !== undefined ? normalizeTimestamp(b.timestamp as number | string) : now;
      const parsedCalories = b.calories !== undefined ? Number(b.calories) : undefined;
      const drinkName = typeof b.name === 'string' && b.name.trim()
        ? b.name.trim().slice(0, 200)
        : 'API Drink';

      if (!Number.isFinite(volume) || volume <= 0 || volume > 10000) {
        return new Response(
          JSON.stringify({ error: 'Volume must be a positive number (<= 10000 ml)' }),
          { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
        );
      }
      if (!Number.isFinite(abv) || abv < 0 || abv > 100) {
        return new Response(
          JSON.stringify({ error: 'ABV must be between 0 and 100' }),
          { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
        );
      }
      if (parsedTs === null) {
        return new Response(
          JSON.stringify({ error: 'Invalid timestamp' }),
          { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
        );
      }
      if (parsedCalories !== undefined && (!Number.isFinite(parsedCalories) || parsedCalories < 0)) {
        return new Response(
          JSON.stringify({ error: 'Calories must be a non-negative number' }),
          { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' }, status: 400 },
        );
      }

      const newDrink: Drink & { timestamp: number } = {
        id: crypto.randomUUID(),
        timestamp: parsedTs,
        volume,
        abv,
        name: drinkName,
        calories: parsedCalories,
      };

      const projectedDrinks = [...parsedDrinks, newDrink];
      const soberAfter = isUserSober(projectedDrinks, profile, now);

      // Atomically append under FOR UPDATE row lock in Postgres to prevent lost updates
      const { data: updatedDrinksRaw, error: appendError } = await supabase.rpc('append_drink_atomic', {
        p_user_id: userId,
        p_drink: newDrink,
        p_is_sober: soberAfter,
      });

      if (appendError) {
        throw appendError;
      }

      if (Array.isArray(updatedDrinksRaw)) {
        parsedDrinks.length = 0;
        parsedDrinks.push(...normalizeDrinkList(updatedDrinksRaw as Drink[]));
      } else {
        parsedDrinks.push(newDrink);
      }

      addedDrink = {
        ...newDrink,
        calories: newDrink.calories ?? estimateCalories(newDrink.volume, newDrink.abv),
        timestamp_iso: new Date(newDrink.timestamp).toISOString(),
      };
    }

    const currentBac = calculateBAC(parsedDrinks, profile, now);
    const timeToZero = calculateTimeToZero(parsedDrinks, profile, now);
    const isSober = isUserSober(parsedDrinks, profile, now);

    parsedDrinks.sort((a, b) => b.timestamp - a.timestamp);
    const recentDrinks24h = parsedDrinks.filter((d) => (now - d.timestamp) < 24 * 60 * 60 * 1000);

    const url = new URL(req.url);
    const limitParam = url.searchParams.get('limit');
    const parsedLimit = limitParam ? parseInt(limitParam, 10) : 50;
    const limit = Math.min(Math.max(Number.isNaN(parsedLimit) ? 50 : parsedLimit, 1), 200);

    const payload = {
      current_bac: parseFloat(currentBac.toFixed(4)),
      time_to_zero_hours: parseFloat(timeToZero.toFixed(2)),
      is_sober: isSober,
      recent_drinks_24h_count: recentDrinks24h.length,
      last_drink_time: parsedDrinks.length > 0 ? new Date(parsedDrinks[0].timestamp).toISOString() : null,
      unit: profile.displayUnit || '%',
      app_mode: profile.appMode || 'normal',
      inventory: profile.inventory || [],
      ...(addedDrink ? { added_drink: addedDrink } : {}),
      drinks: parsedDrinks.slice(0, limit).map((d) => ({
        ...d,
        calories: d.calories !== undefined ? d.calories : estimateCalories(d.volume, d.abv),
        timestamp_iso: new Date(d.timestamp).toISOString(),
      })),
    };

    if (idempotencyKey) {
      await supabase
        .from('idempotency_keys')
        .upsert(
          { key: idempotencyKey, user_id: userId, response_body: payload },
          { onConflict: 'user_id,key', ignoreDuplicates: true },
        );
    }

    return new Response(
      JSON.stringify(payload),
      { headers: { ...corsHeaders, ...rlHeaders, 'Content-Type': 'application/json' } },
    );
  } catch (error: unknown) {
    console.error('Edge API unhandled error:', error);
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 500 },
    );
  }
});
