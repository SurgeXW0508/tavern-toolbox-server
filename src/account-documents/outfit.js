import { DocumentFailure } from './validation.js';
import { RecordFailure } from '../account-records/validation.js';

export const OUTFIT_LIMITS = Object.freeze({ maxPromptChars: 8000, maxPresetBytes: 96 * 1024,
    maxPresets: 128, maxDocumentBytes: 1024 * 1024 });
export const OUTFIT_BINDINGS_LIMITS = Object.freeze({ maxBindings: 500, maxDocumentBytes: 64 * 1024 });
export const OUTFIT_CHAT_WEAR_LIMITS = Object.freeze({
    maxEntries: 200,
    maxComponentsPerEntry: 200,
    maxIdsPerList: 500,
    maxBytes: 256 * 1024,
    maxRecords: 10000,
    maxStorageBytes: 64 * 1024 * 1024,
});
const builtins = new Set(['balanced', 'first-reveal', 'subtle', 'state-first']);
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const keys = (v, expected) => plain(v) && Object.keys(v).sort().join(',') === expected.split(',').sort().join(',');
const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && v === v.trim();
const id = v => text(v, 100) && /^[a-zA-Z0-9:_-]+$/.test(v);
const outfitId = v => typeof v === 'string' && v.length > 0 && v.length <= 128 && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(v);
const noCtrl = v => typeof v === 'string' && !/[\u0000-\u001f\u007f]/.test(v);
const timestamp = v => text(v, 64) && noCtrl(v);
const identityText = v => typeof v === 'string' && v.length > 0 && v.length <= 512 && v.trim().length > 0 && noCtrl(v);
const bindingHostKey = v => {
    if (!text(v, 528) || !noCtrl(v)) return false;
    const colon = v.indexOf(':');
    if (colon <= 0) return false;
    const prefix = v.slice(0, colon), value = v.slice(colon + 1);
    return (prefix === 'character' || prefix === 'persona') && value.trim().length > 0;
};

// This consumer owns payload semantics. The public store never understands prompts.
export function validateOutfitSettings(p) {
    const invalid = () => { throw new DocumentFailure('DOCUMENT_INVALID'); };
    if (!keys(p, 'settingsVersion,injectionEnabled,injectionPosition,activeNarrativePresetId,customNarrativePresets')
        || p.settingsVersion !== 5 || typeof p.injectionEnabled !== 'boolean'
        || !['compatibility', 'balanced', 'constraint'].includes(p.injectionPosition)
        || !id(p.activeNarrativePresetId) || !Array.isArray(p.customNarrativePresets)
        || p.customNarrativePresets.length > OUTFIT_LIMITS.maxPresets) invalid();
    const ids = new Set(builtins);
    for (const preset of p.customNarrativePresets) {
        if (!keys(preset, 'id,name,protocols,builtin') || !id(preset.id) || ids.has(preset.id)
            || !text(preset.name, 80) || preset.builtin !== false || !keys(preset.protocols, 'fixed,scene,mixed')
            || !['fixed', 'scene', 'mixed'].every(mode => text(preset.protocols[mode], OUTFIT_LIMITS.maxPromptChars))
            || Buffer.byteLength(JSON.stringify(preset)) > OUTFIT_LIMITS.maxPresetBytes) invalid();
        ids.add(preset.id);
    }
    // An obsolete active ID is retained on the wire; frontend owns builtin fallback.
    return p;
}

export const outfitSettingsConsumer = Object.freeze({ id: 'outfit-settings', schemaVersion: 1,
    maxBytes: OUTFIT_LIMITS.maxDocumentBytes, limits: OUTFIT_LIMITS, validate: validateOutfitSettings });

// Explicit host character/persona -> personId bindings shared across devices.
// Soft reference: deleting a person does not invalidate existing bindings.
export function validateOutfitBindings(p) {
    const invalid = () => { throw new DocumentFailure('DOCUMENT_INVALID'); };
    if (!keys(p, 'schemaVersion,bindings,updatedAt') || p.schemaVersion !== 1
        || !Array.isArray(p.bindings) || p.bindings.length > OUTFIT_BINDINGS_LIMITS.maxBindings
        || !timestamp(p.updatedAt)) invalid();
    const seen = new Set();
    for (const entry of p.bindings) {
        if (!keys(entry, 'hostKey,personId,updatedAt') || !bindingHostKey(entry.hostKey)
            || seen.has(entry.hostKey) || !outfitId(entry.personId) || !timestamp(entry.updatedAt)) invalid();
        seen.add(entry.hostKey);
    }
    return p;
}

