import {
    bad, obj, keys, str, int, bool, one, array, unique, nullable,
} from './oracle-validation.js';
import { recordIdValid } from '../account-records/validation.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const IN_USE_RE = /^in[_ -]?use$/i;

export const PRESET_WORKBENCH_LIMITS = Object.freeze({
    maxWorkspaceBytes: 1024 * 1024,
    maxIdentityBytes: 2 * 1024 * 1024,
    maxFavoriteRecordBytes: 512 * 1024,
    maxFavoriteRecords: 2000,
    maxFavoriteStorageBytes: 64 * 1024 * 1024,
    maxSwitchPlanRecordBytes: 512 * 1024,
    maxSwitchPlanRecords: 1000,
    maxSwitchPlanStorageBytes: 64 * 1024 * 1024,
    maxFavoriteCategories: 200,
    maxSwitchPlanGroups: 200,
    maxWorkflowSetups: 1000,
    maxWorkflowBindings: 1000,
    maxIdentityPresets: 1000,
    maxIdentityPairs: 25000,
    maxPresetGroups: 200,
    maxPromptGroupsPerPreset: 200,
    maxPromptsPerPreset: 2000,
    maxPromptJsonDepth: 8,
    maxPromptObjectKeys: 64,
    maxVariableProvenance: 200,
    maxBaselineTokens: 48,
});

function keysWithOptional(v, requiredNames, optionalNames = '') {
    if (!obj(v)) bad();
    const required = requiredNames ? requiredNames.split(',') : [];
    const optional = optionalNames ? optionalNames.split(',') : [];
    const allowed = new Set([...required, ...optional]);
    const own = Object.getOwnPropertyNames(v);
    if (own.some(k => FORBIDDEN_KEYS.has(k) || !allowed.has(k))) bad();
    if (required.some(k => !Object.hasOwn(v, k))) bad();
}

function safeDictKey(key, maxLen = 240) {
    str(key, maxLen, false);
    if (FORBIDDEN_KEYS.has(key)) bad();
}

function validateId(v) {
    if (!recordIdValid(v)) bad();
}

function finiteNum(v, min = -1000000, max = 1000000) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) bad();
}

function validateOrder(v) {
    nullable(v, n => int(n, 0, 1000000));
}

function validateSafeJson(v, depth = 0) {
    if (depth > PRESET_WORKBENCH_LIMITS.maxPromptJsonDepth) bad();
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return;
    if (typeof v === 'number') {
        if (!Number.isFinite(v)) bad();
        return;
    }
    if (Array.isArray(v)) {
        if (depth >= PRESET_WORKBENCH_LIMITS.maxPromptJsonDepth) bad();
        if (v.length > 2000) bad();
        for (const item of v) validateSafeJson(item, depth + 1);
        return;
    }
    if (obj(v)) {
        if (depth >= PRESET_WORKBENCH_LIMITS.maxPromptJsonDepth) bad();
        const own = Object.getOwnPropertyNames(v);
        if (own.length > PRESET_WORKBENCH_LIMITS.maxPromptObjectKeys) bad();
        for (const k of own) {
            if (FORBIDDEN_KEYS.has(k) || k.includes('\0')) bad();
            validateSafeJson(v[k], depth + 1);
        }
        return;
    }
    bad();
}

function validateCollectiblePrompt(prompt) {
    if (!obj(prompt)) bad();
    validateSafeJson(prompt, 0);
    const hasId = Object.hasOwn(prompt, 'id') && prompt.id !== undefined;
    const hasIdentifier = Object.hasOwn(prompt, 'identifier') && prompt.identifier !== undefined;
    if (!hasId && !hasIdentifier) bad();
    if (hasId) str(prompt.id, 240, false);
    if (hasIdentifier) str(prompt.identifier, 240, false);
    if (!Object.hasOwn(prompt, 'name')) bad();
    str(prompt.name, 500);
    if (!Object.hasOwn(prompt, 'role')) bad();
    str(prompt.role, 32, false);
    if (!Object.hasOwn(prompt, 'content')) bad();
    str(prompt.content, PRESET_WORKBENCH_LIMITS.maxFavoriteRecordBytes);
    if (!Object.hasOwn(prompt, 'enabled')) bad();
    bool(prompt.enabled);
    if (Object.hasOwn(prompt, 'position') && prompt.position !== undefined) {
        if (!obj(prompt.position)) bad();
        str(prompt.position.type, 40, false);
        if (Object.hasOwn(prompt.position, 'depth') && prompt.position.depth !== undefined) {
            nullable(prompt.position.depth, d => int(d, 0, 10000));
        }
        if (Object.hasOwn(prompt.position, 'order') && prompt.position.order !== undefined) {
            nullable(prompt.position.order, n => finiteNum(n, -1000000, 1000000));
        }
    }
}

