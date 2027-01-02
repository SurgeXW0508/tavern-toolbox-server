# Worldbook — Core, Media and Video 1.0

`worldbook.core`, `worldbook.media`, and `worldbook.video` implement Protocol 1.0 Worldbook management (`storageSchemaVersion: 4`, Summary `schemaVersion: 1`, `featureVersion: 2` with `candidateScopes: global|column|filtered|folder`, `reconcileVersion: 1`). Worldbook is independent of Outfit Business collections and registers separate Image (`worldbook`) and Video (`worldbook-video`) Reference Providers. Wire routes are listed in [Protocol](../protocol/README.md); backup and rollback rules are in [README — Releases, backup & rollback](../README.md#releases-backup--rollback).

## Storage, schema migrations (`1 → 2 → 3 → 4`) and native ST boundary

Each authenticated `context.userRoot` owns `tavern-toolbox-server/worldbook-v1/worldbook.sqlite` (`0700` directory, `0600` DB, `foreign_keys=ON`, `busy_timeout=1000`, `synchronous=FULL` on Node `>=22.13` `node:sqlite`). Connections open lazily per user and close on shutdown. No Worldbook Backup UI exists; operator backups require stopping SillyTavern.

Current SQLite schema is `PRAGMA user_version = 4`. New databases initialize `v1` (including empty builtins `xp-worldbook` and `fate-worldbook`, whose appearance and deletion are protected while contents remain editable) and advance sequentially through transactional `BEGIN IMMEDIATE` steps:

1. **`v1` (`src/worldbook/store.js`)**: `columns`, `folders`, `materials`, `material_details` (long `description` + precomputed Unicode-folded `description_folded` physically separated from card rows), `sources`, `tags` (with explicit `position`, including additive backfill for an early 2-column `tags` shape), and `commands` (durable receipts).
2. **`1 → 2` (`src/worldbook/features-schema.js`)**: `wb_bindings`, `wb_usage`, `wb_relation_versions`, `wb_companions`, `wb_presets`, `wb_preset_members`, plus insert/move/delete triggers keeping preset and companion revisions consistent.
3. **`2 → 3` (`src/worldbook/media.js`)**: `wb_media_versions` and `wb_media` (1 cover + up to 6 gallery server image references per Material, independent Media CAS).
4. **`3 → 4` (`src/worldbook/video.js`)**: `wb_video_versions` and `wb_video_attachments` (up to 6 ordered server video references per Material, independent Video CAS).

Each migration step preserves all existing IDs and records and rolls back cleanly on failure; unknown higher versions, non-empty unversioned databases, or missing tables/builtins fail closed (`WORLDBOOK_SCHEMA_INCOMPATIBLE` / `WORLDBOOK_DATA_INVALID`) without resetting data.

| Table group | Purpose |
| --- | --- |
| `columns`, `folders` | Column metadata/order/builtin flag (`revision`, `structure_revision`, `tree_revision`) and nested folders (`revision`, depth `≤16`) |
| `materials`, `material_details`, `tags` | Card placement/metadata (`source_id`, `entry_uid`, `entry_title`, `revision`), separated long `description` + `description_folded`, ordered tags |
| `sources`, `wb_bindings`, `wb_usage` | Persistent opaque Source IDs (`≤256` active), `active`/`detached` lifecycle + `repair_pending` + `bindingRevision`, SQL-incremented enable counts |
| `wb_relation_versions`, `wb_companions`, `wb_presets`, `wb_preset_members` | Directed outgoing companions (`≤64`/Material) and column/global presets (`≤1024` entities) with independent CAS |
| `wb_media*`, `wb_video*`, `commands` | Independent Cover/Gallery image refs, ordered Video refs, and expiring command digests/acknowledgments (never Description copies) |

Same-source Materials are independent cards: Move, Rename, and Binding Rebind preserve Material ID; Copy creates a new Material ID without image or video attachments. `sources` identity is its persistent UUID rather than display name; unreferenced Source rows are reclaimed at the end of a command transaction before enforcing the `256`-Source cap (overflow rolls back the command). SillyTavern exclusively owns Entry body, keywords, existence, Enabled, and Mode — the Server never reads/writes native ST worldbook files or stores runtime state in SQLite. Detached bindings never auto-revive on UID reuse; explicit rebind or continuity confirmation is required.

## Query and resource bounds

All routes require an authenticated ST session, Protocol 1.0, exact `X-TTB-Context`, and negotiated operation availability; `POST /v1/worldbook/runtime`, `commands`, and `media`/`video` mutations also require trusted Origin and ST session CSRF (`POST /v1/worldbook/features` is a context-bound protected read). Responses use `private, no-store` and fit within `128 KiB` (`POST` bodies `≤256 KiB`). Unknown fields and overlong strings fail validation rather than truncating user text.

| Surface | Bound and semantics |
| --- | --- |
| Home Summary | `32` Columns/page (`≤128` Columns total); SQL counts only, no Material Detail or Tree |
| Catalog | `20` cards/page, no Description; filters by Column, type, tags (`AND`), favorite, persisted `detached`, runtime `enabled`/`disabled`/`unknown`, substring search, and SQL `recent`/`frequent` sort |
| Global aggregation | Filters and groups `source_id + entry_uid` with stable Column/order/ID tie-breaking before pagination; Column or explicit Source views return individual Materials |
| Tree | `50` nodes/response, parent-before-child preorder; `treeRevision:offset` cursor rejects changed trees (`WORLDBOOK_TREE_CHANGED` 409) |
| Detail & Referenced Sources | Exact single-Material Detail (with `description`); Referenced Sources `50`/page (`≤256` retained Sources, no Entry body) |
| Runtime sessions | In-memory user/context-bound sessions (`60 s` TTL, `2/user`, `8/global`): `100` inputs/batch, up to `8,192` legacy enabled bindings or `65,536` observed (`mode: 'observed'`, `unknownBooks`) inputs |
| Feature reads (`/v1/worldbook/features`) | `bindings` `50` (keyset), `picker` `20`/page (projects draft add/remove in SQL), `presets` `20`/page, `facets` `50`/page, `plan` `50`/page, `tree-search` `10` hits + `≤160` ancestors; no Description |
| Roll / Discovery sessions | Require complete observed runtime; SQL filters/groups logical sources before seeded keyset traversal (`≤20` cards, `15-min` TTL, `4/user`, `16/global`, `≤16` folder names, no Description; rejects AI keys/prompts) |
| Commands | `≤100` imported Materials/command, `≤50,000` Materials and `≤10,000` Folders/user, Folder depth `≤16` |

String limits (UTF-16 units): `name ≤80`, `type ≤60`, `summary ≤160`, `description ≤20,000`, `≤16` tags × `≤32`, `locator ≤240`, `entry_title ≤200`, `query ≤160`. Separating `material_details` keeps list/tree/runtime queries free of long-text I/O, and `description_folded` is computed only when writing that Material (never returned in DTOs), though SQL window grouping, substring search, facets, and tree traversal still scale with matching scope rather than `O(pageSize)`.

## Concurrency, CAS and idempotent receipts

Revisions are independent per concern:
- **Material metadata CAS**: updating Material A never conflicts with Material B or with Binding/Media/Video revisions on the same Material (`material-update` rejects `fields.source`; source rebinding mutates `bindingRevision` only).
- **Structural & folder CAS**: create/move/copy/delete checks `structure_revision` on affected Column(s) (both Columns on cross-column moves) and entity `revision` on edited Folders; `tree_revision` invalidates Tree and Folder-session continuations.
- **Column CAS**: metadata edits check Column `revision`; reordering checks selected + target Column revisions and normalizes custom Column order atomically without moving builtins.
- **Command receipts (`commandId` = `<13-digit-ms>-<UUID>`)**: accepts `≤5 min` future skew and `≤7 days` age (`≤16,384` unexpired receipts/user). Canonical action+payload SHA-256 is recorded inside the business transaction; exact retries replay `{replayed: true}` before checking current entity revisions, while altered payloads or expired IDs fail closed. Logs record only `requestId`, `operation`, `durationMs`, and `code`.

## Reconcile, presets, companions and folder candidate scope

- **Binding observations & whole-book migration (`reconcileVersion: 1`)**: observations validate expected Material/Source/locator/UID/revision (stale evidence skipped, transient read failures remain `unknown`, entry title updates do not overwrite custom Material names). Maintenance reads expose `column-sources` (`50`/page), `import-context` (`50` folders + folder-graph token), and `source-impact` (`≤128` affected Columns + impact token). `column-import` (`1..100` UID/title entries) checks Column revision and the confirmed folder-graph token (`WORLDBOOK_TREE_CHANGED` if folders changed, tolerating concurrent Material appends), deduplicating canonical `Source+UID` within the Column. `source-migrate` verifies `impactToken` + Source CAS, preserves Source ID, rejects locator collisions, and marks affected bindings `repair_pending` (legacy single-Column `source-rebind` fails closed with `WORLDBOOK_CONFLICT` when a Source spans multiple Columns).
- **Companions & Presets**: Companions reference Material IDs (`≤64` outgoing, no self/duplicates; copy copies outgoing only, delete cleans incoming and outgoing). Presets (`≤1024`, `≤100` member add/remove per command) project exact-state logical `Source+UID` plans for a Column (selected `ON` wins; requires complete observed runtime) or additive plans globally; detached members stay stored and report skipped. `capture-current` uses SQL over a transient runtime token and still replays from its receipt after token expiry.
- **Folder candidate scope (`featureVersion: 2`)**: Roll and Discovery accept exact `{columnId, folderId}` (rejecting mixed filters; other Catalog/feature scopes reject `folderId`), executing a recursive SQL query over persisted folders/materials and pinning Column `tree_revision` + ancestor path. Any folder tree mutation invalidates continuation/replay with `WORLDBOOK_TREE_CHANGED`.

## Media (`worldbook.media`) and Video (`worldbook.video`) attachments

- **`worldbook.media` 1.0**: stores `{provider: "server", assetId}` (`≤1` cover, `≤6` gallery) under independent `wb_media_versions` CAS. Batch reads accept `1..20` Material IDs (`coversOnly` optional); Core Catalog/Roll/Discovery DTOs never embed gallery payloads directly. New/replaced bindings verify same-user metadata and healthy Original bytes under the shared per-user Reference Coordinator; broken existing references remain readable and unlinkable.
- **`worldbook.video` 1.0**: stores `≤6` unique ordered `{provider: "server", assetId}` references per Material under `wb_video_versions` CAS, with read-only receipt lookup at `POST /v1/worldbook/video/operation`. Link creation and Video `unregister` share the per-user coordinator; the indexed `worldbook-video` Reference Provider blocks `unregister` whenever referenced or unavailable. Material deletion cascades image and video relation rows without deleting Media or NAS Video files.

## Verification boundaries

Automated SQLite, HTTP, and concurrency tests verify schema `1 → 4` migrations, independent CAS, receipt replay, reference-coordinated image/video deletion, and 16-level folder traversal. Whole-book native ST reads, scope-proportional SQL scans, and physical NAS/mobile latency remain host and device boundaries.
