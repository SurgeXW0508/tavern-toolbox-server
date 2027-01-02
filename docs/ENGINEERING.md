# Server engineering and sustainable growth

This is the cross-module engineering guide for `tavern-toolbox-server`. `README.md` owns installation and operator policy; `protocol/README.md` owns wire contracts; domain docs (`BUSINESS-COLLECTION.md`, `MEDIA-FOUNDATION.md`, `WORLDBOOK.md`, `VIDEO.md`, `PRIVACY-AND-SECURITY.md`) own data semantics. Executable code and reproducible host behavior take precedence over prose.

## Current baseline & architecture

Formal baseline: **Server v0.20.0 / Frontend v0.66.0 / Protocol 1.0**.

- **Storage schemas**: `account-documents-v1` SQLite schema 1 (15 consumers; `oracle-diagnosis-settings` consumer schema 2), `account-records-v1` SQLite schema 2 (29 consumers; `oracle-advisor-story` consumer schema 2), Business Storage 1 / Outfit Business Schema 2 (with `meta`, `wearCutover`, and `chat-v2` scopes), Outfit Video Schema 1, Worldbook Storage Schema 4 (featureVersion 2), Video Schema 2, Audio Sources Schema 2, Audio Library Schema 1, Media Schema 1, AI Connections Schema 1.
- **Modular monolith boundary**: Core (`src/core.js`) composes independent capability modules for one SillyTavern process and its authenticated users. Network owns transport/policy; Media and Audio own independent file/metadata stores; Business, Localization, Worldbook and Video register Reference Providers; Governance aggregates references without parsing Consumer business schemas; Account Documents/Records own generic persistence/CAS/quotas while domain files in `src/account-documents/` and `src/genesis/` own strict payload schemas and transition hooks. The trusted production catalog lives in `src/account-consumers.js`.
- **Shared primitives**: Audio and Video share a narrow pinned-handle Range/backpressure/cleanup helper (64 KiB buffer, no whole-file buffering, independent concurrency/timeout limits). Authoritative binding writes and external hard deletes share the per-user reference coordinator.

## Account Documents & Account Records architecture

- **`account-documents` (`src/account-documents/store.js`, 15 consumers)**: trusted registration, deferred read transactions and `BEGIN IMMEDIATE` for schema changes and CAS commits. Unknown higher versions fail closed with `DOCUMENT_SCHEMA_INCOMPATIBLE`; blind commits against unmigrated rows fail with `REVISION_CONFLICT`.
- **`account-records` (`src/account-records/`, 29 consumers)**: request-scoped per-ST-user SQLite store (`records.sqlite`, directory `0700` / DB `0600`, ancestor/DB/sidecar symlink checks and file hardlink checks). Opens and closes connections per operation (no resident connection Map or global cache). Enforces per-record revision CAS (`expectedRevision`), signed high-water keyset pagination (`(consumer, seq)` index, payloads omitted from `list`), atomic logical quota accounting (payload UTF-8 bytes + 256 metadata bytes + recordId UTF-8 bytes; deletion releases the live slot and payload bytes, retaining metadata and ID bytes under a separate tombstone count limit), and 1000 ms busy timeout (`RECORD_STORE_BUSY` 503).
- **Domain invariants**:
  - Oracle connection references accept only empty string or `cloud:[A-Za-z0-9_-]{1,96}` (no raw URLs/API keys or device-local IDs).
  - Oracle Correction enforces candidate-delete vs active-claim mutual exclusion (`CORRECTION_CANDIDATE_IN_USE` / `CORRECTION_CANDIDATE_UNAVAILABLE`) under `BEGIN IMMEDIATE`.
  - Oracle Lorebook Manager enforces canonical account-wide book lock invariants `L1`–`L10` (`STALE_AFTER = 30000 ms`), rejects legacy chat-level lock writes (`LEGACY_LOCK_WRITE_FORBIDDEN`), and requires `lorebook-lock-migration:v1` before new locks.
  - Preset Workbench (`src/account-documents/preset-workbench.js`) enforces strict key whitelists, forbidden-key (`__proto__`/`prototype`/`constructor`) and recursive safe-JSON guards (`depth ≤8`, `keys ≤64`), `in_use` target rejection, `setupId` referential integrity, `sourceSnapshot.sameAsPrompt` deduplication, and 1:1 `baseline` ↔ `states` mapping.
