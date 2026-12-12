import { removeAfterTests } from './fixtures/storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import sharp from 'sharp';
import { createCore } from '../src/core.js';
import { genesisAssetRecordId, genesisThreadRecordId } from '../src/genesis/consumers.js';

const example = JSON.parse(await readFile(new URL('../protocol/genesis.account-1.0.fixture.json', import.meta.url)));
const origin = 'https://example.invalid';
const protocol = { 'X-TTB-Protocol': '1.0' };

async function fixture(t) {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-genesis-http-'));
    await Promise.all(['alice', 'bob'].map(user => mkdir(path.join(root, user, 'characters'), { recursive: true })));
    const core = await createCore({
        policyOptions: { configPath: '/fixture/config', read: async () => JSON.stringify({
            schemaVersion: 1, core: { allowedOrigins: [origin] },
        }) },
        logger: { info() {}, error() {} },
    });
    const host = express();
    host.use(express.json({ limit: '3mb' }));
    host.use((req, _res, next) => {
        const user = req.get('X-Test-User') === 'bob' ? 'bob' : 'alice';
        req.user = { profile: { handle: user, enabled: true }, directories: { root: path.join(root, user) } };
        req.session = { csrfToken: 'fixture-csrf-token' };
        next();
    });
    const router = express.Router();
    core.attach(router);
    host.use(router);
    const server = host.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await core.shutdown();
        removeAfterTests(root);
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    async function status(user) {
        return (await (await fetch(url + '/v1/status', { headers: { ...protocol, 'X-Test-User': user } })).json()).data;
    }
    const alice = await status('alice');
    const bob = await status('bob');
    const headers = {
        ...protocol, 'X-TTB-Context': alice.contextId, Origin: origin, 'X-CSRF-Token': 'fixture-csrf-token',
    };
    function request(route, { method = 'GET', body, extra = {} } = {}) {
        return fetch(url + route, { method, headers: { ...headers, ...extra }, body });
    }
    async function json(route, options) {
        const res = await request(route, options);
        return { status: res.status, data: await res.json() };
    }
    function post(route, body, extra = {}) {
        return json(route, { method: 'POST', body: JSON.stringify(body), extra: { 'Content-Type': 'application/json', ...extra } });
    }
    async function upload(color, extra = {}) {
        const body = await sharp({ create: { width: 3, height: 2, channels: 3, background: color } }).png().toBuffer();
        return json('/v1/media/import/local', {
            method: 'POST', body, extra: { 'X-TTB-Media-Scope': example.mediaScope, 'Content-Type': 'image/png', ...extra },
        });
    }
    return { json, post, request, upload, status, alice, bob, root,
        recordsFile: path.join(root, 'alice/tavern-toolbox-server/account-records-v1/records.sqlite') };
}

const documentPath = id => '/v1/account/documents/' + id;
const recordPath = (consumer, id) => '/v1/account/records/' + consumer + '/' + id;
const appPath = recordPath('genesis-apps', genesisAssetRecordId(example.app.app.id));
const threadPath = (payload = example.thread) => recordPath(
    'genesis-threads', genesisThreadRecordId(payload.scope, payload.appId, payload.thread.id),
);
const indexPath = recordPath('genesis-thread-index', genesisThreadRecordId(example.index.scope, example.index.appId));
const commit = (env, route, payload, expectedRevision = 0, extra) => env.post(route + '/commit', {
    schemaVersion: 1, expectedRevision, payload,
}, extra);
const read = (env, route, extra) => env.json(route + '?schemaVersion=1', { extra });
const erase = (env, route, expectedRevision) => env.post(route + '/delete', { schemaVersion: 1, expectedRevision });
const mediaPath = id => '/v1/media/assets/' + id;
const governancePath = id => '/v1/governance/assets/' + id;
const code = result => result.data.error?.code;
function attach(thread, mediaRef) {
    thread.thread.messages[0].attachments.push({
        id: 'attachment-a', name: '图', mediaRef, type: 'image/png', size: 100, width: 3, height: 2, createdAt: 1,
    });
    return thread;
}

