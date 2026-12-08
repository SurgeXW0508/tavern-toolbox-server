import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { WorldbookStore } from '../src/worldbook/store.js';
const token = () => `${Date.now()}-${randomUUID()}`;
async function fixture(t) {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-reconcile-'));
    const s = new WorldbookStore(root, DatabaseSync); await s.initialize();
    t.after(async () => { s.close(); await rm(root, { recursive: true, force: true }); });
    const send = (action, data, commandId = token()) => s.execute({ commandId, action, data });
    const read = value => s.features.read(value);
    const columnId = s.summary(1).columns[0].id;
    const context = () => read({ kind: 'import-context', columnId });
    const batch = (entries, destination = { parentId: null }, snapshot = context()) => ({ columnId, structureRevision: snapshot.column.structureRevision, folderToken: snapshot.folderToken, locator: 'XP', destination, entries });
    return { s, send, read, columnId, context, batch };
}
const entries = n => Array.from({ length: n }, (_, uid) => ({ uid, title: `Entry ${uid}` }));
test('builtin batch import 63; duplicate-safe concurrent preview, replay and additions retain exact identities under Schema 3', async t => {
    const e = await fixture(t), preview = e.context(), data = e.batch(entries(63), { parentId: null }, preview);
    e.send('column-import', e.batch(entries(3)));
    const commandId = token(), result = e.send('column-import', data, commandId);
    assert.equal(result.added, 60); assert.equal(result.existing, 3);
    assert.equal(e.send('column-import', data, commandId).replayed, true);
    assert.equal(e.send('column-import', e.batch(entries(63))).added, 0);
    assert.equal(e.send('column-import', e.batch(entries(68))).added, 5);
    assert.equal(e.s.one('SELECT COUNT(*) n FROM materials').n, 68);
    assert.equal(e.s.one('SELECT COUNT(DISTINCT id) n FROM materials').n, 68);
    assert.equal(e.s.one('PRAGMA user_version').user_version, 4);
    assert.throws(() => e.send('column-import', e.batch(entries(101))), { code: 'WORLDBOOK_VALIDATION' });
});
test('folder changes reject stale destinations; no partial imports or accidental reposition', async t => {
    const e = await fixture(t), preview = e.context();
    e.send('column-import', e.batch(entries(1), { newFolderName: 'XP' }));
    assert.throws(() => e.send('column-import', e.batch(entries(63), { parentId: null }, preview)), { code: 'WORLDBOOK_TREE_CHANGED' });
    assert.equal(e.s.one('SELECT COUNT(*) n FROM materials').n, 1);
});
test('column-scoped Sources and guarded global migration show both columns, protect unrelated sources and stable identity', async t => {
    const e = await fixture(t), other = e.s.summary(1).columns[1].id;
    e.send('column-import', e.batch(entries(60)));
    const c = e.read({ kind: 'import-context', columnId: other });
    e.send('column-import', { ...e.batch(entries(3)), columnId: other, structureRevision: c.column.structureRevision, folderToken: c.folderToken });
    e.send('column-import', { ...e.batch([{ uid: 90, title: 'Skill' }]), locator: 'Skill' });
    const sources = e.read({ kind: 'column-sources', columnId: other });
    assert.deepEqual(sources.items.map(r => r.locator), ['XP']);
    const sourceId = sources.items[0].id, before = e.read({ kind: 'source-impact', columnId: other, sourceId });
    assert.equal(before.columns.length, 2); assert.equal(before.total, 63);
    assert.equal(e.s.one('SELECT locator FROM sources WHERE id=?', sourceId).locator, 'XP', 'preview/cancel is read-only');
    const skill = e.s.one("SELECT * FROM sources WHERE locator='Skill'");
    assert.throws(() => e.read({ kind: 'source-impact', columnId: other, sourceId: skill.id }), { code: 'WORLDBOOK_NOT_FOUND' });
    e.send('column-import', e.batch([{ uid: 200, title: 'Concurrent' }]));
    assert.throws(() => e.send('source-migrate', { columnId: other, id: sourceId, revision: before.source.revision, locator: 'XP v2', impactToken: before.impactToken }), { code: 'WORLDBOOK_CONFLICT' });
    const latest = e.read({ kind: 'source-impact', columnId: other, sourceId });
    e.send('source-migrate', { columnId: other, id: sourceId, revision: latest.source.revision, locator: 'XP v2', impactToken: latest.impactToken });
    assert.equal(e.s.one('SELECT locator FROM sources WHERE id=?', sourceId).locator, 'XP v2');
    assert.equal(e.s.one('SELECT COUNT(*) n FROM wb_bindings WHERE repair_pending=1').n, 64);
    assert.throws(() => e.send('column-import', { ...e.batch(entries(1)), expectedSource: { id: sourceId, revision: 1 } }), { code: 'WORLDBOOK_CONFLICT' });
    assert.deepEqual(e.s.one('SELECT * FROM sources WHERE id=?', skill.id), skill);
});

