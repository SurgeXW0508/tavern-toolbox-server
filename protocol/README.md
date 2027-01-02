# Protocol 1.0 — Public Wire Contracts

This directory holds Protocol 1.0 wire documentation, language-neutral reference JSON Schemas (`*.schema.json`), and public payload fixtures (`*.fixture.json`). Server tests assert directly against selected fixtures (`v1.0`, `genesis.account-1.0`, `audio.sources-1.0`, `preferences.audioRouting-1.0`), while `*.schema.json` files are reference contracts not wired into a JSON Schema test runner; the frontend repository retains only `tests/fixtures/server-core-v1.0.json` alongside paired live HTTP/SQLite contract tests. On any wire change, update fixtures/schemas deliberately and preserve backward compatibility within Protocol 1.0.

## Core discovery

- `GET /api/plugins/tavern-toolbox-server/status`: bootstrap discovery (no protocol header required).
- `GET /api/plugins/tavern-toolbox-server/v1/status`: requires `X-TTB-Protocol: 1.0`; `meta.protocol` confirms `{ major: 1, minor: 0 }`.
- Both require an authenticated SillyTavern session, accept no client userId/path/cross-origin base URL, and return `Cache-Control: no-store`.
- **Success envelope**: `{ "ok": true, "data": {...}, "meta": { "requestId": "…", "serverTime": "…", "protocol": { "major": 1, "minor": 0 } } }` (`protocol` on versioned routes only).
- **Failure envelope**: `{ "ok": false, "error": { "code": "…", "message": "…", "details": {}, "retryable": false, "outcome": "notApplicable|committed|notCommitted|unknown" }, "meta": {...} }`.
- `bootId` rotates on restart; `contextId` rotates on ST user or boot change (opaque, not an auth token). `statusRevision` / `policyRevision` are status/policy fingerprints, never persisted object revisions.
- Unknown optional fields and unfamiliar capabilities are ignored; clients negotiate capabilities/operations and consumer schema versions independently rather than gating on package version.
- **Bounds**: status JSON `≤256 KiB`, `≤64` modules, `≤128` capabilities, `≤32` ops/capability, IDs `≤64` chars, boot/context/revision IDs `≤128` chars, bootstrap ranges `≤16`.

## Account Documents 1.0 (`account.documents`)

Optional capability `account.documents` advertises `read` / `commit` independently and `constraints.consumers[{id,schemaVersion,maxBytes,limits}]`. Read availability does not require commit availability (read-only deployments can serve saved documents).

| Operation | Route relative to plugin base | Input / result |
| --- | --- | --- |
| read | `GET /v1/account/documents/:id?schemaVersion=<N>` | Registered ID + exact consumer schemaVersion → `{documentId,schemaVersion,revision,payload,contextId}` (empty: `revision: 0, payload: null`) |
| commit | `POST /v1/account/documents/:id/commit` | `{schemaVersion:<N>,expectedRevision,payload}` → authoritative snapshot; first commit expects `0` |

Both routes require authenticated ST user, `X-TTB-Protocol: 1.0` and exact `X-TTB-Context`; `POST` additionally requires trusted same-origin JSON and session CSRF. Consumers may declare server-owned sequential one-way `migrations` (`fromVersion → toVersion`) executed atomically under `BEGIN IMMEDIATE` on read (+1 revision) and optional `reconcileCommit` hooks; blind commits against unmigrated rows fail with `REVISION_CONFLICT`, and stored versions higher than registered fail closed with `DOCUMENT_SCHEMA_INCOMPATIBLE`.

Errors: `INVALID_REQUEST` (400), `CSRF_REJECTED` (403), `DOCUMENT_NOT_REGISTERED` (404), `DOCUMENT_SCHEMA_INCOMPATIBLE` / `REVISION_CONFLICT` / `CONTEXT_CHANGED` (409), `DOCUMENT_TOO_LARGE` (413), `DOCUMENT_INVALID` (422), `DOCUMENT_STORE_UNAVAILABLE` (503).

### Registered Account Document Consumers (15)

