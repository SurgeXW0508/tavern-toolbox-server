import { createHash } from 'node:crypto';
import { fail, integer } from '../account-records/validation.js';
import { DocumentFailure } from '../account-documents/validation.js';

const KiB = 1024;
const MiB = 1024 * KiB;
export const GENESIS_ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const privateKeys = new Set(['apikey', 'authorization', 'credentials', 'password', 'secret', 'accesstoken', 'refreshtoken']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bool = value => typeof value === 'boolean';
const text = (value, max, min = 0) => typeof value === 'string' && value.length <= max && value.length >= min;
const str = max => value => text(value, max);
const title = max => value => text(value, max, 1) && Boolean(value.trim());
const number = (min, max) => value => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const time = number(0, Number.MAX_SAFE_INTEGER);
const oneOf = (...choices) => value => choices.includes(value);
const nullable = check => value => value === null || check(value);
const id = value => text(value, 240, 1) && value.trim() === value
    && !unsafeKeys.has(value) && value !== '.' && value !== '..' && !/[\x00-\x1f\x7f/\\]/u.test(value);
const same = items => new Set(items).size === items.length;
const list = (check, max, min = 0) => value => Array.isArray(value) && value.length <= max
    && value.length >= min && value.every(check);
const entries = (check, max, min = 0) => value => list(check, max, min)(value) && same(value.map(row => row.id));

function shape(value, required, optional = {}) {
    return object(value) && Object.entries(required).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]))
        && Object.entries(value).every(([key, field]) => Object.hasOwn(required, key)
            || (Object.hasOwn(optional, key) && optional[key](field)));
}

function safeExtensionValue(value, depth = 0) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return true;
    if (depth >= 20) return false;
    if (Array.isArray(value)) return value.length <= 4096 && value.every(item => safeExtensionValue(item, depth + 1));
    return object(value) && Object.keys(value).length <= 128 && Object.entries(value).every(([key, item]) => (
        text(key, 240, 1) && !unsafeKeys.has(key) && !privateKeys.has(key.toLowerCase().replace(/[^a-z]/g, ''))
        && safeExtensionValue(item, depth + 1)
    ));
}
const extensions = { extensions: value => object(value) && safeExtensionValue(value) };
const dates = { createdAt: time, updatedAt: time };
const chronological = value => value.updatedAt >= value.createdAt;
const connectionId = nullable(value => typeof value === 'string' && /^cloud:[A-Za-z0-9_-]{1,96}$/.test(value));
const accent = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
const roles = ['system', 'user', 'assistant'];
const runtimeMode = oneOf('inherit', 'profile-app', 'app-only');
const icon = value => ['builtin', 'text', 'emoji'].includes(value?.type)
    && shape(value, { type: oneOf('builtin', 'text', 'emoji'), value: title(value.type === 'builtin' ? 40 : 8) }, extensions);
const carrierSources = oneOf('worldbook', 'persona', 'card-description', 'card-personality', 'card-scenario',
    'card-examples', 'card-first-message', 'story-summary', 'chat-history', 'mvu-state', 'extension-context',
    'genesis-history', 'current-input');

function carrierOptions(value, source) {
    switch (source) {
        case 'worldbook':
            return shape(value, {
                mode: oneOf('off', 'matched', 'active', 'bound', 'selected'),
                selectedBooks: list(id, 4096),
                selectedEntries: list(row => shape(row, {
                    book: id, uid: item => Number.isFinite(item) || id(item), title: str(1024),
                }), 8192),
            }, extensions);
        case 'chat-history':
            return shape(value, { depth: depth => integer(depth, -1) && depth <= 10000, includeHidden: bool }, extensions);
        case 'genesis-history':
            return shape(value, { depth: depth => integer(depth, -1) && depth <= 200 }, extensions);
        case 'extension-context':
            return shape(value, { providerIds: list(id, 512) }, extensions);
        default:
            return shape(value, {}, extensions);
    }
}

function node(value) {
    const common = { id, title: title(80), enabled: bool };
    const optional = { ...extensions, setInstance: group => shape(group, { id, name: title(80) }) };
    if (value?.type === 'text') {
        return shape(value, { ...common, type: oneOf('text'), role: oneOf(...roles), content: str(2 * MiB) }, optional);
    }
    const history = ['chat-history', 'genesis-history'].includes(value?.source);
    return shape(value, {
        ...common, type: oneOf('carrier'), role: oneOf(...roles, ...(history ? ['preserve'] : [])),
        source: carrierSources, options: options => carrierOptions(options, value.source),
    }, optional) && (value.source !== 'current-input' || (value.role === 'user' && value.enabled && !value.setInstance));
}