- **Non-goals**: no cross-record distributed transactions, no implicit server-side merge/LWW, no background tombstone sweep, no polling, and no mutation of native SillyTavern files.

### Genesis media ownership and rollback

Genesis passes the existing per-user Reference Coordinator into the trusted record projection. New asset IDs are health-checked outside the coordinator, then checked for existence under it. The record revision is checked again inside the write transaction. A text-only edit updates the projection revision without entering the media lock. Thread CAS, tombstones, quota counters and projection updates share a synchronous SQLite transaction. Additive projection tables are initialized on first use and leave `PRAGMA user_version` at 2. A future Genesis thread consumer migration must explicitly maintain the projection.

The Genesis thread directory is updated by that same transaction and read by exact scope. The App's revision-checked delete uses indexed ownership to tombstone its threads across scopes and drop the image references atomically. No image file is removed. The directory is backfilled once when an older candidate is first opened, including recovered unindexed threads and release of references from App deletions already confirmed by a tombstone. Account SQLite stays at schema 2.

Governance reads metadata and the bounded projection, including a revision and reference count check for each active thread. A missing or incomplete projection fails closed for hard deletion. When rolling back a deployment that already holds Genesis media references, keep a Server that understands the Genesis projection or restore a stopped, consistent pre-Genesis backup covering both the account stores and media. Older releases cannot protect Genesis references during cleanup.

## Concrete growth & scalability boundaries

| Area | Current behavior | Next-change constraint |
| --- | --- | --- |
| Image Governance browse | `groupOverview` and `groups` scan fresh `SELECT id FROM assets`; Asset pages filter/count/order/page in SQLite (pre-pagination `animated=true` and `WITH recent_refs AS MATERIALIZED (...)` for indexed `sort=recent` + optional `preferConsumer`) and project full metadata + read-only `primaryReference`/`lastReferencedAt` only for returned rows | Reference Provider enumeration, ID-set construction, dynamic counts and deep OFFSET still scale with collection size. Never trust browse summaries for deletion; hard delete always reanalyzes under the coordinator |
| Audio Library / Asset browse | Negotiated `browse` uses shared `AudioReadSessions` (2 snapshots/user, 8 global, 60 s TTL; 1 active read/user, 4 global, 4 concurrent file checks) to scan files outside the write coordinator and recheck only returned continuation pages; `playbackPool` always scans fresh | Metadata/reference capture and hashing stay O(N); off-page disk edits appear on refresh; cached orphan counts never authorize deletion. Actual NAS 200–500-track first-play latency remains an unquantified real-host boundary |
| Worldbook & Outfit Video | Worldbook reads bounded Summary/Page/Tree/Detail with `material_details` split; Outfit Video keeps independent `outfit-video-v1/relations.sqlite` (≤6/owner) with post-commit owner reconciliation. Synthetic 5,000-Asset Outfit Video benchmark (`npm run benchmark:outfit-video`) is dominated by full Business JSON parse/validation (~30 ms median locally) | Keep exact-target indexed Video Provider enumeration (`≤30,000` rows/target) and never move cleanup into read-only Reference Providers. Retain correctness over shadow caches |
| Synchronous SQLite / JSON | SQLite queries, JSON validation/serialization and metadata scans run synchronously in the ST Node process | Measure event-loop delay and rows/files touched at capacity ceilings before raising limits or introducing caches |
| Resource lifetime | AI Connections, Documents and Records close SQLite per operation. Other stores can retain lazy per-user handles. Audio page and job timers start on demand. | Drain jobs before closing their stores. Roll back failed acquisition and release initialized modules in reverse initialization order. |
| Core composition | Core mounts domain routes. Only full status enumerates all module health checks. Routes that need negotiated availability query the owner via `registry.capability(context, id)`. | Keep checks fresh for the authenticated user. Share transport helpers and preserve domain error codes and size limits. |

## Long-term development rules

