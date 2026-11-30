import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createAccountDocuments } from '../src/account-documents/store.js';
import { createAccountRecords } from '../src/account-records/store.js';
import { createCore } from '../src/core.js';
import {
    evolutionSettingsConsumer,
    evolutionRecordConsumers,
    validateEvolutionSettings,
    validateEvolutionRecord,
} from '../src/account-documents/oracle-evolution.js';

const config = { policy: { core: { allowedOrigins: ['https://example.test'] } } };
const identity = { kind: 'character', owner: 'Alice.png', chat: 'chat-1' };

const protectedSources = [
    'safety-contract',
    'current-evolution-cards',
    'active-templates',
    'patch-protocol',
    'current-input',
];

const evolutionRecipe = () => ({
    version: 1,
    nodes: [
        { id: 'safety-contract', type: 'protected', title: '演进志安全契约与四大铁律', role: 'system', enabled: true, source: 'safety-contract', options: {} },
        { id: 'character-card', type: 'source', title: '角色卡与玩家基础设定', role: 'system', enabled: true, source: 'character-card', options: {} },
        { id: 'selected-lorebooks', type: 'source', title: '精选参考世界书', role: 'system', enabled: true, source: 'selected-lorebooks', options: {} },
        { id: 'current-evolution-cards', type: 'protected', title: '本局当前演进卡', role: 'system', enabled: true, source: 'current-evolution-cards', options: {} },
        { id: 'active-templates', type: 'protected', title: '激活卡种模板与体裁规范', role: 'system', enabled: true, source: 'active-templates', options: {} },
        { id: 'linked-assets', type: 'source', title: '关联正式资产候选池', role: 'system', enabled: true, source: 'linked-assets', options: {} },
        { id: 'main-chat', type: 'source', title: '本次审阅主聊天净水切片', role: 'preserve', enabled: true, source: 'main-chat', options: { includeHidden: false } },
        { id: 'patch-protocol', type: 'protected', title: '<EvolutionPatch> 输出协议', role: 'system', enabled: true, source: 'patch-protocol', options: {} },
        { id: 'current-input', type: 'protected', title: '本轮指令与讨论上下文', role: 'user', enabled: true, source: 'current-input', options: {} },
    ],
});

const wandRecipe = () => ({
    version: 1,
    nodes: [
        { id: 'wand-contract', type: 'protected', title: '魔法棒输出契约', role: 'system', enabled: true, source: 'wand-contract', options: {} },
        { id: 'wand-default-guide', type: 'text', title: '默认起草规律', role: 'system', enabled: true, content: '写清该小节记什么、不记什么。' },
        { id: 'wand-input', type: 'protected', title: '当前小节信息与草稿思路', role: 'user', enabled: true, source: 'wand-input', options: {} },
    ],
});

const customTemplate = (id = 'faction') => ({
    id,
    name: '阵营',
    badge: '演进·阵营',
    titlePrefix: '【演进·阵营】',
    description: '追踪势力立场、成员与核心利益',
    builtin: false,
    enabled: true,
    defaults: {
        strategyType: 'selective',
        positionType: 'at_depth',
        role: 'system',
        depth: 4,
        order: 100,
    },
    sections: [
        { id: 'stance', title: '立场与动向', writingMode: 'state', enabled: true, guide: '记录当前核心诉求与立场转变' },
        { id: 'assets', title: '据点与资源', writingMode: 'compact_list', enabled: true, guide: '短词条列出掌控资产' },
    ],
});

const settings = () => ({
    settingsVersion: 2,
    connectionId: '',
    customTemplates: [customTemplate()],
    recipe: evolutionRecipe(),
    promptProfiles: {
        version: 1,
        activeId: 'official',
        items: [],
    },
    quickCommands: [
        { id: 'evo-quick-extract', name: '提炼本轮剧情演进', content: '审阅主聊天切片并输出补丁', favorite: true },
    ],
    wandPromptLocked: true,
    wandRecipe: wandRecipe(),
    assetHeadersLocked: true,
    assetHeaders: {
        outfit: { active: '【当前着装细节】', staged: '【衣橱备选】' },
        generic: { active: '【关联资产设定】' },
    },
});