| Consumer ID | Schema | Max bytes | Payload summary & key limits |
| --- | ---: | ---: | --- |
| `outfit-settings` | 1 | 1 MiB | `settingsVersion: 5`, `injectionEnabled`, `injectionPosition` (`compatibility\|balanced\|constraint`), `activeNarrativePresetId`, `customNarrativePresets` (`≤128`, `≤96 KiB`/preset, prompt `≤8000` UTF-16 units; rejects builtin IDs `balanced/first-reveal/subtle/state-first`) |
| `outfit-bindings` | 1 | 64 KiB | `{schemaVersion:1,bindings,updatedAt}` (`≤500` explicit `character:*`/`persona:*` -> `personId` mappings; soft references shared across devices) |
| `worldbook-discovery-settings` | 1 | 256 KiB | 12 long-term fields (`promptId`, `connectionId`, `count`/`historyDepth` 1–100, `contextBudget` 4096–1048576, `extractRules`/`excludeRules` `≤40` `{start,end}` `≤200` chars, toggles, `worldbookMode`, `worldbookSelections` `≤128` books / `≤512` per book / `≤4096` total) |
| `worldbook-discovery-prompts` | 1 | 2 MiB | `{schemes}` (`≤128` custom schemes, `schemaVersion: 2`, `factory: false`, `≤512 KiB`/scheme, rejects `balanced`; `≤107` ordered blocks incl. 7 required system blocks; content `≤30000` UTF-16 units) |
| `oracle-advisor-settings` | 1 | 2 MiB | `{advisor,guidanceDepth,guidanceShouldScan?,arc?}` (`settingsVersion` 4/5/6, `quickCommands ≤50`, `cloud:<id>` or empty connection ref, `≤100` custom profiles/domain, `≤128` recipe nodes, text node `≤60000` chars, `guidanceDepth` 0–10000; optional legacy `arc` (settingsVersion 3) is validated only for stored-payload compatibility; `reconcileCommit` preserves `v5+` fields) |
| `oracle-voice-personas` | 1 | 2 MiB | `{personas:[{id,label,description,voice,example,custom:true}]}` (`≤50` custom personas; 60/240/8000/8000 chars; builtin IDs rejected) |
| `oracle-diagnosis-settings` | 2 | 2 MiB | `{settingsVersion:4,connectionId,recipe,promptProfiles}`; 5 protected sources; `diagnosis-rules.options.mode` (`mvu\|rules\|all`); one-way `1 → 2` migration fills missing mode (`mvu`) without clobbering edits |
| `oracle-correction-settings` | 1 | 2 MiB | `{settingsVersion:4,connectionId,selectionContextChars,includeFullTargetForSelection,quickCommands,recipes:{full,selection},promptProfiles}` (`selectionContextChars` 0–4000, `quickCommands ≤50`, `promptProfiles ≤100`) |
| `oracle-lorebook-settings` | 1 | 2 MiB | `{settingsVersion:4\|5,connectionId,tokenBudget,recipe,promptProfiles,quickCommands?}` (`≤100` profiles, `quickCommands ≤50`, `tokenBudget` 0–1000000, `manager-history.options.depth` -1..500) |
| `oracle-evolution-settings` | 1 | 2 MiB | 10-key `settingsVersion: 2` (`connectionId`, `customTemplates ≤30` rejecting `char/place/item`, 9-node main recipe incl. `linked-assets`, `promptProfiles ≤100`, `quickCommands ≤50`, `wandPromptLocked`, `wandRecipe` ≤32 text nodes, `assetHeadersLocked`, `assetHeaders ≤32`) |
| `preset-workspace` | 1 | 1 MiB | `workspaceVersion: 1`, `favoriteCategories ≤200`, `favoriteSummaries ≤2000`, `switchPlanGroups ≤200`, `switchPlanSummaries ≤1000`, `workflow: {setups ≤1000, bindings ≤1000}` (strict `setupId` ref integrity; rejects `in_use` target preset names) |
| `preset-identity` | 1 | 2 MiB | `identityVersion: 1`, `presets ≤1000` (unique tokens), `pairs ≤25000` (`leftToken\0rightToken`), optional `references`, `organization` (`presetGroups ≤200`, `presetAssignments`, `presetMeta`, `promptGroups ≤200/preset`, `promptAssignments`), `authorDefaults ≤2000/preset`, `customPrompts ≤2000/preset` (`origin: 'stitch'\|'custom'`) |
| `genesis-runtime-profiles` | 1 | 1 MiB | `{schemaVersion:1,activeProfileId,sendMode,profiles,updatedAt,extensions?}`; up to 30 v2 profiles |
| `genesis-node-library` | 1 | 2 MiB | `{schemaVersion:2,items,sets,categories,order,categoryOrder}`; complete orders and set/category references validated as one document |
| `genesis-catalog` | 1 | 2 MiB | `{appSummaries,templateSummaries,favoriteSummaries}`; array order is display order, favorite previews ≤160 / note previews ≤120 UTF-16 units |

## Account Records 1.0 (`account.records`)

Independent of `account.documents` and `business.collections`. Production consumers are registered only via trusted Core composition (`≤32` consumers; no HTTP registration). Record identity is `(consumerId, recordId)` within the authenticated ST user; `recordId` matches `[A-Za-z0-9][A-Za-z0-9:_-]{0,127}`.

