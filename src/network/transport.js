import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { NetworkFailure, isReservedLocalHost } from './destination.js';

function hostHeader(target) {
    return target.host.includes(':') ? `[${target.host}]` : target.host;
}

const REMOTE_CONNECT_STATUSES = new Set([403, 404, 429, 502, 503, 504]);

function classifyConnectStatus(statusCode) {
    return new NetworkFailure(REMOTE_CONNECT_STATUSES.has(statusCode) ? 'REMOTE_UNAVAILABLE' : 'TRANSPORT_UNAVAILABLE');
}

function classifyOpenError(error, policy, tunnelEstablished, signal) {
    if (signal?.aborted) return new NetworkFailure('REMOTE_TIMEOUT');
    if (error instanceof NetworkFailure) return error;
    if (error?.message === 'REMOTE_TIMEOUT') return new NetworkFailure('REMOTE_TIMEOUT');
    if (policy.transport === 'http-proxy' && !tunnelEstablished) return new NetworkFailure('TRANSPORT_UNAVAILABLE');
    return new NetworkFailure('REMOTE_UNAVAILABLE', {}, error?.message || 'REMOTE_UNAVAILABLE');
}

function resolvePeer(target, policy) {
    if (!target || typeof target !== 'object' || !target.url || typeof target.host !== 'string') {
        throw new NetworkFailure('DNS_UNSAFE');
    }
    if (policy.transport === 'http-proxy') {
        if (target.kind === 'proxy-hostname') {
            if (policy.dnsResolution !== 'proxy' || target.url.protocol !== 'https:' || net.isIP(target.host) || isReservedLocalHost(target.host)) {
                throw new NetworkFailure('DNS_UNSAFE');
            }
            return hostHeader(target);
        }
        if (target.kind === 'pinned-ip') {
            if (!Array.isArray(target.addresses) || !target.addresses.length || typeof target.addresses[0] !== 'string' || !net.isIP(target.addresses[0])) {
                throw new NetworkFailure('DNS_UNSAFE');
            }
            if (policy.dnsResolution === 'proxy' && !net.isIP(target.host)) {
                throw new NetworkFailure('DNS_UNSAFE');
            }
            const ip = target.addresses[0];
            return ip.includes(':') ? `[${ip}]` : ip;
        }
        throw new NetworkFailure('DNS_UNSAFE');
    }
    if (policy.dnsResolution === 'proxy' || target.kind !== 'pinned-ip' || !Array.isArray(target.addresses)
        || !target.addresses.length || typeof target.addresses[0] !== 'string' || !net.isIP(target.addresses[0])) {
        throw new NetworkFailure('DNS_UNSAFE');
    }
    return target.addresses[0];
}

// Always own the socket creation. An implicit Agent (including agent:false) can
// inherit the host's process-wide proxy settings; neither must choose our peer.
function plainAgent(host, port) {
    const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
    agent.createConnection = () => net.connect({ host, port });
    return agent;
}

