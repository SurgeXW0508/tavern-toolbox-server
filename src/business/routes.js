import { BusinessFailure } from './index.js';
import { MAX_BUSINESS_BYTES } from './store.js';
import { mutationGate } from '../security.js';

const STATUS_CODES = Object.freeze({
    INVALID_REQUEST: 400,
    PROTOCOL_INCOMPATIBLE: 409,
    CSRF_REJECTED: 403,
    BUSINESS_CONSUMER_UNAVAILABLE: 404,
    BUSINESS_SCHEMA_INCOMPATIBLE: 409,
    BUSINESS_STORAGE_INCOMPATIBLE: 409,
    BUSINESS_CONFLICT: 409,
    BUSINESS_WEAR_MIGRATED: 409,
    BUSINESS_WEAR_LEGACY_PRESENT: 409,
    BUSINESS_DATA_INVALID: 422,
    BUSINESS_MEDIA_UNAVAILABLE: 422,
    BUSINESS_TOO_LARGE: 413,
    CAPABILITY_UNAVAILABLE: 503,
    BUSINESS_UNAVAILABLE: 503,
});

export function attachBusinessRoutes(router, { config, send, failure, logger, now, product, business, registry }) {
    const run = (operation, mutation, maxResponseBytes, handler) => async (req, res) => {
        const { requestId, context, start } = res.locals.ttbRequest;
        let code = 'OK';
        try {
            if (req.get('X-TTB-Protocol') !== '1.0') throw new BusinessFailure('PROTOCOL_INCOMPATIBLE');
            if (mutation && !mutationGate(req, config.policy.core.allowedOrigins))
                throw new BusinessFailure('CSRF_REJECTED');
            const capability = await registry.capability(context, 'business.collections');
            if (capability?.operations.find(item => item.id === operation)?.available !== true)
                throw new BusinessFailure('CAPABILITY_UNAVAILABLE');
            const result = await handler(req, context);
            return send(res, 200, result, requestId, true, maxResponseBytes);
        } catch (error) {
            code = error instanceof BusinessFailure ? error.code : 'BUSINESS_UNAVAILABLE';
            const statusCode = STATUS_CODES[code] || 503;
            return send(res, statusCode, failure(code, '业务集合操作失败'), requestId, true, 4096);
        } finally {
            logger.info?.({ service: product, time: new Date().toISOString(), severity: 'info', requestId,
                moduleId: 'business', operation,
                durationMs: now() - start, code, outcome: 'notApplicable' });
        }
    };

    const jsonBody = (req, expectedKeySets, maxBytes) => {
        const allowed = Array.isArray(expectedKeySets) ? expectedKeySets : [expectedKeySets];
        if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers?.['content-type'] || '')
            || !req.body || typeof req.body !== 'object' || Array.isArray(req.body)
            || !allowed.includes(Object.keys(req.body).sort().join(','))
            || Buffer.byteLength(JSON.stringify(req.body)) > maxBytes) {
            throw new BusinessFailure('INVALID_REQUEST');
        }
        return req.body;
    };

    router.get('/v1/business/collections/:namespace/meta', run('meta', false, 4096, (req, context) =>
        business.meta(context, req.params.namespace, Number(req.query?.schemaVersion))));
    router.post('/v1/business/collections/:namespace/wear-cutover', run('wearCutover', true, 4096, (req, context) => {
        const body = jsonBody(req, [
            'clearLegacyWearStates,expectedRevision,schemaVersion',
            'chatScopeRewrites,clearLegacyWearStates,expectedRevision,schemaVersion',
        ], 512 * 1024);
        return business.wearCutover(context, req.params.namespace, body.schemaVersion, body.expectedRevision, {
            clearLegacyWearStates: body.clearLegacyWearStates,
            chatScopeRewrites: body.chatScopeRewrites ?? [],
        });
    }));
    router.get('/v1/business/collections/:namespace', run('read', false, MAX_BUSINESS_BYTES + 65536, (req, context) =>
        business.read(context, req.params.namespace, Number(req.query?.schemaVersion))));
    router.put('/v1/business/collections/:namespace', run('commit', true, MAX_BUSINESS_BYTES + 65536, (req, context) => {
        const body = jsonBody(req, 'document,revision,schemaVersion', MAX_BUSINESS_BYTES + 4096);
        return business.commit(context, req.params.namespace, body.schemaVersion, body.revision, body.document);
    }));
}
