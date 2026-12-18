/**
 * 扩展市场闸门（2026-11-10 用户：「如果是导入的拓展，不需要更新，不允许更新」）。
 *
 * 背景：内嵌工作台的扩展市场是 Open VSX。导入来的扩展（`lib/extImport.js` 在 profile 里建的
 * 目录联接 / `lib/extWebPatch.js` 实体化出来的副本）在 `extensions.json` 里记着
 * `metadata.source === 'vsix'`、`pinned: true` —— 但实测（2026-11-10，MPLAB Extension Pack
 * 被手动更到 1.2.9）**pinned / source 都拦不住手动「更新」按钮**：更新可用性只看市场应答里
 * 有没有更新的版本。所以要在市场应答这一层动手：
 *
 *  1) `install()`：Electron 协议层拦下 `https://open-vsx.org/vscode/gallery/**` 的应答，
 *     把「导入来的扩展」的所有版本号一律改写成**本地已装版本** —— 工作台于是判定「已是最新」，
 *     更新按钮不出现，自动更新也无从触发。搜索/图标/下载等其余请求原样转发（Node http/https 直连）。
 *  2) `revertMarketplaceUpdates()`：自愈。市场更新真发生过（source 变 gallery、updated=true，
 *     且 ~/.vscode/extensions 里有同 id 的导入源）时，删掉下载版、恢复联接、登记回 vsix/pinned。
 *     在起工作台之前跑（lib/vscodium.js 挂在 ensureEspIdfWebPatch 旁边）。
 *
 * 「导入来的扩展」判定：`extensions.json` 里 `source === 'vsix'`，或 id 在用户的
 * `~/.vscode/extensions` 里也有（后者兜住被市场改写过 source 的历史残留）。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const nodeHttp = require('http');
const nodeHttps = require('https');
const zlib = require('zlib');

/** 用 Node 的 http/https 取上游（**不走 Electron net.fetch**）。
 *  根因（2026-11-28）：net.fetch 取上游的 URL 正是 gallery URL，会被 protocol.handle('https')
 *  的本 handler 再拦一次 → 无限递归风暴（实测 reentries 占 91%、1770 次/秒）→ 主进程烧 CPU+泄漏。
 *  Node 的 http/https 直连网络栈、不经 Electron 协议处理器，从根上不递归。 */
function nodeFetch(target, method, headers, bodyBuf, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(target); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? nodeHttps : nodeHttp;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: { ...headers, 'accept-encoding': 'identity' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = String((res.headers && res.headers['content-encoding']) || '').toLowerCase();
        try {
          if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
          else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
          else if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
        } catch { /* 解压失败就用原始字节 */ }
        resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8') });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    if (bodyBuf && method !== 'GET' && method !== 'HEAD') req.write(bodyBuf);
    req.end();
  });
}

/** 非 gallery 请求直通代理（同样用 nodeFetch，避免 net.fetch 被本 handler 再拦而递归）。 */
async function proxyFetch(request) {
  const bodyBuf = request.method === 'GET' || request.method === 'HEAD' ? null : Buffer.from(await request.arrayBuffer());
  const up = await nodeFetch(request.url, request.method, Object.fromEntries(request.headers.entries()), bodyBuf, UPSTREAM_TIMEOUT_MS);
  return new Response(up.body, { status: up.status, headers: stripLen(up.headers) });
}

const GALLERY_PREFIX = 'https://open-vsx.org/vscode/gallery';
// 上游地址：默认 Open VSX；测试可用 EPROJECT_GATE_UPSTREAM 指到本地模拟上游（完整链路 E2E）
const UPSTREAM = String(process.env.EPROJECT_GATE_UPSTREAM || 'https://open-vsx.org').replace(/\/+$/, '');
const UPSTREAM_TIMEOUT_MS = 20000;

