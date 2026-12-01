import {
    bad, obj, keys, str, int, bool, one, array, unique, nullable,
    validateCloudConnectionId, validateOracleIdentity, validateOracleRecipe,
    validatePromptProfiles, validateThreadIndexEntries,
} from './oracle-validation.js';

export const validateEvolutionIdentity = validateOracleIdentity;

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const BUILTIN_TEMPLATE_IDS = new Set(['char', 'place', 'item']);

const EVOLUTION_SOURCES = Object.freeze([
    'safety-contract',
    'character-card',
    'selected-lorebooks',
    'current-evolution-cards',
    'active-templates',
    'linked-assets',
    'main-chat',
    'patch-protocol',
    'current-input',
]);

const EVOLUTION_PROTECTED_SOURCES = Object.freeze([
    'safety-contract',
    'current-evolution-cards',
    'active-templates',
    'patch-protocol',
    'current-input',
]);

const EVOLUTION_WAND_SOURCES = Object.freeze([
    'wand-contract',
    'wand-input',
]);

const EVOLUTION_WRITING_MODES = Object.freeze(['state', 'state_and_list', 'compact_list']);
const EVOLUTION_STRATEGY_TYPES = Object.freeze(['constant', 'selective', 'vectorized']);
const EVOLUTION_POSITION_TYPES = Object.freeze([
    'before_character_definition',
    'after_character_definition',
    'before_author_note',
    'after_author_note',
    'at_depth',
    'before_example_messages',
    'after_example_messages',
    'outlet',
]);
const EVOLUTION_ROLES = Object.freeze(['system', 'user', 'assistant']);

function keysWithOptional(v, requiredNames, optionalNames = '') {
    if (!obj(v)) bad();
    const required = requiredNames ? requiredNames.split(',') : [];
    const optional = optionalNames ? optionalNames.split(',') : [];
    const allowed = new Set([...required, ...optional]);
    const actual = Object.keys(v);
    if (actual.some(k => !allowed.has(k)) || required.some(k => !Object.hasOwn(v, k))) bad();
}

function safeDictKey(key, maxLen = 64) {
    str(key, maxLen, false);
    if (FORBIDDEN_KEYS.has(key)) bad();
}

function validateSectionPrefs(v) {
    if (!obj(v)) bad();
    const tplEntries = Object.entries(v);
    if (tplEntries.length > 40) bad();
    for (const [tplId, secMap] of tplEntries) {
        safeDictKey(tplId, 64);
        if (!obj(secMap)) bad();
        const secEntries = Object.entries(secMap);
        if (secEntries.length > 40) bad();
        for (const [secId, flag] of secEntries) {
            safeDictKey(secId, 64);
            bool(flag);
        }
    }
}

function validateExternalApprovals(v) {
    if (!obj(v)) bad();
    const entries = Object.entries(v);
    if (entries.length > 8) bad();
    for (const [providerId, targetKeys] of entries) {
        safeDictKey(providerId, 64);
        array(targetKeys, 32, k => str(k, 240, false));
        unique(targetKeys);
    }
}

export function validateEvolutionRecipe(v) {
    validateOracleRecipe(v, {
        sources: EVOLUTION_SOURCES,
        protectedSources: EVOLUTION_PROTECTED_SOURCES,
        requiredSources: EVOLUTION_PROTECTED_SOURCES,
        validateOptions(source, options) {
            if (source === 'main-chat') {
                keys(options, 'includeHidden');
                bool(options.includeHidden);
            } else {
                keys(options, '');
            }
        },
    });
}

export function validateEvolutionWandRecipe(v) {
    validateOracleRecipe(v, {
        sources: EVOLUTION_WAND_SOURCES,
        protectedSources: EVOLUTION_WAND_SOURCES,
        requiredSources: EVOLUTION_WAND_SOURCES,
        validateOptions(_source, options) {
            keys(options, '');
        },
    });
    const textCount = v.nodes.filter(n => n.type === 'text').length;
    if (textCount > 32) bad();
}

