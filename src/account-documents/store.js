import path from 'node:path';
import { mkdir, chmod, lstat } from 'node:fs/promises';
import { DocumentFailure } from './validation.js';
import { outfitSettingsConsumer } from './outfit.js';
import { discoverySettingsConsumer, discoveryPromptsConsumer } from './worldbook-discovery.js';
import { advisorSettingsConsumer, oraclePersonasConsumer } from './oracle-advisor.js';
import { diagnosisSettingsConsumer } from './oracle-diagnosis.js';
import { correctionSettingsConsumer } from './oracle-correction.js';
import { lorebookSettingsConsumer } from './oracle-lorebook.js';
import { evolutionSettingsConsumer } from './oracle-evolution.js';
import { presetWorkspaceConsumer, presetIdentityConsumer } from './preset-workbench.js';
import { genesisDocumentConsumers } from '../genesis/consumers.js';

export { DocumentFailure } from './validation.js';
const fail = code => { throw new DocumentFailure(code); };

const MIGRATION_NEEDED = Symbol('MIGRATION_NEEDED');

function migrationChain(consumer, fromVersion) {
    if (!Number.isSafeInteger(fromVersion) || fromVersion >= consumer.schemaVersion
        || !Array.isArray(consumer.migrations) || !consumer.migrations.length) {
        return null;
    }
    const steps = [];
    let current = fromVersion;
    while (current < consumer.schemaVersion) {
        const step = consumer.migrations.find(
            entry => entry
                && entry.fromVersion === current
                && Number.isSafeInteger(entry.toVersion)
                && entry.toVersion > current
                && entry.toVersion <= consumer.schemaVersion
                && typeof entry.validateSource === 'function'
                && typeof entry.convert === 'function',
        );
        if (!step) return null;
        steps.push(step);
        current = step.toVersion;
    }
    return steps;
}

// Trusted composition only; no client-controlled registration or storage paths.
const defaultConsumers = [
    outfitSettingsConsumer, discoverySettingsConsumer, discoveryPromptsConsumer, advisorSettingsConsumer,
    oraclePersonasConsumer, diagnosisSettingsConsumer, correctionSettingsConsumer, lorebookSettingsConsumer,
    evolutionSettingsConsumer, presetWorkspaceConsumer, presetIdentityConsumer, ...genesisDocumentConsumers,
];