const imageInput = value => shape(value, { enabled: bool }, extensions);
function app(value) {
    return shape(value, {
        schemaVersion: oneOf(3), id, name: title(60), description: str(240), icon, accent, connectionId, runtimeMode, imageInput,
        generation: data => shape(data, { maxTokens: nullable(number(1, 1000000)), temperature: nullable(number(0, 2)) }, extensions),
        context: data => shape(data, { tokenBudget: number(0, 10000000) }, extensions),
        output: data => shape(data, { mode: oneOf('text', 'markdown', 'card', 'ai-html'), cardTheme: id, experimentalHtml: bool }, extensions)
            && (!data.experimentalHtml || data.mode === 'ai-html'),
        recipe: data => entries(node, 1024, 1)(data) && data.filter(item => item.source === 'current-input').length === 1,
        ...dates,
    }, extensions) && chronological(value);
}

const quickCommands = entries(value => shape(value, {
    id: value => id(value) && value.length <= 90, name: title(60), content: title(8000), favorite: bool,
}), 50);
const profile = value => shape(value, {
    schemaVersion: oneOf(2), id, name: title(60), nodes: entries(item => node(item) && item.source !== 'current-input', 1024), ...dates,
}, extensions) && chronological(value);

function profiles(value) {
    return shape(value, {
        schemaVersion: oneOf(1), activeProfileId: nullable(id), sendMode: oneOf('profile-app', 'app-only'),
        profiles: entries(profile, 30), updatedAt: time,
    }, extensions) && (value.activeProfileId === null
        ? value.sendMode === 'app-only'
        : value.profiles.some(item => item.id === value.activeProfileId));
}

const byId = (check, max) => value => object(value) && Object.keys(value).length <= max
    && Object.entries(value).every(([key, row]) => id(key) && check(row) && row.id === key);
function ordered(order, keys) {
    const known = new Set(keys);
    return order.length === keys.length && known.size === keys.length && same(order) && order.every(key => known.has(key));
}
const nodeItem = value => shape(value, {
    id, node: item => node(item) && item.source !== 'current-input' && item.enabled && !item.setInstance,
    categoryId: oneOfOrId, ...dates,
}) && chronological(value);
function oneOfOrId(value) { return value === '' || id(value); }

function nodeLibrary(value) {
    if (!shape(value, {
        schemaVersion: oneOf(2), order: list(id, 4096), categoryOrder: list(id, 1024),
        categories: byId(row => shape(row, { id, name: title(80) }), 1024),
        items: byId(nodeItem, 4096),
        sets: byId(row => shape(row, { id, name: title(80), categoryId: oneOfOrId, members: list(id, 4096, 1) }), 4096),
    })) return false;
    const library = [...Object.values(value.items), ...Object.values(value.sets)];
    return ordered(value.order, library.map(item => item.id))
        && ordered(value.categoryOrder, Object.keys(value.categories))
        && library.every(item => !item.categoryId || Object.hasOwn(value.categories, item.categoryId))
        && Object.values(value.sets).every(set => same(set.members) && set.members.every(member => Object.hasOwn(value.items, member)));
}

const favoriteSource = value => shape(value, {
    chatKey: nullable(id), appId: nullable(id), appName: str(60), threadId: nullable(id), threadTitle: str(60),
    messageId: nullable(id), versionId: nullable(id),
});
const favoritePresentation = value => shape(value, { icon, accent, cardTheme: id });
const favorite = value => shape(value, {
    id, title: title(80), content: str(512 * KiB), note: str(2000), outputMode: oneOf('text', 'markdown', 'card'),
    source: favoriteSource, presentation: favoritePresentation, ...dates,
}, extensions) && chronological(value);
const appCard = { name: title(60), description: str(240), icon, accent };
const appSummary = value => shape(value, {
    id, ...appCard, runtimeMode, connectionId, imageInput, importBackup: bool, ...dates,
}) && chronological(value);
const templateSummary = value => shape(value, { id, ...appCard, ...dates }) && chronological(value);
const favoriteSummary = value => shape(value, {
    id, title: title(80), preview: str(160), source: favoriteSource, presentation: favoritePresentation, ...dates,
}) && chronological(value);
const catalog = value => shape(value, {
    appSummaries: entries(appSummary, 500),
    templateSummaries: entries(templateSummary, 500),
    favoriteSummaries: entries(favoriteSummary, 2000),
});

const scope = value => value?.kind === 'global'
    ? shape(value, { kind: oneOf('global') })
    : shape(value, { kind: oneOf('character', 'group'), owner: id, chat: id });
