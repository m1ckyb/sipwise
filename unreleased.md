### Added

### Changed
- Updated CI, frontend, and server dependencies across Dependabot PRs (#134, #135, #136):
  - `actions/download-artifact` from `7.0.0` to `8.0.2` in `.github/workflows/deploy.yml` and `.github/workflows/deploy-staging.yml` (#134)
  - `typescript-eslint` from `8.77.0` to `8.79.0` (#135)
  - Server dependencies (`hono` `5.0.5` → `5.0.7`, `node-cron` `4.6.1` → `4.7.0`, `tsx` `4.23.16` → `4.23.18`) (#136)

### Fixed
- Pinned Supabase CLI to `v3.8.0` (matching `--remote` v3 flags in `db push` and `functions deploy`) in `deploy.yml` and `deploy-staging.yml`.

### Removed