export const outfitBindingsConsumer = Object.freeze({ id: 'outfit-bindings', schemaVersion: 1,
    maxBytes: OUTFIT_BINDINGS_LIMITS.maxDocumentBytes, limits: OUTFIT_BINDINGS_LIMITS, validate: validateOutfitBindings });

function validateIdList(arr, invalid) {
    if (!Array.isArray(arr) || arr.length > OUTFIT_CHAT_WEAR_LIMITS.maxIdsPerList) invalid();
    const seen = new Set();
    for (const value of arr) {
        if (!outfitId(value) || seen.has(value)) invalid();
        seen.add(value);
    }
    return seen;
}

// Per-chat wear state record. Validates structure and soft-reference formats only;
// cross-store reference status (deleted/owner-changed/scope-hidden) is graded on read.
export function validateOutfitChatWear(p) {
    const invalid = () => { throw new RecordFailure('RECORD_INVALID'); };
    if (!keys(p, 'schemaVersion,identity,paused,entries,updatedAt') || p.schemaVersion !== 1
        || !keys(p.identity, 'kind,owner,chat')
        || !['character', 'group'].includes(p.identity.kind)
        || !identityText(p.identity.owner) || !identityText(p.identity.chat)
        || typeof p.paused !== 'boolean'
        || !Array.isArray(p.entries) || p.entries.length > OUTFIT_CHAT_WEAR_LIMITS.maxEntries
        || !timestamp(p.updatedAt)) invalid();
    const seenPersons = new Set();
    for (const entry of p.entries) {
        if (!keys(entry, 'personId,mode,lifecycle,onceToken,consumedOnceToken,outfitComponents,wardrobeIds,sceneOutfitIds,extraItemIds,removedItemIds,perspectiveRole,updatedAt')
            || !outfitId(entry.personId) || seenPersons.has(entry.personId)
            || !['fixed', 'scene'].includes(entry.mode)
            || !['persistent', 'once', 'paused'].includes(entry.lifecycle)
            || typeof entry.onceToken !== 'string' || typeof entry.consumedOnceToken !== 'string'
            || (entry.onceToken !== '' && !outfitId(entry.onceToken))
            || (entry.consumedOnceToken !== '' && !outfitId(entry.consumedOnceToken))
            || (entry.lifecycle === 'once' && entry.onceToken === '')
            || !Array.isArray(entry.outfitComponents)
            || entry.outfitComponents.length > OUTFIT_CHAT_WEAR_LIMITS.maxComponentsPerEntry
            || !['ordinary', 'player-protagonist'].includes(entry.perspectiveRole)
            || !timestamp(entry.updatedAt)) invalid();
        seenPersons.add(entry.personId);
        const seenOutfits = new Set();
        for (const component of entry.outfitComponents) {
            if (!keys(component, 'outfitId,kitId') || !outfitId(component.outfitId)
                || seenOutfits.has(component.outfitId)
                || typeof component.kitId !== 'string'
                || (component.kitId !== '' && !outfitId(component.kitId))) invalid();
            seenOutfits.add(component.outfitId);
        }
        validateIdList(entry.wardrobeIds, invalid);
        validateIdList(entry.sceneOutfitIds, invalid);
        const extra = validateIdList(entry.extraItemIds, invalid);
        const removed = validateIdList(entry.removedItemIds, invalid);
        for (const itemId of extra) if (removed.has(itemId)) invalid();
    }
    return p;
}

export const outfitChatWearConsumer = Object.freeze({
    id: 'outfit-chat-wear',
    schemaVersion: 1,
    maxBytes: OUTFIT_CHAT_WEAR_LIMITS.maxBytes,
    maxRecords: OUTFIT_CHAT_WEAR_LIMITS.maxRecords,
    maxStorageBytes: OUTFIT_CHAT_WEAR_LIMITS.maxStorageBytes,
    deletable: false,
    validate: validateOutfitChatWear,
});

export const outfitRecordConsumers = Object.freeze([outfitChatWearConsumer]);