function validateNamedGroupList(list, maxLen) {
    array(list, maxLen, item => {
        keys(item, 'id,name');
        validateId(item.id);
        str(item.name, 100, false);
    });
    unique(list, 'id');
    unique(list, 'name');
    return new Set(list.map(item => item.id));
}

function validateNamedPresetTarget(name) {
    str(name, 240, false);
    if (IN_USE_RE.test(name.trim())) bad();
}

export function validatePresetWorkspace(p) {
    keys(
        p,
        'workspaceVersion,favoriteCategories,favoriteSummaries,switchPlanGroups,switchPlanSummaries,workflow',
    );
    if (p.workspaceVersion !== 1) bad();

    const favCategoryIds = validateNamedGroupList(
        p.favoriteCategories,
        PRESET_WORKBENCH_LIMITS.maxFavoriteCategories,
    );

    array(p.favoriteSummaries, PRESET_WORKBENCH_LIMITS.maxFavoriteRecords, item => {
        keys(
            item,
            'id,name,promptName,categoryId,tags,role,positionType,depth,positionOrder,enabled,contentLength,contentPreview,hasNotes,notePreview,sourcePresetName,sourcePromptName,fromDraft,promptFingerprint,pinned,order,createdAt,updatedAt',
        );
        validateId(item.id);
        str(item.name, 160, false);
        str(item.promptName, 240);
        str(item.categoryId, 128);
        if (item.categoryId && !favCategoryIds.has(item.categoryId)) bad();
        array(item.tags, 32, tag => str(tag, 60, false));
        unique(item.tags);
        str(item.role, 32, false);
        str(item.positionType, 40, false);
        int(item.depth, 0, 10000);
        nullable(item.positionOrder, n => finiteNum(n, -1000000, 1000000));
        bool(item.enabled);
        int(item.contentLength, 0);
        str(item.contentPreview, 200);
        bool(item.hasNotes);
        str(item.notePreview, 120);
        str(item.sourcePresetName, 240);
        str(item.sourcePromptName, 240);
        bool(item.fromDraft);
        str(item.promptFingerprint, 64);
        bool(item.pinned);
        validateOrder(item.order);
        int(item.createdAt, 0);
        int(item.updatedAt, 0);
    });
    unique(p.favoriteSummaries, 'id');

    const planGroupIds = validateNamedGroupList(
        p.switchPlanGroups,
        PRESET_WORKBENCH_LIMITS.maxSwitchPlanGroups,
    );

    array(p.switchPlanSummaries, PRESET_WORKBENCH_LIMITS.maxSwitchPlanRecords, item => {
        keys(
            item,
            'id,name,targetPresetName,groupId,enabledCount,totalCount,baselineRevision,statesDigest,pinned,order,note,targetPresetAssociation,targetPresetFingerprint,createdAt,updatedAt',
        );
        validateId(item.id);
        str(item.name, 160, false);
        validateNamedPresetTarget(item.targetPresetName);
        str(item.groupId, 128);
        if (item.groupId && !planGroupIds.has(item.groupId)) bad();
        int(item.enabledCount, 0, PRESET_WORKBENCH_LIMITS.maxPromptsPerPreset);
        int(item.totalCount, 0, PRESET_WORKBENCH_LIMITS.maxPromptsPerPreset);
        if (item.enabledCount > item.totalCount) bad();
        str(item.baselineRevision, 64);
        str(item.statesDigest, 64);
        bool(item.pinned);
        validateOrder(item.order);
        str(item.note, 500);
        one(item.targetPresetAssociation, ['', 'unresolved']);
        str(item.targetPresetFingerprint, 64);
        int(item.createdAt, 0);
        int(item.updatedAt, 0);
    });
    unique(p.switchPlanSummaries, 'id');

    keys(p.workflow, 'setups,bindings');
    array(p.workflow.setups, PRESET_WORKBENCH_LIMITS.maxWorkflowSetups, setup => {
        keys(
            setup,
            'id,name,planId,presetName,note,presetAssociation,presetFingerprint,createdAt,updatedAt',
        );
        validateId(setup.id);
        str(setup.name, 160, false);
        str(setup.planId, 128);
        if (setup.planId) validateId(setup.planId);
        str(setup.presetName, 240);
        if (Boolean(setup.planId) === Boolean(setup.presetName)) bad();
        if (setup.presetName && IN_USE_RE.test(setup.presetName.trim())) bad();
        str(setup.note, 500);
        one(setup.presetAssociation, ['', 'unresolved']);
        str(setup.presetFingerprint, 64);
        int(setup.createdAt, 0);
        int(setup.updatedAt, 0);
    });
    unique(p.workflow.setups, 'id');
    const setupIds = new Set(p.workflow.setups.map(setup => setup.id));

    array(p.workflow.bindings, PRESET_WORKBENCH_LIMITS.maxWorkflowBindings, binding => {
        keys(binding, 'characterId,characterName,setupId,autoApply,createdAt,updatedAt');
        str(binding.characterId, 240, false);
        str(binding.characterName, 240, false);
        validateId(binding.setupId);
        if (!setupIds.has(binding.setupId)) bad();
        bool(binding.autoApply);
        int(binding.createdAt, 0);
        int(binding.updatedAt, 0);
    });
    unique(p.workflow.bindings, 'characterId');

    return p;
}