test('legacy Source rebind permits one Column only; shared Sources require guarded migration, while receipts still replay', async t => {
    const e = await fixture(t);
    e.send('column-import', e.batch(entries(3)));
    const source = e.read({ kind: 'column-sources', columnId: e.columnId }).items[0];
    const commandId = token(), legacy = { id: source.id, revision: source.revision, locator: 'XP v1' };
    e.send('source-rebind', legacy, commandId);
    const other = e.s.summary(1).columns[1].id, context = e.read({ kind: 'import-context', columnId: other });
    e.send('column-import', { ...e.batch(entries(2)), columnId: other, locator: 'XP v1', structureRevision: context.column.structureRevision, folderToken: context.folderToken });
    const beforeSource = e.s.one('SELECT * FROM sources WHERE id=?', source.id);
    const beforeBindings = e.s.all('SELECT * FROM wb_bindings ORDER BY material_id');
    assert.throws(() => e.send('source-rebind', { id: source.id, revision: 2, locator: 'XP v2' }), { code: 'WORLDBOOK_CONFLICT' });
    assert.deepEqual(e.s.one('SELECT * FROM sources WHERE id=?', source.id), beforeSource);
    assert.deepEqual(e.s.all('SELECT * FROM wb_bindings ORDER BY material_id'), beforeBindings);
    assert.equal(e.send('source-rebind', legacy, commandId).replayed, true);
    assert.deepEqual(e.s.one('SELECT * FROM sources WHERE id=?', source.id), beforeSource);
    assert.throws(() => e.send('source-rebind', { id: source.id, revision: 2, locator: 'XP v2', allowShared: true }), { code: 'WORLDBOOK_VALIDATION' });
    const impact = e.read({ kind: 'source-impact', columnId: e.columnId, sourceId: source.id });
    e.send('source-migrate', { columnId: e.columnId, id: source.id, revision: 2, locator: 'XP v2', impactToken: impact.impactToken });
    assert.equal(e.s.one('SELECT locator FROM sources WHERE id=?', source.id).locator, 'XP v2');
    assert.equal(e.s.one('SELECT COUNT(*) n FROM wb_bindings WHERE repair_pending=1').n, 5);
});

test('a fully concurrent-existing batch creates no empty folder; a later batch can fulfill the same new-folder intent', async t => {
    const e = await fixture(t), preview = e.context();
    e.send('column-import', e.batch(entries(100)));
    const first = e.send('column-import', e.batch(entries(100), { newFolderName: 'XP' }, preview));
    assert.equal(first.added, 0); assert.equal(first.existing, 100); assert.equal(first.parentId, null);
    assert.equal(e.s.one('SELECT COUNT(*) n FROM folders').n, 0);
    const second = e.send('column-import', e.batch(entries(150).slice(100), { newFolderName: 'XP' }));
    assert.equal(second.added, 50); assert(second.parentId);
    assert.equal(e.s.one('SELECT COUNT(*) n FROM materials WHERE parent_id=?', second.parentId).n, 50);
    assert.equal(e.s.one('SELECT COUNT(*) n FROM materials WHERE parent_id IS NULL').n, 100);
});

