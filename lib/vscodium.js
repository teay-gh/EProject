'use strict';

/**
 * EProject V3.0 — embedded VSCodium (web workbench) runtime.
 * Offline host: vendor/ide/code-server (bundled). Product: vendor/vscodium/product.json.
 * KiCad comes from the user's own local install (settings.kicadRoot); nothing is bundled.
 * Never launches Microsoft Code.exe. Software pane is always-on (silent lifecycle).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { spawn, spawnSync, execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);

const VENDOR_DIR = path.join(__dirname, '..', 'vendor', 'vscodium');
const IDE_DIR = path.join(__dirname, '..', 'vendor', 'ide');
const kicadBundled = require('./kicadBundled');
const PRODUCT_JSON = path.join(VENDOR_DIR, 'product.json');
const workbenchBridge = require('./workbenchBridge');
const workbenchExt = require('./workbenchExt');

let child = null;
let port = 0;
let baseUrl = '';
let currentRoot = '';
let currentLocale = '';
let currentAuthToken = '';
let currentAuthHash = '';
/* 2026-12-13：渲染层 boot/切换软件工程会并发调 ensureVscodiumForActiveSw；
 * 旧实现 start() 在 pickPort/waitForHttp 期间没有互斥，两个调用都看到 child=null
 * → 各自 spawn 一个 code-server（内存里出现 8788 + 8789 两个宿主）。
 * 所有 start/stop 串行化，保证一个 EProject 进程只有一个 workbench 宿主。 */
let opChain = Promise.resolve();
function enqueueOp(fn) {
  const p = opChain.catch(() => {}).then(fn);
  opChain = p.catch(() => {});
  return p;
}
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitGone(pid, timeoutMs = 2500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { process.kill(pid, 0); } catch { return true; }
    await delay(50);
  }
  return false;
}

/**
 * UI language for the embedded workbench, from EProject settings
 * (设置 → 语言 → VSCodium 语言). code-server only reads --locale at spawn time,
 * so a language change requires a restart (see settings UI / start({force})).
 */
function localeFromSettings() {
  try {
    const store = require('./store');
    const s = store.getSettings() || {};
    return s.vscodeLang === 'en' ? 'en' : 'zh-cn';
  } catch {
    return 'zh-cn';
  }
}

function whichSync(cmd) {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout) {
      return r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
    }
  } catch {
    /* ignore */
  }
  return '';
}

function firstExisting(candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return '';
}

/** 官方 Windows 发布包自带 Node 24（vendor/ide/code-server/lib/node.exe）：
 *  优先用它起宿主，用户机器就不必再装 Node.js；旧版/本地 npm 宿主没有这份就回落系统 node。 */
function bundledNodePath() {
  const names = process.platform === 'win32' ? ['node.exe'] : ['node'];
  for (const name of names) {
    const p = path.join(IDE_DIR, 'code-server', 'lib', name);
    if (existsSyncSafe(p)) return p;
  }
  return '';
}
function existsSyncSafe(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

/**
 * Offline-first host resolution.
 * 1) vendor/ide/code-server.cmd|sh (fully embedded)
 * 2) vendor/ide/code-server/out/node/entry.js via node
 * 3) EPROJECT_VSCODIUM_SERVER (escape hatch only)
 * System/global code-server is NOT used — Web host is vendored.
 */
function findServerBin() {
  const isWin = process.platform === 'win32';
  const launcher = firstExisting(
    isWin
      ? [path.join(IDE_DIR, 'code-server.cmd'), path.join(IDE_DIR, 'code-server.bat')]
      : [path.join(IDE_DIR, 'code-server.sh'), path.join(IDE_DIR, 'code-server')]
  );
  if (launcher) return launcher;

  const entry = path.join(IDE_DIR, 'code-server', 'out', 'node', 'entry.js');
  if (fs.existsSync(entry)) {
    const node = bundledNodePath() || whichSync('node') || process.execPath;
    return JSON.stringify([node, entry]);
  }

  return process.env.EPROJECT_VSCODIUM_SERVER || '';
}

/* ---------- workbench UI 定制（EProject 注入自己的 CSS，不改上游 minified 资源） ---------- */
const IDE_ROOT = path.join(IDE_DIR, 'code-server');
const WORKBENCH_DIR = path.join(
  IDE_ROOT,
  'lib',
  'vscode',
  'out',
  'vs',
  'code',
  'browser',
  'workbench'
);

/**
 * EProject 生成的工作台样式（文件 + 一行 <link> 都由这里维护，每次启动自愈）。
 *
 * 这里只放「纯视觉、工作台自己没有对应开关」的东西。
 * 活动栏「扩展」图标**不在这管**：2026-10-12 用户说「拓展现在不需要隐藏」后，图标默认就是显示的，
 * 而历史上藏过的那次由 ensureExtEntryScript() 的脚本负责还原（用工作台自己的存储，不用 CSS）。
 *
 * 为什么应用图标能用 CSS：它是纯装饰，工作台没有对应设置。 */
function workbenchCssText() {
  return [
    '/* EProject 生成文件 —— 每次启动由 lib/vscodium.js 重写，手动修改会在下次启动被覆盖。 */',
    '',
    '/* 标题栏最左边的「应用图标」= VS Code 产品 logo（.window-appicon，16px 图 / 35px 热区）。',
    '   纯装饰：无 href / 无 title / 无 click 处理，点了什么都不会发生，却把后面的 ☰ 菜单',
    '   往右挤了 35px。默认隐藏，隐藏后 ☰ 直接落到标题栏最左边。',
    '   注意：桌面版 VS Code 同一位置是「窗口图标」(窗口系统菜单)，Web 版没有那个菜单，所以这里',
    '   没有功能损失。 */',
    '.monaco-workbench .part.titlebar > .titlebar-container > .titlebar-left > .window-appicon {',
    '  display: none !important;',
    '}',
    '',
  ].join('\n');
}

/** 幂等：写 eproject.css 并在 workbench.html 里挂上带内容哈希的 <link>（哈希变化即破缓存）。 */
function ensureWorkbenchCss() {
  try {
    const htmlPath = path.join(WORKBENCH_DIR, 'workbench.html');
    if (!fs.existsSync(WORKBENCH_DIR) || !fs.existsSync(htmlPath)) {
      return { ok: false, reason: 'workbench 目录缺失（vendor/ide 未就绪）' };
    }
    const css = workbenchCssText();
    const cssPath = path.join(WORKBENCH_DIR, 'eproject.css');
    let wrote = false;
    if (!fs.existsSync(cssPath) || fs.readFileSync(cssPath, 'utf8') !== css) {
      fs.writeFileSync(cssPath, css, 'utf8');
      wrote = true;
    }
    const ver = crypto.createHash('md5').update(css).digest('hex').slice(0, 8);
    const href = `{{WORKBENCH_WEB_BASE_URL}}/out/vs/code/browser/workbench/eproject.css?v=${ver}`;
    const tag = `<link rel="stylesheet" href="${href}">`;
    let html = fs.readFileSync(htmlPath, 'utf8');
    const existing = /<link rel="stylesheet" href="\{\{WORKBENCH_WEB_BASE_URL\}\}\/out\/vs\/code\/browser\/workbench\/eproject\.css[^"]*">/;
    if (existing.test(html)) {
      const next = html.replace(existing, tag);
      if (next !== html) {
        fs.writeFileSync(htmlPath, next, 'utf8');
        wrote = true;
      }
    } else {
      // vendor/ide 被整包替换后自愈：插到上游 workbench.css 那行后面
      const anchor = /(<link rel="stylesheet" href="\{\{WORKBENCH_WEB_BASE_URL\}\}\/out\/vs\/code\/browser\/workbench\/workbench\.css">)/;
      if (!anchor.test(html)) return { ok: false, reason: 'workbench.html 里找不到 workbench.css 锚点' };
      fs.writeFileSync(htmlPath, html.replace(anchor, `$1\n\t\t${tag}`), 'utf8');
      wrote = true;
    }
    return { ok: true, wrote, cssPath, htmlPath, ver };
  } catch (err) {
    // 只读/被占用的 vendor 树不能拖垮宿主启动
    return { ok: false, reason: String(err.message || err) };
  }
}

