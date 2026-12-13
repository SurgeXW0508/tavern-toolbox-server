import { fail } from '../account-records/validation.js';
import { MediaFailure } from '../media/validation.js';
import { GENESIS_APPS, GENESIS_ASSET_ID, GENESIS_THREAD_INDEX, GENESIS_THREADS, MAX_THREAD_ATTACHMENTS } from './consumers.js';
import { backfillDirectory, directoryNeedsBackfill, listOwnedThreadIds, readThreadIndex, recordSummary } from './thread-directory.js';

export const GENESIS_MEDIA_CONTEXT = 'genesis-context-v1';
const MAX_REFERENCES = 32768;

function collect(payload) {
    return payload?.thread.messages.flatMap(message => message.attachments.map(attachment => ({
        message_id: message.id, attachment_id: attachment.id, asset_id: attachment.mediaRef.assetId,
    }))) || [];
}

const refKey = ref => JSON.stringify([ref.message_id, ref.attachment_id, ref.asset_id]);
const tablesPresent = db => db.prepare(
    "SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('genesis_media_threads','genesis_media_refs')",
).get().count;
const activeThreads = db => db.prepare('SELECT 1 FROM records WHERE consumer=? AND deleted=0 LIMIT 1').get(GENESIS_THREADS);

function readRefs(db, id, revision) {
    const tables = tablesPresent(db);
    if (tables !== 2) {
        if (!tables && !activeThreads(db)) return [];
        fail('RECORD_STORE_UNAVAILABLE');
    }
    const projection = db.prepare('SELECT revision, ref_count FROM genesis_media_threads WHERE thread_id=?').get(id);
    if (!revision && !projection) return [];
    if (!projection || projection.revision !== revision) fail('RECORD_STORE_UNAVAILABLE');
    const refs = db.prepare('SELECT message_id, attachment_id, asset_id FROM genesis_media_refs WHERE thread_id=?').all(id);
    if (refs.length !== projection.ref_count || refs.length > MAX_THREAD_ATTACHMENTS
        || refs.some(ref => !GENESIS_ASSET_ID.test(ref.asset_id))) fail('RECORD_STORE_UNAVAILABLE');
    return refs;
}

function initialize(db) {
    db.exec(`
        CREATE TABLE genesis_media_threads (
            thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL, ref_count INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE genesis_media_refs (
            thread_id TEXT NOT NULL, message_id TEXT NOT NULL, attachment_id TEXT NOT NULL, asset_id TEXT NOT NULL,
            PRIMARY KEY (thread_id, message_id, attachment_id)
        ) WITHOUT ROWID;
    `);
}

function write(db, { id, revision, payload, before, after }) {
    if (!tablesPresent(db)) initialize(db);
    if (after.length > before.length) {
        const total = db.prepare('SELECT count(*) AS count FROM genesis_media_refs').get().count;
        if (total + after.length - before.length > MAX_REFERENCES) fail('RECORD_COLLECTION_FULL');
    }
    const nextKeys = new Set(after.map(refKey));
    const oldKeys = new Set(before.map(refKey));
    const added = after.filter(ref => !oldKeys.has(refKey(ref)));
    const removed = before.filter(ref => !nextKeys.has(refKey(ref)));
    if (removed.length) {
        const remove = db.prepare('DELETE FROM genesis_media_refs WHERE thread_id=? AND message_id=? AND attachment_id=?');
        for (const ref of removed) remove.run(id, ref.message_id, ref.attachment_id);
    }
    if (added.length) {
        const insert = db.prepare('INSERT INTO genesis_media_refs (thread_id,message_id,attachment_id,asset_id) VALUES (?,?,?,?)');
        for (const ref of added) insert.run(id, ref.message_id, ref.attachment_id, ref.asset_id);
    }
    if (!payload) {
        db.prepare('DELETE FROM genesis_media_threads WHERE thread_id=?').run(id);
        return;
    }
    db.prepare(`INSERT INTO genesis_media_threads (thread_id,title,revision,ref_count) VALUES (?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET title=excluded.title,revision=excluded.revision,ref_count=excluded.ref_count`)
        .run(id, payload.thread.title, revision, after.length);
}