test('Genesis negotiates 8 consumers and preserves legacy HTTP, payloads and per-user CAS', async t => {
    const env = await fixture(t);
    const consumers = id => env.alice.capabilities.find(cap => cap.id === id).constraints.consumers;
    assert.equal(consumers('account.documents').length, 14);
    assert.equal(consumers('account.records').length, 29);
    const records = env.alice.capabilities.find(cap => cap.id === 'account.records');
    assert.deepEqual(records.constraints.exactReadOnlyConsumers, ['genesis-thread-index']);
    const media = env.alice.capabilities.find(cap => cap.id === 'media.assets');
    assert.equal(media.constraints.genesisContext, example.mediaScope);
    const summary = (await env.json('/v1/governance/summary')).data.data;
    assert.equal(summary.complete, true, JSON.stringify(summary.providers));
    for (const [name, payload] of Object.entries(example.documents)) {
        const route = documentPath(name);
        assert.equal((await read(env, route)).data.data.revision, 0);
        assert.deepEqual((await commit(env, route, payload)).data.data.payload, payload);
        assert.equal(code(await commit(env, route, payload)), 'REVISION_CONFLICT');
    }
    const bob = { 'X-Test-User': 'bob', 'X-TTB-Context': env.bob.contextId };
    assert.equal((await read(env, documentPath('genesis-catalog'), bob)).data.data.revision, 0);
    assert.equal(code(await read(env, appPath, { 'X-Test-User': 'bob' })), 'CONTEXT_CHANGED');
    assert.equal(code(await commit(env, appPath, example.app, 0, { 'X-CSRF-Token': 'bad' })), 'CSRF_REJECTED');
    const app = structuredClone(example.app);
    app.app.recipe.unshift({ id: 'long', title: '长提示', type: 'text', enabled: true, role: 'system', content: '龙'.repeat(120000) });
    assert.equal((await commit(env, appPath, app)).status, 200);
    app.app.recipe[0].content += '龙'.repeat(60000);
    assert.equal(code(await commit(env, appPath, app, 1)), 'RECORD_TOO_LARGE');
    assert.equal((await read(env, appPath)).data.data.payload.app.recipe[0].content.length, 120000);
    assert.equal((await read(env, appPath, bob)).data.data.status, 'missing');
    assert.equal((await commit(env, recordPath('genesis-templates', genesisAssetRecordId('template-a')), {
        id: 'template-a', app: example.app.app, quickCommands: example.app.quickCommands, createdAt: 1, updatedAt: 1,
    })).status, 200);
    assert.equal((await commit(env, recordPath('genesis-favorites', genesisAssetRecordId(example.favorite.id)), example.favorite)).status, 200);
    assert.equal((await read(env, documentPath('preset-workspace'))).status, 200);
    assert.equal((await env.json('/v1/account/records/genesis-apps')).data.data.records[0].payload, undefined);

    const card = { name: '创世应用', description: '跨端创作', icon: example.app.app.icon,
        accent: '#123456', nodeCount: 4, outputMode: 'markdown', createdAt: 1, updatedAt: 1 };
    const catalog = {
        appSummaries: Array.from({ length: 500 }, (_, i) => ({
            ...card, id: 'app-' + i, runtimeMode: 'inherit', connectionId: null, imageInput: { enabled: true }, importBackup: false,
        })),
        templateSummaries: Array.from({ length: 500 }, (_, i) => ({ ...card, id: 'template-' + i })),
        favoriteSummaries: Array.from({ length: 2000 }, (_, i) => ({
            id: 'fav-' + i, title: '收藏', preview: '创'.repeat(160), notePreview: '备注',
            source: { appId: 'app-a', appName: '写作', threadTitle: '创作对话' },
            presentation: example.favorite.presentation, createdAt: 1, updatedAt: 1,
        })),
    };
    assert.ok(Buffer.byteLength(JSON.stringify(catalog)) > 1024 ** 2);
    const catalogPath = documentPath('genesis-catalog');
    assert.equal((await commit(env, catalogPath, catalog, 1)).status, 200);
    const savedCatalog = (await read(env, catalogPath)).data.data;
    assert.deepEqual(savedCatalog.payload, catalog);
    for (const item of [...catalog.appSummaries, ...catalog.templateSummaries]) item.description = '长'.repeat(240);
    assert.equal(code(await commit(env, catalogPath, catalog, 2)), 'DOCUMENT_TOO_LARGE');
    assert.equal((await read(env, catalogPath)).data.data.revision, 2);
    const broken = structuredClone(example.documents['genesis-node-library']);
    broken.sets['set-a'].members = ['missing'];
    assert.equal(code(await commit(env, documentPath('genesis-node-library'), broken, 1)), 'DOCUMENT_INVALID');
    const polluted = structuredClone(example.app);
    polluted.app.recipe[0].extensions = JSON.parse('{"__proto__":{"role":"user"}}');
    assert.equal(code(await commit(env, appPath, polluted, 1)), 'RECORD_INVALID');
    polluted.app.recipe[0].extensions = {};
    polluted.app.connectionId = 'local-connection';
    assert.equal(code(await commit(env, appPath, polluted, 1)), 'RECORD_INVALID');
});