/**
 * EProject 生成脚本（与 eproject.css 同一套路：写文件 + 在 workbench.html 里挂 <script>，每次启动自愈）。
 *
 * 历史：最初这里做的是「新用户第一次进软件区时，活动栏默认**不显示**『扩展』图标」——用的是工作台
 * 自己的机制（IndexedDB `vscode-web-state-db-global` → `ItemTable` → `workbench.activity.pinnedViewlets2`
 * 里把 `workbench.view.extensions` 那条的 `pinned` 改成 false，等价于用户自己取消勾选），
 * 不是 CSS `display:none`（CSS 藏会骗眼睛：菜单里那项照样勾着，用户取消/再勾都没反应）。
 *
 * **2026-10-12 用户：「拓展现在不需要隐藏」** → 这段脚本改为**把我们以前藏过的那次还原**：
 *   - 只认我们自己写下的标记 `eproject.extEntryDefaultHidden`：有标记才动（把 `pinned` 改回 true，
 *     等价于用户在活动栏右键菜单里重新勾上「扩展」），顺手把标记和重载标记清掉；
 *   - 没有标记就什么都不做 —— 用户在菜单里的勾选永远优先，我们绝不去覆盖。
 *   所以老 profile（被藏过）会在下次启动自动把「扩展」图标放回来，新 profile 从一开始就是显示的。
 *
 * 为什么脚本是 classic <script>（不是 module）：模块脚本是 deferred，classic 脚本在解析时立刻执行，
 * 才能抢在工作台自己的 workbench.js（模块）读取存储之前把状态写好。
 */
function extEntryScriptText() {
  return `/* EProject 生成文件 —— 每次启动由 lib/vscodium.js 重写，手动修改会在下次启动被覆盖。 */
(function () {
  var KEY = 'workbench.activity.pinnedViewlets2';
  var DB = 'vscode-web-state-db-global';
  var ID = 'workbench.view.extensions';
  var MARK = 'eproject.extEntryDefaultHidden';
  var RELOADED = 'eproject.extEntryReloaded';
  function mark() { try { return localStorage.getItem(MARK); } catch (e) { return null; } }
  function dropFlags() {
    try { localStorage.removeItem(MARK); localStorage.removeItem(RELOADED); } catch (e) {}
  }
  // 没被我们藏过：一行都不动（用户在菜单里的勾选优先）
  if (!mark()) return;
  function write(cb) {
    var req;
    try { req = indexedDB.open(DB); } catch (e) { return cb(false); }
    req.onerror = function () { cb(false); };
    req.onblocked = function () { cb(false); };
    req.onsuccess = function () {
      var db = req.result;
      if (!db.objectStoreNames.contains('ItemTable')) return cb(false); // 工作台还没把仓库建起来
      var store;
      try { store = db.transaction('ItemTable', 'readwrite').objectStore('ItemTable'); } catch (e) { return cb(false); }
      var g = store.get(KEY);
      g.onerror = function () { cb(false); };
      g.onsuccess = function () {
        var list = g.result;
        if (typeof list === 'string') { try { list = JSON.parse(list); } catch (e) { list = null; } }
        if (!list || !list.length) return cb(true);   // 没有存储可改：清掉标记即可
        var hit = null;
        for (var i = 0; i < list.length; i++) { if (list[i] && list[i].id === ID) { hit = list[i]; } }
        if (!hit) return cb(true);
        if (hit.pinned === true) return cb(true);      // 已经是显示状态
        hit.pinned = true;                             // 还原成「勾上」
        var p = store.put(JSON.stringify(list), KEY);
        p.onsuccess = function () { cb(true); };
        p.onerror = function () { cb(false); };
      };
    };
  }
  function attempt(n) {
    write(function (ok) {
      if (ok) { dropFlags(); return; }
      if (n >= 20) { dropFlags(); return; }           // 存储始终不配合：别再纠缠，标记也清掉
      setTimeout(function () { attempt(n + 1); }, 500);
    });
  }
  attempt(0);
})();
`;
}

/** 幂等：写 eproject-ext-entry.js 并在 workbench.html 里挂上带内容哈希的 <script>。 */
function ensureExtEntryScript() {
  try {
    const htmlPath = path.join(WORKBENCH_DIR, 'workbench.html');
    if (!fs.existsSync(WORKBENCH_DIR) || !fs.existsSync(htmlPath)) {
      return { ok: false, reason: 'workbench 目录缺失（vendor/ide 未就绪）' };
    }
    const js = extEntryScriptText();
    const jsPath = path.join(WORKBENCH_DIR, 'eproject-ext-entry.js');
    let wrote = false;
    if (!fs.existsSync(jsPath) || fs.readFileSync(jsPath, 'utf8') !== js) {
      fs.writeFileSync(jsPath, js, 'utf8');
      wrote = true;
    }
    const ver = crypto.createHash('md5').update(js).digest('hex').slice(0, 8);
    const tag = `<script nonce="{{WORKBENCH_SCRIPT_NONCE}}" src="{{WORKBENCH_WEB_BASE_URL}}/out/vs/code/browser/workbench/eproject-ext-entry.js?v=${ver}"></script>`;
    let html = fs.readFileSync(htmlPath, 'utf8');
    const existing = /<script nonce="\{\{WORKBENCH_SCRIPT_NONCE\}\}" src="\{\{WORKBENCH_WEB_BASE_URL\}\}\/out\/vs\/code\/browser\/workbench\/eproject-ext-entry\.js[^"]*"><\/script>/;
    if (existing.test(html)) {
      const next = html.replace(existing, tag);
      if (next !== html) {
        fs.writeFileSync(htmlPath, next, 'utf8');
        wrote = true;
      }
    } else {
      // 挂在工作台主脚本前面（classic 脚本解析期就执行，抢占存储先机；module 脚本是 deferred）
      const anchor = /(<script type="module" src="\{\{WORKBENCH_WEB_BASE_URL\}\}\/out\/vs\/code\/browser\/workbench\/workbench\.js"><\/script>)/;
      if (!anchor.test(html)) return { ok: false, reason: 'workbench.html 里找不到 workbench.js 锚点' };
      fs.writeFileSync(htmlPath, html.replace(anchor, `$1\n\t\t${tag}`), 'utf8');
      wrote = true;
    }
    return { ok: true, wrote, jsPath, htmlPath, ver };
  } catch (err) {
    return { ok: false, reason: String(err.message || err) };
  }
}

