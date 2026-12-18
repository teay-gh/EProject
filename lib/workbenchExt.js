'use strict';

/**
 * EProject V5.3 — 把内置的工作台扩展同步进内嵌 VSCodium 的 profile（离线，零第三方依赖）。
 *
 * 为什么不用 VSIX：`marketplace.js` 的 VSIX 路径要读 zip + 改扩展目录结构，而这里
 * 扩展是**我们自己写的、就在仓库里**，直接以「已解包目录」形态写进
 * `<profile>/extensions/<publisher>.<name>-<version>/` 即可 —— code-server 的扩展宿主
 * 就是从这个目录扫扩展的（marketplace.js 装扩展也落在同一个目录）。
 *
 * 同步策略（幂等 + 自愈）：
 *   - 目录不存在 → 全量拷贝；
 *   - 目录存在但版本号与内容哈希不同 → 删除后重拷（避免残留旧文件）；
 *   - 目录存在且哈希一致 → 不动（避免每次启动都写盘）。
 * 同时维护 `extensions.json` 注册表条目（VS Code 需要；language pack 也是这么登记的）。
 *
 * 只用 Node 内置模块（项目约定：零第三方依赖）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SRC_DIR = path.join(__dirname, '..', 'resources', 'workbench-ext');

/** 目录内容哈希：文件名 + 内容 → sha1（相对路径排序后拼接）。 */
function dirHash(dir) {
  const h = crypto.createHash('sha1');
  const walk = (d, rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        h.update(`D:${r}\n`);
        walk(full, r);
      } else if (e.isFile()) {
        h.update(`F:${r}:`);
        try {
          h.update(fs.readFileSync(full));
        } catch {
          /* 读不到就只算文件名 */
        }
        h.update('\n');
      }
    }
  };
  walk(dir, '');
  return h.digest('hex').slice(0, 16);
}

function readPkg(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** 仓库里内置的工作台扩展清单（目前只有一个：桥）。 */
function listBundled() {
  let entries = [];
  try {
    entries = fs.readdirSync(SRC_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(SRC_DIR, e.name);
    const pkg = readPkg(dir);
    if (!pkg || !pkg.name || !pkg.publisher || !pkg.version) continue;
    out.push({
      dir,
      name: pkg.name,
      publisher: pkg.publisher,
      version: pkg.version,
      id: `${String(pkg.publisher).toLowerCase()}.${String(pkg.name).toLowerCase()}`,
      folder: `${String(pkg.publisher).toLowerCase()}.${String(pkg.name).toLowerCase()}-${pkg.version}`,
      displayName: pkg.displayName || pkg.name,
    });
  }
  return out;
}

/** 删除目录（尽力而为：Windows 上文件被扩展宿主占用时删不掉，调用方要能接受失败）。 */
function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 交给调用方判断 */
  }
  return !fs.existsSync(dir);
}

