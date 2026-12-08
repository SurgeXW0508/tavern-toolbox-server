import { MediaStore } from './store.js';
import { MediaFailure, validateImage, MEDIA_IMAGE_MIME_TYPES } from './validation.js';

export { MediaFailure } from './validation.js';

export function createMedia(config, network) {
    const policy = config.policy.media;
    const stores = new Map();
    let sharp, DatabaseSync, initializationError = null, imports = 0, stopped = false;
    const failures = new Map();

    async function store(context) {
        if (stopped || !sharp || !DatabaseSync) throw new MediaFailure(initializationError || 'MEDIA_UNAVAILABLE');
        if (!context?.userRoot) throw new MediaFailure('MEDIA_UNAVAILABLE');
        const key = context.userRoot;
        if (!stores.has(key)) {
            const pending = (async () => {
                const instance = new MediaStore(key, policy, DatabaseSync);
                await instance.initialize();
                return instance;
            })();
            stores.set(key, pending);
        }
        try { const result = await stores.get(key); failures.delete(key); return result; }
        catch (error) {
            stores.delete(key); failures.set(key, error instanceof MediaFailure ? error.code : 'MEDIA_STORE_UNAVAILABLE');
            throw error;
        }
    }

    function reserveImport() {
        if (imports >= policy.maxConcurrentImports) throw new MediaFailure('RESOURCE_BUSY');
        imports++;
        let released = false;
        return () => { if (!released) { released = true; imports--; } };
    }

    async function importBytes(context, bytes, declared, reserved = false) {
        const release = reserved ? () => {} : reserveImport();
        try {
            const target = await store(context);
            const validated = await validateImage(bytes, declared, policy, sharp);
            return await target.import(bytes, validated);
        } finally { release(); }
    }

    const definition = { id: 'media', version: '0.1.0', dependsOn: ['core'],
        capabilities: [{ id: 'media.assets', contract: { major: 1, minMinor: 0, maxMinor: 0 },
            operations: ['localImport', 'remoteImport', 'metadata', 'presentation', 'read', 'delete', 'storage',
                'rebuildThumbnail', 'cleanupTechnicalGarbage'].map(id => ({ id, available: true })),
            operationAvailability: () => {
                const mutations = config.policy.core.allowedOrigins.length > 0;
                const networkState = network.definition.health().state;
                const networkAvailable = networkState === 'ready' || networkState === 'degraded';
                return { localImport: { available: mutations, reasonCode: 'ORIGIN_POLICY_MISSING' },
                    remoteImport: { available: mutations && networkAvailable,
                        reasonCode: !networkAvailable ? 'NETWORK_UNAVAILABLE' : 'ORIGIN_POLICY_MISSING' },
                    delete: { available: mutations, reasonCode: 'ORIGIN_POLICY_MISSING' },
                    rebuildThumbnail: { available: mutations, reasonCode: 'ORIGIN_POLICY_MISSING' },
                    cleanupTechnicalGarbage: { available: mutations, reasonCode: 'ORIGIN_POLICY_MISSING' } };
            },
            limits: { maxBytes: policy.maxBytes, quotaBytes: policy.quotaBytes, maxDimension: policy.maxDimension,
                maxPixels: policy.maxPixels, maxFrames: policy.maxFrames, maxFramePixels: policy.maxFramePixels,
                maxConcurrentImports: policy.maxConcurrentImports, maxPresentationAssets:48 },
            constraints: { profiles: ['image'], mimeTypes: MEDIA_IMAGE_MIME_TYPES,
                supportedAnimation: ['gif'], storage: 'sqlite-filesystem', refProvider: 'server' } }],
        initialize: async () => {
            if (config.policy.mediaError) { initializationError = config.policy.mediaError; throw new Error(initializationError); }
            try {
                // Media stays unavailable on an older runtime, while Core and Network remain usable.
                const [major, minor] = process.versions.node.split('.').map(Number);
                if (major < 22 || major === 22 && minor < 13) throw new Error('RUNTIME_UNSUPPORTED');
                ({ DatabaseSync } = await import('node:sqlite'));
                ({ default: sharp } = await import('sharp'));
                sharp.cache(false);
                sharp.concurrency(1);
            } catch { initializationError = 'MEDIA_RUNTIME_UNAVAILABLE'; throw new Error(initializationError); }
        },
        health: async context => {
            if (initializationError) return { state: 'unavailable', reasonCode: initializationError };
            try { await store(context); return { state: 'ready', reasonCode: null }; }
            catch { return { state: 'unavailable', reasonCode: failures.get(context?.userRoot) || 'MEDIA_STORE_UNAVAILABLE' }; }
        },
        shutdown: async () => {
            stopped = true;
            for (const promise of stores.values()) { try { (await promise).close(); } catch {} }
            stores.clear();
        },
    };

    return { definition, importBytes, reserveImport,
        remoteImport: async (context, url, signal) => {
            const release = reserveImport();
            try {
                const state = network.definition.health().state;
                if (state !== 'ready' && state !== 'degraded') throw new MediaFailure('NETWORK_UNAVAILABLE');
                const result = await network.fetchImage(url, context.contextId, signal, MEDIA_IMAGE_MIME_TYPES);
                return await importBytes(context, result.body, result.mime, true);
            } finally { release(); }
        },
        catalog: async context => (await store(context)).catalog(),
        catalogIds: async context => (await store(context)).catalogIds(),
        browse: async (context, query) => (await store(context)).browse(query),
        health: async (context, id) => (await store(context)).health(id),
        metadata: async (context, id) => (await store(context)).metadata(id),
        presentation: async (context, ids) => (await store(context)).presentation(ids),
        read: async (context, id, derived) => (await store(context)).read(id, derived),
        delete: async (context, id) => (await store(context)).delete(id),
        storage: async context => (await store(context)).usage(),
        rebuild: async (context, id) => (await store(context)).rebuild(id, sharp),
        cleanup: async context => (await store(context)).cleanupTechnicalGarbage(),
    };
}
