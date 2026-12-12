// Accept both host-parsed JSON and an unread stream. The domain supplies
// the byte budget and error vocabulary; protocol and mutation gates run first.
export async function readJsonBody(req, limit, fail, sizeCode = 'INVALID_REQUEST') {
    if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers?.['content-type'] || '')) fail('INVALID_REQUEST');
    let body = req.body;
    if (body === undefined) {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
            bytes += chunk.length;
            if (bytes > limit) fail(sizeCode);
            chunks.push(chunk);
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { fail('INVALID_REQUEST'); }
    }
    if (Buffer.byteLength(JSON.stringify(body) || '') > limit) fail(sizeCode);
    return body;
}