export function validatePresetIdentity(p) {
    keysWithOptional(
        p,
        'identityVersion,presets,pairs',
        'references,organization,authorDefaults,customPrompts',
    );
    if (p.identityVersion !== 1) bad();

    if (!obj(p.presets)) bad();
    const presetOwn = Object.getOwnPropertyNames(p.presets);
    if (presetOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPresets) bad();
    const validTokens = new Set();
    for (const presetName of presetOwn) {
        safeDictKey(presetName, 240);
        const token = p.presets[presetName];
        safeDictKey(token, 128);
        if (validTokens.has(token)) bad();
        validTokens.add(token);
    }

    if (!obj(p.pairs)) bad();
    const pairOwn = Object.getOwnPropertyNames(p.pairs);
    if (pairOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPairs) bad();
    let totalLinks = 0;
    for (const pairKey of pairOwn) {
        if (FORBIDDEN_KEYS.has(pairKey)) bad();
        const parts = pairKey.split('\u0000');
        if (parts.length !== 2) bad();
        const [leftToken, rightToken] = parts;
        if (!leftToken || !rightToken || !(leftToken < rightToken)
            || !validTokens.has(leftToken) || !validTokens.has(rightToken)) {
            bad();
        }
        const links = p.pairs[pairKey];
        if (!Array.isArray(links)) bad();
        totalLinks += links.length;
        if (totalLinks > PRESET_WORKBENCH_LIMITS.maxIdentityPairs) bad();
        for (const link of links) {
            keysWithOptional(link, 'leftId,rightId', 'leftFingerprint,rightFingerprint');
            str(link.leftId, 240, false);
            str(link.rightId, 240, false);
            if (Object.hasOwn(link, 'leftFingerprint')) str(link.leftFingerprint, 128, false);
            if (Object.hasOwn(link, 'rightFingerprint')) str(link.rightFingerprint, 128, false);
        }
    }

    if (Object.hasOwn(p, 'references')) {
        if (!obj(p.references)) bad();
        const refOwn = Object.getOwnPropertyNames(p.references);
        if (refOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPresets) bad();
        for (const presetName of refOwn) {
            safeDictKey(presetName, 240);
            if (!Object.hasOwn(p.presets, presetName)) bad();
            const ref = p.references[presetName];
            keys(ref, 'fingerprint');
            str(ref.fingerprint, 64, false);
        }
    }

    if (Object.hasOwn(p, 'organization')) {
        const org = p.organization;
        keysWithOptional(
            org,
            'presetGroups,presetAssignments,promptGroups,promptAssignments',
            'presetMeta',
        );
        const presetGroupIds = validateNamedGroupList(
            org.presetGroups,
            PRESET_WORKBENCH_LIMITS.maxPresetGroups,
        );

        if (!obj(org.presetAssignments)) bad();
        const paOwn = Object.getOwnPropertyNames(org.presetAssignments);
        if (paOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPresets) bad();
        for (const token of paOwn) {
            if (FORBIDDEN_KEYS.has(token) || !validTokens.has(token)) bad();
            const groupId = org.presetAssignments[token];
            validateId(groupId);
            if (!presetGroupIds.has(groupId)) bad();
        }

        if (Object.hasOwn(org, 'presetMeta')) {
            if (!obj(org.presetMeta)) bad();
            const metaOwn = Object.getOwnPropertyNames(org.presetMeta);
            if (metaOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPresets) bad();
            for (const token of metaOwn) {
                if (FORBIDDEN_KEYS.has(token) || !validTokens.has(token)) bad();
                const meta = org.presetMeta[token];
                keysWithOptional(meta, '', 'pinned,order,note');
                if (Object.hasOwn(meta, 'pinned')) bool(meta.pinned);
                if (Object.hasOwn(meta, 'order')) validateOrder(meta.order);
                if (Object.hasOwn(meta, 'note')) str(meta.note, 500);
            }
        }

        if (!obj(org.promptGroups)) bad();
        const pgOwn = Object.getOwnPropertyNames(org.promptGroups);
        if (pgOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPresets) bad();
        const promptGroupIdsByToken = new Map();
        for (const token of pgOwn) {
            if (FORBIDDEN_KEYS.has(token) || !validTokens.has(token)) bad();
            const ids = validateNamedGroupList(
                org.promptGroups[token],
                PRESET_WORKBENCH_LIMITS.maxPromptGroupsPerPreset,
            );
            promptGroupIdsByToken.set(token, ids);
        }

        if (!obj(org.promptAssignments)) bad();
        const pAssignOwn = Object.getOwnPropertyNames(org.promptAssignments);
        if (pAssignOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPresets) bad();
        for (const token of pAssignOwn) {
            if (FORBIDDEN_KEYS.has(token) || !validTokens.has(token)) bad();
            const inner = org.promptAssignments[token];
            if (!obj(inner)) bad();
            const innerOwn = Object.getOwnPropertyNames(inner);
            if (innerOwn.length > PRESET_WORKBENCH_LIMITS.maxPromptsPerPreset) bad();
            const allowedGroups = promptGroupIdsByToken.get(token);
            for (const promptId of innerOwn) {
                safeDictKey(promptId, 240);
                const groupId = inner[promptId];
                validateId(groupId);
                if (!allowedGroups || !allowedGroups.has(groupId)) bad();
            }
        }
    }

    if (Object.hasOwn(p, 'authorDefaults')) {
        if (!obj(p.authorDefaults)) bad();
        const adOwn = Object.getOwnPropertyNames(p.authorDefaults);
        if (adOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPresets) bad();
        for (const token of adOwn) {
            if (FORBIDDEN_KEYS.has(token) || !validTokens.has(token)) bad();
            const inner = p.authorDefaults[token];
            if (!obj(inner)) bad();
            const innerOwn = Object.getOwnPropertyNames(inner);
            if (innerOwn.length > PRESET_WORKBENCH_LIMITS.maxPromptsPerPreset) bad();
            for (const promptId of innerOwn) {
                safeDictKey(promptId, 240);
                bool(inner[promptId]);
            }
        }
    }

    if (Object.hasOwn(p, 'customPrompts')) {
        if (!obj(p.customPrompts)) bad();
        const cpOwn = Object.getOwnPropertyNames(p.customPrompts);
        if (cpOwn.length > PRESET_WORKBENCH_LIMITS.maxIdentityPresets) bad();
        for (const token of cpOwn) {
            if (FORBIDDEN_KEYS.has(token) || !validTokens.has(token)) bad();
            const inner = p.customPrompts[token];
            if (!obj(inner)) bad();
            const innerOwn = Object.getOwnPropertyNames(inner);
            if (innerOwn.length > PRESET_WORKBENCH_LIMITS.maxPromptsPerPreset) bad();
            for (const promptId of innerOwn) {
                safeDictKey(promptId, 240);
                const meta = inner[promptId];
                keysWithOptional(meta, 'origin', 'favoriteId,sourcePresetName,sourcePromptId,createdAt');
                one(meta.origin, ['stitch', 'custom']);
                if (Object.hasOwn(meta, 'favoriteId')) str(meta.favoriteId, 128, false);
                if (Object.hasOwn(meta, 'sourcePresetName')) str(meta.sourcePresetName, 240, false);
                if (Object.hasOwn(meta, 'sourcePromptId')) str(meta.sourcePromptId, 240, false);
                if (Object.hasOwn(meta, 'createdAt')) int(meta.createdAt, 0);
            }
        }
    }

    return p;
}