1. **Explicit boundaries**: define public contract, state owner, user scope, storage schema, failure isolation and shutdown behavior before extending a module. Do not merge unrelated domain schemas for superficial reuse.
2. **End-to-end bounds**: bound input bytes, record counts, response sizes, concurrency, retries, timeouts, queues and caches. Measure at the ceiling before raising limits.
3. **Lock discipline**: keep slow network/filesystem transfer outside reference-critical sections; keep authoritative binding writes and hard deletes under the per-user coordinator. Design multi-store partial failure and restart recovery explicitly.
4. **Finite resource ownership**: handle init failure, disconnect, cancel, shutdown and cleanup errors so one failing module never blocks releasing others. Never buffer whole large media files in memory.
5. **Safe caching**: any cache needs user/boot/snapshot identity, bounds, invalidation and an observable failure mode. Cached or incomplete reference/health data must never authorize deletion.
6. **Durable data safety**: keep user data outside the code directory; schema, protocol and package versions stay independent. Unknown newer or corrupt schemas fail closed without reset. No silent pruning, automatic orphan GC, or fallback from corrupt Local to Remote.
7. **Capability negotiation**: negotiate operations and consumer schemas via `/v1/status`, not package-version gates. Preserve backward compatibility for additive changes.
8. **Security & privacy**: preserve ST user-root isolation, Origin/CSRF/context checks, DNS/redirect/proxy controls, and size/MIME policy. Run `npm run audit:privacy` before every push.
9. **Behavioral verification**: test observable behavior, counts, lock overlap, backpressure, cleanup, late results and failure recovery — not only source-text assertions.
10. **Living documentation**: keep current facts in active guides (`README.md`, `docs/ENGINEERING.md`, `protocol/README.md`, domain guides); retire stale stage/branch prose once shipped, and rely on Git tags/releases for historical logs.

## Development checks, dependencies & release automation

- **Syntax & test gates**: `npm run check` runs `npm test` (`--test-concurrency=1`) then `npm run check:syntax`. `scripts/check-syntax.mjs` recursively discovers `index.js` and every regular `.js` file under `src/` (rejecting symlinks) and verifies syntax with `node --check` without executing plugin code.
- **Known local environment limits**:
  - Ubuntu Node 24 runs the full suite and all-ref privacy audit on pushes and pull requests. Candidate CI also runs Windows storage and lifecycle tests on stage pushes and pull requests to main. Unix process-signal tests and numeric POSIX permission checks require Linux. Windows reports a skipped link fixture only when link creation fails with EPERM.
  - Network policy uses a Linux abstract socket or Windows named pipe. Keep the OS lock on both. Windows development runs still sync regular files before rename but omit directory fsync, so power-loss durability is weaker. Production POSIX directory sync errors must propagate.
  - For client integration install both locked dependency sets, set `TTB_SERVER_SOURCE` to the absolute Server checkout and run `node --test --test-concurrency=3 tests/*.paired.js` in the Frontend checkout. On Windows, close HTTP and SQLite owners before removing fixture roots. Report any fixture adaptations separately.
  - Self-signed HTTPS fixture tests skip locally if `openssl` is absent and run in full on Ubuntu CI.
  - `test/core.test.js` slow-module health test asserts `<2000 ms` wall-clock time; on busy shared runners it can occasionally need a rerun.
- **Runtime vs dev fixture dependencies**:
  - Production runtime depends only on locked `sharp` (`0.35.5`). SVG is rejected by signature checks before Sharp.
  - Dev-only host fixtures (`body-parser`, `multer`, `proxy-agent` / `express`) intentionally mirror SillyTavern 1.19.0 middleware/proxy behavior for regression tests and are absent from `--omit=dev` installs. Do not copy dev pins into runtime or run `npm audit fix --force` blindly.
- **Release & branch cleanup automation**:
  - `.github/workflows/release.yml` runs on `main` pushes: validates `package.json` and both root `package-lock.json` versions match, runs `npm ci --ignore-scripts`, `npm run audit:privacy`, `npm run check`, creates an immutable annotated `vX.Y.Z` tag, and publishes + verifies source archive & `SHA256SUMS`.
  - `.github/workflows/cleanup-merged-branches.yml` runs after successful `Release` runs to delete only the merged PR branch whose unchanged head is contained in `main` (using an expected-SHA lease).