export function createAccountDocuments(config, { consumers = defaultConsumers } = {}) {
    const registered = new Map(consumers.map(consumer => [consumer.id, consumer]));
    let DatabaseSync, stopped = false;
    const consumerFor = (id, version) => {
        const consumer = registered.get(id);
        if (!consumer) fail('DOCUMENT_NOT_REGISTERED');
        if (version !== consumer.schemaVersion) fail('DOCUMENT_SCHEMA_INCOMPATIBLE');
        return consumer;
    };
    const validate = (consumer, payload) => {
        if (Buffer.byteLength(JSON.stringify(payload) || '') > consumer.maxBytes) fail('DOCUMENT_TOO_LARGE');
        return consumer.validate(payload);
    };
    async function use(context, work, { write = false } = {}) {
        if (stopped || !DatabaseSync || !context?.userRoot) fail('DOCUMENT_STORE_UNAVAILABLE');
        const root = path.join(context.userRoot, 'tavern-toolbox-server', 'account-documents-v1');
        await mkdir(root, { recursive: true, mode: 0o700 });
        const directory = await lstat(root);
        if (!directory.isDirectory() || directory.isSymbolicLink()) fail('DOCUMENT_STORE_UNAVAILABLE');
        await chmod(root, 0o700);
        const file = path.join(root, 'documents.sqlite');
        try { const stat = await lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) fail('DOCUMENT_STORE_UNAVAILABLE'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (stopped) fail('DOCUMENT_STORE_UNAVAILABLE');
        const db = new DatabaseSync(file);
        try {
            await chmod(file, 0o600);
            if (stopped) fail('DOCUMENT_STORE_UNAVAILABLE');
            db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL');
            const version = () => db.prepare('PRAGMA user_version').get().user_version;
            if (version() === 0) {
                // Schema creation is the sole write during a cold read. Recheck
                // under the lock in case another connection initialized first.
                db.exec('BEGIN IMMEDIATE');
                if (version() === 0) {
                    if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n)
                        fail('DOCUMENT_STORE_SCHEMA_INCOMPATIBLE');
                    db.exec('CREATE TABLE documents(id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL); PRAGMA user_version=1');
                } else if (version() !== 1) fail('DOCUMENT_STORE_SCHEMA_INCOMPATIBLE');
                db.exec('COMMIT');
            }
            db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
            if (version() !== 1) fail('DOCUMENT_STORE_SCHEMA_INCOMPATIBLE');
            const result = work(db);
            db.exec('COMMIT');
            return result;
        } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
        finally { db.close(); }
    }
    function parseRow(row, consumer) {
        if (!Number.isSafeInteger(row.revision) || row.revision < 1 || Buffer.byteLength(row.payload) > consumer.maxBytes)
            fail('DOCUMENT_DATA_INVALID');
        let payload;
        try { payload = validate(consumer, JSON.parse(row.payload)); }
        catch { fail('DOCUMENT_DATA_INVALID'); }
        return { documentId: consumer.id, schemaVersion: row.schema_version, revision: row.revision, payload };
    }
    function snapshot(db, consumer) {
        const row = db.prepare('SELECT schema_version, revision, payload FROM documents WHERE id=?').get(consumer.id);
        if (!row) return { documentId: consumer.id, schemaVersion: consumer.schemaVersion, revision: 0, payload: null };
        if (row.schema_version !== consumer.schemaVersion) fail('DOCUMENT_SCHEMA_INCOMPATIBLE');
        return parseRow(row, consumer);
    }
    function migrateRow(db, consumer) {
        const row = db.prepare('SELECT schema_version, revision, payload FROM documents WHERE id=?').get(consumer.id);
        if (!row) return { snapshot: { documentId: consumer.id, schemaVersion: consumer.schemaVersion, revision: 0, payload: null }, migrated: false };
        if (row.schema_version === consumer.schemaVersion) return { snapshot: parseRow(row, consumer), migrated: false };
        const chain = migrationChain(consumer, row.schema_version);
        if (!chain) fail('DOCUMENT_SCHEMA_INCOMPATIBLE');
        if (!Number.isSafeInteger(row.revision) || row.revision < 1 || row.revision >= Number.MAX_SAFE_INTEGER
            || Buffer.byteLength(row.payload) > consumer.maxBytes) {
            fail('DOCUMENT_DATA_INVALID');
        }
        let payload;
        try {
            payload = JSON.parse(row.payload);
            for (const step of chain) {
                step.validateSource(payload);
                payload = step.convert(payload);
            }
        } catch {
            fail('DOCUMENT_DATA_INVALID');
        }
        let encoded;
        try {
            payload = consumer.validate(payload);
            encoded = JSON.stringify(payload);
        } catch {
            fail('DOCUMENT_DATA_INVALID');
        }
        if (typeof encoded !== 'string') fail('DOCUMENT_DATA_INVALID');
        if (Buffer.byteLength(encoded) > consumer.maxBytes) fail('DOCUMENT_TOO_LARGE');
        const nextRevision = row.revision + 1;
        db.prepare('UPDATE documents SET schema_version=?, revision=?, payload=? WHERE id=?')
            .run(consumer.schemaVersion, nextRevision, encoded, consumer.id);
        return {
            snapshot: { documentId: consumer.id, schemaVersion: consumer.schemaVersion, revision: nextRevision, payload: JSON.parse(encoded) },
            migrated: true,
        };
    }
    return {
        consumers: registered,
        definition: { id: 'account-documents', version: '0.1.0', dependsOn: ['core'],
            capabilities: [{ id: 'account.documents', contract: { major: 1, minMinor: 0, maxMinor: 0 },
                operations: ['read', 'commit'].map(id => ({ id, available: true })),
                operationAvailability: () => ({ commit: { available: config.policy.core.allowedOrigins.length > 0,
                    reasonCode: 'ORIGIN_POLICY_MISSING' } }),
                constraints: { scope: 'st-user', updates: 'revision-cas', contextBound: true,
                    consumers: consumers.map(({ id, schemaVersion, maxBytes, limits }) => ({ id, schemaVersion, maxBytes, limits })) } }],
            initialize: async () => { ({ DatabaseSync } = await import('node:sqlite')); },
            health: async context => {
                try { await use(context, () => null); return { state: 'ready', reasonCode: null }; }
                catch { return { state: 'unavailable', reasonCode: 'DOCUMENT_STORE_UNAVAILABLE' }; }
            },
            shutdown: () => { stopped = true; },
        },
        read(context, id, version) {
            const consumer = consumerFor(id, version);
            return use(context, db => {
                const row = db.prepare('SELECT schema_version, revision, payload FROM documents WHERE id=?').get(consumer.id);
                if (!row) return { documentId: consumer.id, schemaVersion: consumer.schemaVersion, revision: 0, payload: null };
                if (row.schema_version === consumer.schemaVersion) return parseRow(row, consumer);
                if (!migrationChain(consumer, row.schema_version)) fail('DOCUMENT_SCHEMA_INCOMPATIBLE');
                return MIGRATION_NEEDED;
            }).then(result => result === MIGRATION_NEEDED
                ? use(context, db => migrateRow(db, consumer).snapshot, { write: true })
                : result);
        },
        commit(context, id, body) {
            if (!body || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'expectedRevision,payload,schemaVersion'
                || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) fail('INVALID_REQUEST');
            const consumer = consumerFor(id, body.schemaVersion);
            validate(consumer, body.payload);
            // Serialize before yielding: caller mutation can never bypass validation.
            const encoded = JSON.stringify(body.payload), expectedRevision = body.expectedRevision;
            return use(context, db => {
                const { snapshot: current, migrated } = migrateRow(db, consumer);
                if (migrated || current.revision !== expectedRevision) fail('REVISION_CONFLICT');
                if (current.revision >= Number.MAX_SAFE_INTEGER) fail('DOCUMENT_DATA_INVALID');
                let nextEncoded = encoded;
                if (typeof consumer.reconcileCommit === 'function') {
                    const finalPayload = consumer.reconcileCommit(JSON.parse(encoded), current.payload);
                    const validated = validate(consumer, finalPayload);
                    nextEncoded = JSON.stringify(validated);
                    if (typeof nextEncoded !== 'string') fail('DOCUMENT_DATA_INVALID');
                    if (Buffer.byteLength(nextEncoded) > consumer.maxBytes) fail('DOCUMENT_TOO_LARGE');
                }
                db.prepare('INSERT INTO documents VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET schema_version=excluded.schema_version, revision=excluded.revision, payload=excluded.payload')
                    .run(id, consumer.schemaVersion, current.revision + 1, nextEncoded);
                return snapshot(db, consumer);
            }, { write: true });
        },
    };
}
