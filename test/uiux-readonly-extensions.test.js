import { removeAfterTests } from './fixtures/storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import sharp from 'sharp';
import { createCore } from '../src/core.js';
import { createMedia } from '../src/media/index.js';
import { createGovernance } from '../src/governance/index.js';
import { createAudioLibrary } from '../src/audio-library/store.js';
import { createAudioSources } from '../src/audio-sources/store.js';
import { validatePolicy } from '../src/config.js';

function makeWav(durationSeconds = 2, sampleRate = 8000) {
    const channels = 1, bitsPerSample = 16;
    const byteRate = sampleRate * channels * (bitsPerSample / 8);
    const dataSize = Math.round(byteRate * durationSeconds);
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(byteRate, 28);
    buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
    buf.writeUInt16LE(bitsPerSample, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataSize, 40);
    return buf;
}

function makeM4aHeader(timescale = 44100, durationTicks = 44100 * 12) {
    const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(4), Buffer.from('M4A isom')]);
    const mvhd = Buffer.alloc(36);
    mvhd.writeUInt32BE(36, 0);
    mvhd.write('mvhd', 4, 'ascii');
    mvhd[8] = 0;
    mvhd.writeUInt32BE(timescale, 20);
    mvhd.writeUInt32BE(durationTicks, 24);
    const moov = Buffer.alloc(8 + mvhd.length);
    moov.writeUInt32BE(moov.length, 0);
    moov.write('moov', 4, 'ascii');
    mvhd.copy(moov, 8);
    return Buffer.concat([ftyp, moov]);
}

test('Governance assets expose read-only primaryReference and lastReferencedAt without breaking unreferenced items', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-gov-ext-'));
    await mkdir(path.join(root, 'alice', 'characters'), { recursive: true });
    const origin = 'https://example.invalid';
    const core = await createCore({
        policyOptions: { configPath: '/fixture', read: async () => JSON.stringify({ schemaVersion: 1, core: { allowedOrigins: [origin] } }) },
    });
    const app = express();
    app.use(express.json({ limit: 1024 * 1024 }));
    app.use((req, _res, next) => {
        req.user = { profile: { handle: 'alice', enabled: true }, directories: { root: path.join(root, 'alice') } };
        req.session = { csrfToken: 'csrf' };
        next();
    });
    const router = express.Router();
    core.attach(router);
    app.use('/api/plugins/tavern-toolbox-server', router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await core.shutdown();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        removeAfterTests(root);
    });
    const base = `http://127.0.0.1:${server.address().port}/api/plugins/tavern-toolbox-server`;
    const status = (await (await fetch(base + '/v1/status', { headers: { 'X-TTB-Protocol': '1.0' } })).json()).data;
    const govCap = status.capabilities.find(item => item.id === 'media.governance');
    assert.equal(govCap.constraints.primaryReference, true);
    assert.equal(govCap.constraints.lastReferencedAt, true);
    assert.equal(govCap.constraints.animatedFilter, true);
    assert.equal(govCap.constraints.recentSort, true);
    const ctx = status.contextId;
    const headers = { 'X-TTB-Protocol': '1.0', 'X-TTB-Context': ctx, Origin: origin, 'X-CSRF-Token': 'csrf' };

    const pngA = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } }).png().toBuffer();
    const pngB = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).png().toBuffer();
    const uploadedA = (await (await fetch(base + '/v1/media/import/local', { method: 'POST', headers: { ...headers, 'Content-Type': 'image/png' }, body: pngA })).json()).data;
    const uploadedB = (await (await fetch(base + '/v1/media/import/local', { method: 'POST', headers: { ...headers, 'Content-Type': 'image/png' }, body: pngB })).json()).data;

    const commitRes = await fetch(base + '/v1/business/collections/outfit', {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            schemaVersion: 2,
            revision: 0,
            document: {
                assets: [{
                    id: 'raincoat', kind: 'outfit', name: '雨夜通勤装', category: '', tags: [], sceneTags: [],
                    ownerPersonId: '', scope: { type: 'global', id: '', label: '全局' },
                    mediaRef: uploadedA.mediaRef, createdAt: '2026-06-01T10:00:00.000Z', updatedAt: '2026-06-15T12:30:00.000Z',
                    kitIds: [], defaultKitId: '', note: '',
                }],
                persons: [],
                wearStates: [],
            },
        }),
    });
    assert.equal(commitRes.status, 200);

    const assetsRes = await (await fetch(base + '/v1/governance/assets', { headers })).json();
    const itemA = assetsRes.data.items.find(item => item.mediaRef.assetId === uploadedA.mediaRef.assetId);
    const itemB = assetsRes.data.items.find(item => item.mediaRef.assetId === uploadedB.mediaRef.assetId);
    assert.deepEqual(itemA.primaryReference, { consumerLabel: '穿搭', groupLabel: '雨夜通勤装', label: '图片' });
    assert.equal(itemA.lastReferencedAt, '2026-06-15T12:30:00.000Z');
    assert.equal(itemB.primaryReference, null);
    assert.equal(itemB.lastReferencedAt, null);
});