function profileExtDir() {
  return path.join(os.homedir(), '.eproject-vscodium', 'extensions');
}
function vscodeExtDir() {
  return path.join(os.homedir(), '.vscode', 'extensions');
}

/** `<id>-<version>` 目录名 → { id, version }（版本是结尾那个 x.y.z…）。 */
function parseFolderName(name) {
  const m = /^(.+)-(\d+\.\d+\.\d+.*)$/.exec(name || '');
  return m ? { id: m[1].toLowerCase(), version: m[2] } : null;
}

function readRegistry(dir) {
  const regPath = path.join(dir, 'extensions.json');
  try {
    const list = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------- 锁定集合 */

let lockCache = { at: 0, map: new Map() };

/** id(小写) → 本地已装版本。导入来的扩展在返回的 Map 里就是要「禁止更新」的集合。 */
function computeLocks() {
  const now = Date.now();
  if (now - lockCache.at < 5000) return lockCache.map;
  const map = new Map();
  const vsIds = new Set();
  try {
    for (const name of fs.readdirSync(vscodeExtDir())) {
      const p = parseFolderName(name);
      if (p) vsIds.add(p.id);
    }
  } catch { /* 没有 VS Code 目录就只认 source */ }
  for (const e of readRegistry(profileExtDir())) {
    if (!e || !e.identifier || !e.identifier.id) continue;
    const id = String(e.identifier.id).toLowerCase();
    const meta = e.metadata || {};
    if (meta.source === 'vsix' || vsIds.has(id)) map.set(id, String(e.version || ''));
  }
  lockCache = { at: now, map };
  return map;
}

/* --------------------------------------------------------- 应答改写 */

/** 市场应答里把锁定扩展的版本号全压回本地版本；没有改动返回 null。 */
function rewriteGalleryPayload(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const locks = computeLocks();
  if (!locks.size || !data || !Array.isArray(data.results)) return null;
  let touched = false;
  for (const res of data.results) {
    for (const ext of (res && res.extensions) || []) {
      const id = `${(ext.publisher && ext.publisher.publisherName) || ''}.${ext.extensionName || ''}`.toLowerCase();
      const ver = locks.get(id);
      if (!ver || !Array.isArray(ext.versions)) continue;
      for (const v of ext.versions) {
        if (v && typeof v === 'object' && v.version) {
          v.version = ver;
          v.preRelease = false;
          v.isPreReleaseVersion = false;
        }
      }
      if (ext.versions.length > 1) ext.versions = ext.versions.slice(0, 1);
      if ('hasPreReleaseVersion' in ext) ext.hasPreReleaseVersion = false;
      touched = true;
    }
  }
  return touched ? JSON.stringify(data) : null;
}

/* --------------------------------------------------------- 协议闸门 */

let gateInstalled = false;

function install() {
  if (gateInstalled) return true;
  const { protocol } = require('electron');
  const gatePrefix = UPSTREAM + '/vscode/gallery';
  try {
    protocol.handle('https', async (request) => {
      const url = request.url;
      if (!url.startsWith(GALLERY_PREFIX)) return proxyFetch(request);
      // 下载闸（2026-11-10 用户：「设置中的下载能拦截吗」→ 选了拦「下载 VSIX / 下载特定版本的 VSIX」）：
      // 导入的扩展的 VSIX 下载一律 403 —— 下载走的还是市场 vspackage 通道，同属闸门管辖
      if (vsixDownloadLocked(url)) {
        return new Response(JSON.stringify({ error: '导入的扩展禁止从市场下载 VSIX' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      try {
        // 重写到（可能被测试覆盖的）上游；上游 20s 无响应就 504，别把扩展面板挂死
        const target = gatePrefix + url.slice(GALLERY_PREFIX.length);
        const bodyBuf = request.method === 'GET' || request.method === 'HEAD' ? null : Buffer.from(await request.arrayBuffer());
        const upstream = await nodeFetch(target, request.method, Object.fromEntries(request.headers.entries()), bodyBuf, UPSTREAM_TIMEOUT_MS);
        const ct = String((upstream.headers && upstream.headers['content-type']) || '').toLowerCase();
        if (!ct.includes('json')) return new Response(upstream.body, { status: upstream.status, headers: stripLen(upstream.headers) });
        const rewritten = rewriteGalleryPayload(upstream.body);
        return new Response(rewritten === null ? upstream.body : rewritten, { status: upstream.status, headers: stripLen(upstream.headers) });
      } catch (err) {
        // 上游挂了就放行错误应答，别把扩展面板整死
        return new Response(JSON.stringify({ error: String((err && err.message) || err) }), {
          status: 504,
          headers: { 'content-type': 'application/json' },
        });
      }
    });
    gateInstalled = true;
  } catch (err) {
    log(`市场闸门安装失败（不拦截，扩展面板照常联网）：${(err && err.message) || err}`);
    return false;
  }
  log(`扩展市场闸门已装（上游 ${UPSTREAM}）：导入的扩展在市场应答里被压回本地版本（禁止更新）`);
  return true;
}

function stripLen(headers) {
  const h = new Headers();
  try {
    const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries(headers || {});
    for (const [k, v] of entries) {
      const lk = String(k).toLowerCase();
      if (lk === 'content-length' || lk === 'content-encoding') continue;
      if (Array.isArray(v)) { for (const x of v) h.append(k, String(x)); }
      else if (v != null) h.set(k, String(v));
    }
  } catch { /* ignore */ }
  return h;
}

/**
 * 这条市场 URL 是不是「导入的扩展」的 VSIX 下载（下载 VSIX / 下载特定版本的 VSIX…）。
 * 路径形如 `…/vscode/gallery/publishers/<pub>/vspackage/<name>(/<version>)`；
 * 认不出发布者/名字的放行（宁可漏拦也别误伤无关下载）。
 */
function vsixDownloadLocked(url) {
  const locks = computeLocks();
  if (!locks.size) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const p = u.pathname.toLowerCase();
  if (!p.includes('vspackage')) return false;
  const m = /publishers\/([^/]+)\/vspackage\/([^/]+)/.exec(p) || /vspackage\/([^/]+)\/([^/]+)/.exec(p);
  if (!m) return false;
  return locks.has(`${m[1]}.${m[2]}`.toLowerCase());
}

/* --------------------------------------------------------- 自愈还原 */

/**
 * 导入自愈（2026-11-10 用户：「如果是导入的拓展，不需要更新，不允许更新」）：
 *  1) 市场更新顶掉了导入版（source=gallery 且 updated=true，且 ~/.vscode/extensions 里有同 id）：
 *     删下载版 → 恢复联接 → 登记回 vsix/pinned。
 *  2) 悬空联接（VS Code 自己把扩展更到新版、旧目录删了）：登记条目还指着它的 → 重指到 VS Code
 *     的现版本并登记版本；登记条目已指向别处 / 根本没登记的旧联接 → 直接删掉。
 * 返回处理日志行（供控制台）。
 */
function syncImports() {
  const extDir = profileExtDir();
  const vsDir = vscodeExtDir();
  const regPath = path.join(extDir, 'extensions.json');
  const list = readRegistry(extDir);
  const out = [];
  if (!list.length) return out;

  // 用户 VS Code 里同 id 的目录（挑版本号最大的当导入源）
  const vsSources = new Map();
  try {
    for (const name of fs.readdirSync(vsDir)) {
      const p = parseFolderName(name);
      if (!p) continue;
      const prev = vsSources.get(p.id);
      if (!prev || cmpVer(p.version, prev.version) > 0) {
        vsSources.set(p.id, { folder: name, version: p.version, full: path.join(vsDir, name) });
      }
    }
  } catch { /* 没有 VS Code 目录就没有导入源 */ }

  let changed = false;
  // —— ① 市场更新还原
  for (const e of list) {
    if (!e || !e.identifier || !e.identifier.id) continue;
    const id = String(e.identifier.id).toLowerCase();
    const meta = e.metadata || {};
    if (meta.source !== 'gallery' || meta.updated !== true) continue;
    const src = vsSources.get(id);
    if (!src) continue;

    const dest = path.join(extDir, e.relativeLocation || `${id}-${e.version}`);
    try {
      if (fs.existsSync(dest)) {
        const st = fs.lstatSync(dest);
        if (st.isSymbolicLink()) fs.unlinkSync(dest);
        else fs.rmSync(dest, { recursive: true, force: true });
      }
      fs.symlinkSync(src.full, dest, 'junction');
      Object.assign(e, registryLocation(src, dest));
      e.metadata = cleanMeta({ ...meta, pinned: true, source: 'vsix' });
      changed = true;
      out.push(`市场更新已还原：${e.identifier.id} → ${src.version}（联接回 VS Code 那份）`);
    } catch (err) {
      log(`还原 ${id} 失败：${(err && err.message) || err}`);
    }
  }

  // —— ② 悬空联接修复 / 残留清理
  let names = [];
  try {
    names = fs.readdirSync(extDir);
  } catch { /* 目录都没了就算了 */ }
  for (const name of names) {
    const dest = path.join(extDir, name);
    let target;
    try {
      target = fs.readlinkSync(dest);
    } catch {
      continue; // 真实目录不管
    }
    if (fs.existsSync(dest)) continue; // 联接有效，不动
    const p = parseFolderName(name);
    const id = p ? p.id : name.toLowerCase();
    const e = list.find((x) => x && x.identifier && String(x.identifier.id).toLowerCase() === id);
    const registeredHere = e && e.relativeLocation === name;
    const src = vsSources.get(id);
    try {
      fs.unlinkSync(dest); // 只删联接本身
      if (registeredHere && src) {
        fs.symlinkSync(src.full, dest, 'junction');
        Object.assign(e, registryLocation(src, dest));
        e.metadata = cleanMeta({ ...(e.metadata || {}), pinned: true, source: 'vsix' });
        changed = true;
        out.push(`悬空联接已重指：${name} → ${src.folder}`);
      } else {
        changed = true;
        out.push(`残留联接已删除：${name}（登记在 ${(e && e.relativeLocation) || '—'}）`);
      }
    } catch (err) {
      log(`修复 ${name} 失败：${(err && err.message) || err}`);
    }
  }

  if (changed) {
    try {
      fs.writeFileSync(regPath, JSON.stringify(list), 'utf8');
    } catch (err) {
      log(`写 extensions.json 失败：${(err && err.message) || err}`);
    }
  }
  return out;
}

/** 登记条目的 location/version 字段（extImport.registerInExtensionsJson 同款形状）。 */
function registryLocation(src, dest) {
  return {
    version: src.version,
    relativeLocation: path.basename(dest),
    location: {
      $mid: 1,
      fsPath: src.full.replace(/\//g, '\\'),
      scheme: 'file',
      path: '/' + src.full.replace(/\\/g, '/').replace(/^\/+/, ''),
    },
  };
}

function cleanMeta(meta) {
  for (const k of ['updated', 'private', 'hasPreReleaseVersion', 'preRelease']) {
    if (meta[k] === undefined || meta[k] === null) delete meta[k];
    else if (k !== 'private') meta[k] = false;
    else delete meta[k];
  }
  meta.isPreReleaseVersion = false;
  return meta;
}

/** 简单版本比较：1.2.10 > 1.2.9 > 1.2.9-universal 前缀部分。 */
function cmpVer(a, b) {
  const pa = String(a).split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/* --------------------------------------------------------- 日志 */

function log(line) {
  try {
    console.log(`[extGate] ${line}`);
  } catch { /* ignore */ }
}

module.exports = { install, syncImports, rewriteGalleryPayload, computeLocks };
