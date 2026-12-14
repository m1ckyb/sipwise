### Added

### Changed
- Updated frontend and `/server` dependencies across Dependabot PRs (#107–#112):
  - `vite` from `8.4.1` to `8.4.2` (#107)
  - `typescript-eslint` from `8.74.0` to `8.75.0` (#109)
  - `@types/node` from `26.6.11` to `26.6.12` (root, #108; `/server`, #110)
  - `hono` from `4.13.23` to `5.0.1` (`/server`, #112)
  - `@types/node-cron` from `3.0.11` to `4.6.0` (`/server`, #111)

### Fixed
- Updated `server/src/index.ts` Prometheus metrics middleware to use `routePath(c, -1)` from `hono/route` instead of removed `c.req.routePath` for Hono v5 compatibility.

### Removed
