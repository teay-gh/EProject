'use strict';

/**
 * EProject V3.0 — 扩展商城（Open VSX）主进程模块。
 *
 * 目标：让 EProject 自己的侧栏能从 Open VSX 搜索/安装扩展，扩展装进**内嵌 VSCodium
 * 同一个 profile**（`<homedir>/.eproject-vscodium/extensions`），并登记进
 * `extensions.json`，因此装完重载工作台即可用——不需要宿主 UI、不需要 IDE 扩展。
 *
 * 只用 Node 内置模块（本项目 node_modules 只有 electron，不允许第三方依赖）。
 * VSIX 解包优先用系统 tar（Windows 10+ 自带 bsdtar，能直接解 zip），失败则回退到
 * 内置的最小 ZIP 读取器（inflateRaw）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const GALLERY = 'https://open-vsx.org/api';
const UA = 'EProject/3.0 (+marketplace)';

/* ------------------------------------------------------------------ profile */

function profileDir() {
  // 与 lib/vscodium.js 保持一致：homedir + product.json 的 dataFolderName
  let name = '.eproject-vscodium';
  try {
    name = require('./vscodium').loadProduct().dataFolderName || name;
  } catch {
    /* ignore */
  }
  return path.join(os.homedir(), name);
}

function extensionsDir() {
  return path.join(profileDir(), 'extensions');
}

function registryPath() {
  return path.join(extensionsDir(), 'extensions.json');
}

/* ------------------------------------------------------------------- http */

function request(url, { method = 'GET', timeout = 30000, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.request(
      url,
      { method, headers: { 'User-Agent': UA, Accept: 'application/json, */*' }, timeout },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          return resolve(request(next, { method, timeout, redirects: redirects - 1 }));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        resolve(res);
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.end();
  });
}

async function getJson(url) {
  const res = await request(url);
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function download(url, destFile, onProgress) {
  const res = await request(url, { timeout: 120000 });
  const total = Number(res.headers['content-length'] || 0);
  let got = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destFile);
    res.on('data', (c) => {
      got += c.length;
      if (onProgress && total) onProgress(Math.round((got / total) * 100));
    });
    res.pipe(out);
    out.on('finish', () => out.close(resolve));
    out.on('error', reject);
    res.on('error', reject);
  });
  return { bytes: got, total };
}

/* ------------------------------------------------------------------- zip */

function extractWithTar(zipFile, destDir) {
  try {
    const r = spawnSync('tar', ['-xf', zipFile, '-C', destDir], { windowsHide: true, encoding: 'utf8' });
    if (r.status !== 0) return '';
    // VSIX 的内容放在 extension/ 下；tar 不会剥前缀，而 VS Code 要求
    // package.json 直接在扩展根目录 → 手工上移一层
    const nested = path.join(destDir, 'extension');
    if (fs.existsSync(path.join(nested, 'package.json'))) {
      for (const entry of fs.readdirSync(nested)) {
        const from = path.join(nested, entry);
        const to = path.join(destDir, entry);
        if (fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true });
        fs.renameSync(from, to);
      }
      fs.rmSync(nested, { recursive: true, force: true });
    }
    return fs.existsSync(path.join(destDir, 'package.json')) ? 'tar' : '';
  } catch {
    return '';
  }
}

/** 最小 ZIP 读取器（仅解压缩 deflate/store），VSIX 标准 zip 即可 */
function extractWithJs(zipFile, destDir) {
  const buf = fs.readFileSync(zipFile);
  // 找 End of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（找不到 EOCD）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;

    if (!name || name.endsWith('/')) continue;
    // 只取 extension/ 内的内容（VSIX 结构），剥掉该前缀
    const rel = name.startsWith('extension/') ? name.slice('extension/'.length) : name;
    if (!rel || rel.startsWith('..')) continue;
    const target = path.join(destDir, rel);
    if (!target.startsWith(destDir)) continue;

    // 本地头
    if (buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) content = data;
    else if (method === 8) content = zlib.inflateRawSync(data);
    else continue;

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  if (!fs.existsSync(path.join(destDir, 'package.json'))) throw new Error('解包后缺少 package.json');
  return 'js';
}

function extractVsix(zipFile, destDir) {
  const viaTar = extractWithTar(zipFile, destDir);
  if (viaTar) return viaTar;
  return extractWithJs(zipFile, destDir);
}

/* --------------------------------------------------------------- registry */

