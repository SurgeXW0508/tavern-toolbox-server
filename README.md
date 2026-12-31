# Tavern Toolbox Server

Current formal baseline is **Server v0.20.0 / Frontend v0.66.0 / Protocol 1.0**.

Start with [Server contribution rules](AGENTS.md). Architecture, scalability constraints and development rules: [Engineering](docs/ENGINEERING.md). Public wire contracts: [Protocol](protocol/README.md). Domain & security guides: [Business](docs/BUSINESS-COLLECTION.md), [Media & Governance](docs/MEDIA-FOUNDATION.md), [Worldbook](docs/WORLDBOOK.md), [Video](docs/VIDEO.md), [Privacy & Security](docs/PRIVACY-AND-SECURITY.md).

All durable per-ST-user data lives under `<ST user root>/tavern-toolbox-server/` (including `account-documents-v1/documents.sqlite`, `account-records-v1/records.sqlite`, `ai-connections-v1/`, `business-v1/`, `media-v1/`, `localization-v1/`, `worldbook-v1/`, `video-v1/`, `outfit-video-v1/`, `audio-sources-v1/`, `audio-assets-v1/`, `audio-library-v1/`, `preferences-v1/`). Include the entire per-user directory in stopped/consistent ST user-data backups before upgrading **Server → Frontend** and refreshing all clients. Ordinary frontend backups, Local `.worldbook-control` packages and Server-mode `.ttoutfit` do not include these SQLite stores. Restore only with SillyTavern stopped; never replace a live SQLite file.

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

## Previous release v0.19.1 — Optional Proxy DNS Resolution & Unified Proxy Transport Error Classification

Server **v0.19.1**, paired with Frontend **v0.65.3** — added optional `network.dnsResolution: "proxy"` (for `http-proxy` + `allowlist-only` + `allowHttp: false`) and unified `REMOTE_UNAVAILABLE` / `TRANSPORT_UNAVAILABLE` transport error classification isolating remote host failures from proxy health. Earlier releases (`v0.2.0`–`v0.19.0`) remain preserved in Git tags and GitHub Releases.

## Capabilities & storage overview

Every optional capability is negotiated under Protocol 1.0 rather than hardcoded package versions; missing or misconfigured optional modules degrade independently without disabling Core discovery.

| Domain | Capabilities | Per-user storage (`<ST user root>/tavern-toolbox-server/...`) | Schema & key boundaries |
| --- | --- | --- | --- |
| Core & Network | `core.status`, `network.remoteFetch`, `network.policy` | Deployment config outside plugin (`tavern-toolbox-server.config.json`) | Trusted Origin + session CSRF; allowlist-only public unicast; OS-owned process lock for allowlist mutations |
| Account Documents | `account.documents` (15 consumers: Outfit ×2, Discovery ×2, Oracle ×6, Preset Workbench ×2, Genesis ×3) | `account-documents-v1/documents.sqlite` (0700/0600) | SQLite schema 1; per-consumer schema migrations + `reconcileCommit`; independent revision CAS |
| Account Records | `account.records` (30 consumers: Outfit ×1, Oracle ×22, Preset Workbench ×2, Genesis ×5) | `account-records-v1/records.sqlite` (0700/0600) | SQLite schema 2; per-record CAS, pagination, tombstones, Genesis image reference projection |
| AI Connections | `ai.connections` | `ai-connections-v1/connections.sqlite` (0700/0600) | Config/credential store only (no model proxy); list exposes `hasKey`, never API key; up to 64 profiles |
| Business & Outfit | `business.collections` (`read`/`commit`/`meta`/`wearCutover`), `outfit.video` | `business-v1/`, `outfit-video-v1/relations.sqlite` | Business Storage 1 / Outfit Business Schema 2 (multi-outfit + atomic `wearCutover` & `chat-v2` scopes); Outfit Video Schema 1 (≤6 videos/owner) |
| Image Media & Governance | `media.assets`, `media.governance`, `localization.characters` | `media-v1/`, `localization-v1/` | Immutable Originals + SQLite metadata; reference-aware delete under per-user coordinator; no automatic GC |
| Audio | `network.remoteAudio`, `preferences.audioRouting`, `audio.sources`, `audio.assets`, `audio.library` | `preferences-v1/`, `audio-sources-v1/` (schema 2), `audio-assets-v1/`, `audio-library-v1/` (schema 1) | Streaming relay & local Range playback; stable opaque Source URLs; explicit localization & orphan cleanup |
| Worldbook | `worldbook.core`, `worldbook.media`, `worldbook.video` | `worldbook-v1/` | Worldbook Storage Schema 4 (featureVersion 2: global/column/filtered/folder); ST owns entry body & runtime |
| Video | `video.catalog`, `video.sources`, `video.playback`, `video.progress` | `video-v1/` | Video Schema 2; read-only NAS roots, bounded discovery, Range streaming, manual posters & progress CAS |

## Install for official SillyTavern Web

Install a pinned release tag or reviewed commit into SillyTavern's `plugins/tavern-toolbox-server/` directory, enable `enableServerPlugins: true` in SillyTavern's persistent config, and restart SillyTavern. Discovery uses `GET /api/plugins/tavern-toolbox-server/status` (bootstrap) and `GET /api/plugins/tavern-toolbox-server/v1/status` (`X-TTB-Protocol: 1.0`). In the frontend, inspect **设置 → 服务器与扩展能力**. If the plugin is absent, Toolbox operates in local mode.

