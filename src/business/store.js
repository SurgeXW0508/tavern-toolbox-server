import path from 'node:path';
import { mkdir } from 'node:fs/promises';

export const BUSINESS_STORAGE_VERSION = 1;
export const MAX_BUSINESS_BYTES = 2 * 1024 * 1024;
const NAMESPACE = /^[a-z][a-z0-9.-]{0,63}$/;
const cutoverRowKey = namespace => `_wear_cutover:${namespace}`;

export class BusinessFailure extends Error {
    constructor(code) { super(code); this.code = code; }
}

// The collection store deliberately knows nothing about Outfit or portable packages.
// Each consumer owns validation of its opaque document and schema version.
export class BusinessStore {
    constructor(userRoot, DatabaseSync) {
        this.root = path.join(userRoot, 'tavern-toolbox-server', 'business-v1');
        this.DatabaseSync = DatabaseSync;
    }

    async initialize() {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        const db = new this.DatabaseSync(path.join(this.root, 'collections.sqlite'));
        try {
            db.exec('PRAGMA busy_timeout = 3000; PRAGMA synchronous = FULL;');
            const version = db.prepare('PRAGMA user_version').get().user_version;
            if (!Number.isSafeInteger(version) || version < 0 || version > BUSINESS_STORAGE_VERSION) {
                throw new BusinessFailure('BUSINESS_STORAGE_INCOMPATIBLE');
            }
            if (version === 0) {
                const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n;
                if (tables) throw new BusinessFailure('BUSINESS_STORAGE_INCOMPATIBLE');
                db.exec(`BEGIN IMMEDIATE;
                    CREATE TABLE collections (
                        namespace TEXT PRIMARY KEY,
                        schema_version INTEGER NOT NULL,
                        revision INTEGER NOT NULL,
                        document TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );
                    PRAGMA user_version = 1;
                    COMMIT;`);
            }
            this.db = db;
        } catch (error) { db.close(); throw error; }
    }

