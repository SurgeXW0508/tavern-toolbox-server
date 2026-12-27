import { validateVideo, VIDEO_DEFAULTS } from './video/policy.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalHost } from './network/destination.js';

export const DEFAULT_POLICY = Object.freeze({
    schemaVersion: 1,
    core: Object.freeze({ maxStatusResponseBytes: 256 * 1024, allowedOrigins: Object.freeze([]) }),
    network: Object.freeze({ enabled: false }),
    media: Object.freeze({ maxBytes: 64 * 1024 * 1024, quotaBytes: 2 * 1024 * 1024 * 1024,
        maxDimension: 8192, maxPixels: 24 * 1024 * 1024, maxFrames: 64,
        maxFramePixels: 48 * 1024 * 1024, maxConcurrentImports: 2 }),
});

// Defaults are deployment starting points, not permanent storage ceilings.
// Decode complexity/concurrency budgets remain bounded independently of bytes.
export const MEDIA_CEILINGS = Object.freeze({ ...DEFAULT_POLICY.media,
    maxBytes: 256 * 1024 * 1024, quotaBytes: 1024 ** 4 });
export const MAX_ALLOWLIST_ENTRIES = 128;

function validateMedia(value) {
    if (value === undefined) return DEFAULT_POLICY.media;
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_POLICY.media, key))) throw new Error('INVALID_MEDIA_CONFIG');
    const result = {};
    for (const [key, fallback] of Object.entries(DEFAULT_POLICY.media)) {
        const maximum = MEDIA_CEILINGS[key];
        const supplied = value[key] === undefined ? fallback : value[key];
        if (!Number.isSafeInteger(supplied) || supplied < 1 || supplied > maximum) throw new Error('INVALID_MEDIA_CONFIG');
        result[key] = supplied;
    }
    return Object.freeze(result);
}

export const NETWORK_DEFAULTS = Object.freeze({ maxBytes: 64 * 1024 * 1024, maxRedirects: 3,
    connectTimeoutMs: 5000, firstByteTimeoutMs: 10000, idleTimeoutMs: 10000,
    totalTimeoutMs: 30000, perUserConcurrency: 6, globalConcurrency: 12, requestsPerMinute: 180 });
export const NETWORK_CEILINGS = Object.freeze({ ...NETWORK_DEFAULTS, maxBytes: MEDIA_CEILINGS.maxBytes,
    perUserConcurrency: 16, globalConcurrency: 32, requestsPerMinute: 600 });

// Audio budgets never consume image fetch slots or inherit its short total timeout.
export const AUDIO_DEFAULTS = Object.freeze({ maxResourceBytes: 256 * 1024 * 1024,
    connectTimeoutMs: 5000, firstByteTimeoutMs: 10000, idleTimeoutMs: 30000,
    perUserConcurrency: 4, globalConcurrency: 16, requestsPerMinute: 240,
    accessPerMinute: 120, perUserAccess: 64, globalAccess: 1024, accessTtlMs: 30 * 60 * 1000 });
export const AUDIO_ASSET_DEFAULTS = Object.freeze({ quotaBytes: 4 * 1024 ** 3, maxBytes: 256 * 1024 ** 2,
    perUserConcurrency: 2, globalConcurrency: 4 });
const AUDIO_ASSET_CEILINGS = Object.freeze({ ...AUDIO_ASSET_DEFAULTS, quotaBytes: 1024 ** 4, maxBytes: 1024 ** 3 });
function validateAudioAssets(value) {
    if (value === undefined) return AUDIO_ASSET_DEFAULTS;
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !Object.hasOwn(AUDIO_ASSET_DEFAULTS, key))) throw new Error('INVALID_AUDIO_ASSET_CONFIG');
    const result = {};
    for (const [key, fallback] of Object.entries(AUDIO_ASSET_DEFAULTS)) {
        const supplied = value[key] ?? fallback;
        if (!Number.isSafeInteger(supplied) || supplied < 1 || supplied > AUDIO_ASSET_CEILINGS[key]) throw new Error('INVALID_AUDIO_ASSET_CONFIG');
        result[key] = supplied;
    }
    return Object.freeze(result);
}
const AUDIO_CEILINGS = Object.freeze({ ...AUDIO_DEFAULTS, maxResourceBytes: 1024 * 1024 * 1024,
    accessTtlMs: 60 * 60 * 1000, idleTimeoutMs: 60000 });
