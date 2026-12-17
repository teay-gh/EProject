'use strict';
/**
 * 按项目启停扩展（用户 2026-12-10）。
 *
 * 需求原话：
 *   「在每一个项目的项目管理中，可以设置此项目软件所要用到的拓展。然后切换软件工程，
 *     无论是项目内切换还是直接切换项目，如果切换过去后，拓展有相同的就不重新加载直接用，
 *     如果有没开启的拓展就关闭，需要没开启的就开启。让已经开过的拓展不用重启。
 *     项目内设置用到的拓展只能选设置里导入的拓展。」
 *
 * 实现口径：
 *   - **只管「设置 → 扩展」里导入过的扩展**（`eproject-ext-import.json` 有记录的），
 *     市场装的 / 内置的 / 语言包 / 桥扩展一律不动。
 *   - 停用 = 把 `extensions/<folder>` 原样挪到 `<profile>/extensions-off/<folder>`（目录联接只挪链接，
 *     不碰 ~/.vscode 里那份，也不重新复制/重装）；启用 = 原样挪回来。
 *     extensions-off 是 extensions 的兄弟目录，工作台扫描器 / 市场列表 / 导入审查都看不到它。
 *   - 没变化的扩展一个字节都不动，所以「相同的扩展」不会重新加载/重装。
 *   - 工作台进程（code-server）不重启：调用方在 iframe 导航前把磁盘状态摆好，
 *     新窗口的扩展宿主只扫描到目标集合。
 *   - null / 未设置 = 全部已导入扩展都停用（用户 2026-12-16：项目启用的扩展默认全不选，需要手动勾选）；
 *     [] = 全部停用；数组 = 仅这些。
 */
const fs = require('fs');
const path = require('path');
const extImport = require('./extImport');

const STATE_FILE = 'eproject-ext-profiles.json';

/** 永远不随项目停用的扩展：桥扩展（外壳与工作台的通道）与语言包（停了界面会变英文）。 */
const ALWAYS_ON = [/^eproject\.eproject-bridge$/, /\.vscode-language-pack-/, /^ms-ceintl\.vscode-language-pack-/];

function alwaysOn(id) {
  const x = String(id || '').toLowerCase();
  return ALWAYS_ON.some((re) => re.test(x));
}

