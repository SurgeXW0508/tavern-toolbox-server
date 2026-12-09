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
        await rm(root, { recursive: true, force: true });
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
    return { json, post, request, upload, alice, bob, root,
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

    const catalog = { ...example.documents['genesis-catalog'], favoriteSummaries: Array.from({ length: 2000 }, (_, i) => ({
        id: 'fav-' + i, title: '藏', preview: '创'.repeat(160), source: example.favorite.source,
        presentation: example.favorite.presentation, createdAt: 1, updatedAt: 1,
    })) };
    assert.equal(code(await commit(env, documentPath('genesis-catalog'), catalog, 1)), 'DOCUMENT_TOO_LARGE');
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
    assert.equal(code(await commit(env, indexPath, example.index)), 'RECORD_TRANSITION_INVALID');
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
    assert.equal((await commit(env, indexPath, example.index)).status, 200);
    assert.equal(code(await erase(env, threadPath(), 1)), 'RECORD_DELETE_FORBIDDEN');
    assert.equal((await erase(env, appPath, 1)).status, 200);
    assert.equal(code(await commit(env, threadPath(), example.thread, 1)), 'RECORD_TRANSITION_INVALID');
    assert.equal((await erase(env, indexPath, 1)).status, 200);
    assert.equal((await erase(env, threadPath(), 1)).status, 200);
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
