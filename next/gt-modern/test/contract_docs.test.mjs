import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// G2: the prose contract and the machine-readable validator must not drift on
// the fields that make M1/M2 falsifiable. This is intentionally a string check,
// not a full parser: it catches "we changed the code but forgot the doc".
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const contract = fs.readFileSync(path.join(root, 'contract/CONTRACT.md'), 'utf8');
const types = fs.readFileSync(path.join(root, 'contract/v1/types.mjs'), 'utf8');

const requiredDoc = [
    'ssh -N -L 38781:127.0.0.1:38781',
    '/server',
    '/players?name=',
    '/block?',
    '/world?',
    'session',
    'source:pack|server',
    'validateMachine',
    'steamPerTick',
    'circuit',
];

test('CONTRACT.md keeps the topology, authoritative state and evidence rules', () => {
    for (const needle of requiredDoc) {
        assert.ok(contract.includes(needle), `CONTRACT.md is missing ${needle}`);
    }
});

test('types.mjs exposes the machine/server/player/checks validators', () => {
    for (const name of ['validateMachine', 'validateServer', 'validatePlayerAuthority', 'validateBlock', 'validateWorld', 'validateCheck', 'validateEvent', 'validateAcceptance']) {
        assert.ok(types.includes(`export function ${name}`), `types.mjs is missing ${name}`);
    }
    assert.ok(types.includes('WORLD_ACTION_KINDS'), 'types.mjs is missing WORLD_ACTION_KINDS');
    assert.ok(types.includes("source === 'pack'"), 'types.mjs must require a pack/server check for world actions');
});
