/* EProject V5.3 — 把「硬件区 / 软件区」整体搬到一个独立窗口（用户 2026-09-29）
 *
 * 需求原话：「添加软件和硬件区域全屏的功能，添加一个一键把软件区域/硬件区域发送到第二屏幕的功能……
 * 把软件/硬件变成全屏的独立于原 eporect 窗口的功能可以测试。如果把软件/硬件区域发送出去，
 * eproject 则不需要显示这个区域。允许同时发送软件和硬件。」
 *
 * 一个窗口一栏（kind: 'hw' | 'sw'），两个可以同时存在。窗口里加载的是 renderer/detached.html，
 * 内容由主渲染进程通过 `pane:push` 推过来（硬件 = 现成的 SVG 文本；软件 = code-server 的 URL，
 * 独立窗口自己开一个 iframe 连上去，code-server 支持多客户端）。
 *
 * 「发送到第二屏幕」= 挑一块**不是主窗口所在**的显示器，让窗口铺满它的工作区。
 * 只有一块屏幕时回落成「同屏的独立窗口」（居中、82% 大小），界面里会明确告知没检测到第二屏幕。
 * 挑屏逻辑写成纯函数 pickTargetDisplay()，便于用假数据单测（本机只有一块屏）。
 */
const path = require('path');
const { BrowserWindow, screen } = require('electron');
const { disableWindowRounding } = require('./winCorners');

const PANE_TITLES = { hw: 'EProject · 硬件区', sw: 'EProject · 软件区' };

const wins = new Map(); // kind -> BrowserWindow
let hooks = { onClosed: null };

/** 纯函数：给「主窗口所在屏」挑一块目标屏。有别的屏就用它（secondScreen=true）。 */
function pickTargetDisplay(displays = [], currentDisplayId = null) {
  const list = (displays || []).filter(Boolean);
  const other = list.find((d) => d.id !== currentDisplayId);
  if (other) return { display: other, secondScreen: true };
  const same = list.find((d) => d.id === currentDisplayId) || list[0] || null;
  return { display: same, secondScreen: false };
}

function setHooks(next = {}) {
  return Object.assign(hooks, next);
}

function paneWindowsState() {
  return { hw: wins.has('hw'), sw: wins.has('sw') };
}

function isOpen(kind) {
  const win = wins.get(kind);
  return Boolean(win && !win.isDestroyed());
}

function mainDisplayId(mainWindow) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      return screen.getDisplayMatching(mainWindow.getBounds()).id;
    }
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
  } catch {
    return null;
  }
}

/**
 * 开（或聚焦）某一栏的独立窗口。
 * @returns {{ok:boolean, reused?:boolean, secondScreen?:boolean, fullscreen?:boolean, displays?:number, error?:string}}
 */
