const ID = /^[a-z][a-z0-9.-]*$/;
const CAPABILITY_ID = /^[a-z][a-zA-Z0-9.-]*$/;
const STATES = new Set(['ready', 'degraded', 'unavailable', 'disabled', 'initializing', 'stopping']);
class BudgetExceededError extends Error {}
function bounded(call, milliseconds) {
    let timer;
    return Promise.race([Promise.resolve().then(call), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new BudgetExceededError('TIME_BUDGET_EXCEEDED')), milliseconds);
    })]).finally(() => clearTimeout(timer));
}

// Internal registration only. The server never loads modules supplied by the browser.
export class CapabilityRegistry {
    #definitions = new Map();
    #errors = new Map();
    #states = new Map();
    #sealed = false;
    #owners = new Map();
    #initialized = [];
    #closing;
    #starting;
    #acquisition;

    register(definition) {
        if (this.#sealed) throw new Error('REGISTRY_SEALED');
        if (!definition || !ID.test(definition.id || '') || typeof definition.version !== 'string'
            || !Array.isArray(definition.dependsOn || []) || !Array.isArray(definition.capabilities || [])) throw new Error('INVALID_MODULE');
        if (this.#definitions.has(definition.id)) {
            this.#errors.set(definition.id, 'DUPLICATE_MODULE_ID');
            return;
        }
        this.#definitions.set(definition.id, definition);
    }

    async initialize() {
        if (this.#sealed) throw new Error('REGISTRY_SEALED');
        this.#sealed = true;
        this.#starting = Promise.resolve().then(() => this.#initialize());
        return this.#starting;
    }

    async #initialize() {
        const owners = this.#owners;
        for (const [id, module] of this.#definitions) {
            for (const capability of module.capabilities) {
                if (!capability || !CAPABILITY_ID.test(capability.id || '') || !capability.contract
                    || capability.contract.major !== 1 || !Array.isArray(capability.operations)) {
                    this.#errors.set(id, 'INVALID_CAPABILITY');
                    continue;
                }
                const owner = owners.get(capability.id);
                if (owner) { this.#errors.set(id, 'DUPLICATE_CAPABILITY'); this.#errors.set(owner, 'DUPLICATE_CAPABILITY'); }
                else owners.set(capability.id, id);
            }
        }
        const pending = new Set(this.#definitions.keys());
        while (pending.size) {
            let progressed = false;
            for (const id of [...pending]) {
                if (this.#closing) return;
                const module = this.#definitions.get(id);
                if (module.dependsOn?.some(dep => pending.has(dep))) continue;
                pending.delete(id);
                progressed = true;
                const dependencyFailed = module.dependsOn?.some(dep => !this.#definitions.has(dep) || this.#states.get(dep)?.state !== 'ready');
                const reasonCode = this.#errors.get(id) || (dependencyFailed ? 'DEPENDENCY_UNAVAILABLE' : null);
                if (reasonCode) { this.#states.set(id, { state: 'unavailable', reasonCode }); continue; }
                const controller = new AbortController();
                this.#acquisition = controller;
                const pendingInit = Promise.resolve().then(() => {
                    controller.signal.throwIfAborted();
                    return module.initialize?.(controller.signal);
                });
                try {
                    await bounded(() => pendingInit, 3000);
                    this.#initialized.push(module);
                    if (this.#closing) return;
                    this.#states.set(id, { state: 'ready', reasonCode: null });
                } catch (error) {
                    controller.abort();
                    if (!this.#closing) this.#states.set(id, { state: 'unavailable', reasonCode: 'MODULE_INITIALIZATION_FAILED' });
                    // A timed-out acquisition may still publish a handle. Dispose it on settlement.
                    if (error instanceof BudgetExceededError) {
                        const release = () => this.#release(module);
                        pendingInit.then(release, release);
                    } else await this.#release(module);
                } finally { this.#acquisition = null; }
            }
            if (!progressed) {
                for (const id of pending) this.#states.set(id, { state: 'unavailable', reasonCode: 'DEPENDENCY_CYCLE' });
                break;
            }
        }
    }

    snapshot(context) { return this.#describe(context); }

    // Same health and operation checks as status, scoped to this one request.
    async capability(context, name) {
        const owner = this.#owners.get(name);
        if (!owner) return undefined;
        const result = await this.#describe(context, owner, name);
        return result.capabilities[0];
    }

    async #describe(context, owner, name) {
        const modules = [];
        const capabilities = [];
        for (const [id, module] of owner ? [[owner, this.#definitions.get(owner)]] : this.#definitions) {
            let { state, reasonCode } = this.#states.get(id) || { state: 'initializing', reasonCode: null };
            if (state === 'ready' && module.health) {
                try {
                    const health = await bounded(() => module.health(context), 250);
                    if (!health || !STATES.has(health.state)) throw new Error('invalid health');
                    state = health.state;
                    reasonCode = health.reasonCode || null;
                } catch { state = 'unavailable'; reasonCode = 'MODULE_HEALTH_FAILED'; }
            }
            modules.push({ id, version: module.version, state, reasonCode });
            for (const capability of module.capabilities) {
                if (owner && capability?.id !== name) continue;
                if (!CAPABILITY_ID.test(capability?.id || '') || !capability?.contract || !Array.isArray(capability.operations)) continue;
                const available = state === 'ready' || state === 'degraded';
                let operationAvailability = {};
                if (available && typeof capability.operationAvailability === 'function') {
                    try { operationAvailability = await bounded(() => capability.operationAvailability(context), 250); }
                    catch { operationAvailability = Object.fromEntries(capability.operations.map(op =>
                        [op.id, { available: false, reasonCode: 'MODULE_HEALTH_FAILED' }])); }
                }
                capabilities.push({ id: capability.id, moduleId: id, contract: capability.contract,
                    state, reasonCode, operations: capability.operations.map(operation => ({
                        id: operation.id, available: available && operation.available !== false
                            && operationAvailability?.[operation.id]?.available !== false,
                        reasonCode: available && operation.available !== false
                            && operationAvailability?.[operation.id]?.available !== false ? null
                            : operationAvailability?.[operation.id]?.reasonCode || reasonCode || operation.reasonCode || 'CAPABILITY_UNAVAILABLE',
                    })), limits: capability.limits || {}, constraints: capability.constraints || {} });
            }
        }
        return { modules, capabilities };
    }

    async #release(module) {
        try { await bounded(() => module.shutdown?.(), 3000); }
        catch { /* One failed close must not prevent the remaining releases. */ }
    }

    shutdown() {
        if (!this.#closing) {
            for (const id of this.#definitions.keys()) this.#states.set(id, { state: 'stopping', reasonCode: null });
            this.#sealed = true;
            this.#closing = this.#drain();
            this.#acquisition?.abort();
        }
        return this.#closing;
    }

    async #drain() {
        // Let the bounded acquisition finish or roll back before its dependencies close.
        try { await this.#starting; } catch { /* initialize() reports the failure. */ }
        for (const module of this.#initialized.reverse()) await this.#release(module);
        this.#initialized.length = 0;
    }
}
