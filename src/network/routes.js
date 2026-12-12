import { NetworkFailure } from './destination.js';
import { mutationGate, setPrivateHeaders } from '../security.js';

export function attachNetworkRoutes(router, { config, send, failure, logger, now, product, network, networkPolicy, registry, networkFailureDetails }) {
    const policyRoute = operation => async (req, res) => {
        const { requestId, context, start } = res.locals.ttbRequest;
        let code = 'OK';
        try {
            if (req.get('X-TTB-Protocol') !== '1.0') throw new NetworkFailure('PROTOCOL_INCOMPATIBLE');
            if (operation !== 'read') {
                if (!context.isAdmin) throw new NetworkFailure('ADMIN_REQUIRED');
                if (!mutationGate(req, config.policy.core.allowedOrigins)) throw new NetworkFailure('CSRF_REJECTED');
                if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers?.['content-type'] || ''))
                    throw new NetworkFailure('INVALID_REQUEST');
                if (req.body === undefined) {
                    let size = 0; const chunks = [];
                    for await (const chunk of req) {
                        size += chunk.length;
                        if (size > 4096) throw new NetworkFailure('INVALID_REQUEST');
                        chunks.push(chunk);
                    }
                    try { req.body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
                    catch { throw new NetworkFailure('INVALID_REQUEST'); }
                }
                const keys = operation === 'add' ? 'host,includeSubdomains,revision' : 'host,revision';
                if (!req.body || Array.isArray(req.body) || Object.keys(req.body).sort().join(',') !== keys)
                    throw new NetworkFailure('INVALID_REQUEST');
            }
            const result = operation === 'read' ? await networkPolicy.read(context)
                : await networkPolicy.mutate(context, operation, req.body);
            return send(res, 200, result, requestId, true, 65536);
        } catch (error) {
            code = error instanceof NetworkFailure ? error.code : 'POLICY_UNAVAILABLE';
            const statusCode = { ADMIN_REQUIRED: 403, CSRF_REJECTED: 403, PROTOCOL_INCOMPATIBLE: 409,
                INVALID_REQUEST: 400, INVALID_HOST: 422, HOST_ALREADY_ALLOWED: 409, HOST_NOT_FOUND: 404,
                ALLOWLIST_FULL: 409, POLICY_CONFLICT: 409, POLICY_BUSY: 409 }[code] || 503;
            return send(res, statusCode, failure(code, '远程主机策略操作失败'), requestId, true, 4096);
        } finally {
            logger.info?.({ service: product, time: new Date().toISOString(), severity: 'info', requestId,
                moduleId: 'network', operation: `policy.${operation}`, durationMs: now() - start, code, outcome: 'notApplicable' });
        }
    };
    router.get('/v1/network/policy', policyRoute('read'));
    router.post('/v1/network/policy/add', policyRoute('add'));
    router.post('/v1/network/policy/remove', policyRoute('remove'));
    router.post('/v1/network/fetch', async (req, res) => {
        const { requestId, context, start } = res.locals.ttbRequest;
        const controller = new AbortController();
        const disconnected = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', disconnected);
        let code = 'OK';
        try {
            if (req.get('X-TTB-Protocol') !== '1.0') throw new NetworkFailure('PROTOCOL_INCOMPATIBLE');
            if (!config.policy.core.allowedOrigins.includes(req.headers?.origin) || req.headers?.origin === 'null'
                || (req.headers?.['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
                throw new NetworkFailure('FORBIDDEN');
            if (!mutationGate(req, config.policy.core.allowedOrigins)) throw new NetworkFailure('CSRF_REJECTED');
            const type = req.headers?.['content-type'] || '';
            if (!/^application\/json(?:\s*;|\s*$)/i.test(type)) throw new NetworkFailure('INVALID_REQUEST');
            let body = req.body;
            if (body === undefined) {
                const chunks = []; let size = 0;
                for await (const chunk of req) {
                    size += chunk.length;
                    if (size > 4096) throw new NetworkFailure('INVALID_REQUEST');
                    chunks.push(chunk);
                }
                try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
                catch { throw new NetworkFailure('INVALID_REQUEST'); }
            }
            if (!body || typeof body !== 'object' || Array.isArray(body)
                || Object.keys(body).sort().join(',') !== 'profile,url' || body.profile !== 'image'
                || typeof body.url !== 'string' || body.url.length > 2048) throw new NetworkFailure('INVALID_REQUEST');
            const capability = await registry.capability(context, 'network.remoteFetch');
            if (capability?.moduleId !== 'network' || !['ready', 'degraded'].includes(capability.state)
                || capability.operations.find(item => item.id === 'fetch')?.available !== true)
                throw new NetworkFailure('CAPABILITY_UNAVAILABLE');
            const result = await network.fetchImage(body.url, context.contextId, controller.signal);
            if (controller.signal.aborted || res.destroyed) return;
            setPrivateHeaders(res);
            res.setHeader('Content-Type', result.mime);
            res.setHeader('Content-Length', result.body.length);
            res.setHeader('X-TTB-Request-Id', requestId);
            res.status(200).end(result.body);
        } catch (error) {
            code = error instanceof NetworkFailure ? error.code : 'INTERNAL_ERROR';
            if (!res.destroyed && !res.headersSent) {
                const statusCode = { INVALID_REQUEST: 400, PROTOCOL_INCOMPATIBLE: 409, FORBIDDEN: 403,
                    CSRF_REJECTED: 403, CAPABILITY_UNAVAILABLE: 503, TRANSPORT_UNAVAILABLE: 503,
                    TARGET_NOT_ALLOWED: 403, DNS_UNRESOLVED: 502, DNS_UNSAFE: 403,
                    REDIRECT_REJECTED: 403, TOO_MANY_REDIRECTS: 502, REMOTE_UNAVAILABLE: 502,
                    REMOTE_TIMEOUT: 504, REMOTE_RESOURCE_TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415,
                    VALIDATION_FAILED: 422, RATE_LIMITED: 429, RESOURCE_BUSY: 429 }[code] || 500;
                send(res, statusCode, { ...failure(code, '远程图片获取失败'),
                    details: networkFailureDetails(error) }, requestId, true, 4096);
            }
        } finally {
            res.off('close', disconnected);
            logger.info?.({ service: product, time: new Date().toISOString(), severity: 'info', requestId,
                moduleId: 'network', operation: 'fetch', durationMs: now() - start, code, outcome: 'notApplicable' });
        }
    });
}
