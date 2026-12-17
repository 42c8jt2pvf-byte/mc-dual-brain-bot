import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { validateCompanionRoles } from '../src/team/companion_roles.js';

const fixture = () => JSON.parse(fs.readFileSync(new URL('../profiles/companions.example.json', import.meta.url), 'utf8'));
test('the two-role example has distinct identities, ports, state and jobs', () => assert.equal(validateCompanionRoles(fixture()), true));
for (const [label, change, error] of [
  ['name case collision', r => r[1].name = r[0].name.toLowerCase(), /Duplicate Minecraft/],
  ['port collision', r => r[1].brainPort = r[0].bodyPort, /duplicate service port/],
  ['nested state', r => r[1].stateDir = r[0].stateDir + '/other', /overlap/],
  ['shared exclusive area', r => r[1].workAreas = [r[0].workAreas[0]], /shared exclusive/],
  ['exclusive handoff area', r => r[1].workAreas = [r[0].handoff.area], /shared handoff/],
  ['two senders', r => r[0].handoff.mode = 'deliver', /one deliverer/],
]) test('rejects ' + label, () => { const d=fixture();change(d.roles);assert.throws(() => validateCompanionRoles(d), error); });