export const genesisAssetRecordId = value => digest(value);
function digest(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
export function genesisThreadRecordId(identity, appId, threadId) {
    const parts = [identity.kind, identity.owner ?? null, identity.chat ?? null, appId];
    if (threadId !== undefined) parts.push(threadId);
    return digest(parts);
}

export const GENESIS_THREADS = 'genesis-threads';
const appConsumer = 'genesis-apps';
const indexConsumer = 'genesis-thread-index';
export const MAX_THREAD_ATTACHMENTS = 256;
const mediaRef = value => shape(value, {
    provider: oneOf('server'), assetId: field => typeof field === 'string' && GENESIS_ASSET_ID.test(field),
});
const attachment = value => shape(value, {
    id, name: title(180), mediaRef, type: oneOf('image/jpeg', 'image/png', 'image/webp', 'image/gif'),
    size: value => integer(value, 1), width: value => integer(value, 1), height: value => integer(value, 1), createdAt: time,
});
const version = value => shape(value, {
    id, content: str(2 * MiB), source: oneOf('generation', 'edit', 'import'), createdAt: time,
}, extensions);
const message = value => shape(value, {
    id, role: oneOf(...roles), attachments: entries(attachment, MAX_THREAD_ATTACHMENTS),
    versions: entries(version, 2048, 1), activeVersionId: id, favoriteSource: nullable(favoriteSource), ...dates,
}, extensions) && chronological(value) && value.versions.some(item => item.id === value.activeVersionId);
const thread = value => shape(value, {
    id, title: title(60), autoTitle: bool, messages: entries(message, 4096), ...dates,
}) && chronological(value) && value.messages.reduce((total, item) => total + item.attachments.length, 0) <= MAX_THREAD_ATTACHMENTS;
const threadSummary = value => shape(value, {
    id, title: title(60), messageCount: value => integer(value) && value <= 4096, ...dates,
}) && chronological(value);

function verifyThreadTarget(value, target, threadId) {
    if (genesisThreadRecordId(value.scope, value.appId, threadId) !== target.recordId) fail('RECORD_TRANSITION_INVALID');
    const appRecord = target.readRecord(genesisAssetRecordId(value.appId), appConsumer);
    if (appRecord?.app?.id !== value.appId) fail('RECORD_TRANSITION_INVALID');
}

function indexTransition(previous, value, target) {
    verifyThreadTarget(value, target);
    const saved = new Set(previous?.threads.map(item => item.id));
    for (const item of value.threads) {
        if (saved.has(item.id)) continue;
        const key = genesisThreadRecordId(value.scope, value.appId, item.id);
        const detail = target.readRecord(key, GENESIS_THREADS);
        if (detail?.thread?.id !== item.id || detail.appId !== value.appId
            || genesisThreadRecordId(detail.scope, detail.appId, detail.thread.id) !== key) fail('RECORD_TRANSITION_INVALID');
    }
    return true;
}

const document = (id, maxBytes, check) => ({
    id, schemaVersion: 1, maxBytes,
    validate(value) {
        if (!check(value)) throw new DocumentFailure('DOCUMENT_INVALID');
        return value;
    },
});
const record = (id, maxBytes, maxRecords, maxStorageBytes, validate, transition, beforeDelete) => ({
    id, schemaVersion: 1, maxBytes, maxRecords, maxStorageBytes, validate, transition, beforeDelete, deletable: true,
});
const verifyAssetTarget = select => (_previous, payload, target) => genesisAssetRecordId(select(payload)) === target.recordId;

export const genesisDocumentConsumers = [
    document('genesis-runtime-profiles', MiB, profiles),
    document('genesis-node-library', 2 * MiB, nodeLibrary),
    document('genesis-catalog', MiB, catalog),
];

export const genesisRecordConsumers = [
    record(appConsumer, 512 * KiB, 500, 64 * MiB, value => shape(value, { app, quickCommands }), verifyAssetTarget(value => value.app.id)),
    record('genesis-templates', 512 * KiB, 500, 64 * MiB, value => shape(value, {
        id, app: value => app(value) && value.connectionId === null, ...dates,
    }, { quickCommands }) && chronological(value), verifyAssetTarget(value => value.id)),
    record('genesis-favorites', 512 * KiB, 2000, 128 * MiB, favorite, verifyAssetTarget(value => value.id)),
    record(indexConsumer, 64 * KiB, 5000, 64 * MiB, value => shape(value, {
        scope, appId: id, threads: entries(threadSummary, 50),
    }), indexTransition),
    record(GENESIS_THREADS, 2 * MiB, 15000, 256 * MiB, value => shape(value, { scope, appId: id, thread }),
        (_previous, value, target) => {
            verifyThreadTarget(value, target, value.thread.id);
            return true;
        }, (previous, target) => {
            const key = genesisThreadRecordId(previous.scope, previous.appId);
            const index = target.readRecord(key, indexConsumer);
            return !index?.threads.some(item => item.id === previous.thread.id);
        }),
];
