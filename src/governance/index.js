import { MediaFailure } from '../media/validation.js';
const fail = code => { throw new MediaFailure(code); };
const ID = /^[0-9a-f-]{36}$/i;
const states = ['active', 'detached', 'unreferenced', 'unknown'];
function page(query) {
    const offset = Number(query.offset ?? 0), limit = Number(query.limit ?? 24);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 48
        || typeof (query.search ?? '') !== 'string' || (query.search || '').length > 160
        || ['consumer', 'provider', 'preferConsumer'].some(key => typeof (query[key] ?? '') !== 'string' || (query[key] || '').length > 160)
        || query.state && !states.includes(query.state)
        || query.kind && query.kind !== 'image'
        || query.sort && !['newest', 'oldest', 'largest', 'smallest', 'recent'].includes(query.sort)
        || query.animated && query.animated !== 'true'
        || query.broken && query.broken !== 'true') fail('INVALID_REQUEST');
    return { offset, limit, search: (query.search || '').toLocaleLowerCase() };
}
function slice(items, bounds) {
    return { items: items.slice(bounds.offset, bounds.offset + bounds.limit), total: items.length,
        offset: bounds.offset, limit: bounds.limit, hasMore: bounds.offset + bounds.limit < items.length };
}
function stateOf(references, complete) {
    if (references.some(ref => ref.lifecycle === 'active')) return 'active';
    if (references.some(ref => ref.lifecycle === 'detached')) return 'detached';
    return complete ? 'unreferenced' : 'unknown';
}
function normalizeTimestamp(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = Date.parse(value);
        return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
    }
    return null;
}
function referenceSummary(references) {
    const primary = references.find(ref => ref.lifecycle === 'active') || references[0] || null;
    let maxMs = -1;
    let lastReferencedAt = null;
    for (const ref of references) {
        if (!ref.referencedAt) continue;
        const ms = Date.parse(ref.referencedAt);
        if (!Number.isNaN(ms) && ms > maxMs) {
            maxMs = ms;
            lastReferencedAt = ref.referencedAt;
        }
    }
    return {
        primaryReference: primary ? {
            consumerLabel: primary.consumerLabel,
            groupLabel: primary.groupLabel,
            label: primary.label,
        } : null,
        lastReferencedAt,
    };
}
// Browse/count only: retain empty recovery records and the full analysis used by mutations.
const browsableGroup = group => group.lifecycle !== 'active' || group.referenceCount > 0;

