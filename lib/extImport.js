'use strict';
/**
 * 「设置 → 扩展」的后端：把本机 VS Code 已装的扩展，按用户定的规则**审查后**导入内置工作台。
 *
 * 用户的规则（2026-10-12）：
 *   「审查 open vsx 和 MS 商城都有的拓展才允许导入，如果是 MS 商城独有的不允许导入」
 *   → 每条扩展同时查两个市场：
 *       两个都查得到            → 允许导入
 *       MS 有、Open VSX 没有    → 不允许（MS 商城独有）
 *       Open VSX 有、MS 查不到  → 不允许（按「都有的才允许」这条字面规则）
 *       两边都查不到            → 不允许（无法核验来源）
 *   审查结果按 `<id>@<version>` 缓存 7 天（可在界面点「重新审查」强制刷新）。
 *
 * 导入 = 在**内置工作台的 profile** 里建一条**目录联接（junction，不复制、不占空间）**指向
 * 本机那份扩展目录，并按 VS Code 的约定登记到 profile 的 `extensions.json`
 * （登记格式与 lib/workbenchExt.js registerExtension() 一致，code-server 4.138 认这个格式）。
 * 全程**只读**用户的 `~/.vscode/extensions`，绝不改动它；移除时只删 profile 里的联接。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const vscodium = require('./vscodium');

const LOCAL_ROOT = path.join(os.homedir(), '.vscode', 'extensions');
const STATE_FILE = 'eproject-ext-import.json';
/** 用户 2026-12-10：按项目启停扩展时，停用的扩展目录挪到 profile 下这个兄弟目录（不删），
 *  重新启用时原样挪回来。放 extensions 外面，工作台/市场列表都不会把它当成已安装扩展。 */
const STASH_DIR = 'extensions-off';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NATIVE_EXT = ['.node', '.exe', '.dll', '.so', '.dylib'];