const threadRecord = (id = 'evo-thread-1') => ({
    identity: { ...identity },
    thread: {
        id,
        title: '演进对话 1',
        autoTitle: true,
        createdAt: 1000,
        updatedAt: 2000,
        messages: [
            { id: 'evo-msg-1', role: 'user', content: '提炼第 1-10 楼变化' },
            {
                id: 'evo-msg-2',
                role: 'assistant',
                content: '摘要正文\n<EvolutionPatch>\naction: update\nuid: 10\n</EvolutionPatch>',
                prompt: true,
                meta: '流式 · 1.2 秒 · 输入约 1,200 tokens',
                evolution: {
                    extractedMaxFloor: 10,
                    scopeSnapshot: {
                        allowCreate: true,
                        templateIds: ['char', 'faction'],
                        targetUid: null,
                        sectionPrefs: { char: { abilities: true } },
                        enabledAssetProviders: ['outfit'],
                    },
                    applyState: 'apply-unconfirmed',
                    appliedSummary: { count: 2, bookName: '【演进】测试书', at: 2000, uids: [10, 11] },
                    pendingConfirmation: {
                        bookName: '【演进】测试书',
                        extractedMaxFloor: 10,
                        afterBookFingerprint: 'fp-after-book-1',
                        skippedExternalResolve: true,
                        items: [
                            { uid: 10, action: 'update', beforeFingerprint: 'fp-before-10', afterFingerprint: 'fp-after-10' },
                            { uid: 11, action: 'create', beforeFingerprint: null, afterFingerprint: 'fp-after-11' },
                        ],
                    },
                },
            },
        ],
    },
});

const workspaceRecord = () => ({
    identity: { ...identity },
    workspace: {
        loreMeta: {
            use: true,
            hybrid: true,
            targetBook: 'RefBook',
            selected: { RefBook: [0, 3, 'legacy-id'] },
        },
        scopePrefs: {
            floorMode: 'auto',
            recentCount: 20,
            rangeStart: 0,
            rangeEnd: 20,
            templateIds: ['char', 'place'],
            allowCreate: true,
            targetUid: null,
            sectionPrefs: { char: { abilities: true } },
            assetPrefs: {
                enabledProviders: ['outfit'],
                proactiveRecommend: true,
                categoriesByProvider: { outfit: ['clothing', 'footwear'] },
                poolMode: 'roll',
                rollLimit: 60,
                rollSeed: 4819,
            },
        },
        lastExtractedFloor: 10,
        draft: '请重点核查林晚的称呼与穿着变化',
        reviewDrafts: {
            'evo-msg-2': {
                selection: {
                    'patch-1': {
                        enabled: true,
                        sections: { wardrobe: true },
                        keys: false,
                        assetOps: { 'op-1': true },
                        stagedModes: { 'op-2': 'replace' },
                        externalApprovals: {
                            outfit: ['local|chat-1|person-1|outfit:o1|kit:k1'],
                        },
                    },
                    'patch-2': false,
                },
                overrides: {
                    'patch-1': { wardrobe: '当前：针织开衫。' },
                },
                expanded: {
                    'patch-1': true,
                },
            },
        },
        lastBookSync: {
            bookName: '【演进】测试书',
            bookFingerprint: 'fp-book-1',
            updatedAt: 2000,
        },
        updatedAt: 2000,
    },
});

