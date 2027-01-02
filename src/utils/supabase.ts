import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || 'https://placeholder.supabase.co';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || 'placeholder';

if (!import.meta.env.VITE_SUPABASE_URL || !import.meta.env.VITE_SUPABASE_ANON_KEY) {
  console.warn('Supabase credentials missing in environment variables.');
}

const SUPABASE_TIMEOUT_MS = 15_000;

function combineSignals(externalSignal: AbortSignal | null | undefined, timeoutSignal: AbortSignal): AbortSignal {
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  const combined = new AbortController();
  const onAbort = () => combined.abort();
  if (externalSignal.aborted || timeoutSignal.aborted) {
    combined.abort();
  } else {
    externalSignal.addEventListener('abort', onAbort, { once: true });
    timeoutSignal.addEventListener('abort', onAbort, { once: true });
  }
  return combined.signal;
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  global: {
    fetch: (url, options) => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);
      const signal = combineSignals(options?.signal, controller.signal);
      return fetch(url, {
        ...options,
        signal,
      }).finally(() => clearTimeout(timeoutId));
    },
  },
});
