import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createAccountDocuments } from '../src/account-documents/store.js';
import { createAccountRecords } from '../src/account-records/store.js';
import { createCore } from '../src/core.js';
import {
    presetWorkspaceConsumer,
    presetIdentityConsumer,
    presetRecordConsumers,
    validatePresetWorkspace,
    validatePresetIdentity,
    validatePresetFavoriteRecord,
    validatePresetSwitchPlanRecord,
} from '../src/account-documents/preset-workbench.js';

const config = { policy: { core: { allowedOrigins: ['https://example.test'] } } };

const workspacePayload = () => ({
    workspaceVersion: 1,
    favoriteCategories: [
        { id: 'preset-category-1', name: '文风' },
        { id: 'preset-category-2', name: '规则' },
    ],
    favoriteSummaries: [
        {
            id: 'preset-prompt-1',
            name: '文风 | 白描写实',
            promptName: '文风 | 白描写实',
            categoryId: 'preset-category-1',
            tags: ['写实', '白描'],
            role: 'system',
            positionType: 'relative',
            depth: 0,
            positionOrder: 100,
            enabled: true,
            contentLength: 42,
            contentPreview: '保持克制细腻的白描笔触，不滥用感叹号。',
            hasNotes: true,
            notePreview: '适合都市日常',
            sourcePresetName: '示例主预设',
            sourcePromptName: '文风 | 白描写实',
            fromDraft: false,
            promptFingerprint: 'prompt-abc123-1a',
            pinned: true,
            order: 0,
            createdAt: 1700000000000,
            updatedAt: 1700000001000,
        },
    ],
    switchPlanGroups: [
        { id: 'preset-switch-group-1', name: '日常' },
    ],
    switchPlanSummaries: [
        {
            id: 'preset-switch-plan-1',
            name: '夜间轻量',
            targetPresetName: '示例主预设',
            groupId: 'preset-switch-group-1',
            enabledCount: 2,
            totalCount: 3,
            baselineRevision: '9f8e7d6c',
            statesDigest: '1234abcd',
            pinned: true,
            order: 0,
            note: '睡前慢节奏',
            targetPresetAssociation: '',
            targetPresetFingerprint: '',
            createdAt: 1700000000000,
            updatedAt: 1700000002000,
        },
    ],
    workflow: {
        setups: [
            {
                id: 'preset-setup-1',
                name: '夜间方案默认',
                planId: 'preset-switch-plan-1',
                presetName: '',
                note: '仅夜间角色使用',
                presetAssociation: '',
                presetFingerprint: '',
                createdAt: 1700000000000,
                updatedAt: 1700000002000,
            },
            {
                id: 'preset-setup-2',
                name: '直绑预设',
                planId: '',
                presetName: '示例主预设',
                note: '',
                presetAssociation: 'unresolved',
                presetFingerprint: 'a1b2c3d4e5f60708',
                createdAt: 1700000000000,
                updatedAt: 1700000002000,
            },
        ],
        bindings: [
            {
                characterId: 'char-avatar-1.png',
                characterName: '林晚',
                setupId: 'preset-setup-1',
                autoApply: true,
                createdAt: 1700000000000,
                updatedAt: 1700000002000,
            },
        ],
    },
});

const identityPayload = () => ({
    identityVersion: 1,
    presets: {
        '示例主预设': 'preset-tok-a',
        '示例参考预设': 'preset-tok-b',
    },
    pairs: {
        'preset-tok-a\u0000preset-tok-b': [
            {
                leftId: 'p-style',
                rightId: 'p-style-v2',
                leftFingerprint: 'prompt-111-a',
                rightFingerprint: 'prompt-222-b',
            },
        ],
    },
    references: {
        '示例参考预设': { fingerprint: '0123456789abcdef' },
    },
    organization: {
        presetGroups: [{ id: 'preset-group-1', name: '主力' }],
        presetAssignments: { 'preset-tok-a': 'preset-group-1' },
        presetMeta: { 'preset-tok-a': { pinned: true, order: 0, note: '日常主力' } },
        promptGroups: { 'preset-tok-a': [{ id: 'prompt-group-1', name: '核心规范' }] },
        promptAssignments: { 'preset-tok-a': { 'p-style': 'prompt-group-1' } },
    },
    authorDefaults: {
        'preset-tok-a': { 'p-style': true, 'p-extra': false },
    },
    customPrompts: {
        'preset-tok-a': {
            'p-stitched': {
                origin: 'stitch',
                favoriteId: 'preset-prompt-1',
                sourcePresetName: '示例参考预设',
                sourcePromptId: 'p-style-v2',
                createdAt: 1700000003000,
            },
        },
    },
});