function validateCustomTemplate(t) {
    keys(t, 'id,name,badge,titlePrefix,description,builtin,enabled,defaults,sections');
    safeDictKey(t.id, 64);
    if (BUILTIN_TEMPLATE_IDS.has(t.id)) bad();
    str(t.name, 20, false);
    if (/[\r\n【】｜]/.test(t.name)) bad();
    str(t.badge, 24, false);
    if (/[\r\n【】｜]/.test(t.badge)) bad();
    str(t.titlePrefix, 32, false);
    str(t.description, 200);
    if (t.builtin !== false) bad();
    bool(t.enabled);
    keys(t.defaults, 'strategyType,positionType,role,depth,order');
    one(t.defaults.strategyType, EVOLUTION_STRATEGY_TYPES);
    one(t.defaults.positionType, EVOLUTION_POSITION_TYPES);
    one(t.defaults.role, EVOLUTION_ROLES);
    int(t.defaults.depth, 0, 10000);
    if (typeof t.defaults.order !== 'number' || !Number.isFinite(t.defaults.order)
        || t.defaults.order < -1000000 || t.defaults.order > 1000000) {
        bad();
    }
    array(t.sections, 20, s => {
        keys(s, 'id,title,writingMode,enabled,guide');
        safeDictKey(s.id, 64);
        str(s.title, 20, false);
        if (/[\r\n【】]/.test(s.title)) bad();
        one(s.writingMode, EVOLUTION_WRITING_MODES);
        bool(s.enabled);
        str(s.guide, 200);
    });
    if (t.sections.length < 1) bad();
    unique(t.sections, 'id');
    unique(t.sections, 'title');
}

function validateAssetHeaders(v) {
    if (!obj(v)) bad();
    const entries = Object.entries(v);
    if (entries.length > 32) bad();
    for (const [providerId, entry] of entries) {
        safeDictKey(providerId, 64);
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(providerId)) bad();
        keysWithOptional(entry, '', 'active,staged');
        if (Object.hasOwn(entry, 'active')) str(entry.active, 200);
        if (Object.hasOwn(entry, 'staged')) str(entry.staged, 200);
    }
}

export function validateEvolutionSettings(p) {
    keys(
        p,
        'settingsVersion,connectionId,customTemplates,recipe,promptProfiles,quickCommands,wandPromptLocked,wandRecipe,assetHeadersLocked,assetHeaders',
    );
    if (p.settingsVersion !== 2) bad();
    validateCloudConnectionId(p.connectionId);
    array(p.customTemplates, 30, validateCustomTemplate);
    unique(p.customTemplates, 'id');
    validateEvolutionRecipe(p.recipe);
    validatePromptProfiles(p.promptProfiles, {
        payloadKeys: 'recipe',
        validatePayload(payload) {
            validateEvolutionRecipe(payload.recipe);
        },
    });
    array(p.quickCommands, 50, q => {
        keys(q, 'id,name,content,favorite');
        str(q.id, 90, false);
        str(q.name, 60, false);
        str(q.content, 8000, false);
        bool(q.favorite);
    });
    unique(p.quickCommands, 'id');
    bool(p.wandPromptLocked);
    validateEvolutionWandRecipe(p.wandRecipe);
    bool(p.assetHeadersLocked);
    validateAssetHeaders(p.assetHeaders);
    return p;
}

export const evolutionSettingsConsumer = Object.freeze({
    id: 'oracle-evolution-settings',
    schemaVersion: 1,
    maxBytes: 2 * 1024 * 1024,
    limits: {
        maxProfiles: 100,
        maxRecipeNodes: 128,
        maxCustomTemplates: 30,
        maxQuickCommands: 50,
        maxAssetHeaderProviders: 32,
    },
    validate: validateEvolutionSettings,
});

function validateScopeSnapshot(s) {
    keysWithOptional(s, 'allowCreate,templateIds,targetUid', 'sectionPrefs,enabledAssetProviders');
    bool(s.allowCreate);
    nullable(s.templateIds, arr => {
        array(arr, 40, id => str(id, 64, false));
        unique(arr);
    });
    nullable(s.targetUid, v => int(v, 0));
    if (Object.hasOwn(s, 'sectionPrefs')) validateSectionPrefs(s.sectionPrefs);
    if (Object.hasOwn(s, 'enabledAssetProviders')) {
        array(s.enabledAssetProviders, 32, id => str(id, 64, false));
        unique(s.enabledAssetProviders);
    }
}

function validateMessageEvolution(e) {
    keysWithOptional(e, 'extractedMaxFloor,scopeSnapshot,applyState,appliedSummary', 'pendingConfirmation');
    nullable(e.extractedMaxFloor, v => int(v, 0, 1000000));
    validateScopeSnapshot(e.scopeSnapshot);
    one(e.applyState, ['ready', 'applied', 'undone', 'apply-unconfirmed']);
    nullable(e.appliedSummary, a => {
        keysWithOptional(a, 'count,bookName,at', 'uids');
        int(a.count, 0);
        str(a.bookName, 240, false);
        int(a.at, 0);
        if (Object.hasOwn(a, 'uids')) array(a.uids, 200, u => int(u, 0));
    });
    if (Object.hasOwn(e, 'pendingConfirmation')) {
        nullable(e.pendingConfirmation, pc => {
            keysWithOptional(pc, 'bookName,extractedMaxFloor,afterBookFingerprint,items', 'skippedExternalResolve');
            str(pc.bookName, 240, false);
            nullable(pc.extractedMaxFloor, v => int(v, 0, 1000000));
            str(pc.afterBookFingerprint, 128, false);
            if (Object.hasOwn(pc, 'skippedExternalResolve')) bool(pc.skippedExternalResolve);
            array(pc.items, 200, item => {
                keys(item, 'uid,action,beforeFingerprint,afterFingerprint');
                int(item.uid, 0);
                one(item.action, ['create', 'update', 'deactivate']);
                nullable(item.beforeFingerprint, fp => str(fp, 128, false));
                nullable(item.afterFingerprint, fp => str(fp, 128, false));
            });
        });
    }
}

