# Tavern Toolbox Server

Current release baseline is **Server v0.20.0 / Protocol 1.0** (paired with Frontend **v0.66.x**; see [Release notes](#release-notes)).

Start with [Server contribution rules](AGENTS.md). Architecture, host boundaries and scalability rules: [Engineering](docs/ENGINEERING.md). Public wire contracts: [Protocol](protocol/README.md). Domain & security guides: [Business](docs/BUSINESS-COLLECTION.md), [Media & Governance](docs/MEDIA-FOUNDATION.md), [Worldbook](docs/WORLDBOOK.md), [Video](docs/VIDEO.md), [Privacy & Security](docs/PRIVACY-AND-SECURITY.md).

All durable per-ST-user data lives under `<ST user root>/tavern-toolbox-server/` (`account-documents-v1/`, `account-records-v1/`, `ai-connections-v1/`, `business-v1/`, `media-v1/`, `worldbook-v1/`, `video-v1/`, `outfit-video-v1/`, `audio-sources-v1/`, `audio-assets-v1/`, `audio-library-v1/`, `preferences-v1/`). Include the entire per-user directory in stopped/consistent ST user-data backups before upgrading **Server → Frontend** and refreshing all clients. Ordinary frontend backups, Local `.worldbook-control` packages and Server-mode `.ttoutfit` do not include these SQLite stores. Restore only with SillyTavern stopped; never replace a live SQLite file.

## Release notes

Server **v0.20.0**, paired with Frontend **v0.66.0** — Outfit Per-Chat Wear Storage Split (`outfit-chat-wear`), Cross-Device Host Bindings (`outfit-bindings`), Lightweight Collection Metadata (`meta`), Atomic Wear Cutover (`wearCutover` with `chatScopeRewrites`), and Composite `chat-v2` Asset Scopes. Protocol **1.0** and all underlying SQLite store versions remain unchanged.

- **Outfit Per-Chat Wear Records & Host Bindings (`src/account-consumers.js`, `src/account-documents/outfit.js`)**:
  - Registers `outfit-chat-wear` (`account.records`, schema 1, `256 KiB` / `10,000` records / `64 MiB`, non-deletable) storing per-chat wear state independently from the outfit library with triplet chat identity (`{kind, owner, chat}`), chat-level `paused`, per-person `lifecycle` (`persistent | once | paused`), `onceToken` / `consumedOnceToken`, `sceneOutfitIds`, and per-chat CAS isolation.
  - Registers `outfit-bindings` (`account.documents`, schema 1, `64 KiB`, up to `500` explicit `character:*` / `persona:*` -> `personId` mappings) shared across devices with soft references.
- **Business Collection `meta`, Atomic `wearCutover` & Composite `chat-v2` Scopes (`src/business/index.js`, `src/business/routes.js`, `src/business/store.js`, `src/business/outfit.js`)**:
  - Adds lightweight `GET /v1/business/collections/:namespace/meta?schemaVersion=2` returning `{namespace, schemaVersion, revision, wearCutover, updatedAt}` so empty chats and pre-send freshness checks avoid downloading the full outfit library when unchanged.
  - Adds `POST /v1/business/collections/:namespace/wear-cutover` atomically activating `wearCutover` under `expectedRevision` CAS, clearing legacy `wearStates`, rejecting subsequent legacy wear writes (`BUSINESS_WEAR_MIGRATED` / `BUSINESS_WEAR_LEGACY_PRESENT`), and supporting optional atomic `chatScopeRewrites` to upgrade legacy chat-scoped assets to composite `chat-v2` scopes (preventing same-`chatId` leakage across different character cards).
- **Upgrade, rollback & compatibility**: back up `<ST user root>/tavern-toolbox-server/` with SillyTavern stopped, upgrade **Server → Frontend**, and refresh all clients. Older frontends continue reading `outfit` schema 2 until an account explicitly runs the one-way `wearCutover` migration; once cut over, legacy clients attempting to write `wearStates` fail closed (`BUSINESS_WEAR_MIGRATED`). Rolling back across an already-executed cutover requires restoring the matching stopped pre-upgrade backup.
- **Verification scope**: covered by full Server unit/SQLite/HTTP suites, syntax check, all-ref privacy audit, and cross-repo paired HTTP + SQLite Outfit migration/concurrency/backup suites. Real NAS + mobile multi-device deployment remains a real-device check.

## Capabilities & storage overview

Every optional capability is negotiated under Protocol 1.0 rather than hardcoded package versions; missing or misconfigured optional modules degrade independently without disabling Core discovery.

| Domain | Capabilities | Per-user storage (`<ST user root>/tavern-toolbox-server/...`) | Schema & key boundaries |
| --- | --- | --- | --- |
| Core & Network | `core.status`, `network.remoteFetch`, `network.policy` | Deployment config outside plugin (`tavern-toolbox-server.config.json`) | Trusted Origin + session CSRF; allowlist-only public unicast; OS-owned process lock for allowlist mutations |
| Account Documents | `account.documents` (15 consumers: Outfit ×2, Discovery ×2, Oracle ×6, Preset Workbench ×2, Genesis ×3) | `account-documents-v1/documents.sqlite` (0700/0600) | SQLite schema 1; per-consumer schema migrations + `reconcileCommit`; independent revision CAS |
| Account Records | `account.records` (29 consumers: Outfit ×1, Oracle ×21, Preset Workbench ×2, Genesis ×5) | `account-records-v1/records.sqlite` (0700/0600) | SQLite schema 2; per-record CAS, pagination, tombstones, Genesis image reference projection |
| AI Connections | `ai.connections` | `ai-connections-v1/connections.sqlite` (0700/0600) | Config/credential store only (no model proxy); list exposes `hasKey`, never API key; up to 64 profiles |
| Business & Outfit | `business.collections` (`read`/`commit`/`meta`/`wearCutover`), `outfit.video` | `business-v1/collections.sqlite`, `outfit-video-v1/relations.sqlite` | Business Storage 1 / Outfit Business Schema 2 (multi-outfit + atomic `wearCutover` & `chat-v2` scopes); Outfit Video Schema 1 (≤6 videos/owner) |
| Image Media & Governance | `media.assets`, `media.governance`, `localization.characters` | `media-v1/`, `business-v1/collections.sqlite` (`character-localization-v2`) | Immutable Originals + SQLite metadata; reference-aware delete across 5 Reference Providers under per-user coordinator; no automatic GC |
| Audio | `network.remoteAudio`, `preferences.audioRouting`, `audio.sources`, `audio.assets`, `audio.library` | `preferences-v1/`, `audio-sources-v1/` (schema 2), `audio-assets-v1/`, `audio-library-v1/` (schema 1) | Streaming relay & local Range playback; stable opaque Source URLs; explicit localization & orphan cleanup |
| Worldbook | `worldbook.core`, `worldbook.media`, `worldbook.video` | `worldbook-v1/worldbook.sqlite` | Worldbook Storage Schema 4 (`featureVersion: 2`: `global`/`column`/`filtered`/`folder`); ST owns entry body & runtime |
| Video | `video.catalog`, `video.sources`, `video.playback`, `video.progress` | `video-v1/metadata.sqlite` (+ external read-only NAS roots) | Video Schema 2; bounded single-directory discovery, Range streaming, manual posters & progress CAS |

## Install for official SillyTavern Web

Install a pinned release tag or reviewed commit into SillyTavern's `plugins/tavern-toolbox-server/` directory, install production dependencies, enable `enableServerPlugins: true` in SillyTavern's persistent config, and restart SillyTavern:

```bash
# Run inside the actual host/container runtime targeting plugins/tavern-toolbox-server/
node -v
npm ci --omit=dev --ignore-scripts
node -e "import('sharp').then(m => console.log(m.default.versions.sharp))"
```

Discovery uses `GET /api/plugins/tavern-toolbox-server/status` (bootstrap) and `GET /api/plugins/tavern-toolbox-server/v1/status` (`X-TTB-Protocol: 1.0`). In the frontend, inspect **设置 → 服务器与扩展能力**. If the plugin is absent, Toolbox operates in local mode.

- **Node & runtime requirements**: Core/Network require Node `>=20`; SQLite-backed modules require Node `>=22.13` (`node:sqlite`); Media additionally requires its locked native `sharp` binary to load inside the running container/OS. Unsupported optional modules degrade cleanly without disabling Core or Network.
- **Code & host isolation**: never copy user data into the plugin code directory (the plugin never writes inside its code folder). Uses a dedicated plugin ID, route prefix and config filename with no CORS or cross-origin mode; see [Host integration](docs/ENGINEERING.md#host-integration--adjacent-plugin-boundaries).
- **Ingress body limit & single process**: SillyTavern's global body parsers run before plugin routers — keep a bounded ingress request-body limit on your reverse proxy / host. Per-user reference coordinators and OS policy locks require **one active SillyTavern process** per shared data volume.

### Deployment administrator configuration

Optional administrator config lives at `<SillyTavern dataRoot>/tavern-toolbox-server.config.json` (or an explicit absolute path via `TAVERN_TOOLBOX_SERVER_CONFIG`). A missing default file uses safe defaults; a malformed top-level/core config or missing explicit `TAVERN_TOOLBOX_SERVER_CONFIG` reports `INVALID_CORE_CONFIG`, while invalid domain blocks (`network`, `media`, `audio`, `audioAssets`, `video`) degrade only their own module (`src/config.js`). Most policy edits take effect on restart (except `network.policy` admin allowlist mutations).

```json
{
  "schemaVersion": 1,
  "core": {
    "maxStatusResponseBytes": 262144,
    "allowedOrigins": ["https://example.com"]
  },
  "network": {
    "enabled": true,
    "transport": "http-proxy",
    "proxyUrl": "http://proxy.example.com:8080",
    "dnsResolution": "local",
    "destinationPolicy": "allowlist-only",
    "allowlist": ["example.com", "*.example.com"],
    "allowHttp": false
  }
}
```

- `core`: `allowedOrigins` (up to `8` exact `http:`/`https:` browser origins without credentials; required for unsafe POST/PUT/DELETE mutations alongside active ST session CSRF — omitting it preserves read-only operations while disabling mutations) and `maxStatusResponseBytes` (`4096`–`262144`, default `262144`).
- `network`: disabled by default. Transports are `"direct"` or explicit `"http-proxy"` (`http://` `proxyUrl`; never inherits ST's global proxy agents or falls back to direct). `destinationPolicy` is `"allowlist-only"` or `"restricted-public"`; `allowlist` accepts up to `128` canonical hosts or `*.example.com` subdomain wildcards (add apex domains separately); `allowHttp` defaults to `false`. `dnsResolution` defaults to `"local"` (resolves locally, rejects non-public-unicast IPs, pins approved IP); `"proxy"` is permitted **only** with `transport: "http-proxy"`, `destinationPolicy: "allowlist-only"`, and `allowHttp: false`, delegating DNS and private-IP egress blocking to the proxy via `CONNECT <hostname>:443` while preserving HTTPS/SNI/certificate checks. Transfer/concurrency defaults (ceilings): `maxBytes` `64 MiB` (`256 MiB`), `maxRedirects` `3`, `connectTimeoutMs` `5000`, `firstByteTimeoutMs` `10000`, `idleTimeoutMs` `10000`, `totalTimeoutMs` `30000`, `perUserConcurrency` `6` (`16`), `globalConcurrency` `12` (`32`), `requestsPerMinute` `180` (`600`).
  - `network.policy` UI allowlist mutations require trusted ST admin (`profile.admin === true`), Protocol 1.0, Origin + CSRF, revision CAS, default config path (`TAVERN_TOOLBOX_SERVER_CONFIG` is read-only), and an OS-owned process lock.
- `media` (optional): image import/storage budgets — `maxBytes` `64 MiB` (ceiling `256 MiB`), `quotaBytes` `2 GiB`/user (ceiling `1 TiB`), `maxDimension` `8192`, `maxPixels` `24 Mi`, `maxFrames` `64`, `maxFramePixels` `48 Mi`, `maxConcurrentImports` `2`. Remote import must satisfy both `network.maxBytes` and `media.maxBytes`; see [Media & Governance](docs/MEDIA-FOUNDATION.md).
- `audio` (optional): remote audio relay (`network.remoteAudio`) budgets, independent of image fetch slots — `maxResourceBytes` `256 MiB` (ceiling `1 GiB`), `connectTimeoutMs` `5000`, `firstByteTimeoutMs` `10000`, `idleTimeoutMs` `30000` (ceiling `60000`), `perUserConcurrency` `4`, `globalConcurrency` `16`, `requestsPerMinute` `240`, `accessPerMinute` `120`, `perUserAccess` `64`, `globalAccess` `1024`, `accessTtlMs` `1800000` (ceiling `3600000`).
- `audioAssets` (optional): localized audio storage (`audio.assets`) — `quotaBytes` `4 GiB`/user (ceiling `1 TiB`), `maxBytes` `256 MiB` (ceiling `1 GiB`), `perUserConcurrency` `2`, `globalConcurrency` `4` (up to `4096` Assets and `512` Sources per user).
- `video` (optional): `maxBytes` `8 GiB` (ceiling `64 GiB`) and read-only `roots` (`≤16` roots, `≤128` trusted ST handles/root). Missing `video` disables Video with zero filesystem scans; see [Video](docs/VIDEO.md).
- `ai.connections` (per-user SQLite, no config block): stores up to `64` profiles (`256` models/profile, `32 KiB`/profile, `240 KiB` list, `8192`-char plaintext API key in `0700`/`0600` storage); protect NAS backups as credentials.

## Releases, backup & rollback

Merging a reviewed version bump to `main` runs `.github/workflows/release.yml`: it verifies `package.json` and both root `package-lock.json` versions match, runs `npm ci --ignore-scripts`, `npm run audit:privacy`, and `npm run check`, extracts `## Release notes`, creates an immutable annotated `vX.Y.Z` tag, and publishes + checksum-verifies the GitHub Release archive and `SHA256SUMS`. `.github/workflows/cleanup-merged-branches.yml` then deletes only the merged PR branch whose unchanged head is contained in `main`.

- **Backup**: stop SillyTavern (or take an atomic filesystem snapshot) and back up the entire `<ST user root>/tavern-toolbox-server/` directory together (including SQLite sidecars) plus `tavern-toolbox-server.config.json`. Back up external NAS video directories separately. Never copy or overwrite live SQLite files.
- **Upgrade order**: back up stopped data and config → upgrade **Server** (`npm ci --omit=dev --ignore-scripts`) → verify Server starts → upgrade **Frontend** → refresh all open clients.
- **Rollback**: pin Server to a previous release tag or commit. Code checkout never downgrades migrated SQLite schemas or one-way cutovers; when crossing any non-reversible boundary below, stop SillyTavern and restore the matching pre-upgrade backup across all linked stores (never delete `account-documents-v1/` or `account-records-v1/`).

### Storage schema & rollback table

| Store / config (`<ST user root>/tavern-toolbox-server/...` unless noted) | Current schema | Code-only rollback? | Rollback & cross-store notes |
| --- | --- | --- | --- |
| `<ST dataRoot>/tavern-toolbox-server.config.json` | `schemaVersion: 1` | Conditional | Remove `network.dnsResolution` (or restore config backup) before rolling back to `<= v0.19.0`; older parsers reject unknown `network` keys and degrade `network` |
| `account-documents-v1/documents.sqlite` | SQLite `1` (15 consumers; `oracle-diagnosis-settings` v2) | Conditional | Consumer migrations (`1 → 2`) are one-way; restore stopped backup if reverting below a migrated consumer schema |
| `account-records-v1/records.sqlite` | SQLite `2` (29 consumers; `oracle-advisor-story` v2; Genesis projection) | Conditional | Consumer `1 → 2` migrations are one-way; retired record consumers leave existing rows untouched on disk (see [Compatibility notes](protocol/README.md#compatibility-notes)). Reverting below Genesis-aware Server forfeits Genesis image delete protection |
| `business-v1/collections.sqlite` | SQLite `1`; `outfit` doc `2` (`_wear_cutover:outfit`); `character-localization-v2` doc `1` | No after migration or `wearCutover` | Outfit `1 → 2` and `wearCutover` (plus `chat-v2` scope rewrites) are one-way; post-cutover legacy `wearStates` writes fail closed (`BUSINESS_WEAR_MIGRATED`). Restore stopped backup to revert |
| `outfit-video-v1/relations.sqlite` | SQLite `1` | Conditional | Reverting to a Server without `outfit.video` forfeits Outfit Video reference protection during `video.catalog` unregister |
| `media-v1/` (`metadata.sqlite`, `originals/`, `derived/`, `staging/`) | SQLite `1` | Yes (same schema) | `metadata.sqlite` + `originals/` are canonical (`derived/` is rebuildable). Reverting below any active Reference Provider (`worldbook`, `genesis`, `video-posters`) forfeits its hard-delete protection |
| `worldbook-v1/worldbook.sqlite` | SQLite `4` (`1 → 2 → 3 → 4`) | No across schema bump | Older Servers fail closed (`WORLDBOOK_SCHEMA_INCOMPATIBLE`); restore stopped backup |
| `video-v1/metadata.sqlite` (+ external read-only NAS roots) | SQLite `2` (`1 → 2`) | No to schema `1` | Plugin never modifies external NAS video files; back up NAS media separately |
| `audio-sources-v1/sources.sqlite` | SQLite `2` (`1 → 2`) | No to schema `1` | Back up and restore atomically alongside `audio-assets-v1/` and `audio-library-v1/` |
| `audio-assets-v1/`, `audio-library-v1/library.sqlite`, `preferences-v1/audio-routing.sqlite`, `ai-connections-v1/connections.sqlite` | SQLite `1` each | Yes (same schema) | Restore linked stores together with ST stopped; `ai-connections-v1` holds plaintext API keys |

## Development checks & privacy

Run `npm ci --ignore-scripts`, `npm run audit:privacy`, and `npm run check` (`npm test` + `npm run check:syntax`); see [Engineering](docs/ENGINEERING.md#development-checks--dependencies) for paired cross-repo test concurrency and platform notes, and [Privacy & Security](docs/PRIVACY-AND-SECURITY.md) before pushing.