test('Evolution settings validator accepts valid v2 10-key schema and rejects invalid fields, builtins and bounds', () => {
    assert.equal(evolutionSettingsConsumer.id, 'oracle-evolution-settings');
    assert.equal(evolutionSettingsConsumer.schemaVersion, 1);
    validateEvolutionSettings(settings());

    const withProfileAndCloud = settings();
    withProfileAndCloud.connectionId = 'cloud:evo_conn_1';
    withProfileAndCloud.promptProfiles = {
        version: 1,
        activeId: 'custom-p1',
        items: [{ id: 'custom-p1', name: '精简模式', payload: { recipe: evolutionRecipe() } }],
    };
    withProfileAndCloud.customTemplates[0].defaults.strategyType = 'vectorized';
    withProfileAndCloud.wandPromptLocked = false;
    withProfileAndCloud.assetHeadersLocked = false;
    validateEvolutionSettings(withProfileAndCloud);

    const invalidCases = [
        p => { p.settingsVersion = 1; },
        p => { p.connectionSelection = 'explicit'; }, // local-only key must be stripped
        p => { p.extraField = true; },
        p => { p.connectionId = 'tavern-current'; },
        p => { p.connectionId = 'cloud:bad/id'; },
        p => { p.recipe.nodes.find(n => n.source === 'safety-contract').enabled = false; },
        p => { p.recipe.nodes.find(n => n.source === 'patch-protocol').type = 'source'; },
        p => { p.recipe.nodes = p.recipe.nodes.filter(n => n.source !== 'active-templates'); },
        p => { p.recipe.nodes.find(n => n.source === 'main-chat').options = { depth: 10, includeHidden: false }; },
        p => { p.recipe.nodes.find(n => n.source === 'linked-assets').options = { limit: 10 }; },
        p => { p.wandRecipe.nodes = p.wandRecipe.nodes.filter(n => n.source !== 'wand-contract'); },
        p => {
            for (let i = 0; i < 33; i++) {
                p.wandRecipe.nodes.push({ id: 'txt-' + i, type: 'text', title: 'T', role: 'system', enabled: true, content: 'x' });
            }
        },
        p => { p.customTemplates[0].id = 'char'; },
        p => { p.customTemplates[0].builtin = true; },
        p => { p.customTemplates[0].sections = []; },
        p => { p.customTemplates[0].sections[0].title = '【非法】'; },
        p => { p.customTemplates[0].sections[0].writingMode = 'essay'; },
        p => { p.customTemplates[0].defaults.depth = 10001; },
        p => { p.customTemplates[0].defaults.strategyType = 'invalid'; },
        p => { p.customTemplates.push(customTemplate('faction')); },
        p => {
            p.customTemplates = Array.from({ length: 31 }, (_, i) => customTemplate(`tpl-${i}`));
        },
        p => {
            p.quickCommands = Array.from({ length: 51 }, (_, i) => ({ id: `q-${i}`, name: 'N', content: 'C', favorite: false }));
        },
        p => { p.quickCommands.push({ ...p.quickCommands[0] }); },
        p => { Object.defineProperty(p.assetHeaders, '__proto__', { value: { active: 'x' }, enumerable: true }); },
        p => { p.assetHeaders.outfit = { active: 'x', unknown: 'y' }; },
        p => { p.assetHeaders.outfit = { active: 'x'.repeat(201) }; },
        p => {
            p.assetHeaders = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`p${i}`, { active: 'A' }]));
        },
    ];
    for (const mutate of invalidCases) {
        const p = settings();
        mutate(p);
        assert.throws(() => validateEvolutionSettings(p), { code: 'DOCUMENT_INVALID' });
    }
});