test('Video list includes read-only progress summary and discovery provides mtimeMs, sibling poster and Range candidate preview', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-vid-ext-'));
    const source = path.join(root, 'clips');
    await mkdir(source);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(4), Buffer.from('isommp42'), Buffer.alloc(128, 5)]);
    const poster = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'green' } }).webp().toBuffer();
    await writeFile(path.join(source, 'demo.mp4'), mp4);
    await writeFile(path.join(source, 'demo.webp'), poster);
    await writeFile(path.join(source, 'no-poster.mp4'), mp4);
    await mkdir(path.join(root, 'alice'), { recursive: true });
    await mkdir(path.join(root, 'bob'), { recursive: true });

    const origin = 'https://example.invalid';
    const policy = { schemaVersion: 1, core: { allowedOrigins: [origin] }, video: { roots: [{ key: 'clips', label: 'Clips', path: source, users: ['alice', 'bob'] }] } };
    const core = await createCore({ policyOptions: { configPath: '/fixture', read: async () => JSON.stringify(policy) } });
    const app = express();
    app.use(express.json({ limit: 8192 }));
    app.use((req, _res, next) => {
        const user = req.headers['x-test-user'];
        if (user) req.user = { profile: { handle: user, enabled: true }, directories: { root: path.join(root, user) } };
        req.session = { csrfToken: 'csrf' };
        next();
    });
    const router = express.Router();
    core.attach(router);
    app.use('/api/plugins/tavern-toolbox-server', router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await core.shutdown();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        removeAfterTests(root);
    });
    const base = `http://127.0.0.1:${server.address().port}/api/plugins/tavern-toolbox-server`;
    const aliceStatus = (await (await fetch(base + '/v1/status', { headers: { 'x-test-user': 'alice', 'X-TTB-Protocol': '1.0' } })).json()).data;
    const ctx = aliceStatus.contextId;
    const sourcesCap = aliceStatus.capabilities.find(c => c.id === 'video.sources');
    assert.equal(sourcesCap.constraints.candidateMetadata, true);
    assert.equal(sourcesCap.constraints.candidatePreview, true);
    assert.equal(sourcesCap.operations.find(o => o.id === 'preview')?.available, true);
    assert.equal(sourcesCap.operations.find(o => o.id === 'poster')?.available, true);

    const headers = { 'x-test-user': 'alice', 'X-TTB-Protocol': '1.0', 'X-TTB-Context': ctx, Origin: origin, 'X-CSRF-Token': 'csrf', 'Content-Type': 'application/json' };
    const browse = (await (await fetch(base + '/v1/video/source-browse', { method: 'POST', headers, body: JSON.stringify({ rootKey: 'clips' }) })).json()).data;
    const demo = browse.entries.find(e => e.name === 'demo.mp4');
    const plain = browse.entries.find(e => e.name === 'no-poster.mp4');
    assert.ok(Number.isSafeInteger(demo.mtimeMs) && demo.mtimeMs > 0);
    assert.equal(demo.hasSiblingPoster, true);
    assert.ok(demo.previewPath.includes(demo.id));
    assert.ok(demo.posterPreviewPath.includes(demo.id));
    assert.equal(plain.hasSiblingPoster, false);
    assert.equal(plain.posterPreviewPath, undefined);
    assert.equal(JSON.stringify(browse).includes(source), false);

    // Candidate Range stream + HEAD + security checks
    const previewUrl = `http://127.0.0.1:${server.address().port}${demo.previewPath}`;
    const rangeRes = await fetch(previewUrl, { headers: { 'x-test-user': 'alice', Range: 'bytes=0-15' } });
    assert.equal(rangeRes.status, 206);
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp4.subarray(0, 16));
    assert.equal(rangeRes.headers.get('cache-control'), 'no-store');
    assert.equal(rangeRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    const crossSite = await fetch(previewUrl, { headers: { 'x-test-user': 'alice', 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSite.status, 403);
    const wrongUser = await fetch(previewUrl, { headers: { 'x-test-user': 'bob' } });
    assert.equal(wrongUser.status, 409);

    // Sibling poster read
    const posterUrl = `http://127.0.0.1:${server.address().port}${demo.posterPreviewPath}`;
    const posterRes = await fetch(posterUrl, { headers: { 'x-test-user': 'alice' } });
    assert.equal(posterRes.status, 200);
    assert.equal(posterRes.headers.get('content-type'), 'image/webp');
    assert.deepEqual(Buffer.from(await posterRes.arrayBuffer()), poster);
    const missingPoster = await fetch(`http://127.0.0.1:${server.address().port}/api/plugins/tavern-toolbox-server/v1/video/source-browse/candidates/${plain.id}/poster?context=${ctx}`, { headers: { 'x-test-user': 'alice' } });
    assert.equal(missingPoster.status, 404);

    // Register & verify list progress summary
    const reg = (await (await fetch(base + '/v1/video/register', { method: 'POST', headers, body: JSON.stringify({ candidateId: demo.id, operationId: randomUUID(), title: 'Demo' }) })).json()).data;
    const beforeList = (await (await fetch(base + '/v1/video/items', { headers })).json()).data;
    assert.equal(beforeList.items[0].progress, null);
    const progRes = await fetch(base + `/v1/video/items/${reg.mediaRef.assetId}/progress`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sourceRevision: 1, expectedProgressRevision: 0, writeId: randomUUID(), positionSeconds: 42.5, durationHint: 120, completed: false }),
    });
    assert.equal(progRes.status, 200);
    const afterList = (await (await fetch(base + '/v1/video/items', { headers })).json()).data;
    assert.equal(afterList.items[0].progress.positionSeconds, 42.5);
    assert.equal(afterList.items[0].progress.durationHint, 120);
    assert.equal(afterList.items[0].progress.completed, false);
    assert.equal('writeId' in afterList.items[0].progress, false);
});