/** 目录改名（同盘、原子；失败返回 false）。 */
function renameDir(from, to) {
  try {
    fs.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/** 把旧目录标记为 obsolete（VS Code 的惯例：extensions/.obsolete = { "<folder>": true }）。 */
function markObsolete(extDir, folder) {
  if (!folder) return;
  const file = path.join(extDir, '.obsolete');
  let obj = {};
  try {
    obj = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    obj = {};
  }
  if (obj[folder]) return;
  obj[folder] = true;
  try {
    fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  } catch {
    /* ignore */
  }
}

/** 登记到 extensions.json（VS Code 的扩展注册表）。 */
function registerExtension(extDir, item, target) {
  const regPath = path.join(extDir, 'extensions.json');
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
      path: '/' + target.replace(/\\/g, '/').replace(/^\/*/, ''),
    },
    relativeLocation: item.folder,
    metadata: {
      isApplicationScoped: false,
      isBuiltin: false,
      installedTimestamp: Date.now(),
      pinned: true,
      source: 'vsix',
      targetPlatform: 'universal',
      isPreReleaseVersion: false,
      publisherDisplayName: item.publisher,
    },
  });
  try {
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(list), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 把内置扩展同步进 <profile>/extensions。
 * @param {string} userDataDir profile 根（= code-server 的 --user-data-dir）
 * @returns {{ok:boolean, items:Array<{id:string,version:string,action:string,hash:string}>, reason?:string}}
 */
function sync(userDataDir) {
  if (!userDataDir) return { ok: false, items: [], reason: 'no-profile-dir' };
  if (!fs.existsSync(SRC_DIR)) return { ok: false, items: [], reason: 'no-source-dir: ' + SRC_DIR };
  const extDir = path.join(userDataDir, 'extensions');
  const items = [];
  try {
    fs.mkdirSync(extDir, { recursive: true });
  } catch {
    return { ok: false, items: [], reason: 'cannot-create-extensions-dir' };
  }

  for (const item of listBundled()) {
    const target = path.join(extDir, item.folder);
    const stampPath = path.join(target, '.eproject-hash');
    const hash = dirHash(item.dir);
    let action = 'unchanged';
    let needCopy = true;
    if (fs.existsSync(target)) {
      let stamp = '';
      try {
        stamp = fs.readFileSync(stampPath, 'utf8').trim();
      } catch {
        stamp = '';
      }
      if (stamp === hash) needCopy = false;
    }
    if (needCopy) {
      // 先拷到临时目录，再改名顶替 —— 工作台的扩展宿主可能正占用目标目录，
      // 直接删旧目录在 Windows 上会 EPERM；改名（同盘原子）则几乎不会失败。
      const staging = path.join(extDir, `.eproject-staging-${item.id}-${Date.now()}`);
      const oldDir = path.join(extDir, `.eproject-old-${item.id}-${Date.now()}`);
      try {
        fs.cpSync(item.dir, staging, { recursive: true });
        fs.writeFileSync(path.join(staging, '.eproject-hash'), hash, 'utf8');
      } catch (err) {
        rmrf(staging);
        items.push({ id: item.id, version: item.version, action: 'failed', hash, reason: String(err.message || err) });
        continue;
      }
      const existed = fs.existsSync(target);
      let ok = false;
      if (existed) {
        // 旧目录让位（删不掉也无妨：改名后旧目录已不在 extensions 扫描名上）
        if (renameDir(target, oldDir)) {
          ok = renameDir(staging, target);
          if (!ok) renameDir(oldDir, target); // 回滚
          rmrf(oldDir);
        }
      } else {
        ok = renameDir(staging, target);
      }
      if (!ok) {
        // 改名不行（被占用/跨卷）→ 退化为直接拷贝覆盖 + 尽力删旧
        try {
          fs.cpSync(item.dir, target, { recursive: true, force: true });
          fs.writeFileSync(stampPath, hash, 'utf8');
          ok = true;
        } catch (err) {
          rmrf(staging);
          items.push({ id: item.id, version: item.version, action: 'failed', hash, reason: String(err.message || err) });
          continue;
        }
      }
      if (!ok) {
        rmrf(staging);
        items.push({ id: item.id, version: item.version, action: 'locked', hash, reason: 'old version still in use (restart needed)' });
        continue;
      }
      rmrf(staging);
      // 同名旧版本目录不再需要（留着会被工作台当成并列版本）
      try {
        for (const name of fs.readdirSync(extDir)) {
          if (name.toLowerCase().startsWith(`${item.id}-`) && name !== item.folder) {
            if (!rmrf(path.join(extDir, name))) markObsolete(extDir, name);
          }
        }
      } catch {
        /* ignore */
      }
      action = existed ? 'updated' : 'installed';
    }
    registerExtension(extDir, item, target);
    items.push({ id: item.id, version: item.version, action, hash });
  }
  return { ok: true, items, extensionsDir: extDir };
}

/** 内置扩展是否已就位（不写盘，只判断）。 */
function status(userDataDir) {
  const extDir = path.join(String(userDataDir || ''), 'extensions');
  const bundled = listBundled();
  return {
    sourceDir: SRC_DIR,
    extensionsDir: extDir,
    items: bundled.map((item) => {
      const target = path.join(extDir, item.folder);
      let stamp = '';
      try {
        stamp = fs.readFileSync(path.join(target, '.eproject-hash'), 'utf8').trim();
      } catch {
        stamp = '';
      }
      const hash = dirHash(item.dir);
      return {
        id: item.id,
        version: item.version,
        installed: fs.existsSync(target),
        current: stamp === hash,
        hash,
      };
    }),
  };
}

module.exports = { sync, status, listBundled, dirHash, SRC_DIR };
