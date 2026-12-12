import { recordConsumers } from './account-consumers.js';
import { attachNetworkRoutes } from './network/routes.js';
import { attachMediaRoutes } from './media/routes.js';
import { attachBusinessRoutes } from './business/routes.js';
import { attachLocalizationRoutes } from './localization/routes.js';
import { attachGovernanceRoutes } from './governance/routes.js';
import { createAiConnections } from './ai-connections/store.js';
import { createAccountDocuments } from './account-documents/store.js';
import { attachAccountDocumentRoutes } from './account-documents/routes.js';
import { createAccountRecords } from './account-records/store.js';
import { createGenesisMediaProjection, GENESIS_MEDIA_CONTEXT } from './genesis/media-references.js';
import { attachAccountRecordRoutes } from './account-records/routes.js';
import { attachAiConnectionRoutes } from './ai-connections/routes.js';
import { createOutfitVideo } from './outfit-video/index.js';
import { attachOutfitVideoRoutes } from './outfit-video/routes.js';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadPolicy, policyRevision } from './config.js';
import { CapabilityRegistry } from './registry.js';
import { userContext, mutationGate, setPrivateHeaders } from './security.js';
import { createNetwork } from './network/index.js';
import { createNetworkPolicy } from './network/policy.js';
import { createAudio } from './network/audio.js';
import { attachAudioRoutes } from './network/audio-routes.js';
import { createAudioRoutingPreferences } from './preferences/audio-routing.js';
import { attachAudioRoutingPreferenceRoutes } from './preferences/audio-routing-routes.js';
import { createAudioLibrary } from './audio-library/store.js';
import { attachAudioLibraryRoutes } from './audio-library/routes.js';
import { createWorldbook } from './worldbook/index.js';
import { attachWorldbookRoutes } from './worldbook/routes.js';
import { createAudioSources } from './audio-sources/store.js';
import { attachAudioSourceRoutes } from './audio-sources/routes.js';
import { createMedia } from './media/index.js';
import { createBusiness } from './business/index.js';
import { createLocalization } from './localization/index.js';
import { createReferenceCoordinator } from './governance/coordination.js';
import { createVideo } from './video/index.js';
import { attachVideoRoutes } from './video/routes.js';
import { createGovernance } from './governance/index.js';

export const PRODUCT = 'tavern-toolbox-server';
export const SERVER_VERSION = createRequire(import.meta.url)('../package.json').version;
const PROTOCOL = Object.freeze({ major: 1, minor: 0 });
const RANGES = Object.freeze([{ major: 1, minMinor: 0, maxMinor: 0 }]);
const MAX_MODULES = 64;

function meta(requestId, protocol = null) {
    return { requestId, serverTime: new Date().toISOString(), ...(protocol ? { protocol: PROTOCOL } : {}) };
}

function send(res, status, data, requestId, protocol, budget, privateResponse = false) {
    setPrivateHeaders(res);
    if (privateResponse) res.setHeader('Cache-Control', 'private, no-store');
    const payload = JSON.stringify({ ok: status < 400, ...(status < 400 ? { data } : { error: data }), meta: meta(requestId, protocol) });
    if (Buffer.byteLength(payload) > budget) {
        const fallback = JSON.stringify({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: '状态快照超出服务器上限',
            details: {}, retryable: false, outcome: 'notApplicable' }, meta: meta(requestId, protocol) });
        return res.status(503).type('json').send(fallback);
    }
    return res.status(status).type('json').send(payload);
}

function failure(code, message, outcome = 'notApplicable') {
    return { code, message, details: {}, retryable: false, outcome };
}

// Repair information is a hostname only, never a URL or upstream error object.
function networkFailureDetails(error) {
    const host = error?.details?.hostname;
    return error?.code === 'TARGET_NOT_ALLOWED' && typeof host === 'string' && host.length <= 253
        && /^[a-z0-9.-]+$/.test(host) ? { hostname: host } : {};
}

