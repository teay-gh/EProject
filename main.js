'use strict';

/**
 * 日志管道断了不该把主进程炸掉（2026-09-30 用户截图：
 * 「A JavaScript error occurred in the main process / Error: EPIPE: broken pipe, write」，
 *  栈在 lib/workbenchBridge.js 的 log() → console.log）。
 *
 * 成因：应用是从某个终端/脚本（`electron.exe .`、开发脚本、CI 包装）里起来的，那个终端被关掉、
 * 或者写的是已经断开的标准输出管道时，console.log/console.error 就往坏掉的 socket 里写。
 * Node 对 Writable 的错误是**异步** emit 的，所以 workbenchBridge.js 里 log() 外面那层 try/catch
 * 拦不住它（同步 try 抓不到异步 error 事件），最终冒成 uncaughtException，
 * Electron 就弹出那个红色大对话框，还可能顺势中断主进程。
 *
 * 处理：给 stdout/stderr 挂上 error 监听（有监听器就不会再抛），日志写不出去就直接丢弃 ——
 * 日志丢失不是应用错误，界面与数据都不该受影响。其它类型的异常一切照旧。
 */
for (const stream of [process.stdout, process.stderr]) {
  if (stream && typeof stream.on === 'function') {
    stream.on('error', (err) => {
      if (err && err.code === 'EPIPE') return; // 管道已断：这条日志丢弃
      /* 其它 stdout/stderr 错误同样只丢弃：不能因为打印失败影响应用 */
    });
  }
}

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, session, globalShortcut, screen } = require('electron');
const path = require('path');
const fs = require('fs');

const store = require('./lib/store');
const launch = require('./lib/launch');
const shortcuts = require('./lib/shortcuts');
const kicadScan = require('./lib/kicadScan');
const hwNets = require('./lib/hwNets');   // PCB 网络表：相连器件查询（2026-11-23）
const hwGeom = require('./lib/hwGeom');   // 器件坐标（点击/框选命中测试用，用户 2026-09-30）
const kicadThemes = require('./lib/kicadThemes');
const ibom = require('./lib/ibom');   // KiCad InteractiveHtmlBom（iBOM）自动转换（用户 2026-12-18 第 3 条）
const fsWorkspace = require('./lib/fsWorkspace');
const fsPolicy = require('./lib/fsPolicy');
const vscodium = require('./lib/vscodium');
const extImport = require('./lib/extImport');   // 设置 → 扩展：审查 + 导入本机 VS Code 扩展（用户 2026-10-12）
const extProfiles = require('./lib/extProfiles'); // 项目级扩展启停（用户 2026-12-10）
const marketplace = require('./lib/marketplace');
const contentSearch = require('./lib/contentSearch');
const workbenchInput = require('./lib/workbenchInput');
const workbenchBridge = require('./lib/workbenchBridge');
const workbenchExt = require('./lib/workbenchExt');
const paneWindows = require('./lib/paneWindows');
const mimo = require('./lib/mimo');
const projectLocks = require('./lib/projectLocks');
const debugZookee = require('./lib/debug/zookee');
const aiParseMod = require('./lib/ai/parse');            // 硬件区 AI 解析原理图/PCB
const debugIio = require('./lib/debug/iio');
const debugRec = require('./lib/debug/records');

/* ---------- 核显加速（设置 → 性能 → 核显加速）----------
 * 关闭后整个应用只走 CPU：Chromium 的 GPU 进程不再做栅格化/合成，画布与页面全部由
 * Skia 软件光栅 + 软件合成完成，内嵌 VSCodium 那一帧、独立窗口也一并适用。
 *
 * 必须在 app ready **之前**决定（Electron 只在这个时间点接受
 * disableHardwareAcceleration()），所以这里在模块加载时同步读盘 —— 读的是
 * userData/projects.json 的 settings.gpuAccel（见 lib/store.js 的 readGpuAccelSync）。
 * 渲染层（设置页）改完只是落库，重启后本行才会按新值生效。
 */
const GPU_ACCEL_ON = store.readGpuAccelSync();
if (!GPU_ACCEL_ON) {
  app.disableHardwareAcceleration();                       // = --disable-gpu
  app.commandLine.appendSwitch('disable-gpu-compositing'); // 连合成也走软件
}

let mainWindow = null;
/** 同一主进程里的全部 EProject 主窗口（第二次点 start.bat 会在这里再建一个）。 */
const windows = new Set();
function liveWindows() {
  return [...windows].filter((w) => w && !w.isDestroyed());
}

/**
 * Main-process UI strings (native dialogs / error text). Renderer-provided
 * titles always win; this only covers the defaults and copy raised here.
 * Follows 设置 → 语言 → EProject 界面语言 (store.settings.uiLang).
 */
const MAIN_I18N = {
  '选择文件': 'Select a file',
  '选择文件夹': 'Select a folder',
  '保存文件': 'Save file',
  '添加技术手册 PDF': 'Add datasheet PDF',
  '所有文件': 'All files',
  '导出项目台账': 'Export project ledger',
  '导入项目台账': 'Import project ledger',
  '软件根目录不存在: {p}': 'Software root does not exist: {p}',
  '命令为空': 'Empty command',
  '路径不存在: {p}': 'Path does not exist: {p}',
  '空路径': 'Empty path',
  '已打开: {p}': 'Opened: {p}',
  '已在资源管理器中定位: {p}': 'Revealed in file explorer: {p}',
  '[超时 120s，已终止]': '[timeout after 120s, terminated]',
  '[错误]': '[error]',
};

function mt(key, params) {
  let lang = 'zh';
  try {
    const s = store.getSettings();
    if (s && s.uiLang === 'en') lang = 'en';
  } catch {
    /* store not ready yet — keep zh */
  }
  const src = String(key);
  const out = lang === 'en' && MAIN_I18N[src] ? MAIN_I18N[src] : src;
  if (!params) return out;
  return out.replace(/\{(\w+)\}/g, (m, k) => (params[k] === undefined ? m : String(params[k])));
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 680,
    backgroundColor: '#1e1e1e',
    title: 'EProject Beta V0.1.1',
    // 窗口/任务栏图标与顶栏那枚 .app-mark 统一（同一个 E）：assets/icon.ico 是 9 帧多尺寸，
    // 由界面里的 .app-mark（18px、圆角 4、135° 渐变 #0e639c→#4ec9b0、白色粗体 E）等比渲染出来。
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  windows.add(win);
  mainWindow = win;
  // 多窗口时 mainWindow 指向最后聚焦的那个：原生对话框/独立窗口以用户当前所在窗口为父窗。
  win.on('focus', () => {
    mainWindow = win;
    setTimeout(syncGlobalShortcut, 0);
  });
  win.on('blur', () => {
    // 两个 EProject 窗口切换时另一个仍聚焦，不能立刻注销。
    setTimeout(() => { if (!eprojectFocused()) unregisterGlobalShortcut(); }, 50);
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // 窗口销毁时释放它打开的项目锁；同进程另一个窗口仍可继续使用自己的项目。
  const ownerId = projectLocks.ownerFor(win.webContents);
  win.webContents.once('destroyed', () => {
    try { projectLocks.releaseOwner(ownerId); } catch { /* ignore */ }
    try { shortcutZoneRects.delete(win.webContents.id); } catch { /* ignore */ }
  });
  // 工作台 iframe 每次加载/重载都把快捷键桥重新注入一次（跨源 iframe 的外壳 before-input 收不到键）。
  const reinject = () => setTimeout(() => injectWorkbenchShortcutBridge(win), 200);
  win.webContents.on('did-frame-finish-load', reinject);
  win.webContents.on('did-finish-load', reinject);
  win.webContents.on('did-navigate-in-page', reinject);
  win.on('closed', () => {
    windows.delete(win);
    try { projectLocks.releaseOwner(ownerId); } catch { /* ignore */ }
    if (mainWindow === win) mainWindow = liveWindows()[0] || null;
  });
  win.on('maximize', () => win.webContents.send('win:state', { maximized: true }));
  win.on('unmaximize', () => win.webContents.send('win:state', { maximized: false }));

  // 应用级快捷键：内嵌 VSCodium 是同文档 iframe，焦点在编辑器里时渲染层收不到 keydown，
  // 所以在这里（WebContents 输入层）拦截并转发给渲染层执行。
  // 命中 lib/shortcuts.js ACTIONS 里的任一配置；Ctrl+S / Ctrl+P 等仍交给页面与 VSCodium 自己处理。
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    const combo = shortcuts.comboFromInput(input);
    if (!combo) return;
    let settings = null;
    try {
      settings = store.getSettings();
    } catch {
      /* store 还没初始化：用默认值兜底 */
    }
    const hit = shortcuts.ACTIONS.find((a) => combo === shortcuts.current(settings, a.name));
    if (!hit) return;
    event.preventDefault();
    fireShortcutFromMain(hit.name, combo, win);
  });

  // 鼠标侧键（Mouse4 = 后退 / Mouse5 = 前进）：Windows 把这两颗键作为 app-command 上报。
  // 阻止默认的后退/前进导航，再转给渲染层按「设置 → 快捷键」判断要不要触发布局切换。
  // 焦点在内嵌 VSCodium iframe 里时，渲染层收不到 mousedown，这条路径仍能生效。
  win.on('app-command', (event, command) => {
    if (command !== 'browser-backward' && command !== 'browser-forward') return;
    event.preventDefault();
    win.webContents.send('shortcut:mouse', { button: command === 'browser-backward' ? 'Mouse4' : 'Mouse5', zone: pointerZoneForWindow(win) });
  });
  return win;
}

function send(channel, payload) {
  for (const win of liveWindows()) {
    try { win.webContents.send(channel, payload); } catch { /* ignore */ }
  }
}

/* 指针区域（给快捷键分派用）：renderer 上报硬件/软件 pane 的 client rect，
 * 主进程用 screen.getCursorScreenPoint() 判断光标在哪一栏。这样即使光标停在
 * 跨源 code-server iframe 上（父文档收不到 mousemove），快捷键仍能知道 zone。 */
