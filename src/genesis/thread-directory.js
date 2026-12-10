import { fail } from '../account-records/validation.js';
import { genesisAssetRecordId, genesisThreadRecordId, GENESIS_APPS, GENESIS_THREADS, GENESIS_THREAD_INDEX } from './consumers.js';

const MAX_THREADS_PER_SCOPE = 50;
const MAX_SCOPES = 5000;
const exists = db => Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='genesis_thread_directory'",
).get());

export function directoryNeedsBackfill(db) {
    return !exists(db) && Boolean(db.prepare('SELECT 1 FROM records WHERE (consumer=? AND deleted=0) OR consumer=? LIMIT 1')
        .get(GENESIS_THREADS, GENESIS_THREAD_INDEX));
}

function insertSummary(db, recordId, payload, { backfill = false } = {}) {
    const { scope, appId, thread } = payload;
    const indexId = genesisThreadRecordId(scope, appId);
    if (!backfill && !db.prepare('SELECT 1 FROM genesis_thread_directory WHERE record_id=?').get(recordId)) {
        const { total } = db.prepare('SELECT count(*) AS total FROM genesis_thread_directory WHERE index_id=?').get(indexId);
        if (total >= MAX_THREADS_PER_SCOPE || (total === 0 &&
            db.prepare('SELECT count(DISTINCT index_id) AS total FROM genesis_thread_directory').get().total >= MAX_SCOPES)) {
            fail('RECORD_COLLECTION_FULL');
        }
    }
    db.prepare(`INSERT INTO genesis_thread_directory
        (record_id, app_key, index_id, scope, app_id, thread_id, title, message_count, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(record_id) DO UPDATE SET title=excluded.title,message_count=excluded.message_count,updated_at=excluded.updated_at`)
        .run(recordId, genesisAssetRecordId(appId), indexId, JSON.stringify(scope), appId,
            thread.id, thread.title, thread.messages.length, thread.createdAt, thread.updatedAt);
}

export function backfillDirectory(db, deleteOldThreads) {
    if (exists(db)) return;
    db.exec(`
        CREATE TABLE genesis_thread_directory (
            record_id TEXT PRIMARY KEY, app_key TEXT NOT NULL, index_id TEXT NOT NULL,
            scope TEXT NOT NULL, app_id TEXT NOT NULL, thread_id TEXT NOT NULL, title TEXT NOT NULL,
            message_count INTEGER NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX genesis_directory_app ON genesis_thread_directory(app_key);
        CREATE INDEX genesis_directory_index ON genesis_thread_directory(index_id);
    `);
    const appStatus = db.prepare('SELECT deleted FROM records WHERE consumer=? AND record_id=?');
    const removed = [];
    for (const row of db.prepare('SELECT record_id, payload FROM records WHERE consumer=? AND deleted=0').iterate(GENESIS_THREADS)) {
        const payload = JSON.parse(row.payload);
        if (row.record_id !== genesisThreadRecordId(payload.scope, payload.appId, payload.thread.id)) fail('RECORD_DATA_INVALID');
        const app = appStatus.get(GENESIS_APPS, genesisAssetRecordId(payload.appId));
        if (!app) fail('RECORD_DATA_INVALID');
        // An older candidate could leave children behind after an explicitly confirmed App deletion.
        if (app.deleted) removed.push(row.record_id);
        else insertSummary(db, row.record_id, payload, { backfill: true });
    }
    deleteOldThreads(removed);
    // The old candidate's index rows only contained copies of summaries. The new directory is derived from threads.
    db.prepare('DELETE FROM records WHERE consumer=?').run(GENESIS_THREAD_INDEX);
    db.prepare('DELETE FROM collections WHERE consumer=?').run(GENESIS_THREAD_INDEX);
}

export function recordSummary(db, id, payload) {
    if (payload) insertSummary(db, id, payload);
    else db.prepare('DELETE FROM genesis_thread_directory WHERE record_id=?').run(id);
}

export function listOwnedThreadIds(db, appKey) {
    if (!exists(db)) return [];
    const active = db.prepare('SELECT records FROM collections WHERE consumer=?').get(GENESIS_THREADS)?.records ?? 0;
    if (active !== db.prepare('SELECT count(*) AS total FROM genesis_thread_directory').get().total) fail('RECORD_DATA_INVALID');
    return db.prepare('SELECT record_id FROM genesis_thread_directory WHERE app_key=?').all(appKey).map(row => row.record_id);
}

export function readThreadIndex(db, consumer, id) {
    const base = { consumerId: consumer.id, recordId: id, schemaVersion: consumer.schemaVersion, deleted: false };
    const rows = exists(db) ? db.prepare(`
        SELECT d.scope,d.app_id,d.thread_id,d.title,d.message_count,d.created_at,d.updated_at,
               r.created_at AS record_created_at,r.updated_at AS record_updated_at,r.revision
        FROM genesis_thread_directory d JOIN records r ON r.consumer=? AND r.record_id=d.record_id AND r.deleted=0
        WHERE d.index_id=? ORDER BY r.seq DESC LIMIT ?`).all(GENESIS_THREADS, id, MAX_THREADS_PER_SCOPE + 1) : [];
    if (!rows.length) return { ...base, status: 'missing', revision: 0, createdAt: null, updatedAt: null, payload: null };
    const hasMore = rows.length > MAX_THREADS_PER_SCOPE;
    const threads = rows.slice(0, MAX_THREADS_PER_SCOPE).map(row => ({
        id: row.thread_id, title: row.title, messageCount: row.message_count, createdAt: row.created_at, updatedAt: row.updated_at,
    }));
    return {
        ...base, status: 'active', revision: Math.max(...rows.map(row => row.revision)),
        createdAt: Math.min(...rows.map(row => row.record_created_at)), updatedAt: Math.max(...rows.map(row => row.record_updated_at)),
        payload: { scope: JSON.parse(rows[0].scope), appId: rows[0].app_id, threads, ...(hasMore ? { hasMore } : {}) },
    };
}
