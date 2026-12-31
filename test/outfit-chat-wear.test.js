import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { removeAfterTests } from './fixtures/storage.js';
import { createCore } from '../src/core.js';
import {
    validateOutfitBindings,
    validateOutfitChatWear,
    outfitBindingsConsumer,
    outfitChatWearConsumer,
} from '../src/account-documents/outfit.js';

const NOW = '2026-12-27T12:00:00.000Z';

function sampleChatWear(overrides = {}) {
    return {
        schemaVersion: 1,
        identity: { kind: 'character', owner: 'Seraphina.png', chat: '2026-12-27' },
        paused: false,
        entries: [{
            personId: 'person-1',
            mode: 'fixed',
            lifecycle: 'persistent',
            onceToken: '',
            consumedOnceToken: '',
            outfitComponents: [{ outfitId: 'outfit-1', kitId: 'kit-1' }],
            wardrobeIds: [],
            sceneOutfitIds: [],
            extraItemIds: ['item-1'],
            removedItemIds: ['item-2'],
            perspectiveRole: 'ordinary',
            updatedAt: NOW,
        }],
        updatedAt: NOW,
        ...overrides,
    };
}

function sampleBindings(overrides = {}) {
    return {
        schemaVersion: 1,
        bindings: [
            { hostKey: 'character:Seraphina.png', personId: 'person-1', updatedAt: NOW },
            { hostKey: 'persona:user-avatar.png', personId: 'person-2', updatedAt: NOW },
        ],
        updatedAt: NOW,
        ...overrides,
    };
}

function sampleLegacyOutfitDocument({ withWear = true } = {}) {
    return {
        assets: [
            {
                id: 'item-1',
                kind: 'item',
                name: 'Umbrella',
                category: 'accessory',
                tags: [],
                sceneTags: [],
                ownerPersonId: '',
                scope: { type: 'global', id: '', label: 'Global' },
                mediaRef: null,
                createdAt: NOW,
                updatedAt: NOW,
                itemType: 'accessory',
                wearSlot: 'carried-item',
                modelDescription: 'Clear umbrella',
            },
        ],
        persons: [
            { id: 'person-1', name: 'Lin', createdAt: NOW, updatedAt: NOW },
        ],
        wearStates: withWear ? [{
            chatId: 'chat-alpha',
            personId: 'person-1',
            mode: 'fixed',
            wearStateVersion: 2,
            outfitComponents: [],
            wardrobeIds: [],
            extraItemIds: ['item-1'],
            removedItemIds: [],
            perspectiveRole: 'ordinary',
            updatedAt: NOW,
        }] : [],
    };
}

test('validateOutfitChatWear enforces schema, onceToken, disjoint extra/removed, and no control characters', () => {
    assert.deepEqual(validateOutfitChatWear(sampleChatWear()), sampleChatWear());
    assert.deepEqual(validateOutfitChatWear(sampleChatWear({
        entries: [{
            ...sampleChatWear().entries[0],
            lifecycle: 'once',
            onceToken: 'once-tok-1',
            consumedOnceToken: '',
            mode: 'scene',
            sceneOutfitIds: ['outfit-2'],
            outfitComponents: [],
            extraItemIds: [],
            removedItemIds: [],
        }],
    })).entries[0].lifecycle, 'once');
    assert.deepEqual(validateOutfitChatWear(sampleChatWear({ entries: [] })).entries, []);

    assert.throws(() => validateOutfitChatWear(sampleChatWear({ schemaVersion: 2 })), { code: 'RECORD_INVALID' });
    assert.throws(() => validateOutfitChatWear(sampleChatWear({ paused: 'no' })), { code: 'RECORD_INVALID' });
    assert.throws(() => validateOutfitChatWear(sampleChatWear({
        identity: { kind: 'other', owner: 'a', chat: 'b' },
    })), { code: 'RECORD_INVALID' });
    assert.throws(() => validateOutfitChatWear(sampleChatWear({
        identity: { kind: 'character', owner: 'bad\nowner', chat: 'c' },
    })), { code: 'RECORD_INVALID' });
    assert.throws(() => validateOutfitChatWear(sampleChatWear({
        entries: [{ ...sampleChatWear().entries[0], lifecycle: 'once', onceToken: '' }],
    })), { code: 'RECORD_INVALID' });
    assert.throws(() => validateOutfitChatWear(sampleChatWear({
        entries: [{ ...sampleChatWear().entries[0], extraItemIds: ['item-1'], removedItemIds: ['item-1'] }],
    })), { code: 'RECORD_INVALID' });
    assert.throws(() => validateOutfitChatWear(sampleChatWear({
        entries: [sampleChatWear().entries[0], sampleChatWear().entries[0]],
    })), { code: 'RECORD_INVALID' });
    assert.throws(() => validateOutfitChatWear(sampleChatWear({
        entries: [{ ...sampleChatWear().entries[0], wearerLabel: 'forbidden' }],
    })), { code: 'RECORD_INVALID' });
    assert.equal(outfitChatWearConsumer.deletable, false);
});