export function validatePresetFavoriteRecord(p) {
    keys(
        p,
        'id,name,prompt,categoryId,tags,notes,sourceSnapshot,variableProvenance,pinned,order,createdAt,updatedAt',
    );
    validateId(p.id);
    str(p.name, 160, false);
    validateCollectiblePrompt(p.prompt);
    str(p.categoryId, 128);
    if (p.categoryId) validateId(p.categoryId);
    array(p.tags, 32, tag => str(tag, 60, false));
    unique(p.tags);
    str(p.notes, 10000);
    nullable(p.sourceSnapshot, ss => {
        if (!obj(ss)) bad();
        bool(ss.sameAsPrompt);
        if (ss.sameAsPrompt) {
            keys(ss, 'presetName,promptName,createdAt,fromDraft,sameAsPrompt');
        } else {
            keys(ss, 'presetName,promptName,createdAt,fromDraft,sameAsPrompt,prompt');
            validateCollectiblePrompt(ss.prompt);
        }
        str(ss.presetName, 240, false);
        str(ss.promptName, 240);
        int(ss.createdAt, 0);
        bool(ss.fromDraft);
    });
    array(p.variableProvenance, PRESET_WORKBENCH_LIMITS.maxVariableProvenance, item => {
        keys(item, 'scope,name,promptId,promptName,promptNumber,value');
        one(item.scope, ['local', 'global']);
        str(item.name, 200, false);
        str(item.promptId, 240);
        str(item.promptName, 240);
        int(item.promptNumber, 0, 100000);
        str(item.value, 20000);
    });
    bool(p.pinned);
    validateOrder(p.order);
    int(p.createdAt, 0);
    int(p.updatedAt, 0);
    return p;
}