const favoriteRecordPayload = ({ sameAsPrompt = true } = {}) => ({
    id: 'preset-prompt-1',
    name: '文风 | 白描写实',
    prompt: {
        id: 'p-style',
        identifier: 'p-style',
        name: '文风 | 白描写实',
        role: 'system',
        content: '保持克制细腻的白描笔触。',
        enabled: true,
        position: { type: 'in_chat', depth: 4, order: 100 },
        forbid_overrides: true,
        injection_position: 1,
        injection_depth: 4,
        injection_order: 100,
        injection_trigger: ['normal', 'continue'],
        extra: {
            vendorFlag: true,
            nested: { level2: ['a', 'b'] },
        },
    },
    categoryId: 'preset-category-1',
    tags: ['写实'],
    notes: '适合都市日常',
    sourceSnapshot: sameAsPrompt
        ? {
            presetName: '示例主预设',
            promptName: '文风 | 白描写实',
            createdAt: 1700000000000,
            fromDraft: false,
            sameAsPrompt: true,
        }
        : {
            presetName: '示例主预设',
            promptName: '文风 | 原始版本',
            createdAt: 1700000000000,
            fromDraft: true,
            sameAsPrompt: false,
            prompt: {
                id: 'p-style',
                name: '文风 | 原始版本',
                role: 'system',
                content: '旧版原文。',
                enabled: false,
                position: { type: 'relative' },
                forbid_overrides: false,
            },
        },
    variableProvenance: [
        {
            scope: 'local',
            name: 'tone',
            promptId: 'p-init',
            promptName: '变量初始化',
            promptNumber: 1,
            value: 'neutral',
        },
    ],
    pinned: true,
    order: 0,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
});

const switchPlanRecordPayload = () => ({
    id: 'preset-switch-plan-1',
    name: '夜间轻量',
    targetPresetName: '示例主预设',
    groupId: 'preset-switch-group-1',
    pinned: true,
    order: 0,
    note: '睡前慢节奏',
    baseline: [
        { id: 'p1', name: '核心', role: 'system', position: 'relative', fingerprint: '11111111', tokens: ['a1b2c3d4'] },
        { id: 'p2', name: '文风', role: 'system', position: 'in_chat', fingerprint: '22222222', tokens: ['e5f60708'] },
        { id: 'p3', name: '尾注', role: 'assistant', position: 'relative', fingerprint: '33333333', tokens: [] },
    ],
    states: { p1: true, p2: true, p3: false },
    defaultStates: { p1: true, p2: false, p3: false },
    targetPresetAssociation: '',
    targetPresetFingerprint: '',
    createdAt: 1700000000000,
    updatedAt: 1700000002000,
});

test('preset-workspace validator enforces exact schema, category/group/setup references and rejects in_use', () => {
    assert.equal(presetWorkspaceConsumer.id, 'preset-workspace');
    assert.equal(presetWorkspaceConsumer.schemaVersion, 1);
    validatePresetWorkspace(workspacePayload());

    const invalidCases = [
        p => { p.workspaceVersion = 2; },
        p => { p.extra = true; },
        p => { p.favoriteCategories.push({ id: 'preset-category-1', name: '重复ID' }); },
        p => { p.favoriteCategories.push({ id: 'preset-category-3', name: '文风' }); },
        p => { p.favoriteSummaries[0].categoryId = 'missing-cat'; },
        p => { p.favoriteSummaries[0].contentPreview = 'x'.repeat(201); },
        p => { p.favoriteSummaries[0].notePreview = 'x'.repeat(121); },
        p => { p.favoriteSummaries[0].order = -1; },
        p => { p.switchPlanSummaries[0].targetPresetName = 'in_use'; },
        p => { p.switchPlanSummaries[0].targetPresetName = 'IN-USE'; },
        p => { p.switchPlanSummaries[0].groupId = 'missing-group'; },
        p => { p.switchPlanSummaries[0].enabledCount = 4; },
        p => { p.switchPlanSummaries[0].targetPresetAssociation = 'guessed'; },
        p => { p.workflow.setups[0].presetName = '同时填两个目标'; },
        p => { p.workflow.setups[0].planId = ''; },
        p => { p.workflow.setups[1].presetName = 'in_use'; },
        p => { p.workflow.bindings[0].setupId = 'missing-setup'; },
        p => { p.workflow.bindings.push({ ...p.workflow.bindings[0] }); },
    ];
    for (const mutate of invalidCases) {
        const p = workspacePayload();
        mutate(p);
        assert.throws(() => validatePresetWorkspace(p), { code: 'DOCUMENT_INVALID' });
    }
});

