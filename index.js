import { createCore, PRODUCT } from './src/core.js';

export const info = {
    id: PRODUCT,
    name: 'Tavern Toolbox Server',
    description: 'Optional server capabilities for Tavern Toolbox.',
};

let instance;
export async function init(router) {
    if (instance) throw new Error('PLUGIN_ALREADY_INITIALIZED');
    instance = createCore().then(async core => {
        try {
            core.attach(router);
            return core;
        } catch (error) {
            await core.shutdown();
            throw error;
        }
    });
    try { await instance; }
    catch (error) { instance = null; throw error; }
}

export async function exit() {
    const current = instance;
    if (!current) return;
    const core = await current.catch(() => null);
    await core?.shutdown();
    if (instance === current) instance = null;
}