export function validatePresetSwitchPlanRecord(p) {
    keys(
        p,
        'id,name,targetPresetName,groupId,pinned,order,note,baseline,states,defaultStates,targetPresetAssociation,targetPresetFingerprint,createdAt,updatedAt',
    );
    validateId(p.id);
    str(p.name, 160, false);
    validateNamedPresetTarget(p.targetPresetName);
    str(p.groupId, 128);
    if (p.groupId) validateId(p.groupId);
    bool(p.pinned);
    validateOrder(p.order);
    str(p.note, 500);
    array(p.baseline, PRESET_WORKBENCH_LIMITS.maxPromptsPerPreset, desc => {
        keys(desc, 'id,name,role,position,fingerprint,tokens');
        safeDictKey(desc.id, 240);
        str(desc.name, 500);
        str(desc.role, 32, false);
        str(desc.position, 40, false);
        str(desc.fingerprint, 64);
        array(desc.tokens, PRESET_WORKBENCH_LIMITS.maxBaselineTokens, tok => str(tok, 64, false));
    });
    unique(p.baseline, 'id');
    const baselineIds = new Set(p.baseline.map(desc => desc.id));
    if (!obj(p.states)) bad();
    const stateOwn = Object.getOwnPropertyNames(p.states);
    if (stateOwn.length !== baselineIds.size) bad();
    for (const pid of stateOwn) {
        if (FORBIDDEN_KEYS.has(pid) || !baselineIds.has(pid)) bad();
        bool(p.states[pid]);
    }
    nullable(p.defaultStates, ds => {
        if (!obj(ds)) bad();
        const dsOwn = Object.getOwnPropertyNames(ds);
        if (dsOwn.length > baselineIds.size) bad();
        for (const pid of dsOwn) {
            if (FORBIDDEN_KEYS.has(pid) || !baselineIds.has(pid)) bad();
            bool(ds[pid]);
        }
    });
    one(p.targetPresetAssociation, ['', 'unresolved']);
    str(p.targetPresetFingerprint, 64);
    int(p.createdAt, 0);
    int(p.updatedAt, 0);
    return p;
}