| Operation | Route relative to plugin base | Input / result |
| --- | --- | --- |
| list | `GET /v1/account/records/:consumer?limit=50&cursor=...` | `limit` 1–100 (default 50), optional signed cursor `≤1024` chars → `{consumerId,contextId,records,nextCursor}` (metadata only, no payload) |
| read | `GET /v1/account/records/:consumer/:id?schemaVersion=<N>` | Exact registered version → snapshot (`status: active\|deleted\|missing`, `payload`, `revision`, timestamps) |
| commit | `POST /v1/account/records/:consumer/:id/commit` | `{schemaVersion,expectedRevision,payload}` → authoritative snapshot (create uses `0`) |
| delete | `POST /v1/account/records/:consumer/:id/delete` | `{schemaVersion,expectedRevision}` → authoritative versioned tombstone (`status: deleted`, `payload: null`; requires `deletable: true`) |

- **Pagination & quotas**: `(consumer, seq)` keyset index with HMAC cursor bound to consumer + `contextId` + first-page high water. Logical charged bytes = UTF-8 serialized payload + 256 metadata bytes + UTF-8 `recordId` bytes; deletion frees the active record slot and payload bytes. A tombstone keeps its metadata and ID charge. Use a fresh ID for new records.
- **Tombstone retention**: deletable consumers default to `maxRecords` tombstones and 30 days of retention (minimum 7 days). Only a delete exceeding the tombstone cap prunes the oldest eligible entries, exactly enough to fit. If too few have expired, the transaction rolls back with `RECORD_COLLECTION_FULL`. Expiry alone does not trigger cleanup.
- **Consumer migrations**: reading an older supported record applies its migration on demand. Read the current revision before committing changes.
- **Errors**: `INVALID_REQUEST`/`RECORD_ID_INVALID`/`RECORD_CURSOR_INVALID` (400), `CSRF_REJECTED` (403), `RECORD_CONSUMER_NOT_REGISTERED`/`RECORD_NOT_FOUND` (404), `REVISION_CONFLICT`/`RECORD_DELETED`/`RECORD_COLLECTION_FULL`/`RECORD_SCHEMA_INCOMPATIBLE`/`CONTEXT_CHANGED`/`PROTOCOL_INCOMPATIBLE` (409), `RECORD_TOO_LARGE` (413), `RECORD_INVALID` (422), `RECORD_STORE_BUSY`/unavailable/corrupt (503).
- **Oracle chat identities**: `{kind:'character'|'group',owner:string,chat:string}` (nonempty `≤512` chars); frontend derives SHA-256 record IDs. Oracle connection refs are empty or `cloud:[A-Za-z0-9_-]{1,96}`.

### Registered Account Record Consumers (29)