export function createGovernance(media, coordinate, { mutations = true } = {}) {
    const providers = new Map();
    function register(provider) {
        if (!provider?.id || providers.has(provider.id) || typeof provider.enumerate !== 'function')
            throw new Error('INVALID_REFERENCE_PROVIDER');
        providers.set(provider.id, provider);
    }
    async function analysis(context) {
        const health = [], groups = [], references = [];
        for (const provider of providers.values()) {
            try {
                let timer;
                const result = await Promise.race([Promise.resolve().then(() => provider.enumerate(context)),
                    new Promise((_, reject) => { timer = setTimeout(() => reject(new MediaFailure('REFERENCE_ANALYSIS_INCOMPLETE')), 10000); })])
                    .finally(() => clearTimeout(timer));
                if (!Array.isArray(result)) fail('REFERENCE_ANALYSIS_INCOMPLETE');
                // Providers own their schemas; this boundary validates the common contract.
                for (const group of result) {
                    if (typeof group.id !== 'string' || !group.id || typeof group.label !== 'string'
                        || !['active', 'detached'].includes(group.lifecycle) || !Number.isSafeInteger(group.revision)
                        || !Array.isArray(group.references) || group.references.some(ref => typeof ref.id !== 'string'
                            || ref.mediaRef?.provider !== 'server' || !ID.test(ref.mediaRef.assetId)))
                        fail('REFERENCE_ANALYSIS_INCOMPLETE');
                }
                for (const group of result) {
                    const groupReferencedAt = normalizeTimestamp(group.referencedAt ?? group.updatedAt ?? null);
                    const common = { id: group.id, label: group.label, lifecycle: group.lifecycle, revision: group.revision,
                        description: group.description || '', detachedAt: group.detachedAt || null, hostId: group.hostId || null,
                        actions: group.actions || [], references: group.references.map(ref => ({ id: ref.id, label: ref.label || '媒体关联', mediaRef: ref.mediaRef, actions: ref.actions || [], referencedAt: normalizeTimestamp(ref.referencedAt ?? null) || groupReferencedAt })),
                        providerId: provider.id, consumer: provider.consumer,
                        consumerLabel: provider.label, referenceCount: group.references.length };
                    groups.push(common);
                    references.push(...common.references.map(ref => ({ ...ref, providerId: provider.id,
                        groupId: group.id, groupLabel: group.label, consumer: provider.consumer,
                        consumerLabel: provider.label, lifecycle: group.lifecycle, revision: group.revision, hostId: group.hostId || null })));
                }
                health.push({ id: provider.id, consumer: provider.consumer, label: provider.label, state: 'complete' });
            } catch { health.push({ id: provider.id, consumer: provider.consumer, label: provider.label, state: 'unavailable' }); }
        }
        const complete = providers.size > 0 && health.every(item => item.state === 'complete');
        return { complete, providers: health, groups, references };
    }
    async function catalog(context, { includeStorage = false } = {}) {
        const [assets, refs, storage] = await Promise.all([media.catalog(context), analysis(context), includeStorage ? media.storage(context) : null]);
        const byAsset = new Map();
        for (const ref of refs.references) {
            const list = byAsset.get(ref.mediaRef.assetId) || [];
            list.push(ref); byAsset.set(ref.mediaRef.assetId, list);
        }
        const ids = new Set(assets.map(item => item.mediaRef.assetId));
        const broken = refs.references.filter(ref => !ids.has(ref.mediaRef.assetId));
        const items = assets.map(asset => {
            const references = byAsset.get(asset.mediaRef.assetId) || [];
            return { ...asset, referenceState: stateOf(references, refs.complete), referenceCount: references.length,
                consumers: [...new Set(references.map(ref => ref.consumer))], ...referenceSummary(references) };
        });
        return { items, refs, byAsset, ids, broken, storage };
    }
    async function groupInventory(context) {
        const [ids, refs] = await Promise.all([media.catalogIds(context), analysis(context)]);
        return { ids: new Set(ids), refs };
    }
    const api = {
        register, analysis,
        requiresContext: providerId => providers.get(providerId)?.contextBound === true,
        definition: { id: 'governance', version: '0.1.0', dependsOn: ['core', 'media'],
            capabilities: [{ id: 'media.governance', contract: { major: 1, minMinor: 0, maxMinor: 0 },
                operations: ['summary', 'assets', 'groups', 'groupOverview', 'detail', 'group', 'action', 'groupAction', 'deleteBatch'].map(id => ({ id, available: true })),
                operationAvailability: () => ({ action: { available: mutations, reasonCode: 'ORIGIN_POLICY_MISSING' },
                    groupAction: { available: mutations, reasonCode: 'ORIGIN_POLICY_MISSING' },
                    deleteBatch: { available: mutations, reasonCode: 'ORIGIN_POLICY_MISSING' } }),
                limits: { maxPageSize: 48, maxDeleteBatch: 48 }, constraints: { referenceProviders: () => {} } }],
            health: () => ({ state: 'ready' }) },
        async summary(context) {
            const { items, refs, broken, storage } = await catalog(context, { includeStorage: true });
            const free = items.filter(item => item.referenceState === 'unreferenced');
            return { storage, complete: refs.complete, providers: refs.providers, unreferencedCount: free.length,
                unreferencedBytes: free.reduce((sum, item) => sum + item.originalBytes + item.derivedBytes, 0), brokenCount: broken.length };
        },
        async assets(context, query = {}) {
            const bounds = page(query), refs = await analysis(context), byAsset = new Map();
            for (const ref of refs.references) {
                if (!byAsset.has(ref.mediaRef.assetId)) byAsset.set(ref.mediaRef.assetId, []);
                byAsset.get(ref.mediaRef.assetId).push(ref);
            }
            let includeIds = null, excludeIds = [];
            if (query.state) {
                if (['unreferenced', 'unknown'].includes(query.state)) {
                    if (query.state === (refs.complete ? 'unreferenced' : 'unknown')) excludeIds = [...byAsset.keys()];
                    else includeIds = [];
                } else includeIds = [...byAsset].filter(([, rows]) => stateOf(rows, refs.complete) === query.state).map(([id]) => id);
            }
            if (query.consumer) {
                const matching = new Set([...byAsset].filter(([, rows]) => rows.some(ref => ref.consumer === query.consumer)).map(([id]) => id));
                includeIds = includeIds === null ? [...matching] : includeIds.filter(id => matching.has(id));
            }
            const searchIds = bounds.search ? [...byAsset].filter(([, rows]) => rows.some(ref =>
                [ref.groupLabel, ref.consumerLabel].some(value => value.toLocaleLowerCase().includes(bounds.search)))).map(([id]) => id) : [];
            const preferConsumer = query.preferConsumer || '';
            const recentRanks = query.sort === 'recent' ? Object.create(null) : null;
            if (recentRanks) {
                for (const [assetId, rows] of byAsset) {
                    const ts = referenceSummary(rows).lastReferencedAt || '';
                    const preferred = preferConsumer && rows.some(ref => ref.consumer === preferConsumer);
                    if (preferred) recentRanks[assetId] = ts ? `2|${ts}` : '1|';
                    else if (ts) recentRanks[assetId] = `0|${ts}`;
                }
            }
            const result = await media.browse(context, {
                ...bounds,
                sort: query.sort || 'newest',
                includeIds,
                excludeIds,
                searchIds,
                animated: query.animated === 'true',
                recentRanks,
            });
            return { ...result, items: result.items.map(asset => {
                const references = byAsset.get(asset.mediaRef.assetId) || [];
                return { ...asset, referenceState: stateOf(references, refs.complete), referenceCount: references.length,
                    consumers: [...new Set(references.map(ref => ref.consumer))], ...referenceSummary(references) };
            }), complete: refs.complete, providers: refs.providers };
        },
        async groups(context, query = {}) {
            const bounds = page(query), { refs, ids } = await groupInventory(context);
            const groups = refs.groups.filter(browsableGroup).map(({ references, ...group }) => ({ ...group,
                brokenCount: references.filter(ref => !ids.has(ref.mediaRef.assetId)).length }));
            return { ...slice(groups.filter(group => (!query.provider || group.providerId === query.provider) && (!query.consumer || group.consumer === query.consumer)
                && (!query.state || group.lifecycle === query.state)
                && (query.broken !== 'true' || group.brokenCount > 0)
                && (!bounds.search || [group.label, group.consumerLabel].some(value => value.toLocaleLowerCase().includes(bounds.search)))), bounds),
                complete: refs.complete, providers: refs.providers };
        },
        async groupOverview(context, query = {}) {
            const bounds = page(query), previewLimit = Number(query.previewLimit ?? 6);
            if (!Number.isSafeInteger(previewLimit) || previewLimit < 1 || previewLimit > 6 || bounds.offset) fail('INVALID_REQUEST');
            const { refs, ids } = await groupInventory(context);
            const matches = refs.groups.filter(group => browsableGroup(group) && (!query.consumer || group.consumer === query.consumer)
                && (!query.state || group.lifecycle === query.state)
                && (query.broken !== 'true' || group.references.some(ref => !ids.has(ref.mediaRef.assetId)))
                && (!bounds.search || [group.label, group.consumerLabel].some(value => value.toLocaleLowerCase().includes(bounds.search))));
            return { complete: refs.complete, sections: refs.providers.map(provider => {
                const groups = matches.filter(group => group.providerId === provider.id);
                return { ...provider, total: provider.state === 'complete' ? groups.length : null,
                    items: groups.slice(0, previewLimit).map(({ references, ...group }) => ({ ...group,
                        brokenCount: references.filter(ref => !ids.has(ref.mediaRef.assetId)).length })) };
            }) };
        },
        async detail(context, id, query = {}) {
            const bounds = page(query);
            // Detail needs one Asset's metadata. Reference truth is still freshly
            // enumerated across every provider; no browse cache authorizes writes.
            const metadata = await media.metadata(context, id);
            const refs = await analysis(context);
            const references = refs.references.filter(ref => ref.mediaRef.assetId === id);
            const asset = { ...metadata, referenceState: stateOf(references, refs.complete),
                referenceCount: references.length, consumers: [...new Set(references.map(ref => ref.consumer))],
                ...referenceSummary(references) };
            return { asset, health: await media.health(context, id), references: slice(references, bounds), complete: refs.complete };
        },
        async group(context, providerId, groupId, query = {}) {
            return coordinate(context, async () => {
            const bounds = page(query), { refs, ids, items } = await catalog(context);
            const group = refs.groups.find(item => item.providerId === providerId && item.id === groupId);
            if (!group) fail(refs.complete ? 'REFERENCE_NOT_FOUND' : 'REFERENCE_ANALYSIS_INCOMPLETE');
            const { references, ...info } = group;
            const candidates = new Set(references.map(ref => ref.mediaRef.assetId));
            const shared = new Set(refs.references.filter(ref => ref.providerId !== providerId || ref.groupId !== groupId).map(ref => ref.mediaRef.assetId));
            const assets = new Map(items.map(asset => [asset.mediaRef.assetId, asset]));
            return { group: { ...info, brokenCount: references.filter(ref => !ids.has(ref.mediaRef.assetId)).length }, references: slice(references.map(ref => ({ ...ref, broken: !ids.has(ref.mediaRef.assetId), asset: assets.get(ref.mediaRef.assetId) || null })), bounds), complete: refs.complete,
                usage: { assetCount: candidates.size, exclusiveCount: refs.complete ? [...candidates].filter(id => !shared.has(id) && ids.has(id)).length : null,
                    sharedCount: refs.complete ? [...candidates].filter(id => shared.has(id) && ids.has(id)).length : null,
                    missingCount: [...candidates].filter(id => !ids.has(id)).length } };
            });
        },
        async groupAction(context, body) {
            if (!body || Object.keys(body).some(key => !['providerId', 'groupId', 'revision', 'action', 'hostId', 'cleanup'].includes(key))
                || typeof body.providerId !== 'string' || typeof body.groupId !== 'string' || !body.groupId
                || !Number.isSafeInteger(body.revision) || body.revision < 0 || typeof body.cleanup !== 'boolean'
                || !['unlinkGroup', 'forgetGroup'].includes(body.action)) fail('INVALID_REQUEST');
            const provider = providers.get(body.providerId);
            if (!provider?.mutateGroup) fail('REFERENCE_ACTION_UNAVAILABLE');
            // Consumer owns a single CAS commit and returns the exact removed candidates.
            // It acquires the coordinator itself; no recursive lock or partial per-ref loop.
            const removed = await provider.mutateGroup(context, body);
            const assetIds = [...new Set(removed.assetIds)];
            return coordinate(context, async () => {
                const refs = body.cleanup ? await analysis(context) : null, protectedIds = new Set(refs?.references.map(ref => ref.mediaRef.assetId));
                let deletedCount = 0, missingCount = 0, sharedCount = 0, failedCount = 0;
                for (const id of assetIds) {
                    try { await media.metadata(context, id); }
                    catch (error) { if (error instanceof MediaFailure && error.code === 'MEDIA_NOT_FOUND') missingCount++; else failedCount++; continue; }
                    if (!body.cleanup) continue;
                    if (!refs.complete) { failedCount++; continue; }
                    if (protectedIds.has(id)) { sharedCount++; continue; }
                    try { await media.delete(context, id); deletedCount++; }
                    catch (error) { if (error instanceof MediaFailure && error.code === 'MEDIA_NOT_FOUND') missingCount++; else failedCount++; }
                }
                return { revision: removed.revision, unlinkedCount: removed.unlinkedCount, deletedCount,
                    retainedCount: assetIds.length - deletedCount - missingCount, missingCount, sharedCount, failedCount, cleanup: body.cleanup,
                    ...(refs ? { complete: refs.complete } : {}) };
            });
        },
        async action(context, body) {
            if (!body || Object.keys(body).some(key => !['providerId', 'groupId', 'referenceId', 'action', 'revision', 'hostId', 'displayName', 'mediaRef'].includes(key))
                || typeof body.groupId !== 'string' || !Number.isSafeInteger(body.revision) || body.revision < 0) fail('INVALID_REQUEST');
            const provider = providers.get(body.providerId);
            if (!provider?.mutate) fail('REFERENCE_ACTION_UNAVAILABLE');
            // Provider mutations themselves acquire the coordinator; avoid recursive locking.
            const result = await provider.mutate(context, body);
            return { revision: result.revision };
        },
        async delete(context, id) {
            return coordinate(context, async () => {
                await media.metadata(context, id);
                const refs = await analysis(context);
                if (!refs.complete) fail('REFERENCE_ANALYSIS_INCOMPLETE');
                if (refs.references.some(ref => ref.mediaRef.assetId === id)) fail('MEDIA_REFERENCED');
                return media.delete(context, id);
            });
        },
        async deleteBatch(context, assetIds) {
            if (!Array.isArray(assetIds) || !assetIds.length || assetIds.length > 48
                || new Set(assetIds).size !== assetIds.length || assetIds.some(id => !ID.test(id))) fail('INVALID_REQUEST');
            return coordinate(context, async () => {
                // No Consumer can introduce a reference between this fresh scan
                // and the final item. Re-entering api.delete would deadlock.
                const refs = await analysis(context);
                const protectedIds = new Set(refs.references.map(ref => ref.mediaRef.assetId));
                const items = [];
                for (const assetId of assetIds) {
                    try {
                        await media.metadata(context, assetId);
                        if (!refs.complete) fail('REFERENCE_ANALYSIS_INCOMPLETE');
                        if (protectedIds.has(assetId)) fail('MEDIA_REFERENCED');
                        await media.delete(context, assetId);
                        items.push({ assetId, deleted: true });
                    } catch (error) {
                        items.push({ assetId, deleted: false, code: error instanceof MediaFailure ? error.code : 'MEDIA_UNAVAILABLE' });
                    }
                }
                return { items, deletedCount: items.filter(item => item.deleted).length, retainedCount: items.filter(item => !item.deleted).length };
            });
        },
    };
    api.definition.capabilities[0].constraints = {
        referenceAnalysis: 'consumer-providers',
        deletion: 'reference-aware',
        automaticGc: false,
        primaryReference: true,
        lastReferencedAt: true,
        animatedFilter: true,
        recentSort: true,
    };
    return api;
}