test('Genesis scopes, versions, live App and index enforce the intended record ownership', async t => {
    const env = await fixture(t);
    assert.equal(code(await commit(env, threadPath(), example.thread)), 'RECORD_TRANSITION_INVALID');
    assert.equal((await commit(env, appPath, example.app)).status, 200);
    assert.equal(code(await commit(env, indexPath, example.index)), 'RECORD_READ_ONLY');
    const variant = structuredClone(example.thread);
    variant.scope = { kind: 'character', owner: '角色.png', chat: '同名 1' };
    variant.thread.messages[0].versions.push({ id: 'version-b', content: '文'.repeat(500000), source: 'edit', createdAt: 2 });
    variant.thread.messages[0].activeVersionId = 'version-b';
    assert.equal(code(await commit(env, threadPath(), variant)), 'RECORD_TRANSITION_INVALID');
    assert.equal((await commit(env, threadPath(variant), variant)).status, 200);
    const invalid = structuredClone(example.thread);
    invalid.thread.messages[0].activeVersionId = 'missing';
    assert.equal(code(await commit(env, threadPath(), invalid)), 'RECORD_INVALID');
    assert.equal((await commit(env, threadPath(), example.thread)).status, 200);
    assert.deepEqual((await read(env, indexPath)).data.data.payload, example.index);
    assert.equal(code(await erase(env, indexPath, 1)), 'RECORD_READ_ONLY');
    assert.equal((await erase(env, threadPath(), 1)).status, 200);
    assert.equal((await read(env, indexPath)).data.data.status, 'missing');
    const newThread = structuredClone(example.thread);
    newThread.thread.id = 'new-thread-a';
    assert.equal((await commit(env, threadPath(newThread), newThread)).status, 200);
    newThread.thread.title = '重命名';
    assert.equal((await commit(env, threadPath(newThread), newThread, 1)).status, 200);
    assert.deepEqual((await read(env, indexPath)).data.data.payload.threads.map(thread => thread.id), ['new-thread-a']);
    assert.equal((await read(env, indexPath)).data.data.payload.threads[0].title, '重命名');
});