| Consumer ID | Schema | Deletable | Per-record / count / total storage budgets | Payload & domain invariants |
| --- | ---: | --- | --- | --- |
| `outfit-chat-wear` | 1 | no | 256 KiB / 10,000 / 64 MiB | `{schemaVersion:1,identity:{kind,owner,chat},paused,entries,updatedAt}` (`entries ≤200`, `outfitComponents ≤200`, lists `≤500`; `lifecycle: persistent\|once\|paused`, `onceToken`/`consumedOnceToken`, `sceneOutfitIds`, disjoint `extraItemIds`/`removedItemIds`) |
| `oracle-advisor-thread-index` | 1 | no | 2 MiB / 4,000 / 128 MiB | `{identity,threads}` (`≤50` threads/chat) |
| `oracle-advisor-threads` | 1 | yes | 2 MiB / 10,000 / 128 MiB | `{identity,thread}` (messages with content/prompt/failed/meta) |
| `oracle-advisor-workspace` | 1 | yes | 2 MiB / 10,000 / 128 MiB | `{identity,threadId,draft,loreSelection}` (`draft ≤1,000,000` chars, `≤128` books / `≤8192` UIDs) |
| `oracle-advisor-story` | 2 | no | 2 MiB / 4,000 / 128 MiB | `{identity,guidance,arc?}` (dual-mode single/multi-beat guidance, `paused`; optional legacy `arc` is validated only so stored payloads stay readable and cannot be active together with guidance; on-demand `v1 → v2` migration) |
| `oracle-diagnosis-thread-index` | 1 | no | 64 KiB / 4,000 / 32 MiB | `{identity,threads}` (`≤50` threads/chat) |
| `oracle-diagnosis-threads` | 1 | yes | 2 MiB / 10,000 / 160 MiB | `{identity,thread}` (`≤80` messages, `content ≤200,000`, `diagnosis.applyState`: `ready\|pending\|applied\|nochange\|undone`) |
| `oracle-diagnosis-lore-selection` | 1 | no | 256 KiB / 4,000 / 32 MiB | `{identity,selection}` (`targetBook ≤512`, `≤128` books, `≤4096`/book, `≤8192` total) |
| `oracle-correction-workspace` | 1 | no | 64 KiB / 4,000 / 64 MiB | `{identity,mode,targetMessageId,selection:{start,end},selectionTargetKey,instruction,activeCandidateId}` (`mode`: `full\|selection`, `instruction ≤20,000`) |
| `oracle-correction-candidate-index` | 1 | no | 64 KiB / 4,000 / 64 MiB | `{identity,candidates}` (`≤30` candidates/chat) |
| `oracle-correction-candidates` | 1 | yes | 1 MiB / 10,000 (+20,000 tombstones) / 256 MiB | `{identity,candidate}` (`targetLock` schema 2\|3, `notes?`, `manualEdited?`; delete rejects `CORRECTION_CANDIDATE_IN_USE` 409 if claimed/unresolved) |
| `oracle-correction-applications` | 1 | no | 8 KiB / 20,000 / 32 MiB | State-transition invariants; `claimed`/`applying` verify active candidate body under `BEGIN IMMEDIATE` (`CORRECTION_CANDIDATE_UNAVAILABLE` 409) |
| `oracle-lorebook-thread-index` | 1 | no | 64 KiB / 4,000 / 32 MiB | `{identity,threads}` (`≤50` threads/chat; `{id,title,autoTitle,createdAt,updatedAt,messageCount}`) |
| `oracle-lorebook-threads` | 1 | yes | 2 MiB / 10,000 / 160 MiB | `{identity,thread}` (`≤80` messages, `content ≤400,000`, `stopped`/`unconfirmed`, `lorebookPreview`, `lorebookGeneration`) |
| `oracle-lorebook-workspace` | 1 | yes | 256 KiB / 10,000 / 64 MiB | `{identity,threadId,workspace:{mode,selectedBooks,selectedEntries,wholeBooks,draft,reviewDrafts,updatedAt}}` (device-only `activeEntry` excluded) |
| `oracle-lorebook-batches` | 1 | yes | 2 MiB / 20,000 / 256 MiB | `{identity,threadId,batch}` (`position/role/depth/logic`, 4-key `frozenBy` locks `items`) |
| `oracle-lorebook-executions` | 1 | no | 64 KiB / 20,000 / 64 MiB | Batch execution ledger & step/undo order |
| `oracle-lorebook-exec-steps` | 1 | no | 2 MiB / 40,000 / 256 MiB | Strict `S1`–`S12` transitions, orthogonal `execution/observation/resolution`, `lateCompletions ≤16` |
| `oracle-lorebook-book-locks` | 1 | no | 128 KiB / 4,000 / 32 MiB | Canonical account-wide book locks `L1`–`L10` (`STALE_AFTER = 30000 ms`), rejects legacy chat locks (`LEGACY_LOCK_WRITE_FORBIDDEN`), migration lease `lorebook-lock-migration:v1` |
| `oracle-evolution-thread-index` | 1 | yes | 64 KiB / 5,000 / 32 MiB | `{identity,threads}` (`≤50` threads/chat) |
| `oracle-evolution-threads` | 1 | yes | 1 MiB / 20,000 / 128 MiB | `{identity,thread}` (`≤80` messages, `evolution.applyState`, `scopeSnapshot`, `appliedSummary`, `pendingConfirmation` ≤200 items) |
| `oracle-evolution-workspace` | 1 | yes | 512 KiB / 5,000 / 64 MiB | `{identity,workspace}` (strict 7-key chat workspace; rejects device-local `unconfirmedCardWrite`) |
| `preset-favorites` | 1 | yes | 512 KiB / 2,000 / 64 MiB | Full favorite prompt body (`sourceSnapshot.sameAsPrompt` dedup, `variableProvenance ≤200`, recursive safe-JSON `depth ≤8`, `keys ≤64`, rejects `__proto__/prototype/constructor`) |
| `preset-switch-plans` | 1 | yes | 512 KiB / 1,000 / 64 MiB | `{id,name,targetPresetName,groupId,pinned,order,note,baseline,states,defaultStates,...}` (`baseline ≤2000`, `tokens ≤48`, strict 1:1 `states` keys, rejects `in_use` target) |
| `genesis-apps` | 1 | yes | 512 KiB / 500 / 64 MiB | `{app,quickCommands}`; v3 App with `null` or `cloud:<id>` connection, ≤50 commands |
| `genesis-templates` | 1 | yes | 512 KiB / 500 / 64 MiB | `{id,app,quickCommands?,createdAt,updatedAt}`; independent App snapshot, null connection |
| `genesis-favorites` | 1 | yes | 512 KiB / 2,000 / 128 MiB | Independent full text, note, presentation and provenance, including sources that have since been removed |
| `genesis-thread-index` | 1 | no | 64 KiB / 5,000 / 64 MiB | Derived exact read of `{scope,appId,threads,hasMore?}`; 50 newest active threads per scope (`exactReadOnlyConsumers`) |
| `genesis-threads` | 1 | yes | 2 MiB / 15,000 / 256 MiB | `{scope,appId,thread}`; all message versions, active version IDs and server media references |