function createPaneWindow({ kind, fullscreen = false, mainWindow = null } = {}) {
  const key = kind === 'sw' ? 'sw' : 'hw';
  const existing = wins.get(key);
  if (existing && !existing.isDestroyed()) {
    if (fullscreen && !existing.isFullScreen()) existing.setFullScreen(true);
    existing.focus();
    return { ok: true, reused: true, secondScreen: !!existing.__secondScreen, fullscreen: existing.isFullScreen() };
  }
  const displays = screen.getAllDisplays();
  const pick = pickTargetDisplay(displays, mainDisplayId(mainWindow));
  const area = (pick.display && pick.display.workArea) || { x: 60, y: 60, width: 1120, height: 720 };
  const fill = pick.secondScreen; // 有第二屏 → 铺满它；同屏 → 缩小居中，避免整块盖住 EProject
  /* 2026-10-26 圆角改页面自绘（透明窗口 + CSS 8px=DIP，跨屏曲率一致）：
     同屏独立窗口四周留 12px 透明边给 CSS 阴影（铺满第二屏时阴影本来也看不见，不留）。 */
  const margin = fill ? 0 : 12;
  const win = new BrowserWindow({
    width: Math.max(480, Math.round(area.width * (fill ? 1 : 0.82))) + margin * 2,
    height: Math.max(360, Math.round(area.height * (fill ? 1 : 0.82))) + margin * 2,
    x: Math.round(area.x + area.width * (fill ? 0 : 0.09)) - margin,
    y: Math.round(area.y + area.height * (fill ? 0 : 0.09)) - margin,
    minWidth: 480,
    minHeight: 360,
    /* 用户 2026-10-26：「改成和原屏幕曲率一样的圆角，可以计算分辨率倍率的」→
       透明底窗口，圆角由 detached.html 的 #dp-shell（border-radius:8px，CSS px=DIP，
       分辨率倍率自动换算）画；DWM 的自动圆角在下面 disableWindowRounding 关掉，
       免得它按错倍率的半径来裁窗口。 */
    transparent: true,
    backgroundColor: '#00000000',
    title: PANE_TITLES[key],
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),   // 与主窗口/顶栏同一个 E
    autoHideMenuBar: true,
    /* 用户 2026-10-26：「不要上方白框，把白框和下面一栏融在一起」→ 无边框窗口，
       标题栏由页面自己的 .dp-bar 承担（左侧文字 + 右侧收回/最小化/最大化/关闭） */
    frame: false,
    fullscreen: !!fullscreen,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.__secondScreen = pick.secondScreen;
  /* 用户 2026-10-26：「发送到第二屏幕后……圆角会很大」→ 关掉 DWM 的自动圆角（半径会
     跟着错的 DPI 变大）；直角基准由页面 CSS 的 8px 圆角承担 */
  disableWindowRounding(win);
  win.once('ready-to-show', () => win.show());
  /* 无边框标题栏的最大化按钮要跟着窗口状态换图标（和主窗口 win:state 同一个通道）；
     2026-10-26：全屏态也转发（detached.js 用它把圆角切成直角） */
  win.on('maximize', () => win.webContents.send('win:state', { maximized: true, fullscreen: win.isFullScreen() }));
  win.on('unmaximize', () => win.webContents.send('win:state', { maximized: false, fullscreen: win.isFullScreen() }));
  win.on('enter-full-screen', () => win.webContents.send('win:state', { maximized: win.isMaximized(), fullscreen: true }));
  win.on('leave-full-screen', () => win.webContents.send('win:state', { maximized: win.isMaximized(), fullscreen: false }));
  win.on('closed', () => {
    wins.delete(key);
    if (hooks.onClosed) {
      try {
        hooks.onClosed(key);
      } catch {
        /* 渲染层可能已经没了 */
      }
    }
  });
  wins.set(key, win);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'detached.html'), { query: { kind: key } });
  return { ok: true, secondScreen: pick.secondScreen, fullscreen: !!fullscreen, displays: displays.length };
}

function closePaneWindow(kind) {
  const key = kind === 'sw' ? 'sw' : 'hw';
  const win = wins.get(key);
  if (!win || win.isDestroyed()) {
    wins.delete(key);
    return { ok: true, already: true };
  }
  win.close(); // 'closed' 里会删表并回调 hooks.onClosed
  return { ok: true };
}

function setPaneFullscreen(kind, on) {
  const key = kind === 'sw' ? 'sw' : 'hw';
  const win = wins.get(key);
  if (!win || win.isDestroyed()) return { ok: false, error: '窗口不在了' };
  win.setFullScreen(!!on);
  return { ok: true, fullscreen: win.isFullScreen() };
}

/** 往独立窗口推内容（页面还没加载好时 webContents.send 会丢，所以主进程留了 lastContent 兜底）。 */
function pushPaneContent(kind, payload) {
  const key = kind === 'sw' ? 'sw' : 'hw';
  const win = wins.get(key);
  if (!win || win.isDestroyed()) return false;
  win.webContents.send('pane:content', payload);
  return true;
}

/** 独立窗口的状态（页面自己来取上下文时用：这块屏是不是第二屏、现在是不是全屏）。 */
function paneWindowInfo(kind) {
  const key = kind === 'sw' ? 'sw' : 'hw';
  const win = wins.get(key);
  if (!win || win.isDestroyed()) return null;
  return { secondScreen: !!win.__secondScreen, fullscreen: win.isFullScreen() };
}

function closeAllPaneWindows() {
  for (const [key, win] of [...wins.entries()]) {
    if (win && !win.isDestroyed()) win.close();
    wins.delete(key);
  }
}

module.exports = {
  pickTargetDisplay,
  createPaneWindow,
  closePaneWindow,
  closeAllPaneWindows,
  setPaneFullscreen,
  pushPaneContent,
  paneWindowsState,
  paneWindowInfo,
  isOpen,
  setHooks,
  PANE_TITLES,
};
