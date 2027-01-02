# Media Foundation and Governance

`media.assets`, `localization.characters`, and `media.governance` provide user-isolated image storage and reference-aware lifecycle management under Protocol 1.0. Current Server Consumers are **Character Localization**, **Server Outfit**, **Worldbook Media**, **Genesis**, and **Video Posters**; browser-local IndexedDB stores remain independent and are never auto-migrated. Every Consumer persists only `{ "provider": "server", "assetId": "<UUID>" }` — never HTTP URLs, content digests, or filesystem paths.

## Runtime and policy budgets

Runtime requirements (`Node >=22.13` with `node:sqlite` plus native `sharp` load verification via `npm ci --omit=dev --ignore-scripts`) and top-level `tavern-toolbox-server.config.json` placement are documented in [README — Install](../README.md#install-for-official-sillytavern-web). Optional `media` fields must be positive safe integers; invalid `media` configuration disables Media only without affecting Core or Network:

| Field | Default | Configurable ceiling |
| --- | --- | --- |
| `maxBytes` | `64 MiB` | `256 MiB` (Remote Import must also pass `network.maxBytes`) |
| `quotaBytes` | `2 GiB` per ST user | `1 TiB` per ST user |
| `maxDimension` | `8192` | `8192` |
| `maxPixels` | `24 Mi` pixels | `24 Mi` pixels |
| `maxFrames` | `64` | `64` |
| `maxFramePixels` | `48 Mi` aggregate frame pixels | `48 Mi` aggregate frame pixels |
| `maxConcurrentImports` | `2` globally | `2` globally |

Format profile: static JPEG, PNG, WebP, GIF, and animated GIF Originals are supported; animated WebP, APNG, raw AVIF import (`415 UNSUPPORTED_MEDIA_TYPE`), SVG (rejected by signature check before Sharp), Video, Audio, and arbitrary files are rejected. Policy edits take effect on restart.

## Storage and durability

Each authenticated `req.user.directories.root` owns `tavern-toolbox-server/media-v1/` (`0700` directories: `originals/`, `derived/`, `staging/`, and `0600` `metadata.sqlite` at `PRAGMA user_version = 1`). `metadata.sqlite` records opaque `id`, internal SHA-256 `digest`, authoritative `mime`, `original_size`, dimensions, `frame_count`, `created_at`, `derived_size`, and `derived_state` — never image bytes.

- Originals are immutable and deduplicated per ST user by content digest (re-importing identical bytes verifies the existing Original is healthy before returning its `MediaRef`).
- Within one ST user, `media-v1/` is a shared Asset Pool with no per-consumer subdirectories or copies; unlinking a consumer never deletes an asset, and no automatic orphan GC exists.
- Missing or modified Original bytes fail closed with `MEDIA_CORRUPT` (never silently re-fetched); unknown higher `user_version` fails closed with `INCOMPATIBLE_SCHEMA`. Stopped backup and rollback rules (`metadata.sqlite` + `originals/` canonical; `derived/` rebuildable) live in [README — Releases, backup & rollback](../README.md#releases-backup--rollback).

## `media.assets` operations and host upload invariant

Wire routes are summarized in [Protocol](../protocol/README.md#media-localization--governance). JSON calls require `X-TTB-Protocol: 1.0` (mutations also require trusted Origin + ST session CSRF); binary `GET /v1/media/assets/:id/{original,thumbnail}` requires the authenticated ST session and returns `Cache-Control: no-store` + `X-Content-Type-Options: nosniff` (when `X-TTB-Media-Scope: genesis-context-v1` is supplied on `localImport` or binary `read`, exact `X-TTB-Context` is also enforced).

- **Host middleware route invariant (`POST /v1/media/import/local`)**: SillyTavern's global body parsers run before plugin routers and may leave an own-property-empty plain `{}` `req.body` placeholder without consuming raw binary streams. The route accepts only `req.body === undefined`, that exact empty plain `{}` placeholder on an unread stream, or a `Buffer`, then streams and enforces `Content-Length` and `media.maxBytes` itself — failing closed (`400 INVALID_REQUEST` / `413 MEDIA_TOO_LARGE`) on consumed streams, populated/non-plain bodies, empty uploads, or length mismatches.
- **Bounded presentation read (`GET /v1/media/presentation?assetIds=<JSON array>`)**: context-bound read accepting `1..48` unique UUIDs (`≤2000`-char query, no Origin/CSRF required). Runs one parameterized SQL `SELECT` returning `{items:[{assetId,width,height,animated}],missingAssetIds}` without file I/O, health claims, or reference analysis.
- **Legacy & maintenance endpoints**: `DELETE /v1/media/assets/:id` (legacy single-asset delete, superseded in the UI by `POST /v1/governance/delete`) still runs full coordinator-locked reference analysis; `POST /v1/media/maintenance/cleanup` removes only physical orphan files and `>24h` staging `.tmp` files.

## Governance and Reference Provider architecture (`media.governance`)

Core (`src/core.js`) registers **5** Consumer-owned Image Reference Providers regardless of transient runtime state:

| Provider ID | Consumer | Source store & semantics |
| --- | --- | --- |
| `localization` | `character` | `business-v1/collections.sqlite` (`character-localization-v2`, schema 1): active + detached Character Scopes keyed by PNG `hostId` + `create_date` |
| `outfit` | `outfit` | `business-v1/collections.sqlite` (`outfit`, schema 2): image-bearing Wardrobe, Outfit, Kit, Item, and Person records |
| `worldbook` | `worldbook` | `worldbook-v1/worldbook.sqlite` (schema 4): Material Cover and Gallery references (`contextBound: true`) |
| `genesis` | `genesis` | `account-records-v1/records.sqlite` (schema 2): bounded thread-attachment projection with active thread revision/count verification |
| `video-posters` | `video` | `video-v1/metadata.sqlite` (schema 2): manual `poster_asset_id` bindings (enumerated even when `video` roots are disabled) |

`src/governance/` knows only the common Group/Reference contract (opaque IDs, labels, `active`/`detached` lifecycle, revision, supported actions, `referencedAt`, and `MediaRef`). Any provider error, timeout (`10 s`), or corrupt/incompatible DB marks analysis `complete: false` (`REFERENCE_ANALYSIS_INCOMPLETE`), never an empty scan.

- **State & pagination**: Asset state precedence is `active` → `detached` → (`complete ? unreferenced : unknown`). Missing metadata rows surface as Broken References in group/detail queries; corrupt Originals keep their reference state while detail health checks verify SHA-256 bytes on demand.
  - `GET /v1/governance/assets` computes reference maps in memory, then executes filtering, total counting, sorting (`newest`, `oldest`, `largest`, `smallest`, and `recent` via `WITH recent_refs AS MATERIALIZED (...)` + optional `preferConsumer`), pre-pagination `animated=true` (`frame_count > 1`), and `LIMIT/OFFSET` (`1..48`, default `24`) in SQLite (`MediaStore.browse`), hydrating `primaryReference` / `lastReferencedAt` only for returned rows.
  - `GET /v1/governance/summary` scans `media.catalog()` + `analysis()`, while `groups` and `groupOverview` intersect `SELECT id FROM assets` (`catalogIds`) with provider groups (excluding active zero-reference groups from browse lists while retaining them in exact reads and mutation checks) and slice `groups` in memory.
- **Coordinated writes & deletion**: all participating Consumer reference writes (`localization`, `outfit`, `worldbook.media`, `genesis`, `video-posters`) and hard deletes (`POST /v1/governance/delete` for `1..48` unique IDs, `POST /v1/governance/groupAction` with `cleanup: true`, and `DELETE /v1/media/assets/:id`) serialize per ST user through `createReferenceCoordinator()` (requiring **one active ST process** per shared data volume). Hard deletion always runs a fresh complete analysis inside the lock and refuses active, detached, or incomplete states; browse summaries never authorize deletion.

## Verification boundaries

Automated tests cover image signature/complexity limits, animated GIF, concurrent dedupe and quota races, cross-user isolation, host middleware upload placeholders, proxy failure recovery, SQL `MATERIALIZED` governance paging, and coordinator-locked race protection across all 5 Reference Providers.