test('Genesis protects original media across single and batch deletion, preserves branches, and isolates broken originals', async t => {
    const env = await fixture(t);
    assert.equal(code(await env.upload('red', { 'X-TTB-Context': 'stale' })), 'CONTEXT_CHANGED');
    const upload = await env.upload('green');
    assert.equal(upload.status, 200, JSON.stringify(upload.data));
    const { mediaRef } = upload.data.data;
    const asset = mediaPath(mediaRef.assetId);
    const scoped = { 'X-TTB-Media-Scope': example.mediaScope };
    assert.equal((await env.request(asset + '/original', { extra: { ...scoped, 'X-TTB-Context': 'stale' } })).status, 409);
    assert.equal((await env.request(asset + '/original', { extra: scoped })).status, 200);
    assert.equal((await env.request(asset + '/original', { extra: { 'X-TTB-Context': '', 'X-TTB-Protocol': '' } })).status, 200);
    const bob = { 'X-Test-User': 'bob', 'X-TTB-Context': env.bob.contextId };
    assert.equal((await env.request(asset + '/original', { extra: { ...scoped, ...bob } })).status, 404);
    assert.equal((await commit(env, appPath, example.app, 0, bob)).status, 200);
    assert.equal((await commit(env, appPath, example.app)).status, 200);
    const thread = attach(structuredClone(example.thread), mediaRef);
    assert.equal(code(await commit(env, threadPath(), thread, 0, bob)), 'RECORD_MEDIA_UNAVAILABLE');
    assert.equal((await commit(env, threadPath(), thread)).status, 200);
    const branch = structuredClone(thread);
    branch.thread.id = 'branch-a';
    assert.equal((await commit(env, threadPath(branch), branch)).status, 200);
    assert.equal(code(await env.json(asset, { method: 'DELETE' })), 'MEDIA_REFERENCED');
    const free = (await env.upload('red')).data.data.mediaRef.assetId;
    const cleaned = await env.post('/v1/governance/delete', { assetIds: [mediaRef.assetId, free] });
    assert.deepEqual(cleaned.data.data.items.map(item => item.deleted), [false, true]);
    const lost = attach(structuredClone(example.thread), { provider: 'server', assetId: free });
    lost.thread.id = 'new-thread';
    assert.equal(code(await commit(env, threadPath(lost), lost)), 'RECORD_MEDIA_UNAVAILABLE');
    assert.equal((await erase(env, threadPath(branch), 1)).status, 200);
    const detail = (await env.json(governancePath(mediaRef.assetId))).data.data;
    assert.equal(detail.references.total, 1);
    assert.equal(detail.references.items[0].groupLabel, thread.thread.title);
    const mediaRoot = path.join(env.root, 'alice/tavern-toolbox-server/media-v1/originals');
    const original = (await readdir(mediaRoot)).find(name => name.startsWith(mediaRef.assetId));
    await rm(path.join(mediaRoot, original));
    thread.thread.messages[0].versions[0].content = '坏图不影响手动编辑';
    assert.equal((await commit(env, threadPath(), thread, 1)).status, 200);
    assert.equal((await env.request(asset + '/original', { extra: scoped })).status, 503);
    thread.thread.messages[0].attachments = [];
    assert.equal((await commit(env, threadPath(), thread, 2)).status, 200);
});

test('Genesis projection writes roll back with dialogue CAS and incomplete projections block cleanup', async t => {
    const env = await fixture(t);
    await commit(env, appPath, example.app);
    await commit(env, threadPath(), example.thread);
    const { mediaRef } = (await env.upload('blue')).data.data;
    const db = new DatabaseSync(env.recordsFile);
    t.after(() => db.close());
    db.exec(`CREATE TRIGGER fixture_stop BEFORE INSERT ON genesis_media_refs
        BEGIN SELECT RAISE(ABORT, 'fixture projection abort'); END`);
    const thread = attach(structuredClone(example.thread), mediaRef);
    assert.equal((await commit(env, threadPath(), thread, 1)).status, 503);
    assert.deepEqual((await read(env, threadPath())).data.data.payload, example.thread);
    db.exec('DROP TRIGGER fixture_stop');
    assert.equal((await commit(env, threadPath(), thread, 1)).status, 200);
    db.exec('DELETE FROM genesis_media_refs');
    assert.equal(code(await env.json(mediaPath(mediaRef.assetId), { method: 'DELETE' })), 'REFERENCE_ANALYSIS_INCOMPLETE');
    const batch = await env.post('/v1/governance/delete', { assetIds: [mediaRef.assetId] });
    assert.equal(batch.data.data.items[0].code, 'REFERENCE_ANALYSIS_INCOMPLETE');
});

test('Genesis HTTP binding and shared hard delete cannot both succeed for the same image', async t => {
    const env = await fixture(t);
    await commit(env, appPath, example.app);
    for (const [index, color] of ['orange', 'purple'].entries()) {
        const { mediaRef } = (await env.upload(color)).data.data;
        const thread = attach(structuredClone(example.thread), mediaRef);
        thread.thread.id += index;
        const binding = () => commit(env, threadPath(thread), thread);
        const deleting = index === 0
            ? () => env.json(mediaPath(mediaRef.assetId), { method: 'DELETE' })
            : () => env.post('/v1/governance/delete', { assetIds: [mediaRef.assetId] });
        const [written, deleted] = await Promise.all([binding(), deleting()]);
        const didDelete = index === 0 ? deleted.status === 200 : deleted.data.data.items[0].deleted;
        assert.notEqual(written.status === 200, didDelete);
        if (didDelete) assert.equal(code(written), 'RECORD_MEDIA_UNAVAILABLE');
        else assert.equal(index === 0 ? code(deleted) : deleted.data.data.items[0].code, 'MEDIA_REFERENCED');
    }
});

