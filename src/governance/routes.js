import { BusinessFailure } from '../business/index.js';
import { WorldbookFailure } from '../worldbook/index.js';
import { MediaFailure } from '../media/index.js';
import { mutationGate } from '../security.js';

export function attachGovernanceRoutes(router, { config, send, failure, logger, now, product, governance }) {
    const governanceRoute = (operation, mutation = false) => async (req, res) => {
        const { requestId, context, start } = res.locals.ttbRequest;
        let code = 'OK';
        try {
            if (req.get('X-TTB-Protocol') !== '1.0') throw new MediaFailure('PROTOCOL_INCOMPATIBLE');
            if (mutation && !mutationGate(req, config.policy.core.allowedOrigins)) throw new MediaFailure('CSRF_REJECTED');
            if (mutation && (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers?.['content-type'] || '')
                || !req.body || typeof req.body !== 'object' || Array.isArray(req.body)
                || Buffer.byteLength(JSON.stringify(req.body)) > 8192)) throw new MediaFailure('INVALID_REQUEST');
            if (mutation && governance.requiresContext(req.body.providerId) && req.get('X-TTB-Context') !== context.contextId) throw new MediaFailure('CONTEXT_CHANGED');
            let result;
            if (operation === 'summary') result = await governance.summary(context);
            else if (operation === 'assets' || operation === 'groups' || operation === 'groupOverview') result = await governance[operation](context, req.query);
            else if (operation === 'detail') result = await governance.detail(context, req.params.id, req.query);
            else if (operation === 'group') result = await governance.group(context, req.params.provider, req.params.group, req.query);
            else if (operation === 'action') result = await governance.action(context, req.body);
            else if (operation === 'groupAction') result = await governance.groupAction(context, req.body);
            else {
                if (Object.keys(req.body).join(',') !== 'assetIds') throw new MediaFailure('INVALID_REQUEST');
                result = await governance.deleteBatch(context, req.body.assetIds);
            }
            return send(res, 200, result, requestId, true, 256 * 1024);
        } catch (error) {
            code = error instanceof MediaFailure || error instanceof BusinessFailure || error instanceof WorldbookFailure ? error.code : 'MEDIA_UNAVAILABLE';
            const statusCode = { INVALID_REQUEST: 400, PROTOCOL_INCOMPATIBLE: 409, CSRF_REJECTED: 403,
                MEDIA_NOT_FOUND: 404, REFERENCE_NOT_FOUND: 404, MEDIA_REFERENCED: 409,
                LOCALIZATION_NOT_FOUND: 404, LOCALIZATION_CONFLICT: 409, BUSINESS_CONFLICT: 409,
                HOST_IDENTITY_UNAVAILABLE: 409, LOCALIZATION_SCOPE_CONFLICT: 409,
                WORLDBOOK_MEDIA_CONFLICT:409, WORLDBOOK_VALIDATION:400, WORLDBOOK_NOT_FOUND:404, WORLDBOOK_MEDIA_UNAVAILABLE:422, CONTEXT_CHANGED:409,
                MEDIA_CORRUPT: 422, REFERENCE_ANALYSIS_INCOMPLETE: 503 }[code] || 503;
            return send(res, statusCode, failure(code, '媒体治理操作未完成'), requestId, true, 4096);
        } finally {
            logger.info?.({ service: product, time: new Date().toISOString(), severity: 'info', requestId,
                moduleId: 'governance', operation, durationMs: now() - start, code, outcome: 'notApplicable' });
        }
    };
    router.get('/v1/governance/summary', governanceRoute('summary'));
    router.get('/v1/governance/assets', governanceRoute('assets'));
    router.get('/v1/governance/groups', governanceRoute('groups'));
    router.get('/v1/governance/groupOverview', governanceRoute('groupOverview'));
    router.get('/v1/governance/assets/:id', governanceRoute('detail'));
    router.get('/v1/governance/groups/:provider/:group', governanceRoute('group'));
    router.post('/v1/governance/action', governanceRoute('action', true));
    router.post('/v1/governance/groupAction', governanceRoute('groupAction', true));
    router.post('/v1/governance/delete', governanceRoute('deleteBatch', true));
}
