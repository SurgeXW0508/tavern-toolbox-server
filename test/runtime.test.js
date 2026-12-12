import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CapabilityRegistry } from '../src/registry.js';
import { createCore } from '../src/core.js';
import { AudioReadSessions } from '../src/audio-assets/read-sessions.js';
import { readJsonBody } from '../src/transport/json-body.js';
import { init, exit } from '../index.js';

test('AI reads never probe unrelated stores, status still discovers them', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ttb-runtime-'));
    let probes = 0;
    const core = await createCore({ registerModules(registry) {
        registry.register({ id: 'unrelated', version: '1', capabilities: [],
            health() { probes++; return { state: 'ready' }; } });
    } });
    try {
        let auth, read;
        core.attach({ use(fn) { auth ??= fn; }, get(route, fn) {
            if (route === '/v1/ai/connections') read = fn;
        }, post() {}, put() {}, delete() {} });
        const res = { locals: {}, setHeader() {}, status(code) { this.code = code; return this; },
            type() { return this; }, send(payload) { this.body = JSON.parse(payload); } };
        const req = { user: { profile: { handle: 'fixture' }, directories: { root } },
            get(key) { return key === 'X-TTB-Protocol' ? '1.0' : res.locals.ttbRequest.context.contextId; } };
        auth(req, res, () => {});
        for (let i = 0; i < 3; i++) {
            await read(req, res);
            assert.equal(res.code, 200);
            assert.deepEqual(res.body.data.profiles, []);
        }
        assert.equal(probes, 0);
        assert.deepEqual(await readdir(path.join(root, 'tavern-toolbox-server')), ['ai-connections-v1']);
        const status = await core.status(res.locals.ttbRequest.context);
        assert.ok(status.capabilities.some(c => c.id === 'account.documents'));
        assert.equal(probes, 1);
    } finally {
        await core.shutdown();
        await rm(root, { recursive: true, force: true });
    }
});

test('target lookup shares snapshot rules and reads fresh per-user availability', async () => {
    const r = new CapabilityRegistry();
    let other = 0;
    const cap = { id: 'one.read', contract: { major: 1 }, operations: [{ id: 'read' }],
        operationAvailability: c => ({ read: { available: c.allowed, reasonCode: 'DENIED' } }) };
    r.register({ id: 'one', version: '1', health: c => ({ state: c.state }), capabilities: [
        cap, { ...cap, id: 'one.other', operationAvailability() { other++; } },
    ] });
    await r.initialize();
    for (const c of [{ state: 'ready', allowed: true }, { state: 'degraded', allowed: false }, { state: 'unavailable' }]) {
        const count = other;
        const actual = await r.capability(c, cap.id);
        assert.equal(other, count);
        assert.deepEqual(actual, (await r.snapshot(c)).capabilities[0]);
    }
    assert.equal(await r.capability({}, 'missing'), undefined);
    await r.shutdown();
    assert.equal((await r.capability({}, cap.id)).operations[0].available, false);
});

test('failed acquisition rolls back, shutdown follows reverse initialization even if one close throws', async () => {
    const r = new CapabilityRegistry(), events = [];
    const add = (id, dependsOn = []) => r.register({ id, version: '1', dependsOn, capabilities: [],
        initialize() { if (id === 'failed') throw Error('fixture'); },
        shutdown() { events.push(id); if (id === 'child') throw Error('fixture'); },
    });
    add('child', ['parent']); add('parent'); add('failed');
    await r.initialize();
    assert.deepEqual(events, ['failed']);
    await Promise.all([r.shutdown(), r.shutdown()]);
    assert.deepEqual(events, ['failed', 'child', 'parent']);
});

test('failed host attachment releases the core and leaves no usable router', async () => {
    let auth;
    await assert.rejects(init({ use(fn) { auth = fn; }, get() { throw Error('attach'); } }), /attach/);
    try {
        let code;
        auth({ user: { profile: { handle: 'fixture' }, directories: { root: tmpdir() } } },
            { locals: {}, setHeader() {}, status(n) { code = n; return this; }, type() { return this; }, send() {} },
            () => assert.fail('failed router is still active'));
        assert.equal(code, 503);
    } finally { await exit(); }
});

test('audio sweep exists only while a page is retained', async () => {
    let clock = 0;
    const reads = new AudioReadSessions({ now: () => clock });
    try {
        assert.ok(!reads.timer);
        await reads.read({ userRoot: 'u', contextId: 'id' }, { key: 'assets', capture: () => ({}),
            build: () => ({ rows: Array(51).fill(1) }), view: () => true });
        assert.ok(reads.timer);
        clock = 61000;
        reads.sweep();
        assert.ok(!reads.timer);
    } finally { await reads.close(); }
});

