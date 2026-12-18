'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mp = require('../lib/mimoPatches');

test('Mimo-Code upstream pin and eproject patches check passes', () => {
  const r = mp.checkMimoPatches();
  assert.equal(r.ok, true, (r.errors || []).join('; '));
  assert.equal(r.version, r.expectedVersion);
  assert.equal(r.patches.length, 2);
  assert.ok(r.patches.every((p) => p.exists && p.applied));
});

test('mimo patch check rejects missing patches', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eproject-mimo-'));
  const cfg = path.join(dir, 'packages', 'cli', 'src', 'config');
  fs.mkdirSync(cfg, { recursive: true });
  const manifest = mp.loadManifest();
  fs.writeFileSync(path.join(dir, 'packages', 'cli', 'package.json'), JSON.stringify({ version: manifest.version }));
  fs.writeFileSync(path.join(cfg, 'paths.ts'), 'export const directories = []\n');
  fs.writeFileSync(path.join(cfg, 'config.ts'), 'export function normalizeLoadedConfig() {}\n');
  const r = mp.checkMimoPatches({ root: dir });
  assert.equal(r.ok, false);
  assert.equal(r.versionOk, true);
  assert.equal(r.patches.filter((p) => !p.ok).length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});