### Genesis account wire details

- [Payload fixture](genesis.account-1.0.fixture.json). Record IDs are lowercase SHA-256 hex of compact UTF-8 JSON. Asset records hash the logical ID as a JSON string (for App use `app.id`). Index records hash `[scope.kind, scope.owner ?? null, scope.chat ?? null, appId]`; thread records append `thread.id`. Scope is exactly `{kind:"global"}` or `{kind:"character"|"group",owner,chat}`. Storage is independently isolated by authenticated ST user.
- Scope owner and chat identifiers, worldbook names and favorite provenance chat keys preserve exact host text. They accept nonblank strings up to 512 UTF-16 units with no C0 controls or DEL. Slashes and leading or trailing spaces are preserved and never used as storage paths.
- The thread directory is derived from live records within the thread/media transaction. `account.records.constraints.exactReadOnlyConsumers` lists the index. Use only the exact index GET, with `status:missing` for an empty scope. Its revision describes the returned view and is not a write precondition. List/commit/delete for the index return `RECORD_READ_ONLY` (409). Create, rename and delete the thread record directly. An older candidate may have more than 50 threads in a scope. In this case `hasMore:true` identifies the overflow, which remains stored and can surface when slots are freed.
- App deletion uses the App's revision CAS. In the same transaction it tombstones all its threads across scopes and removes their references, retaining image files and other Apps' references. Confirm the whole App deletion, commit it first, then clear any separate catalog summary. After an uncertain response, read the App's tombstone to confirm the cascade and reconcile the summary. Stale summary entries do not authorize writes. Archived templates and favorites retain their independent content. New thread commits require a live App.
- Catalog cards use `nodeCount` and `outputMode` for App and template summaries, and `notePreview` for favorite summaries. These fields are optional when reading older candidate data. New projections should use the compact favorite source fields `appId,appName,threadTitle`; the older full provenance shape remains valid. The 2 MiB UTF-8 document budget is independent of the per-collection item limits. Generic record listing for the other consumers remains metadata-only.
- An attachment carries `id,name,type,size,width,height,createdAt,mediaRef` with `mediaRef:{provider:"server",assetId}`. Display fields are hints. The media store owns the original bytes and authoritative metadata. Caps are 256 references per thread and 32,768 per account. Binding an absent or unhealthy new original returns `RECORD_MEDIA_UNAVAILABLE` (409). Existing broken references can be kept during text edits or explicitly removed. Media Center reads Genesis references; detach from the owning thread through its CAS commit.
- When `media.assets.constraints.genesisContext` is advertised, pass its value as `X-TTB-Media-Scope` and the current `X-TTB-Context` plus `X-TTB-Protocol: 1.0` to local media import and Original/Thumbnail reads. The optional scoped path enforces the exact request context. Existing media clients retain their prior contract.

## Network, Policy, AI Connections & Business

- **`network.remoteFetch` 1.0**: `POST /v1/network/fetch` (`{url, profile: "image"}`, Origin + CSRF + Protocol 1.0) → binary JPEG/PNG/WebP/GIF/AVIF with `no-store`/`nosniff`, capability constraint `dnsResolution` (`local|proxy|none`), and default limits `perUserConcurrency: 6` (ceiling 16), `globalConcurrency: 12` (ceiling 32), `requestsPerMinute: 180` (ceiling 600); `media.assets` / `localization.characters` remote import negotiates ingestible JPEG/PNG/WebP/GIF via `Accept` and rejects raw AVIF with `415 UNSUPPORTED_MEDIA_TYPE` (errors use JSON envelope; allowlist rejection may include `error.details.hostname` only). Schema/fixture: `network.remoteFetch-1.0.*`.
- **`network.policy` 1.0**: `GET /v1/network/policy`, `POST /v1/network/policy/add` (`{host,includeSubdomains,revision}`), `POST /v1/network/policy/remove` (`{host,revision}`). Admin-only (`profile.admin === true`), hostname-only (`maxHosts` advertised, default 128), OS-owned process lock (`POLICY_BUSY`), CAS (`POLICY_CONFLICT`).
- **`ai.connections` 1.0**: `GET /v1/ai/connections` (metadata + `hasKey`, never API key), `POST /v1/ai/connections/commands` (`operation: save|delete|default`, `expectedRevision`), `POST /v1/ai/connections/credential` (exact `id`/`revision` → bound metadata + key). Max 64 profiles, 256 models/profile, 32 KiB/profile, 240 KiB list, 8192-char key.
- **`business.collections` 1.0** (full domain semantics in [Business Collection](../docs/BUSINESS-COLLECTION.md); registered namespace `outfit` at `schemaVersion: 2`, `≤2 MiB`, `BUSINESS_STORAGE_VERSION` 1):
  - `GET /v1/business/collections/:namespace/meta?schemaVersion=<N>` (`meta` — `{namespace,schemaVersion,revision,wearCutover,wearCutoverAt,updatedAt}`)
  - `GET /v1/business/collections/:namespace?schemaVersion=<N>` (`read` — `{namespace,schemaVersion,revision,document,wearCutover,wearCutoverAt,updatedAt}`; triggers atomic `1 → 2` Outfit migration on first read)
  - `PUT /v1/business/collections/:namespace` (`commit` — `{schemaVersion,revision,document}`; Origin + CSRF; rejects non-empty `wearStates` post-cutover with `BUSINESS_WEAR_MIGRATED` 409)
  - `POST /v1/business/collections/:namespace/wear-cutover` (`wearCutover` — `{schemaVersion,expectedRevision,clearLegacyWearStates,chatScopeRewrites?}`; Origin + CSRF; one-way cutover + optional `chat` → `chat-v2` asset scope rewrites)