- Do not copy user data into the plugin code directory; the plugin never writes into its own code folder.
- Coexists independently with third-party plugins (dedicated plugin ID, route prefix and config filename). No CORS or cross-origin TT connection is supported.
- **Node & runtime requirements**: Core/Network require Node `>=20`; SQLite-backed modules (`account-documents`, `account-records`, `ai-connections`, `business`, `media`, `worldbook`, `video`, `audio-*`, `preferences`) require Node `>=22.13` (`node:sqlite`), and Media additionally requires its locked `sharp` dependency.
- **Ingress body limit**: SillyTavern's global JSON parser runs before plugin routers; keep a bounded ingress request-body limit on your reverse proxy / host.
- **Single active ST process**: per-user write coordinators and OS policy locks are process-local, not distributed locks across multiple containers sharing one data volume.

### Deployment administrator configuration

Optional administrator config lives at `<SillyTavern dataRoot>/tavern-toolbox-server.config.json` (or an explicit absolute path via `TAVERN_TOOLBOX_SERVER_CONFIG`). A missing default file uses safe defaults; a malformed or explicitly missing file reports `INVALID_CORE_CONFIG` without silently weakening policy.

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

- `core.allowedOrigins`: exact trusted browser origins for unsafe POST mutations (not a CORS allowlist); omitting it disables mutations while preserving read-only status/data reads. Host session CSRF protection must also be active.
- `network`: disabled by default. Transports are `direct` or explicit `http-proxy` (never inherits ST's process-wide proxy agents, never falls back to direct on proxy failure). `dnsResolution` defaults to `"local"` (resolves hostnames locally, checks every IP against public unicast rules, and pins the approved IP); optional `"proxy"` is permitted **only** when `transport === "http-proxy"`, `destinationPolicy === "allowlist-only"`, and `allowHttp === false`, forwarding allowlisted HTTPS hostnames via `CONNECT <hostname>:443` so local Fake-IP or poisoned system DNS does not block proxy fetches while preserving TLS certificate/SNI checks. In `"proxy"` mode the configured proxy and egress are responsible for blocking private/loopback/link-local/reserved IPv4 and IPv6 destinations; prefer exact allowlist hosts and avoid broad wildcards on untrusted multi-tenant hosts. `*.example.com` matches subdomains only; add apex domains separately. Network and Media image byte limits default to `64 MiB` (configurable up to `256 MiB`); Media per-user quota defaults to `2 GiB` (up to `1 TiB`).
- `network.policy` UI mutations: requires trusted ST admin (`profile.admin === true`), Protocol 1.0, Origin + CSRF, revision CAS, and an OS-owned process lock (Linux abstract Unix IPC / Windows named pipe). Writable only against the default config path (`TAVERN_TOOLBOX_SERVER_CONFIG` paths are read-only). Successful allowlist edits persist and activate immediately; up to `maxHosts` (`128`) canonical hostnames.
- `audioAssets` (optional top-level policy): `quotaBytes` defaults `4 GiB` (ceiling `1 TiB`), `maxBytes` defaults `256 MiB` (ceiling `1 GiB`), `perUserConcurrency` `2`, `globalConcurrency` `4`; up to `4096` Assets and `512` Sources per user.
- `video` (optional top-level policy): see [Video](docs/VIDEO.md). Missing Video policy disables Video cleanly without scanning directories.
- `ai.connections`: stores plaintext API keys inside access-controlled `0700`/`0600` user SQLite (not encrypted at rest); treat NAS backups/snapshots as sensitive credentials. Up to `64` profiles, `256` models/profile, `32 KiB`/profile, `240 KiB` total list, `8192` chars/key.

## Releases, backup & rollback

Merging a reviewed version bump to `main` runs `.github/workflows/release.yml`: it asserts `package.json` and both root versions in `package-lock.json` match, runs `npm ci --ignore-scripts`, `npm run audit:privacy`, and `npm run check`, creates an immutable annotated `vX.Y.Z` tag, and publishes a GitHub Release with source zip + `SHA256SUMS`.

- **Backup**: stop SillyTavern (or take a consistent filesystem snapshot) and back up the entire `<ST user root>/tavern-toolbox-server/` directory together (including SQLite sidecars). Never copy or overwrite live SQLite databases.
- **Upgrade order**: back up stopped data and `tavern-toolbox-server.config.json` → upgrade **Server** → optionally add `"dnsResolution": "proxy"` after verifying the new Server starts → upgrade **Frontend** → refresh all open clients.
- **Rollback**: pin installation to a previous release tag or exact commit. If rolling back to Server `<= v0.19.0`, remove `network.dnsResolution` from `tavern-toolbox-server.config.json` (or restore the pre-upgrade config backup), because older versions reject unknown network keys and disable the `network` module while leaving other modules intact. A code tag does not roll back SQLite schema upgrades (`Outfit Business Schema 2`, `Worldbook Schema 4`, `oracle-diagnosis-settings` v2, `oracle-advisor-story` v2); restore a matching pre-upgrade stopped backup if reverting across schema versions, and never delete `account-documents-v1` or `account-records-v1`.

## Development checks & privacy

Run `npm ci --ignore-scripts` followed by `npm run audit:privacy` and `npm run check` (runs unit/HTTP tests plus `npm run check:syntax` across `index.js` and all files under `src/`). Production does not require the `openssl` CLI; two self-signed HTTPS tests skip if absent locally and run in full on Ubuntu CI.

See [Privacy & Security](docs/PRIVACY-AND-SECURITY.md). Always run `npm run audit:privacy` before pushing, and never commit real administrator configurations, private URLs or NAS diagnostics.