const shortcutZoneRects = new Map();
function setShortcutZones(webContents, zones) {
  if (!webContents || webContents.isDestroyed()) return;
  const norm = (r) => {
    if (!r || typeof r !== 'object') return null;
    const x = Number(r.x), y = Number(r.y), w = Number(r.w), h = Number(r.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
    return { x, y, w, h };
  };
  shortcutZoneRects.set(webContents.id, { hw: norm(zones && zones.hw), sw: norm(zones && zones.sw) });
}
function pointerZoneForWindow(win) {
  if (!win || win.isDestroyed()) return 'neutral';
  const zones = shortcutZoneRects.get(win.webContents.id);
  if (!zones) return 'neutral';
  let p = null;
  try { p = screen.getCursorScreenPoint(); } catch { return 'neutral'; }
  const b = win.getContentBounds();
  const inside = (r) => r && p.x >= b.x + r.x && p.x <= b.x + r.x + r.w && p.y >= b.y + r.y && p.y <= b.y + r.y + r.h;
  if (inside(zones.hw)) return 'hw';
  if (inside(zones.sw)) return 'sw';
  return 'neutral';
}

/* ---------- 应用级键盘快捷键：焦点在 VSCodium iframe 里时 before-input-event 收不到 ----------
 * code-server 是 OOPIF：切到「仅软件」后焦点在 iframe，主窗口的 WebContents
 * before-input-event 不再收到按键；原来的键盘快捷键因此只能在双栏/仅硬件时工作。
 * 这里在窗口获得焦点期间把配置的键盘组合注册成 Electron globalShortcut，焦点在
 * iframe 里也能命中；失去焦点立即注销，不长期占用系统全局快捷键。
 * Mouse4/5 不走 globalShortcut（Electron 没有鼠标 accelerator），继续走 app-command。
 */
let globalShortcutCombo = '';
let globalShortcutAccel = '';
let globalShortcutWarned = '';
let lastShortcutFire = { combo: '', at: 0 };
function eprojectFocused() {
  return liveWindows().some((w) => w.isFocused());
}
function unregisterGlobalShortcut() {
  if (!globalShortcutAccel) return;
  const old = globalShortcutAccel;
  globalShortcutCombo = '';
  globalShortcutAccel = '';
  try { globalShortcut.unregister(old); } catch { /* ignore */ }
}
/** before-input-event 与 globalShortcut 可能同时命中一次按键：主进程侧去重。 */
function fireShortcutFromMain(name, combo, win) {
  const now = Date.now();
  if (lastShortcutFire.name === name && lastShortcutFire.combo === combo && now - lastShortcutFire.at < 120) return;
  lastShortcutFire = { name, combo, at: now };
  const focused = BrowserWindow.getFocusedWindow();
  const target = win && !win.isDestroyed() ? win : (focused && windows.has(focused) ? focused : mainWindow);
  if (target && !target.isDestroyed()) {
    target.webContents.send('shortcut:fire', { name, combo, zone: pointerZoneForWindow(target) });
  }
}
/** 注入到工作台 iframe：把按键事件 postMessage 回 EProject 外壳。
 *  code-server iframe 是 OOPIF，外壳的 before-input-event 收不到它的按键；
 *  这个桥不依赖 globalShortcut（Ctrl+Alt+L 可能被系统/其它程序占用）。
 *  只转发带修饰键的 keydown，具体是否命中由外壳按当前配置判断。 */
const SHORTCUT_BRIDGE_CODE = `(() => {
  if (window.__epShortcutBridge) return true;
  window.__epShortcutBridge = true;
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.altKey || e.shiftKey || e.metaKey)) return;
    try {
      parent.postMessage({
        type: 'ep-shortcut-key',
        code: e.code || '',
        key: e.key || '',
        ctrlKey: !!e.ctrlKey,
        altKey: !!e.altKey,
        shiftKey: !!e.shiftKey,
        metaKey: !!e.metaKey,
        screenX: Number.isFinite(e.screenX) ? e.screenX : null,
        screenY: Number.isFinite(e.screenY) ? e.screenY : null,
      }, '*');
    } catch { /* ignore */ }
  }, true);
  try { parent.postMessage({ type: 'ep-shortcut-bridge-ready', url: String(location.href || '') }, '*'); } catch { /* ignore */ }
  return true;
})()`;

function injectWorkbenchShortcutBridge(win) {
  if (!win || win.isDestroyed()) return false;
  try {
    const frames = win.webContents.mainFrame.frames || [];
    const frame = frames.find((f) => /^https?:\/\/127\.0\.0\.1:\d+/.test(String(f.url || '')));
    if (!frame) return false;
    frame.executeJavaScript(SHORTCUT_BRIDGE_CODE, true).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

function syncGlobalShortcut() {
  let want = '';
  try {
    want = shortcuts.current(store.getSettings(), 'layout');
  } catch { /* store 还没初始化 */ }
  const keyboard = !!want && !/^Mouse[45]$/.test(want);
  if (!keyboard || !eprojectFocused()) {
    unregisterGlobalShortcut();
    return;
  }
  if (globalShortcutCombo && globalShortcutCombo !== want) unregisterGlobalShortcut();
  if (globalShortcutAccel && globalShortcutCombo === want && globalShortcut.isRegistered(globalShortcutAccel)) return;
  const candidates = [
    want,
    want.replace(/^Ctrl\+/i, 'CommandOrControl+'),
    want.replace(/^Ctrl\+/i, 'Control+'),
  ].filter((v, i, arr) => v && arr.indexOf(v) === i);
  for (const accel of candidates) {
    try {
      const ok = globalShortcut.register(accel, () => fireShortcutFromMain('layout', want));
      if (ok) {
        globalShortcutCombo = want;
        globalShortcutAccel = accel;
        return;
      }
    } catch { /* try next */ }
  }
  if (globalShortcutWarned !== want) {
    globalShortcutWarned = want;
    logShell(`globalShortcut 注册失败或冲突: ${want}`);
  }
}

/* ---------- store ---------- */
/* 新建空白软件工程（用户 2026-12-18：让用户选择存放路径，不再默认写 C 盘文档）：
 * baseDir = 用户在文件夹选择器里选中的父目录，在其下建 <工程名> 空文件夹。 */
ipcMain.handle('workspace:createSoftwareDir', async (_e, payload = {}) => {
  const bad = /[<>:"/\\|?*]/;
  const badName = (v) => !v || v === '.' || v === '..' || bad.test(v) || /[. ]$/.test(v) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(v);
  const name = String(payload.name || '').trim();
  if (badName(name)) return { ok: false, invalid: true };
  const rawBase = String(payload.baseDir || '').trim();
  if (!rawBase || !path.isAbsolute(rawBase)) return { ok: false, invalidBase: true };
  const base = path.resolve(rawBase);
  try {
    if (fs.existsSync(base) && !fs.statSync(base).isDirectory()) return { ok: false, error: '存放路径不是文件夹' };
    const dir = path.join(base, name);
    if (fs.existsSync(dir)) return { ok: false, exists: true, dir };
    fs.mkdirSync(dir, { recursive: true });
    return { ok: true, dir, base };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});
ipcMain.handle('shortcuts:setZones', (event, zones) => { setShortcutZones(event.sender, zones); return true; });
ipcMain.handle('shortcuts:getZone', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return pointerZoneForWindow(win);
});
ipcMain.handle('store:getAll', () => store.getAll());
ipcMain.handle('store:getProject', (_e, id) => store.getProject(id));
ipcMain.handle('store:createProject', (_e, data) => store.createProject(data));
ipcMain.handle('store:updateProject', (_e, id, data) => store.updateProject(id, data));
ipcMain.handle('store:setOrder', (_e, ids) => store.setOrder(ids || []));
ipcMain.handle('store:deleteProject', (_e, id) => {
  const r = store.deleteProject(id);
  try { projectLocks.drop(id); } catch { /* ignore */ }
  return r;
});
ipcMain.handle('store:getSettings', () => store.getSettings());
ipcMain.handle('store:setSettings', (_e, patch) => {
  const r = store.setSettings(patch);
  try { syncGlobalShortcut(); } catch { /* ignore */ }
  return r;
});

/* ---------- 项目独占锁（多窗口/多进程） ---------- */
ipcMain.handle('projectLocks:list', (event) => projectLocks.list(projectLocks.ownerFor(event.sender)));
ipcMain.handle('projectLocks:acquire', (event, id) => projectLocks.acquire(id, projectLocks.ownerFor(event.sender)));
ipcMain.handle('projectLocks:release', (event, id) => projectLocks.release(id, projectLocks.ownerFor(event.sender)));

ipcMain.handle('store:exportAll', async () => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: mt('导出项目台账'),
    defaultPath: 'eproject-projects.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled || !filePath) return { ok: false, reason: 'cancelled' };
  store.exportTo(filePath);
  return { ok: true, filePath };
});
ipcMain.handle('store:importAll', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: mt('导入项目台账'),
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths[0]) return { ok: false, reason: 'cancelled' };
  return store.importFrom(filePaths[0]);
});

/* ---------- dialogs ---------- */
ipcMain.handle('dialog:pickFile', async (_e, opts = {}) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: opts.title || mt('选择文件'),
    properties: ['openFile'],
    filters: opts.filters || [{ name: mt('所有文件'), extensions: ['*'] }],
  });
  return canceled ? null : filePaths[0] || null;
});
ipcMain.handle('dialog:pickFiles', async (_e, opts = {}) => {
  const props = ['openFile'];
  if (opts.multiple) props.push('multiSelections');
  const filters = (Array.isArray(opts.filters) && opts.filters.length)
    ? opts.filters
    : [{ name: mt('所有文件'), extensions: ['*'] }];
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: opts.title || mt('选择文件'),
    properties: props,
    filters,
  });
  return canceled ? [] : (filePaths || []);
});
ipcMain.handle('dialog:pickDir', async (_e, opts = {}) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: opts.title || mt('选择文件夹'),
    properties: ['openDirectory', 'createDirectory'],
  });
  return canceled ? null : filePaths[0] || null;
});
ipcMain.handle('dialog:saveFile', async (_e, opts = {}) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: opts.title || mt('保存文件'),
    defaultPath: opts.defaultPath || 'untitled.txt',
    filters: (Array.isArray(opts.filters) && opts.filters.length) ? opts.filters : undefined,
  });
  return canceled ? null : filePath || null;
});

/* ---------- 技术手册（2026-12-12）：<硬件工程>/EProjectData/Datasheets/ ----------
 * AI 窗口「+ 添加文件」里的「技术手册」页直接扫这个目录；外部 PDF 也拷到这里。
 * 旧 AI 解析下载的手册（EProjectData/AIAnalysis/Manuals）首次扫描时迁移过来。 */
function dsDir(hwRoot) {
  return path.join(String(hwRoot || ''), debugRec.ROOT_NAME, 'Datasheets');
}