function validateAudio(value) {
    if (value === undefined) return AUDIO_DEFAULTS;
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !Object.hasOwn(AUDIO_DEFAULTS, key))) throw new Error('INVALID_AUDIO_CONFIG');
    const result = {};
    for (const [key, fallback] of Object.entries(AUDIO_DEFAULTS)) {
        const supplied = value[key] === undefined ? fallback : value[key];
        if (!Number.isSafeInteger(supplied) || supplied < 1 || supplied > AUDIO_CEILINGS[key]) throw new Error('INVALID_AUDIO_CONFIG');
        result[key] = supplied;
    }
    return Object.freeze(result);
}

function validateNetwork(value) {
    if (value === undefined) return DEFAULT_POLICY.network;
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['enabled', 'transport', 'proxyUrl', 'dnsResolution', 'destinationPolicy', 'allowlist',
            'allowHttp', ...Object.keys(NETWORK_DEFAULTS)].includes(key))) throw new Error('INVALID_NETWORK_CONFIG');
    if (value.enabled !== true && value.enabled !== false) throw new Error('INVALID_NETWORK_CONFIG');
    if (!value.enabled) return Object.freeze({ enabled: false });
    const transport = value.transport;
    if (!['direct', 'http-proxy'].includes(transport)) throw new Error('INVALID_NETWORK_CONFIG');
    if (transport === 'http-proxy') {
        try {
            const proxy = new URL(value.proxyUrl);
            if (proxy.protocol !== 'http:' || !proxy.hostname || proxy.pathname !== '/' || proxy.search || proxy.hash
                || (proxy.port && (!Number.isInteger(Number(proxy.port)) || Number(proxy.port) < 1 || Number(proxy.port) > 65535)))
                throw new Error();
        } catch { throw new Error('INVALID_NETWORK_CONFIG'); }
    } else if (value.proxyUrl !== undefined) throw new Error('INVALID_NETWORK_CONFIG');
    const dnsResolution = value.dnsResolution === undefined ? 'local' : value.dnsResolution;
    if (!['local', 'proxy'].includes(dnsResolution)) throw new Error('INVALID_NETWORK_CONFIG');
    if (!['allowlist-only', 'restricted-public'].includes(value.destinationPolicy)) throw new Error('INVALID_NETWORK_CONFIG');
    if (!Array.isArray(value.allowlist) || value.allowlist.length > MAX_ALLOWLIST_ENTRIES) throw new Error('INVALID_NETWORK_CONFIG');
    const allowlist = value.allowlist.map(entry => {
        if (typeof entry !== 'string' || entry.length > 255) throw new Error('INVALID_NETWORK_CONFIG');
        const wildcard = entry.startsWith('*.');
        const host = canonicalHost(wildcard ? entry.slice(2) : entry);
        return wildcard ? `*.${host}` : host;
    });
    if (new Set(allowlist).size !== allowlist.length) throw new Error('INVALID_NETWORK_CONFIG');
    if (value.allowHttp !== undefined && typeof value.allowHttp !== 'boolean') throw new Error('INVALID_NETWORK_CONFIG');
    if (dnsResolution === 'proxy' && (transport !== 'http-proxy' || value.destinationPolicy !== 'allowlist-only' || value.allowHttp === true)) {
        throw new Error('INVALID_NETWORK_CONFIG');
    }
    const limits = {};
    for (const [key, fallback] of Object.entries(NETWORK_DEFAULTS)) {
        const supplied = value[key] === undefined ? fallback : value[key];
        if (!Number.isSafeInteger(supplied) || supplied <= 0 || supplied > NETWORK_CEILINGS[key]) throw new Error('INVALID_NETWORK_CONFIG');
        limits[key] = supplied;
    }
    return Object.freeze({ enabled: true, transport, proxyUrl: value.proxyUrl, dnsResolution,
        destinationPolicy: value.destinationPolicy, allowlist: Object.freeze(allowlist),
        allowHttp: value.allowHttp === true, ...limits });
}