test('Audio library computes bounded durationSeconds and durationSummary for WAV/M4A with null fallback for unknown bytes', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-audio-dur-'));
    const config = { policy: validatePolicy({ schemaVersion: 1, core: { allowedOrigins: ['https://example.invalid'] } }) };
    const sources = createAudioSources(config, {}); await sources.definition.initialize();
    const library = createAudioLibrary(config, sources.assets); await library.definition.initialize();
    const alice = { userRoot: path.join(root, 'alice'), contextId: 'alice' };
    t.after(async () => { await library.definition.shutdown(); await sources.definition.shutdown(); removeAfterTests(root); });

    const store = await sources.assets.store(alice);
    const add = async (mime, bytes) => {
        const id = randomBytes(24).toString('base64url');
        await writeFile(store.file(id), bytes);
        store.db.prepare("INSERT INTO assets VALUES (?, ?, ?, ?, 1, 'ready', 'healthy', NULL)").run(id, createHash('sha256').update(id).digest('hex'), mime, bytes.length);
        return id;
    };
    const wavId = await add('audio/wav', makeWav(3.5));
    const m4aId = await add('audio/mp4', makeM4aHeader(44100, 44100 * 12));
    const unknownId = await add('audio/mpeg', Buffer.alloc(64, 0));

    const listed = await library.list(alice);
    const browsed = await library.browse(alice);
    const pool = await library.playbackPool(alice);
    assert.deepEqual(pool.items, listed.items);
    assert.deepEqual(browsed.items, listed.items);
    assert.equal(listed.items.find(i => i.assetId === wavId).durationSeconds, 3.5);
    assert.equal(listed.items.find(i => i.assetId === m4aId).durationSeconds, 12);
    assert.equal(listed.items.find(i => i.assetId === unknownId).durationSeconds, null);
    assert.deepEqual(listed.durationSummary, { totalSeconds: 15.5, knownCount: 2, totalCount: 3 });
    assert.deepEqual(browsed.durationSummary, { totalSeconds: 15.5, knownCount: 2, totalCount: 3 });
    assert.equal((await library.read(alice, wavId)).durationSeconds, 3.5);
});