    #cutover(namespace) {
        const metaRow = this.db.prepare('SELECT document, updated_at FROM collections WHERE namespace = ?').get(cutoverRowKey(namespace));
        if (!metaRow) return { wearCutover: false, wearCutoverAt: null };
        try {
            const parsed = JSON.parse(metaRow.document);
            const active = Boolean(parsed?.wearCutover);
            return { wearCutover: active, wearCutoverAt: active ? (parsed.wearCutoverAt || metaRow.updated_at || null) : null };
        } catch {
            throw new BusinessFailure('BUSINESS_DATA_INVALID');
        }
    }

    meta(namespace, emptyDocument, schemaVersion, migration = null) {
        if (!NAMESPACE.test(namespace)) throw new BusinessFailure('INVALID_REQUEST');
        const row = this.db.prepare('SELECT schema_version, revision, updated_at FROM collections WHERE namespace = ?').get(namespace);
        if (!row) return { namespace, schemaVersion, revision: 0, updatedAt: null, ...this.#cutover(namespace) };
        if (row.schema_version !== schemaVersion) {
            if (!migration || row.schema_version !== migration.fromVersion)
                throw new BusinessFailure('BUSINESS_SCHEMA_INCOMPATIBLE');
            const migrated = this.migrate(namespace, emptyDocument, schemaVersion, migration);
            return {
                namespace,
                schemaVersion,
                revision: migrated.revision,
                updatedAt: migrated.updatedAt,
                wearCutover: migrated.wearCutover,
                wearCutoverAt: migrated.wearCutoverAt,
            };
        }
        return { namespace, schemaVersion, revision: row.revision, updatedAt: row.updated_at, ...this.#cutover(namespace) };
    }

    read(namespace, emptyDocument, schemaVersion, migration = null) {
        if (!NAMESPACE.test(namespace)) throw new BusinessFailure('INVALID_REQUEST');
        const row = this.db.prepare('SELECT * FROM collections WHERE namespace = ?').get(namespace);
        if (!row) return { namespace, schemaVersion, revision: 0, document: emptyDocument, updatedAt: null, ...this.#cutover(namespace) };
        if (row.schema_version !== schemaVersion) {
            if (!migration || row.schema_version !== migration.fromVersion)
                throw new BusinessFailure('BUSINESS_SCHEMA_INCOMPATIBLE');
            return this.migrate(namespace, emptyDocument, schemaVersion, migration);
        }
        if (Buffer.byteLength(row.document) > MAX_BUSINESS_BYTES) throw new BusinessFailure('BUSINESS_DATA_INVALID');
        let document;
        try { document = JSON.parse(row.document); }
        catch { throw new BusinessFailure('BUSINESS_DATA_INVALID'); }
        return { namespace, schemaVersion, revision: row.revision, document, updatedAt: row.updated_at, ...this.#cutover(namespace) };
    }

    // Synchronous consumer conversion under the same lock as the version recheck.
    // A competing reader sees the committed version and does not bump it again.
    migrate(namespace, emptyDocument, schemaVersion, migration) {
        let begun = false;
        try {
            this.db.exec('BEGIN IMMEDIATE'); begun = true;
            const row = this.db.prepare('SELECT * FROM collections WHERE namespace = ?').get(namespace);
            if (!row || row.schema_version === schemaVersion) {
                const result = this.read(namespace, emptyDocument, schemaVersion);
                migration.validateTarget(result.document);
                this.db.exec('COMMIT'); begun = false;
                return result;
            }
            if (row.schema_version !== migration.fromVersion || schemaVersion <= row.schema_version)
                throw new BusinessFailure('BUSINESS_SCHEMA_INCOMPATIBLE');
            if (Buffer.byteLength(row.document) > MAX_BUSINESS_BYTES)
                throw new BusinessFailure('BUSINESS_DATA_INVALID');
            let previous;
            try { previous = JSON.parse(row.document); }
            catch { throw new BusinessFailure('BUSINESS_DATA_INVALID'); }
            migration.validateSource(previous);
            const document = migration.convert(previous);
            migration.validateTarget(document);
            const json = JSON.stringify(document);
            if (typeof json !== 'string' || Buffer.byteLength(json) > MAX_BUSINESS_BYTES)
                throw new BusinessFailure('BUSINESS_TOO_LARGE');
            const revision = row.revision + 1, updatedAt = new Date().toISOString();
            if (!Number.isSafeInteger(row.revision) || row.revision < 0 || !Number.isSafeInteger(revision))
                throw new BusinessFailure('BUSINESS_DATA_INVALID');
            this.db.prepare(`UPDATE collections SET schema_version=?, revision=?, document=?, updated_at=?
                WHERE namespace=?`).run(schemaVersion, revision, json, updatedAt, namespace);
            const cutover = this.#cutover(namespace);
            this.db.exec('COMMIT'); begun = false;
            return { namespace, schemaVersion, revision, document, updatedAt, ...cutover };
        } catch (error) {
            if (begun) this.db.exec('ROLLBACK');
            throw error;
        }
    }

    commit(namespace, schemaVersion, expectedRevision, document, validate) {
        if (!NAMESPACE.test(namespace) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
            throw new BusinessFailure('INVALID_REQUEST');
        const json = JSON.stringify(document);
        if (typeof json !== 'string' || Buffer.byteLength(json) > MAX_BUSINESS_BYTES)
            throw new BusinessFailure('BUSINESS_TOO_LARGE');
        let begun = false;
        try {
            this.db.exec('BEGIN IMMEDIATE'); begun = true;
            const row = this.db.prepare('SELECT * FROM collections WHERE namespace = ?').get(namespace);
            if (row && row.schema_version !== schemaVersion) throw new BusinessFailure('BUSINESS_SCHEMA_INCOMPATIBLE');
            const cutover = this.#cutover(namespace);
            if (namespace === 'outfit' && cutover.wearCutover
                && Array.isArray(document?.wearStates) && document.wearStates.length > 0) {
                throw new BusinessFailure('BUSINESS_WEAR_MIGRATED');
            }
            const actualRevision = row?.revision ?? 0;
            if (actualRevision !== expectedRevision) throw new BusinessFailure('BUSINESS_CONFLICT');
            let previous = null;
            if (row) {
                try { previous = JSON.parse(row.document); }
                catch { throw new BusinessFailure('BUSINESS_DATA_INVALID'); }
            }
            validate?.(document, previous);
            const updatedAt = new Date().toISOString();
            const revision = actualRevision + 1;
            this.db.prepare(`INSERT INTO collections (namespace, schema_version, revision, document, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(namespace) DO UPDATE SET revision=excluded.revision,
                document=excluded.document, updated_at=excluded.updated_at`)
                .run(namespace, schemaVersion, revision, json, updatedAt);
            this.db.exec('COMMIT'); begun = false;
            return { namespace, schemaVersion, revision, document, updatedAt, ...cutover };
        } catch (error) {
            if (begun) this.db.exec('ROLLBACK');
            throw error;
        }
    }

    activateWearCutover(namespace, schemaVersion, expectedRevision, { clearLegacyWearStates = false, chatScopeRewrites = [], emptyDocument, validate } = {}) {
        if (!NAMESPACE.test(namespace) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
            || typeof clearLegacyWearStates !== 'boolean' || !Array.isArray(chatScopeRewrites) || chatScopeRewrites.length > 5000) {
            throw new BusinessFailure('INVALID_REQUEST');
        }
        const rewriteMap = new Map();
        for (const item of chatScopeRewrites) {
            if (!item || typeof item !== 'object' || Array.isArray(item)
                || Object.keys(item).sort().join(',') !== 'assetId,scopeId'
                || typeof item.assetId !== 'string' || !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(item.assetId)
                || typeof item.scopeId !== 'string' || !/^chat-v2:[a-z0-9_-]{8,128}$/i.test(item.scopeId)
                || rewriteMap.has(item.assetId)) {
                throw new BusinessFailure('INVALID_REQUEST');
            }
            rewriteMap.set(item.assetId, item.scopeId);
        }
        let begun = false;
        try {
            this.db.exec('BEGIN IMMEDIATE'); begun = true;
            const row = this.db.prepare('SELECT * FROM collections WHERE namespace = ?').get(namespace);
            if (row && row.schema_version !== schemaVersion) throw new BusinessFailure('BUSINESS_SCHEMA_INCOMPATIBLE');
            const existingCutover = this.#cutover(namespace);
            const actualRevision = row?.revision ?? 0;
            if (existingCutover.wearCutover) {
                this.db.exec('COMMIT'); begun = false;
                return {
                    namespace,
                    schemaVersion,
                    revision: actualRevision,
                    updatedAt: row?.updated_at ?? null,
                    wearCutover: true,
                    wearCutoverAt: existingCutover.wearCutoverAt,
                    clearedCount: 0,
                    rewrittenScopeCount: 0,
                };
            }
            if (actualRevision !== expectedRevision) throw new BusinessFailure('BUSINESS_CONFLICT');
            let document = emptyDocument;
            if (row) {
                if (Buffer.byteLength(row.document) > MAX_BUSINESS_BYTES) throw new BusinessFailure('BUSINESS_DATA_INVALID');
                try { document = JSON.parse(row.document); }
                catch { throw new BusinessFailure('BUSINESS_DATA_INVALID'); }
            }
            const legacyCount = Array.isArray(document?.wearStates) ? document.wearStates.length : 0;
            if (legacyCount > 0 && !clearLegacyWearStates) {
                throw new BusinessFailure('BUSINESS_WEAR_LEGACY_PRESENT');
            }
            const cutoverAt = new Date().toISOString();
            let nextRevision = actualRevision;
            let nextUpdatedAt = row?.updated_at ?? null;
            let clearedCount = 0;
            let rewrittenScopeCount = 0;
            const needsDocumentUpdate = (legacyCount > 0 && clearLegacyWearStates) || rewriteMap.size > 0;
            if (needsDocumentUpdate) {
                const seenAssets = new Set();
                const nextAssets = (Array.isArray(document?.assets) ? document.assets : []).map(asset => {
                    seenAssets.add(asset.id);
                    const nextScopeId = rewriteMap.get(asset.id);
                    if (!nextScopeId) return asset;
                    if (asset.scope?.type !== 'chat') throw new BusinessFailure('BUSINESS_DATA_INVALID');
                    if (asset.scope.id === nextScopeId) return asset;
                    rewrittenScopeCount += 1;
                    return { ...asset, scope: { ...asset.scope, id: nextScopeId }, updatedAt: cutoverAt };
                });
                for (const assetId of rewriteMap.keys()) {
                    if (!seenAssets.has(assetId)) throw new BusinessFailure('BUSINESS_DATA_INVALID');
                }
                const nextDoc = {
                    ...document,
                    assets: nextAssets,
                    wearStates: clearLegacyWearStates ? [] : (document?.wearStates || []),
                };
                if (clearedCount === 0 && legacyCount > 0 && clearLegacyWearStates) clearedCount = legacyCount;
                if (clearedCount > 0 || rewrittenScopeCount > 0) {
                    validate?.(nextDoc, document);
                    const json = JSON.stringify(nextDoc);
                    if (typeof json !== 'string' || Buffer.byteLength(json) > MAX_BUSINESS_BYTES) {
                        throw new BusinessFailure('BUSINESS_TOO_LARGE');
                    }
                    nextRevision = actualRevision + 1;
                    nextUpdatedAt = cutoverAt;
                    if (row) {
                        this.db.prepare(`UPDATE collections SET revision=?, document=?, updated_at=? WHERE namespace=?`)
                            .run(nextRevision, json, nextUpdatedAt, namespace);
                    } else {
                        this.db.prepare(`INSERT INTO collections (namespace, schema_version, revision, document, updated_at)
                            VALUES (?, ?, ?, ?, ?)`)
                            .run(namespace, schemaVersion, nextRevision, json, nextUpdatedAt);
                    }
                }
            }
            const metaJson = JSON.stringify({ wearCutover: true, wearCutoverAt: cutoverAt });
            this.db.prepare(`INSERT INTO collections (namespace, schema_version, revision, document, updated_at)
                VALUES (?, 1, 1, ?, ?)
                ON CONFLICT(namespace) DO UPDATE SET revision=collections.revision+1,
                document=excluded.document, updated_at=excluded.updated_at`)
                .run(cutoverRowKey(namespace), metaJson, cutoverAt);
            this.db.exec('COMMIT'); begun = false;
            return {
                namespace,
                schemaVersion,
                revision: nextRevision,
                updatedAt: nextUpdatedAt,
                wearCutover: true,
                wearCutoverAt: cutoverAt,
                clearedCount,
                rewrittenScopeCount,
            };
        } catch (error) {
            if (begun) this.db.exec('ROLLBACK');
            throw error;
        }
    }

    close() { this.db?.close(); }
}
