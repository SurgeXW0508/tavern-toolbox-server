import { after } from 'node:test';
import { rm, symlink } from 'node:fs/promises';

// Per-test after hooks run in registration order. Remove private fixture roots
// only after all per-test HTTP listeners, file handles and SQLite owners close.
const roots = new Set();
export function removeAfterTests(root) { roots.add(root); }
after(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true });
});

// A Windows account without the link privilege cannot create this fixture.
// Report that case separately; other setup errors and all Linux errors fail.
export async function fixtureLink(t, target, link, type = 'file') {
    try { await symlink(target, link, type); return true; }
    catch (error) {
        if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
        await t.test(type + ' symlink guard', { skip: 'Windows symlink permission unavailable' }, () => {});
        return false;
    }
}