test('Governance assets supports pre-pagination sort=recent by lastReferencedAt and animated=true GIF filtering', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-gov-recent-'));
    const config = { policy: validatePolicy({ schemaVersion: 1, core: { allowedOrigins: ['https://example.invalid'] } }) };
    const media = createMedia(config, { definition: { health: () => ({ state: 'ready' }) } });
    await media.definition.initialize();
    const governance = createGovernance(media, async (_ctx, fn) => fn());
    const alice = { userRoot: path.join(root, 'alice'), contextId: 'alice' };
    t.after(async () => { await media.definition.shutdown(); removeAfterTests(root); });

    const png1 = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
    const png2 = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } } }).png().toBuffer();
    // Minimal valid 2-frame animated GIF (2x2)
    const gif2Frame = Buffer.from(
        '47494638396102000200800000ff00000000ff21ff0b4e45545343415045322e300301000000' +
        '21f90404050000002c0000000002000200000202440100' +
        '21f90404050000002c00000000020002000002024c01003b',
        'hex',
    );
    const a1 = await media.importBytes(alice, png1, 'image/png');
    const a2 = await media.importBytes(alice, png2, 'image/png');
    const a3 = await media.importBytes(alice, gif2Frame, 'image/gif');

    // Reference oldest asset a1 most recently in worldbook (no timestamp on a2 in outfit)
    // and a3 in outfit with timestamp, leaving pure unreferenced behavior testable too.
    governance.register({
        id: 'mock-recent-outfit',
        consumer: 'outfit',
        label: '穿搭',
        enumerate: () => [{
            id: 'g1',
            label: '示例穿搭',
            lifecycle: 'active',
            revision: 1,
            references: [
                { id: 'r2', label: '动图', mediaRef: a3.mediaRef, referencedAt: '2026-12-09T10:00:00.000Z' },
            ],
        }],
    });
    governance.register({
        id: 'mock-recent-genesis',
        consumer: 'genesis',
        label: '创世',
        enumerate: () => [{
            id: 'g2',
            label: '示例对话',
            lifecycle: 'active',
            revision: 1,
            references: [
                { id: 'r1', label: '立绘', mediaRef: a1.mediaRef, referencedAt: '2026-12-10T10:00:00.000Z' },
            ],
        }],
    });

    // Without preferConsumer: pure lastReferencedAt order -> a1 (Dec 10), a3 (Dec 9), a2 (unreferenced).
    const page1 = await governance.assets(alice, { sort: 'recent', offset: 0, limit: 1 });
    assert.equal(page1.total, 3);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.items[0].mediaRef.assetId, a1.mediaRef.assetId);

    const page2 = await governance.assets(alice, { sort: 'recent', offset: 1, limit: 1 });
    assert.equal(page2.items[0].mediaRef.assetId, a3.mediaRef.assetId);

    const page3 = await governance.assets(alice, { sort: 'recent', offset: 2, limit: 1 });
    assert.equal(page3.hasMore, false);
    assert.equal(page3.items[0].mediaRef.assetId, a2.mediaRef.assetId);

    // With preferConsumer=outfit: outfit asset a3 moves ahead of newer genesis asset a1 across pages.
    const prefPage1 = await governance.assets(alice, { sort: 'recent', preferConsumer: 'outfit', offset: 0, limit: 1 });
    assert.equal(prefPage1.items[0].mediaRef.assetId, a3.mediaRef.assetId);
    const prefPage2 = await governance.assets(alice, { sort: 'recent', preferConsumer: 'outfit', offset: 1, limit: 1 });
    assert.equal(prefPage2.items[0].mediaRef.assetId, a1.mediaRef.assetId);

    // Pre-pagination animated=true must return only the 2-frame GIF across the entire store.
    const animated = await governance.assets(alice, { animated: 'true', offset: 0, limit: 1 });
    assert.equal(animated.total, 1);
    assert.equal(animated.hasMore, false);
    assert.equal(animated.items[0].mediaRef.assetId, a3.mediaRef.assetId);
    assert.ok(animated.items[0].frameCount > 1);
});

