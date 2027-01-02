import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { documentConsumers, recordConsumers } from '../src/account-consumers.js';

function parseBytes(spec) {
    const m = /^(\d+)\s+(KiB|MiB)$/.exec(spec.trim());
    assert.ok(m, `Invalid byte budget cell: "${spec}"`);
    const n = Number(m[1]);
    return m[2] === 'KiB' ? n * 1024 : n * 1024 * 1024;
}

function extractTableRows(markdown, headingRegex) {
    const match = headingRegex.exec(markdown);
    assert.ok(match, `Missing heading ${headingRegex}`);
    const after = markdown.slice(match.index + match[0].length);
    const lines = after.split(/\r?\n/);
    const rows = [];
    let inTable = false;
    for (const line of lines) {
        if (line.startsWith('|')) {
            inTable = true;
            rows.push(line.split('|').slice(1, -1).map(cell => cell.trim()));
        } else if (inTable) {
            break;
        }
    }
    assert.ok(rows.length >= 3, `Expected markdown table under ${headingRegex}`);
    return rows.slice(2); // drop header + alignment rows
}

test('protocol/README.md consumer tables stay in exact parity with production account-consumers registry', () => {
    const protocolPath = path.join(import.meta.dirname, '../protocol/README.md');
    const md = readFileSync(protocolPath, 'utf8');

    const docHeading = /### Registered Account Document Consumers \((\d+)\)/;
    assert.equal(Number(docHeading.exec(md)?.[1]), documentConsumers.length);
    const docRows = extractTableRows(md, docHeading);
    assert.deepEqual(
        docRows.map(cols => ({
            id: cols[0].replaceAll('`', ''),
            schemaVersion: Number(cols[1]),
            maxBytes: parseBytes(cols[2]),
        })),
        documentConsumers.map(c => ({
            id: c.id,
            schemaVersion: c.schemaVersion,
            maxBytes: c.maxBytes,
        })),
    );

    const recHeading = /### Registered Account Record Consumers \((\d+)\)/;
    assert.equal(Number(recHeading.exec(md)?.[1]), recordConsumers.length);
    const recRows = extractTableRows(md, recHeading);
    assert.deepEqual(
        recRows.map(cols => {
            const [perRecord, countPart, totalStorage] = cols[3].split('/').map(s => s.trim());
            const countMatch = /^([\d,]+)(?:\s+\(\+([\d,]+)\s+tombstones\))?$/.exec(countPart);
            assert.ok(countMatch, `Invalid record count cell: "${countPart}"`);
            const parsed = {
                id: cols[0].replaceAll('`', ''),
                schemaVersion: Number(cols[1]),
                deletable: cols[2] === 'yes',
                maxBytes: parseBytes(perRecord),
                maxRecords: Number(countMatch[1].replaceAll(',', '')),
                maxStorageBytes: parseBytes(totalStorage),
            };
            if (countMatch[2]) {
                parsed.maxTombstones = Number(countMatch[2].replaceAll(',', ''));
            }
            return parsed;
        }),
        recordConsumers.map(c => {
            const expected = {
                id: c.id,
                schemaVersion: c.schemaVersion,
                deletable: Boolean(c.deletable),
                maxBytes: c.maxBytes,
                maxRecords: c.maxRecords,
                maxStorageBytes: c.maxStorageBytes,
            };
            if (c.maxTombstones !== undefined) {
                expected.maxTombstones = c.maxTombstones;
            }
            return expected;
        }),
    );
});