function profileRoot() {
  return vscodium.userDataRoot();
}
function extDir() {
  return path.join(profileRoot(), 'extensions');
}
function stashDir() {
  return path.join(profileRoot(), STASH_DIR);
}
function statePath() {
  return path.join(profileRoot(), STATE_FILE);
}
function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    return { imported: s.imported || {}, review: s.review || {} };
  } catch {
    return { imported: {}, review: {} };
  }
}
function writeState(s) {
  try {
    fs.mkdirSync(profileRoot(), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(s, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 状态文件的「读-改-写」：**写之前重读一遍文件**，只合并自己动过的那几个字段。
 *  为什么非这样不可：审查（review）要连网跑几十秒，期间用户可能已经导入/移除了 ——
 *  要是拿着开工时那份快照整份写回，就会把期间的变化抹掉
 *  （实测踩到过：导入记录被审查那次写盘抹掉 → 明明有联接有登记，状态球却变红）。 */
function mergeState(mutate) {
  const fresh = readState();
  mutate(fresh);
  writeState(fresh);
  return fresh;
}

/** 目录里有没有平台专用二进制（有的话，只有同平台宿主跑得动）。最多看 4000 个文件，别扫穿 2.6 GB。 */
function hasNative(dir, budget) {
  const stack = [{ d: dir, depth: 0 }];
  let seen = 0;
  while (stack.length) {
    const { d, depth } = stack.pop();
    if (depth > 3) continue;
    let names;
    try {
      names = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of names) {
      if (e.name === 'node_modules' && depth >= 2) continue; // node_modules 太深，只看两层
      if (e.isDirectory()) {
        stack.push({ d: path.join(d, e.name), depth: depth + 1 });
      } else {
        if (++seen > 4000) return false;
        const low = e.name.toLowerCase();
        if (NATIVE_EXT.some((x) => low.endsWith(x))) return true;
      }
    }
  }
  return false;
}

/** 扫本机 VS Code 的扩展目录。目录名 = `<publisher>.<name>-<version>[-<platform>]`，以 package.json 为准。 */
function scanLocal() {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(LOCAL_ROOT);
  } catch {
    return out;
  }
  const state = readState();
  const reg = regMap();
  for (const folder of names) {
    if (folder.startsWith('.')) continue; // .obsolete / .init 之类的簿记目录
    const full = path.join(LOCAL_ROOT, folder);
    let isDir = false;
    try {
      isDir = fs.statSync(full).isDirectory();
    } catch {}
    if (!isDir) continue;
    let pkg = null;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(full, 'package.json'), 'utf8'));
    } catch {}
    const m = /^(.+?)\.([^.]+)-(\d+\.\d+\.\d+[^-]*)(?:-(.+))?$/.exec(folder);
    const name = (pkg && pkg.name) || (m ? m[2] : '');
    const version = (pkg && pkg.version) || (m ? m[3] : '');
    const platform = m && m[4] ? m[4] : '';
    const publisher = (pkg && pkg.publisher) || (m ? m[1].split('.').pop() : '');
    if (!publisher || !name) continue;
    const id = `${publisher}.${name}`.toLowerCase();
    const importedRec = state.imported[id];
    // 三件事都成立才算「已导入且一致」：profile 里有那一份、extensions.json 有登记、状态里有记录。
    // 用户要的状态球就按这个来：全对 → 绿；有那份但对不上 → 红；没有那份 → 没球。
    // 注意：profile 里的目录名可能和本机 VS Code 现在的目录名不同（VS Code 升级过、extGate 把联接重指到
    // 新版本、或重新导入过）—— 以 extensions.json 的 relativeLocation 为准，其次已导入记录里的 folder。
    const profileFolder = reg.get(id) || (importedRec && importedRec.folder) || folder;
    const dest = path.join(extDir(), profileFolder);
    const present = fs.existsSync(dest);
    // 被「项目扩展设置」停用的：目录在 extensions-off 里 —— 仍然是已导入，只是当前停用。
    const stashed = !present && fs.existsSync(path.join(stashDir(), profileFolder));
    const registered = reg.has(id);
    const recorded = !!importedRec;
    const status = !present && !stashed ? 'none' : (registered || stashed) && recorded ? 'ok' : 'bad';
    out.push({
      id,
      publisher,
      name,
      version,
      platform,
      folder,
      displayName: (pkg && (pkg.displayName || pkg.name)) || name,
      engines: (pkg && pkg.engines) || {},
      extensionKind: (pkg && pkg.extensionKind) || null,
      hasNative: hasNative(full, 0),
      present: present || stashed,
      disabled: stashed,
      registered,
      recorded,
      linked: present || stashed,
      status,
      imported: present || stashed,
      importedAt: importedRec ? importedRec.at : null,
      review: state.review[`${id}@${version}`] || null,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** extensions.json 里登记着的扩展 id 集合（小写）。 */
function regIds() {
  return new Set(regMap().keys());
}

/** extensions.json：id（小写）→ relativeLocation（profile 里的真实目录名）。 */
function regMap() {
  const regPath = path.join(extDir(), 'extensions.json');
  const map = new Map();
  try {
    const list = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    for (const e of Array.isArray(list) ? list : []) {
      const id = e && e.identifier && e.identifier.id;
      if (id) map.set(String(id).toLowerCase(), String(e.relativeLocation || ''));
    }
  } catch {}
  return map;
}

/* ------------------------------ 网络：查两个市场 ------------------------------ */

function request(url, timeout = 15000, hop = 0) {
  return new Promise((resolve) => {
    let req;
    try {
      req = https.get(
        url,
        {
          timeout,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
            Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
          },
        },
        (res) => {
          const { statusCode, headers } = res;
          if (statusCode >= 300 && statusCode < 400 && headers.location && hop < 3) {
            res.resume();
            return resolve(request(new URL(headers.location, url).toString(), timeout, hop + 1));
          }
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d) => {
            if (body.length < 200000) body += d;
          });
          res.on('end', () => resolve({ status: statusCode, body }));
        }
      );
    } catch (e) {
      return resolve({ status: 0, body: '', error: e.message });
    }
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, body: '', error: e.message }));
  });
}