export const presetWorkspaceConsumer = Object.freeze({
    id: 'preset-workspace',
    schemaVersion: 1,
    maxBytes: PRESET_WORKBENCH_LIMITS.maxWorkspaceBytes,
    limits: {
        maxFavoriteCategories: PRESET_WORKBENCH_LIMITS.maxFavoriteCategories,
        maxFavoriteSummaries: PRESET_WORKBENCH_LIMITS.maxFavoriteRecords,
        maxSwitchPlanGroups: PRESET_WORKBENCH_LIMITS.maxSwitchPlanGroups,
        maxSwitchPlanSummaries: PRESET_WORKBENCH_LIMITS.maxSwitchPlanRecords,
        maxWorkflowSetups: PRESET_WORKBENCH_LIMITS.maxWorkflowSetups,
        maxWorkflowBindings: PRESET_WORKBENCH_LIMITS.maxWorkflowBindings,
    },
    validate: validatePresetWorkspace,
});

export const presetIdentityConsumer = Object.freeze({
    id: 'preset-identity',
    schemaVersion: 1,
    maxBytes: PRESET_WORKBENCH_LIMITS.maxIdentityBytes,
    limits: {
        maxPresets: PRESET_WORKBENCH_LIMITS.maxIdentityPresets,
        maxPairs: PRESET_WORKBENCH_LIMITS.maxIdentityPairs,
        maxPresetGroups: PRESET_WORKBENCH_LIMITS.maxPresetGroups,
        maxPromptGroupsPerPreset: PRESET_WORKBENCH_LIMITS.maxPromptGroupsPerPreset,
        maxPromptsPerPreset: PRESET_WORKBENCH_LIMITS.maxPromptsPerPreset,
    },
    validate: validatePresetIdentity,
});

export const presetRecordConsumers = Object.freeze([
    Object.freeze({
        id: 'preset-favorites',
        schemaVersion: 1,
        maxBytes: PRESET_WORKBENCH_LIMITS.maxFavoriteRecordBytes,
        maxRecords: PRESET_WORKBENCH_LIMITS.maxFavoriteRecords,
        maxStorageBytes: PRESET_WORKBENCH_LIMITS.maxFavoriteStorageBytes,
        deletable: true,
        validate: validatePresetFavoriteRecord,
    }),
    Object.freeze({
        id: 'preset-switch-plans',
        schemaVersion: 1,
        maxBytes: PRESET_WORKBENCH_LIMITS.maxSwitchPlanRecordBytes,
        maxRecords: PRESET_WORKBENCH_LIMITS.maxSwitchPlanRecords,
        maxStorageBytes: PRESET_WORKBENCH_LIMITS.maxSwitchPlanStorageBytes,
        deletable: true,
        validate: validatePresetSwitchPlanRecord,
    }),
]);
