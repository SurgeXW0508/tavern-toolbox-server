# Business Collection (`business.collections`)

The Business module (`src/business/`) depends on Core and `node:sqlite` (`Node >=22.13`), independently of Network and Sharp. Its generic `BusinessStore` (`tavern-toolbox-server/business-v1/collections.sqlite`, `0700` directory, `PRAGMA user_version = 1`) manages per-ST-user namespaces with integer revision CAS, `2 MiB` document ceilings, and optional one-way consumer migrations. Outfit domain validation lives in `src/business/outfit.js`. Note that `localization.characters` also persists its private `character-localization-v2` namespace (schema `1`) inside `BusinessStore`, exposed exclusively via `/v1/localization/*`.

## Outfit Business Schema 2, per-chat wear split and `wearCutover`

The registered `business.collections` consumer is `outfit` at **Outfit Business Schema 2** (independent of `.ttoutfit` export package versions and browser-local IndexedDB schemas):

- **Library document (`business-v1/collections.sqlite`, namespace `outfit`, schema `2`)**: stores shared `assets` (Wardrobe, Outfit, Kit, Item), `persons`, and — prior to `wearCutover` — legacy `wearStates` (`wearStateVersion: 2` with ordered simultaneous `outfitComponents: [{outfitId, kitId}]`, Scene Wardrobe candidates, and disjoint atomic Item `extraItemIds` / `removedItemIds`). Asset `mediaRef` values accept only `{ "provider": "server", "assetId": "<UUID>" }` or `null`; newly added or changed `mediaRef` entries must exist under the same ST user, while already-stored broken references stay editable for repair. Deleting or replacing Outfit records never triggers Media hard deletion.
- **Composite `chat-v2` asset scopes**: chat-scoped Outfit assets support both legacy `scope: {type: "chat", id}` (including rewritten `chat-v2:<hash>` IDs) and composite `scope: {type: "chat-v2", id, chat: {kind: "character"|"group", owner, chat}}`, isolating chat-local clothes across different character cards that share a chat filename.
- **One-way `1 → 2` read migration**: opening an existing schema-`1` `outfit` row at `schemaVersion=2` (`read`, `meta`, or internal Reference Provider enumeration) acquires `BEGIN IMMEDIATE`, re-verifies the stored version, validates the schema-`1` payload, converts single-outfit wear states to `outfitComponents`, validates the schema-`2` output and `2 MiB` ceiling, and increments `revision` once. Unknown versions or corrupt rows fail closed (`BUSINESS_SCHEMA_INCOMPATIBLE` / `BUSINESS_DATA_INVALID`) without resetting data.
- **Per-chat wear split & `wearCutover`**:
  - Cross-device host-to-person mappings (`character:*` / `persona:*` → `personId`, soft references, `≤500` entries) live in `account.documents` consumer `outfit-bindings` (schema `1`, `64 KiB`).
  - Per-chat wear states live in `account.records` consumer `outfit-chat-wear` (schema `1`, `256 KiB` / `10,000` records / `64 MiB`, non-deletable), keyed by triplet `{kind, owner, chat}` with per-chat CAS, chat-level `paused`, per-person `lifecycle` (`persistent | once | paused`), `onceToken` / `consumedOnceToken`, and `sceneOutfitIds`.
  - `POST /v1/business/collections/outfit/wear-cutover` atomically records `_wear_cutover:outfit` under `expectedRevision` CAS, clears legacy `wearStates` (failing closed with `BUSINESS_WEAR_LEGACY_PRESENT` 409 if non-empty and `clearLegacyWearStates !== true`), and optionally rewrites legacy `chat` asset scopes to `chat-v2:<hash>` (`chatScopeRewrites`, `≤5000` entries). Cutover is idempotent once active; thereafter `PUT /v1/business/collections/outfit` rejects any non-empty `wearStates` with `BUSINESS_WEAR_MIGRATED` (409).

Backup and one-way rollback rules (`outfit` schema `2` and `wearCutover` cannot be reverted by code checkout) are in [README — Releases, backup & rollback](../README.md#releases-backup--rollback).

## Protocol 1.0 routes

All routes require an authenticated ST session and `X-TTB-Protocol: 1.0`, returning private `no-store` / `nosniff` JSON envelopes. `PUT` and `POST` additionally require trusted Origin and active ST session CSRF.

| Operation | Route | Semantics |
| --- | --- | --- |
| `meta` | `GET /v1/business/collections/:namespace/meta?schemaVersion=2` | Lightweight `{namespace,schemaVersion,revision,wearCutover,wearCutoverAt,updatedAt}` freshness check without downloading the full library (runs `1 → 2` migration if needed) |
| `read` | `GET /v1/business/collections/:namespace?schemaVersion=2` | Full `{namespace,schemaVersion,revision,document,wearCutover,wearCutoverAt,updatedAt}` (`revision: 0` empty default when uninitialized) |
| `commit` | `PUT /v1/business/collections/:namespace` | `{schemaVersion:2,revision,document}` under exact CAS (`BUSINESS_CONFLICT` 409 on stale revision; `BUSINESS_WEAR_MIGRATED` 409 if `wearStates` non-empty after cutover) |
| `wearCutover` | `POST /v1/business/collections/:namespace/wear-cutover` | `{schemaVersion:2,expectedRevision,clearLegacyWearStates,chatScopeRewrites?}` → `{...,wearCutover:true,wearCutoverAt,clearedCount,rewrittenScopeCount}` |

## Outfit Video coordination

`assets[].mediaRef` in `business-v1` remains image-only; video attachments live in `outfit-video-v1/relations.sqlite` under `outfit.video` 1.0. Only Outfit Asset ID-set changes invoke `outfitAssetLifecycle` under the per-user Reference Coordinator (removing already-absent owners pre-commit, cleaning newly deleted owners post-commit, and blocking deleted-ID reuse if prior cleanup cannot complete); ordinary metadata, image, person, or wear edits do not touch `outfit-video-v1`. Full semantics are in [Video — Server Outfit Video](VIDEO.md#server-outfit-video).

## Verification boundaries

Automated unit, SQLite, HTTP, and paired cross-repo suites verify CAS races, `1 → 2` migration rollback on fault, atomic `wearCutover` + `chatScopeRewrites`, `outfit-chat-wear` / `outfit-bindings` isolation, MediaRef ownership, and ST host middleware compatibility.
