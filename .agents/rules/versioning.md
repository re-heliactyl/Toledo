# File & Platform Versioning

Maintain consistent file versions, platform build levels, and release dates across updates.

## When this applies

- Editing any module containing a `HeliactylModule` manifest or an explicit `version` field.
- Preparing commits or delivering feature updates, bug fixes, or refactors.
- Updating configuration files (`server-toledo/config.toml`, `example_config.toml`).

## Rules

### 1. Module-level version bump
- Whenever a module in `server-toledo/modules/` (or any file with an explicit `version` property) is modified:
  - **Patch bump (`+0.0.1`)**: for bug fixes, performance optimizations, refactoring, or dead code cleanup (e.g. `1.0.0` → `1.0.1`).
  - **Minor bump (`+0.1.0`)**: for new features, new API routes, or schema extensions (e.g. `1.0.1` → `1.1.0`).
- Always keep the version string in valid SemVer format (`major.minor.patch`).

### 2. Platform level and date in config.toml
- On each code change or commit touching project functionality, update `server-toledo/config.toml`:
  - Increment `platform_level` by `1` (e.g. `platform_level = 335` → `platform_level = 336`).
  - Update the inline comment date with the current date formatted as `DD-MM-YYYY`:
    ```toml
    platform_level = 336 # channel: development - 09-10-2026 (Toledo)
    ```
- Keep `example_config.toml` synchronized when global configuration structure or release defaults change.

### 3. Application version consistency
- If the global platform version changes, keep `server-toledo/config.toml`, `server-toledo/app.ts` (`VERSION`), and `server-toledo/package.json` aligned.

### 4. Active Releases & SemVer Progression
- **NEVER** keep the platform version indefinitely frozen on a static release (such as `10.0.0`).
- **ALWAYS** bump the platform version when delivering milestones:
  - **Minor release (`X.Y.0`)**: Whenever completing architecture overhauls (e.g. 100% Zod validation, OpenAPI 3.1 contracts, TypeScript transitions), adding major modules, or shipping cross-platform SDKs.
  - **Patch release (`X.Y.Z`)**: For regular production bug fixes, security hardening, or route enhancements.
- Keep `VERSION` in `server-toledo/app.ts`, `server-toledo/package.json`, `server-toledo/config.toml`, `server-toledo/example_config.toml`, and `server-toledo/openapi.json` strictly synchronized on every release.
- Prepare release notes and tags systematically instead of accumulating unversioned changes on `main`.

### 5. Automated GitHub Release Pipeline
- Whenever `server-toledo/package.json` has its `version` bumped and pushed to `main`:
  - GitHub Actions automatically parses the new SemVer version.
  - Automatically creates and pushes the Git tag `vX.Y.Z`.
  - Automatically creates the GitHub Release with generated changelog notes.
  - Automatically attaches `openapi.json` as a release asset for client apps (Swift, C#, Web).

### 6. Proactive Release Recommendation
- Whenever the agent judges that a meaningful release threshold has been reached — for example:
  - A completed feature, UI/system rework, or architecture milestone (→ **minor** bump `X.(Y+1).0`).
  - A batch of verified production bug fixes, security patches, or performance optimizations (→ **patch** bump `X.Y.(Z+1)`).
  - Changes that the in-app **System Updater** (GitHub Releases channel) needs to distribute to self-hosted / Docker instances.
- The agent MUST **proactively propose cutting and pushing a new version** to the user (stating the recommended SemVer bump, e.g. `11.0.0 → 11.1.0`, and a 2–3 line changelog summary).
- Before pushing the version bump to `main` (which triggers the live GitHub Release & System Updater detection):
  1. Ensure `pnpm run typecheck`, `pnpm run test` (backend), `pnpm run build` (frontend), and `pnpm run openapi:generate` all pass.
  2. Synchronize the version across `server-toledo/package.json`, `server-toledo/app.ts`, `server-toledo/config.toml`, `server-toledo/example_config.toml`, and `server-toledo/openapi.json`.
  3. Ask the user for a quick go-ahead before running `git push` (unless the user already explicitly asked to ship/release it).