function loadProduct() {
  try {
    return JSON.parse(fs.readFileSync(PRODUCT_JSON, 'utf8'));
  } catch {
    return {
      nameLong: 'EProject VSCodium',
      dataFolderName: '.eproject-vscodium',
      enableTelemetry: false,
    };
  }
}

/**
 * 商城装的 KiCad 类扩展（如 KiCad Studio Kit）只扫 PATH / 系统安装目录，不知道
 * EProject 里选的那份本机 KiCad（settings.kicadRoot）→ 报「KiCad CLI (kicad-cli) was not found」，连带
 * 「CLI SVG fallback was unavailable」（交互渲染器空白时的兜底也失效）。
 * 这里在启动写 settings.json 时把内置路径补给它：
 *   - 只在该扩展确实安装时写（没装就不留未知配置键）
 *   - 用户自己填过的路径优先，除非它已经指向不存在的文件
 *   - 扩展卸载后，清掉我们写过的那两个键
 */
function kicadStudioInstalled(userDataDir) {
  try {
    const extDir = path.join(userDataDir, 'extensions');
    return fs
      .readdirSync(extDir)
      .some((d) => d.toLowerCase().startsWith('oaslananka.kicadstudiokit-'));
  } catch {
    return false;
  }
}

function ensureKicadStudioPaths(settings, userDataDir) {
  const CLI_KEY = 'kicadstudio.kicadCliPath';
  const DIR_KEY = 'kicadstudio.kicadPath';
  // 每次起工作台都重算：设置里换成用户自己的 KiCad 后，内置 VSCodium 的 KiCad 扩展也立刻跟着走
  const KICAD_DIR = kicadBundled.resolveKicadRoot();
  /* 没选本机 KiCad（2026-10-25 起没有内置兜底）→ 绝不能往扩展设置里写相对路径 */
  if (!KICAD_DIR) return;
  const KICAD_CLI = path.join(KICAD_DIR, 'bin', process.platform === 'win32' ? 'kicad-cli.exe' : 'kicad-cli');
  const installed = kicadStudioInstalled(userDataDir);
  if (!installed) {
    if (settings[CLI_KEY] === KICAD_CLI) delete settings[CLI_KEY];
    if (settings[DIR_KEY] === KICAD_DIR) delete settings[DIR_KEY];
    return;
  }
  if (!fs.existsSync(KICAD_CLI)) return; // 找不到可执行文件就别指过去
  // 空值、或「像个路径但文件已不在」才覆盖；flatpak 这类命令串原样保留
  const stale = (v) => {
    if (!v || !String(v).trim()) return true;
    const s = String(v).trim();
    const looksLikePath = /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/');
    return looksLikePath && !fs.existsSync(s);
  };
  if (stale(settings[CLI_KEY])) settings[CLI_KEY] = KICAD_CLI;
  if (stale(settings[DIR_KEY])) settings[DIR_KEY] = KICAD_DIR;
}