export function openApproved(target, policy, signal, tlsOptions = {}, profile = {}) {
    let peer;
    try { peer = resolvePeer(target, policy); }
    catch (error) { return Promise.reject(error); }
    const hostname = hostHeader(target);
    // Profiles are trusted server code, never browser-supplied headers. Image defaults stay unchanged.
    const headers = { Host: hostname, Accept: profile.accept || 'image/avif,image/webp,image/png,image/jpeg,image/gif',
        'Accept-Encoding': 'identity', 'User-Agent': 'TavernToolboxServer/remoteFetch',
        ...(profile.range ? { Range: profile.range } : {}) };
    const path = target.url.pathname + target.url.search;
    let request;
    let tunnelEstablished = false;
    const agents = [];
    const pendingConnections = new Set();
    if (policy.transport === 'http-proxy') {
        const proxy = new URL(policy.proxyUrl);
        const auth = proxy.username ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` : null;
        const proxyHost = proxy.hostname.startsWith('[') ? proxy.hostname.slice(1, -1) : proxy.hostname;
        const proxyAgent = plainAgent(proxyHost, Number(proxy.port || 80));
        agents.push(proxyAgent);
        if (target.url.protocol === 'http:') {
            request = http.request({ protocol: 'http:', hostname: proxy.hostname, port: proxy.port, method: 'GET',
                path: `http://${peer}:${target.port}${path}`, headers: { ...headers, ...(auth ? { 'Proxy-Authorization': auth } : {}) },
                signal, agent: proxyAgent });
        } else {
            const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
            agents.push(agent);
            agent.createConnection = (options, callback) => {
                // Node defaults an omitted protocol from globalAgent even with an
                // explicit agent. ST's ProxyAgent guesses HTTPS from this enclosing
                // https.request stack, so the HTTP CONNECT must name its protocol.
                const authority = `${peer}:${target.port}`;
                const tunnel = http.request({ protocol: 'http:', hostname: proxy.hostname, port: proxy.port, method: 'CONNECT',
                    path: authority, signal, agent: proxyAgent,
                    headers: { Host: authority,
                        ...(auth ? { 'Proxy-Authorization': auth } : {}) } });
                let settled = false, secure;
                const done = (error, value) => {
                    if (settled) return;
                    settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort); pendingConnections.delete(abort);
                    if (error) { secure?.destroy(); tunnel.destroy(); }
                    callback(error, value);
                };
                // Node can defer ClientRequest's error while an async Agent is
                // still acquiring its socket. Always finish that callback on
                // timeout/abort, including the TLS phase after CONNECT 200.
                const abort = () => done(new NetworkFailure('REMOTE_TIMEOUT'));
                pendingConnections.add(abort);
                const timer = setTimeout(abort, policy.connectTimeoutMs);
                signal.addEventListener('abort', abort, { once: true });
                tunnel.once('connect', (response, socket) => {
                    if (settled) { socket.destroy(); return; }
                    if (response.statusCode !== 200) { socket.destroy(); done(classifyConnectStatus(response.statusCode)); return; }
                    tunnelEstablished = true;
                    secure = tls.connect({ socket, ...tlsOptions, servername: target.host,
                        rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] });
                    secure.once('secureConnect', () => done(null, secure));
                    secure.once('error', error => done(new NetworkFailure('REMOTE_UNAVAILABLE', {}, error?.message || 'REMOTE_UNAVAILABLE')));
                    secure.once('close', () => done(new NetworkFailure('REMOTE_UNAVAILABLE', {}, 'TLS_CONNECTION_CLOSED')));
                });
                tunnel.once('error', error => done(classifyOpenError(error, policy, tunnelEstablished, signal)));
                if (signal.aborted) abort();
                tunnel.end();
            };
            request = https.request({ hostname: target.host, port: target.port, method: 'GET', path,
                headers, signal, agent, ...tlsOptions, protocol: 'https:', servername: target.host, rejectUnauthorized: true });
        }
    } else {
        const secure = target.url.protocol === 'https:';
        const agent = secure ? new https.Agent({ keepAlive: false, maxSockets: 1 }) : plainAgent(peer, target.port);
        agents.push(agent);
        if (secure) agent.createConnection = () => tls.connect({ host: peer, port: target.port,
            ...tlsOptions, servername: target.host, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] });
        const options = { protocol: target.url.protocol, hostname: target.host, port: target.port, method: 'GET', path, headers, signal, agent };
        request = secure ? https.request({ ...options, ...tlsOptions, protocol: 'https:', servername: target.host,
            rejectUnauthorized: true }) : http.request(options);
    }
    const destroyAgents = () => { for (const agent of agents) agent.destroy(); };
    return new Promise((resolve, reject) => {
        const expire = () => {
            for (const cancel of pendingConnections) cancel();
            request.destroy(new NetworkFailure('REMOTE_TIMEOUT'));
        };
        const connectTimer = setTimeout(expire, policy.connectTimeoutMs);
        const timer = setTimeout(expire, policy.firstByteTimeoutMs);
        request.once('socket', socket => {
            if (!socket.connecting && !socket.secureConnecting) clearTimeout(connectTimer);
            else { socket.once('connect', () => { if (!socket.secureConnecting) clearTimeout(connectTimer); });
                socket.once('secureConnect', () => clearTimeout(connectTimer)); }
        });
        request.once('response', response => { clearTimeout(timer); clearTimeout(connectTimer); resolve({ response, close: () => { response.destroy(); request.destroy(); destroyAgents(); } }); });
        request.once('error', error => { clearTimeout(timer); clearTimeout(connectTimer); destroyAgents(); reject(classifyOpenError(error, policy, tunnelEstablished, signal)); });
        request.end();
    });
}