function enumerate(db) {
    if (!activeThreads(db)) return [];
    if (tablesPresent(db) !== 2) fail('RECORD_STORE_UNAVAILABLE');
    // Include zero-reference threads in the integrity check. Never read records.payload here.
    const rows = db.prepare(`
        SELECT r.record_id, r.revision, r.schema_version, r.updated_at, p.revision AS projected_revision, p.title, p.ref_count,
               a.message_id, a.attachment_id, a.asset_id
        FROM records r LEFT JOIN genesis_media_threads p ON p.thread_id=r.record_id
        LEFT JOIN genesis_media_refs a ON a.thread_id=r.record_id
        WHERE r.consumer=? AND r.deleted=0 ORDER BY r.record_id`
    ).all(GENESIS_THREADS);
    const groups = new Map();
    for (const row of rows) {
        if (row.schema_version !== 1 || row.revision !== row.projected_revision || typeof row.title !== 'string'
            || !Number.isSafeInteger(row.ref_count) || row.ref_count < 0 || row.ref_count > MAX_THREAD_ATTACHMENTS) {
            fail('RECORD_STORE_UNAVAILABLE');
        }
        let group = groups.get(row.record_id);
        if (!group) {
            group = { id: row.record_id, label: row.title, lifecycle: 'active', revision: row.revision, referencedAt: row.updated_at ?? null, references: [], expected: row.ref_count };
            groups.set(row.record_id, group);
        }
        if (row.asset_id !== null) {
            if (!GENESIS_ASSET_ID.test(row.asset_id)) fail('RECORD_STORE_UNAVAILABLE');
            group.references.push({
                id: JSON.stringify([row.message_id, row.attachment_id]), label: '对话图片',
                mediaRef: { provider: 'server', assetId: row.asset_id },
            });
        }
    }
    const result = [];
    for (const { expected, ...group } of groups.values()) {
        if (group.references.length !== expected) fail('RECORD_STORE_UNAVAILABLE');
        if (expected) result.push(group);
    }
    return result;
}

function clearThreads(db, rows) {
    if (tablesPresent(db) !== 2) fail('RECORD_STORE_UNAVAILABLE');
    const lookup = db.prepare('SELECT revision, ref_count FROM genesis_media_threads WHERE thread_id=?');
    const removeRefs = db.prepare('DELETE FROM genesis_media_refs WHERE thread_id=?');
    const removeThread = db.prepare('DELETE FROM genesis_media_threads WHERE thread_id=?');
    for (const row of rows) {
        const projected = lookup.get(row.record_id);
        if (projected?.revision !== row.revision || removeRefs.run(row.record_id).changes !== projected.ref_count) {
            fail('RECORD_STORE_UNAVAILABLE');
        }
        removeThread.run(row.record_id);
        recordSummary(db, row.record_id);
    }
}

export function createGenesisMediaProjection(media, coordinate) {
    async function checkAsset(operation, context, id) {
        try {
            const result = await media[operation](context, id);
            if (operation === 'health' && result.original !== 'healthy') fail('RECORD_MEDIA_UNAVAILABLE');
        } catch (error) {
            if (error instanceof MediaFailure && ['MEDIA_NOT_FOUND', 'MEDIA_CORRUPT'].includes(error.code)) {
                fail('RECORD_MEDIA_UNAVAILABLE');
            }
            throw error;
        }
    }
    return {
        consumerId: GENESIS_THREADS, ownerConsumerId: GENESIS_APPS, indexConsumerId: GENESIS_THREAD_INDEX,
        readRefs, collect, write, enumerate, clearThreads, coordinate,
        backfillDirectory, directoryNeedsBackfill, listOwnedThreadIds, readThreadIndex, recordSummary,
        async withChange(context, before, after, commit) {
            const oldKeys = new Set(before.map(refKey));
            const changed = before.length !== after.length || after.some(ref => !oldKeys.has(refKey(ref)));
            if (!changed) return commit();
            const oldAssets = new Set(before.map(ref => ref.asset_id));
            const added = [...new Set(after.map(ref => ref.asset_id))].filter(id => !oldAssets.has(id));
            for (const id of added) await checkAsset('health', context, id);
            return coordinate(context, async () => {
                // Asset IDs identify immutable originals. Check existence again after acquiring the delete lock.
                for (const id of added) await checkAsset('metadata', context, id);
                return commit();
            });
        },
    };
}