/** Keep Chat/Agent panel closed on every launch (offline host defaults). */
function ensureUserSettings(userDataDir, locale = 'zh-cn') {
  try {
    const userDir = path.join(userDataDir, 'User');
    fs.mkdirSync(userDir, { recursive: true });
    const settingsPath = path.join(userDir, 'settings.json');
    const desired = {
      'chat.disableAIFeatures': true,
      'chat.agent.enabled': false,
      'chat.commandCenter.enabled': false,
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'workbench.startupEditor': 'none',
      'github.copilot.enable': { '*': false },
      'github.copilot.editor.enableAutoCompletions': false,
      'workbench.panel.defaultLocation': 'bottom',
      // 活动栏必须显示（文件/搜索/源代码管理…）。之前为「隐藏扩展商城」整条隐藏过，
      // 但用户要的是「右键取消勾选单项」那种效果 —— 整条隐藏是错的粒度，这里改为
      // 主动删掉我们历史上写入的这两个键（即使 desired 不再包含，current 里也可能残留）。
    };
    let current = {};
    if (fs.existsSync(settingsPath)) {
      try {
        current = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      } catch {
        current = {};
      }
    }
    const next = { ...current, ...desired };
    next.locale = locale;
    // 用户 2026-09-29：「软件区域的底下的这个蓝色条子……改成深灰色，现在这个蓝色不好看」。
    // 那抹蓝是当前主题（Visual Studio Dark，即原 Dark+）的 statusBar.background = #007acc。
    // 走 workbench.colorCustomizations 而不是改主题 JSON / 注入 CSS：主题本身不动，
    // 用户以后换别的主题这条依然生效；颜色与 EProject 外壳一致
    // （#3c3c3c = --bg-title/--bg-input，字 --text #cccccc，悬停 #4d4d4d = 解析结果那枚按钮的灰）。
    // 用户自己写的**其它** colorCustomizations 键原样保留，只压这几个状态栏键。
    const prevCustom = next['workbench.colorCustomizations'];
    next['workbench.colorCustomizations'] = {
      ...(prevCustom && typeof prevCustom === 'object' && !Array.isArray(prevCustom) ? prevCustom : {}),
      'statusBar.background': '#3c3c3c',
      'statusBar.foreground': '#cccccc',
      // 这套主题（Dark (Visual Studio)）在**窗口失焦**时用 `statusBar.inactiveBackground`
      // = #1476B8（另一抹蓝）。内嵌在 EProject 里的工作台几乎一直是「失焦」态，
      // 所以这条必须一起压，否则看到的还是蓝的。
      'statusBar.inactiveBackground': '#3c3c3c',
      'statusBar.inactiveForeground': '#cccccc',
      'statusBar.border': '#3c3c3c',
      'statusBar.noFolderBackground': '#3c3c3c',
      'statusBar.noFolderForeground': '#cccccc',
      'statusBar.debuggingBackground': '#3c3c3c',
      'statusBarItem.hoverBackground': '#4d4d4d',
      'statusBarItem.remoteBackground': '#3c3c3c',
      'statusBarItem.remoteForeground': '#cccccc',
    };
    // 历史版本写过「整条隐藏活动栏」，与用户要的「单项隐藏」不符 → 无条件清除
    delete next['workbench.activityBar.location'];
    delete next['workbench.activityBar.visible'];
    // 商城装的 KiCad 扩展需要知道本机 kicad-cli / KiCad 在哪（见该函数注释）
    ensureKicadStudioPaths(next, userDataDir);
    fs.writeFileSync(settingsPath, JSON.stringify(next, null, 2), 'utf8');
    const argvPath = path.join(userDataDir, 'argv.json');
    let argv = {};
    if (fs.existsSync(argvPath)) {
      try {
        argv = JSON.parse(fs.readFileSync(argvPath, 'utf8'));
      } catch {
        argv = {};
      }
    }
    argv.locale = locale;
    fs.writeFileSync(argvPath, JSON.stringify(argv, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 设置 → 外观 → VSCodium 主题
 * 枚举内置 workbench 主题 + 用户已装扩展提供的主题（NLS 占位符解析出真实显示名），
 * 并读出当前 workbench.colorTheme。全部来自磁盘，不依赖工作台进程是否在跑；
 * 写入与 ensureUserSettings 同一路径、同一格式（2 空格缩进），合并语义保证
 * 该键不进 desired 白名单也不会被重启覆盖。
 */
function userDataRoot() {
  return path.join(os.homedir(), loadProduct().dataFolderName || '.eproject-vscodium');
}

function resolveThemeLabel(extRoot, s) {
  if (typeof s !== 'string' || !/^%[^%]+%$/.test(s)) return s || '';
  const key = s.slice(1, -1);
  for (const f of ['package.nls.zh-cn.json', 'package.nls.zh-hans.json', 'package.nls.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(extRoot, f), 'utf8'));
      if (j[key]) return j[key];
    } catch { /* 该 nls 文件不存在/不可解析 → 下一个 */ }
  }
  return s;
}

function collectThemeDir(extRoot, source, seen, list) {
  let dirs;
  try {
    dirs = fs.readdirSync(extRoot, { withFileTypes: true });
  } catch {
    return; // 目录不存在（如未装任何扩展）很正常
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const root = path.join(extRoot, d.name);
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    } catch {
      continue;
    }
    for (const th of (pkg.contributes && pkg.contributes.themes) || []) {
      const id = th.id || th.label;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push({
        id,
        label: resolveThemeLabel(root, th.label) || id,
        uiTheme: th.uiTheme || 'vs-dark',
        source,
      });
    }
  }
}

function listColorThemes() {
  const seen = new Set();
  const list = [];
  collectThemeDir(path.join(__dirname, '..', 'vendor', 'ide', 'code-server', 'lib', 'vscode', 'extensions'), 'builtin', seen, list);
  collectThemeDir(path.join(userDataRoot(), 'extensions'), 'installed', seen, list);
  const rank = (u) => (String(u).startsWith('hc') ? 2 : u === 'vs' ? 1 : 0);
  list.sort((a, b) => rank(a.uiTheme) - rank(b.uiTheme) || String(a.label).localeCompare(String(b.label)));
  let current = '';
  try {
    const s = JSON.parse(fs.readFileSync(path.join(userDataRoot(), 'User', 'settings.json'), 'utf8'));
    if (typeof s['workbench.colorTheme'] === 'string') current = s['workbench.colorTheme'];
  } catch { /* 无 settings.json → 默认主题 */ }
  return { ok: true, themes: list, current };
}

/** 空值 = 删键（回退构建默认）；非空 = 写 workbench.colorTheme。 */
function setColorTheme(value) {
  const userDir = path.join(userDataRoot(), 'User');
  fs.mkdirSync(userDir, { recursive: true });
  const file = path.join(userDir, 'settings.json');
  let s = {};
  if (fs.existsSync(file)) {
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { s = {}; }
  }
  const v = String(value || '').trim();
  if (v) s['workbench.colorTheme'] = v;
  else delete s['workbench.colorTheme'];
  fs.writeFileSync(file, JSON.stringify(s, null, 2), 'utf8');
  return { ok: true, current: v };
}

/**
 * Windows path → file URI.
 * Use Node's pathToFileURL: it percent-encodes spaces / # / ? / non-ASCII,
 * which hand-rolled concatenation forgot — an un-encoded '#' or '?' makes the
 * URI parse differently in code-server and yields 「工作区不存在」.
 * (Also never URI.parse a raw drive path: `D:` is not a scheme.)
 */
function pathToFileUri(p) {
  if (!p) return '';
  try {
    return pathToFileURL(path.resolve(p)).href;
  } catch {
    return '';
  }
}

/** Path form safe for code-server CLI (forward slashes avoid cmd/shell mangling). */
function toCliPath(p) {
  if (!p) return '';
  return path.resolve(p).replace(/\\/g, '/');
}

/**
 * The `?folder=` value the workbench actually resolves.
 *
 * The web workbench bootstrap (workbench.js, class with QUERY_PARAM_FOLDER) does:
 *   remoteAuthority && value.startsWith(path.sep)
 *     ? { folderUri: URI.from({ scheme: 'vscode-remote', path: value, authority }) }
 *     : { folderUri: URI.parse(value) }
 * This build always has a remoteAuthority ("remote"), so the **leading separator is
 * what makes the folder work**. Without it we fall into URI.parse('D:/dir/proj'),
 * which yields scheme `d` — the workbench renders the folder name but EVERY
 * resource fails with 「ENOPRO 未找到文件系统提供程序」/「Unable to resolve resource」
 * (that was the user-visible bug). Native backslashes fare worse (`D:\dir` parses
 * as scheme `D` + a relative path). Verified end-to-end 2026-09-23 on a real
 * ESP-IDF project against this bundled code-server:
 *   '/D:/dir/proj'  → explorer lists real files ✔
 *   '/D:\dir\proj'  → works, but the workspace name keeps the backslashes
 *   'D:/dir/proj'   → ENOPRO, no files    'D:\dir\proj' → relative-path errors
 *   'file:///D:/..' → 「工作区不存在」      '\D:\dir\proj' → blank page
 */
function toFolderParam(p) {
  if (!p) return '';
  const posix = path.resolve(p).replace(/\\/g, '/');
  return posix.startsWith('/') ? posix : `/${posix}`;
}

function clearBrokenWorkspaceState(userDataDir) {
  try {
    const ws = path.join(userDataDir, 'User', 'workspaceStorage');
    if (fs.existsSync(ws)) {
      for (const name of fs.readdirSync(ws)) {
        const dir = path.join(ws, name);
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
    const history = path.join(userDataDir, 'User', 'History');
    if (fs.existsSync(history)) {
      try {
        fs.rmSync(history, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop the persisted "last opened folder" (coder.json → query.folder).
 * code-server writes it on every load and, when a request arrives WITHOUT
 * ?folder=, 302-redirects to it. A folder we no longer manage then comes back
 * as 「工作区不存在」. We always pass ?folder= ourselves, so the memory is
 * only a liability — clear it. (Belt and braces with --ignore-last-opened.)
 */
function clearStaleLastOpened(userDataDir) {
  try {
    const p = path.join(userDataDir, 'coder.json');
    if (!fs.existsSync(p)) return false;
    const raw = fs.readFileSync(p, 'utf8').trim();
    const cur = raw ? JSON.parse(raw) : {};
    if (cur && cur.query) {
      delete cur.query;
      fs.writeFileSync(p, JSON.stringify(cur, null, 2), 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

function isPortFree(portNum) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(portNum, '127.0.0.1');
  });
}

async function pickPort(preferred = 8787) {
  for (let p = preferred; p < preferred + 20; p++) {
    if (await isPortFree(p)) return p;
  }
  return preferred + 100;
}

/**
 * 等到 HTTP 真的能应答再返回。
 * 固定 sleep(1800) 在冷启动（杀软扫描 926MB 的 vendor/ide）下不够：code-server 还没
 * listen，外壳的 iframe 已经导航过去 → ERR_CONNECTION_REFUSED → 软件区停在
 * chrome-error 错误页且无人重试（2026-09-23 实测日志证据）。
 * 任何状态码都算「可达」（code-server 会 302/200），只把连接类错误当未就绪。
 */
function waitForHttp(url, timeoutMs = 25000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve(true);
      });
      req.setTimeout(3000, () => {
        req.destroy();
        again();
      });
      req.on('error', again);
    };
    const again = () => {
      if (Date.now() - started >= timeoutMs) return resolve(false);
      setTimeout(attempt, 300);
    };
    attempt();
  });
}

/** 生成 code-server 需要的 Argon2 hash。用宿主自带的 argon2（与 code-server 同一版本）；
 *  失败时返回空串，回退到 PASSWORD 明文模式（功能可用但每个请求都要 argon2 验证）。
 *  2026-12-16：官方 Windows 发布包里的 argon2.node 是给自带 Node 24 编译的，直接在
 *  Electron 主进程 require 会原生崩溃（官方包宿主一启动就静默退出）。优先用宿主自带
 *  lib/node.exe 或系统 node 开子进程算 hash；没有可用 node 时才回落直接 require
 *（EProject 旧本地宿主里的 N-API 预编译版能在 Electron 里加载）。 */
async function hashAuthToken(token) {
  try {
    const argonDir = path.join(IDE_DIR, 'code-server', 'node_modules', 'argon2');
    const nodeExe = bundledNodePath() || whichSync('node');
    if (nodeExe) {
      const code = "const a=require(process.argv[2]);a.hash(process.argv[1]).then(h=>process.stdout.write(h)).catch(e=>{console.error(e.message);process.exit(1)})";
      const { stdout } = await execFileP(nodeExe, ['-e', code, token, argonDir], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
      const h = String(stdout || '').trim();
      if (h) return h;
    }
  } catch (e) {
    console.warn('[vscodium] argon2 预哈希（子进程）失败，尝试本地加载:', e && e.message);
  }
  try {
    const argon2 = require(path.join(IDE_DIR, 'code-server', 'node_modules', 'argon2'));
    return await argon2.hash(token);
  } catch (e) {
    console.warn('[vscodium] argon2 预哈希失败，回退明文认证:', e && e.message);
    return '';
  }
}

/** 把 session cookie 装进 Electron 默认 session。hash 模式不需要 POST /login，
 *  cookie 值就是 URL 编码后的 Argon2 hash（与 code-server login 的 Set-Cookie 一致）。
 *  属性必须是 secure=true + sameSite=no_restriction：工作台是 file:// 外壳里的
 *  跨站 iframe（127.0.0.1），SameSite=Lax/非 Secure 的 cookie 在 iframe 请求里不会带，
 *  code-server 就会跳 /login 显示密码界面。 */
async function installAuthCookie(portNum, token, hash) {
  try {
    const ses = require('electron').session.defaultSession;
    if (hash) {
      const value = encodeURIComponent(hash);
      await ses.cookies.set({
        url: `http://127.0.0.1:${portNum}/`,
        name: 'code-server-session',
        value,
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'no_restriction',
      });
      const got = await ses.cookies.get({ url: `http://127.0.0.1:${portNum}/`, name: 'code-server-session' });
      if (got && got.some((c) => c.value === value)) return true;
      console.warn('[vscodium] 注入 hashed session cookie 未生效，尝试 /login 回落');
    }
  } catch (e) {
    console.warn('[vscodium] 注入 hashed session cookie 失败:', e && e.message);
  }
  return token ? setCodeServerAuthCookie(portNum, token) : false;
}

/** code-server password auth 的 session cookie 兜底：先 POST /login 拿服务端生成的
 *  cookie，再注入 Electron 默认 session；iframe 在 cookie 生效后才导航。 */
function setCodeServerAuthCookie(portNum, token) {
  return new Promise((resolve) => {
    const body = `password=${encodeURIComponent(token)}`;
    const req = http.request({
      host: '127.0.0.1',
      port: portNum,
      path: '/login',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      res.resume();
      const raw = res.headers['set-cookie'];
      const cookies = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      let value = '';
      for (const c of cookies) {
        const m = /(?:^|;\s*)code-server-session=([^;]+)/.exec(String(c));
        if (m) { value = m[1]; break; }
      }
      if (!value) {
        console.warn('[vscodium] 登录后没有拿到 code-server session cookie');
        resolve(false);
        return;
      }
      (async () => {
        try {
          const ses = require('electron').session.defaultSession;
          await ses.cookies.set({
            url: `http://127.0.0.1:${portNum}/`,
            name: 'code-server-session',
            value,
            path: '/',
            httpOnly: true,
            secure: true,
            sameSite: 'no_restriction',
          });
          resolve(true);
        } catch (e) {
          console.warn('[vscodium] 注入登录 cookie 失败:', e && e.message);
          resolve(false);
        }
      })();
    });
    req.on('error', (e) => {
      console.warn('[vscodium] 登录 code-server 失败:', e && e.message);
      resolve(false);
    });
    req.setTimeout(5000, () => { try { req.destroy(); } catch { /* ignore */ } });
    req.end(body);
  });
}

/**
 * 单次 HTTP 探活：外壳用它判断「宿主是不是真的活着」。
 * Electron 33 没有子框架失败事件，跨源 iframe 的错误页外壳也读不到，
 * 所以自愈只能靠主动探测（renderer/app.js 的 probeWorkbench）。
 */
function ping(timeoutMs = 2500) {
  if (!baseUrl) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    const req = http.get(baseUrl, (res) => {
      res.resume();
      finish(true);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
  });
}

function detect() {
  const bin = findServerBin();
  const product = loadProduct();
  const vendorBuild = fs.existsSync(path.join(VENDOR_DIR, 'vscodium-master', 'build.sh'));
  const offlineHost = Boolean(firstExisting([
    path.join(IDE_DIR, 'code-server.cmd'),
    path.join(IDE_DIR, 'code-server.sh'),
    path.join(IDE_DIR, 'code-server', 'out', 'node', 'entry.js'),
  ]));
  return {
    ok: Boolean(bin),
    bin,
    offlineHost,
    running: Boolean(child && !child.killed && baseUrl),
    port,
    baseUrl,
    root: currentRoot,
    locale: currentLocale || localeFromSettings(),
    product: product.nameLong || 'EProject VSCodium',
    marketplace: 'open-vsx',
    vendorBuild,
    hint: bin
      ? offlineHost
        ? `离线内嵌宿主: ${bin}`
        : `VSCodium web host: ${bin}`
      : '缺少 vendor/ide/code-server（离线宿主）',
  };
}

/** 2026-11-26 用户「软件区域打不开」根因：code-server 以 detached 脱离 EProject 独立存活，
 *  上次运行留下的（进程被杀/崩溃没清）会和新起的共用同一 --user-data-dir 打架 → 工作台空白。
 *  起新的之前按 pidfile 干掉旧的那个，保证一个 user-data-dir 只有一个 code-server。 */
async function killStaleCodeServer(userDataDir) {
  const pidFile = path.join(userDataDir, '.eproject-code-server.pid');
  try {
    const old = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (Number.isFinite(old) && old > 0 && old !== process.pid) {
      // 安全闸（2026-11-26）：pid 会被系统复用，杀之前先确认这个 pid 确实是 code-server，
      // 免得误杀无辜进程（破坏性操作要安全）。查不到命令行就当不是、不杀。
      let isCodeServer = false;
      try {
        const q = process.platform === 'win32'
          ? await execFileP('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${old}").CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 })
          : await execFileP('ps', ['-p', String(old), '-o', 'command='], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 });
        isCodeServer = /code-server/i.test(String((q && q.stdout) || '') + String((q && q.stderr) || ''));
      } catch { /* 查不到就不杀 */ }
      if (isCodeServer) {
        if (process.platform === 'win32') {
          try {
            await execFileP('taskkill', ['/F', '/T', '/PID', String(old)], { windowsHide: true, timeout: 10000 });
          } catch { try { process.kill(old); } catch { /* 尽力而为 */ } }
        } else {
          try { process.kill(old); } catch { /* 尽力而为 */ }
        }
        await waitGone(old, 2000);
      }
    }
  } catch { /* 没有 pidfile 就跳过 */ }
  try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
}

/**
 * 用户 2026-12-16：「软件区域加载时，会有很多系统弹窗（黑色命令行窗口）」。
 * 根因：code-server 的 out/node/wrapper.js 用 `cp.fork(...)` 起内层进程时没带 windowsHide；
 * EProject 是无控制台的 GUI 进程，Node fork 出的 node.exe 会新分配一个可见控制台（Windows Terminal
 * 黑框），每次 code-server 启动/重启弹一个。启动前幂等补上 `windowsHide: true`，下次换 code-server
 * 版本也会自动重新打补丁。
 */
function ensureCodeServerHiddenConsole() {
  try {
    const wrapper = path.join(IDE_DIR, 'code-server', 'out', 'node', 'wrapper.js');
    if (!fs.existsSync(wrapper)) return false;
    const src = fs.readFileSync(wrapper, 'utf8');
    const anchor = /cp\.fork\(path\.join\(__dirname, "entry"\), \{\s*/;
    const m = anchor.exec(src);
    if (!m) return false;
    if (/windowsHide\s*:\s*true/.test(src.slice(m.index, m.index + 600))) return false;
    const patched = src.replace(anchor, `${m[0]}windowsHide: true,\n            `);
    if (patched === src) return false;
    fs.writeFileSync(wrapper, patched, 'utf8');
    console.log('[vscodium] 已给 code-server wrapper.js 补上 windowsHide（避免软件区启动弹出黑色命令行窗口）');
    return true;
  } catch (err) {
    console.warn('[vscodium] wrapper.js 隐藏控制台补丁失败:', (err && err.message) || err);
    return false;
  }
}

/** 串行 start：并发调用只会 spawn 一个宿主（见 opChain 注释）。 */
function start(opts = {}) {
  return enqueueOp(() => startImpl(opts));
}

async function startImpl(opts = {}) {
  /* 用户 2026-12-10：工作台页面的 showOpenDialog 也要走原生对话框（跨源 iframe 里
   * 浏览器文件选择器会被 Chrome 拒绝）。启动前幂等打补丁，失败不阻塞启动。 */
  try {
    const wp = require('./workbenchDialogPatch').ensure();
    if (wp && wp.ok && wp.changed) console.log('[workbenchDialogPatch] 已给工作台补上原生文件/文件夹对话框');
    else if (wp && !wp.ok) console.warn('[workbenchDialogPatch]', wp.message);
  } catch (e) { console.warn('[workbenchDialogPatch]', e.message); }
  const wantRoot = (opts.root || '').trim();
  const locale = opts.locale || localeFromSettings();
  // 2026-12-13：不再用 --auth none。每次启动生成随机密码，code-server 只接受
  // password auth；外壳在 iframe 加载前把对应的 session cookie 注入 Electron session，
  // 用户无感登录，但本机其它进程不能直接读写 8787。
  const authToken = String(opts.token || crypto.randomBytes(18).toString('hex'));
  if (wantRoot && !fs.existsSync(wantRoot)) {
    return { ok: false, message: `工作区不存在: ${wantRoot}。请选择有效的软件工程目录。` };
  }
  if (child && !child.killed && baseUrl && !opts.force) {
    const want = wantRoot ? toCliPath(wantRoot) : '';
    // running the same folder in the same language → nothing to do
    if ((want === currentRoot || !wantRoot) && locale === currentLocale) {
      // 宿主没重启但 renderer 可能是新加载的（或切换项目同根）：补装/刷新 session cookie，
      // 否则 iframe 会跳 /login 显示密码界面。
      await installAuthCookie(port, currentAuthToken, currentAuthHash);
      return { ok: true, baseUrl, port, root: currentRoot, restarted: false, message: 'VSCodium 已就绪' };
    }
  }
  const bin = findServerBin();
  const product = loadProduct();
  if (!bin) {
    return {
      ok: false,
      message: '缺少离线宿主 vendor/ide/code-server。请执行 scripts/prepare-vscodium.js 或重新解压 vendor/ide。',
    };
  }
  if (child && !child.killed) await stopImpl();
  // 预哈希后通过 HASHED_PASSWORD 传给 code-server：ARGON2 模式下每个请求只做
  // 常数时间字符串比较；直接用明文 PASSWORD 会让 code-server 走 PLAIN_TEXT，
  // 每个带 cookie 的请求都 argon2.verify（本机实测 55–112ms/次），软件区明显卡。
  const authHash = await hashAuthToken(authToken);

  port = await pickPort(opts.changePort && port ? port + 1 : (opts.port || 8787));
  // 空 root → 只开工作台，不带 ?folder=，避免「工作区不存在」
  const root = wantRoot ? toCliPath(wantRoot) : '';
  const folderParam = wantRoot ? toFolderParam(wantRoot) : '';
  const userData = path.join(os.homedir(), product.dataFolderName || '.eproject-vscodium');
  ensureUserSettings(userData, locale);
  ensureWorkbenchCss();
  ensureExtEntryScript();
  ensureLanguagePack(userData);
  // 内置工作台扩展（EProject Bridge）：搜索结果点击后由工作台侧执行
  // showTextDocument + 选中关键词 —— 不再依赖合成输入（见 lib/workbenchBridge.js）。
  const extSync = workbenchExt.sync(userData);
  // 2026-11-02：ESP-IDF 插件的「Web 门禁」补丁（串口选择/烧录按钮在 code-server 里被
  // uiKind=Web 整组门禁掉）——起工作台前收一次尾，幂等，详见 lib/extWebPatch.js
  try {
    require('./extWebPatch').ensureEspIdfWebPatch(userData);
  } catch {
    /* 补丁失败不挡工作台启动 */
  }
  // 2026-11-10：导入的扩展不允许更新 —— 市场更新顶掉导入版的还原成 VS Code 那份联接、
  // 悬空联接（VS Code 自己升级过）重指到现版本（幂等，起工作台前跑），详见 lib/extGate.js
  try {
    const lines = require('./extGate').syncImports();
    for (const line of lines) console.log(`[extGate] ${line}`);
  } catch (err) {
    console.log('[extGate] 导入自愈失败:', (err && err.message) || err);
  }
  clearBrokenWorkspaceState(userData);
  clearStaleLastOpened(userData);
  ensureCodeServerHiddenConsole();
  await killStaleCodeServer(userData);   // 起新 code-server 前干掉上次遗留的（2026-11-26「软件区域打不开」根治）
  const args = [
    '--bind-addr',
    `127.0.0.1:${port}`,
    '--disable-update-check',
    '--disable-telemetry',
    '--disable-workspace-trust',
    // Never honour the remembered last folder: only the folder we pass here
    // (CLI + ?folder=) may be opened, otherwise an abandoned path resurfaces
    // as 「工作区不存在」 on the next bare load.
    '--ignore-last-opened',
    // UI language for the workbench — from 设置 → 语言 → VSCodium 语言
    `--locale=${locale}`,
    '--user-data-dir',
    toCliPath(userData),
    '--extensions-dir',
    toCliPath(path.join(userData, 'extensions')),
  ];
  // 认证：随机密码通过 PASSWORD 环境变量传给 code-server；
  // 启动完成后 POST /login 拿 session cookie 再注入 iframe（见下方 waitForHttp 之后）。
  args.push('--auth', 'password');
  if (root) args.push(root);

  // 下面三个变量是为"换产品配置"预留的，但实测（2026-09-23）本 build 并不采纳：
  // 把 vendor/vscodium/product.json 的 nameLong 改成任意值后，工作台拿到的
  // productConfiguration 仍是编译进 out/** 的 `code-server`。
  // 因此 UI/默认值定制请走 profile 的 User/settings.json（ensureUserSettings）或扩展；
  // 要改品牌这类编译期常量，只能改产物或从源码重建宿主。
  //
  // 真正被读取的是给**扩展宿主**用的 EProject 变量：内置桥扩展靠它拿到本地桥的端口/令牌
  // （扩展宿主是 code-server 的子进程，继承这里的环境；profile 里的
  //  eproject-bridge.json 是兜底通道，见 resources/workbench-ext/eproject-bridge）。
  currentAuthToken = authToken;
  currentAuthHash = authHash;
  const env = {
    ...process.env,
    PASSWORD: authHash ? '' : authToken,
    // 优先 ARGON2：有 HASHED_PASSWORD 时 code-server 用常数时间比较而非每请求 argon2.verify
    HASHED_PASSWORD: authHash,
    CODE_SERVER_COOKIE_SUFFIX: '',
    EPROJECT_PRODUCT_JSON: PRODUCT_JSON,
    VSCODE_PRODUCT_JSON: PRODUCT_JSON,
    PRODUCT_NAME: product.nameLong || 'EProject VSCodium',
  };
  if (workbenchBridge.port) {
    env.EPROJECT_BRIDGE_PORT = String(workbenchBridge.port);
    env.EPROJECT_BRIDGE_TOKEN = workbenchBridge.token;
    env.EPROJECT_BRIDGE_FILE = path.join(userData, workbenchBridge.PORT_FILE);
  }

  let exe = bin;
  let spawnArgs = args;
  let useShell = false;
  if (bin.startsWith('[')) {
    const [nodeExe, entryJs] = JSON.parse(bin);
    exe = nodeExe;
    spawnArgs = [entryJs, ...args];
  } else if (/\.(cmd|bat|ps1)$/i.test(bin)) {
    // Prefer node + entry.js: shell:true lets cmd.exe mangle backslash paths (D:\ → D: URI bug).
    const entry = path.join(IDE_DIR, 'code-server', 'out', 'node', 'entry.js');
    const nodeExe = bundledNodePath() || whichSync('node') || process.execPath;
    if (fs.existsSync(entry) && nodeExe) {
      exe = nodeExe;
      spawnArgs = [entry, ...args];
      useShell = false;
    } else {
      useShell = true;
    }
  }

  child = spawn(exe, spawnArgs, {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: useShell,
    env,
  });
  child.on('error', () => {
    child = null;
    baseUrl = '';
  });
  child.unref();
  try { fs.writeFileSync(path.join(userData, '.eproject-code-server.pid'), String(child.pid)); } catch { /* 记不上不影响启动 */ }

  // 宿主被外部杀掉/自己崩溃时 child.killed 仍是 false → detect() 会永远报「运行中」、
  // ensure() 也会提前返回，外壳的自愈就再也重启不了它。用 exit 事件把状态收干净。
  const spawned = child;
  spawned.on('error', (err) => {
    console.warn('[vscodium] code-server spawn 失败:', (err && err.message) || err);
  });
  spawned.on('exit', (code, signal) => {
    const wasCurrent = child === spawned;
    if (wasCurrent) {
      child = null;
      baseUrl = '';
      currentRoot = '';
    }
    // 主动 stop 时 stopImpl() 会先把 child 置空；只记录“当前宿主自己异常退出”
    if (wasCurrent && code !== 0 && code !== null) {
      console.warn(`[vscodium] code-server 提前退出: code=${code} signal=${signal || ''}`);
    }
  });

  baseUrl = folderParam
    ? `http://127.0.0.1:${port}/?folder=${encodeURIComponent(folderParam)}`
    : `http://127.0.0.1:${port}`;
  currentRoot = root;
  currentLocale = locale;
  // 真正等到底层 HTTP 可应答，再让外壳把 iframe 导航过去。
  const ready = await waitForHttp(`http://127.0.0.1:${port}/`, 25000);
  if (ready) await installAuthCookie(port, authToken, authHash);
  return {
    ok: true,
    baseUrl,
    port,
    root,
    locale,
    ready,
    restarted: true,
    ext: extSync,
    message: ready
      ? `EProject VSCodium 已就绪 ${baseUrl}`
      : `EProject VSCodium 启动超时（${baseUrl} 25s 内无应答），已交由外壳重试`,
  };
}

async function stopImpl() {
  const pid = child && child.pid;
  const spawned = child;
  child = null;
  try {
    if (pid) {
      // 用户 2026-09-30：「会跳软件区域加载失败，但是软件区域显示加载失败，实际可用」的根因之一。
      // code-server 是 detached + stdio:'ignore' 起的，它自己还会 fork 出 vscode-server 子进程；
      // 只 kill 直系子进程（child.kill()）在 Windows 上既杀不干净、又会留下整棵孤儿子进程树 ——
      // 端口和 IDE 的工作区缓存被这些死实例长期占着，下一个实例就容易启动超时（界面报「软件区工作台加载失败」）。
      // 引擎那边（lib/mimo.js 的 killTree）早已用 taskkill /F /T 处理同类问题，这里对齐；
      // 2026-11-23 起一律异步发（同步 spawnSync 挂死 → 僵尸实例 → 软件区黑屏，见 killTree 注释）。
      if (process.platform === 'win32') {
        try {
          await execFileP('taskkill', ['/F', '/T', '/PID', String(pid)], {
            windowsHide: true,
            timeout: 10000,
          });
        } catch { /* 进程可能已经退出 */ }
      } else {
        try {
          process.kill(-pid, 'SIGKILL'); // detached 起的子进程自成进程组，负号杀整组
        } catch {
          try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
      // 等旧宿主真正释放端口再启动新宿主；否则 restart 时新旧两个进程会短暂并存。
      await waitGone(pid);
    }
    if (spawned && !spawned.killed) {
      try { spawned.kill(); } catch { /* ignore */ }
    }
  } catch {
    /* ignore */
  }
  baseUrl = '';
  port = 0;
  currentRoot = '';
  currentLocale = '';
  currentAuthToken = '';
  currentAuthHash = '';
  return { ok: true };
}

/** 串行 stop：restart 时先等旧宿主退出，避免端口/进程双开。 */
function stop() {
  return enqueueOp(() => stopImpl());
}

/**
 * Seed Microsoft Simplified Chinese language pack into the extensions dir
 * so a packaged .exe ships with Chinese available offline on first run.
 */
function ensureLanguagePack(userDataDir) {
  try {
    const extDir = path.join(userDataDir, 'extensions');
    const targetName = 'ms-ceintl.vscode-language-pack-zh-hans-1.131.0-universal';
    const target = path.join(extDir, targetName);
    // already present under any version folder?
    if (fs.existsSync(extDir)) {
      for (const name of fs.readdirSync(extDir)) {
        if (/^ms-ceintl\.vscode-language-pack-zh-hans-/i.test(name) && !name.endsWith('.obsolete')) {
          return true;
        }
      }
    }
    const srcCandidates = [
      path.join(IDE_DIR, 'langpack', 'zh-hans', 'extension'),
      path.join(IDE_DIR, 'preinstalled-extensions', targetName),
      path.join(__dirname, '..', 'resources', 'langpack', 'zh-hans', 'extension'),
    ];
    let src = '';
    for (const c of srcCandidates) {
      if (fs.existsSync(path.join(c, 'package.json'))) {
        src = c;
        break;
      }
    }
    if (!src) return false;

    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(src, target, { recursive: true });

    // mark as ui/workspace language pack so Configure Display Language sees it
    const pkgPath = path.join(target, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        pkg.extensionKind = pkg.extensionKind && pkg.extensionKind.length
          ? pkg.extensionKind
          : ['ui', 'workspace'];
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');
      } catch {
        /* ignore */
      }
    }

    // register in extensions.json (VS Code gallery-style entry)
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
    const id = 'ms-ceintl.vscode-language-pack-zh-hans';
    list = list.filter((e) => e && e.identifier && e.identifier.id !== id);
    list.push({
      identifier: { id },
      version: '1.131.0',
      location: {
        $mid: 1,
        fsPath: target.replace(/\//g, '\\'),
        scheme: 'file',
        path: '/' + target.replace(/\\/g, '/').replace(/^\/*/, ''),
      },
      relativeLocation: targetName,
      metadata: {
        isApplicationScoped: true,
        isBuiltin: false,
        installedTimestamp: Date.now(),
        pinned: true,
        source: 'vsix',
        id: 'e4ee7751-6514-4731-9cdb-7580ffa9e70b',
        publisherDisplayName: 'MS-CEINTL',
        targetPlatform: 'universal',
        isPreReleaseVersion: false,
      },
    });
    fs.writeFileSync(regPath, JSON.stringify(list), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** Silent lifecycle for always-on software pane. opts.force → restart the host. */
async function ensureForRoot(rootDir, opts = {}) {
  const want = (rootDir || '').trim();
  if (want && !fs.existsSync(want)) {
    return { ok: false, message: `工作区不存在: ${want}。请在项目里选择有效的软件目录。` };
  }
  const root = want ? toCliPath(want) : '';
  const locale = opts.locale || localeFromSettings();
  if (!opts.force && child && !child.killed && baseUrl) {
    // Same folder + same language: nothing to do.
    if (currentRoot === root && locale === currentLocale) {
      return { ok: true, baseUrl, port, root, restarted: false, message: 'ok' };
    }
    // Fast path: keep the running host and just switch folder via ?folder=.
    // This avoids a ~1.5s code-server cold restart when the user changes projects.
    if (locale === currentLocale) {
      currentRoot = root;
      currentLocale = locale;
      baseUrl = want
        ? `http://127.0.0.1:${port}/?folder=${encodeURIComponent(toFolderParam(want))}`
        : `http://127.0.0.1:${port}/`;
      // 切文件夹不重启宿主，但仍补装一次 session cookie，避免新导航跳 /login。
      await installAuthCookie(port, currentAuthToken, currentAuthHash);
      return { ok: true, baseUrl, port, root, restarted: false, message: 'ok' };
    }
  }
  return start({ root: want, force: true, locale, port: opts.port, changePort: opts.changePort });
}

module.exports = {
  detect,
  start,
  stop,
  ensureForRoot,
  ping,
  findServerBin,
  loadProduct,
  localeFromSettings,
  pathToFileUri,
  toFolderParam,
  toCliPath,
  ensureLanguagePack,
  ensureUserSettings,
  ensureWorkbenchCss,
  ensureExtEntryScript,
  listColorThemes,
  setColorTheme,
  // profile 根（= code-server 的 --user-data-dir）：工作台桥 / 内置扩展同步都按它定位
  userDataRoot,
  VENDOR_DIR,
  IDE_DIR,
};