async function dsScan(hwRoot) {
  const fsp = fs.promises;
  const root = String(hwRoot || '').trim();
  const dir = dsDir(root);
  if (!root) return { ok: false, dir, items: [] };
  try {
    // 旧中文目录布局先迁移为全英文路径（EProject数据/技术手册 → EProjectData/Datasheets）
    try { debugRec.migrateLegacyLayout(root); } catch { /* ignore */ }
    await fsp.mkdir(dir, { recursive: true });
    // 迁移旧 AI 解析目录里的 PDF（只补缺失的，不覆盖同名）
    const legacy = path.join(root, debugRec.ROOT_NAME, debugRec.AI_DIR, 'Manuals');
    try {
      const st = await fsp.stat(legacy);
      if (st.isDirectory()) {
        const names = await fsp.readdir(legacy);
        for (const name of names) {
          if (!/\.pdf$/i.test(name)) continue;
          const to = path.join(dir, name);
          try {
            await fsp.access(to);
            continue;
          } catch { /* missing → copy */ }
          try { await fsp.copyFile(path.join(legacy, name), to); } catch { /* ignore */ }
        }
      }
    } catch { /* no legacy dir */ }
    const names = await fsp.readdir(dir);
    const items = [];
    for (const name of names) {
      if (!/\.pdf$/i.test(name)) continue;
      const p = path.join(dir, name);
      let st = null;
      try { st = await fsp.stat(p); } catch { /* ignore */ }
      items.push({ name, path: p, size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
    }
    items.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    return { ok: true, dir, items };
  } catch (e) {
    return { ok: false, dir, items: [], error: String((e && e.message) || e) };
  }
}

ipcMain.handle('datasheet:scan', async (_e, hwRoot) => {
  if (!fsPolicy.isAllowed(hwRoot)) return fsPolicy.deny(hwRoot);
  return dsScan(hwRoot);
});

ipcMain.handle('datasheet:import', async (_e, hwRoot, paths) => {
  if (!fsPolicy.isAllowed(hwRoot)) return fsPolicy.deny(hwRoot);
  const dir = dsDir(hwRoot);
  if (!hwRoot) return dsScan(hwRoot);
  const scan = await dsScan(hwRoot); // 顺手建目录并迁移旧手册
  if (!scan.ok) return scan;
  let filePaths = Array.isArray(paths) ? paths.filter(Boolean) : [];
  if (!filePaths.length) {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: mt('添加技术手册 PDF'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (!r.canceled && Array.isArray(r.filePaths)) filePaths = r.filePaths;
  }
  for (const src of filePaths) {
    if (!/\.pdf$/i.test(src)) continue;
    let base = path.basename(src);
    let dst = path.join(dir, base);
    let n = 2;
    while (fs.existsSync(dst)) {
      base = `${path.basename(src, path.extname(src))} (${n})${path.extname(src)}`;
      dst = path.join(dir, base);
      n += 1;
    }
    try { await fs.promises.copyFile(src, dst); } catch { /* ignore */ }
  }
  return dsScan(hwRoot);
});

ipcMain.handle('datasheet:reveal', async (_e, hwRoot) => {
  if (!fsPolicy.isAllowed(hwRoot)) return fsPolicy.deny(hwRoot);
  const r = await dsScan(hwRoot);
  if (r.ok) { try { await shell.openPath(r.dir); } catch { /* ignore */ } }
  return r;
});

/* ---------- AI 附件：图片 / 其他文件（2026-12-13） ----------
 * 导入 = 原生多选 → 拷贝进 <硬件工程>/EProjectData/{Images|OtherFiles}/；
 * 打开文件夹 = shell.openPath（目录不存在时先建）。
 * 不覆盖同名文件：和手册一样自动加 (2)/(3)。 */
function attachUniqueDest(dir, src) {
  let base = path.basename(src);
  let dst = path.join(dir, base);
  let n = 2;
  while (fs.existsSync(dst)) {
    base = `${path.basename(src, path.extname(src))} (${n})${path.extname(src)}`;
    dst = path.join(dir, base);
    n += 1;
  }
  return dst;
}

ipcMain.handle('attach:import', async (_e, opts = {}) => {
  const dir = String(opts.dir || '').trim();
  if (!dir) return { ok: false, dir, imported: [], error: 'no dir' };
  if (!fsPolicy.isAllowed(dir)) return fsPolicy.deny(dir);
  const filters = (Array.isArray(opts.filters) && opts.filters.length)
    ? opts.filters
    : [{ name: '所有文件', extensions: ['*'] }];
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: opts.title || mt('导入文件'),
    properties: ['openFile', 'multiSelections'],
    filters,
  });
  if (canceled) return { ok: true, dir, imported: [] };
  try { await fs.promises.mkdir(dir, { recursive: true }); } catch { /* ignore */ }
  const imported = [];
  const skipped = [];
  for (const src of Array.isArray(filePaths) ? filePaths : []) {
    try {
      const st = await fs.promises.stat(src);
      if (!st.isFile()) continue;
      if (st.size > 200 * 1024 * 1024) { skipped.push(path.basename(src)); continue; }
      const dst = attachUniqueDest(dir, src);
      await fs.promises.copyFile(src, dst);
      imported.push(path.basename(dst));
    } catch { /* 单文件失败不影响其它 */ }
  }
  return { ok: true, dir, imported, skipped };
});

/* 外部文件直接拖入/粘贴：先“登记”到项目内（已位于项目根内则原地保留）。
 * 这样渲染层只读项目根，外部文件也能用，不需要把任意绝对路径暴露给 fs IPC。 */
ipcMain.handle('attach:stage', async (_e, opts = {}) => {
  const hwRoot = String(opts.hwRoot || '').trim();
  if (!hwRoot || !fsPolicy.isAllowed(hwRoot)) return fsPolicy.deny(hwRoot);
  const dir = path.join(hwRoot, debugRec.ROOT_NAME, 'OtherFiles');
  if (!fsPolicy.isAllowed(dir)) return fsPolicy.deny(dir);
  const paths = (Array.isArray(opts.paths) ? opts.paths : []).filter(Boolean).slice(0, 50);
  const items = [];
  const skipped = [];
  let madeDir = false;
  for (const src0 of paths) {
    const src = String(src0 || '');
    if (!src) continue;
    try {
      if (fsPolicy.isAllowed(src)) {
        const st = await fs.promises.stat(src);
        if (!st.isFile()) continue;
        items.push({ name: path.basename(src), path: src, copied: false });
        continue;
      }
      const st = await fs.promises.stat(src);
      if (!st.isFile()) continue;
      if (st.size > 200 * 1024 * 1024) { skipped.push(path.basename(src)); continue; }
      if (!madeDir) { await fs.promises.mkdir(dir, { recursive: true }); madeDir = true; }
      const dst = attachUniqueDest(dir, src);
      await fs.promises.copyFile(src, dst);
      items.push({ name: path.basename(dst), path: dst, copied: true });
    } catch { skipped.push(path.basename(src)); }
  }
  return { ok: true, dir, items, skipped };
});

ipcMain.handle('attach:reveal', async (_e, dir) => {
  const d = String(dir || '').trim();
  if (!d) return { ok: false };
  if (!fsPolicy.isAllowed(d)) return fsPolicy.deny(d);
  try { await fs.promises.mkdir(d, { recursive: true }); } catch { /* ignore */ }
  try { await shell.openPath(d); } catch { /* ignore */ }
  return { ok: true, dir: d };
});

/* ---------- kicad ---------- */
/* 设置 → 内置工具：选本机装的 KiCad（写 settings.kicadRoot；'' = 清空/未选择 —— 已无内置兜底）。
 * 只接受「bin 下真能找到 kicad-cli / kicad」的目录 —— 随手选错目录会让整套原理图/PCB 渲染报错，
 * 宁可在设置这一步就挡住（返回 code，由渲染层翻成中文提示）。改完不用重启：kicadBundled.detect()
 * 每次都重算根目录，重新检测一下就能看到新路径。 */
ipcMain.handle('kicad:setRoot', async (_e, dir) => {
  const kb = require('./lib/kicadBundled');
  const raw = String(dir == null ? '' : dir).trim();
  if (!raw) {
    store.setSettings({ kicadRoot: '' });
    const d = kb.detect();
    return { ok: true, custom: false, root: d.root, kicadPath: d.kicadPath, kicadCliPath: d.kicadCliPath };
  }
  // 「选择文件夹后自动查询文件夹内的 .exe」：用户在目录选择框里点哪一层都能认 ——
  //   ① 选的就是安装根（<dir>/bin/kicad-cli.exe 在）→ 直接用；
  //   ② 点进了 bin 里 → 用它的上一级当根；
  //   ③ 都没有 → 拒绝（不改设置），由渲染层提示。
  const cand = [raw, path.dirname(raw)].find((d) => kb.isKicadRoot(d)) || '';
  if (!cand) return { ok: false, code: 'no-kicad-here', dir: raw };
  store.setSettings({ kicadRoot: cand });
  const d = kb.detect();
  return { ok: true, custom: true, root: d.root, kicadPath: d.kicadPath, kicadCliPath: d.kicadCliPath, picked: raw };
});
/* 设置 → 内置工具 → 「测试」：真跑一遍，而不是只看文件在不在。
 *   KiCad    : 用当前生效的 kicad-cli 跑 `version`，退出码 0 且首行像版本号才算有效；
 *   VSCodium : 对工作台 URL 发一次 HTTP 请求，有应答（含 3xx）就算有效 —— 没起来/端口空 = 无效。
 * 返回 {kicad:{state:'on'|'err', version, detail, ms, cli, root}, vscodium:{state, url, status, detail}}。 */
ipcMain.handle('kicad:test', async () => {
  const kb = require('./lib/kicadBundled');
  const d = kb.detect();
  const out = {
    kicad: { state: 'err', root: d.root, cli: d.kicadCliPath, exe: d.kicadPath, version: '', detail: '', ms: 0 },
    vscodium: { state: 'err', url: '', status: 0, detail: '' },
  };

  const { spawnSync } = require('child_process');
  try {
    if (!d.kicadCliPath) {
      out.kicad.detail = 'no-cli';
    } else {
      const t0 = Date.now();
      const r = spawnSync(d.kicadCliPath, ['version'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
      out.kicad.ms = Date.now() - t0;
      const first = String((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/)[0] || '';
      if (r.status === 0 && /^\d+\.\d+/.test(first)) {
        out.kicad.state = 'on';
        out.kicad.version = first;
      } else {
        out.kicad.detail = first || `exit ${r.status}`;
      }
    }
  } catch (e) {
    out.kicad.detail = String((e && e.message) || e);
  }

  try {
    const info = vscodium.detect() || {};
    const url = info.baseUrl || '';
    out.vscodium.url = url;
    if (!url) {
      out.vscodium.detail = 'not-running';
    } else {
      out.vscodium.status = await new Promise((resolve) => {
        let done = false;
        const fin = (v) => { if (!done) { done = true; resolve(v); } };
        const req = require('http').get(url, { timeout: 6000 }, (res) => { res.resume(); fin(res.statusCode || 0); });
        req.on('error', () => fin(0));
        req.on('timeout', () => { try { req.destroy(); } catch {} fin(0); });
      });
      if (out.vscodium.status) out.vscodium.state = 'on';
      else out.vscodium.detail = 'no-response';
    }
  } catch (e) {
    out.vscodium.detail = String((e && e.message) || e);
  }

  return out;
});
ipcMain.handle('kicad:scanDir', (_e, dir) => kicadScan.scan(dir));
ipcMain.handle('kicad:inspectProject', (_e, projectFile) => kicadScan.inspectProject(projectFile));
ipcMain.handle('kicad:peekSch', (_e, schPath) => kicadScan.peekSch(schPath));
ipcMain.handle('kicad:connectedRefs', (_e, pcbFile, ref) => hwNets.connectedRefs(pcbFile, ref));
/* ---------------- 区域独立窗口：全屏 / 发送到第二屏幕（用户 2026-09-29） ----------------
 * 主渲染进程把「这一栏要显示什么」推给主进程（pane:push），主进程再转给独立窗口，
 * 并留一份 lastContent —— 独立窗口是后加载的页面，加载完会主动来取（pane:context）。
 * 独立窗口被用户直接关掉时回调 hooks.onClosed，通知主窗口把这一栏恢复显示。 */
const paneContent = { hw: null, sw: null };

ipcMain.handle('pane:open', (_e, kind, payload = {}) => {
  paneContent[kind === 'sw' ? 'sw' : 'hw'] = payload.content || null;
  paneWindows.setHooks({
    onClosed: (k) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pane:closed', k);
    },
  });
  try {
    return paneWindows.createPaneWindow({
      kind,
      fullscreen: !!payload.fullscreen,
      mainWindow,
    });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});
ipcMain.handle('pane:paneState', () => paneWindows.paneWindowsState());
ipcMain.handle('pane:context', (_e, kind) => {
  const key = kind === 'sw' ? 'sw' : 'hw';
  const content = paneContent[key] || {};
  const info = paneWindows.paneWindowInfo(key) || {};
  return {
    kind: key,
    title: paneWindows.PANE_TITLES[key],
    secondScreen: info.secondScreen,
    fullscreen: info.fullscreen,
    ...content,
  };
});
ipcMain.on('pane:push', (_e, kind, payload) => {
  const key = kind === 'sw' ? 'sw' : 'hw';
  paneContent[key] = payload;
  paneWindows.pushPaneContent(key, payload);
});
/* 独立窗口里的点击/勾选 → 转回主窗口的渲染进程执行。
   为什么绕一圈：状态（hwLayerState / 活动文档 / 图层导出）全在主窗口那侧，
   独立窗口只做显示与转发，这样「发送到第二屏幕」之后功能与界面上完全一致。 */
ipcMain.on('pane:action', (_e, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pane:action', payload);
});
ipcMain.handle('pane:close', (_e, kind) => paneWindows.closePaneWindow(kind));
ipcMain.handle('pane:fullscreen', (_e, kind, on) => paneWindows.setPaneFullscreen(kind, on));

ipcMain.handle('kicad:exportSvg', async (_e, filePath, kind) => {
  try {
    // kicad-cli 取设置里选的那份本机 KiCad（2026-10-25 起不再有内置 vendor/kicad）
    const cli = launch.detectTools().kicadCliPath || '';
    const settings = store.getSettings();
    const theme = settings.kicadTheme || '';
    // PCB 的图层开关由 EProject 自己记住（per 板子文件路径）——
    // 用户 2026-09-29 明确「完全独立：不看 .kicad_prl，EProject 自己记住每个 PCB 的图层开关」。
    const layers = (settings.pcbLayers || {})[filePath] || null;
    const svg = await kicadScan.exportSvg(filePath, kind || 'sch', cli, theme, layers);
    return { ok: true, svg };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
/** 一块板子实际有哪些图层 + 默认显示哪几层（硬件区左栏的图层开关用它铺列表）。 */
/* 器件几何：把原理图/PCB 里每个器件的毫米坐标给渲染端，用于点击/框选命中测试。
 * kicad-cli 导出的 SVG 没有元素 id，命中只能自己算（见 lib/hwGeom.js 头部注释）。
 * 按文件 mtime 缓存：图纸不动就不重复解析（601 个器件的板子解析一次约几十毫秒，够用）。 */
const hwGeomCache = new Map();
function hwGeomCached(file) {
  try {
    const st = fs.statSync(file);
    const key = file + '|' + st.mtimeMs + '|' + st.size;
    const hit = hwGeomCache.get(key);
    if (hit) return hit;
    let out;
    if (/\.kicad_pcb$/i.test(file)) out = hwGeom.pcbPositions(file);
    else out = hwGeom.schPositions(file);
    for (const k of hwGeomCache.keys()) if (k.startsWith(file + '|')) hwGeomCache.delete(k);
    hwGeomCache.set(key, out);
    return out;
  } catch (e) {
    return { error: e.message, items: [] };
  }
}
ipcMain.handle('kicad:geometry', (_e, payload = {}) => {
  const files = [];
  if (payload.file) files.push(payload.file);
  for (const f of payload.files || []) if (f) files.push(f);
  const out = {};
  for (const f of files) out[f] = hwGeomCached(f);
  return { ok: true, map: out };
});

ipcMain.handle('kicad:ibomEnsure', async (_e, filePath, opts = {}) => {
  const d = launch.detectTools();
  return ibom.ensure(filePath, {
    ...(opts && typeof opts === 'object' ? opts : {}),
    kicadRoot: (d && d.kicadRoot) || '',
    documentsDir: app.getPath('documents'),
  });
});
ipcMain.handle('kicad:pcbLayers', (_e, filePath) => {
  try {
    if (!filePath) return { ok: false, error: '未指定 PCB 文件' };
    const layers = kicadScan.parseBoardLayers(filePath);
    return {
      ok: true,
      layers,
      defaults: kicadScan.DEFAULT_PCB_LAYERS.slice(),
      visible: (store.getSettings().pcbLayers || {})[filePath] || null,
    };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
ipcMain.handle('kicad:exportAll', async (_e, sheetFiles, pcbFiles, projectFile) => {
  try {
    const cli = launch.detectTools().kicadCliPath || '';
    const settings = store.getSettings();
    const theme = settings.kicadTheme || '';
    const result = await kicadScan.exportAllDocs(
      sheetFiles || [],
      pcbFiles || [],
      projectFile || '',
      cli,
      theme,
      settings.pcbLayers || {}
    );
    return result;
  } catch (err) {
    return { ok: false, error: String(err.message || err), docs: {} };
  }
});
/* ---------------- 设置 → 扩展：审查（Open VSX + MS 商城）+ 导入本机 VS Code 扩展 ----------------
 * 用户 2026-10-12：「审查 open vsx 和 MS 商城都有的拓展才允许导入，如果是 MS 商城独有的不允许导入」。
 * 规则与实现见 lib/extImport.js（两个市场都查得到才放行，结果缓存 7 天）。 */
ipcMain.handle('ext:scan', () => {
  try {
    return { ok: true, root: extImport.LOCAL_ROOT, items: extImport.scanLocal() };
  } catch (err) {
    return { ok: false, error: String(err.message || err), root: extImport.LOCAL_ROOT, items: [] };
  }
});
ipcMain.handle('ext:review', async (_e, ids, force) => {
  try {
    return { ok: true, ...(await extImport.review(Array.isArray(ids) ? ids : [], !!force)) };
  } catch (err) {
    return { ok: false, error: String(err.message || err), results: {} };
  }
});
ipcMain.handle('ext:apply', async (_e, onIds, offIds) => {
  try {
    return { ok: true, ...(await extImport.applySelection(onIds, offIds)) };
  } catch (err) {
    return { ok: false, error: String(err.message || err), imported: [], removed: [], refused: [] };
  }
});
ipcMain.handle('ext:import', async (_e, ids) => {
  try {
    return { ok: true, ...(await extImport.importExtensions(Array.isArray(ids) ? ids : [])) };
  } catch (err) {
    return { ok: false, error: String(err.message || err), done: [], refused: [] };
  }
});
ipcMain.handle('ext:remove', (_e, ids) => {
  try {
    return { ok: true, ...extImport.removeExtensions(Array.isArray(ids) ? ids : []) };
  } catch (err) {
    return { ok: false, error: String(err.message || err), done: [] };
  }
});
/** 设置 → 外观：可用的 KiCad 图纸主题（内置 + 用户 colors/*.json）。 */
ipcMain.handle('kicad:themes', () => {
  try {
    const cli = launch.detectTools().kicadCliPath || '';
    return { ok: true, ...kicadThemes.list(cli) };
  } catch (err) {
    return { ok: false, error: String(err.message || err), items: [] };
  }
});

/* ---------- marketplace (Open VSX → 内嵌 VSCodium 的 profile) ---------- */
ipcMain.handle('marketplace:status', () => marketplace.galleryStatus());
ipcMain.handle('marketplace:search', async (_e, query, opts) => {
  try {
    return await marketplace.search(query, opts || {});
  } catch (err) {
    return { ok: false, error: String(err.message || err), items: [] };
  }
});
ipcMain.handle('marketplace:installed', () => {
  try {
    return { ok: true, items: marketplace.listInstalled(), dir: marketplace.extensionsDir() };
  } catch (err) {
    return { ok: false, error: String(err.message || err), items: [] };
  }
});
ipcMain.handle('marketplace:install', async (_e, namespace, name, version) => {
  try {
    return await marketplace.install(namespace, name, version);
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
ipcMain.handle('marketplace:uninstall', async (_e, id) => {
  try {
    return await marketplace.uninstall(id);
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
/* 图标：远端 https 或本机文件 → data:URL（渲染层 CSP 只允许 'self' data:，见 marketplace.js 注释） */
ipcMain.handle('marketplace:icon', async (_e, ref) => {
  try {
    return await marketplace.iconDataUrl(ref);
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
/* 详情：商城元数据 + README，取不到就退回归本机 package.json */
ipcMain.handle('marketplace:detail', async (_e, id, opts) => {
  try {
    return await marketplace.detail(id, opts || {});
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
/* 只用系统浏览器打开 http/https（详情页里的仓库/主页链接）；别的协议一律拒绝 */
ipcMain.handle('app:openExternal', async (_e, url) => {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: mt('只允许 http/https 链接') };
  await shell.openExternal(u);
  return { ok: true, url: u };
});

/* ---------- fs workspace (embedded editor) ----------
 * 只允许当前项目已登记目录（fsPolicy）：这是渲染层可调用的窄 API，不再暴露通用 writeFile。
 * readTree 是异步遍历；AI 附件按需传 maxFiles/maxNodes，避免一次扫完整棵大工程。 */
function fsAllowedOrDeny(p) {
  return fsPolicy.isAllowed(p) ? null : fsPolicy.deny(p);
}
ipcMain.handle('fs:readTree', async (_e, rootDir, opts) => {
  const denied = fsAllowedOrDeny(rootDir);
  if (denied) return denied;
  return fsWorkspace.readTree(rootDir, opts || {});
});
ipcMain.handle('fs:listDir', (_e, dir) => {
  const denied = fsAllowedOrDeny(dir);
  if (denied) return denied;
  return fsWorkspace.listDir(dir);
});
ipcMain.handle('fs:readFileHead', async (_e, filePath, maxBytes) => {
  const denied = fsAllowedOrDeny(filePath);
  if (denied) return denied;
  return fsWorkspace.readFileHead(filePath, maxBytes);
});
ipcMain.handle('fs:stat', (_e, p) => {
  const denied = fsAllowedOrDeny(p);
  if (denied) return denied;
  return fsWorkspace.statPath(p);
});
// AI 附件图片预览 / 发送：二进制 → data URL（文本 readFile 读不了图片）
ipcMain.handle('fs:readDataUrl', async (_e, filePath, opts = {}) => {
  const denied = fsAllowedOrDeny(filePath);
  if (denied) return denied;
  const max = Math.max(1, Math.min(Number(opts.maxBytes) || 16 * 1024 * 1024, 64 * 1024 * 1024));
  try {
    const st = await fs.promises.stat(String(filePath || ''));
    if (!st.isFile()) return { ok: false, code: 'NOT_FILE', error: 'not a file' };
    if (st.size > max) return { ok: false, code: 'TOO_LARGE', size: st.size, max };
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const mime = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
      '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
    }[ext] || 'application/octet-stream';
    const buf = await fs.promises.readFile(String(filePath || ''));
    return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}`, bytes: buf.length, mime };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

/* ---------- 左侧栏全局内容搜索（原理图 / PCB / 软件文本） ---------- */
ipcMain.handle('search:query', (_e, payload) =>
  contentSearch.search(payload?.query || '', payload?.targets || {})
);

/* ---------- 内嵌工作台：打开文件 + 跳到行/列 + 选中搜索关键词 ----------
 * 两条路，按稳定性排：
 *   ① 工作台桥（lib/workbenchBridge.js + resources/workbench-ext/eproject-bridge）：
 *      扩展宿主自己调 showTextDocument + selection —— 不依赖焦点/按键/坐标，直接选中。
 *   ② 合成输入（lib/workbenchInput.js）：**只在桥真的用不了时**才用（那套 Ctrl+P + 拖选）。
 * 渲染层只调 vscodium:openFileAt，由这里决定走哪条并统一返回结构。
 *
 * 2026-09-24 实测教训（用户截图：文件明明开了，却弹「自动打开未成功（extension-offline+unverified）」）：
 * 宿主刚重启（切工程 / 冷启动）时扩展宿主还没起来，扩展**从未连过**桥 →
 * 早先的 waitReady 因 isRecent()=false 立刻返回 → 马上退到合成输入；合成输入又因工作台没就绪
 * 报 unverified → 双重失败提示，而扩展随后连上、文件其实开好了。
 * 现在：只要**内置扩展已装**（磁盘可判）就一定等扩展连上；只有扩展没装才立刻放弃。
 */

/** 诊断：每次跳转尝试追加到 <profile>/logs/eproject-navigation.log（写失败不影响功能）。 */
function navLog(entry) {
  try {
    const dir = path.join(vscodium.userDataRoot(), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'eproject-navigation.log'),
      `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
      'utf8'
    );
  } catch {
    /* ignore */
  }
}

/** 内置工作台扩展是否已装进 profile（缓存 5s）。 */
let bundledExtCache = { at: 0, ok: false };
function bundledExtOk() {
  if (Date.now() - bundledExtCache.at > 5000) {
    try {
      const st = workbenchExt.status(vscodium.userDataRoot());
      bundledExtCache = { at: Date.now(), ok: (st.items || []).some((i) => i.installed) };
    } catch {
      bundledExtCache = { at: Date.now(), ok: false };
    }
  }
  return bundledExtCache.ok;
}

/** 关键词长度（用于 ① 精确选中 [col, col+len)；中文/emoji 按码点算）。 */
function queryLen(q) {
  const s = String(q || '');
  return s ? Array.from(s).length : 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 等扩展宿主连上桥。只要内置扩展已装就一定等（宿主冷启动要十几秒，这段等待是必要的）；
 * 只有「扩展根本没装」才立刻放弃，免得白等。
 */
async function waitForExtension(totalMs) {
  const installed = bundledExtOk();
  if (!installed) return { ready: workbenchBridge.isReady(), installed, waitedMs: 0 };
  const t0 = Date.now();
  const deadline = t0 + Math.max(0, totalMs);
  while (Date.now() < deadline) {
    if (workbenchBridge.isReady()) break;
    // eslint-disable-next-line no-await-in-loop
    await sleep(400);
  }
  return { ready: workbenchBridge.isReady(), installed, waitedMs: Date.now() - t0 };
}

async function openViaBridge(bridgePayload = {}) {
  const file = String(bridgePayload.file || '');
  if (!file) return { ok: false, reason: 'no-file' };
  const started = Date.now();
  const r = await workbenchBridge.openInWorkbench({
    file,
    line: bridgePayload.line || 1,
    col: bridgePayload.col || 1,
    len: queryLen(bridgePayload.query),
    query: bridgePayload.query || '',
    timeoutMs: bridgePayload.timeoutMs,
  });
  if (!r || !r.ok) {
    return { ok: false, reason: (r && r.reason) || 'bridge-error', message: r && r.message, ms: Date.now() - started };
  }
  const sel = r.selected || null;
  return {
    ok: true,
    method: 'bridge',
    file,
    line: (r.line || 0) + 1,
    col: (r.col || 0) + 1,
    lineCount: r.lineCount || 0,
    matched: Boolean(r.matched),
    // 工作台回报的真实选中文本 —— 前端不必再猜「到底选中了没有」
    selected: sel && sel.text ? { text: sel.text, line: (sel.line || 0) + 1, length: sel.length || 0 } : null,
    ms: Date.now() - started,
  };
}

async function openViaSynthetic(bridgePayload = {}) {
  const r = await workbenchInput.openFileAt(bridgePayload || {});
  if (!r || !r.ok) {
    return { ok: false, reason: (r && r.reason) || 'error', message: r && r.message, method: 'synthetic' };
  }
  const sel = r.selected || null;
  return {
    ok: true,
    method: 'synthetic',
    file: String(bridgePayload.file || ''),
    line: (sel && sel.line) || Number(bridgePayload.line) || 0,
    selected: sel && (sel.text || sel.chars) ? { text: sel.text || '', chars: sel.chars || 0 } : null,
  };
}

/** ① → ② 依次尝试；两条都失败时把原因都带出去（前端据此决定是否复制路径）。 */
async function openFileInWorkbench(payload = {}) {
  const preferSynthetic = payload.preferSynthetic === true;
  const attempts = [];
  const order = preferSynthetic ? ['synthetic', 'bridge'] : ['bridge', 'synthetic'];
  let waited = 0;
  console.log(
    `[opennav] request file=${payload.file} line=${payload.line || 0} col=${payload.col || 0} q=${JSON.stringify(payload.query || '')} bridgeReady=${workbenchBridge.isReady()} streams=${workbenchBridge.status().streams}`
  );
  for (const which of order) {
    if (which === 'bridge') {
      // 首次等 6s；若没用上则再给一次 14s（宿主动辄十几秒才把扩展宿主拉起来）
      const budget = attempts.length ? 14000 : Number(payload.waitMs) || 6000;
      // eslint-disable-next-line no-await-in-loop
      const w = await waitForExtension(budget);
      waited += w.waitedMs;
      console.log(`[opennav] bridge wait: ready=${w.ready} installed=${w.installed} waitedMs=${w.waitedMs}`);
      if (!w.ready) {
        const reason = w.installed ? 'extension-not-connected-yet' : 'extension-not-installed';
        attempts.push({ method: 'bridge', reason, waitedMs: w.waitedMs });
        navLog({
          event: 'bridge-skip',
          reason,
          waitedMs: w.waitedMs,
          installed: w.installed,
          file: payload.file,
          line: payload.line,
        });
        continue;
      }
    }
    // eslint-disable-next-line no-await-in-loop
    const r = which === 'bridge' ? await openViaBridge(payload) : await openViaSynthetic(payload);
    console.log(`[opennav] ${which} -> ok=${r && r.ok} reason=${(r && r.reason) || ''} ms=${(r && r.ms) || 0} sel=${(r && r.selected && r.selected.text) || ''}`);
    navLog({
      event: r && r.ok ? 'ok' : 'fail',
      method: which,
      reason: (r && r.reason) || '',
      message: (r && r.message) || '',
      selected: (r && r.selected && r.selected.text) || '',
      ms: (r && r.ms) || 0,
      file: payload.file,
      line: payload.line,
      query: payload.query,
    });
    if (r && r.ok) return { ...r, waitedMs: waited, attempts };
    attempts.push({ method: which, reason: (r && r.reason) || 'error', message: (r && r.message) || '' });
  }
  navLog({ event: 'give-up', attempts, file: payload.file, line: payload.line });
  return { ok: false, reason: attempts.map((a) => a.reason).join('+') || 'error', attempts, method: 'none', waitedMs: waited };
}

ipcMain.handle('vscodium:openFileAt', async (_e, payload) => {
  try {
    return await openFileInWorkbench(payload || {});
  } catch (e) {
    return { ok: false, reason: 'error', message: String((e && e.message) || e) };
  }
});

/* ---------- 工作台桥状态（搜索面板显示「直连工作台可用」，并同步「当前文件」） ---------- */
ipcMain.handle('vscodium:bridge', () => {
  try {
    const st = workbenchBridge.status();
    const ext = workbenchExt.status(vscodium.userDataRoot());
    return { ok: true, ...st, ext, version: workbenchBridge.EXT_VERSION };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

/** 强制重启宿主后重新把内置扩展同步一遍（换 profile / 首次运行时用）。 */
ipcMain.handle('vscodium:syncExt', () => {
  try {
    return { ok: true, ...workbenchExt.sync(vscodium.userDataRoot()) };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

/* ---------- 剪贴板（软件区搜索结果复制相对路径用） ---------- */
ipcMain.handle('clipboard:write', (_e, text) => {
  try {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  } catch (err) {
    return { ok: false, message: String(err && err.message) };
  }
});

ipcMain.handle('vscodium:ensure', async (_e, root, opts) => vscodium.ensureForRoot(root || '', opts || {}));
// 外壳主动探活：Electron 33 没有子框架加载失败事件，跨源错误页外壳也读不到，
// 只能靠这条来判断宿主是否真的活着（见 renderer 的 probeWorkbench）。
ipcMain.handle('vscodium:ping', async () => {
  const d = vscodium.detect();
  return { ok: await vscodium.ping(), running: d.running, baseUrl: d.baseUrl || '' };
});
ipcMain.handle('vscodium:detect', () => vscodium.detect());
/* 项目级扩展启停（用户 2026-12-10）：只动「设置 → 扩展」导入过的扩展。
 *  list → 当前已导入扩展及启用状态；apply(ids|null) → 按项目集合把磁盘摆好（不动 code-server 进程）。 */
ipcMain.handle('vscodium:extProfiles', () => extProfiles.listManaged());
ipcMain.handle('vscodium:applyExtProfiles', async (_e, ids) => extProfiles.apply(ids === null ? null : Array.isArray(ids) ? ids : []));
// 设置 → 外观：枚举/切换内嵌工作台颜色主题（直接写 user settings.json，同 ensureUserSettings 路径与格式）
ipcMain.handle('vscodium:themes', () => vscodium.listColorThemes());
ipcMain.handle('vscodium:setTheme', (_e, value) => vscodium.setColorTheme(value));
ipcMain.handle('vscodium:start', async (_e, opts) => vscodium.start(opts || {}));
ipcMain.handle('vscodium:stop', () => vscodium.stop());
// Language change needs a fresh spawn: code-server reads --locale only at startup
ipcMain.handle('vscodium:restart', async (_e, opts) => {
  const prevRoot = (opts && opts.root) || vscodium.detect().root || '';
  await vscodium.stop();
  return vscodium.start({ root: prevRoot, force: true, locale: opts && opts.locale });
});
// legacy aliases (V1.3 UI)
ipcMain.handle('vscodeWeb:detect', () => vscodium.detect());
ipcMain.handle('vscodeWeb:start', async (_e, opts) => vscodium.start(opts || {}));
ipcMain.handle('vscodeWeb:stop', () => vscodium.stop());

/* ---------- 侧栏 AI Agent（MiMoCode 引擎，源码在 Mimo-Code/ 下） ---------- */
// 引擎事件/日志/状态一律主进程主动推给渲染层：渲染层是 file:// 页面，
// Origin: null 不在 MiMoCode 的 CORS 白名单里，不能直连 127.0.0.1 的引擎端口。
mimo.onEvent((evt) => send('mimo:event', evt));
mimo.onLog((line) => send('mimo:log', line));
mimo.onState((st) => send('mimo:state', st));

ipcMain.handle('mimo:status', () => mimo.status());
ipcMain.handle('mimo:start', async (_e, opts) => mimo.start(opts || {}));
ipcMain.handle('mimo:stop', () => mimo.stop());
ipcMain.handle('mimo:restart', async (_e, opts) => mimo.restart(opts || {}));
ipcMain.handle('mimo:ping', () => mimo.ping());
ipcMain.handle('mimo:providers', () => mimo.providers());
ipcMain.handle('mimo:recentModels', () => mimo.recentModels());
ipcMain.handle('mimo:sessions', (_e, dir) => mimo.listSessions(dir));
ipcMain.handle('mimo:newSession', (_e, opts) => mimo.newSession(opts || {}));
ipcMain.handle('mimo:sessionDelete', (_e, id, dir) => mimo.sessionDelete(id, dir));
ipcMain.handle('mimo:sessionSetPermission', (_e, id, rules, dir) => mimo.sessionSetPermission(id, rules, dir));
ipcMain.handle('mimo:history', (_e, id, dir) => mimo.history(id, dir));
ipcMain.handle('mimo:send', (_e, payload) => mimo.send(payload || {}));
ipcMain.handle('mimo:modelCapabilities', (_e, payload) => mimo.modelCapabilities(payload || {}));
ipcMain.handle('mimo:abort', (_e, id, dir) => mimo.abort(id, dir));
ipcMain.handle('mimo:permissionReply', (_e, id, response, dir) => mimo.permissionReply(id, response, dir));
ipcMain.handle('mimo:permissionList', (_e, dir) => mimo.permissionList(dir));

/* ---------- 硬件区：AI 自动解析原理图 + PCB ----------
 * 用户要求：点按钮先弹窗让用户介绍设备 → 解析结果存硬件工程下新建的文件夹（与调试共用一个
 * 主文件夹、内容互相隔开）→ 主控控制的元器件联网找技术手册（找不到要备注）→ 弹窗审阅结果。
 * 解析产物：<硬件工程>/EProject数据/AI解析/{解析结果.md,解析结果.json,输入摘要.json,手册/}
 */
function aiParseProgress(payload) {
  try {
    const win = BrowserWindow.getAllWindows()[0];
    if (win && !win.isDestroyed()) win.webContents.send('aiParse:progress', payload);
  } catch (e) { /* 窗口没了就算了 */ }
}

ipcMain.handle('aiParse:files', (_e, hwRoot) => {
  try {
    if (!hwRoot) return { ok: false, error: '没有硬件工程' };
    const files = require('./lib/ai/kicadDigest').findFiles(hwRoot);
    return { ok: true, ...files };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

ipcMain.handle('aiParse:status', (_e, hwRoot) => {
  try { return require('./lib/ai/parse').statusOf(hwRoot); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

ipcMain.handle('aiParse:result', (_e, hwRoot) => {
  try { return require('./lib/ai/parse').loadResult(hwRoot); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

ipcMain.handle('aiParse:analyze', async (_e, opts = {}) => {
  const hwRoot = opts && opts.hwRoot;
  if (!hwRoot) return { ok: false, error: '没有硬件工程（先去硬件区选一个工程）' };
  if (!require('fs').existsSync(hwRoot)) {
    return { ok: false, error: '硬件工程目录不存在：' + hwRoot };
  }
  const cfg = (store.getSettings().aiParse) || {};
  aiParseProgress({ hwRoot, message: '开始解析…' });
  return aiParseMod.analyze({
    hwRoot,
    deviceName: opts.deviceName || '',
    description: String(opts.description || '').slice(0, 6000),
    promptExtra: String(cfg.prompt || '').slice(0, 2000),
    downloadDatasheets: cfg.downloadDatasheets !== false,
    log: (m) => aiParseProgress({ hwRoot, message: m }),
    // 后台补齐 AI 结果后单独通知（界面据此刷新弹窗/状态行）
    notify: (evt) => aiParseProgress({ hwRoot, message: (evt && evt.message) || '', kind: (evt && evt.kind) || '' }),
  });
});

ipcMain.handle('aiParse:reveal', async (_e, target) => {
  try {
    if (!target) return { ok: false, error: '没有路径' };
    const { shell } = require('electron');
    if (require('fs').existsSync(target) && require('fs').statSync(target).isDirectory()) {
      await shell.openPath(target);
      return { ok: true };
    }
    shell.showItemInFolder(target);
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

/* ---------- 调试上位机：Zookee（串口）/ Scopy-M2K（libiio）---------- */
/* 数据落在硬件工程目录下的 EProject数据/（调试/ 与 AI解析/ 相互隔开），见 lib/debug/records.js */
const debugSession = debugZookee.getSession({
  onEvent: (evt) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('debug:zookeeEvent', evt);
  },
});
const safe = async (fn) => {
  try { return await fn(); } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
};

ipcMain.handle('debug:status', (_e, payload) => safe(() => {
  const hwRoot = (payload && payload.hwRoot) || '';
  const scopy = debugIio.findScopyDir();
  const data = hwRoot ? debugRec.ensure(hwRoot) : null;
  return {
    ok: true,
    hwRoot,
    scopyDir: scopy,
    scopyExe: scopy ? path.join(scopy, 'Scopy.exe') : '',
    dataRoot: data ? data.root : '',
    dataDebug: data ? data.debug : '',
    dataAi: data ? data.ai : '',
    // 档位表由主进程给出（单一来源：lib/debug/zookee.js 照抄 serial_comm.py）
    zookeeTables: {
      timebase: debugZookee.TIMEBASE_LABELS,
      vdiv: debugZookee.VDIV_LABELS,
      specFreq: debugZookee.SPEC_FREQ_LABELS,
      waveTypes: debugZookee.WAVE_TYPE_LABELS,
      samples: debugZookee.OSC_SAMPLES,
      bins: debugZookee.SPEC_BINS,
    },
  };
}));
ipcMain.handle('debug:zookeePorts', () => safe(() => debugSession.ports()));
ipcMain.handle('debug:zookeeSelftest', () => safe(() => debugSession.selftest()));
ipcMain.handle('debug:zookeeConnect', (_e, payload) => safe(() => debugSession.connect(payload || {})));
ipcMain.handle('debug:zookeeDisconnect', () => safe(() => debugSession.disconnect()));
ipcMain.handle('debug:zookeeStatus', () => safe(() => debugSession.status()));
ipcMain.handle('debug:zookeeRead', (_e, payload) => safe(() => debugSession.read((payload && payload.what) || 'osc', payload || {})));
ipcMain.handle('debug:zookeeSet', (_e, payload) => safe(() => debugSession.write((payload && payload.what) || '', payload || {})));
ipcMain.handle('debug:zookeeSend', (_e, hex) => safe(() => debugSession.send(hex)));
ipcMain.handle('debug:zookeeReadRaw', (_e, payload) => safe(() => debugSession.readRaw(payload || {})));
ipcMain.handle('debug:zookeeMonitor', (_e, on) => safe(() => debugSession.monitor(!!on)));

ipcMain.handle('debug:m2kScan', () => safe(() => debugIio.scan()));
ipcMain.handle('debug:m2kTree', (_e, payload) => safe(() => debugIio.contextTree(payload || {})));
ipcMain.handle('debug:m2kRead', (_e, payload) => safe(() => debugIio.readChannelVolts(payload || {})));
ipcMain.handle('debug:m2kAttr', (_e, payload) => safe(() => debugIio.readAttr(payload || {})));
ipcMain.handle('debug:m2kWrite', (_e, payload) => safe(() => debugIio.writeAttr(payload || {})));
ipcMain.handle('debug:m2kCapture', (_e, payload) => safe(() => debugIio.capture(payload || {})));
ipcMain.handle('debug:m2kCommand', (_e, payload) => safe(() => debugIio.runCommand((payload && payload.tool) || '', (payload && payload.args) || [])));
ipcMain.handle('debug:m2kLaunch', () => safe(() => debugIio.launchScopy()));
ipcMain.handle('debug:m2kSelfcheck', () => safe(() => debugIio.selfcheck()));

ipcMain.handle('debug:saveWave', (_e, payload) => safe(() => debugRec.saveWave(payload || {})));
ipcMain.handle('debug:saveVoltage', (_e, payload) => safe(() => debugRec.saveVoltage(payload || {})));
ipcMain.handle('debug:saveComm', (_e, payload) => safe(() => debugRec.saveComm(payload || {})));
ipcMain.handle('debug:listRecords', (_e, payload) => safe(() => debugRec.listRecords(payload || {})));
ipcMain.handle('debug:readRecord', (_e, payload) => safe(() => debugRec.readRecord(payload || {})));
ipcMain.handle('debug:openDataDir', async (_e, payload) => safe(async () => {
  const hwRoot = (payload && payload.hwRoot) || '';
  if (!hwRoot) return { ok: false, error: '缺少硬件工程目录' };
  const p = debugRec.ensure(hwRoot);
  const target = (payload && payload.sub === 'ai') ? p.ai : p.debug;
  const err = await shell.openPath(target);
  return err ? { ok: false, error: err } : { ok: true, path: target };
}));

/* ---------- AI 设置：凭据 / 技能 / 约束 / 项目工作区 ---------- */
// key 只在主进程里读写：渲染层拿到的永远是 {authed, providers}，永远不包含 key 本身。
ipcMain.handle('mimo:authState', () => mimo.authState());
ipcMain.handle('mimo:setAuth', (_e, payload) => {
  try { return { ok: true, state: mimo.setAuth(payload || {}) }; }
  catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle('mimo:clearAuth', (_e, provider) => ({ ok: true, state: mimo.clearAuth(provider) }));
ipcMain.handle('mimo:skills', () => mimo.skillsList());
ipcMain.handle('mimo:globalConstraints', () => mimo.readGlobalConstraints());
ipcMain.handle('mimo:setGlobalConstraints', (_e, text) => mimo.writeGlobalConstraints(text));
/* 引擎配置（mimocode.jsonc）：读走 GET /global/config，写走 PATCH /global/config（热重载）。 */
ipcMain.handle('mimo:configGet', async () => {
  try { return await mimo.configGet(); }
  catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle('mimo:configSet', async (_e, payload) => {
  try { return await mimo.configSet(payload || {}); }
  catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle('mimo:agents', () => mimo.agentsList());
ipcMain.handle('mimo:projectWorkspace', (_e, payload) => {
  const p = (payload && payload.project) || {};
  if (payload && payload.sync) return mimo.ensureProjectWorkspace(payload || {});
  return mimo.projectWorkspaceInfo(p);
});
// 设置页展示：引擎来源 / 隔离目录 / 源码与备份位置
ipcMain.handle('mimo:info', () => {
  const e = mimo.resolveEngine();
  return {
    engineKind: e.kind,
    engineSource: e.source || '',
    engineDescription: mimo.engineDescription(),
    entry: e.entry || e.bin || '',
    bun: e.bun || '',
    src: mimo.MIMO_SRC,
    backup: mimo.PRISTINE_BACKUP,
    home: mimo.mimoHome() || '',
  };
});
ipcMain.handle('mimo:openPath', async (_e, target) => {
  if (!target) return { ok: false };
  const err = await shell.openPath(target);
  return err ? { ok: false, message: err } : { ok: true };
});

/* ---------- launch: tool detection + reveal (external open removed) ---------- */
ipcMain.handle('launch:detect', () => launch.detectTools());
ipcMain.handle('launch:reveal', async (_e, target) => {
  if (!target || !fs.existsSync(target)) {
    return { ok: false, tool: 'reveal', message: mt('路径不存在: {p}', { p: target }) };
  }
  shell.showItemInFolder(target);
  return { ok: true, tool: 'reveal', message: mt('已在资源管理器中定位: {p}', { p: target }) };
});
ipcMain.handle('launch:openPath', async (_e, target) => {
  if (!target) return { ok: false, tool: 'shell', message: mt('空路径') };
  const err = await shell.openPath(target);
  return err
    ? { ok: false, tool: 'shell', message: err }
    : { ok: true, tool: 'shell', message: mt('已打开: {p}', { p: target }) };
});

/** Build command runner (compile without VS Code extensions). */
ipcMain.handle('launch:runCommand', async (_e, cwd, command) => {
  const { spawn } = require('child_process');
  if (!cwd || !fs.existsSync(cwd)) {
    return { ok: false, code: -1, output: mt('软件根目录不存在: {p}', { p: cwd }) };
  }
  if (!command || !String(command).trim()) {
    return { ok: false, code: -1, output: mt('命令为空') };
  }
  return await new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const child = isWin
      ? spawn('cmd.exe', ['/d', '/s', '/c', command], { cwd, windowsHide: true })
      : spawn('bash', ['-lc', command], { cwd });
    let output = `$ ${command}\n`;
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      resolve({ ok: code === 0, code, output });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      output += `\n${mt('[超时 120s，已终止]')}`;
      done(-2);
    }, 120000);
    child.stdout?.on('data', (d) => {
      output += d.toString();
      send('launch:buildOut', { chunk: d.toString() });
    });
    child.stderr?.on('data', (d) => {
      output += d.toString();
      send('launch:buildOut', { chunk: d.toString() });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      output += `\n${mt('[错误]')} ${err.message}`;
      done(-1);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      output += `\n[exit ${code}]`;
      done(code ?? 0);
    });
  });
});

/* ---------- app ---------- */
ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  // 界面里显示的版本号（2026-12-16 用户：改成 EProject Beta V0.1.1）
  productVersion: 'Beta V0.1.1',
  // 关于栏第二行的「版本发布时间」——数据源 package.json 的 releaseDate
  releaseDate: require('./package.json').releaseDate || '',
  platform: process.platform,
  userData: app.getPath('userData'),
  storePath: store.getStorePath(),
  vscodium: vscodium.detect(),
  bridge: workbenchBridge.status(),
  // 核显加速：gpuAccel = 本次运行**实际生效**的值（启动时定的，设置页改完要重启才对得上），
  // gpuFeatureStatus = Chromium 自报的特性开关（探针靠它判定「确实只走 CPU」：
  // gpu_compositing / rasterization 会变成 disabled_software）。
  gpuAccel: GPU_ACCEL_ON,
  gpuFeatureStatus: app.getGPUFeatureStatus(),
}));
ipcMain.handle('app:openUserData', () => {
  shell.openPath(app.getPath('userData'));
  return true;
});

/* window chrome —— 按「谁调用就动谁的窗口」处理：主窗口和区域独立窗口（无边框标题栏）共用这组 IPC */
ipcMain.handle('win:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
ipcMain.handle('win:maximize', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win) return false;
  if (win.isMaximized()) {
    win.unmaximize();
    return false;
  }
  win.maximize();
  return true;
});
ipcMain.handle('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close());
ipcMain.handle('win:isMaximized', (e) => Boolean(BrowserWindow.fromWebContents(e.sender)?.isMaximized()));

/* AI 弹窗全局唯一（2026-12-16 用户）：同一主进程多窗口时，任一个窗口打开 AI 弹窗，
   关闭其他窗口的 AI 弹窗；从哪边进入只保留这一份弹窗。 */
ipcMain.on('ai-pop:claim', (event) => {
  for (const win of liveWindows()) {
    if (win.webContents.id === event.sender.id) continue;
    try { win.webContents.send('ai-pop:close-others'); } catch { /* ignore */ }
  }
});

/**
 * 工作台桥 + 内置扩展就位。
 * **绝不能**让它抛出去：这段挂在 app.whenReady 的链上，一抛整条链断掉 → createWindow 不执行
 * → start.bat 看起来「打不开」（进程在、窗口不出现）。2026-09-24 就是这样翻的车
 * （vscodium.userDataRoot 没导出 → TypeError）。
 */
function startWorkbenchBridge() {
  try {
    const profileDir = typeof vscodium.userDataRoot === 'function' ? vscodium.userDataRoot() : '';
    return workbenchBridge
      .start({ profileDir })
      .then((r) => {
        if (!r.ok) console.log('[main] workbench bridge 未启动:', r.reason);
        else {
          // 工作台状态（活动文件/行/列/缩进/编码/行尾/语言）变化时推给渲染端 —— 底部状态栏镜像用
          workbenchBridge.onState((st) => send('workbench:state', st));
        }
        try {
          if (profileDir) workbenchExt.sync(profileDir);
        } catch (err) {
          console.log('[main] 内置工作台扩展同步失败:', String((err && err.message) || err));
        }
        return r;
      })
      .catch((err) => {
        console.log('[main] workbench bridge 启动异常:', String((err && err.message) || err));
        return { ok: false, reason: 'exception' };
      });
  } catch (err) {
    console.log('[main] workbench bridge 启动异常:', String((err && err.message) || err));
    return Promise.resolve({ ok: false, reason: 'exception' });
  }
}

/* ---------- 单实例锁（2026-11-19 软件区黑屏排查） ----------
 * 多实例互踩：每个实例都会对共享的工作台（127.0.0.1:8787）做 stop()+重启，
 * 别的窗口软件区就被踩黑。拿到锁的实例在二次启动时把窗口带到前台；
 * 拿不到的直接退出（whenReady 链里有 !gotSingleLock 早退）。 */
function acquireSingleLock() {
  if (process.env.EPROJECT_ALLOW_MULTI) return true;
  try {
    return app.requestSingleInstanceLock();
  } catch {
    return true;
  }
}
let lastSecondInstanceAt = 0;
app.on('second-instance', () => {
  // 用户 2026-12-13：点 .bat 允许再开一个 EProject 窗口。
  // 不再把已有窗口顶到前台：第二个进程会把 second-instance 发给持锁进程，这里直接建新窗口；
  // 主进程里的 code-server / AI 引擎 / 工作台桥全部复用，只有 renderer 是新的。
  // 后起进程会为了绕过僵尸实例而重试一次单实例锁，Electron 会再发一次本事件；
  // 2.5s 内去重，避免一次点 .bat 弹出两个窗口（重试间隔 1.2s）。
  const now = Date.now();
  if (now - lastSecondInstanceAt < 2500) return;
  lastSecondInstanceAt = now;
  if (!app.isReady()) {
    app.whenReady().then(() => createWindow()).catch(() => {});
    return;
  }
  createWindow();
});

app.whenReady().then(async () => {
  // 单实例（2026-11-19/23 软件区黑屏排查）：多实例会互踩共享的工作台 8787 —— 每个实例都可能
  // stop()+重启它，别的窗口软件区就被踩黑。拿不到锁的实例只把已有窗口带到前台就退出；
  // 对方若是关窗后卡死的僵尸，second-instance 会让它自清放锁，等 1.2s 再抢一次。
  if (!process.env.EPROJECT_ALLOW_MULTI) {
    let held = acquireSingleLock();
    if (!held) {
      await new Promise((r) => setTimeout(r, 1200));
      held = acquireSingleLock();
    }
    if (!held) {
      logShell('单实例锁被占用且对方未让位 → 退出');
      app.quit();
      return;
    }
    logShell('单实例锁已获取');
  }
  // 先把窗口立起来：窗口是用户唯一能看到的东西，任何后台初始化都不该挡在它前面
  store.init();
  // 数据目录全英文（2026-12-14）：把各硬件工程的旧中文路径（EProject数据/技术手册/调试/…）
  // 一次性迁移到 EProjectData/{Datasheets,Debug,...}；新目录已存在时只合并、不覆盖。
  try {
    const dbAll = store.getAll() || {};
    for (const p of dbAll.projects || []) {
      for (const hw of p.hardware || []) {
        if (hw && hw.rootDir) debugRec.migrateLegacyLayout(hw.rootDir);
      }
    }
  } catch (err) {
    console.warn('[main] 迁移旧数据目录失败（不影响启动）:', String((err && err.message) || err));
  }
  // 扩展市场闸门（2026-11-10 用户：「如果是导入的拓展，不需要更新，不允许更新」）：
  // 必须在窗口/工作台发起任何 https 请求之前装上，详见 lib/extGate.js
  try {
    require('./lib/extGate').install();
  } catch (err) {
    console.error('[main] extGate.install 失败（不拦截，扩展面板照常联网）:', err);
  }
  const WB_PATCH_REV = '20261210c';
  /* 补丁改的是 workbench.js 内容，URL（含 stable-<commit>）不变，profile 里旧缓存会一直命中。
   * 每个补丁版本第一次启动清一次 HTTP 缓存（只清缓存，不动 cookie/存储）。 */
  try {
    const revFile = path.join(app.getPath('userData'), 'wb-patch-rev');
    let rev = '';
    try { rev = fs.readFileSync(revFile, 'utf8').trim(); } catch { /* 第一次 */ }
    if (rev !== WB_PATCH_REV) {
      await session.defaultSession.clearCache();
      fs.writeFileSync(revFile, WB_PATCH_REV);
      logShell('workbench 缓存已清（补丁版本 ' + WB_PATCH_REV + '）');
    }
  } catch (e) {
    console.warn('[main] 清工作台缓存失败:', e.message);
  }
  /* code-server 的 Windows 静态路由 bug：out/node/routes/index.js 用
   * path.endsWith("/serviceWorker.js") 判断是否加 Service-Worker-Allowed，但 Express 在
   * Windows 传进来的 path 是反斜杠（...\serviceWorker.js），判断永远不命中，浏览器就拒绝
   * 把 /_static/out/browser/serviceWorker.js 注册到 scope "/"，日志里出现
   * "Failed to register a ServiceWorker for scope ... SecurityError"；VS Code 的 webview
   * 随后也可能抛 "Could not register service worker: InvalidStateError"（侧栏展开/收起时重排
   * 里 webview 重新注册的竞态最容易看到）。
   * 在 Electron 这一层给所有 service worker 脚本补响应头，不依赖 code-server 的 Windows 判断。 */
  try {
    session.defaultSession.webRequest.onHeadersReceived(
      { urls: ['http://127.0.0.1:*/*'] },
      (details, callback) => {
        if (!/service-?worker\.js(?:\?|$)/i.test(String(details.url || ''))) return callback({});
        const headers = Object.assign({}, details.responseHeaders || {});
        headers['Service-Worker-Allowed'] = ['/'];
        return callback({ responseHeaders: headers });
      }
    );
  } catch (err) {
    console.warn('[main] Service-Worker-Allowed 注入失败:', err && err.message);
  }
  createWindow();
  // 首次窗口可能已聚焦但 store 还未初始化完；稍后再按当前配置注册一次键盘快捷键。
  setTimeout(syncGlobalShortcut, 1200).unref?.();
  /* 工作台 bundle 的 URL 带 stable-<commit> 前缀、缓存头很硬：补丁改了文件内容但 URL 不变，
   * 用户 profile 里的旧缓存会一直拿旧 bundle（实测 verify 里 __epPick 一直是 undefined）。
   * 启动时把 workbench.js 请求重定向到带 epv=<补丁版本> 的 URL，换缓存键强制取新文件；
   * 补丁逻辑变了就改 WB_PATCH_REV。 */
  try {
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: ['http://127.0.0.1:*/*'] },
      (details, cb) => {
        try {
          const u = String(details.url || '');
          if (/\/static\/out\/vs\/code\/browser\/workbench\/workbench\.js(\?|$)/.test(u) && !u.includes('epv=')) {
            return cb({ redirectURL: u + (u.includes('?') ? '&' : '?') + 'epv=' + WB_PATCH_REV });
          }
        } catch { /* ignore */ }
        cb({});
      }
    );
  } catch (e) {
    console.warn('[main] workbench 缓存重定向安装失败:', e.message);
  }

  // 工作台桥：先起桥（拿到端口）→ 写 profile 的端口文件 → 宿主启动时把端口/令牌
  // 通过环境变量传给工作台扩展宿主（见 lib/vscodium.js 的 start()）。
  startWorkbenchBridge();
  // Silent warm-up of offline VSCodium host so the software pane is ready immediately.
  // 只在「还没起」时预热：渲染层 boot() 若已按真实软件根目录把宿主拉起来，
  // 这里再 ensureForRoot('') 会因为 root 不同而 stop()+重启，把正在加载的 iframe
  // 打断 → ERR_CONNECTION_REFUSED → 软件区永远停在错误页（2026-09-23 实测）。
  setTimeout(() => {
    try {
      if (vscodium.detect().running) return;
    } catch {
      /* detect 不该抛，抛了就按「未启动」继续预热 */
    }
    try {
      vscodium.ensureForRoot('').catch(() => {});
    } catch {
      /* ignore */
    }
  }, 800);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((err) => {
  // whenReady 链上的兜底：窗口没能创建时也要留下可查的证据
  console.error('[main] app.whenReady 失败:', err);
});

/* 关键事件落盘 logs/shell.log（2026-11-23）：软件区黑屏这类问题此前无迹可查，留面包屑。 */
function logShell(line) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'shell.log'), `[${new Date().toISOString()}] ${line}\n`);
  } catch { /* ignore */ }
}

/* 退出兜底（2026-11-23）：清理里的 taskkill 曾把主进程冻死 → 关窗后僵尸实例活着继续踩
 * 现役实例的工作台（软件区黑屏根因）。从现在起任何退出路径 4 秒内必须真退。 */
let quitGuardArmed = false;
function armQuitGuard() {
  if (quitGuardArmed) return;
  quitGuardArmed = true;
  setTimeout(() => {
    logShell('退出清理超时 4s → app.exit 强制退出');
    app.exit(0);
  }, 4000).unref();
}

/* 子进程/渲染进程死亡（2026-11-23）：GPU 进程没了会让跨源 iframe（软件区工作台）黑屏
 * 且不会自愈 —— 记日志 + 通知渲染层强制重导航工作台；主渲染进程崩了就整窗重载。 */
app.on('child-process-gone', (_e, details) => {
  logShell(`child-process-gone type=${(details && details.type) || '?'} reason=${(details && details.reason) || '?'}`);
  if (details && details.type === 'gpu') {
    send('shell:gpu-lost');
  }
});
app.on('render-process-gone', (_e, contents, details) => {
  logShell(`render-process-gone reason=${(details && details.reason) || '?'}`);
  // 多窗口：只重载死掉的那个窗口；不要把其他窗口的工作区也重启。
  try { if (contents && !contents.isDestroyed()) contents.reload(); } catch { /* ignore */ }
});

app.on('window-all-closed', () => {
  armQuitGuard();
  try {
    workbenchBridge.stop();
  } catch {
    /* ignore */
  }
  try {
    // 引擎 serve 会 fork 子进程，只杀父进程会留下端口/库锁 → stop() 里走 taskkill /T
    mimo.stop();
  } catch {
    /* ignore */
  }
  if (process.platform !== 'darwin') app.quit();
});

/* 退出清理：before-quit 先拦一次，等 code-server 子树真正退出后再放行。
 * 旧实现直接调用异步 stop() 后 app.quit()，主进程先死，taskkill 没完成 → 留下
 * 僵尸 code-server 占端口和内存（下一次启动就变成第二个宿主）。 */
let quitCleanupStarted = false;
app.on('before-quit', (event) => {
  armQuitGuard();
  try {
    store.flushPersistSync();
  } catch {
    /* ignore */
  }
  try {
    projectLocks.releaseInstance();
  } catch {
    /* ignore */
  }
  try { unregisterGlobalShortcut(); } catch { /* ignore */ }
  if (quitCleanupStarted) return;
  quitCleanupStarted = true;
  event.preventDefault();
  Promise.resolve()
    .then(() => vscodium.stop())
    .catch(() => {})
    .then(() => {
      try { workbenchBridge.stop(); } catch { /* ignore */ }
    })
    .then(() => mimo.stopAndWait().catch(() => {}))
    .finally(() => {
      try { app.quit(); } catch { /* ignore */ }
    });
});
