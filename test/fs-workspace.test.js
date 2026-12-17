'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fsWorkspace = require('../lib/fsWorkspace');

function tmpTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-fs-test-'));
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'a.js'), 'a'.repeat(100));
  fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'b'.repeat(100));
  return root;
}

test('readTree is async, bounded, and reports truncation', async () => {
  const root = tmpTree();
  try {
    const r = await fsWorkspace.readTree(root, { maxFiles: 1, maxNodes: 10, maxDepth: 4 });
    assert.equal(r.ok, true);
    assert.equal(r.truncated, true);
    assert.ok(r.nodes.some((n) => n.name === 'a.js'));
    assert.ok(!r.nodes.some((n) => n.name === 'b.txt'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readFileHead reads only the requested prefix', async () => {
  const root = tmpTree();
  try {
    const p = path.join(root, 'a.js');
    const r = await fsWorkspace.readFileHead(p, 7);
    assert.equal(r.ok, true);
    assert.equal(r.bytes, 7);
    assert.equal(r.content, 'aaaaaaa');
    assert.equal(r.size, 100);
    assert.equal(r.truncated, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listDir is async and returns sorted files/dirs', async () => {
  const root = tmpTree();
  try {
    const r = await fsWorkspace.listDir(root);
    assert.equal(r.ok, true);
    assert.ok(r.entries.some((e) => e.name === 'a.js' && e.isDir === false));
    assert.ok(r.entries.some((e) => e.name === 'sub' && e.isDir === true));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('path containment rejects sibling-prefix directories', () => {
  const policy = require('../lib/fsPolicy');
  assert.equal(policy.inside('D:\\Project\\a.kicad_sch', 'D:\\Project'), true);
  assert.equal(policy.inside('D:\\Project2\\a.kicad_sch', 'D:\\Project'), false);
  assert.equal(policy.inside('D:\\Project\\..\\Project2\\x', 'D:\\Project'), false);
});