test('Genesis accepts opaque host identities in thread scopes, favorites, catalog, and worldbook selections', async t => {
    const env = await fixture(t);
    const book = ' 海/世界书 ' + '长'.repeat(260) + ' ';
    const app = structuredClone(example.app);
    const bookNode = {
        id: 'worldbook', title: '世界书', enabled: true, type: 'carrier', role: 'system', source: 'worldbook',
        options: { mode: 'selected', selectedBooks: [book], selectedEntries: [{ book, uid: 42, title: '条目' }] },
    };
    app.app.recipe.push(bookNode);
    assert.equal((await commit(env, appPath, app)).status, 200);
    const library = structuredClone(example.documents['genesis-node-library']);
    library.items['node-a'].node = bookNode;
    assert.equal((await commit(env, documentPath('genesis-node-library'), library)).status, 200);
    const variant = structuredClone(example.thread);
    variant.scope = { kind: 'group', owner: ' 群/组' + '群'.repeat(260), chat: ' 跑团/历史' + '聊'.repeat(260) + ' ' };
    const source = { ...example.favorite.source, chatKey: 'Fate/Zero::2026/12/10', threadId: variant.thread.id };
    variant.thread.messages[0].favoriteSource = source;
    assert.equal((await commit(env, threadPath(variant), variant)).status, 200);
    const variantIndex = recordPath('genesis-thread-index', genesisThreadRecordId(variant.scope, variant.appId));
    assert.deepEqual((await read(env, variantIndex)).data.data.payload.scope, variant.scope);
    const favorite = { ...example.favorite, source };
    const favoritePath = recordPath('genesis-favorites', genesisAssetRecordId(favorite.id));
    assert.equal((await commit(env, favoritePath, favorite)).status, 200);
    const catalog = { ...example.documents['genesis-catalog'], favoriteSummaries: [{
        id: favorite.id, title: favorite.title, preview: '片段', notePreview: '备注', source,
        presentation: favorite.presentation, createdAt: 1, updatedAt: 1,
    }] };
    assert.equal((await commit(env, documentPath('genesis-catalog'), catalog)).status, 200);
    assert.equal(code(await commit(env, favoritePath, { ...favorite, source: { ...source, chatKey: 'Bad\nkey' } }, 1)), 'RECORD_INVALID');
    const invalid = structuredClone(variant);
    invalid.scope.chat = 'a'.repeat(513);
    assert.equal(code(await commit(env, threadPath(invalid), invalid)), 'RECORD_INVALID');
});

test('Genesis App deletion atomically releases its threads across scopes while retaining another App’s shared image', async t => {
    const env = await fixture(t);
    const { mediaRef } = (await env.upload('blue')).data.data;
    const soloRef = (await env.upload('orange')).data.data.mediaRef;
    const otherApp = { ...example.app, app: { ...example.app.app, id: 'app-b' } };
    const otherPath = recordPath('genesis-apps', genesisAssetRecordId(otherApp.app.id));
    assert.equal((await commit(env, appPath, example.app)).status, 200);
    assert.equal((await commit(env, otherPath, otherApp)).status, 200);
    const base = attach(structuredClone(example.thread), mediaRef);
    const group = attach({
        ...structuredClone(example.thread), scope: { kind: 'group', owner: 'room-b', chat: 'group-b' },
    }, soloRef);
    const sibling = { ...structuredClone(base), appId: otherApp.app.id };
    for (const data of [base, group, sibling]) assert.equal((await commit(env, threadPath(data), data)).status, 200);
    const groupIndex = recordPath('genesis-thread-index', genesisThreadRecordId(group.scope, group.appId));
    assert.equal((await read(env, groupIndex)).data.data.payload.threads.length, 1);
    const db = new DatabaseSync(env.recordsFile);
    t.after(() => db.close());
    db.exec(`CREATE TRIGGER fixture_ignore_app_delete BEFORE UPDATE ON records
        WHEN OLD.consumer = 'genesis-apps' AND NEW.deleted=1 BEGIN SELECT RAISE(ABORT, 'fixture app delete abort'); END`);
    assert.equal((await erase(env, appPath, 1)).status, 503);
    assert.equal((await read(env, appPath)).data.data.status, 'active');
    assert.equal((await read(env, threadPath(group))).data.data.status, 'active');
    assert.equal(code(await env.json(mediaPath(soloRef.assetId), { method: 'DELETE' })), 'MEDIA_REFERENCED');
    db.exec('DROP TRIGGER fixture_ignore_app_delete');
    assert.equal((await erase(env, appPath, 1)).data.data.status, 'deleted');
    assert.equal((await read(env, appPath)).data.data.status, 'deleted');
    for (const data of [base, group]) {
        assert.equal((await read(env, threadPath(data))).data.data.status, 'deleted');
        assert.equal(code(await commit(env, threadPath(data), data, 1)), 'REVISION_CONFLICT');
    }
    assert.equal((await read(env, indexPath)).data.data.status, 'missing');
    assert.equal((await read(env, groupIndex)).data.data.status, 'missing');
    assert.equal((await read(env, threadPath(sibling))).data.data.status, 'active');
    assert.equal(code(await env.json(mediaPath(mediaRef.assetId), { method: 'DELETE' })), 'MEDIA_REFERENCED');
    assert.equal((await env.request(mediaPath(soloRef.assetId) + '/original')).status, 200);
    assert.equal((await env.json(mediaPath(soloRef.assetId), { method: 'DELETE' })).status, 200);
    const late = { ...structuredClone(base), thread: { ...base.thread, id: 'late-thread' } };
    assert.equal(code(await commit(env, threadPath(late), late)), 'RECORD_TRANSITION_INVALID');
});

