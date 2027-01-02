/**
 * Runtime mode detection — local self-hosted backend vs Supabase.
 *
 * Self-hosted Docker builds set VITE_LOCAL_MODE="true" (same-origin reverse proxy)
 * or VITE_API_URL="https://api.example.com" (cross-origin backend).
 */
export const isLocalMode =
  import.meta.env.VITE_LOCAL_MODE === 'true' || Boolean(import.meta.env.VITE_API_URL);

// Normalize base origin and strip accidental trailing /api or /api/v1 since all callers prefix /api/v1/...
export const API_URL = (import.meta.env.VITE_API_URL || '')
  .trim()
  .replace(/\/+$/, '')
  .replace(/\/api(\/v1)?$/, '');
