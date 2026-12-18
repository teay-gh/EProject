#!/usr/bin/env node
'use strict';

/**
 * Mimo-Code 上游固定 + 补丁工具（2026-12-16）。
 *
 *   npm run mimo:check         校验版本/两处 EProject 补丁是否存在（默认模式）
 *   npm run mimo:patch         对缺失的补丁执行 git apply（版本不符时拒绝）
 *
 * 仅改 Mimo-Code/ 下的两个源码文件；升级上游版本时先更新
 * `mimo-patches/upstream.json`（repo/tag/commit/version），再执行本工具，
 * 如补丁套不上请基于上游新源码更新 `mimo-patches/*.patch`。
 */

const path = require('path');
const { spawnSync } = require('child_process');
const mp = require('../lib/mimoPatches');

const args = process.argv.slice(2);
const wantApply = args.includes('--apply');
const di = args.indexOf('--dir');
const dirArg = di >= 0 ? args[di + 1] || '' : '';
const root = mp.findMimoDir(dirArg);

function runCheck() {
  return mp.checkMimoPatches({ root });
}

if (!wantApply) {
  const res = runCheck();
  console.log(mp.formatCheck(res));
  process.exit(res.ok ? 0 : 1);
}

let res = runCheck();
if (!res.manifest) {
  console.log(mp.formatCheck(res));
  process.exit(1);
}
if (!res.versionOk) {
  console.log(mp.formatCheck(res));
  console.error('\n版本与 mimo-patches/upstream.json 不一致：请先确认上游版本并更新清单/补丁，拒绝自动套用旧补丁。');
  process.exit(1);
}
if (res.ok) {
  console.log(mp.formatCheck(res));
  process.exit(0);
}

const parent = path.dirname(root);
const dirName = path.basename(root);
for (const p of res.patches) {
  if (p.ok) continue;
  if (!p.exists) {
    console.error(`✗ ${p.id} 目标文件不存在：${p.target}（换版本后目录结构变了？）`);
    process.exit(1);
  }
  const meta = (res.manifest.patches || []).find((x) => x && x.id === p.id);
  const patchFile = path.join(mp.ROOT, 'mimo-patches', String(meta.file || `${p.id}.patch`));
  const r = spawnSync('git', ['apply', '--directory=' + dirName, '--unsafe-paths', patchFile], {
    cwd: parent,
    encoding: 'utf8',
  });
  if (r.error) {
    console.error(`无法执行 git apply（需要本机有 git）：${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) {
    console.error(`应用 ${meta.file || p.id} 失败：\n${r.stderr || r.stdout || ''}`);
    console.error('请基于固定上游版本检查补丁文件（mimo-patches/upstream.json 与 mimo-patches/*.patch）。');
    process.exit(1);
  }
  console.log(`已应用 ${meta.file || p.id}`);
}

res = runCheck();
console.log(mp.formatCheck(res));
process.exit(res.ok ? 0 : 1);