## Media, Localization & Governance

Full storage and coordinator semantics live in [Media & Governance](../docs/MEDIA-FOUNDATION.md).

- **`media.assets` 1.0**:
  - `POST /v1/media/import/local` (`localImport` — raw JPEG/PNG/WebP/GIF or `application/octet-stream` bytes; Origin + CSRF)
  - `POST /v1/media/import/remote` (`remoteImport` — `{url}`, fetches via `network`; Origin + CSRF)
  - `GET /v1/media/storage` (`storage` — `{assetCount,originalBytes,derivedBytes,totalBytes,quotaBytes,quotaState}`)
  - `GET /v1/media/presentation?assetIds=<JSON array>` (`presentation` — 1–48 UUIDs, `X-TTB-Context` required → `{items:[{assetId,width,height,animated}],missingAssetIds}`, SQL metadata only)
  - `GET /v1/media/assets/:id` (`metadata`) and `GET /v1/media/assets/:id/:variant` (`read`, `:variant` = `original|thumbnail`, authenticated session binary GET; optional `X-TTB-Media-Scope` enforces `X-TTB-Context` on `localImport` and `read`)
  - `POST /v1/media/assets/:id/rebuild-thumbnail` (`rebuildThumbnail`; Origin + CSRF)
  - `DELETE /v1/media/assets/:id` (`delete` — **legacy single-asset delete, unused by current frontend** which uses `POST /v1/governance/delete`; still enforces coordinator-locked reference analysis → `MEDIA_REFERENCED` 409 / `REFERENCE_ANALYSIS_INCOMPLETE` 503)
  - `POST /v1/media/maintenance/cleanup` (`cleanupTechnicalGarbage` — **operator/maintenance route, unused by current frontend**; removes only physical orphan files and expired staging)
- **`localization.characters` 1.0** (per-user Character Scopes in `business-v1` `character-localization-v2` schema 1, keyed by PNG `hostId` + `create_date`; `≤2000` scopes, `≤5000` bindings; POSTs `≤4 KiB` JSON with Origin + CSRF):
  - `GET /v1/localization/catalog?hostId=<png>` (`read` → `{revision,current,detached}`)
  - `POST /v1/localization/resolve` (`resolve` — `{hostId,url}` → `{scopeId,mediaRef,identityAvailable}`)
  - `POST /v1/localization/localize` (`localize` — `{hostId,displayName,url,revision}` → remote import + CAS bind)
  - `POST /v1/localization/bindExisting` (`bindExisting` — `{hostId,displayName,url,revision,mediaRef}` → healthy existing Server image bind without Network)
  - `POST /v1/localization/unlocalize` (`unlocalize` — `{hostId,url,revision}` → CAS unbind)
  - `POST /v1/localization/rebind` (`rebind` — `{hostId,displayName,scopeId,revision}` → reattach detached scope to empty current host)
  - `POST /v1/localization/forget` (`forget` — `{hostId,scopeId,revision}` → drop detached scope record, retaining Media assets)
