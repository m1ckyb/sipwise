### Added
- Dedicated non-root backup Docker image (`docker/Dockerfile.backup`, `docker/backup.sh`) with pre-installed `aws-cli`, `umask 077`, `SIGTERM` handling, safe post-success pruning, and backup freshness healthcheck.
- Least-privilege `NOSUPERUSER` PostgreSQL application role bootstrap (`docker/init-app-role.sh`) with discrete `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` env vars in `server/src/db.ts` and `docker-compose.yml`.
- Unified `BackendAdapter` (`src/utils/backend.ts`) with lazy dynamic loading of `@supabase/supabase-js` (`src/utils/supabase.ts`) so self-hosted builds do not load the Supabase client.
- Supabase migration `20270102000100_atomic_drink_and_cron_lock.sql` adding `append_drink_atomic` (`FOR UPDATE`) and lease-based `cron_locks` RPCs for Edge Functions.
- Digest-pinned Docker base images (`@sha256:...`) and commit-SHA-pinned GitHub Actions across all Dockerfiles and CI workflows.
- Automatic idempotent startup database migrations (`runMigrations`) for self-hosted PostgreSQL deployments and daily retention pruning for `sipwise_error_logs` (30 days) and `sipwise_audit_trail` (90 days).
- Strict schema allowlist sanitizer (`src/utils/sanitize.ts`) and pure inventory domain helpers (`src/utils/inventory.ts`) with expanded unit test coverage across frontend and `/server`.
- Supabase migration `20270102000000_security_and_integrity_fixes.sql` fixing `error_logs` `user_id` default, column length limits, per-user composite `idempotency_keys` PK, HTTPS-only `push_subscriptions` check, and dropping redundant `idx_api_keys_key_hash`.

### Changed
- Switched project versioning policy from Semantic Versioning (SemVer) to Calendar Versioning (`YYYY.M.PATCH`, npm-compatible without leading zeros) starting with the next release.
- Decoupled self-hosted local mode detection (`VITE_LOCAL_MODE=true`) from `VITE_API_URL` and normalized API prefixes to fix `/api/v1/api/v1/*` 404s in Docker deployments.
- Enabled TypeScript `strict: true` in `tsconfig.app.json` and `tsconfig.node.json`, switched `server/tsconfig.json` to `NodeNext` (excluding `*.test.ts` from production `dist/`), added `server/vitest.config.ts`, and split browser vs. Node ESLint targets.
- Unified BAC calculation defaults (`75kg`, `175cm`, `30y`, `male` fallback) and API contracts across frontend, `/server`, and Supabase Edge Functions.
- Hardened Docker stack: non-root Caddy (`8080`/`8443`), `edge` + internal `db` networks, read-only root filesystems with `cap_drop: [ALL]`, log rotation, `encode zstd gzip`, `no-cache` for `/sw.js` & `/index.html`, and `**/.env*` exclusion in `.dockerignore`.
- Upgraded CI workflows (`deploy.yml`, `deploy-staging.yml`, `pr-preview.yml`): removed one-off `supabase migration repair` commands, gated deploys on `build-and-test` + `docker-build` (with `CRITICAL,HIGH` Trivy enforcement on both images), added backend `tsc` & tests to PR checks, and isolated `contents: write` permissions.
- Refactored `AppContext` to derive `inventory` solely from `profile.inventory`, isolate toast updates into `ToastContext`, serialize sync operations with stale-pull protection, and lazy-load `BACGraph`.
- Updated `README.md`, `docker/.env.example`, `.env.example`, `monitoring/gatus.yaml`, `make-patch-release.md`, `tests/pentest.sh`, and `tests/performance.js` to match the Caddy + `/api/v1` architecture.

### Fixed
- **CI Docker port conflict**: Parameterized host ports in `docker-compose.yml` (`HTTP_PORT`, `HTTPS_PORT`) and configured CI `docker-build` smoke checks to bind ephemeral ports `18080`/`18443`, preventing `0.0.0.0:443/tcp: address already in use` failures on GitHub runners.
- **Physiological BAC model**: Replaced non-causal absorption math with causal two-compartment forward integration so `calculateTimeToZero`, `isUserSober`, `peakBAC`, `generateBACGraphData`, `Dashboard` predictions, and sober notifications no longer report false "Sober / 0h" right after drinking.
- **Cross-account data leakage & sync loss**: `signOut` now wipes local state and `localStorage`; `pullFromCloud` handles `404` for new self-hosted users, updates `profileRef.current` synchronously, and aborts overwrite when `pushToCloud` fails.
- **SSRF & security hardening**: Enforced HTTPS + allowlisted Web Push hosts and endpoint equality on push subscription registration/delivery; rejected placeholder `JWT_SECRET`/`ENCRYPTION_SECRET`; eliminated login timing side-channel; verified user existence on `/auth/refresh`; added AAD binding (v2) in `crypto.ts`; guarded `/api/metrics*`; added rate limits & per-user caps across `/data`, `/keys`, `/push-subscriptions`, and Supabase Edge `api`.
- **Concurrency & idempotency**: Wrapped `POST /api/v1/bac` in a PostgreSQL transaction with `SELECT ... FOR UPDATE` and per-user `(user_id, key)` idempotency; wrapped `DELETE /api/v1/auth/me` in a transaction; added optimistic `updated_at` guards and chunked queries (fixing PostgREST `414 URI Too Long`) in `checkAlerts`.
- **Frontend error logging**: Fixed broken Supabase RLS inserts (auto-populating `user_id`), accepted `null` fields and HttpOnly `access_token` cookies in `/api/v1/logs`, and added client-side PII redaction.
- **UI/UX & accessibility bugs**: Fixed single full container bottle displaying "All bottles empty", allowed `0%` ABV in inventory, fixed immediate `onChange` clamping in `BodyMetricsForm`/`MetabolismPanel`, prevented `timestamp: NaN` in `DrinkLogger`, validated `PresetManager` edits, switched push check/delete to proxy-safe query params, fixed `ErrorBoundary` recovery, and replaced `window.confirm` / clickable `div` with accessible controls.

### Removed
- Removed tracked `supabase/.temp/*` CLI metadata files from Git index and added `supabase/.temp/`, `backups/`, and key files to `.gitignore`.
- Removed unused `public/icons.svg`, dead `supabase/functions/check-alerts/test-webpush.ts`, dead `sync` handler in `src/sw.ts`, dead `TOKEN_KEY`/`clearToken` in `src/utils/api.ts`, and conflicting `@types/pino` from `server/package.json`.
