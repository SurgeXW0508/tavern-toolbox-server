import { approveDestination, NetworkFailure } from './destination.js';
import { openApproved } from './transport.js';
import { NETWORK_DEFAULTS } from '../config.js';

const MIME = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const fail = code => { throw new NetworkFailure(code); };
function isAvif(b) {
    if (b.length < 16 || b.toString('ascii', 4, 8) !== 'ftyp') return false;
    const boxSize = b.readUInt32BE(0);
    if (boxSize < 16 || boxSize > b.length || boxSize % 4 !== 0) return false;
    const major = b.toString('ascii', 8, 12);
    if (major === 'avif' || major === 'avis') return true;
    for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        const brand = b.toString('ascii', offset, offset + 4);
        if (brand === 'avif' || brand === 'avis') return true;
    }
    return false;
}
const signatures = [
    ['image/jpeg', b => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b.lastIndexOf(JPEG_EOI) >= 2],
    ['image/png', b => b.length > 24 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && b.toString('ascii', 12, 16) === 'IHDR'],
    ['image/webp', b => {
        if (b.length <= 16 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP'
            || !['VP8 ', 'VP8L', 'VP8X'].includes(b.toString('ascii', 12, 16))) return false;
        const end = b.readUInt32LE(4) + 8;
        return end <= b.length && end + 1 >= b.length;
    }],
    ['image/gif', b => {
        if (b.length <= 14 || !['GIF87a', 'GIF89a'].includes(b.toString('ascii', 0, 6))) return false;
        let end = b.length - 1;
        while (end > 6 && (b[end] === 0x00 || b[end] === 0x20 || b[end] === 0x09 || b[end] === 0x0a || b[end] === 0x0d)) end--;
        return b[end] === 0x3b;
    }],
    ['image/avif', isAvif],
];

function mediaType(body, declared) {
    const found = signatures.find(([, match]) => match(body))?.[0];
    if (!found) fail('VALIDATION_FAILED');
    const upstream = String(declared || '').split(';')[0].trim().toLowerCase();
    if (upstream && upstream !== found && upstream !== 'application/octet-stream') fail('UNSUPPORTED_MEDIA_TYPE');
    return found;
}

