# Privacy and secret handling

## Account documents

`account-documents-v1/documents.sqlite` contains private authenticated-user settings and custom prompt text, outside the code directory. Directory/database permissions are 0700/0600. User root comes only from the trusted ST session; browser document IDs select only statically registered consumers, never a user/path/key namespace. Read and commit require Protocol 1.0 and exact boot-derived context. Commit additionally requires trusted same-origin and session CSRF. Responses are private/no-store; errors omit filesystem/SQLite details and prompt payloads.

Validation is independent of the frontend, with whole-document rejection, bounded JSON and atomic expectedRevision CAS. Invalid/newer schemas are preserved and fail closed; no partial writes, auto merge, reset, migration upload or retries. Backups are private user data and may include sensitive prompt content. Stop SillyTavern before restoring consistent full user-data, including account-documents-v1; live SQLite replacement is unsupported. No E2E encryption or hostile same-origin-script protection is implied. Do not publish actual prompt payloads, user paths or production DBs in test/CI artifacts.

This repository is intended to be publicly readable. Treat Git history, branches, tags, commit metadata, issue and pull request discussions, Actions logs/artifacts, and release assets as public, even while the repository is private. A later deletion from the working tree does not remove earlier versions.

## Before each push and release

1. Use a pseudonym and the GitHub `ID+username@users.noreply.github.com` commit email for **both** author and committer. Turn on GitHub's **Keep my email addresses private** for web-created commits. Inspect `git log --all --format='%an <%ae> | %cn <%ce> | %s'` after rebases or cherry-picks. Existing old commits do not change when account settings change.
2. Run `npm run audit:privacy` and `npm run check`. The privacy check examines all locally reachable refs, commit identities/messages and text blobs. CI repeats it on push and PR. It fails closed on binary or very large blobs pending manual review. It is a guardrail, not a proof that data is non-sensitive.
3. Inspect the full diff and all newly reachable history for credentials, personal names/emails, user data, real paths, hostnames/IPs, VPN/Tailscale details, cookies, proxy credentials, and logs. Use `example.invalid`, loopback and synthetic user/path examples for fixtures. Never include live config, diagnostics copied from the NAS, screenshots with private network details, or credential-bearing URLs.
4. Check Actions logs and artifacts, PR/Issue conversations, release notes/assets, and every branch/tag before changing visibility. Do not upload real server diagnostics to CI artifacts. Keep CI output to categories and locations; do not print matched secret values.
5. If any real secret ever reaches a commit, revoke or rotate it promptly, rewrite **every** affected branch/tag, and check old GitHub objects, cached views and other clones. A force push by itself cannot guarantee removal from GitHub caches or downstream copies. Keep the repository private until containment is verified; request GitHub Support cleanup if necessary.

The privacy scanner deliberately permits the repository pseudonym and specific GitHub noreply identities. Update its allowlist only after reviewing the intended public identity. Do not add blanket suppressions to make a failing check pass. A reviewer must still judge whether words such as company names, location hints or infrastructure topology can identify the owner.

### Network proxy DNS trust boundary

By default (`network.dnsResolution: "local"`), every remote image and audio request resolves hostnames locally, rejects any non-public-unicast IPv4/IPv6 answer (`DNS_UNSAFE`), and pins the approved IP before opening the connection. When an administrator explicitly enables `network.dnsResolution: "proxy"` (permitted only with `transport: "http-proxy"`, `destinationPolicy: "allowlist-only"`, and `allowHttp: false`), the server still enforces HTTPS, allowlist matching on every redirect hop, IP-literal `publicUnicast` rejection, reserved local hostname suffix rejection (`.localhost`, `.local`, `.internal`, `.home.arpa`), TLS SNI/certificate validation, and content-signature/size limits, while delegating final hostname resolution and IP-level egress filtering (blocking private, loopback, link-local, and reserved IPv4/IPv6 ranges) to the configured HTTP proxy and upstream egress. Prefer exact trusted allowlist hosts and exercise caution with wildcard entries.

### Stable Audio Source private metadata

Phase 7 `audio.sources` intentionally persists original remote/signed URLs and canonical identity SHA-256 in the authenticated user's separate `audio-sources-v1/sources.sqlite` (0700 directory/0600 DB), unlike standard temporary Audio access. Back up this private user data accordingly; never include it in public diagnostics/artifacts. Public results expose only hostname, opaque source ID, backend/binding/times and fixed same-origin stable path; logs omit even source ID. Session ownership is checked on every native stream. Registry metadata creation is not Network authorization; existing Allowlist/DNS/redirect/proxy/header/size/MIME checks run on each Remote GET. Foreign/deleted IDs share a safe not-found response. Explicit selected-Source restore is a protected POST requiring protocol/context, trusted Origin and session CSRF, returning no-store sensitive recovery metadata; ordinary Source/list/job DTOs and normal logs never include the original URL. Local Asset playback is session/user-scoped disk Range with controlled opaque filenames and no-follow validation, never Network or silent fallback. Stable media copies bind this Server instance/current ST user; retain author originals for updates.


### Audio Assets and backups

Audio Assets live in the same trusted user's durable `tavern-toolbox-server/audio-assets-v1` data root: private metadata.sqlite, originals and recognized staging. Source Registry (`audio-sources-v1`), Audio Asset metadata and originals (`audio-assets-v1`), and music Library metadata (`audio-library-v1`) must be backed up together under stopped ST or a consistent filesystem snapshot; Source DB alone cannot restore Local audio. Keep backups private and never publish these databases/files or live resource URLs in fixtures, logs or release artifacts. Explicit localization/repair reuses Network Allowlist/DNS/redirect/proxy/TLS/MIME/size safety; missing/corrupt Local fails without remote fallback. Source deletion does not delete shared Assets, and unknown external character references cannot authorize automatic cleanup.


### AI account credentials

`ai-connections-v1/connections.sqlite` is private authenticated-user data with 0700 parent directory and 0600 DB permissions. Metadata lists expose only presence (`hasKey`), not credentials; selected-revision credentials require protocol/context, trusted Origin and session CSRF on POST and return no-store. Commands use transactional revision CAS, including metadata and secret updates/deletes. Neither route logs submitted keys, target URLs, nor database error details. Bounds and schema rejection fail closed; no model call or retry occurs in this module.

Credentials are stored in plaintext within the access-controlled SQLite file, not encrypted or end-to-end encrypted. Protect filesystem backups and snapshots as credentials; do not publish databases, actual request bodies or user metadata in logs/artifacts. Use a secure authenticated ST deployment. The frontend needs the key briefly for the existing Helper/native-ST request path, so malicious same-origin scripts, browser extensions with page access and NAS administrators are not excluded by this feature. Deleting a key cannot erase historical filesystem backups or snapshots.


For AI connections, create a consistent backup with ST stopped (or a consistent filesystem snapshot); always stop ST before restoring private user data, then restart. Do not replace a live SQLite file. Existing authenticated context IDs change on restart; clients must synchronize and explicitly reload pre-restart drafts before writing. These IDs are transient concurrency guards, not encryption keys or durable account identities.