/** 目录布局；root 只给测试用，生产走 code-server 的 profile（~/.eproject-vscodium）。 */
function dirs(root) {
  let base = root;
  if (!base) {
    try {
      base = require('./vscodium').userDataRoot();
    } catch {
      base = path.join(require('os').homedir(), '.eproject-vscodium');
    }
  }
  return {
    root: base,
    ext: path.join(base, 'extensions'),
    off: path.join(base, 'extensions-off'),
    reg: path.join(base, 'extensions', 'extensions.json'),
    state: path.join(base, STATE_FILE),
  };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readRegistry(d) {
  const list = readJson(d.reg, []);
  return Array.isArray(list) ? list : [];
}

function writeRegistry(d, list) {
  try {
    fs.mkdirSync(d.ext, { recursive: true });
    fs.writeFileSync(d.reg, JSON.stringify(list), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 目录名 → { id, version }（VS Code 惯例 `<publisher>.<name>-<version>[-<platform>]`）。 */
function parseFolderName(name) {
  const m = /^(.+?)-(\d+\.\d+\.\d+[^-]*(?:-.+)?)$/.exec(String(name || ''));
  if (!m) return null;
  return { id: m[1].toLowerCase(), version: m[2] };
}

const pkgCache = new Map();
/** 读扩展目录的 package.json（id/显示名/版本），读不到就退回目录名。 */
function folderInfo(folderPath, folderName) {
  const hit = pkgCache.get(folderPath);
  if (hit) return hit;
  const pkg = readJson(path.join(folderPath, 'package.json'), null) || {};
  const guess = parseFolderName(folderName);
  const id = pkg.publisher && pkg.name ? `${pkg.publisher}.${pkg.name}`.toLowerCase() : guess ? guess.id : String(folderName || '').toLowerCase();
  const info = {
    id,
    name: String(pkg.displayName || pkg.name || folderName || ''),
    version: String(pkg.version || (guess && guess.version) || ''),
    publisher: String(pkg.publisher || ''),
  };
  pkgCache.set(folderPath, info);
  return info;
}

function listDirNames(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .filter((n) => !n.startsWith('.') && n !== 'extensions.json');
  } catch {
    return [];
  }
}

/**
 * 当前「已导入的扩展」在磁盘上的两份状态：enabled（extensions/）与 disabled（extensions-off/）。
 * 返回 [{ id, name, version, folder, enabled }]，只含导入过的 id。
 */
function listManaged(opts = {}) {
  const d = dirs(opts.root);
  pkgCache.clear();
  const imported = opts.imported
    ? opts.imported
    : opts.root
      ? {}
      : (extImport.readState() || {}).imported || {};
  const regFolder = new Map();
  for (const e of readRegistry(d)) {
    const id = e && e.identifier && e.identifier.id;
    if (id) regFolder.set(String(id).toLowerCase(), String(e.relativeLocation || ''));
  }
  const onNames = listDirNames(d.ext);
  const offNames = listDirNames(d.off);
  const byIdOn = new Map();
  const byIdOff = new Map();
  for (const n of onNames) {
    const info = folderInfo(path.join(d.ext, n), n);
    if (info.id) byIdOn.set(info.id, n);
  }
  for (const n of offNames) {
    const info = folderInfo(path.join(d.off, n), n);
    if (info.id) byIdOff.set(info.id, n);
  }
  const items = [];
  for (const rawId of Object.keys(imported || {})) {
    const id = String(rawId).toLowerCase();
    const reg = regFolder.get(id) || '';
    let folder = reg;
    let enabled = false;
    if (folder && fs.existsSync(path.join(d.ext, folder))) enabled = true;
    else if (folder && fs.existsSync(path.join(d.off, folder))) enabled = false;
    else if (byIdOn.has(id)) {
      folder = byIdOn.get(id);
      enabled = true;
    } else if (byIdOff.has(id)) {
      folder = byIdOff.get(id);
      enabled = false;
    } else {
      continue; // 没装/目录被删了 → 不参与
    }
    const info = folderInfo(path.join(enabled ? d.ext : d.off, folder), folder);
    items.push({
      id,
      name: String((imported[id] && imported[id].name) || info.name || id),
      version: String(info.version || (imported[id] && imported[id].version) || ''),
      folder,
      enabled,
      alwaysOn: alwaysOn(id),
    });
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  return {
    ok: true,
    root: d.root,
    extensionsDir: d.ext,
    stashDir: d.off,
    items,
    enabled: items.filter((x) => x.enabled).map((x) => x.id),
    disabled: items.filter((x) => !x.enabled).map((x) => x.id),
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 同卷改名（联接只动目录项）。被占用时重试几次再算失败；失败只影响这一个扩展。 */
async function moveDir(from, to) {
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try {
      fs.renameSync(from, to);
      return true;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(err && err.code)) break;
      await sleep(120);
    }
  }
  throw lastErr || new Error('rename failed');
}

/** 启用后确保扩展仍登记在 extensions.json（万一被工作台清掉过）。 */
function ensureRegistered(d, folder) {
  const list = readRegistry(d);
  const target = path.join(d.ext, folder);
  const info = folderInfo(target, folder);
  if (!info.id) return;
  if (list.some((e) => e && e.identifier && String(e.identifier.id).toLowerCase() === info.id)) return;
  const fsPath = target.replace(/\//g, '\\');
  list.push({
    identifier: { id: info.id },
    version: info.version,
    location: {
      $mid: 1,
      fsPath,
      scheme: 'file',
      path: '/' + target.replace(/\\/g, '/').replace(/^\/+/, ''),
    },
    relativeLocation: folder,
    metadata: {
      isApplicationScoped: false,
      isBuiltin: false,
      installedTimestamp: Date.now(),
      pinned: true,
      source: 'vsix',
      targetPlatform: 'universal',
      isPreReleaseVersion: false,
    },
  });
  writeRegistry(d, list);
}

/**
 * 停用后把扩展从 extensions.json 摘掉。
 * 必须摘：这台 code-server 的扩展扫描器用 **extensions.json 的 mtime** 做缓存键
 * （`CachedProfilesData/.../extensions.user.cache`），只挪目录不改登记表 → 旧缓存继续
 * 认为扩展还在，新窗口照样加载它。改登记表还会让扫描器重扫目录。
 * 不用保存被删的条目：启用时 ensureRegistered() 会按 package.json 重新生成同形登记。
 */
function removeRegistryEntry(d, id) {
  const list = readRegistry(d);
  const next = list.filter((e) => !(e && e.identifier && String(e.identifier.id).toLowerCase() === String(id).toLowerCase()));
  if (next.length !== list.length) writeRegistry(d, next);
  return next.length !== list.length;
}

/**
 * 把磁盘上的启停状态调成 ids 描述的样子。ids 为数组 → 只启用这些（白名单外停用）；
 * ids === null / undefined / [] → 全部停用（默认全不选，老项目未设置也按全不选）。
 * 返回 { ok, changed, enabled, disabled, failed, kept }。
 */
async function apply(ids, opts = {}) {
  const d = dirs(opts.root);
  const listing = listManaged(opts);
  const target = new Set(Array.isArray(ids) ? ids.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean) : []);
  const res = {
    ok: true,
    changed: false,
    enabled: [],
    disabled: [],
    failed: [],
    kept: [],
    target: Array.from(target),
  };
  try {
    fs.mkdirSync(d.off, { recursive: true });
  } catch (err) {
    return { ...res, ok: false, error: String((err && err.message) || err) };
  }
  for (const m of listing.items) {
    if (!m.folder) continue;
    const want = target.has(m.id) || m.alwaysOn;
    if (want !== m.enabled) {
      const from = path.join(want ? d.off : d.ext, m.folder);
      const to = path.join(want ? d.ext : d.off, m.folder);
      try {
        if (fs.existsSync(to)) {
          // 两边都有（极端残渣）：以目标侧为准，不再动。
          res.kept.push(m.id);
          continue;
        }
        await moveDir(from, to);
        if (!want) removeRegistryEntry(d, m.id);
        (want ? res.enabled : res.disabled).push(m.id);
        res.changed = true;
      } catch (err) {
        res.failed.push({ id: m.id, reason: String((err && (err.code || err.message)) || err) });
        continue;
      }
    }
    // 启用状态下的扩展必须登记在 extensions.json（万一被工作台清掉过，这里补回来）
    if (want && fs.existsSync(path.join(d.ext, m.folder))) {
      try {
        ensureRegistered(d, m.folder);
      } catch {
        /* 登记失败不影响启停 */
      }
    }
  }
  try {
    fs.writeFileSync(
      d.state,
      JSON.stringify(
        {
          at: Date.now(),
          target: res.target,
          enabled: res.enabled,
          disabled: res.disabled,
          failed: res.failed,
          current: listing.items.map((x) => ({ id: x.id, folder: x.folder, enabled: x.enabled })),
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    /* 记录失败不影响启停 */
  }
  return res;
}

module.exports = { apply, listManaged, alwaysOn, dirs, STATE_FILE };