- **`media.governance` 1.0** (`limit` 1–48 default 24, `search ≤160`, JSON `≤256 KiB`; capability constraints advertise `primaryReference`, `lastReferencedAt`, `animatedFilter`, `recentSort`):
  - `GET /v1/governance/summary` — authoritative storage, completeness, unreferenced & broken counts.
  - `GET /v1/governance/assets` / `GET /v1/governance/assets/:id` — SQL-paged assets with server-calculated reference state/count plus read-only `primaryReference` & `lastReferencedAt`; supports pre-pagination `animated=true` (`frame_count > 1`) and `sort=recent` (with optional `preferConsumer`); single-asset detail adds Original/Thumbnail health & paged references.
  - `GET /v1/governance/groups` / `GET /v1/governance/groupOverview` (`previewLimit` 1–6) / `GET /v1/governance/groups/:provider/:group` — active zero-reference groups excluded from browse lists (retained in exact reads/analysis); Outfit descriptions present `单品 / 穿搭组合 / 具体搭配 / 场景组`.
  - `POST /v1/governance/action` — Consumer-owned CAS (`rebind`/`forget`/`unlink`/`replace`).
  - `POST /v1/governance/groupAction` — `{providerId,groupId,revision,action:'unlinkGroup'|'forgetGroup',cleanup:boolean,hostId?}`; two-phase unlink/forget then fresh all-provider analysis before deleting only unreferenced unique candidates.
  - `POST /v1/governance/delete` — batch delete 1–48 unique `assetIds` under one coordinator pass.

## Audio (`network.remoteAudio`, `preferences.audioRouting`, `audio.sources`, `audio.assets`, `audio.library`)

- **`network.remoteAudio` 1.0**: `POST /v1/network/audio/access` (`{profile:"audio",url}` → opaque `accessId`), `GET /v1/network/audio/access/:accessId`, `POST /v1/network/audio/release`, `GET /v1/network/audio/stream/:accessId` (native session GET, validated Single Range 200/206/416, finite length; advertises `constraints.dnsResolution`: `local|proxy|none`).
- **`preferences.audioRouting` 1.0**: `GET /v1/preferences/audio-routing`, `POST .../add`, `POST .../remove` (up to 128 canonical lowercase hostnames; never grants Network allowlist permission). Schema/fixture: `preferences.audioRouting-1.0.*`.
- **`audio.sources` 1.0** (schema 2, ≤512 sources/user, `audio.sources-1.0.*`): `POST /v1/audio/sources`, `POST .../lookup`, `GET /v1/audio/sources?cursor=`, `GET .../:id`, `POST .../:id/restore` (explicit protected recovery of original URL, never in ordinary DTOs/logs), `POST .../:id/localize`, `POST .../:id/repair`, `POST .../:id/backend`, `POST .../:id/releaseLocal`, `POST .../:id/delete`, `GET .../:id/stream` (stable canonical path `/api/plugins/tavern-toolbox-server/v1/audio/sources/<id>/stream`).
- **`audio.assets` 1.0** (≤4096 assets/user, `audio.assets-1.0.*`): `GET /v1/audio/jobs/:jobId` (45 s lease, 2 h max), `POST /v1/audio/jobs/:jobId/cancel`, `GET /v1/audio/assets` (legacy `list`) / `GET /v1/audio/assets/browse` (negotiated snapshot cursor `offset~16hex`), `GET /v1/audio/assets/:id`, `GET .../:id/stream`, `POST .../:id/check`, `POST .../:id/delete`, `POST /v1/audio/assets/cleanup` (1–50 unique IDs).
- **`audio.library` 1.0** (schema 1, ≤4096 tracks, ≤128 categories, `audio.library-1.0.*`): `GET /v1/audio/library` (legacy `list`, 50/page, 128 KiB), `GET /v1/audio/library/browse` (negotiated `AudioReadSessions`: 2 snapshots/user, 8 global, 60 s TTL, `AUDIO_BROWSE_EXPIRED` 409), `GET /v1/audio/library/playback-pool` (full healthy/visible category ≤4096 items / 4 MiB, always fresh scan), `GET /v1/audio/library/categories`, `GET /v1/audio/library/:assetId`, `POST .../:assetId/update`, `POST .../:assetId/observe`, `POST /v1/audio/library/categories`. Track items include bounded read-only `durationSeconds` (nullable) and list/browse responses include `durationSummary` (`{totalSeconds,knownCount,totalCount}`).

## Worldbook (`worldbook.core`, `worldbook.media`, `worldbook.video`)

Storage schema 4, Summary wire schema 1, `featureVersion: 2` (`global`, `column`, `filtered`, `folder`). See [Worldbook](../docs/WORLDBOOK.md).