export function createNetwork(config, { resolver, open = openApproved, clock = () => Date.now() } = {}) {
    let policy = config.policy.network;
    const invalid = config.policy.networkError;
    const state = !policy.enabled ? invalid ? 'unavailable' : 'disabled' :
        !config.policy.core.allowedOrigins.length ? 'unavailable' : 'ready';
    let transportFailed = false;
    const active = new Set();
    const users = new Map();
    let concurrent = 0;

    const definition = { id: 'network', version: '0.1.0', dependsOn: ['core'],
        capabilities: [{ id: 'network.remoteFetch', contract: { major: 1, minMinor: 0, maxMinor: 0 },
            operations: [{ id: 'fetch', available: state === 'ready' }],
            limits: { maxBytes: policy.maxBytes || NETWORK_DEFAULTS.maxBytes, maxRedirects: policy.maxRedirects || NETWORK_DEFAULTS.maxRedirects,
                connectTimeoutMs: policy.connectTimeoutMs || NETWORK_DEFAULTS.connectTimeoutMs, firstByteTimeoutMs: policy.firstByteTimeoutMs || NETWORK_DEFAULTS.firstByteTimeoutMs,
                idleTimeoutMs: policy.idleTimeoutMs || NETWORK_DEFAULTS.idleTimeoutMs, totalTimeoutMs: policy.totalTimeoutMs || NETWORK_DEFAULTS.totalTimeoutMs,
                perUserConcurrency: policy.perUserConcurrency || NETWORK_DEFAULTS.perUserConcurrency, globalConcurrency: policy.globalConcurrency || NETWORK_DEFAULTS.globalConcurrency,
                requestsPerMinute: policy.requestsPerMinute || NETWORK_DEFAULTS.requestsPerMinute },
            constraints: { profiles: ['image'], mimeTypes: MIME, https: true, http: Boolean(policy.allowHttp),
                ports: policy.allowHttp ? [80, 443] : [443], destinationPolicy: policy.destinationPolicy || 'allowlist-only',
                allowlistEntryCount: policy.allowlist?.length || 0, transport: policy.transport || 'none',
                dnsResolution: policy.enabled ? (policy.dnsResolution || 'local') : 'none' } }],
        health: () => ({ state: transportFailed ? 'degraded' : state,
            reasonCode: invalid || (state === 'unavailable' ? 'ORIGIN_POLICY_MISSING' :
                transportFailed ? 'TRANSPORT_UNAVAILABLE' : null) }),
        shutdown: () => { for (const controller of active) controller.abort(); },
    };

    async function fetchImage(url, contextId, clientSignal, acceptedTypes = MIME) {
        if (state !== 'ready') fail('CAPABILITY_UNAVAILABLE');
        // Each request uses one policy snapshot, including all redirect hops.
        const policy = config.policy.network;
        const moment = clock();
        const user = users.get(contextId) || { times: [], concurrent: 0 };
        user.times = user.times.filter(time => time > moment - 60000);
        users.set(contextId, user);
        if (user.times.length >= policy.requestsPerMinute) fail('RATE_LIMITED');
        if (concurrent >= policy.globalConcurrency || user.concurrent >= policy.perUserConcurrency) fail('RESOURCE_BUSY');
        user.times.push(moment);
        user.concurrent += 1;
        concurrent += 1;
        const controller = new AbortController();
        const abort = () => controller.abort();
        clientSignal?.addEventListener('abort', abort, { once: true });
        if (clientSignal?.aborted) abort();
        active.add(controller);
        const total = setTimeout(abort, policy.totalTimeoutMs);
        try {
            let current = url, previous, redirects = 0;
            const visited = new Set();
            for (;;) {
                if (controller.signal.aborted) fail('REMOTE_TIMEOUT');
                let target;
                try {
                    target = await Promise.race([approveDestination(current, policy, previous, resolver),
                        new Promise((_, reject) => controller.signal.addEventListener('abort',
                            () => reject(new NetworkFailure('REMOTE_TIMEOUT')), { once: true }))]);
                }
                catch (error) {
                    if (error instanceof NetworkFailure) throw error;
                    fail('DNS_UNRESOLVED');
                }
                if (visited.has(target.url.href)) fail('REDIRECT_REJECTED');
                visited.add(target.url.href);
                let connection;
                try {
                    connection = acceptedTypes === MIME
                        ? await open(target, policy, controller.signal)
                        : await open(target, policy, controller.signal, undefined, { accept: acceptedTypes.join(',') });
                    transportFailed = false;
                } catch (error) {
                    if (controller.signal.aborted || error?.code === 'REMOTE_TIMEOUT' || error?.message === 'REMOTE_TIMEOUT') fail('REMOTE_TIMEOUT');
                    if (error instanceof NetworkFailure) {
                        if (error.code === 'TRANSPORT_UNAVAILABLE') transportFailed = true;
                        throw error;
                    }
                    if (policy.transport === 'http-proxy') { transportFailed = true; fail('TRANSPORT_UNAVAILABLE'); }
                    fail('REMOTE_UNAVAILABLE');
                }
                const { response, close } = connection;
                try {
                    if (response.statusCode >= 300 && response.statusCode < 400) {
                        if (++redirects > policy.maxRedirects) fail('TOO_MANY_REDIRECTS');
                        const location = response.headers.location;
                        if (typeof location !== 'string') fail('REDIRECT_REJECTED');
                        previous = target.url;
                        try { current = new URL(location, previous).href; } catch { fail('REDIRECT_REJECTED'); }
                        // Strict raw checks on the redirect header, before WHATWG URL normalization.
                        if (/[\u0000-\u001f\u007f\\#]/.test(location)) fail('REDIRECT_REJECTED');
                        continue;
                    }
                    if (response.statusCode < 200 || response.statusCode >= 300) fail('REMOTE_UNAVAILABLE');
                    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') fail('UNSUPPORTED_MEDIA_TYPE');
                    const length = response.headers['content-length'];
                    if (length && (!/^\d+$/.test(length) || Number(length) > policy.maxBytes)) fail('REMOTE_RESOURCE_TOO_LARGE');
                    const chunks = [];
                    let bytes = 0;
                    let idle = setTimeout(() => response.destroy(new Error('REMOTE_TIMEOUT')), policy.idleTimeoutMs);
                    try {
                        for await (const chunk of response) {
                            clearTimeout(idle);
                            bytes += chunk.length;
                            if (bytes > policy.maxBytes) fail('REMOTE_RESOURCE_TOO_LARGE');
                            chunks.push(chunk);
                            idle = setTimeout(() => response.destroy(new Error('REMOTE_TIMEOUT')), policy.idleTimeoutMs);
                        }
                    } catch (error) {
                        if (error instanceof NetworkFailure) throw error;
                        if (controller.signal.aborted || error?.message === 'REMOTE_TIMEOUT') fail('REMOTE_TIMEOUT');
                        fail('REMOTE_UNAVAILABLE');
                    } finally { clearTimeout(idle); }
                    const body = Buffer.concat(chunks, bytes);
                    if (!body.length) fail('VALIDATION_FAILED');
                    const mime = mediaType(body, response.headers['content-type']);
                    if (!acceptedTypes.includes(mime)) fail('UNSUPPORTED_MEDIA_TYPE');
                    return { body, mime, redirects };
                } finally { close(); }
            }
        } finally {
            clearTimeout(total);
            clientSignal?.removeEventListener('abort', abort);
            active.delete(controller);
            user.concurrent -= 1;
            concurrent -= 1;
            if (!user.concurrent && !user.times.length) users.delete(contextId);
        }
    }
    return { definition, fetchImage, shutdown: definition.shutdown,
        preparePolicy(next) {
            if (!next.enabled || next.transport !== policy.transport || next.proxyUrl !== policy.proxyUrl
                || next.dnsResolution !== policy.dnsResolution
                || next.destinationPolicy !== policy.destinationPolicy) fail('POLICY_ACTIVATION_FAILED');
            // No I/O or fallible validation remains when this prepared closure runs.
            return () => {
                policy = next;
                definition.capabilities[0].constraints.allowlistEntryCount = next.allowlist.length;
            };
        } };
}