function validateEvolutionThread(thread) {
    keys(thread, 'id,title,autoTitle,createdAt,updatedAt,messages');
    str(thread.id, 128, false);
    str(thread.title, 60, false);
    bool(thread.autoTitle);
    int(thread.createdAt);
    int(thread.updatedAt);
    array(thread.messages, 80, m => {
        keysWithOptional(m, 'id,role,content', 'prompt,failed,stopped,unconfirmed,meta,evolution');
        str(m.id, 128, false);
        one(m.role, ['user', 'assistant']);
        str(m.content, 200000);
        if (Object.hasOwn(m, 'prompt')) bool(m.prompt);
        if (Object.hasOwn(m, 'failed')) bool(m.failed);
        if (Object.hasOwn(m, 'stopped')) {
            if (m.role !== 'assistant') bad();
            bool(m.stopped);
        }
        if (Object.hasOwn(m, 'unconfirmed')) {
            if (m.role !== 'assistant') bad();
            bool(m.unconfirmed);
        }
        if (Object.hasOwn(m, 'meta')) str(m.meta, 512);
        if (Object.hasOwn(m, 'evolution')) {
            if (m.role !== 'assistant') bad();
            validateMessageEvolution(m.evolution);
        }
    });
    unique(thread.messages, 'id');
}

function validateReviewDraftEntry(entry) {
    keysWithOptional(entry, 'selection,overrides,expanded', 'externalApprovals');
    if (!obj(entry.selection)) bad();
    const selEntries = Object.entries(entry.selection);
    if (selEntries.length > 64) bad();
    for (const [patchId, itemSel] of selEntries) {
        safeDictKey(patchId, 128);
        if (typeof itemSel === 'boolean') continue;
        keysWithOptional(itemSel, 'enabled', 'sections,keys,assetOps,stagedModes,externalApprovals');
        bool(itemSel.enabled);
        if (Object.hasOwn(itemSel, 'sections')) {
            if (!obj(itemSel.sections)) bad();
            const secEntries = Object.entries(itemSel.sections);
            if (secEntries.length > 40) bad();
            for (const [secId, picked] of secEntries) {
                safeDictKey(secId, 64);
                bool(picked);
            }
        }
        if (Object.hasOwn(itemSel, 'keys')) bool(itemSel.keys);
        if (Object.hasOwn(itemSel, 'assetOps')) {
            if (!obj(itemSel.assetOps)) bad();
            const opEntries = Object.entries(itemSel.assetOps);
            if (opEntries.length > 64) bad();
            for (const [opId, picked] of opEntries) {
                safeDictKey(opId, 128);
                bool(picked);
            }
        }
        if (Object.hasOwn(itemSel, 'stagedModes')) {
            if (!obj(itemSel.stagedModes)) bad();
            const modeEntries = Object.entries(itemSel.stagedModes);
            if (modeEntries.length > 64) bad();
            for (const [opId, mode] of modeEntries) {
                safeDictKey(opId, 128);
                one(mode, ['append', 'replace']);
            }
        }
        if (Object.hasOwn(itemSel, 'externalApprovals')) {
            validateExternalApprovals(itemSel.externalApprovals);
        }
    }
    if (!obj(entry.overrides)) bad();
    const overrideEntries = Object.entries(entry.overrides);
    if (overrideEntries.length > 64) bad();
    for (const [patchId, secMap] of overrideEntries) {
        safeDictKey(patchId, 128);
        if (!obj(secMap)) bad();
        const secEntries = Object.entries(secMap);
        if (secEntries.length > 40) bad();
        for (const [secId, text] of secEntries) {
            safeDictKey(secId, 64);
            str(text, 8000);
        }
    }
    if (!obj(entry.expanded)) bad();
    const expEntries = Object.entries(entry.expanded);
    if (expEntries.length > 64) bad();
    for (const [patchId, open] of expEntries) {
        safeDictKey(patchId, 128);
        bool(open);
    }
    if (Object.hasOwn(entry, 'externalApprovals')) {
        validateExternalApprovals(entry.externalApprovals);
    }
}