test('global source-migrate merges into an existing target source without collision, marks only migrated bindings repair_pending, and preserves legacy source-rebind collision guard', async t => {
    const e = await fixture(t), other = e.s.summary(1).columns[1].id;
    e.send('column-import', { ...e.batch(entries(3)), locator: 'b' });
    const otherCtx = e.read({ kind: 'import-context', columnId: other });
    e.send('column-import', { ...e.batch([{ uid: 10, title: 'Entry 10' }]), columnId: other, locator: 'b', structureRevision: otherCtx.column.structureRevision, folderToken: otherCtx.folderToken });

    // User manually rebinds 1 item to '【b】' first -> creates target source row
    const firstMat = e.s.all("SELECT m.id,b.revision FROM materials m JOIN sources s ON s.id=m.source_id JOIN wb_bindings b ON b.material_id=m.id WHERE s.locator='b' AND m.column_id=? ORDER BY m.entry_uid", e.columnId)[0];
    e.send('binding-rebind', { id: firstMat.id, bindingRevision: firstMat.revision, source: { locator: '【b】', uid: 0, title: 'Entry 0' } });

    const oldSource = e.s.one("SELECT * FROM sources WHERE locator='b'");
    const targetSource = e.s.one("SELECT * FROM sources WHERE locator='【b】'");
    const targetBindingBefore = e.s.one('SELECT lifecycle,repair_pending,revision FROM wb_bindings WHERE material_id=?', firstMat.id);
    const col1TreeBefore = e.s.column(e.columnId).tree_revision;
    const col2TreeBefore = e.s.column(other).tree_revision;

    // Global source-impact without columnId works across all referencing columns
    const globalImpact = e.read({ kind: 'source-impact', sourceId: oldSource.id });
    assert.equal(globalImpact.columns.length, 2);
    assert.equal(globalImpact.total, 3);

    // Global source-migrate without columnId safely merges 'b' -> '【b】'
    const migrated = e.send('source-migrate', {
        id: oldSource.id,
        revision: globalImpact.source.revision,
        locator: '【b】',
        impactToken: globalImpact.impactToken,
    });
    assert.equal(migrated.sourceId, targetSource.id);
    assert.equal(migrated.mergedFromSourceId, oldSource.id);
    assert.equal(migrated.sourcesChanged, true);
    assert.deepEqual(migrated.sourceIdsRemoved, [oldSource.id]);
    assert.equal(e.s.one('SELECT * FROM sources WHERE id=?', oldSource.id), undefined);
    assert.equal(e.s.one('SELECT revision FROM sources WHERE id=?', targetSource.id).revision, targetSource.revision + 1);
    assert.equal(e.s.column(e.columnId).tree_revision, col1TreeBefore + 1);
    assert.equal(e.s.column(other).tree_revision, col2TreeBefore + 1);

    // Already-rebound target binding was untouched; migrated 3 items have repair_pending = 1
    assert.deepEqual(e.s.one('SELECT lifecycle,repair_pending,revision FROM wb_bindings WHERE material_id=?', firstMat.id), targetBindingBefore);
    assert.equal(e.s.one('SELECT COUNT(*) n FROM wb_bindings WHERE repair_pending=1').n, 3);
    assert.equal(e.s.one('SELECT COUNT(*) n FROM materials WHERE source_id=?', targetSource.id).n, 4);

    const pending = e.s.one(
        'SELECT m.id,m.entry_uid,b.lifecycle,b.revision FROM materials m JOIN wb_bindings b ON b.material_id=m.id WHERE m.source_id=? AND b.repair_pending=1',
        targetSource.id,
    );
    assert.equal(pending.lifecycle, 'detached');
    e.send('binding-observe', { observations: [{
        id: pending.id, sourceId: targetSource.id, locator: '【b】', uid: pending.entry_uid,
        bindingRevision: pending.revision, lifecycle: 'active', title: 'A different entry',
    }] });
    const guarded = e.s.one('SELECT m.entry_title,b.lifecycle,b.repair_pending FROM materials m JOIN wb_bindings b ON b.material_id=m.id WHERE m.id=?', pending.id);
    assert.equal(guarded.lifecycle, 'detached');
    assert.equal(guarded.repair_pending, 0);
    assert.equal(guarded.entry_title, 'Entry ' + pending.entry_uid);


    // Legacy source-rebind still enforces WORLDBOOK_SOURCE_COLLISION on single-column source
    e.send('column-import', { ...e.batch([{ uid: 99, title: 'Solo' }]), locator: 'solo' });
    const solo = e.s.one("SELECT * FROM sources WHERE locator='solo'");
    assert.throws(() => e.send('source-rebind', { id: solo.id, revision: solo.revision, locator: '【b】' }), { code: 'WORLDBOOK_SOURCE_COLLISION' });
});