export async function createCore({ policyOptions, registerModules, networkOptions, audioOptions, accountRecordsOptions, logger = console, now = () => Date.now() } = {}) {
    const config = await loadPolicy(policyOptions);
    const registry = new CapabilityRegistry();
    const bootId = randomUUID();
    const secret = randomBytes(32);
    registry.register({ id: 'core', version: SERVER_VERSION, dependsOn: [],
        capabilities: [{ id: 'core.status', contract: { major: 1, minMinor: 0, maxMinor: 0 },
            operations: [{ id: 'read', available: true }], limits: { maxStatusResponseBytes: config.policy.core.maxStatusResponseBytes }, constraints: {} }],
        health: () => config.error ? { state: 'degraded', reasonCode: config.error } : { state: 'ready', reasonCode: null },
    });
    const network = createNetwork(config, networkOptions);
    const networkPolicy = createNetworkPolicy(config, network);
    network.definition.capabilities.push(networkPolicy.capability);
    registry.register(network.definition);
    const audio = createAudio(config, audioOptions);
    registry.register(audio.definition);
    const aiConnections = createAiConnections(config);
    registry.register(aiConnections.definition);
    const documents = createAccountDocuments(config);
    registry.register(documents.definition);
    const media = createMedia(config, network);
    if (!accountRecordsOptions) media.definition.capabilities[0].constraints.genesisContext = GENESIS_MEDIA_CONTEXT;
    const coordinate = createReferenceCoordinator();
    // Production Consumers are registered here. Tests may inject a registry.
    const records = createAccountRecords(config, accountRecordsOptions || {
        now,
        projection: createGenesisMediaProjection(media, coordinate),
        consumers: recordConsumers,
    });
    registry.register(records.definition);
    const preferences = createAudioRoutingPreferences(config);
    registry.register(preferences.definition);
    const audioSources = createAudioSources(config, audio, { managedAssets: true });
    registry.register(audioSources.definition);
    registry.register(audioSources.assets.definition);
    const audioLibrary = createAudioLibrary(config, audioSources.assets);
    registry.register(audioLibrary.definition);
    const video = createVideo(config, { now, media, coordinate });
    const worldbook = createWorldbook(config, { now, media, video, coordinate });
    registry.register(worldbook.definition);
    registry.register(media.definition);
    registry.register(worldbook.mediaDefinition);
    const business = createBusiness(config, media, coordinate);
    registry.register(business.definition);
    const outfitVideo = createOutfitVideo(config, { business, video, coordinate, now });
    business.outfitAssetLifecycle = outfitVideo.assetLifecycle;
    registry.register(outfitVideo.definition);
    video.registerReferenceProvider(outfitVideo.referenceProvider);
    const localization = createLocalization(media, coordinate);
    registry.register(localization.definition);
    const governance = createGovernance(media, coordinate, { mutations: config.policy.core.allowedOrigins.length > 0 });
    governance.register(localization.referenceProvider);
    governance.register(business.referenceProvider);
    governance.register(worldbook.referenceProvider);
    if (!accountRecordsOptions) governance.register({
        id: 'genesis', consumer: 'genesis', label: '创世工坊', enumerate: records.projectedReferences,
    });
    registry.register(governance.definition);
    registry.register(video.definition);
    registry.register(worldbook.videoDefinition);
    video.registerReferenceProvider(worldbook.videoReferenceProvider);
    governance.register(video.posterReferenceProvider);
    try {
        registerModules?.(registry);
        await registry.initialize();
    } catch (error) {
        await registry.shutdown();
        throw error;
    }
    let stopped = false;

    async function status(context) {
        const policyRev = policyRevision(config);
        const snapshot = await registry.snapshot(context);
        if (snapshot.modules.length > MAX_MODULES) throw new Error('STATUS_TOO_LARGE');
        const core = snapshot.modules.find(module => module.id === 'core');
        const statusRevision = createHash('sha256').update(JSON.stringify([snapshot.modules, snapshot.capabilities, policyRev])).digest('hex').slice(0, 16);
        return { product: PRODUCT, serverVersion: SERVER_VERSION, bootId, contextId: context.contextId,
            statusRevision, policyRevision: policyRev, observedAt: new Date().toISOString(), core,
            modules: snapshot.modules, capabilities: snapshot.capabilities,
            effectivePolicy: { source: config.source, maxStatusResponseBytes: config.policy.core.maxStatusResponseBytes,
                unsafeRequestsEnabled: config.policy.network.enabled === true && !config.policy.networkError
                    && config.policy.core.allowedOrigins.length > 0 } };
    }

    function attach(router) {
        router.use((req, res, next) => {
            const requestId = randomUUID();
            const context = userContext(req, secret);
            res.locals.ttbRequest = { requestId, context, start: now() };
            if (!context) return send(res, 403, failure('AUTH_REQUIRED', '当前 SillyTavern 用户身份不可用'), requestId, false, 4096);
            if (stopped) return send(res, 503, { ...failure('CAPABILITY_UNAVAILABLE', '插件正在退出'),
                details: { product: PRODUCT, discoveryVersion: 1, serverVersion: SERVER_VERSION } }, requestId, false, 4096);
            next();
        });

        const route = (protocol, handler) => async (req, res) => {
            const { requestId, context, start } = res.locals.ttbRequest;
            const budget = config.policy.core.maxStatusResponseBytes;
            try {
                if (protocol && req.get('X-TTB-Protocol') !== '1.0') {
                    const supplied = req.get('X-TTB-Protocol');
                    const code = supplied && /^\d+\.\d+$/.test(supplied) ? 'PROTOCOL_INCOMPATIBLE' : 'INVALID_REQUEST';
                    return send(res, code === 'INVALID_REQUEST' ? 400 : 409,
                        failure(code, code === 'INVALID_REQUEST' ? '缺少有效的协议版本' : '不支持请求的协议版本'), requestId, true, budget);
                }
                const data = await handler(context);
                return send(res, 200, data, requestId, protocol, budget);
            } catch {
                logger.error?.({ service: PRODUCT, time: new Date().toISOString(), severity: 'error',
                    requestId, moduleId: 'core', operation: protocol ? 'status' : 'discovery',
                    code: 'INTERNAL_ERROR', outcome: 'notApplicable' });
                return send(res, 500, failure('INTERNAL_ERROR', '状态读取失败'), requestId, protocol, budget);
            } finally {
                logger.info?.({ service: PRODUCT, time: new Date().toISOString(), severity: 'info',
                    requestId, moduleId: 'core', operation: protocol ? 'status' : 'discovery',
                    durationMs: now() - start, code: res.statusCode < 400 ? 'OK' : `HTTP_${res.statusCode}`,
                    outcome: 'notApplicable' });
            }
        };
        router.get('/status', route(false, async () => ({ product: PRODUCT, discoveryVersion: 1,
            serverVersion: SERVER_VERSION, protocols: RANGES, coreState: config.error ? 'degraded' : 'ready' })));
        router.get('/v1/status', route(true, status));
        attachAudioRoutes(router, { audio, registry, config, send, failure, networkFailureDetails, logger, now });
        attachAiConnectionRoutes(router, { aiConnections, registry, config, send, failure });
        attachAccountDocumentRoutes(router, { documents, registry, config, send, failure });
        attachAccountRecordRoutes(router, { records, config, send, failure });
        attachAudioRoutingPreferenceRoutes(router, { preferences, registry, config, send, failure, logger, now });
        attachAudioSourceRoutes(router, { sources: audioSources, registry, config, send, failure, networkFailureDetails, logger, now });
        attachAudioLibraryRoutes(router, { library: audioLibrary, registry, config, send, failure, logger, now });
        attachOutfitVideoRoutes(router, { outfitVideo, registry, config, send, failure, logger, now });
        attachVideoRoutes(router, { video, registry, config, send, failure, logger, now });
        attachWorldbookRoutes(router, { worldbook, registry, config, send, failure, logger, now });
        const http = { config, send, failure, logger, now, product: PRODUCT };
        attachNetworkRoutes(router, { ...http, network, networkPolicy, registry, networkFailureDetails });
        attachMediaRoutes(router, { ...http, media, governance, genesisContext: GENESIS_MEDIA_CONTEXT });
        attachBusinessRoutes(router, { ...http, business, registry });
        attachLocalizationRoutes(router, { ...http, localization, registry, networkFailureDetails });
        attachGovernanceRoutes(router, { ...http, governance });
        router.use((req, res) => {
            const knownPath = req.path === '/status' || req.path === '/v1/status' || req.path === '/v1/network/fetch';
            const { requestId } = res.locals.ttbRequest;
            return send(res, knownPath ? 405 : 404,
                failure(knownPath ? 'METHOD_NOT_ALLOWED' : 'NOT_FOUND', knownPath ? '不支持该请求方法' : '接口不存在'), requestId, false, 4096);
        });
    }

    async function shutdown() {
        stopped = true;
        network.shutdown();
        let timer;
        try {
            await Promise.race([registry.shutdown(), new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
        } finally { clearTimeout(timer); }
    }

    return { attach, shutdown, status, registry, bootId,
        // For future privileged operations; the test fixture verifies fail-closed policy.
        allowMutation: req => Boolean(userContext(req, secret)) && mutationGate(req, config.policy.core.allowedOrigins),
    };
}