- **`worldbook.core` 1.0** (response `≤128 KiB`, POST body `≤256 KiB`): `GET /v1/worldbook/summary`, `GET /v1/worldbook/catalog`, `GET /v1/worldbook/columns/:id/tree`, `GET /v1/worldbook/materials/:id`, `GET /v1/worldbook/sources`, `POST /v1/worldbook/runtime` (observed/enabled/missingBooks batches `≤100`, 60 s TTL), `POST /v1/worldbook/commands` (idempotent `commandId` = 13-digit ms + UUID, 7-day receipt, atomic digest replay), `POST /v1/worldbook/features` (`bindings|picker|companions|presets|facets|plan|tree-search|roll|discovery|session-end`; global `source-migrate` merge sets `repair_pending` requiring title continuity on observe; scoped `unknownBooks` checks; `folder` scope strictly checks `treeRevision` → `WORLDBOOK_TREE_CHANGED` 409).
- **`worldbook.media` 1.0** (≤1 cover, ≤6 gallery): `POST /v1/worldbook/media/read` (1–20 materials, optional `coversOnly`), `POST /v1/worldbook/media/commands` (independent Media CAS + durable receipt).
- **`worldbook.video` 1.0** (≤6 unique videos/material, `worldbook.video-1.0.*`): `POST /v1/worldbook/video/read`, `POST .../commands` (`video-add|remove|replace|reorder`), `POST .../operation` (uncertainty recovery).

## Video (`video.catalog`, `video.sources`, `video.playback`, `video.progress`) & Outfit Video (`outfit.video`)

- **Video 1.0** (Video Schema 2, `video.foundation-1.0.*`, see [Video](../docs/VIDEO.md)): `GET /v1/video/roots`, `POST /v1/video/source-browse` (≤1000 entries, 50/page, 2/user & 8/global, 5-min TTL, ≤33 breadcrumbs; candidate entries expose read-only `mtimeMs`, `previewPath` → `GET|HEAD /v1/video/source-browse/candidates/:id/stream`, and optional `posterPreviewPath` → `GET /v1/video/source-browse/candidates/:id/poster`), `POST /v1/video/source-browse/cancel`, `POST /v1/video/register`, `GET /v1/video/items` (includes read-only `progress` summary matched to `sourceRevision`), `POST /v1/video/presentation` (1–48 UUIDs), `GET /v1/video/items/:id`, `POST /v1/video/items/:id/playback`, `GET|HEAD /v1/video/items/:id/stream?context=&version=` (Range 200/206/416, 4/user & 8/global), `POST /v1/video/items/:id/update` (`title`/`posterRef`), `GET /v1/video/operations/:operationId`, `GET /v1/video/items/:id/references` (first 100), `POST /v1/video/items/:id/unregister` (zero-ref check; never deletes NAS files), `POST /v1/video/items/:id/source` (relocate; resets progress & bumps `sourceRevision`), `GET|POST /v1/video/items/:id/progress` (independent CAS, `≤604800 s`, bounded writeId receipts).
- **`outfit.video` 1.0** (independent `outfit-video-v1/relations.sqlite` schema 1, ≤6 videos/owner, `outfit.video-1.0.*`): `POST /v1/outfit/video/read`, `POST /v1/outfit/video/commands` (`add|replace|reorder|unlink`, 7-day / 10,000 receipts), `POST /v1/outfit/video/operation`.

## Compatibility notes

Protocol wire version remains `1.0`; clients negotiate capabilities, operations, constraints, and consumer `schemaVersion` values via `/v1/status`. Storage rollback rules live in [README — Storage schema & rollback table](../README.md#storage-schema--rollback-table).

- **v0.20.1**: Retired dormant `account.records` consumer `oracle-advisor-arc-workspace` (`29` registered record consumers; existing SQLite rows stay untouched on disk and answer `404 RECORD_CONSUMER_NOT_REGISTERED` unless rolled back to `<= v0.20.0`). Optional legacy `arc` fields inside `oracle-advisor-settings` and `oracle-advisor-story` remain accepted for stored-payload compatibility.
- **v0.20.0**: Added `business.collections` operations `meta` and one-way `wearCutover` (with optional `chatScopeRewrites` and composite `chat-v2` asset scopes), `account.documents` consumer `outfit-bindings` (schema 1), and `account.records` consumer `outfit-chat-wear` (schema 1). Post-cutover legacy `wearStates` commits fail closed (`BUSINESS_WEAR_MIGRATED`).
- **v0.19.1**: Added `network.dnsResolution` (`"local" | "proxy"`) config key and `dnsResolution` capability constraint on `network.remoteFetch` / `network.remoteAudio`; remove `network.dnsResolution` from `tavern-toolbox-server.config.json` before rolling back to `<= v0.19.0`.
- **Earlier schema/protection milestones**: Genesis thread media projection (`account.records` SQLite 2 + `media.assets.constraints.genesisContext`), Outfit Business Schema `2` (`1 → 2` multi-outfit migration), `oracle-advisor-story` v2 & `oracle-diagnosis-settings` v2, Video Schema `2` + Worldbook Schema `4` + `outfit.video` Schema `1`, Audio Sources Schema `2`.