function readRegistry() {
  try {
    const list = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writeRegistry(list) {
  fs.mkdirSync(extensionsDir(), { recursive: true });
  fs.writeFileSync(registryPath(), JSON.stringify(list), 'utf8');
}

function registryEntry(id, version, folder, publisherDisplayName) {
  return {
    identifier: { id },
    version,
    location: {
      $mid: 1,
      fsPath: folder.replace(/\//g, '\\'),
      scheme: 'file',
      path: '/' + folder.replace(/\\/g, '/').replace(/^\/*/, ''),
    },
    relativeLocation: path.basename(folder),
    metadata: {
      isApplicationScoped: false,
      isBuiltin: false,
      installedTimestamp: Date.now(),
      pinned: false,
      source: 'vsix',
      publisherDisplayName: publisherDisplayName || id.split('.')[0],
      targetPlatform: 'universal',
      isPreReleaseVersion: false,
    },
  };
}

/** 已安装列表（相对 extensions 目录的文件夹 + 注册表信息） */
function listInstalled() {
  const reg = readRegistry();
  const byFolder = new Map();
  for (const e of reg) {
    if (!e || !e.identifier) continue;
    byFolder.set(e.relativeLocation, e);
  }
  const out = [];
  try {
    for (const name of fs.readdirSync(extensionsDir())) {
      if (name === 'extensions.json' || name.endsWith('.obsolete')) continue;
      const dir = path.join(extensionsDir(), name);
      let st;
      try {
        st = fs.statSync(dir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      let pkg = null;
      try {
        pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      } catch {
        /* 目录里没有 package.json：跳过（可能是缓存目录） */
      }
      if (!pkg) continue;
      const entry = byFolder.get(name) || null;
      const repo = pkg.repository;
      out.push({
        id: entry && entry.identifier ? entry.identifier.id : `${pkg.publisher || 'unknown'}.${pkg.name || name}`,
        displayName: pkg.displayName || pkg.name || name,
        description: pkg.description || '',
        version: (entry && entry.version) || pkg.version || '',
        folder: dir,
        folderName: name,
        registered: Boolean(entry),
        isLanguagePack: /language-pack|langpack/i.test(name),
        // 详情页要用的本机信息（package.json 里现成的，不用联网）
        publisher: pkg.publisher || '',
        license: pkg.license || '',
        repository: typeof repo === 'string' ? repo : (repo && repo.url) || '',
        homepage: pkg.homepage || '',
        categories: Array.isArray(pkg.categories) ? pkg.categories : [],
        keywords: Array.isArray(pkg.keywords) ? pkg.keywords.slice(0, 12) : [],
        engines: (pkg.engines && pkg.engines.vscode) || '',
        iconPath: localFile(dir, pkg.icon),
        readmePath: localFile(dir, pkg.readme) || localFile(dir, 'README.md') || localFile(dir, 'readme.md') || localFile(dir, 'Readme.md') || '',
      });
    }
  } catch {
    /* ignore */
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function isInstalled(id) {
  const want = String(id || '').toLowerCase();
  return listInstalled().some((e) => e.id.toLowerCase() === want);
}

/* ------------------------------------------------------------------ search */

/**
 * 商城条目里能当图标用的**只有** `files.icon`。
 * 千万别回退到 `files.download` —— 那是 .vsix 安装包（几 MB），当图标去拉会白白拖垮整列
 * （实测：30 条搜索结果里 27 条没有 icon，回退下载地址后每条都要拉一个 VSIX 再失败）。
 */
function iconUrl(item) {
  const f = (item.files && item.files.icon) || '';
  if (!f) return '';
  if (/^https?:/i.test(f)) return f;
  const base = `https://open-vsx.org${f.startsWith('/') ? '' : '/api/'}`;
  return base + f;
}

function normalize(item) {
  return {
    id: `${item.namespace}.${item.name}`,
    namespace: item.namespace,
    name: item.name,
    version: item.version,
    displayName: item.displayName || item.name,
    description: (item.description || '').slice(0, 300),
    downloads: item.downloadCount || 0,
    rating: item.averageRating || 0,
    iconUrl: iconUrl(item),
    verified: Boolean(item.verified),
  };
}

async function search(query, opts = {}) {
  const size = Math.min(Math.max(Number(opts.size) || 24, 1), 50);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const sortBy = opts.sortBy || 'downloadCount';
  const sortOrder = opts.sortOrder || 'desc';
  const url =
    `${GALLERY}/-/search?query=${encodeURIComponent(query || '')}` +
    `&size=${size}&offset=${offset}&sortBy=${encodeURIComponent(sortBy)}&sortOrder=${encodeURIComponent(sortOrder)}`;
  const j = await getJson(url);
  const items = Array.isArray(j.extensions) ? j.extensions : [];
  return {
    ok: true,
    total: j.totalSize || items.length,
    offset,
    size,
    items: items.map(normalize),
    installedIds: listInstalled().map((e) => e.id),
  };
}

/* ----------------------------------------------------------------- install */

async function install(namespace, name, wantedVersion) {
  if (!namespace || !name) return { ok: false, error: '缺少扩展标识（namespace/name）' };
  const id = `${namespace}.${name}`;
  const metaUrl = `${GALLERY}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}` +
    (wantedVersion ? `/${encodeURIComponent(wantedVersion)}` : '/latest');
  const meta = await getJson(metaUrl);
  const version = meta.version;
  const dl = meta.files && meta.files.download;
  if (!version || !dl) return { ok: false, error: `Open VSX 未提供下载地址：${id}` };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eproject-vsix-'));
  const vsix = path.join(tmp, `${id}-${version}.vsix`);
  const dlInfo = await download(dl, vsix);

  // VS Code 的目录命名约定：publisher.name-version（小写）
  const folderName = `${id}-${version}`.toLowerCase();
  const dest = path.join(extensionsDir(), folderName);
  // 解包目录必须与目标同盘：跨盘 rename 会 EXDEV（os.tmpdir 可能在另一个盘）
  fs.mkdirSync(extensionsDir(), { recursive: true });
  const stage = path.join(extensionsDir(), `.staging-${folderName}-${Date.now()}`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  const how = extractVsix(vsix, stage);

  // 覆盖安装：先移除旧目录
  try {
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.renameSync(stage, dest);
  } catch (e) {
    // 万一还是跨盘/被占用，退化为拷贝后删除
    fs.cpSync(stage, dest, { recursive: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }

  const reg = readRegistry().filter((e) => e && e.identifier && e.identifier.id !== id);
  reg.push(registryEntry(id, version, dest, meta.namespaceDisplayName || namespace));
  writeRegistry(reg);

  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }

  let engines = '';
  try {
    engines = JSON.parse(fs.readFileSync(path.join(dest, 'package.json'), 'utf8')).engines?.vscode || '';
  } catch {
    /* ignore */
  }
  return {
    ok: true,
    id,
    version,
    folderName,
    extract: how,
    bytes: dlInfo.bytes,
    engines,
    needsReload: true,
  };
}

async function uninstall(id) {
  const want = String(id || '').toLowerCase();
  const reg = readRegistry();
  const keep = [];
  let removed = null;
  for (const e of reg) {
    if (e && e.identifier && e.identifier.id.toLowerCase() === want) {
      removed = e;
      continue;
    }
    keep.push(e);
  }
  if (removed && removed.relativeLocation) {
    try {
      fs.rmSync(path.join(extensionsDir(), removed.relativeLocation), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  writeRegistry(keep);
  return { ok: Boolean(removed), id, needsReload: true };
}

/** 商城连通性自检（给 UI 显示用） */
async function galleryStatus() {
  try {
    const j = await getJson(`${GALLERY}/-/search?query=test&size=1`);
    return { ok: true, total: j.totalSize || 0, gallery: GALLERY.replace('/api', '') };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), gallery: GALLERY.replace('/api', '') };
  }
}

/* ------------------------------------------------------------- icon / detail */

/** 扩展目录里的相对路径 → 绝对路径（存在才返回，避免把不存在的文件丢给渲染层） */
function localFile(dir, rel) {
  if (!rel || typeof rel !== 'string') return '';
  const abs = path.resolve(dir, rel);
  try {
    return fs.statSync(abs).isFile() ? abs : '';
  } catch {
    return '';
  }
}

const ICON_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
};
const ICON_MAX = 3 * 1024 * 1024; // 3 MB：正常扩展图标都在 100 KB 以内，超了说明拿错东西了
const ICON_CACHE_MAX = 80;
const iconCache = new Map(); // ref → data:URL

function guessMime(name, contentType) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (ct.startsWith('image/')) return ct;
  return ICON_MIME[path.extname(String(name || '')).toLowerCase()] || 'image/png';
}

/**
 * 图标 → data URL。
 *
 * 为什么必须绕这一趟：渲染层是 file:// 页面，CSP 是 `img-src 'self' data: blob:`，
 * 远端 https 图标会被 CSP 直接拦掉；已安装扩展的图标是本机文件，也不在 'self' 里。
 * 所以图标的字节一律在主进程取（远端用 request()、本机直接读），转成 data: 交给 <img>。
 */
async function iconDataUrl(ref) {
  const key = String(ref || '').trim();
  if (!key) return { ok: false, error: '空图标引用' };
  if (iconCache.has(key)) return { ok: true, dataUrl: iconCache.get(key), cached: true };
  try {
    let buf;
    let mime;
    if (/^https?:/i.test(key)) {
      const res = await request(key, { timeout: 20000 });
      const chunks = [];
      let n = 0;
      for await (const c of res) {
        n += c.length;
        if (n > ICON_MAX) {
          res.destroy();
          return { ok: false, error: '图标过大' };
        }
        chunks.push(c);
      }
      buf = Buffer.concat(chunks);
      mime = guessMime(key, res.headers['content-type']);
    } else {
      const abs = path.resolve(key);
      const st = fs.statSync(abs);
      if (!st.isFile()) return { ok: false, error: '不是文件' };
      if (st.size > ICON_MAX) return { ok: false, error: '图标过大' };
      buf = fs.readFileSync(abs);
      mime = guessMime(abs, '');
    }
    if (!buf.length) return { ok: false, error: '图标为空' };
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
    if (iconCache.size >= ICON_CACHE_MAX) iconCache.delete(iconCache.keys().next().value);
    iconCache.set(key, dataUrl);
    return { ok: true, dataUrl, bytes: buf.length, mime };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

const README_MAX = 200 * 1024;

/**
 * 扩展详情：商城元数据（含 README）为主，连不上 / 不在商城里就退回归本机 package.json。
 * `opts.folder` = 已安装扩展的目录（点击列表项时带上，用来读本地 README 补全字段）。
 */
async function detail(id, opts = {}) {
  const wanted = String(id || '').trim();
  const [ns, nm] = wanted.split('.');
  const folder = opts.folder && fs.existsSync(opts.folder) ? opts.folder : '';
  const local = listInstalled().find((e) => e.id.toLowerCase() === wanted.toLowerCase()) || null;

  let meta = null;
  let galleryError = '';
  if (ns && nm) {
    try {
      meta = await getJson(`${GALLERY}/${encodeURIComponent(ns)}/${encodeURIComponent(nm)}`);
    } catch (e) {
      galleryError = String((e && e.message) || e);
    }
  }

  let readme = '';
  let readmeSource = '';
  if (meta && meta.files && meta.files.readme) {
    try {
      const res = await request(meta.files.readme, { timeout: 20000 });
      const chunks = [];
      let n = 0;
      for await (const c of res) {
        n += c.length;
        chunks.push(c);
        if (n >= README_MAX) break;
      }
      readme = Buffer.concat(chunks).toString('utf8').slice(0, README_MAX);
      readmeSource = 'gallery';
    } catch {
      /* 商城 README 拉了不算失败，下面还有本机兜底 */
    }
  }
  if (!readme && local && local.readmePath) {
    try {
      readme = fs.readFileSync(local.readmePath, 'utf8').slice(0, README_MAX);
      readmeSource = 'local';
    } catch {
      /* ignore */
    }
  }

  const pick = (a, b) => (a === undefined || a === null || a === '' ? b : a);
  const versions = meta && meta.allVersions ? Object.keys(meta.allVersions).filter((k) => k !== 'latest') : [];
  return {
    ok: true,
    id: pick(meta && meta.namespace && meta.name ? `${meta.namespace}.${meta.name}` : '', wanted),
    namespace: (meta && meta.namespace) || (local && local.publisher) || ns || '',
    name: (meta && meta.name) || nm || '',
    displayName: pick(meta && meta.displayName, (local && local.displayName) || wanted),
    description: pick(meta && meta.description, (local && local.description) || ''),
    version: pick(meta && meta.version, (local && local.version) || ''),
    downloads: (meta && meta.downloadCount) || 0,
    rating: (meta && typeof meta.averageRating === 'number' ? meta.averageRating : 0),
    reviewCount: (meta && meta.reviewCount) || 0,
    verified: Boolean(meta && meta.verified),
    deprecated: Boolean(meta && meta.deprecated),
    preview: Boolean(meta && meta.preview),
    timestamp: (meta && meta.timestamp) || '',
    license: pick(meta && meta.license, (local && local.license) || ''),
    repository: pick(meta && meta.repository, (local && local.repository) || ''),
    homepage: pick(meta && meta.homepage, (local && local.homepage) || ''),
    bugs: (meta && meta.bugs) || '',
    categories: meta && Array.isArray(meta.categories) ? meta.categories : (local && local.categories) || [],
    tags: meta && Array.isArray(meta.tags) ? meta.tags.slice(0, 12) : (local && local.keywords) || [],
    engines: (meta && meta.engines && meta.engines.vscode) || (local && local.engines) || '',
    extensionKind: (meta && meta.extensionKind) || [],
    publisherName: (meta && meta.publishedBy && meta.publishedBy.fullName) || (meta && meta.namespaceDisplayName) || '',
    versionsCount: versions.length,
    iconRef: (meta && meta.files && meta.files.icon) || (local && local.iconPath) || '',
    readme,
    readmeSource,
    readmeUrl: (meta && meta.files && meta.files.readme) || '',
    installed: Boolean(local) || isInstalled(wanted),
    folder: folder || (local && local.folder) || '',
    galleryOk: Boolean(meta),
    galleryError,
  };
}

module.exports = {
  profileDir,
  extensionsDir,
  registryPath,
  search,
  install,
  uninstall,
  listInstalled,
  isInstalled,
  galleryStatus,
  iconDataUrl,
  detail,
};