function validateEvolutionWorkspace(ws) {
    keys(ws, 'loreMeta,scopePrefs,lastExtractedFloor,draft,reviewDrafts,lastBookSync,updatedAt');
    // loreMeta
    keys(ws.loreMeta, 'use,hybrid,targetBook,selected');
    bool(ws.loreMeta.use);
    bool(ws.loreMeta.hybrid);
    str(ws.loreMeta.targetBook, 240);
    if (!obj(ws.loreMeta.selected)) bad();
    const bookEntries = Object.entries(ws.loreMeta.selected);
    if (bookEntries.length > 64) bad();
    for (const [book, uids] of bookEntries) {
        safeDictKey(book, 240);
        array(uids, 500, x => {
            if (typeof x === 'number') int(x, 0);
            else str(x, 64, false);
        });
        unique(uids);
    }
    // scopePrefs
    const sp = ws.scopePrefs;
    keys(sp, 'floorMode,recentCount,rangeStart,rangeEnd,templateIds,allowCreate,targetUid,sectionPrefs,assetPrefs');
    one(sp.floorMode, ['auto', 'recent', 'range']);
    int(sp.recentCount, 1, 200);
    int(sp.rangeStart, 0, 100000);
    int(sp.rangeEnd, 0, 100000);
    nullable(sp.templateIds, arr => {
        array(arr, 40, id => str(id, 64, false));
        unique(arr);
    });
    bool(sp.allowCreate);
    nullable(sp.targetUid, v => int(v, 0));
    validateSectionPrefs(sp.sectionPrefs);
    const ap = sp.assetPrefs;
    keys(ap, 'enabledProviders,proactiveRecommend,categoriesByProvider,poolMode,rollLimit,rollSeed');
    array(ap.enabledProviders, 32, id => str(id, 64, false));
    unique(ap.enabledProviders);
    bool(ap.proactiveRecommend);
    if (!obj(ap.categoriesByProvider)) bad();
    const catEntries = Object.entries(ap.categoriesByProvider);
    if (catEntries.length > 32) bad();
    for (const [providerId, cats] of catEntries) {
        safeDictKey(providerId, 64);
        array(cats, 32, c => str(c, 64, false));
        unique(cats);
    }
    one(ap.poolMode, ['all', 'roll']);
    int(ap.rollLimit, 1, 500);
    int(ap.rollSeed, 0, 1000000);
    // scalar fields & reviewDrafts
    nullable(ws.lastExtractedFloor, v => int(v, 0, 1000000));
    str(ws.draft, 50000);
    if (!obj(ws.reviewDrafts)) bad();
    const draftEntries = Object.entries(ws.reviewDrafts);
    if (draftEntries.length > 80) bad();
    for (const [msgId, entry] of draftEntries) {
        safeDictKey(msgId, 128);
        validateReviewDraftEntry(entry);
    }
    nullable(ws.lastBookSync, lb => {
        keys(lb, 'bookName,bookFingerprint,updatedAt');
        nullable(lb.bookName, s => str(s, 240, false));
        nullable(lb.bookFingerprint, s => str(s, 128, false));
        if (lb.bookName === null && lb.bookFingerprint === null) bad();
        int(lb.updatedAt, 0);
    });
    int(ws.updatedAt, 0);
}

export function validateEvolutionRecord(consumer, p) {
    if (consumer === 'oracle-evolution-thread-index') {
        keys(p, 'identity,threads');
        validateEvolutionIdentity(p.identity);
        validateThreadIndexEntries(p.threads, 50);
    } else if (consumer === 'oracle-evolution-threads') {
        keys(p, 'identity,thread');
        validateEvolutionIdentity(p.identity);
        validateEvolutionThread(p.thread);
    } else if (consumer === 'oracle-evolution-workspace') {
        keys(p, 'identity,workspace');
        validateEvolutionIdentity(p.identity);
        validateEvolutionWorkspace(p.workspace);
    } else {
        bad();
    }
    return p;
}

export const evolutionRecordConsumers = Object.freeze([
    Object.freeze({
        id: 'oracle-evolution-thread-index',
        schemaVersion: 1,
        maxBytes: 64 * 1024,
        maxRecords: 5000,
        maxStorageBytes: 32 * 1024 * 1024,
        deletable: true,
        validate: p => validateEvolutionRecord('oracle-evolution-thread-index', p),
    }),
    Object.freeze({
        id: 'oracle-evolution-threads',
        schemaVersion: 1,
        maxBytes: 1024 * 1024,
        maxRecords: 20000,
        maxStorageBytes: 128 * 1024 * 1024,
        deletable: true,
        validate: p => validateEvolutionRecord('oracle-evolution-threads', p),
    }),
    Object.freeze({
        id: 'oracle-evolution-workspace',
        schemaVersion: 1,
        maxBytes: 512 * 1024,
        maxRecords: 5000,
        maxStorageBytes: 64 * 1024 * 1024,
        deletable: true,
        validate: p => validateEvolutionRecord('oracle-evolution-workspace', p),
    }),
]);