/** Open VSX：官方 API，200=有（顺带拿版本），404=没有。 */
async function openVsxLookup(id) {
  const i = id.indexOf('.');
  if (i <= 0) return { ok: false, why: 'bad-id' };
  const url = `https://open-vsx.org/api/${encodeURIComponent(id.slice(0, i))}/${encodeURIComponent(id.slice(i + 1))}`;
  const r = await request(url);
  if (r.status === 200) {
    let ver = '';
    try {
      ver = JSON.parse(r.body).version || '';
    } catch {}
    return { ok: true, version: ver, url };
  }
  if (r.status === 404) return { ok: false, why: 'not-found' };
  return { ok: false, why: r.error || `http-${r.status}` };
}

/** MS 商城：没有官方免密钥的查询接口，用扩展详情页的存在性（200/404）判断。 */
async function msLookup(id) {
  const url = `https://marketplace.visualstudio.com/items?itemName=${encodeURIComponent(id)}`;
  const r = await request(url);
  if (r.status === 200) return { ok: true, url };
  if (r.status === 404 || r.status === 410) return { ok: false, why: 'not-found' };
  return { ok: false, why: r.error || `http-${r.status}` };
}

/** 用户的规则：两个市场都有的才允许导入。 */
function judge(ovs, ms) {
  if (ovs.ok && ms.ok) return { allow: true, code: 'both', label: '双市场都有 → 允许导入' };
  if (!ovs.ok && ms.ok) return { allow: false, code: 'ms-only', label: 'MS 商城独有 → 不允许导入' };
  if (ovs.ok && !ms.ok) return { allow: false, code: 'ovs-only', label: '仅 Open VSX 有 → 不允许导入（你定的规则是两边都有才放行）' };
  return { allow: false, code: 'unknown', label: '两个市场都查不到 → 不允许导入' };
}

/** 审查若干 id（并发 4），结果写回缓存。force=true 时忽略缓存重查。 */
async function review(ids, force) {
  const state = readState();
  const local = scanLocal();
  const byId = new Map(local.map((x) => [x.id, x]));
  const out = {};
  const queue = [];
  for (const rawId of ids) {
    const id = String(rawId || '').toLowerCase();
    const item = byId.get(id);
    if (!item) continue;
    const key = `${item.id}@${item.version}`;
    const cached = state.review[key];
    if (!force && cached && Date.now() - cached.at < TTL_MS) {
      out[id] = cached;
      continue;
    }
    queue.push({ id, key, version: item.version });
  }
  const collected = {};
  const worker = async () => {
    for (;;) {
      const job = queue.shift();
      if (!job) return;
      const [ovs, ms] = await Promise.all([openVsxLookup(job.id), msLookup(job.id)]);
      const v = judge(ovs, ms);
      const rec = {
        id: job.id,
        version: job.version,
        at: Date.now(),
        openVsx: { ok: !!ovs.ok, version: ovs.version || '', why: ovs.why || '' },
        ms: { ok: !!ms.ok, why: ms.why || '' },
        allow: v.allow,
        code: v.code,
        label: v.label,
      };
      collected[job.key] = rec;
      out[job.id] = rec;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  mergeState((fresh) => {
    for (const k of Object.keys(collected)) fresh.review[k] = collected[k];
  });
  return { results: out, root: LOCAL_ROOT, extDir: extDir() };
}

/* ------------------------------ 导入 / 移除 ------------------------------ */

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDirSync(s, d);
    else if (e.isSymbolicLink()) {
      try {
        fs.symlinkSync(fs.readlinkSync(s), d);
      } catch {}
    } else {
      try {
        fs.copyFileSync(s, d);
      } catch {}
    }
  }
}