test('Genesis restores an older candidate’s missing directory and completes its already-confirmed App deletion', async t => {
    const env = await fixture(t);
    const { mediaRef } = (await env.upload('purple')).data.data;
    const obsoleteApp = { ...example.app, app: { ...example.app.app, id: 'obsolete-app' } };
    const obsoleteId = genesisAssetRecordId(obsoleteApp.app.id);
    await commit(env, appPath, example.app);
    await commit(env, recordPath('genesis-apps', obsoleteId), obsoleteApp);
    await commit(env, threadPath(), example.thread);
    const orphan = { ...attach(structuredClone(example.thread), mediaRef), appId: obsoleteApp.app.id };
    assert.equal((await commit(env, threadPath(orphan), orphan)).status, 200);
    const db = new DatabaseSync(env.recordsFile);
    t.after(() => db.close());
    const staleIndex = genesisThreadRecordId(example.index.scope, example.index.appId);
    db.exec('DROP TABLE genesis_thread_directory');
    db.prepare(`INSERT INTO records(consumer,record_id,schema_version,revision,deleted,created_at,updated_at,payload,storage_bytes)
        VALUES('genesis-thread-index',?,1,2,1,1,2,NULL,320)`).run(staleIndex);
    const charge = db.prepare("SELECT storage_bytes FROM records WHERE consumer='genesis-apps' AND record_id=?").get(obsoleteId).storage_bytes;
    db.prepare("UPDATE records SET deleted=1,payload=NULL,revision=2,storage_bytes=320 WHERE consumer='genesis-apps' AND record_id=?").run(obsoleteId);
    db.prepare("UPDATE collections SET records=records-1,tombstones=tombstones+1,bytes=bytes-? WHERE consumer='genesis-apps'").run(charge - 320);
    assert.equal((await env.status('alice')).modules.find(item => item.id === 'account-records').state, 'ready');
    assert.equal((await read(env, threadPath(orphan))).data.data.status, 'deleted');
    assert.deepEqual((await read(env, indexPath)).data.data.payload, example.index);
    assert.equal((await env.json(mediaPath(mediaRef.assetId), { method: 'DELETE' })).status, 200);
});

test('Genesis enforces the scope cap in the thread transaction and rolls back the rejected media binding', async t => {
    const env = await fixture(t);
    await commit(env, appPath, example.app);
    const thread = structuredClone(example.thread);
    for (let i = 0; i < 50; i++) {
        thread.thread.id = 'thread-' + i;
        assert.equal((await commit(env, threadPath(thread), thread)).status, 200);
    }
    const { mediaRef } = (await env.upload('green')).data.data;
    const overflow = attach(structuredClone(example.thread), mediaRef);
    assert.equal(code(await commit(env, threadPath(overflow), overflow)), 'RECORD_COLLECTION_FULL');
    assert.equal((await read(env, threadPath(overflow))).data.data.status, 'missing');
    assert.equal((await read(env, indexPath)).data.data.payload.threads.length, 50);
    assert.equal((await env.json(mediaPath(mediaRef.assetId), { method: 'DELETE' })).status, 200);
});