test('preset-identity validator enforces canonical pairs, token refs, optional sections and prototype safety', () => {
    assert.equal(presetIdentityConsumer.id, 'preset-identity');
    assert.equal(presetIdentityConsumer.schemaVersion, 1);
    validatePresetIdentity(identityPayload());
    validatePresetIdentity({ identityVersion: 1, presets: {}, pairs: {} });

    const invalidCases = [
        p => { p.identityVersion = 2; },
        p => { p.presets['重复token预设'] = 'preset-tok-a'; },
        p => { p.pairs = { 'preset-tok-b\u0000preset-tok-a': [{ leftId: 'a', rightId: 'b' }] }; },
        p => { p.pairs = { 'preset-tok-a\u0000unknown-tok': [{ leftId: 'a', rightId: 'b' }] }; },
        p => { p.references['未知预设'] = { fingerprint: 'abc' }; },
        p => { p.organization.presetAssignments['unknown-tok'] = 'preset-group-1'; },
        p => { p.organization.presetAssignments['preset-tok-a'] = 'missing-group'; },
        p => { p.organization.presetMeta['preset-tok-a'] = { order: -2 }; },
        p => { p.organization.promptAssignments['preset-tok-a'] = { 'p-style': 'missing-pg' }; },
        p => { p.authorDefaults['preset-tok-a'] = { 'p-style': 'yes' }; },
        p => { p.customPrompts['preset-tok-a']['p-stitched'].origin = 'unknown'; },
        p => { Object.defineProperty(p.presets, '__proto__', { value: 'tok', enumerable: true }); },
    ];
    for (const mutate of invalidCases) {
        const p = identityPayload();
        mutate(p);
        assert.throws(() => validatePresetIdentity(p), { code: 'DOCUMENT_INVALID' });
    }
});

test('preset-favorites validator preserves ST extension fields, supports sameAsPrompt dedupe and blocks prototype pollution / deep nesting', () => {
    validatePresetFavoriteRecord(favoriteRecordPayload({ sameAsPrompt: true }));
    validatePresetFavoriteRecord(favoriteRecordPayload({ sameAsPrompt: false }));

    const nullSnapshot = favoriteRecordPayload({ sameAsPrompt: true });
    nullSnapshot.sourceSnapshot = null;
    validatePresetFavoriteRecord(nullSnapshot);

    const invalidCases = [
        p => { p.id = '../bad-id'; },
        p => { p.sourceSnapshot.prompt = p.prompt; }, // sameAsPrompt=true must omit prompt
        p => { p.sourceSnapshot = { presetName: 'A', promptName: 'B', createdAt: 1, fromDraft: false, sameAsPrompt: false }; },
        p => { delete p.prompt.id; delete p.prompt.identifier; },
        p => { p.prompt.enabled = 'true'; },
        p => { Object.defineProperty(p.prompt, '__proto__', { value: { polluted: true }, enumerable: true }); },
        p => { p.prompt.extra.nested = JSON.parse('{"__proto__":{"polluted":true}}'); },
        p => { p.prompt.extra.constructor = { bad: 1 }; },
        p => {
            let cur = {};
            const root = cur;
            for (let i = 0; i < 9; i += 1) { cur.next = {}; cur = cur.next; }
            p.prompt.extra.deep = root;
        },
        p => {
            const wide = {};
            for (let i = 0; i < 65; i += 1) wide[`k${i}`] = i;
            p.prompt.extra.wide = wide;
        },
        p => { p.notes = 'n'.repeat(10001); },
        p => { p.variableProvenance[0].scope = 'session'; },
    ];
    for (const mutate of invalidCases) {
        const p = favoriteRecordPayload({ sameAsPrompt: true });
        mutate(p);
        assert.throws(() => validatePresetFavoriteRecord(p), { code: 'DOCUMENT_INVALID' });
    }
});

test('preset-switch-plans validator enforces 1:1 baseline/states correspondence and bounds', () => {
    validatePresetSwitchPlanRecord(switchPlanRecordPayload());
    const noDefault = switchPlanRecordPayload();
    noDefault.defaultStates = null;
    validatePresetSwitchPlanRecord(noDefault);

    const invalidCases = [
        p => { p.targetPresetName = 'in_use'; },
        p => { delete p.states.p3; },
        p => { p.states.ghost = true; },
        p => { p.states.p1 = 1; },
        p => { p.defaultStates.ghost = false; },
        p => { p.baseline.push({ ...p.baseline[0] }); },
        p => { p.baseline[0].tokens = Array.from({ length: 49 }, (_, i) => `t${i}`); },
        p => { p.note = 'x'.repeat(501); },
    ];
    for (const mutate of invalidCases) {
        const p = switchPlanRecordPayload();
        mutate(p);
        assert.throws(() => validatePresetSwitchPlanRecord(p), { code: 'DOCUMENT_INVALID' });
    }
});