test('validateOutfitBindings enforces character/persona prefixes, uniqueness, and bounds', () => {
    assert.deepEqual(validateOutfitBindings(sampleBindings()), sampleBindings());
    assert.deepEqual(validateOutfitBindings(sampleBindings({ bindings: [] })).bindings, []);
    assert.throws(() => validateOutfitBindings(sampleBindings({
        bindings: [{ hostKey: 'group:room-1', personId: 'person-1', updatedAt: NOW }],
    })), { code: 'DOCUMENT_INVALID' });
    assert.throws(() => validateOutfitBindings(sampleBindings({
        bindings: [{ hostKey: 'character:   ', personId: 'person-1', updatedAt: NOW }],
    })), { code: 'DOCUMENT_INVALID' });
    assert.throws(() => validateOutfitBindings(sampleBindings({
        bindings: [
            { hostKey: 'character:A.png', personId: 'person-1', updatedAt: NOW },
            { hostKey: 'character:A.png', personId: 'person-2', updatedAt: NOW },
        ],
    })), { code: 'DOCUMENT_INVALID' });
    assert.equal(outfitBindingsConsumer.maxBytes, 64 * 1024);
});

test('HTTP exposes outfit-chat-wear, outfit-bindings, lightweight meta, and atomic wearCutover guard', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-outfit-split-'));
    removeAfterTests(root);
    let core, router;
    const start = async (allowedOrigins = ['https://example.test']) => {
        core = await createCore({
            logger: { info() {}, error() {} },
            policyOptions: {
                configPath: path.join(root, 'policy.json'),
                read: async () => JSON.stringify({ schemaVersion: 1, core: { allowedOrigins } }),
            },
        });
        router = express.Router();
        core.attach(router);
    };
    await start();
    t.after(async () => { await core.shutdown(); });

    const app = express();
    app.use(express.json({ limit: '3mb' }));
    app.use((req, res, next) => {
        const user = req.headers['x-test-user'];
        if (['alice', 'bob'].includes(user)) {
            req.user = { profile: { handle: user, enabled: true }, directories: { root: path.join(root, user) } };
        }
        req.session = { csrfToken: 'fixture-csrf' };
        next();
    });
    app.use((req, res, next) => router(req, res, next));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;

    const fetchStatus = async (user = 'alice') => {
        const res = await fetch(`${base}/v1/status`, {
            headers: { 'X-Test-User': user, 'X-TTB-Protocol': '1.0' },
        });
        assert.equal(res.status, 200);
        return (await res.json()).data;
    };

    const aliceStatus = await fetchStatus('alice');
    const bobStatus = await fetchStatus('bob');
    const bizCap = aliceStatus.capabilities.find(c => c.id === 'business.collections');
    assert.equal(bizCap.operations.find(op => op.id === 'meta')?.available, true);
    assert.equal(bizCap.operations.find(op => op.id === 'wearCutover')?.available, true);
    const recCap = aliceStatus.capabilities.find(c => c.id === 'account.records');
    const wearConsumerInfo = recCap.constraints.consumers.find(c => c.id === 'outfit-chat-wear');
    assert.ok(wearConsumerInfo);
    assert.equal(wearConsumerInfo.deletable, false);
    const docCap = aliceStatus.capabilities.find(c => c.id === 'account.documents');
    assert.ok(docCap.constraints.consumers.find(c => c.id === 'outfit-bindings'));

    const headersFor = (user, contextId, extra = {}) => ({
        'X-Test-User': user,
        'X-TTB-Protocol': '1.0',
        'X-TTB-Context': contextId,
        Origin: 'https://example.test',
        'X-CSRF-Token': 'fixture-csrf',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        ...extra,
    });

    // 1. outfit-chat-wear record CAS, user isolation, and deletable: false enforcement
    const wearUrl = `${base}/v1/account/records/outfit-chat-wear/chat-triplet-1`;
    const missWear = await fetch(`${wearUrl}?schemaVersion=1`, { headers: headersFor('alice', aliceStatus.contextId) });
    assert.equal(missWear.status, 200);
    assert.equal((await missWear.json()).data.status, 'missing');

    const commitWear = await fetch(`${wearUrl}/commit`, {
        method: 'POST',
        headers: headersFor('alice', aliceStatus.contextId),
        body: JSON.stringify({ schemaVersion: 1, expectedRevision: 0, payload: sampleChatWear() }),
    });
    assert.equal(commitWear.status, 200);
    assert.equal((await commitWear.json()).data.revision, 1);

    const staleWear = await fetch(`${wearUrl}/commit`, {
        method: 'POST',
        headers: headersFor('alice', aliceStatus.contextId),
        body: JSON.stringify({ schemaVersion: 1, expectedRevision: 0, payload: sampleChatWear() }),
    });
    assert.equal(staleWear.status, 409);
    assert.equal((await staleWear.json()).error.code, 'REVISION_CONFLICT');

    const bobWear = await fetch(`${wearUrl}?schemaVersion=1`, { headers: headersFor('bob', bobStatus.contextId) });
    assert.equal((await bobWear.json()).data.status, 'missing');

    const delWear = await fetch(`${wearUrl}/delete`, {
        method: 'POST',
        headers: headersFor('alice', aliceStatus.contextId),
        body: JSON.stringify({ schemaVersion: 1, expectedRevision: 1 }),
    });
    assert.equal(delWear.status, 409);
    assert.equal((await delWear.json()).error.code, 'RECORD_DELETE_FORBIDDEN');

    // 2. outfit-bindings document CAS & isolation
    const bindUrl = `${base}/v1/account/documents/outfit-bindings`;
    const commitBind = await fetch(`${bindUrl}/commit`, {
        method: 'POST',
        headers: headersFor('alice', aliceStatus.contextId),
        body: JSON.stringify({ schemaVersion: 1, expectedRevision: 0, payload: sampleBindings() }),
    });
    assert.equal(commitBind.status, 200);
    assert.equal((await commitBind.json()).data.revision, 1);
    const bobBind = await fetch(`${bindUrl}?schemaVersion=1`, { headers: headersFor('bob', bobStatus.contextId) });
    assert.equal((await bobBind.json()).data.payload, null);

    // 3. Alice: empty legacy account auto-cutover (revision stays 0) & post-cutover guard
    const metaAlice0 = await fetch(`${base}/v1/business/collections/outfit/meta?schemaVersion=2`, {
        headers: headersFor('alice', aliceStatus.contextId),
    });
    assert.equal(metaAlice0.status, 200);
    const metaAlice0Text = await metaAlice0.text();
    assert.ok(Buffer.byteLength(metaAlice0Text, 'utf8') < 512);
    const metaAlice0Body = JSON.parse(metaAlice0Text).data;
    assert.ok(Buffer.byteLength(JSON.stringify(metaAlice0Body), 'utf8') < 160);
    assert.equal(metaAlice0Body.revision, 0);
    assert.equal(metaAlice0Body.wearCutover, false);

    // CSRF rejection on wear-cutover
    const csrfBad = await fetch(`${base}/v1/business/collections/outfit/wear-cutover`, {
        method: 'POST',
        headers: headersFor('alice', aliceStatus.contextId, { 'X-CSRF-Token': 'wrong' }),
        body: JSON.stringify({ schemaVersion: 2, expectedRevision: 0, clearLegacyWearStates: false }),
    });
    assert.equal(csrfBad.status, 403);

    const cutAlice = await fetch(`${base}/v1/business/collections/outfit/wear-cutover`, {
        method: 'POST',
        headers: headersFor('alice', aliceStatus.contextId),
        body: JSON.stringify({ schemaVersion: 2, expectedRevision: 0, clearLegacyWearStates: false }),
    });
    assert.equal(cutAlice.status, 200);
    const cutAliceData = (await cutAlice.json()).data;
    assert.equal(cutAliceData.wearCutover, true);
    assert.equal(cutAliceData.revision, 0);
    assert.equal(cutAliceData.clearedCount, 0);

    // Old client writing non-empty wearStates after cutover is rejected with 409 BUSINESS_WEAR_MIGRATED
    const blockedOldPut = await fetch(`${base}/v1/business/collections/outfit`, {
        method: 'PUT',
        headers: headersFor('alice', aliceStatus.contextId),
        body: JSON.stringify({ schemaVersion: 2, revision: 0, document: sampleLegacyOutfitDocument({ withWear: true }) }),
    });
    assert.equal(blockedOldPut.status, 409);
    assert.equal((await blockedOldPut.json()).error.code, 'BUSINESS_WEAR_MIGRATED');

    // New client writing empty wearStates succeeds
    const allowedNewPut = await fetch(`${base}/v1/business/collections/outfit`, {
        method: 'PUT',
        headers: headersFor('alice', aliceStatus.contextId),
        body: JSON.stringify({ schemaVersion: 2, revision: 0, document: sampleLegacyOutfitDocument({ withWear: false }) }),
    });
    assert.equal(allowedNewPut.status, 200);
    const allowedData = (await allowedNewPut.json()).data;
    assert.equal(allowedData.revision, 1);
    assert.equal(allowedData.wearCutover, true);

    // Even with stale revision, non-empty wearStates still returns BUSINESS_WEAR_MIGRATED
    const staleOldPut = await fetch(`${base}/v1/business/collections/outfit`, {
        method: 'PUT',
        headers: headersFor('alice', aliceStatus.contextId),
        body: JSON.stringify({ schemaVersion: 2, revision: 0, document: sampleLegacyOutfitDocument({ withWear: true }) }),
    });
    assert.equal(staleOldPut.status, 409);
    assert.equal((await staleOldPut.json()).error.code, 'BUSINESS_WEAR_MIGRATED');

    // 4. Bob: non-empty legacy wearStates + legacy chat-scoped asset rewritten atomically on cutover
    const bobDocWithChatAsset = sampleLegacyOutfitDocument({ withWear: true });
    bobDocWithChatAsset.assets.push({
        ...bobDocWithChatAsset.assets[0],
        id: 'item-chat-legacy',
        name: 'Chat Umbrella',
        scope: { type: 'chat', id: 'chat-alpha', label: 'Chat' },
    });
    const bobPut = await fetch(`${base}/v1/business/collections/outfit`, {
        method: 'PUT',
        headers: headersFor('bob', bobStatus.contextId),
        body: JSON.stringify({ schemaVersion: 2, revision: 0, document: bobDocWithChatAsset }),
    });
    assert.equal(bobPut.status, 200);
    assert.equal((await bobPut.json()).data.wearCutover, false);

    // Reject invalid chatScopeRewrites (non-chat asset or bad scopeId prefix)
    const bobCutBadRewrite = await fetch(`${base}/v1/business/collections/outfit/wear-cutover`, {
        method: 'POST',
        headers: headersFor('bob', bobStatus.contextId),
        body: JSON.stringify({
            schemaVersion: 2,
            expectedRevision: 1,
            clearLegacyWearStates: true,
            chatScopeRewrites: [{ assetId: 'item-1', scopeId: 'chat-v2:abcdef123456' }],
        }),
    });
    assert.equal(bobCutBadRewrite.status, 422);

    // Reject clearLegacyWearStates: false when legacy wearStates exist
    const bobCutRefuse = await fetch(`${base}/v1/business/collections/outfit/wear-cutover`, {
        method: 'POST',
        headers: headersFor('bob', bobStatus.contextId),
        body: JSON.stringify({ schemaVersion: 2, expectedRevision: 1, clearLegacyWearStates: false }),
    });
    assert.equal(bobCutRefuse.status, 409);
    assert.equal((await bobCutRefuse.json()).error.code, 'BUSINESS_WEAR_LEGACY_PRESENT');

    // Reject stale expectedRevision
    const bobCutStale = await fetch(`${base}/v1/business/collections/outfit/wear-cutover`, {
        method: 'POST',
        headers: headersFor('bob', bobStatus.contextId),
        body: JSON.stringify({ schemaVersion: 2, expectedRevision: 0, clearLegacyWearStates: true }),
    });
    assert.equal(bobCutStale.status, 409);
    assert.equal((await bobCutStale.json()).error.code, 'BUSINESS_CONFLICT');

    // Atomic clear & cutover + chat scope rewrite
    const bobCutOk = await fetch(`${base}/v1/business/collections/outfit/wear-cutover`, {
        method: 'POST',
        headers: headersFor('bob', bobStatus.contextId),
        body: JSON.stringify({
            schemaVersion: 2,
            expectedRevision: 1,
            clearLegacyWearStates: true,
            chatScopeRewrites: [{ assetId: 'item-chat-legacy', scopeId: 'chat-v2:abcdef123456' }],
        }),
    });
    assert.equal(bobCutOk.status, 200);
    const bobCutData = (await bobCutOk.json()).data;
    assert.equal(bobCutData.wearCutover, true);
    assert.equal(bobCutData.revision, 2);
    assert.equal(bobCutData.clearedCount, 1);
    assert.equal(bobCutData.rewrittenScopeCount, 1);

    // Idempotent retry after network drop (with previous expectedRevision) returns success without double-bumping
    const bobCutRetry = await fetch(`${base}/v1/business/collections/outfit/wear-cutover`, {
        method: 'POST',
        headers: headersFor('bob', bobStatus.contextId),
        body: JSON.stringify({ schemaVersion: 2, expectedRevision: 1, clearLegacyWearStates: true }),
    });
    assert.equal(bobCutRetry.status, 200);
    const bobRetryData = (await bobCutRetry.json()).data;
    assert.equal(bobRetryData.wearCutover, true);
    assert.equal(bobRetryData.revision, 2);
    assert.equal(bobRetryData.clearedCount, 0);

    // Confirm Bob's document now has empty wearStates, preserved assets/persons, and rewritten chat-v2 scope
    const bobRead = await fetch(`${base}/v1/business/collections/outfit?schemaVersion=2`, {
        headers: headersFor('bob', bobStatus.contextId),
    });
    const bobDoc = (await bobRead.json()).data;
    assert.equal(bobDoc.wearCutover, true);
    assert.deepEqual(bobDoc.document.wearStates, []);
    assert.equal(bobDoc.document.assets.length, 2);
    assert.equal(bobDoc.document.assets.find(a => a.id === 'item-chat-legacy').scope.id, 'chat-v2:abcdef123456');
    assert.equal(bobDoc.document.persons.length, 1);

    // 5. Cold restart preserves wearCutover and keeps SQLite PRAGMA user_version = 1 with only collections table
    await core.shutdown();
    const bobDb = new DatabaseSync(path.join(root, 'bob/tavern-toolbox-server/business-v1/collections.sqlite'));
    assert.equal(bobDb.prepare('PRAGMA user_version').get().user_version, 1);
    assert.deepEqual(
        bobDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name),
        ['collections'],
    );
    bobDb.close();

    await start();
    const bobStatusAfter = await fetchStatus('bob');
    const bobMetaAfter = await fetch(`${base}/v1/business/collections/outfit/meta?schemaVersion=2`, {
        headers: headersFor('bob', bobStatusAfter.contextId),
    });
    const bobMetaData = (await bobMetaAfter.json()).data;
    assert.equal(bobMetaData.wearCutover, true);
    assert.equal(bobMetaData.revision, 2);

    // 6. Empty allowedOrigins disables wearCutover with ORIGIN_POLICY_MISSING
    await core.shutdown();
    await start([]);
    const restrictedStatus = await fetchStatus('alice');
    const restrictedBiz = restrictedStatus.capabilities.find(c => c.id === 'business.collections');
    assert.equal(restrictedBiz.operations.find(op => op.id === 'meta')?.available, true);
    assert.equal(restrictedBiz.operations.find(op => op.id === 'wearCutover')?.available, false);
    assert.equal(restrictedBiz.operations.find(op => op.id === 'wearCutover')?.reasonCode, 'ORIGIN_POLICY_MISSING');
});
