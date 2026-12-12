import { NetworkFailure } from '../network/destination.js';
import { MediaFailure } from './index.js';
import { mutationGate, setPrivateHeaders } from '../security.js';

export function attachMediaRoutes(router, { config, send, failure, logger, now, product, media, governance, genesisContext }) {
    const mediaRoute = (operation, { mutation = false, binary = false, upload = false } = {}) => async (req, res) => {
        const { requestId, context, start } = res.locals.ttbRequest;
        let code = 'OK';
        const controller = new AbortController();
        const disconnected = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', disconnected);
        try {
            const mediaScope = req.get('X-TTB-Media-Scope');
            if ((!binary || mutation || mediaScope !== undefined) && req.get('X-TTB-Protocol') !== '1.0')
                throw new MediaFailure('PROTOCOL_INCOMPATIBLE');
            if (mediaScope !== undefined) {
                if (mediaScope !== genesisContext || !['localImport', 'read'].includes(operation)) {
                    throw new MediaFailure('INVALID_REQUEST');
                }
                if (req.get('X-TTB-Context') !== context.contextId) throw new MediaFailure('CONTEXT_CHANGED');
            }
            if (mutation && !mutationGate(req, config.policy.core.allowedOrigins))
                throw new MediaFailure('CSRF_REJECTED');
            let result;
            if (upload) {
                const release = media.reserveImport();
                try {
                    const type = String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
                    // ST 1.19.0 body-parser leaves an empty req.body for non-JSON raw uploads
                    // without consuming the request stream. Accept only that placeholder.
                    const hostPlaceholder = req.body && Object.getPrototypeOf(req.body) === Object.prototype
                        && Reflect.ownKeys(req.body).length === 0;
                    if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/octet-stream'].includes(type)
                        || req.body !== undefined && !Buffer.isBuffer(req.body) && !hostPlaceholder)
                        throw new MediaFailure('INVALID_REQUEST');
                    const limit = config.policy.media.maxBytes;
                    const lengthHeader = req.headers['content-length'];
                    const declaredLength = lengthHeader === undefined ? null : Number(lengthHeader);
                    if (lengthHeader !== undefined && (!/^\d+$/.test(lengthHeader) || !Number.isSafeInteger(declaredLength)))
                        throw new MediaFailure('INVALID_REQUEST');
                    if (declaredLength > limit) throw new MediaFailure('MEDIA_TOO_LARGE');
                    let size = 0; const chunks = [];
                    if (!Buffer.isBuffer(req.body) && (req.readableEnded || req.destroyed))
                        throw new MediaFailure('INVALID_REQUEST');
                    const incoming = Buffer.isBuffer(req.body) ? [req.body] : req;
                    for await (const chunk of incoming) {
                        size += chunk.length;
                        if (size > limit) throw new MediaFailure('MEDIA_TOO_LARGE');
                        chunks.push(chunk);
                    }
                    if (!size || declaredLength !== null && size !== declaredLength)
                        throw new MediaFailure('INVALID_REQUEST');
                    result = await media.importBytes(context, Buffer.concat(chunks), type, true);
                } finally { release(); }
            } else if (operation === 'remoteImport') {
                if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers?.['content-type'] || ''))
                    throw new MediaFailure('INVALID_REQUEST');
                let body = req.body;
                if (body === undefined) {
                    let size = 0; const chunks = [];
                    for await (const chunk of req) {
                        size += chunk.length;
                        if (size > 4096) throw new MediaFailure('INVALID_REQUEST');
                        chunks.push(chunk);
                    }
                    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
                    catch { throw new MediaFailure('INVALID_REQUEST'); }
                }
                if (!body || typeof body !== 'object' || Array.isArray(body)
                    || Object.keys(body).join(',') !== 'url' || typeof body.url !== 'string'
                    || body.url.length > 2048) throw new MediaFailure('INVALID_REQUEST');
                result = await media.remoteImport(context, body.url, controller.signal);
            } else if (operation === 'read') {
                if (!['original', 'thumbnail'].includes(req.params.variant)) throw new MediaFailure('MEDIA_NOT_FOUND');
                result = await media.read(context, req.params.id, req.params.variant === 'thumbnail');
            }
            else if (operation === 'metadata') result = await media.metadata(context, req.params.id);
            else if (operation === 'presentation') {
                if(req.get('X-TTB-Context')!==context.contextId)throw new MediaFailure('CONTEXT_CHANGED');
                const query=new URL(req.url,'http://localhost').searchParams;
                if([...query.keys()].some(key=>key!=='assetIds')||query.getAll('assetIds').length!==1||query.get('assetIds').length>2000)throw new MediaFailure('INVALID_REQUEST');
                let ids;try{ids=JSON.parse(query.get('assetIds'));}catch{throw new MediaFailure('INVALID_REQUEST');}
                result=await media.presentation(context,ids);
            }
            else if (operation === 'delete') result = await governance.delete(context, req.params.id);
            else if (operation === 'rebuildThumbnail') result = await media.rebuild(context, req.params.id);
            else if (operation === 'cleanupTechnicalGarbage') result = await media.cleanup(context);
            else result = await media.storage(context);
            if (controller.signal.aborted || res.destroyed) return;
            if (binary) {
                setPrivateHeaders(res); // revalidate authenticated identity for every request, including user switch.
                res.setHeader('Content-Type', result.mime);
                res.setHeader('Content-Length', result.bytes.length);
                res.setHeader('X-TTB-Request-Id', requestId);
                return res.status(200).end(result.bytes);
            }
            return send(res, 200, result, requestId, true, config.policy.core.maxStatusResponseBytes);
        } catch (error) {
            code = error instanceof MediaFailure || error instanceof NetworkFailure ? error.code : 'MEDIA_UNAVAILABLE';
            const statusCode = { INVALID_REQUEST: 400, PROTOCOL_INCOMPATIBLE: 409, CONTEXT_CHANGED:409, CSRF_REJECTED: 403,
                MEDIA_NOT_FOUND: 404, MEDIA_REFERENCED: 409, REFERENCE_ANALYSIS_INCOMPLETE: 503, MEDIA_CORRUPT: 503, DERIVED_UNAVAILABLE: 503,
                MEDIA_TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415, MIME_MISMATCH: 415,
                ANIMATION_UNSUPPORTED: 415, INVALID_MEDIA: 422, MEDIA_COMPLEXITY_EXCEEDED: 422,
                QUOTA_EXCEEDED: 507, RESOURCE_BUSY: 429, NETWORK_UNAVAILABLE: 503,
                CAPABILITY_UNAVAILABLE: 503, TRANSPORT_UNAVAILABLE: 503, TARGET_NOT_ALLOWED: 403,
                DNS_UNSAFE: 403, REMOTE_RESOURCE_TOO_LARGE: 413, VALIDATION_FAILED: 422 }[code] || 503;
            if (!res.destroyed && !res.headersSent)
                return send(res, statusCode, failure(code, '媒体操作失败'), requestId, !binary, 4096);
        } finally {
            res.off('close', disconnected);
            logger.info?.({ service: product, time: new Date().toISOString(), severity: 'info', requestId,
                moduleId: 'media', operation, durationMs: now() - start, code, outcome: 'notApplicable' });
        }
    };
    router.post('/v1/media/import/local', mediaRoute('localImport', { mutation: true, upload: true }));
    router.post('/v1/media/import/remote', mediaRoute('remoteImport', { mutation: true }));
    router.get('/v1/media/storage', mediaRoute('storage'));
    router.get('/v1/media/presentation', mediaRoute('presentation'));
    router.get('/v1/media/assets/:id', mediaRoute('metadata'));
    router.delete('/v1/media/assets/:id', mediaRoute('delete', { mutation: true }));
    router.post('/v1/media/assets/:id/rebuild-thumbnail', mediaRoute('rebuildThumbnail', { mutation: true }));
    router.post('/v1/media/maintenance/cleanup', mediaRoute('cleanupTechnicalGarbage', { mutation: true }));
    router.get('/v1/media/assets/:id/:variant', mediaRoute('read', { binary: true }));
}