test('a late initializer sees cancellation and releases its resource exactly once', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const r = new CapabilityRegistry();
    let acquired, resolveStart, signal, cleaned = 0;
    const wait = new Promise(resolve => { acquired = resolve; });
    const started = new Promise(resolve => { resolveStart = resolve; });
    r.register({ id: 'late', version: '1', capabilities: [],
        initialize(s) { signal = s; resolveStart(); return wait; },
        shutdown() { cleaned++; },
    });
    const init = r.initialize();
    await started;
    t.mock.timers.tick(3001);
    await init;
    assert.ok(signal.aborted);
    assert.equal((await r.snapshot({})).modules[0].state, 'unavailable');
    await r.shutdown();
    acquired();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cleaned, 1);
});

test('concurrent host initialization owns a single core and exit allows a fresh mount', async () => {
    const router = { use() {}, get() {}, post() {}, put() {}, delete() {} };
    try {
        const first = init(router);
        await assert.rejects(init(router), /PLUGIN_ALREADY_INITIALIZED/);
        await Promise.all([first, exit()]);
        await init(router);
    } finally { await exit(); }
});

test('parsed and streamed account JSON share UTF-8 budgets and domain errors', async () => {
    const headers = { 'content-type': 'application/json; charset=utf-8' };
    const body = { value: '中文' }, bytes = Buffer.from(JSON.stringify(body));
    const fail = code => { throw Error(code); };
    for (const req of [{ headers, body }, { headers, async *[Symbol.asyncIterator]() {
        yield bytes.subarray(0, 12);
        yield bytes.subarray(12);
    } }]) {
        assert.deepEqual(await readJsonBody(req, bytes.length, fail), body);
        await assert.rejects(readJsonBody(req, bytes.length - 1, fail, 'TOO_LARGE'), /TOO_LARGE/);
    }
    await assert.rejects(readJsonBody({ headers: {}, body }, 100, fail), /INVALID_REQUEST/);
    await assert.rejects(readJsonBody({ headers, async *[Symbol.asyncIterator]() {
        yield Buffer.from('{');
    } }, 100, fail), /INVALID_REQUEST/);
});

test('shutdown during initialization cancels acquisition and drains once before dependencies', async () => {
    const r = new CapabilityRegistry(), events = [];
    const start = Promise.withResolvers(), finish = Promise.withResolvers();
    r.register({ id: 'parent', version: '1', capabilities: [], shutdown() { events.push('parent'); } });
    r.register({ id: 'slow', version: '1', capabilities: [], dependsOn: ['parent'],
        initialize(signal) { start.resolve(signal); return finish.promise; },
        shutdown() { events.push('slow'); } });
    r.register({ id: 'unused', version: '1', capabilities: [], initialize() { events.push('unexpected'); } });
    const init = r.initialize(), signal = await start.promise;
    const closing = r.shutdown();
    finish.resolve();
    await Promise.all([init, closing, r.shutdown()]);
    assert.deepEqual(events, ['slow', 'parent']);
    assert.ok(signal.aborted);
    assert.ok((await r.snapshot({})).modules.every(m => m.state === 'stopping'));
    await assert.rejects(r.initialize(), /REGISTRY_SEALED/);
});

test('module errors matching timeout text still finish rollback before the next module', async () => {
    const r = new CapabilityRegistry(), events = [];
    r.register({ id: 'failed', version: '1', capabilities: [],
        initialize() { throw Error('TIME_BUDGET_EXCEEDED'); },
        async shutdown() { await new Promise(resolve => setImmediate(resolve)); events.push('released'); } });
    r.register({ id: 'next', version: '1', capabilities: [], initialize() { events.push('next'); } });
    await r.initialize();
    await r.shutdown();
    assert.deepEqual(events, ['released', 'next']);
});

test('immediate shutdown skips modules that have not started', async () => {
    const r = new CapabilityRegistry(), events = [];
    r.register({ id: 'unused', version: '1', capabilities: [],
        initialize() { events.push('init'); }, shutdown() { events.push('close'); } });
    await Promise.all([r.initialize(), r.shutdown()]);
    assert.deepEqual(events, []);
    assert.equal((await r.snapshot({})).modules[0].state, 'stopping');
});