test('preset workbench consumers enforce CAS, user isolation, lossless prompt roundtrip and deletable tombstones', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-preset-server-'));
    const documents = createAccountDocuments(config);
    const records = createAccountRecords(config, { consumers: [...presetRecordConsumers] });
    await documents.definition.initialize();
    await records.definition.initialize();
    t.after(async () => {
        documents.definition.shutdown();
        records.definition.shutdown();
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const alice = { userRoot: path.join(root, 'alice'), contextId: 'alice' };
    const bob = { userRoot: path.join(root, 'bob'), contextId: 'bob' };

    await documents.commit(alice, 'preset-workspace', {
        schemaVersion: 1,
        expectedRevision: 0,
        payload: workspacePayload(),
    });
    await documents.commit(alice, 'preset-identity', {
        schemaVersion: 1,
        expectedRevision: 0,
        payload: identityPayload(),
    });

    const wsRead = await documents.read(alice, 'preset-workspace', 1);
    assert.equal(wsRead.revision, 1);
    assert.equal(wsRead.payload.favoriteSummaries[0].pinned, true);
    assert.equal((await documents.read(bob, 'preset-workspace', 1)).revision, 0);
    assert.equal((await documents.read(bob, 'preset-identity', 1)).revision, 0);

    await assert.rejects(
        documents.commit(alice, 'preset-workspace', {
            schemaVersion: 1,
            expectedRevision: 0,
            payload: workspacePayload(),
        }),
        { code: 'REVISION_CONFLICT' },
    );

    const favPayload = favoriteRecordPayload({ sameAsPrompt: true });
    await records.commit(alice, 'preset-favorites', 'preset-prompt-1', {
        schemaVersion: 1,
        expectedRevision: 0,
        payload: favPayload,
    });
    const favRead = await records.read(alice, 'preset-favorites', 'preset-prompt-1', 1);
    assert.equal(favRead.status, 'active');
    assert.equal(favRead.payload.prompt.forbid_overrides, true);
    assert.deepEqual(favRead.payload.prompt.injection_trigger, ['normal', 'continue']);
    assert.deepEqual(favRead.payload.prompt.extra, favPayload.prompt.extra);
    assert.equal((await records.read(bob, 'preset-favorites', 'preset-prompt-1', 1)).status, 'missing');

    await records.commit(alice, 'preset-switch-plans', 'preset-switch-plan-1', {
        schemaVersion: 1,
        expectedRevision: 0,
        payload: switchPlanRecordPayload(),
    });
    assert.equal((await records.read(bob, 'preset-switch-plans', 'preset-switch-plan-1', 1)).status, 'missing');

    for (const [consumerId, recordId, payload] of [
        ['preset-favorites', 'preset-prompt-1', favPayload],
        ['preset-switch-plans', 'preset-switch-plan-1', switchPlanRecordPayload()],
    ]) {
        const deleted = await records.delete(alice, consumerId, recordId, {
            schemaVersion: 1,
            expectedRevision: 1,
        });
        assert.equal(deleted.status, 'deleted');
        await assert.rejects(
            records.commit(alice, consumerId, recordId, {
                schemaVersion: 1,
                expectedRevision: 2,
                payload,
            }),
            { code: 'RECORD_DELETED' },
        );
    }
});

test('createCore registers preset-workspace, preset-identity and 2 preset record consumers in /v1/status', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-preset-core-'));
    const core = await createCore({
        logger: { info() {}, error() {} },
        policyOptions: {
            configPath: path.join(root, 'policy.json'),
            read: async () => JSON.stringify({ schemaVersion: 1, core: { allowedOrigins: ['https://example.test'] } }),
        },
    });
    t.after(async () => {
        await core.shutdown();
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const status = await core.status({ userRoot: path.join(root, 'alice') });
    const docCap = status.capabilities.find(c => c.id === 'account.documents');
    const recCap = status.capabilities.find(c => c.id === 'account.records');
    const docConsumers = docCap?.constraints?.consumers?.map(c => c.id) || [];
    const recConsumers = recCap?.constraints?.consumers?.map(c => c.id) || [];
    assert.ok(docConsumers.includes('preset-workspace'));
    assert.ok(docConsumers.includes('preset-identity'));
    assert.ok(recConsumers.includes('preset-favorites'));
    assert.ok(recConsumers.includes('preset-switch-plans'));
});