function registerInExtensionsJson(item, target) {
  const dir = extDir();
  const regPath = path.join(dir, 'extensions.json');
  let list = [];
  if (fs.existsSync(regPath)) {
    try {
      list = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      if (!Array.isArray(list)) list = [];
    } catch {
      list = [];
    }
  }
  const fsPath = target.replace(/\//g, '\\');
  list = list.filter((e) => !(e && e.identifier && e.identifier.id === item.id));
  list.push({
    identifier: { id: item.id },
    version: item.version,
    location: {
      $mid: 1,
      fsPath,
      scheme: 'file',
      path: '/' + target.replace(/\\/g, '/').replace(/^\/+/, ''),
    },
    relativeLocation: item.folder,
    metadata: {
      isApplicationScoped: false,
      isBuiltin: false,
      installedTimestamp: Date.now(),
      pinned: true,
      source: 'vsix',
      targetPlatform: item.platform || 'universal',
      isPreReleaseVersion: false,
      publisherDisplayName: item.publisher,
    },
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(regPath, JSON.stringify(list), 'utf8');
}

function unregisterFromExtensionsJson(id) {
  const regPath = path.join(extDir(), 'extensions.json');
  if (!fs.existsSync(regPath)) return;
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    if (!Array.isArray(list)) list = [];
  } catch {
    return;
  }
  const next = list.filter((e) => !(e && e.identifier && String(e.identifier.id).toLowerCase() === id));
  if (next.length !== list.length) fs.writeFileSync(regPath, JSON.stringify(next), 'utf8');
}

function importOne(item) {
  const src = path.join(LOCAL_ROOT, item.folder);
  const dest = path.join(extDir(), item.folder);
  fs.mkdirSync(extDir(), { recursive: true });
  // 之前被项目扩展设置停用（目录在 extensions-off）→ 原样挪回来，不重新建联接（保留补丁/副本状态）。
  const stashed = path.join(stashDir(), item.folder);
  if (!fs.existsSync(dest) && fs.existsSync(stashed)) {
    try {
      fs.renameSync(stashed, dest);
      registerInExtensionsJson(item, dest);
      return { folder: item.folder, version: item.version, at: Date.now(), mode: 'restored', src };
    } catch {
      /* 挪不回来就走下面的正常导入 */
    }
  }
  let mode = 'junction';
  if (fs.existsSync(dest)) {
    // 已经有一份（联接/符号链接/我们自己复制进来的）→ 统一用 rmSync：Node 对 reparse point
    // 只删链接本身、不会递归进目标；unlinkSync 在 Windows 的 junction 上会 EPERM。
    try {
      fs.rmSync(dest, { recursive: true, force: true });
    } catch {}
  }
  try {
    fs.symlinkSync(src, dest, 'junction');
  } catch (e) {
    mode = 'copy';
    copyDirSync(src, dest);
  }
  registerInExtensionsJson(item, dest);
  return { folder: item.folder, version: item.version, at: Date.now(), mode, src };
}

function removeOne(id, folderHint, recHint) {
  const rec = recHint;
  const dir = extDir();
  const folder = (rec && rec.folder) || folderHint || '';
  // 没有记录也可能有残渣（比如状态文件被删过）：那种情况**只敢删联接**，绝不去删一个真目录 ——
  // 真目录里可能是我们当初复制进来的一份，宁可留着让用户自己在工作台里卸载。
  const orphan = !rec;
  if (folder) {
    const dest = path.join(dir, folder);
    const inside = path.resolve(dest).startsWith(path.resolve(dir) + path.sep);
    if (inside && fs.existsSync(dest)) {
      let isLink = false;
      try {
        isLink = fs.lstatSync(dest).isSymbolicLink();
      } catch {}
      // junction 在 Node 里 isSymbolicLink() 可能为 false → 一律再用 realpath 对一下本机那份
      // （孤儿情形也必须做这一步，否则「没记录但有联接」就删不掉）
      if (!isLink) {
        try {
          const realDest = fs.realpathSync(dest);
          const realSrc = fs.realpathSync(path.join(LOCAL_ROOT, folder));
          isLink = realDest === realSrc;
        } catch {}
      }
      // Windows 上 junction 用 unlinkSync 会失败（EPERM）→ 统一用 rmSync：
      // Node 对 reparse point 只删链接本身、**不会**递归进目标目录，所以本机那份是安全的。
      if (isLink || !orphan) {
        try {
          fs.rmSync(dest, { recursive: true, force: true });
        } catch {}
      }
    }
    // 停用副本（项目扩展设置挪到 extensions-off 的那份）也要删，否则「移除」只移走了一半。
    const off = path.join(stashDir(), folder);
    if (fs.existsSync(off)) {
      try {
        fs.rmSync(off, { recursive: true, force: true });
      } catch {}
    }
  }
  unregisterFromExtensionsJson(id);
}

/** 导入（只放行 allow=true 的；调用方已经审查过，这里再挡一道）。 */
async function importExtensions(ids) {
  const state = readState();
  const local = new Map(scanLocal().map((x) => [x.id, x]));
  const done = [];
  const refused = [];
  for (const rawId of ids) {
    const id = String(rawId || '').toLowerCase();
    const item = local.get(id);
    if (!item) {
      refused.push({ id, label: '本机没有这个扩展目录' });
      continue;
    }
    const rec = state.review[`${item.id}@${item.version}`];
    if (!rec || !rec.allow) {
      refused.push({ id, label: rec ? rec.label : '未审查 → 一律不放行' });
      continue;
    }
    try {
      const rec = importOne(item);
      mergeState((fresh) => {
        fresh.imported[id] = rec;
      });
      done.push({ id, folder: item.folder, mode: rec.mode });
    } catch (e) {
      refused.push({ id, label: '导入失败：' + e.message });
    }
  }
  // 2026-11-02：导入完成后给 ESP-IDF 的 Web 门禁补丁收尾（importOne 会把目录换回联接，
  // 补丁过的副本会被冲掉，所以每次导入后都重打一次，幂等，详见 lib/extWebPatch.js）
  try {
    require('./extWebPatch').ensureEspIdfWebPatch(profileRoot());
  } catch {}
  return { done, refused, extDir: extDir() };
}

function removeExtensions(ids) {
  const state = readState();
  const local = new Map(scanLocal().map((x) => [x.id, x]));
  const done = [];
  for (const rawId of ids) {
    const id = String(rawId || '').toLowerCase();
    const item = local.get(id);
    removeOne(id, item ? item.folder : '', state.imported[id]);
    mergeState((fresh) => {
      delete fresh.imported[id];
    });
    done.push(id);
  }
  return { done, extDir: extDir() };
}

/** 用户 2026-10-12：「导入和移除变成导入，按照当前勾选的导入，以前导入但现在没有勾选的直接移除」
 *  —— 也就是说这一个动作把「界面上的开关状态」同步成磁盘现状：
 *     on  = 勾上但还没导入的 → 建联接 + 登记；off = 以前导入但现在没勾的 → 移除。
 *  返回 { imported:[...], removed:[...], refused:[{id,label}] }。 */
async function applySelection(onIds, offIds) {
  const state = readState();
  const local = new Map(scanLocal().map((x) => [x.id, x]));
  const imported = [];
  const removed = [];
  const refused = [];
  for (const rawId of Array.isArray(onIds) ? onIds : []) {
    const id = String(rawId || '').toLowerCase();
    const item = local.get(id);
    if (!item) {
      refused.push({ id, label: '本机没有这个扩展目录' });
      continue;
    }
    const rec = state.review[`${item.id}@${item.version}`];
    if (!rec || !rec.allow) {
      refused.push({ id, label: rec ? rec.label : '未审查 → 一律不放行' });
      continue;
    }
    try {
      const newRec = importOne(item);
      mergeState((fresh) => {
        fresh.imported[id] = newRec;
      });
      imported.push(id);
    } catch (e) {
      refused.push({ id, label: '导入失败：' + e.message });
    }
  }
  for (const rawId of Array.isArray(offIds) ? offIds : []) {
    const id = String(rawId || '').toLowerCase();
    const item = local.get(id);
    removeOne(id, item ? item.folder : '', state.imported[id]);
    mergeState((fresh) => {
      delete fresh.imported[id];
    });
    removed.push(id);
  }
  try {
    require('./extWebPatch').ensureEspIdfWebPatch(profileRoot());
  } catch {}
  return { imported, removed, refused, extDir: extDir() };
}

module.exports = {
  scanLocal,
  review,
  importExtensions,
  removeExtensions,
  applySelection,
  readState,
  extDir,
  stashDir,
  STASH_DIR,
  LOCAL_ROOT,
  judge,
};