test('enablePlan skips missingBooks cleanly while unknownBooks/unreconciled still fail; candidate sessions and preset-capture isolate unknownBooks by scope', async t => {
    const { WorldbookCandidateSessions } = await import('../src/worldbook/candidate-sessions.js');
    const e = await fixture(t), colA = e.columnId, colB = e.s.summary(1).columns[1].id;
    e.send('column-import', { ...e.batch([{ uid: 1, title: 'A1' }, { uid: 2, title: 'A2' }]), locator: 'BookA' });
    e.send('column-import', { ...e.batch([{ uid: 10, title: 'M1' }]), locator: 'BookMissing' });
    const ctxB = e.read({ kind: 'import-context', columnId: colB });
    e.send('column-import', { ...e.batch([{ uid: 20, title: 'B1' }]), columnId: colB, locator: 'BookBroken', structureRevision: ctxB.column.structureRevision, folderToken: ctxB.folderToken });

    const matA1 = e.s.one("SELECT id FROM materials WHERE column_id=? AND entry_uid=1", colA);
    const matM1 = e.s.one("SELECT id FROM materials WHERE column_id=? AND entry_uid=10", colA);
    const presetA = e.send('preset-create', { name: '栏目A方案', columnId: colA, memberIds: [matA1.id, matM1.id] });

    // enablePlan with BookMissing in missingBooks skips M1 and keeps BookA entries executable
    const runtimeWithMissing = {
        observed: true,
        bindings: [
            { locator: 'BookA', uid: 1, enabled: false },
            { locator: 'BookA', uid: 2, enabled: true },
        ],
        unknownBooks: ['BookBroken'],
        missingBooks: ['BookMissing'],
    };
    const plan = e.s.features.read({ kind: 'plan', presetId: presetA.presetId, revision: 1, runtimeToken: 'tok' }, runtimeWithMissing);
    assert.equal(plan.total, 2);
    assert.equal(plan.skipped, 1);
    assert.deepEqual(plan.items.map(r => r.uid), [1, 2]);

    // Without missingBooks declaration, missing entry still triggers fail-closed WORLDBOOK_RUNTIME_UNAVAILABLE
    assert.throws(
        () => e.s.features.read({ kind: 'plan', presetId: presetA.presetId, revision: 1, runtimeToken: 'tok' }, { ...runtimeWithMissing, missingBooks: [] }),
        { code: 'WORLDBOOK_RUNTIME_UNAVAILABLE' },
    );

    // Scoped unknownBooks: colA roll & preset-capture SUCCEED even though colB's BookBroken is in unknownBooks
    const sessions = new WorldbookCandidateSessions();
    const ctx = { userRoot: 'u1', contextId: 'c1' };
    const rollA = sessions.read(ctx, e.s, { kind: 'roll', scope: { columnId: colA }, runtimeToken: 'tok', limit: 5 }, runtimeWithMissing);
    assert.equal(rollA.items.length, 1);
    assert.equal(rollA.items[0].source.uid, 1);
    // colB roll and global roll MUST fail closed because BookBroken is in scope
    assert.throws(() => sessions.read(ctx, e.s, { kind: 'roll', scope: { columnId: colB }, runtimeToken: 'tok', limit: 5 }, runtimeWithMissing), { code: 'WORLDBOOK_RUNTIME_UNAVAILABLE' });
    assert.throws(() => sessions.read(ctx, e.s, { kind: 'roll', scope: {}, runtimeToken: 'tok', limit: 5 }, runtimeWithMissing), { code: 'WORLDBOOK_RUNTIME_UNAVAILABLE' });

    // preset-capture on colA succeeds; global preset-capture fails closed due to BookBroken in colB
    const capturedA = e.s.execute(
        { commandId: token(), action: 'preset-capture', data: { id: presetA.presetId, revision: 1, runtimeToken: 'tok' } },
        { getRuntime: () => runtimeWithMissing },
    );
    assert.equal(capturedA.revision, 2);
    const globalPreset = e.send('preset-create', { name: '全局方案', columnId: null, memberIds: [] });
    assert.throws(
        () => e.s.execute(
            { commandId: token(), action: 'preset-capture', data: { id: globalPreset.presetId, revision: 1, runtimeToken: 'tok' } },
            { getRuntime: () => runtimeWithMissing },
        ),
        { code: 'WORLDBOOK_RUNTIME_UNAVAILABLE' },
    );
});