export function validatePolicy(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_CORE_CONFIG');
    if (Object.keys(value).some(key => !['schemaVersion', 'core', 'network', 'media', 'audio', 'audioAssets', 'video'].includes(key)) || value.schemaVersion !== 1) throw new Error('INVALID_CORE_CONFIG');
    const core = value.core ?? {};
    if (!core || typeof core !== 'object' || Array.isArray(core)
        || Object.keys(core).some(key => !['maxStatusResponseBytes', 'allowedOrigins'].includes(key))) throw new Error('INVALID_CORE_CONFIG');
    const maxStatusResponseBytes = core.maxStatusResponseBytes ?? DEFAULT_POLICY.core.maxStatusResponseBytes;
    if (!Number.isInteger(maxStatusResponseBytes) || maxStatusResponseBytes < 4096 || maxStatusResponseBytes > 256 * 1024) throw new Error('INVALID_CORE_CONFIG');
    const allowedOrigins = core.allowedOrigins ?? [];
    if (!Array.isArray(allowedOrigins) || allowedOrigins.length > 8 || allowedOrigins.some(origin => {
        try {
            const url = new URL(origin);
            return !['http:', 'https:'].includes(url.protocol) || url.origin !== origin || url.username || url.password;
        } catch { return true; }
    }) || new Set(allowedOrigins).size !== allowedOrigins.length) throw new Error('INVALID_CORE_CONFIG');
    let network, networkError = null;
    try { network = validateNetwork(value.network); }
    catch { network = DEFAULT_POLICY.network; networkError = 'INVALID_NETWORK_CONFIG'; }
    let media, mediaError = null;
    try { media = validateMedia(value.media); }
    catch { media = DEFAULT_POLICY.media; mediaError = 'INVALID_MEDIA_CONFIG'; }
    let audio, audioError = null;
    try { audio = validateAudio(value.audio); }
    catch { audio = AUDIO_DEFAULTS; audioError = 'INVALID_AUDIO_CONFIG'; }
    let audioAssets, audioAssetsError = null;
    try { audioAssets = validateAudioAssets(value.audioAssets); }
    catch { audioAssets = AUDIO_ASSET_DEFAULTS; audioAssetsError = 'INVALID_AUDIO_ASSET_CONFIG'; }
    let video, videoError = null;
    try { video = validateVideo(value.video); }
    catch { video = VIDEO_DEFAULTS; videoError = 'INVALID_VIDEO_CONFIG'; }
    return Object.freeze({ schemaVersion: 1, core: Object.freeze({ maxStatusResponseBytes, allowedOrigins: Object.freeze([...allowedOrigins]) }),
        network, networkError, media, mediaError, audio, audioError, audioAssets, audioAssetsError, video, videoError });
}

export async function loadPolicy({ dataRoot = globalThis.DATA_ROOT, configPath = process.env.TAVERN_TOOLBOX_SERVER_CONFIG, read = readFile } = {}) {
    // Deployment policy belongs to ST data, never to the plugin's source directory.
    // SillyTavern commonly exposes its default data root as ./data, so normalize the trusted host root.
    if (configPath && !path.isAbsolute(configPath)) {
        return { policy: DEFAULT_POLICY, source: 'invalid', error: 'INVALID_CORE_CONFIG' };
    }
    const target = configPath || (typeof dataRoot === 'string' && dataRoot.trim()
        ? path.resolve(dataRoot, 'tavern-toolbox-server.config.json') : null);
    if (!target) return { policy: DEFAULT_POLICY, source: 'defaults', error: null };
    try {
        const raw = await read(target, 'utf8');
        const policy = validatePolicy(JSON.parse(raw));
        return { policy, source: 'administrator', error: null,
            management: { path: target, external: Boolean(configPath), raw } };
    } catch (error) {
        if (error?.code === 'ENOENT' && !configPath) return { policy: DEFAULT_POLICY, source: 'defaults', error: null };
        return { policy: DEFAULT_POLICY, source: 'invalid', error: 'INVALID_CORE_CONFIG' };
    }
}

export function policyRevision(config) {
    if (config.error) return 'invalid';
    return createHash('sha256').update(JSON.stringify(config.policy)).digest('hex').slice(0, 16);
}
