### Added

### Changed

### Fixed
- Split `sipwise-frontend` Trivy scanning in CI into `CRITICAL,HIGH` for Alpine OS packages (`vuln-type: os`) and `CRITICAL` (`ignore-unfixed: true`) for upstream prebuilt `usr/bin/caddy` Go stdlib libraries so un-rebuilt upstream Caddy Go HIGH advisories do not block deploys.

### Removed