test('MediaStore sort=recent materializes json_each CTE once and avoids quadratic scan on 2000+ rows', async t => {
    const { DatabaseSync } = await import('node:sqlite');
    const { MediaStore } = await import('../src/media/store.js');
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-media-perf-'));
    const policy = validatePolicy({ schemaVersion: 1, core: { allowedOrigins: ['https://example.invalid'] } }).media;
    const store = new MediaStore(root, policy, DatabaseSync);
    await store.initialize();
    t.after(() => { store.close(); removeAfterTests(root); });

    const count = 2000;
    const ranks = Object.create(null);
    const insert = store.db.prepare(
        'INSERT INTO assets(id,digest,mime,original_size,width,height,frame_count,created_at,derived_size,derived_state) VALUES(?,?,?,?,?,?,?,?,?,?)',
    );
    store.db.exec('BEGIN');
    for (let i = 0; i < count; i++) {
        const assetId = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
        insert.run(assetId, String(i).padStart(64, 'a'), 'image/png', 1024, 64, 64, 1, new Date(1700000000000 + i * 1000).toISOString(), 128, 'ready');
        ranks[assetId] = `0|${new Date(1710000000000 + i * 1000).toISOString()}`;
    }
    // Pin oldest asset #1 as highest-ranked preferred consumer item.
    const topId = '00000000-0000-4000-8000-000000000001';
    ranks[topId] = '2|2026-12-14T00:00:00.000Z';
    store.db.exec('COMMIT');

    const plan = store.db.prepare(
        'EXPLAIN QUERY PLAN WITH recent_refs AS MATERIALIZED (SELECT key AS asset_id, value AS rank_key FROM json_each(?)) SELECT assets.* FROM assets LEFT JOIN recent_refs AS r ON r.asset_id = assets.id ORDER BY CASE WHEN r.rank_key IS NOT NULL THEN 0 ELSE 1 END,r.rank_key DESC,assets.created_at DESC,assets.id ASC LIMIT 24 OFFSET 0',
    ).all(JSON.stringify(ranks)).map(row => row.detail).join('\n');
    assert.match(plan, /MATERIALIZE recent_refs/i);
    assert.match(plan, /AUTOMATIC.*INDEX/i);

    const started = performance.now();
    const res = await store.browse({ offset: 0, limit: 24, sort: 'recent', recentRanks: ranks });
    const elapsedMs = performance.now() - started;
    assert.equal(res.total, count);
    assert.equal(res.items.length, 24);
    assert.equal(res.items[0].mediaRef.assetId, topId);
    assert.ok(elapsedMs < 150, `Expected materialized recent query < 150ms for 2000 rows, got ${elapsedMs.toFixed(1)}ms`);
});
