# Local video foundation

`video.catalog`, `video.sources`, `video.playback`, and `video.progress` provide user-isolated registration, bounded NAS directory discovery, Range streaming, manual image posters, and playback progress on Protocol 1.0, paired with optional consumers `worldbook.video` and `outfit.video`. Wire routes live in [Protocol](../protocol/README.md); backup and rollback rules live in [README — Releases, backup & rollback](../README.md#releases-backup--rollback).

## Deployment policy

Video is disabled by default with zero filesystem or SQLite work when `video` is omitted from `tavern-toolbox-server.config.json`. Invalid `video` fields degrade Video only without affecting Core, Network, Media, Audio, or Worldbook text operations. Policy changes require a Server restart (no live root-policy editor).

```json
{
  "video": {
    "maxBytes": 8589934592,
    "roots": [{
      "key": "clips",
      "label": "Clips",
      "path": "/media/video-clips",
      "users": ["example-user"]
    }]
  }
}
```

- `roots`: `≤16` roots (`path` must be a non-root absolute directory controlled by a trusted administrator, typically a read-only container bind mount from the NAS); `users` lists `≤128` exact ST profile handles (`[]` denies everyone); `key` stays stable across host path relocation.
- `maxBytes`: per-file ceiling, default `8 GiB`, configurable up to `64 GiB`.
- **Filesystem trust & safety**: opens verify root containment, path components, symlink exclusion, regular-file type, `O_NOFOLLOW` / non-blocking open, and post-open fingerprints. Keep registered source files immutable on the host; in-place edits are caught on new opens (`changed`), while active open streams are not continuously re-hashed. Health discovery never scans roots or opens Video SQLite.

## Ownership, storage, identity and posters

Each authenticated ST user owns `tavern-toolbox-server/video-v1/metadata.sqlite` (`0700` directory, `0600` DB, `PRAGMA user_version = 2`; schema `1` upgrades transactionally to `2` preserving IDs and locators, while unknown/corrupt schemas fail closed). Video bytes stay in external read-only roots with no copying, transcoding, frame extraction, or auto-GC.

- **Tables & identity**: `videos` stores UUID, title, `root_key`, private relative locator, filesystem fingerprint (device/inode/size/high-res mtime+ctime, not whole-file hash), MIME, byte size, `source_revision`, `metadata_revision`, optional `poster_asset_id`, and `created_at`; `progress` stores at most one current-source row per video; `receipts` and `commands` retain 1-day idempotent operation records (`≤10,000` entries, failing explicitly when full).
- **Container validation & DTOs**: registration and detail probe at most `4096` bytes to verify bounded MP4/M4V (`ftyp`) or WebM (`EBML`) signatures (`.mp4`, `.m4v`, `.webm`; extensions are hints only, and codec decodability remains a client device property). DTOs expose `kind: "video"`, `{provider: "server", assetId}`, metadata/source revisions, and authorized `rootLabel` — never filesystem paths or fingerprints. Registering the same `root_key + locator` reuses its UUID only when the fingerprint matches.
- **Posters & relocation**: `poster_asset_id` registers `video-posters` with Image Governance (enumerated even if `video` roots are later disabled; a missing Video DB reports zero refs, while a damaged/newer DB marks reference analysis incomplete) under the shared per-user Reference Coordinator. Title/poster updates bump `metadataRevision` without touching `sourceRevision` or re-statting NAS files. Explicit source replacement/relocation (`POST /v1/video/items/:id/source`) preserves video ID, title, poster, and consumer relations while incrementing `sourceRevision`, clearing `progress`, and aborting active streams for that video.

## Bounded discovery, catalog and native streaming

- **Single-directory discovery (`video.sources`)**: `POST /v1/video/source-browse` asynchronously reads one directory (`≤1000` entries including unsupported files; no recursion; symlinks omitted; `≤4096`-byte probe per candidate; exceeds-limit fails atomically with no partial snapshot). Nested navigation uses opaque capability IDs with `≤32` locator components (`≤33` `breadcrumbs:[{id,label}]`; successful child/ancestor navigation replaces the session snapshot, failed navigation keeps the previous snapshot). Sessions are user/context/root-private (`50`/page, `5-min` TTL, `2/user` & `8/global`, rejecting `RESOURCE_BUSY` rather than evicting; explicit `cancel` and client disconnect release handles/rows). Candidates expose `mtimeMs`, `previewPath` (Range stream), and optional sibling `posterPreviewPath`.
- **Catalog & presentation (`video.catalog`)**: `GET /v1/video/items` (`24` default / `48` max, `≤5000` videos/user, indexed creation-time/ID order, SQL substring search, includes current-`sourceRevision` progress summary) and `POST /v1/video/presentation` (`1..48` unique UUIDs) touch SQLite only without statting NAS files. `GET /v1/video/items/:id` and `POST /v1/video/items/:id/playback` probe only the selected file.
- **Streaming & concurrency budgets (`video.playback`)**: JSON routes require Protocol 1.0 + `X-TTB-Context` (and Origin + ST CSRF on all POSTs). `playback` returns transient `/api/plugins/tavern-toolbox-server/v1/video/items/:id/stream?context=<contextId>&version=<sourceRevision>` — persist only `MediaRef`, never this URL. Native `<video>` `GET`/`HEAD` validates the ST session cookie, same-origin guard, exact `contextId`, and `source_revision`, then streams from a pinned file handle via `streamLocalFile` (`64 KiB` chunks, backpressure, single Range `200/206/416`, `30 s` idle timeout, `private, no-store`, `nosniff`, connection destroyed on post-header read errors). Active streams (including candidate previews) cap at `4/user` & `8/global`; discovery tasks at `2/user` & `8/global`; other operations at `8/user` & `32/global`. Shutdown aborts and drains all active streams/tasks before closing SQLite handles.

## Progress CAS, Reference Providers and Server Outfit Video

- **Progress (`video.progress`)**: `GET|POST /v1/video/items/:id/progress` enforces single-row CAS on `sourceRevision` + `expectedProgressRevision` (`0` when absent) with `writeId` UUID idempotency (`positionSeconds` / `durationHint ≤604,800 s`, `completed` boolean). Revision conflicts fail closed for explicit user takeover — never LWW or `max(position)`.
- **Guarded `unregister`**: `Video` queries registered Video Reference Providers (`worldbook-video` and `outfit-video`, bounded `{videoId, ownerId, label}` enumeration; `GET /v1/video/items/:id/references` returns the first `100`) under the per-user coordinator. Active references or incomplete/unavailable providers block `unregister`; successful `unregister` removes only Video DB state and poster binding, leaving NAS files and Image assets untouched.

### Server Outfit Video

`outfit.video` 1.0 (`/v1/outfit/video/{read,commands,operation}`, context-bound POST + Origin/CSRF, `≤8 KiB` JSON) stores attachments in `outfit-video-v1/relations.sqlite` (`PRAGMA user_version = 1`, `≤6` unique videos per validated Outfit library asset `wardrobe|outfit|kit|item`, independent owner revision CAS, `7-day` / `10,000` command receipts; distinct `OUTFIT_VIDEO_CAPACITY` 409, `OUTFIT_VIDEO_RECEIPTS_FULL` 503, `OUTFIT_VIDEO_STORAGE_CAPACITY` 503 errors). Read, reorder, and unlink remain available even when Video roots are disabled; person/wear/chat records cannot own videos, and Outfit Business documents remain image-only (`assets[].mediaRef`).

Outfit Business asset-set mutations, `outfit.video` commands, and Video `unregister` share the per-user coordinator:
- Pre-commit reconciliation deletes only owners already absent from the prior validated Outfit document (so a failed Business CAS never drops live relations); post-commit orphan cleanup is best-effort and retried on subsequent coordinated reads or asset-set edits.
- Before reusing a deleted Outfit asset ID, prior orphan state must reconcile cleanly or the mutation fails closed.
- The read-only `outfit-video` Reference Provider queries the `video_id` index and filters against the current validated Outfit Business document (`≤2 MiB` / `5,000` assets; see [Engineering](ENGINEERING.md#concrete-growth--scalability-boundaries)) without performing uncoordinated writes.

## Verification boundaries

Automated SQLite, HTTP, Range, and fault-injection suites verify schema `1 → 2` rollback safety, admission and stream limits, progress CAS conflict/takeover, source relocation, and cross-store reference protection across Worldbook and Outfit Video. Real NAS I/O latency, mobile/WebKit hardware codec support, and multi-hour playback remain host and device boundaries.