test('Evolution record validators enforce 80-message cap, evolution metadata, workspace bounds and strip unconfirmedCardWrite', () => {
    validateEvolutionRecord('oracle-evolution-thread-index', {
        identity,
        threads: [{ id: 'evo-thread-1', title: '演进对话 1', autoTitle: true, createdAt: 1000, updatedAt: 2000, messageCount: 2 }],
    });
    assert.throws(
        () => validateEvolutionRecord('oracle-evolution-thread-index', {
            identity,
            threads: Array.from({ length: 51 }, (_, i) => ({
                id: `t-${i}`, title: 'T', autoTitle: true, createdAt: 1, updatedAt: 1, messageCount: 0,
            })),
        }),
        { code: 'DOCUMENT_INVALID' },
    );

    validateEvolutionRecord('oracle-evolution-threads', threadRecord());
    const stoppedMsg = threadRecord();
    stoppedMsg.thread.messages[1].stopped = true;
    stoppedMsg.thread.messages[1].unconfirmed = false;
    stoppedMsg.thread.messages[1].evolution.applyState = 'undone';
    delete stoppedMsg.thread.messages[1].evolution.pendingConfirmation;
    validateEvolutionRecord('oracle-evolution-threads', stoppedMsg);

    const invalidThreads = [
        p => { p.identity.kind = 'unknown'; },
        p => { p.thread.messages = Array.from({ length: 81 }, (_, i) => ({ id: `m-${i}`, role: 'user', content: 'x' })); },
        p => { p.thread.messages[0].content = 'x'.repeat(200001); },
        p => { p.thread.messages[0].stopped = true; },
        p => { p.thread.messages[0].unconfirmed = true; },
        p => { p.thread.messages[0].evolution = p.thread.messages[1].evolution; },
        p => { p.thread.messages[1].evolution.applyState = 'applying'; },
        p => { p.thread.messages[1].evolution.pendingConfirmation.afterBookFingerprint = ''; },
        p => { p.thread.messages[1].evolution.pendingConfirmation.items[0].action = 'delete'; },
        p => { p.thread.messages[1].meta = 'm'.repeat(513); },
        p => { p.thread.messages.push(p.thread.messages[0]); },
    ];
    for (const mutate of invalidThreads) {
        const p = threadRecord();
        mutate(p);
        assert.throws(() => validateEvolutionRecord('oracle-evolution-threads', p), { code: 'DOCUMENT_INVALID' });
    }

    validateEvolutionRecord('oracle-evolution-workspace', workspaceRecord());
    const nullSync = workspaceRecord();
    nullSync.workspace.lastBookSync = null;
    nullSync.workspace.lastExtractedFloor = null;
    validateEvolutionRecord('oracle-evolution-workspace', nullSync);

    const invalidWorkspaces = [
        p => { p.workspace.unconfirmedCardWrite = { bookName: 'B', sectionDraft: null, updatedAt: 1 }; },
        p => { p.workspace.draft = 'x'.repeat(50001); },
        p => { p.workspace.scopePrefs.floorMode = 'all'; },
        p => { p.workspace.scopePrefs.recentCount = 201; },
        p => { p.workspace.scopePrefs.rangeEnd = 100001; },
        p => { p.workspace.scopePrefs.assetPrefs.poolMode = 'random'; },
        p => { p.workspace.scopePrefs.assetPrefs.rollLimit = 501; },
        p => { p.workspace.loreMeta.selected = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`B${i}`, [0]])); },
        p => { p.workspace.reviewDrafts['evo-msg-2'].overrides['patch-1'].wardrobe = 'w'.repeat(8001); },
        p => {
            p.workspace.reviewDrafts['evo-msg-2'].selection['patch-1'].externalApprovals.outfit = ['x'.repeat(241)];
        },
        p => { p.workspace.lastBookSync = { bookName: null, bookFingerprint: null, updatedAt: 1 }; },
        p => {
            p.workspace.reviewDrafts = Object.fromEntries(
                Array.from({ length: 81 }, (_, i) => [`m-${i}`, { selection: {}, overrides: {}, expanded: {} }]),
            );
        },
    ];
    for (const mutate of invalidWorkspaces) {
        const p = workspaceRecord();
        mutate(p);
        assert.throws(() => validateEvolutionRecord('oracle-evolution-workspace', p), { code: 'DOCUMENT_INVALID' });
    }
});

