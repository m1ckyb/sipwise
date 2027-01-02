# Workflow & Changelog

CRITICAL: Every time you make a change to the codebase that affects functionality, user experience, or configuration (features, bug fixes, refactoring, style updates), you MUST follow these steps:

    Update unreleased.md:
        Format: Follow the Keep a Changelog convention.
        Categories: Use sub-headers like ### Added, ### Changed, ### Fixed, ### Removed.
        Content: Be concise but descriptive. Explain what changed and why.
        Process: Perform the unreleased.md update in the same turn as the code changes.

    Update README.md:
        Ensure the documentation reflects any changes to features, configuration, or usage.
        Perform this update in the same turn as the code changes.

    Verify Local Build:
        After making changes, always run the build command to ensure the project compiles successfully and verify the fix/feature.
        Command: npm run build

    Git Push Restriction:
        NEVER push code to GitHub (e.g., git push) unless the user explicitly instructs you to do so.
        Only commit changes locally unless told otherwise.

# Release Process

When requested to "Make a dev release":

    Push to Dev: Push the current code to the dev branch.

When requested to "Make a release" (or "Make an RC release" / "Make a patch release"), the following steps must be performed on the dev branch based on Calendar Versioning (`YYYY.M.PATCH`):

    Determine New Version: Read the current version from VERSION.txt and compare against the current year (`YYYY`, 4-digit) and month (`M`, 1–12 with no leading zero so `package.json` stays npm-compatible):
        - Format: `YYYY.M.PATCH` (e.g., `2027.1.0`, `2027.1.1`, `2027.2.0`), where `PATCH` starts at `0` each calendar month and increments by `1` for each subsequent release in the same month.
        - For a final release:
            - If the current version in VERSION.txt is an RC for the current `YYYY.M` (e.g., `2027.1.0-rc2`), the new version strips the `-rcW` tag (e.g., `2027.1.0`).
            - Else if the current version in VERSION.txt is already in the current `YYYY.M` (e.g., `2027.1.0`), increment `PATCH`: `YYYY.M.(PATCH+1)` (e.g., `2027.1.1`).
            - Otherwise (new month/year, or transitioning from legacy SemVer), start at `YYYY.M.0` (e.g., `2027.1.0`).
        - For a Release Candidate (RC) release:
            - If the current version IS already an RC for the current `YYYY.M` (e.g., `2027.1.0-rc1`), increment the RC count: `YYYY.M.PATCH-rc(W+1)` (e.g., `2027.1.0-rc2`).
            - Otherwise, compute the next target `YYYY.M.PATCH` using the final-release rule above and append `-rc1` (e.g., `2027.1.0-rc1` or `2027.1.1-rc1`).
            - Note: RC releases must always be tagged as a pre-release on GitHub (using the `--prerelease` flag).

    Update CHANGELOG.md:
        Create a new version heading with the new version number and current date (e.g., `## [2027.1.0] - 2027-01-02`).
        Move only the content from unreleased.md that hasn't been released yet into this new section.
        Note: If making a final release, check for any previous `-rc` releases belonging to this version cycle and aggregate/add their changes to the new release changelog section.
        CRITICAL: Ensure you do not duplicate entries already present in older versions of CHANGELOG.md.
        Do not add an [Unreleased] section back to the top of CHANGELOG.md.

    Clear unreleased.md: After moving the content, reset unreleased.md to an empty state (or just the sub-headers) to prevent those changes from being included in the next release.

    Update VERSION.txt: Change the content of VERSION.txt to the new version number.

    Update package versions: Change the "version" field in `package.json`, `package-lock.json`, `server/package.json`, and `server/package-lock.json` to match `VERSION.txt`. The ProfileSettings page and `/api/health` read these fields to display the version number (e.g., `SipWise v2027.1.0`).

    Update Documentation: Review README.md and other docs to reflect new features or significant changes.

    Push to Dev: Commit and push all release-related changes to the dev branch.

    Merge to Main: Checkout main, merge dev, and push to origin main.

    GitHub Release: Use the gh CLI to create a release/pre-release on GitHub, using the notes extracted from the changelog.
        Command: `gh release create vYYYY.M.PATCH --title "vYYYY.M.PATCH - Description" --notes "content from changelog"` (add `--prerelease` for RC releases)
