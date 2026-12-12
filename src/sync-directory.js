import { open } from 'node:fs/promises';

// Node on Windows cannot flush a directory handle. The caller still flushes
// regular files before rename. Never mask an I/O failure on POSIX or on files.
export async function syncDirectory(directory) {
    if (process.platform === 'win32') return;
    const handle = await open(directory, 'r');
    try { await handle.sync(); }
    finally { await handle.close(); }
}