test('Evolution production document and record consumers enforce CAS, user isolation and deletable tombstones', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-evolution-server-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const documents = createAccountDocuments(config);
    const records = createAccountRecords(config, { consumers: [...evolutionRecordConsumers] });
    await documents.definition.initialize();
    await records.definition.initialize();
    t.after(() => {
        documents.definition.shutdown();
        records.definition.shutdown();
    });

    const alice = { userRoot: path.join(root, 'alice'), contextId: 'alice' };
    const bob = { userRoot: path.join(root, 'bob'), contextId: 'bob' };

    await documents.commit(alice, 'oracle-evolution-settings', {
        schemaVersion: 1,
        expectedRevision: 0,
        payload: settings(),
    });
    const readAlice = await documents.read(alice, 'oracle-evolution-settings', 1);
    assert.equal(readAlice.revision, 1);
    assert.equal(readAlice.payload.customTemplates[0].id, 'faction');
    assert.equal((await documents.read(bob, 'oracle-evolution-settings', 1)).revision, 0);

    await assert.rejects(
        documents.commit(alice, 'oracle-evolution-settings', {
            schemaVersion: 1,
            expectedRevision: 0,
            payload: settings(),
        }),
        { code: 'REVISION_CONFLICT' },
    );

    await records.commit(alice, 'oracle-evolution-thread-index', 'chat-a', {
        schemaVersion: 1,
        expectedRevision: 0,
        payload: { identity, threads: [{ id: 't1', title: '演进 1', autoTitle: true, createdAt: 1, updatedAt: 2, messageCount: 2 }] },
    });
    await records.commit(alice, 'oracle-evolution-threads', 'thread-t1', {
        schemaVersion: 1,
        expectedRevision: 0,
        payload: threadRecord('t1'),
    });
    await records.commit(alice, 'oracle-evolution-workspace', 'chat-a', {
        schemaVersion: 1,
        expectedRevision: 0,
        payload: workspaceRecord(),
    });

    assert.equal((await records.read(bob, 'oracle-evolution-threads', 'thread-t1', 1)).status, 'missing');
    assert.equal((await records.read(bob, 'oracle-evolution-workspace', 'chat-a', 1)).status, 'missing');

    // All 3 evolution record consumers support deletable tombstone lifecycle
    for (const [consumerId, recordId] of [
        ['oracle-evolution-threads', 'thread-t1'],
        ['oracle-evolution-workspace', 'chat-a'],
        ['oracle-evolution-thread-index', 'chat-a'],
    ]) {
        const deleted = await records.delete(alice, consumerId, recordId, { schemaVersion: 1, expectedRevision: 1 });
        assert.equal(deleted.status, 'deleted');
        await assert.rejects(
            records.commit(alice, consumerId, recordId, {
                schemaVersion: 1,
                expectedRevision: 2,
                payload: consumerId === 'oracle-evolution-threads'
                    ? threadRecord('t1')
                    : consumerId === 'oracle-evolution-workspace'
                        ? workspaceRecord()
                        : { identity, threads: [] },
            }),
            { code: 'RECORD_DELETED' },
        );
    }
});

test('createCore registers oracle-evolution settings document and 3 record consumers in production', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-evolution-core-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const core = await createCore({
        logger: { info() {}, error() {} },
        policyOptions: {
            configPath: path.join(root, 'policy.json'),
            read: async () => JSON.stringify({ schemaVersion: 1, core: { allowedOrigins: ['https://example.test'] } }),
        },
    });
    t.after(() => core.shutdown());
    const status = await core.status({ userRoot: path.join(root, 'alice') });
    const docCap = status.capabilities.find(c => c.id === 'account.documents');
    const recCap = status.capabilities.find(c => c.id === 'account.records');
    const docConsumers = docCap?.constraints?.consumers?.map(c => c.id) || [];
    const recConsumers = recCap?.constraints?.consumers?.map(c => c.id) || [];
    assert.ok(docConsumers.includes('oracle-evolution-settings'));
    assert.ok(recConsumers.includes('oracle-evolution-thread-index'));
    assert.ok(recConsumers.includes('oracle-evolution-threads'));
    assert.ok(recConsumers.includes('oracle-evolution-workspace'));
});
