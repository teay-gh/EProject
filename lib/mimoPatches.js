'use strict';

/**
 * Mimo-Code 上游固定 + EProject 补丁校验（2026-12-16）。
 *
 * 固定流程：
 *   1. 上游仓库 / tag / commit / 包版本写在 `mimo-patches/upstream.json`；
 *   2. EProject 自己改引擎源码的两处补丁以 unified diff 存在 `mimo-patches/`；
 *   3. 引擎启动前（lib/mimo.js）和 `npm run mimo:check` 都用这里做同一份校验：
 *      版本必须等于固定版本，且两处补丁的代码特征都在。缺补丁就拒绝启动，
 *      避免 `MIMOCODE_HOME` 隔离失效或旧配置把引擎顶挂。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'mimo-patches', 'upstream.json');
const MIMO_DIRS = [path.join(ROOT, 'Mimo-Code')];

function findMimoDir(rootOverride) {
  if (rootOverride) return path.resolve(rootOverride);
  return MIMO_DIRS.find((d) => { try { return fs.existsSync(d); } catch { return false; } }) || MIMO_DIRS[0];
}

function loadManifest(manifestPath = MANIFEST_PATH) {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== 'object') throw new Error('manifest 不是对象');
  if (!obj.version || !obj.tag || !obj.commit || !Array.isArray(obj.patches)) {
    throw new Error('manifest 缺少 tag / commit / version / patches');
  }
  return obj;
}

/**
 * 两处补丁的「已生效」判定（看代码结构，不看注释里的固定文案，
 * 这样以后改注释不会误判；上游把逻辑改掉则会立即报缺失）。
 */
const PATCH_CHECKS = {
  '0001-isolation-paths': (src) => {
    // directories() 里 `~/.mimocode` 这段必须包在 `!Flag.MIMOCODE_HOME ? ... : []` 里面
    return /\.\.\.\(!Flag\.MIMOCODE_HOME\s*\?\s*yield\*\s*afs\.up\(\{\s*targets:\s*\["\.mimocode"\],\s*start:\s*Global\.Path\.home,[\s\S]{0,220}?stop:\s*Global\.Path\.home,\s*\}\)\s*:\s*\[\]\)/.test(src);
  },
  '0002-legacy-config-compat': (src) => {
    // normalizeLoadedConfig 里忽略已移除的旧键
    return /delete copy\.tool\b/.test(src) && /delete copy\.compose\b/.test(src);
  },
};

/**
 * 校验当前 Mimo-Code 源码。返回：
 *   { ok, root, manifest, version, expectedVersion, versionOk, patches:[{ id,target,exists,applied,ok }], errors:[] }
 */
function checkMimoPatches(opts = {}) {
  const root = findMimoDir(opts.root);
  const out = {
    ok: false,
    root,
    manifest: null,
    version: '',
    expectedVersion: '',
    versionOk: false,
    patches: [],
    errors: [],
  };
  let manifest = null;
  try {
    manifest = loadManifest(opts.manifestPath || MANIFEST_PATH);
    out.manifest = manifest;
  } catch (err) {
    out.errors.push(`无法读取固定上游清单 mimo-patches/upstream.json：${String((err && err.message) || err)}`);
    return out;
  }
  out.expectedVersion = String(manifest.version || '');
  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'cli', 'package.json'), 'utf8'));
  } catch { /* 下面按读不到处理 */ }
  out.version = String((pkg && pkg.version) || '');
  out.versionOk = !!out.version && out.version === out.expectedVersion;
  if (!out.versionOk) {
    out.errors.push(`Mimo-Code 源码版本 ${out.version || '(读不到 packages/cli/package.json)'} 与固定版本 ${out.expectedVersion} 不一致`);
  }
  for (const meta of manifest.patches) {
    const id = String((meta && meta.id) || '');
    const target = String((meta && meta.target) || '');
    const file = path.join(root, ...target.split('/').filter(Boolean));
    let src = '';
    try { src = fs.readFileSync(file, 'utf8'); } catch { /* 按不存在处理 */ }
    const exists = !!src;
    const fn = PATCH_CHECKS[id];
    const applied = exists && typeof fn === 'function' ? !!fn(src) : false;
    const rec = { id, file: String((meta && meta.file) || ''), target, exists, applied, ok: exists && applied };
    out.patches.push(rec);
    if (!exists) out.errors.push(`补丁 ${id} 目标文件不存在：${target}`);
    else if (!applied) out.errors.push(`补丁 ${id} 未应用或已被上游覆盖：${target}`);
  }
  out.ok = out.errors.length === 0;
  return out;
}

function formatCheck(res) {
  const m = res && res.manifest ? res.manifest : {};
  const lines = [];
  lines.push(`Mimo-Code 固定上游：${m.repo || '(未知仓库)'} ${m.tag || ''} @ ${m.commit || ''}`);
  lines.push(`版本：${res.version || '(读不到)'}（清单要求 ${res.expectedVersion || '(无)'}）${res.versionOk ? ' ✓' : ' ✗'}`);
  for (const p of res.patches || []) {
    lines.push(`${p.ok ? '✓' : '✗'} ${p.id} — ${p.target}${p.ok ? '' : p.exists ? '（未应用）' : '（文件不存在）'}`);
  }
  if (res.errors && res.errors.length) {
    lines.push('问题：');
    for (const e of res.errors) lines.push(`  - ${e}`);
  }
  lines.push(res.ok ? '结果：通过（固定版本匹配，两处 EProject 补丁均在）' : '结果：失败');
  return lines.join('\n');
}

module.exports = {
  ROOT,
  MANIFEST_PATH,
  findMimoDir,
  loadManifest,
  checkMimoPatches,
  formatCheck,
  PATCH_CHECKS,
};
