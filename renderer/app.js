/* EProject V3.0 renderer — software editing is 100% VSCodium (no Monaco) */
/* global eproject */

const state = {
  projects: [],
  settings: {},
  selectedId: null,
  statusFilter: 'all',
  search: '',
  view: 'workspace',
  navCollapsed: false, // 最左导航栏收起态（真源在 settings.navCollapsed，2026-10-26）
  wsFullscreen: false, // 隐藏 EProject 外框（标题栏/活动栏/侧栏）的全屏态
  searchScope: 'all', // 侧栏搜索来源：all / hw / sw
  searchRange: 'project', // 侧栏搜索范围：project（整个项目）/ workspace（当前工程）/ file（当前文件）
  editingId: null,
  tools: null,
  logs: [],
  info: null,
  // workspace
  activeSwId: null,
  activeHwId: null,
  activeHw: null, // {kind:'sheet'|'pcb', id, name, file}
  floatDoc: null, // 浮窗正在看的图纸 {kind, file, name} —— 图层开关与点击跳转都要避让/跟随它
  hwSplit: false, // 硬件区双栏预览（左原理图/右 PCB），只在「仅硬件」布局可开
  hwSlot: { sheet: null, pcb: null }, // 双栏两栏各放哪份文档
  hwLastSheet: null, // 上一次看过的原理图 / PCB（开双栏时用来补齐另一栏）
  hwLastPcb: null,
  detached: { hw: null, sw: null }, // 硬件区/软件区是否已被发送到独立窗口（值含 fullscreen/secondScreen）
  activeFilePath: null,
  editHardware: [], // 台账表单：硬件工程列表（各自带 sheets/pcbs）
  editHwIndex: 0,
  editSoftware: [],
  swExtItems: null, // 缓存：设置里已导入的扩展（项目只能从这些里选）
  // 项目卡片里硬件块的展开态（按工程 key 记忆）：默认收起，只显示工程名 + 工程文件路径
  hwExpanded: new Set(), // 已废弃：硬件块展开/收起功能 2026-09-29 删除，保留字段以防旧代码引用报错
  hwRenaming: null, // 硬件工程列表里正在改名的行号（null = 都在只读态，点名字框只做「选中」）
  piTagExpand: new Set(), // 项目行标签的展开态（默认折叠成一行，键为 project id）
  layoutMode: 0, // 0 双栏 / 1 硬件 / 2 软件
  layoutCycleIdx: 0, // 顶部布局按钮的四步循环：双栏 → 硬件 → 双栏 → 软件
  hwPanePct: 50, // 双栏时硬件栏宽度（%）；拖分隔条更新，切单栏/回来时用
  projectLocks: {}, // projectId -> { ownerId, mine }：跨窗口项目独占锁
  pointerZone: 'neutral', // neutral / hw / sw：布局快捷键按鼠标所在区域改变行为
  vscodium: { running: false, baseUrl: '', root: '' },
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* i18n: t('中文源串', {占位}) → zh 原样，en 查字典。见 renderer/i18n.js */
const t = (key, params) => (window.EPI18N ? window.EPI18N.t(key, params) : key);
const applyUiLang = (lang) => {
  if (!window.EPI18N) return;
  window.EPI18N.setLang(lang === 'en' ? 'en' : 'zh');
  window.EPI18N.applyI18n(document.body);
  ensureSidebarMinWidth();
};
/** 由 wire() 注册：语言切换后重刷「布局」按钮文案（点击时才生成，故需显式刷新）。 */
let applyLayoutBtnLabel = null;

/** 右下角提示。opts.sticky=true 时不自动消失（调用方负责 remove），用于进度类提示。 */
function toast(message, kind = '', opts = {}) {
  const host = $('#toast-host');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  if (opts.title) el.title = opts.title;
  host.appendChild(el);
  // 最多同屏 5 条（2026-11-23 用户：「限制右侧的提示数量，最多显示 5 个，多余的自动消失」）：
  // 超出的从最旧一头删（它们本来也是最先自动淡出的）
  while (host.children.length > 5) host.removeChild(host.firstChild);
  if (!opts.sticky) {
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity .25s';
      setTimeout(() => el.remove(), 280);
    }, 3600);
  }
  return el;
}

function basename(p) {
  return (p || '').split(/[\\/]/).pop() || p || '';
}
function dirname(p) {
  const s = (p || '').replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i >= 0 ? s.slice(0, i) : s;
}
const TRASH_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M5 6l1 15h12l1-15"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';

/** 路径比较（Windows 口径）：分隔符统一、去尾斜杠、大小写不敏感。
 *  用户 2026-09-29：同路径的工程不允许重复添加。 */
function samePath(a, b) {
  const n = (x) => (x || '').replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
  return !!a && !!b && n(a) === n(b);
}
/** 让某一行列表项闪一下（重复添加时的反馈；用户要求不弹右下角提示）。 */
function flashRow(ulSel, idx) {
  const li = document.querySelectorAll(`${ulSel} li`)[idx];
  if (!li) return;
  li.classList.add('flash');
  if (li.scrollIntoView) li.scrollIntoView({ block: 'nearest' });
  setTimeout(() => li.classList.remove('flash'), 1400);
}
/** 在硬件条目数组里找已经指向同一路径的那条（同 .kicad_pro；两边都没工程文件时比目录）。
 *  返回下标，没有则 -1。用户 2026-09-29：同路径的工程不允许重复添加。
 *  纯函数，列表当参数传进来（便于单测）。 */
function findHwByPath(list, file, root) {
  return (list || []).findIndex((x) =>
    samePath(x.projectFile, file) || (!file && root && !x.projectFile && samePath(x.rootDir, root)));
}
/** 在软件工程数组里找已经指向同一目录的那条（返回下标，没有则 -1）。
 *  用户 2026-09-29：同路径不许重复添加。纯函数，便于单测。 */
function findSwByRoot(list, dir) {
  return (list || []).findIndex((x) => samePath(x.rootDir, dir));
}
/** 目录「最下级」的名字（用户 2026-09-29：硬件工程按文件目录的最下级命名）。
 *  D:\Projects\BoardA → BoardA；盘根（D:\）这种取不到名字时给 fallback。 */
function folderLeaf(dir, fallback = '') {
  const leaf = basename((dir || '').replace(/[\\/]+$/, ''));
  if (!leaf || /^[a-zA-Z]:$/.test(leaf)) return fallback || (dir || '');
  return leaf;
}
function shortPath(p, max = 42) {
  if (!p) return '—';
  return p.length <= max ? p : `…${p.slice(-max)}`;
}
function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function getSelected() {
  return state.projects.find((p) => p.id === state.selectedId) || null;
}
function getActiveSw() {
  const p = getSelected();
  if (!p || !p.software?.length) return null;
  return p.software.find((s) => s.id === state.activeSwId) || p.software[0];
}
/** 当前项目是否有可用的软件工程（有软件工程条目且绑定了目录）。没有时软件区收起不显示。 */
function hasActiveSoftwareProject() {
  const sw = getActiveSw();
  return !!(sw && sw.rootDir);
}
/** 工作区当前硬件工程（一个 EProject 项目可挂多个 KiCad 工程）。 */
function getActiveHw() {
  const p = getSelected();
  if (!p || !p.hardware?.length) return null;
  return p.hardware.find((h) => h.id === state.activeHwId) || p.hardware[0];
}
/** 旧调用点沿用此名（返回当前硬件工程）。 */
function getActiveProjectKicad() {
  return getActiveHw();
}
/** 台账表单里正在编辑的硬件工程。 */
function editHw() {
  return state.editHardware[state.editHwIndex] || null;
}

/* ================= VSCodium (sole software editor) ================= */

const vscodiumApi = () => eproject.vscodium || eproject.vscodeWeb;

/** 软件区 iframe 在认证完成前保持遮罩：绝不把 code-server 的 /login 密码页露给用户。 */
function setSwFramePending(on) {
  const host = $('#vscode-web-host');
  if (host) host.classList.toggle('sw-auth-pending', !!on);
  const label = $('#sw-auth-cover-text');
  if (label && on) label.textContent = t('正在加载软件区…');
}
function swFrameUrlIsWorkbench(url) {
  try {
    const u = new URL(String(url || ''));
    if (!/^127\.0\.0\.1$/.test(u.hostname) && u.hostname !== 'localhost') return false;
    const p = u.pathname || '/';
    return p !== '/login' && !p.startsWith('/login/');
  } catch {
    return false;
  }
}
let swAuthRecoverAt = 0;
let swAuthRecoverTries = 0;
/** 如果 iframe 还是被导航到 /login（cookie 没装上/过期），重新 ensure 装 cookie 后强制重载；
 *  用户只看到加载遮罩，不看到密码输入页。 */
async function recoverSwAuthFromLogin() {
  const now = Date.now();
  if (now - swAuthRecoverAt < 2500) return;
  swAuthRecoverAt = now;
  if (swAuthRecoverTries >= 3) {
    toast(t('软件区工作台认证失败，请重启 EProject'), 'err');
    return;
  }
  swAuthRecoverTries += 1;
  const sw = getActiveSw();
  try {
    await (vscodiumApi().ensureForRoot
      ? vscodiumApi().ensureForRoot(sw?.rootDir || '', {})
      : vscodiumApi().start({ root: sw?.rootDir || '' }));
  } catch { /* 探活/自愈仍会继续 */ }
  const d = await vscodiumApi().detect().catch(() => null);
  const frame = $('#vscode-web-frame');
  const url = (d && d.baseUrl) || state.vscodium.baseUrl;
  if (frame && url) {
    setSwFramePending(true);
    frame.src = 'about:blank';
    setTimeout(() => {
      if (frame.isConnected) frame.src = url;
    }, 80);
  }
}

async function refreshVscodeWebStatus() {
  const d = await vscodiumApi().detect();
  state.vscodium.running = Boolean(d.running);
  state.vscodium.baseUrl = d.baseUrl || '';
  // 软件区顶部栏不再显示运行状态（用户 2026-09-25：「软件区域不要运行中三个字」），
  // 只保留状态供别处判断（打开文件、进度提示等）
  return d;
}

/** Attach embedded VSCodium to the active software root (silent, always-on). */
async function ensureVscodiumForActiveSw(opts = {}) {
  const sw = getActiveSw();
  const root = sw?.rootDir || '';
  const frame = $('#vscode-web-frame');
  if (!hasActiveSoftwareProject()) {
    // 用户 2026-12-16：当前项目没有找到软件工程 → 软件区收起不显示，清掉旧工程的工作台页面，
    // 避免隐藏的 iframe 里还残留上一个工程的 VSCodium 页面。
    state.vscodium.root = '';
    if (frame && frame.getAttribute('src') !== 'about:blank') {
      setSwFramePending(true);
      frame.src = 'about:blank';
    }
    return { ok: true, skipped: true };
  }
  // 用户 2026-12-18：软件目录在磁盘上被删掉时静默退出该软件工程，不让 VSCodium 弹「工作区不存在」toast
  if (root) {
    let rootExists = true;
    try {
      const st = await eproject.fs.stat(root);
      rootExists = !!(st && st.exists === true);
    } catch {
      rootExists = false;
    }
    if (!rootExists) {
      const p = getSelected();
      if (p) await pruneMissingProjectEntries(p).catch(() => {});
      state.activeSwId = null;
      state.vscodium.root = '';
      if (frame && frame.getAttribute('src') !== 'about:blank') {
        setSwFramePending(true);
        frame.src = 'about:blank';
      }
      renderWorkspaceChrome();
      return { ok: true, skipped: true };
    }
  }
  const api = vscodiumApi();
  const prevRoot = state.vscodium.root;
  const token = (state.vscodium.token = (state.vscodium.token || 0) + 1);
  let extChanged = false;
  /* 用户 2026-12-10：按当前软件工程的扩展集合把磁盘状态摆好（只动设置里导入过的扩展）。
   * 扩展集合没变 → 一个目录都不动（相同扩展不重新加载）；变了 → 停用的挪进 extensions-off、
   * 需要的挪回来，然后下面导航一次让工作台按新集合起扩展宿主。code-server 进程本身不重启。 */
  if (sw && api.applyExtProfiles) {
    const target = Array.isArray(sw.extensions) ? sw.extensions : [];
    const key = target.map((x) => String(x).toLowerCase()).sort().join('|');
    if (state.vscodium.extKey !== key) {
      // 串行化：连点切换时按顺序落盘，最后一个工程的集合最终生效
      state.vscodium.extChain = (state.vscodium.extChain || Promise.resolve())
        .catch(() => {})
        .then(() => api.applyExtProfiles(target))
        .catch(() => null);
      const er = await state.vscodium.extChain;
      if (token !== state.vscodium.token) return er || { ok: true };
      if (er && er.ok && !(er.failed || []).length) {
        state.vscodium.extKey = key;
        extChanged = !!er.changed;
      } else if (er && (er.failed || []).length) {
        console.warn('[extProfiles] 部分扩展未能启停:', er.failed);
      }
    }
  }
  const r = api.ensureForRoot
    ? await api.ensureForRoot(root, opts)
    : await api.start({ root, token: '', port: 8787, ...opts });
  if (!r.ok) {
    // 以前这里静默返回，界面只会留一张空白/旧错误页；现在把真实原因说出来
    toast(r.message || t('VSCodium 启动失败'), 'err');
    // 用户 2026-09-29：软件区顶部栏右端的「未关联软件工程 / 路径」标签已摘掉
    await refreshVscodeWebStatus();
    return r;
  }
  state.vscodium.running = true;
  state.vscodium.baseUrl = r.baseUrl;
  state.vscodium.root = root;
  if (frame) {
    const sameUrl = frame.getAttribute('src') === r.baseUrl;
    if (!sameUrl) {
      setSwFramePending(true);
      frame.src = r.baseUrl;
    } else if (r.restarted || prevRoot !== root || extChanged) {
      // URL 没变但服务端刚重启/换了目录/扩展集合变了：必须真正重新导航一次，
      // 否则 iframe 会停在上一张页面（包括旧的「工作区不存在」错误页）。
      setSwFramePending(true);
      frame.src = 'about:blank';
      setTimeout(() => {
        if (frame.isConnected) frame.src = r.baseUrl;
      }, 40);
    }
  }
  await refreshVscodeWebStatus();
  // 导航刚发生/即将发生，稍后探一次活，失败就自愈
  armWorkbenchProbe();
  return r;
}

/* 用户 2026-12-14：切到「仅软件」后焦点在 VSCodium iframe，主窗口 before-input-event 收不到键。
 * 主进程往工作台 iframe 注入了一个 keydown 桥，这里按当前配置匹配后触发布局切换。 */
window.addEventListener('message', (ev) => {
  const d = ev.data;
  if (!d) return;
  if (d.type === 'ep-shortcut-bridge-ready') {
    const url = String(d.url || '');
    window.__epShortcutBridgeReady = url;
    if (swFrameUrlIsWorkbench(url)) {
      swAuthRecoverTries = 0;
      window.__epWorkbenchReady = true;
      setSwFramePending(false);
    } else if (/\/login(?:[/?#]|$)/.test(url)) {
      // 密码页：遮罩保持，后台补 cookie 后重载，不把输入界面展示给用户。
      window.__epWorkbenchReady = false;
      setSwFramePending(true);
      recoverSwAuthFromLogin().catch(() => {});
    }
    return;
  }
  if (d.type !== 'ep-shortcut-key') return;
  const frame = $('#vscode-web-frame');
  if (!frame || ev.source !== frame.contentWindow) {
    // OOPIF 下部分 Electron 版本的 contentWindow 代理不严格相等；只认本窗口工作台消息，
    // 用 URL/事件来源做宽松兜底（消息内容只有按键，不执行代码）。
    if (!frame || !String(d.code || '')) return;
  }
  const combo = comboFromKeyEvent(d);
  if (combo) {
    const hit = ((eproject.shortcuts && eproject.shortcuts.actions) || [])
      .find((a) => combo === shortcutFor(a.name));
    if (hit) {
      const fallback = (d.screenX !== null && d.screenY !== null) ? shortcutZoneAtScreen(d.screenX, d.screenY) : null;
      // 工作台 iframe 里父文档收不到 mousemove；主进程用真实光标位置判 zone 最可靠。
      if (eproject.shortcuts && eproject.shortcuts.getZone) {
        eproject.shortcuts.getZone().then((z) => fireShortcut(hit.name, z || fallback || undefined)).catch(() => {
          fireShortcut(hit.name, fallback || undefined);
        });
      } else {
        fireShortcut(hit.name, fallback || undefined);
      }
    }
  }
});

/* 用户 2026-12-10：扩展里的「选文件/选文件夹」在跨源 iframe 里被 Chrome 拒绝，
 * 工作台页把请求 postMessage 过来，由外壳代弹主进程原生对话框。只认本窗口工作台 iframe 的消息。 */
window.addEventListener('message', async (ev) => {
  const d = ev.data;
  if (!d || d.type !== 'eproject:pick') return;
  const frame = $('#vscode-web-frame');
  if (!frame || ev.source !== frame.contentWindow) return;
  const id = String(d.id || '');
  let paths = [];
  const filters = (Array.isArray(d.filters) ? d.filters : [])
    .map((f) => ({
      name: String((f && f.name) || ''),
      extensions: (Array.isArray(f && f.extensions) ? f.extensions : ['*'])
        .map((x) => String(x).replace(/^\./, '')),
    }))
    .filter((f) => f.extensions.length);
  try {
    if (d.kind === 'folder') {
      const p = await eproject.dialog.pickDir();
      if (p) paths = [p];
    } else if (d.kind === 'save') {
      const p = await eproject.dialog.saveFile({
        defaultPath: String(d.suggested || 'untitled.txt'),
        filters,
      });
      if (p) paths = [p];
    } else {
      paths = await eproject.dialog.pickFiles({ multiple: !!d.multiple, filters });
    }
  } catch { paths = []; }
  try { ev.source.postMessage({ type: 'eproject:pick-result', id, paths }, '*'); } catch { /* ignore */ }
});

/* ---------- 内嵌工作台（跨源 iframe）加载失败自愈 ----------
 * 这个 iframe 是跨源的（外壳 file:// × 工作台 http://127.0.0.1），错误页外壳读不到；
 * Electron 33 也没有子框架加载失败事件（只有主框架 did-fail-load），所以失败不会
 * 以任何事件形式冒泡过来 —— 只能由外壳主动 ping 宿主来判断（vscodium:ping）。
 * 实测症状：服务没就绪就导航 → ERR_CONNECTION_REFUSED → 软件区停在 chrome-error，
 * 状态栏却还显示「运行中」。
 * 策略：ensure（宿主死了会重启）→ URL 没变就强制重新导航 → 再探一次。
 * 60 秒内失败超过 4 次就停手报错，避免无限重载循环。 */
let frameFails = [];
let probeTimer = null;

function armWorkbenchProbe(delay = 4000) {
  clearTimeout(probeTimer);
  probeTimer = setTimeout(probeWorkbench, delay);
}

/** 探活：iframe 指向工作台但宿主 HTTP 不通 → 走自愈。 */
async function probeWorkbench() {
  const frame = $('#vscode-web-frame');
  if (!frame) return;
  const src = frame.getAttribute('src') || '';
  if (!/^https?:\/\/127\.0\.0\.1/.test(src)) return; // 没挂工作台，不打扰
  const p = await eproject.vscodium.ping?.().catch(() => null);
  if (p && p.ok) return; // 宿主活着 → 认为正常
  await recoverWorkbenchFrame({ desc: 'HOST_DOWN' });
}

async function recoverWorkbenchFrame(payload) {
  const frame = $('#vscode-web-frame');
  if (!frame) return;
  const now = Date.now();
  frameFails = frameFails.filter((ts) => now - ts < 60000);
  frameFails.push(now);
  const desc = (payload && (payload.desc || payload.code)) || '';
  if (frameFails.length > 4) {
    toast(t('软件区工作台加载失败（{desc}），请重新打开软件工程或重启 EProject', { desc }), 'err');
    return;
  }
  await new Promise((r) => setTimeout(r, 1200));
  try {
    await ensureVscodiumForActiveSw();
  } catch (err) {
    toast(String(err.message || err), 'err');
    return;
  }
  // ensure 认为「服务在、URL 没变」时不会重新导航 —— 这里补一次强制导航
  const d = await vscodiumApi().detect().catch(() => null);
  if (d && d.running && d.baseUrl && frame.isConnected && frame.getAttribute('src') === d.baseUrl) {
    setSwFramePending(true);
    frame.src = 'about:blank';
    setTimeout(() => {
      if (frame.isConnected) frame.src = d.baseUrl;
    }, 80);
  }
}

/** GPU 进程死亡会让跨源 iframe（软件区工作台）黑屏且不会自愈（2026-11-23）：强制重导航一次。 */
function forceWorkbenchRenav() {
  const frame = $('#vscode-web-frame');
  if (!frame) return;
  const url = frame.getAttribute('src') || '';
  if (!/^https?:\/\//.test(url)) return;
  setSwFramePending(true);
  frame.src = 'about:blank';
  setTimeout(() => {
    if (frame.isConnected) frame.src = url;
  }, 150);
}

async function stopVscodium() {
  clearTimeout(probeTimer);
  await vscodiumApi().stop();
  state.vscodium = { running: false, baseUrl: '', root: '' };
  const frame = $('#vscode-web-frame');
  if (frame) {
    setSwFramePending(true);
    frame.src = 'about:blank';
  }
  await refreshVscodeWebStatus();
}

async function reloadVscodium() {
  const sw = getActiveSw();
  await stopVscodium();
  await ensureVscodiumForActiveSw({ root: sw?.rootDir || '' });
  toast(t('VSCodium 已重载'), 'ok');
}

/** Software files are edited only inside VSCodium workbench. */
async function openFileInEditor(filePath) {
  if (!filePath) return;
  state.activeFilePath = filePath;
  const sw = getActiveSw();
  if (sw?.rootDir) await ensureVscodiumForActiveSw();
  $('#command-center-text').textContent = basename(filePath);
  toast(t('已在 VSCodium 工作台中打开工程（{name} 请在资源管理器中定位）', { name: basename(filePath) }), 'ok');
}

async function saveActiveFile() {
  toast(t('请在 VSCodium 内使用 Ctrl+S 保存（软件编辑完全由 VSCodium 负责）'), 'ok');
}

/* ================= file tree (collapsible) ================= */

const treeState = {
  nodes: [],
  collapsed: new Set(), // dir paths
};
const hwSvgCache = new Map(); // file path -> { ok, svg } | { ok:false, error }
/* 用户 2026-12-12：KiCad 导出的 SVG 根节点带 <title>SVG Image created as … date …</title>，
 * 内联进预览后鼠标停在空白处会弹出这个原生提示。渲染前去掉第一个 <title>（导出说明），
 * 组件自己带的 title 不动。 */
function stripSvgExportTitle(html) {
  return String(html || '').replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, '');
}
const hwMetaCache = new Map(); // file path -> peekSch result

function buildTreeDom(ul, nodes, options = {}) {
  ul.innerHTML = '';
  // Build parent/child map by path prefix using depth from readTree
  // readTree returns flat DFS list with depth — we render all and toggle children visibility
  for (const node of nodes) {
    const li = document.createElement('li');
    li.dataset.depth = String(Math.min(node.depth, 5));
    li.dataset.path = node.path;
    if (node.isDir) {
      li.className = 'dir';
      li.textContent = node.name;
      const isOpen = !treeState.collapsed.has(node.path);
      if (isOpen) li.classList.add('open');
      li.addEventListener('click', () => {
        if (treeState.collapsed.has(node.path)) treeState.collapsed.delete(node.path);
        else treeState.collapsed.add(node.path);
        applyTreeCollapse(ul, nodes);
      });
    } else {
      li.className = 'file';
      li.textContent = node.name;
      li.title = node.path;
      if (options.onFile) {
        li.addEventListener('click', () => options.onFile(node.path));
      }
    }
    ul.appendChild(li);
  }
  applyTreeCollapse(ul, nodes);
}

function applyTreeCollapse(ul, nodes) {
  const items = [...ul.children];
  const stack = []; // ancestors: { depth, collapsed }
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const li = items[i];
    if (!li) continue;
    while (stack.length && stack[stack.length - 1].depth >= node.depth) stack.pop();
    const hidden = stack.some((s) => s.collapsed);
    li.classList.toggle('hidden-child', hidden);
    if (node.isDir) {
      const collapsed = treeState.collapsed.has(node.path);
      li.classList.toggle('open', !collapsed);
      stack.push({ depth: node.depth, collapsed });
    }
  }
}

async function loadFileTree() {
  // Software exploration + editing live entirely inside VSCodium workbench.
  const sw = getActiveSw();
  if (!sw?.rootDir) {
    const frame = $('#vscode-web-frame');
    if (frame && !state.vscodium.running) {
      /* leave placeholder */
    }
    await refreshVscodeWebStatus();
    return;
  }
  await ensureVscodiumForActiveSw();
}

function renderFileTreeActive() {
  /* no EProject software tree — VSCodium owns the explorer */
}

function collapseAllTree() {
  /* software tree lives in VSCodium */
}
function expandAllTree() {
  /* software tree lives in VSCodium */
}

/* ================= hardware pane ================= */

function renderHwLists() {
  const k = getActiveProjectKicad();
  const sheetUl = $('#sheet-list');
  const pcbUl = $('#pcb-list');
  sheetUl.innerHTML = '';
  pcbUl.innerHTML = '';
  const sheets = k?.sheets || [];
  const pcbs = k?.pcbs || [];

  // 文件路径才是文档的身份：两边都有 file 时只比 file。
  // （旧版按 id 兜底比对，而历史数据里同目录文件的 id 存在碰撞，
  //   会让整列条目同时变成选中态。id 只在缺 file 时才作为兜底。）
  // 双栏预览时两份文档都在画面上 → 两行都高亮（hwShownDocs）。
  const shown = hwShownDocs();
  const isSameDoc = (item) => {
    if (!item || !shown.length) return false;
    return shown.some((d) =>
      d && (d.file && item.file ? d.file === item.file : d.id && item.id ? d.id === item.id : false)
    );
  };

  if (!sheets.length) sheetUl.innerHTML = `<li class="dim">${t('无原理图')}</li>`;
  if (!pcbs.length) pcbUl.innerHTML = `<li class="dim">${t('无 PCB')}</li>`;

  for (const s of sheets) {
    const li = document.createElement('li');
    // 用户 2026-10-09：「我的命名没有 01,02,03,04」→ 列表按 KiCad 里的**图纸名**显示，
    // 拿不到图纸名才退回文件名；文件名一律放进 tooltip。
    li.textContent = s.sheetName || s.name;
    li.title = s.sheetName ? `${s.sheetName}（${basename(s.file)}）` : s.file;
    if (isSameDoc(s)) li.classList.add('active');
    li.addEventListener('click', () => selectHwDoc('sheet', s));
    sheetUl.appendChild(li);
  }
  for (const p of pcbs) {
    const li = document.createElement('li');
    li.textContent = p.name;
    li.title = p.file;
    if (isSameDoc(p)) li.classList.add('active');
    li.addEventListener('click', () => selectHwDoc('pcb', p));
    pcbUl.appendChild(li);
  }
  renderIbomList();
  ibomAutoEnsure(pcbs);
  // 器件点击联动（用户 2026-09-30 需求 ①）：列表一刷新就把几何预热好。
  // 首屏解析时 hwGeomState 可能还没初始化（TDZ）→ 用 catch 兜住（async 的抛错走 rejection，
  // try 接不住——2026-11-26 修，这也是右键「相连器件」找不到 PCB 网络表的隐患之一）。
  hwPrimeGeom().catch(() => { /* 还没到初始化时机，等点击/右键时再取 */ });
  try { hwAttachAiAll(); } catch (e) { /* 预览是复用 DOM：切一次补一次框选按钮/手势 */ }
  try { hwEnsureSheetNames(); } catch (e) { /* 补不到图纸名就继续显示文件名 */ }
  hwFadesRefresh($('#hw-side-scroll')); // 导航栏内容变了 → 渐隐跟着重算（2026-11-29 ④）
}

/* ===================== iBOM（KiCad InteractiveHtmlBom 插件，用户 2026-12-18 第 3 条） =====================
 * 只要 PCB 导入项目（或打开项目时发现还没有/已过期），就调用 KiCad 的 iBOM 插件生成
 * `<PCB 目录>/bom/ibom.html`，左栏 iBOM 列表点开后直接用 iframe 在硬件区显示。 */
const ibomState = new Map();   // pcbFile -> { ok, htmlPath, fileUrl, error, pluginMissing, cached }
const ibomPending = new Map(); // pcbFile -> Promise
function ibomEntryOf(pcbFile) { return ibomState.get(String(pcbFile || '')) || null; }
async function ibomEnsure(pcbFile, opts = {}) {
  const key = String(pcbFile || '');
  if (!key) return null;
  if (!opts.force && ibomPending.has(key)) return ibomPending.get(key);
  const p = eproject.kicad.ibomEnsure(key, opts).then((r) => {
    ibomState.set(key, { ...(r || { ok: false, error: t('iBOM 生成失败') }), at: Date.now() });
    ibomPending.delete(key);
    renderIbomList();
    const act = state.activeHw;
    if (r && r.ok && act && act.kind === 'ibom' && act.pcbFile === key) {
      const frame = document.querySelector('#hw-preview .hw-ibom-frame');
      if (frame && r.fileUrl) frame.src = `${r.fileUrl}?t=${Date.now()}`;
    }
    return ibomState.get(key);
  }).catch((err) => {
    const r = { ok: false, error: String((err && err.message) || err) };
    ibomState.set(key, r);
    ibomPending.delete(key);
    renderIbomList();
    return r;
  });
  ibomPending.set(key, p);
  renderIbomList();
  return p;
}
function ibomAutoEnsure(pcbs, opts = {}) {
  for (const p of pcbs || []) {
    if (!p || !p.file) continue;
    const cur = ibomState.get(p.file);
    if (!opts.force && cur && !cur.ok) continue; // 没装插件/上次失败别每次重画都重试（点列表项可手动重试）
    if (!opts.force && ibomPending.has(p.file)) continue;
    ibomEnsure(p.file, opts).catch(() => {});
  }
}
function renderIbomList() {
  const ul = $('#ibom-list');
  if (!ul) return;
  const k = getActiveProjectKicad();
  const pcbs = k?.pcbs || [];
  ul.innerHTML = '';
  if (!pcbs.length) ul.innerHTML = `<li class="dim">${t('无 PCB')}</li>`;
  for (const p of pcbs) {
    const st = ibomState.get(p.file);
    const pending = ibomPending.has(p.file);
    const li = document.createElement('li');
    li.textContent = p.name;
    li.dataset.pcbFile = p.file;
    li.dataset.name = p.name;
    if (pending) li.classList.add('ibom-pending');
    if (st && !st.ok && !pending) li.classList.add('dim');
    if (state.activeHw && state.activeHw.kind === 'ibom' && state.activeHw.pcbFile === p.file) li.classList.add('active');
    li.title = st && st.ok
      ? `${t('iBOM 显示')} · ${st.htmlPath || p.file}`
      : pending ? t('iBOM 转换中…') : ((st && st.error) || p.file);
    li.addEventListener('click', () => { ibomOpen(p); });
    ul.appendChild(li);
  }
  hwFadesRefresh($('#hw-side-scroll'));
}
async function ibomOpen(p) {
  if (!p || !p.file) return;
  let st = ibomState.get(p.file);
  if (!st || !st.ok) {
    const pending = ibomPending.get(p.file);
    st = pending ? await pending : await ibomEnsure(p.file).catch(() => null);
  }
  if (!st || !st.ok) {
    if (st && st.pluginMissing) return toast(t('未找到 KiCad iBOM 插件'), 'err');
    return toast((st && st.error) || t('iBOM 生成失败'), 'err');
  }
  return selectHwDoc('ibom', {
    id: `ibom_${p.id || ''}`,
    kind: 'ibom',
    name: p.name,
    file: st.htmlPath,
    pcbFile: p.file,
    htmlPath: st.htmlPath,
    fileUrl: st.fileUrl,
  });
}

/* 台账里存的图纸清单是「导入那一次」扫出来的：老数据没有 sheetName 字段，
 * 列表就只能显示 01_power_input 这种文件名。这里按需补扫一次（只读文件，几十毫秒），
 * 把图纸名补回当前工程对象再重画列表 —— 每个工程只试一次，失败就保持文件名。 */
const hwSheetNameTried = new Set();
async function hwEnsureSheetNames() {
  const h = getActiveHw();
  if (!h || !h.rootDir) return;
  const list = h.sheets || [];
  if (!list.length || list.every((s) => s.sheetName)) return;
  const key = h.id || h.rootDir;
  if (hwSheetNameTried.has(key)) return;
  hwSheetNameTried.add(key);
  try {
    const r = await eproject.kicad.scanDir(h.rootDir);
    if (!r || !r.ok || !(r.sheets || []).length) return;
    const byFile = new Map(r.sheets.map((s) => [s.file, s]));
    h.sheets = (h.sheets || []).map((s) => ({ ...s, sheetName: (byFile.get(s.file) || {}).sheetName || s.sheetName || '' }));
    const byPcb = new Map((r.pcbs || []).map((s) => [s.file, s]));
    h.pcbs = (h.pcbs || []).map((s) => ({ ...s, name: (byPcb.get(s.file) || {}).name || s.name }));
    if ((h.sheets || []).some((s) => s.sheetName)) renderHwLists();
  } catch (err) {
    /* 读不到就保持原样 */
  }
}

/** 工作区「硬件工程」下拉：列当前项目的所有 KiCad 工程（与软件工程同形）。 */
function renderHwSelect() {
  const p = getSelected();
  const sel = $('#hw-select');
  if (!sel) return;
  sel.innerHTML = '';
  const list = p?.hardware || [];
  if (!list.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = t('（无硬件工程）');
    sel.appendChild(opt);
    state.activeHwId = null;
    fselSync(sel);
    return;
  }
  for (const h of list) {
    const opt = document.createElement('option');
    opt.value = h.id;
    opt.textContent = h.name;
    opt.title = h.projectFile || h.rootDir || '';
    sel.appendChild(opt);
  }
  if (!list.some((h) => h.id === state.activeHwId)) state.activeHwId = list[0].id;
  sel.value = state.activeHwId;
  syncSelectTitle(sel);
  fselSync(sel);
  // 用户 2026-09-29：硬件区顶部栏右端的工程名标签已摘掉（「此栏不需要显示硬件工程和软件工程的
  // 工程名或路径了」），这里不再往那儿写东西。工程名在下拉框和项目列表里都看得到。
}

/** 自绘下拉（fsel.js）的标题同步：原生 select 的选项是代码灌进来的，不触发 change，
    自绘那份不会自己重读，必须显式叫它同步一次，否则按钮里一直挂着上一次/占位文字。 */
function fselSync(sel) {
  if (sel && window.FSel) window.FSel.sync(sel);
}

/** 微条里的下拉框只有 ~46px 宽，选中项名会被裁切，把完整工程名挂到 tooltip。 */
function syncSelectTitle(sel) {
  if (!sel) return;
  const opt = sel.options[sel.selectedIndex];
  sel.title = opt ? opt.textContent.trim() : '';
}

async function selectHwDoc(kind, doc) {
  // 有些调用点（state.activeHw.kind 一路传下来）会传进 undefined → 用 hwDocKind 兜底，
  // 否则 activeHw.kind / hwSlot.kind 会一直是 undefined，双栏挑文档、导出 sch/pcb 都会挑错。
  kind = hwDocKind(doc, kind);
  if (kind === 'ibom') {
    if (state.hwSplit) { state.hwSplit = false; try { syncHwSplitHeads(); } catch { /* ignore */ } }
    state.activeHw = { ...doc, kind: 'ibom' };
    renderHwLists();
    refreshHwLayers();
    if (paneDetached('hw')) { pushPaneContent('hw'); return; }
    const host = $('#hw-preview');
    if (!host) return;
    host.classList.add('ibom-mode');
    host.onwheel = null; host.onpointerdown = null; host.onpointermove = null;
    host.onpointerup = null; host.onpointercancel = null;
    host.dataset.docFile = doc.file || '';
    host.dataset.renderedFile = doc.file || '';
    host.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'hw-ibom-wrap';
    const frame = document.createElement('iframe');
    frame.className = 'hw-ibom-frame';
    frame.id = 'hw-ibom-frame';
    frame.title = `${doc.name || 'iBOM'} · iBOM`;
    frame.src = doc.fileUrl || '';
    wrap.appendChild(frame);
    host.appendChild(wrap);
    const meta = $('#hw-meta');
    if (meta) meta.textContent = `iBOM: ${doc.htmlPath || doc.file}`;
    try { hwPaneButtons(host); } catch { /* ignore */ }
    return;
  }
  // kind 放在展开之后：扫描出来的条目将来若带上 kind 字段，也不会覆盖调用方给的权威值
  state.activeHw = { ...doc, kind };
  if (kind === 'pcb') state.hwLastPcb = { ...doc };
  else state.hwLastSheet = { ...doc };
  rememberHwDoc(kind, doc);   // 记住此工程最后显示的页（2026-11-23 用户）
  if (state.hwSplit) {
    // 双栏模式下这一栏换的就是这份文档：槽位必须跟着走 —— 栏头文字和
    // 「切到双栏布局时保留哪张原理图」都以槽位为准，不更新就会显示/保留错的那份。
    state.hwSlot[kind === 'pcb' ? 'pcb' : 'sheet'] = { ...doc, kind };
    syncHwSplitHeads();
  }
  const prev = hwHostForDoc(kind);
  prev?.classList.remove('ibom-mode');
  renderHwLists();
  refreshHwLayers(); // PCB 文档 → 左栏铺图层开关；其它文档 → 收起（不阻塞渲染）
  prev.dataset.docFile = doc.file || '';
  // 只有「换了一份文档」才先清屏显示「渲染中…」；同一份文档重渲染（开机预热后会重选一次、
  // 图层改动也会重导）时保留现有画面，避免闪一下空白。
  if (prev.dataset.renderedFile !== doc.file) {
    // 用户 2026-12-12：加载中直接纯背景，不显示「渲染中…」
    prev.innerHTML = '';
  }

  // meta panel content ready, but bar is hidden by default (toggle via 工作区)
  const fillMeta = (extra) => {
    const lines = [];
    lines.push(t('文件: {name}', { name: basename(doc.file) }));
    lines.push(t('路径: {path}', { path: doc.file }));
    lines.push(`${kind === 'sheet' ? t('原理图') : 'PCB'}: ${doc.name}`);
    if (extra) lines.push(extra);
    $('#hw-meta').textContent = lines.join('\n');
  };
  fillMeta('');

  // SVG from warm cache
  let r = hwSvgCache.get(doc.file);
  if (!r) {
    r = await eproject.kicad.exportSvg(doc.file, kind === 'sheet' ? 'sch' : 'pcb');
    if (r && typeof r.svg === 'string') r.svg = stripSvgExportTitle(r.svg);
    hwSvgCache.set(doc.file, r);
  }

  if (r.ok && r.svg) {
    if (paneDetached('hw')) {
      // 硬件区已经被发送到独立窗口：内容推给那个窗口，本地不再重复渲染。
      // 走 pushPaneContent（而不是手搓 payload）→ 顺带把左栏快照也推过去，
      // 独立窗口里那份「原理图/PCB 列表 + 图层勾选」才跟着这份文档一起更新。
      pushPaneContent('hw');
    } else {
      setupZoomablePreview(prev, r.svg);
      prev.dataset.renderedFile = doc.file || '';
    }
  } else {
    const err = r.error || t('渲染失败');
    prev.innerHTML = `<div class="hw-placeholder">${t('无法内嵌渲染')}<br/>${err}<br/><br/>${basename(doc.file)}</div>`;
    prev.dataset.renderedFile = '';
  }

  // meta detail from warm cache (标题/位号) — 一次已全部预取
  if (kind === 'sheet') {
    let peek = hwMetaCache.get(doc.file);
    if (!peek) {
      peek = await eproject.kicad.peekSch(doc.file);
      hwMetaCache.set(doc.file, peek);
    }
    const refs = peek?.components?.references || [];
    fillMeta(
      [
        peek?.title ? t('标题: {title}', { title: peek.title }) : '',
        peek?.rev ? t('版本: {rev}', { rev: peek.rev }) : '',
        refs.length
          ? t('位号 {n}: {list}', {
              n: refs.length,
              list: `${refs.slice(0, 40).join(', ')}${refs.length > 40 ? '…' : ''}`,
            })
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    );
  }
}

/** Pre-render every SCH/PCB + meta for this project so switching docs is instant. */
async function warmHwCache() {
  const p = getSelected();
  if (!p) return;
  const k = getActiveProjectKicad() || {};
  const sheetItems = k.sheets || [];
  const pcbItems = k.pcbs || [];
  const sheets = sheetItems.map((s) => s.file).filter(Boolean);
  const pcbs = pcbItems.map((s) => s.file).filter(Boolean);
  if (!sheets.length && !pcbs.length) return;

  // 1) all SVGs in one batch
  const r = await eproject.kicad.exportAll(sheets, pcbs, k.projectFile || '');
  if (r?.docs) {
    for (const [file, entry] of Object.entries(r.docs)) {
      // 用户 2026-12-16：批量导出同样要剥掉 KiCad 的 <title>SVG Image created as …</title>，
      // 否则预热缓存里是原文，鼠标悬停空白处仍弹出原生提示。
      if (entry && typeof entry.svg === 'string') entry.svg = stripSvgExportTitle(entry.svg);
      hwSvgCache.set(file, entry);
    }
  }
  if (!r?.ok && r?.error) {
    const entry = { ok: false, error: r.error };
    sheets.forEach((f) => hwSvgCache.set(f, entry));
    pcbs.forEach((f) => hwSvgCache.set(f, entry));
    toast(r.error, 'err');
  }

  // 2) all schematic meta (标题/位号) in one pass — 图二内容一次取齐
  await Promise.all(
    sheets.map(async (file) => {
      try {
        const peek = await eproject.kicad.peekSch(file);
        hwMetaCache.set(file, peek);
      } catch {
        hwMetaCache.set(file, null);
      }
    })
  );

  const ok = Object.values(r?.docs || {}).filter((d) => d.ok).length;

  if (state.activeHw) {
    const kind = state.activeHw.kind;
    const doc = { ...state.activeHw };
    state.activeHw = null;
    await selectHwDoc(kind, doc);
  }
}

/* ---- zoom / pan (vector resize) — one state per preview host ---- */

/**
 * 滚轮缩放范围：**绝对倍率**（1 = 图纸原生尺寸，取景时的 fit 值就落在这个区间里），
 * 不是「相对当前取景」的倍数 —— `applyZoom()` 按 `baseW * scale` 直接改 SVG 宽高。
 * 上限 2026-09-25 由 12 提到 24（用户反馈 PCB/原理图放到最大还不够看）。
 */
const ZOOM_MIN = 0.15;
const ZOOM_MAX = 24;

function getZoom(preview) {
  if (!preview._zoom) {
    preview._zoom = {
      scale: 1,
      x: 0,
      y: 0,
      baseW: 1200,
      baseH: 800,
      baseX: 0,
      baseY: 0,
      rasterScale: 0, // 上次光栅化时的 px/mm（= 当前倍率时说明是清晰帧）
      dragging: false,
      lastX: 0,
      lastY: 0,
    };
  }
  return preview._zoom;
}

/** Natural geometry of the drawing = its **content** bbox, not the page/viewBox.
 *
 * KiCad plots a whole page (A4 etc.) around the drawing, and its `--scale` option
 * scales the geometry *without* scaling the viewBox. Trusting viewBox therefore
 * showed a cropped, magnified drawing ("PCB 显示不完全": 内容 bbox 331×199 装在
 * 160×98 的 viewBox 里 → 只剩约 1/4)。getBBox() reports what is actually drawn,
 * and the caller re-frames the SVG to it so the whole drawing is always shown.
 */
function measureSvgNaturalSize(svg) {
  let baseX = 0;
  let baseY = 0;
  let baseW = 0;
  let baseH = 0;
  try {
    const bb = svg.getBBox();
    if (bb && bb.width > 0 && bb.height > 0) {
      baseX = bb.x;
      baseY = bb.y;
      baseW = bb.width;
      baseH = bb.height;
    }
  } catch {
    /* getBBox throws when the node is not rendered yet — fall back below */
  }
  if (!baseW || !baseH) {
    const vb = svg.getAttribute('viewBox');
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        baseX = parts[0];
        baseY = parts[1];
        baseW = parts[2];
        baseH = parts[3];
      }
    }
  }
  if (!baseW || !baseH) {
    const attrW = parseFloat(svg.getAttribute('width'));
    const attrH = parseFloat(svg.getAttribute('height'));
    if (attrW > 0 && attrH > 0) {
      baseX = 0;
      baseY = 0;
      baseW = attrW;
      baseH = attrH;
    }
  }
  if (!baseW || !baseH) {
    baseX = 0;
    baseY = 0;
    baseW = 1400;
    baseH = 900;
  }
  // small margin so outer strokes / labels are not shaved by the new frame
  const pad = Math.max(baseW, baseH) * 0.02;
  return { baseX: baseX - pad, baseY: baseY - pad, baseW: baseW + pad * 2, baseH: baseH + pad * 2 };
}

/**
 * 把 zs（scale/x/y，单位：px/mm + px）落到 DOM 上。
 *
 * 两条路径：
 *   · 手势帧（滚轮/中键拖动中，不传 opts.sharpen）：只写**合成变换**
 *     `translate(x,y) scale(k)`，并用 hwZoomBegin 临时把 .zoom-inner 提升为合成层，
 *     浏览器只移动已光栅化的纹理，不重排、不重绘整份 SVG。
 *   · 清晰帧（fit / 换图 / 换图层，或停手 260ms 后 hwZoomEndNow 撤层）：不再由 JS 改
 *     width/height 整图重光栅——撤掉 will-change 后 Chromium 会按最终 transform 倍率
 *     自动重栅格化；旧 sharpen 路径一次要 50~225ms 且每帧读布局（2026-12-15 实测
 *     24 次滚轮 p95 24.8ms → 8.5ms，LayoutCount 25→0）。
 */
function applyZoom(preview, opts = {}) {
  const zs = getZoom(preview);
  const inner = preview.querySelector('.zoom-inner');
  const svg = preview.querySelector('.zoom-inner > svg');
  if (!inner) return;
  if (svg && (opts.sharpen || !zs.rasterScale)) {
    // 尺寸没变就别写 —— 写一次就是整张图纸重新光栅化（用户 2026-10-26 性能实测）
    const w = String(Math.max(1, Math.round(zs.baseW * zs.scale)));
    const h = String(Math.max(1, Math.round(zs.baseH * zs.scale)));
    if (svg.getAttribute('width') !== w || svg.getAttribute('height') !== h) {
      svg.setAttribute('width', w);
      svg.setAttribute('height', h);
    }
    zs.rasterScale = zs.scale;
  }
  // 2026-12-15：不再在手势中切换 optimizeSpeed / geometricPrecision —— 改 shapeRendering
  // 本身会触发整张 SVG 重栅格化，且撤层后 Chromium 按最终倍率自动重栅格化时保持
  // geometricPrecision 清晰度更好；缩放帧只写 transform。
  const k = zs.rasterScale ? zs.scale / zs.rasterScale : 1;
  if (inner.style.transformOrigin !== '0 0') inner.style.transformOrigin = '0 0';
  inner.style.transform =
    k === 1
      ? `translate(${Math.round(zs.x)}px, ${Math.round(zs.y)}px)`
      : `translate(${Math.round(zs.x)}px, ${Math.round(zs.y)}px) scale(${k.toFixed(5)})`;
  // 高亮框描边跟着反向补偿一次，保证任何倍率下视觉粗细一致（用户 2026-10-10）
  try { hwMarksRescale(preview); } catch { /* 标记层可能还没建 */ }
}

/** 缩放/平移期间临时把图纸提升为合成层（纯 transform，手势帧不再重排/重绘）；
 *  手势停下后再撤掉：没有 will-change 时 Chromium 会按最终 transform 倍率异步重栅格化
 *  （实测撤层本身没长任务、画面自动变清晰）。这样既不需要每帧读布局，也不需要在停手后
 *  改 SVG width/height 重光栅整张图（2026-12-15 实测：24 次滚轮 p95 8.5ms）。 */
function hwZoomLayer(preview, on) {
  if (!preview) return;
  const inner = preview.querySelector('.zoom-inner');
  if (!inner) return;
  const wc = on ? 'transform' : '';
  if (inner.style.willChange !== wc) {
    inner.style.willChange = wc;
    inner.style.backfaceVisibility = on ? 'hidden' : '';
  }
}
function hwZoomBegin(preview) {
  const zs = getZoom(preview);
  if (zs._layerT) { clearTimeout(zs._layerT); zs._layerT = null; }
  hwZoomLayer(preview, true);
}
function hwZoomScheduleEnd(preview, delay = 260) {
  const zs = getZoom(preview);
  if (zs._layerT) clearTimeout(zs._layerT);
  zs._layerT = setTimeout(() => {
    zs._layerT = null;
    if (!zs.dragging) hwZoomLayer(preview, false);
  }, delay);
}
function hwZoomEndNow(preview) {
  const zs = getZoom(preview);
  if (zs._layerT) { clearTimeout(zs._layerT); zs._layerT = null; }
  hwZoomLayer(preview, false);
}

/** Content box of a preview host: viewport rect minus its padding.
 *  .hw-preview has padding:12px — getBoundingClientRect() includes it while
 *  .zoom-inner can only occupy the content box, so measuring the raw rect made
 *  the fitted drawing overflow by the padding on every side. */
function previewBox(preview) {
  const rect = preview.getBoundingClientRect();
  const cs = window.getComputedStyle(preview);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padT = parseFloat(cs.paddingTop) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const padB = parseFloat(cs.paddingBottom) || 0;
  return {
    rect,
    padL,
    padT,
    cw: Math.max(1, rect.width - padL - padR),
    ch: Math.max(1, rect.height - padT - padB),
  };
}

/** Contain-fit the whole drawing inside the container and center it on both axes.
 *  Must NOT fit by width alone: for a tall/nearly-square board, width-fit makes
 *  the scaled height exceed the pane, the top aligns and the bottom overflows —
 *  it gets clipped by `overflow:hidden` ("PCB 没有显示全"). */
function fitPreviewContain(preview) {
  const zs = getZoom(preview);
  const svg = preview.querySelector('.zoom-inner > svg');
  if (!svg || !zs.baseW) return;
  hwZoomEndNow(preview);
  const { cw, ch } = previewBox(preview);
  const scale = Math.min(cw / zs.baseW, ch / zs.baseH);
  zs.scale = scale;
  zs.x = (cw - zs.baseW * scale) / 2;
  zs.y = (ch - zs.baseH * scale) / 2;
  zs.rasterScale = 0; // contain-fit 一定要清晰帧
  zs._wheelGeom = null;
  applyZoom(preview, { sharpen: true });
}

/** 量出内容 bbox 并把它写成 SVG 的 viewBox（mm 用户单位 = 图纸坐标）。
 *  setupZoomablePreview 与 updatePreviewSvg 共用：交换图纸时两边的坐标系必须一致，
 *  否则「换图后视图不跳」这件事没法算。 */
function frameSvgToContent(svg) {
  if (!svg) return null;
  const box = measureSvgNaturalSize(svg);
  svg.setAttribute('viewBox', `${box.baseX} ${box.baseY} ${box.baseW} ${box.baseH}`);
  return box;
}

function setupZoomablePreview(preview, svgHtml) {
  preview.classList.add('zoomable');
  // pop-out button → draggable floating viewer
  preview.innerHTML = `
    <button class="fs-btn" id="btn-fs-preview" title="${t('弹出为浮动窗')}">⧉</button>
    <div class="zoom-inner">${svgHtml}</div>`;
  // 预览的 DOM 每次换图都重建 → 双栏开关/框选按钮跟着补一次（用户 2026-09-30 需求 ①）
  try { hwPaneButtons(preview); } catch (e) { /* 注入失败不影响看图 */ }
  const zs = getZoom(preview);
  zs.scale = 1;
  zs.x = 0;
  zs.y = 0;
  zs._wheelGeom = null;
  if (zs._layerT) { clearTimeout(zs._layerT); zs._layerT = null; }

  const innerBox = preview.querySelector('.zoom-inner');
  if (innerBox) {
    // 2026-12-15：初始/空闲保持不提升合成层；手势开始才 hwZoomBegin 提层，停手 hwZoomEnd
    // 撤层让 Chromium 按最终倍率自动重栅格化（不需要改 width/height sharpen 重光栅）。
    innerBox.style.willChange = '';
    innerBox.style.backfaceVisibility = '';
  }

  const svg = preview.querySelector('.zoom-inner > svg');
  if (svg) {
    svg.style.shapeRendering = 'geometricPrecision';
    svg.style.textRendering = 'geometricPrecision';
    svg.style.maxWidth = 'none';
    const box = frameSvgToContent(svg);
    // 重新取景到内容本身：KiCad 的页面/viewBox 可能与实际图形不一致
    // （页边距、--scale 只放大几何等），换掉 viewBox 后整图必然完整可见。
    if (box) {
      zs.baseX = box.baseX;
      zs.baseY = box.baseY;
      zs.baseW = box.baseW;
      zs.baseH = box.baseH;
    }
  }

  preview.onwheel = (e) => {
    e.preventDefault();
    // 2026-12-15：getBoundingClientRect/getComputedStyle 每滚轮一次会强制同步布局
    // （实测 24 次滚轮 → 25 次 Layout、26 次 Style）。预览框在一次连续手势里不动，
    // 所以一次手势只量一次（空闲 600ms 或窗口尺寸变化后失效重测）。
    const now = performance.now();
    let wg = zs._wheelGeom;
    if (!wg || now - wg.t > 600) {
      const { rect, padL, padT } = previewBox(preview);
      wg = zs._wheelGeom = { left: rect.left, top: rect.top, padL, padT, t: now };
    } else {
      wg.t = now;
    }
    // anchor on the content box (padding offset), same space zs.x/zs.y live in
    const mx = e.clientX - wg.left - wg.padL;
    const my = e.clientY - wg.top - wg.padT;
    const prev = zs.scale;
    const factor = e.deltaY > 0 ? 0.9 : 1.1;
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, prev * factor));
    zs.x = mx - ((mx - zs.x) / prev) * next;
    zs.y = my - ((my - zs.y) / prev) * next;
    zs.scale = next;
    zs.touched = true;
    hwZoomBegin(preview);
    applyZoom(preview); // 只写 transform（合成层内缩放，不再 sharpen 重光栅）
    hwZoomScheduleEnd(preview, 260); // 停手后撤层 → Chromium 自动按最终倍率重栅格化
  };

  // 平移：同样必须用指针捕获 —— 拖到右侧 VSCodium iframe 上时 window 的 mousemove 收不到
  // （详见 bindPointerDrag 注释），老实现会「拖着拖着卡住」。
  // 用户 2026-10-09：「将原理图和 PCB 的拖动改成鼠标中键按住拖动，使得拖动和选择能够分开」
  // → 平移只认**中键**，左键留给「点选器件」和「框选」。
  preview.onpointerdown = (e) => {
    if (e.button !== 1) return;
    if (e.target.closest && e.target.closest('.fs-btn')) return;
    zs.dragging = true;
    hwZoomBegin(preview);
    preview.classList.add('hw-panning');   // 用户 2026-10-09：只在按住中键时显示手爪光标
    zs.pointerId = e.pointerId;
    zs.lastX = e.clientX;
    zs.lastY = e.clientY;
    try { preview.setPointerCapture(e.pointerId); } catch { /* noop */ }
    e.preventDefault();
  };
  preview.onpointermove = (e) => {
    if (!zs.dragging || e.pointerId !== zs.pointerId) return;
    zs.x += e.clientX - zs.lastX;
    zs.y += e.clientY - zs.lastY;
    zs.lastX = e.clientX;
    zs.lastY = e.clientY;
    zs.touched = true;
    applyZoom(preview);
  };
  const endPan = (e) => {
    if (!zs.dragging || e.pointerId !== zs.pointerId) return;
    zs.dragging = false;
    hwZoomEndNow(preview);
    preview.classList.remove('hw-panning');
    try { if (preview.hasPointerCapture && preview.hasPointerCapture(e.pointerId)) preview.releasePointerCapture(e.pointerId); } catch { /* noop */ }
  };
  preview.onpointerup = endPan;
  preview.onpointercancel = endPan;
  // 中键在 Chromium 里会弹出「自动滚动」光标，和拖动手势打架 → 拦掉（预览元素是复用的，只挂一次）
  if (!preview.dataset.midBound) {
    preview.dataset.midBound = '1';
    preview.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    preview.addEventListener('auxclick', (e) => { if (e.button === 1) e.preventDefault(); });
  }

  const fsBtn = preview.querySelector('#btn-fs-preview');
  if (fsBtn) {
    fsBtn.onclick = (e) => {
      e.stopPropagation();
      const doc = state.activeHw;
      if (!doc) return;
      const cached = hwSvgCache.get(doc.file);
      const svgMarkup = (cached?.ok && cached.svg) || preview.querySelector('.zoom-inner')?.innerHTML || '';
      // keep main preview — both can show at once
      openFloatViewer(doc.kind, { ...doc }, svgMarkup);
    };
  }

  // 用户 2026-10-09：「删掉双击回到原来缩放倍率的功能，改成按下空格」——双击不再复位。
  preview.ondblclick = null;
  if (!window.__hwSpaceFit) {
    window.__hwSpaceFit = true;
    // 空格 → 回到「整张图刚好放下」的倍率（在输入框里打字时空格正常输入，不抢）
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      let done = false;
      for (const host of hwPreviewHosts()) {
        try {
          const zz = getZoom(host);
          if (!zz) continue;
          zz.touched = false;
          fitPreviewContain(host);
          done = true;
        } catch (err) { /* ignore */ }
      }
      if (done) e.preventDefault();
    }, true);
  }

  // pane resized (splitter drag / layout switch / float window resize) → re-fit,
  // unless the user has zoomed or panned manually
  if (zs._ro) zs._ro.disconnect();
  const ro = new ResizeObserver(() => {
    zs._wheelGeom = null;
    if (!zs.touched) fitPreviewContain(preview);
  });
  ro.observe(preview);
  zs._ro = ro;

  zs.touched = false;
  requestAnimationFrame(() => {
    fitPreviewContain(preview);
  });
}
/**
 * 换掉预览里的图纸、但**不动视图**（PCB 图层开关后重导 SVG 走这条路）。
 *
 * 为什么不直接 setupZoomablePreview：那会把 scale/x/y 归零并重新 contain-fit，
 * 于是「关掉一层丝印」＝整张图重新取景、用户刚才放大的位置全丢。
 * 这里保持同一个 mm 中心与同一个 px/mm（zs.scale 就是 px/mm，见 applyZoom），
 * 只有内容 bbox 变了才重算 x/y；用户从没缩放过（zs.touched=false）就仍旧 contain-fit。
 */
function updatePreviewSvg(preview, svgHtml) {
  if (!preview) return;
  const zs = getZoom(preview);
  const inner = preview.querySelector('.zoom-inner');
  if (!inner || !zs.baseW) return setupZoomablePreview(preview, svgHtml);
  const { cw, ch } = previewBox(preview);
  const keep = zs.touched;
  const scale = zs.scale || 1;
  const cx = zs.baseX + (cw / 2 - zs.x) / scale; // 换图前，视口中心落在图纸的哪个 mm
  const cy = zs.baseY + (ch / 2 - zs.y) / scale;
  inner.innerHTML = svgHtml;
  const svg = inner.querySelector('svg');
  if (!svg) return;
  svg.style.shapeRendering = 'geometricPrecision';
  svg.style.textRendering = 'geometricPrecision';
  svg.style.maxWidth = 'none';
  const box = frameSvgToContent(svg);
  if (!box) return;
  zs.baseX = box.baseX;
  zs.baseY = box.baseY;
  zs.baseW = box.baseW;
  zs.baseH = box.baseH;
  if (typeof hwOverlayRefresh === 'function') hwOverlayRefresh(preview);
  if (!keep) return fitPreviewContain(preview);
  zs.scale = scale;
  zs.x = cw / 2 - (cx - box.baseX) * scale;
  zs.y = ch / 2 - (cy - box.baseY) * scale;
  zs.rasterScale = 0; // 换了图 → 必须重新光栅化（新 SVG 元素没有旧的像素尺寸）
  hwZoomEndNow(preview);
  applyZoom(preview, { sharpen: true });
}

/* ===================== PCB 图层显示（V5.1，用户 2026-09-29） =====================
 * 需求原话：「PCB 区域，显示什么图层……把 PCB 的图层和隐藏功能加入 eproject 硬件区域」；
 * 追问后的澄清：「完全独立：不看 .kicad_prl，EProject 自己记住每个 PCB 的图层开关」。
 * 所以：默认层 = 改版前的 11 层（用户没动过开关时渲染与 V5.0 完全一致）；
 *       勾选结果按板子文件路径存进 settings.pcbLayers；改动只重导这一块板子，
 *       主视图与浮窗（若也在看这块板子）沿用当前缩放/平移。
 * 开关只影响渲染，不写回 KiCad 任何文件。
 */
const hwLayerState = { file: '', layers: [], defaults: [], visible: [] };

/** 读某块板子已保存的图层开关（没存过 / 存空了 → null，回落默认 11 层）。 */
function hwLayersSaved(file) {
  const map = (state.settings && state.settings.pcbLayers) || {};
  const v = map[file];
  return Array.isArray(v) && v.length ? v.slice() : null;
}

/** 图层显示开关的图标（用户 2026-10-26：「把硬件区域是否显示的图标改成眼睛，睁眼闭眼」）：
 *  显示中＝睁眼（accent 色），隐藏＝闭眼（灰）。勾选框本体藏起来，勾选/取消仍走它，
 *  主窗口与独立窗口左栏那两套 change 转发逻辑一行都不用改。 */
const HW_EYE_ON = '<svg class="hw-eye hw-eye-on" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/></svg>';
const HW_EYE_OFF = '<svg class="hw-eye hw-eye-off" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8a10.64 10.64 0 0 0 20 0"/><path d="m20 15-1.73-2.05"/><path d="m4 15 1.73-2.05"/><path d="m9 18 .72-3.25"/><path d="m15 18-.72-3.25"/></svg>';

/* ---- 上下渐隐（2026-11-29 用户 ④，照 aiUpdateFades 那套）：导航栏 / 图层设置
 *      能滚时上下渐隐，到顶/到底渐隐归零。遮罩是滚动容器**同级**的 .hw-fade 兄弟
 *      （放滚动容器里会跟着内容滚走），透明度由滚动位置定。 ---- */
function hwUpdateFades(scroller) {
  if (!scroller) return;
  const wrap = scroller.parentElement;
  const top = wrap && wrap.querySelector(':scope > .hw-fade-top');
  // 底渐隐：图层列表的在滚动区同级；导航栏的贴在 AI 解析块上缘（接缝跟着块走）
  const bot = wrap && (wrap.querySelector(':scope > .hw-fade-bot')
    || wrap.querySelector('.hw-ai-parse > .hw-fade-bot'));
  if (!top || !bot) return;
  const H = 22;
  const up = scroller.scrollTop;
  const down = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  top.style.opacity = String(Math.min(1, Math.max(0, up / H)));
  bot.style.opacity = String(Math.min(1, Math.max(0, down / H)));
}

/** 首次调用顺带挂滚动监听（每侧一次）；内容变化后调它重算渐隐。 */
function hwFadesRefresh(scroller) {
  if (!scroller) return;
  if (!scroller.dataset.fadeBound) {
    scroller.dataset.fadeBound = '1';
    scroller.addEventListener('scroll', () => hwUpdateFades(scroller), { passive: true });
  }
  hwUpdateFades(scroller);
}

/* ---- 图层设置浮窗（2026-11-29 用户 ②③）：深色浮窗挂在预览区「图层设置」按钮下，
 *      点按钮弹出、再点收起（点浮窗外面 / Esc 也收）。 ---- */
let hwLayersFloatAnchor = null;
let hwLayersFloatBound = false;

function hwLayersFloatOpen(btn) {
  const flt = $('#hw-layers-float');
  if (!flt) return;
  flt.classList.remove('hidden');
  hwLayersFloatAnchor = btn || null;
  document.querySelectorAll('.hw-layerbtn').forEach((b) => b.classList.toggle('on', b === btn));
  if (btn) {
    // 挂在按钮正下方、右缘对齐；贴边就往里收，四周留白 ≥10px
    const r = btn.getBoundingClientRect();
    const w = flt.offsetWidth;
    const h = flt.offsetHeight;
    const left = Math.min(Math.max(10, r.right - w), Math.max(10, window.innerWidth - w - 10));
    let top = r.bottom + 8;
    if (top + h > window.innerHeight - 10) top = Math.max(10, window.innerHeight - h - 10);
    flt.style.left = `${Math.round(left)}px`;
    flt.style.top = `${Math.round(top)}px`;
  }
  hwLayersFloatBindOutside();
  hwFadesRefresh($('#hw-layers-list'));
}

function hwLayersFloatClose() {
  const flt = $('#hw-layers-float');
  if (flt) flt.classList.add('hidden');
  hwLayersFloatAnchor = null;
  document.querySelectorAll('.hw-layerbtn').forEach((b) => b.classList.remove('on'));
}

function hwLayersFloatToggle(btn) {
  const flt = $('#hw-layers-float');
  if (!flt) return;
  if (!flt.classList.contains('hidden') && hwLayersFloatAnchor === btn) { hwLayersFloatClose(); return; }
  hwLayersFloatOpen(btn);
}

/** 浮层三规矩：点框外关闭，但监听下一拍再挂（浮层是点出来的，同一波事件会当场关掉它）。 */
function hwLayersFloatBindOutside() {
  if (hwLayersFloatBound) return;
  hwLayersFloatBound = true;
  setTimeout(() => {
    document.addEventListener('mousedown', (e) => {
      const flt = $('#hw-layers-float');
      if (!flt || flt.classList.contains('hidden')) return;
      if (flt.contains(e.target)) return;
      if (e.target && e.target.closest && e.target.closest('.hw-layerbtn')) return; // 按钮自己 toggle
      hwLayersFloatClose();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hwLayersFloatClose();
    }, true);
  }, 0);
}

/** 没有 PCB 图层可设置时：按钮灰掉、浮窗收起（切回 PCB 再放开）。 */
function hwLayersFloatSync() {
  const canShow = hwLayersPanelOn();
  document.querySelectorAll('.hw-layerbtn').forEach((b) => {
    b.disabled = !canShow;
    b.title = canShow ? t('图层设置') : t('当前没有 PCB 图层');
    b.setAttribute('aria-label', b.title);
  });
  if (!canShow) hwLayersFloatClose();
}

/** 图层设置当前有没有东西可设（= 图层面板是展开还是收起，refreshHwLayers 在维护）。 */
function hwLayersPanelOn() {
  const panel = $('#hw-layers');
  return !!panel && !panel.classList.contains('hidden');
}

function renderHwLayerList() {
  const list = $('#hw-layers-list');
  if (!list) return;
  const vis = new Set(hwLayerState.visible);
  // 分块显示：铜层 → 技术层 → 用户层（组内按板子层号）。像 KiCad 外观面板那样，
  // 而不是按层号把三块穿插在一起（0 铜 1 技术 2 铜 … 标题会重复出现）。
  // 注意：显示次序 ≠ 导出次序，导出次序由主进程 normalizePcbLayers 定（V5.0 老次序在前）。
  const GROUP_ORDER = ['copper', 'technical', 'user'];
  const rows = [];
  for (const g of GROUP_ORDER) {
    const inGroup = hwLayerState.layers.filter((l) => l.group === g);
    if (!inGroup.length) continue;
    rows.push(`<li class="hw-layers-group">${t(inGroup[0].groupLabel)}</li>`);
    for (const l of inGroup) {
      const title = [l.kicadUser, l.hint].filter(Boolean).join(' · ');
      rows.push(
        `<li><label class="hw-layer-row"${title ? ` title="${title}"` : ''}>` +
          `<input type="checkbox" data-layer="${l.name}"${vis.has(l.name) ? ' checked' : ''}>` +
          `${HW_EYE_ON}${HW_EYE_OFF}` +
          `<span>${l.name}</span></label></li>`
      );
    }
  }
  list.innerHTML = rows.join('');
  list.querySelectorAll('input[data-layer]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const name = cb.getAttribute('data-layer');
      const set = new Set(hwLayerState.visible);
      if (cb.checked) set.add(name);
      else set.delete(name);
      // 按板子自己的层序还原（--layers 的先后会影响叠放）
      hwLayerState.visible = hwLayerState.layers.map((l) => l.name).filter((n) => set.has(n));
      applyHwLayerChange();
    });
  });
  $('#hw-layers-warn')?.classList.toggle('hidden', hwLayerState.visible.length > 0);
  hwFadesRefresh($('#hw-layers-list')); // 图层列表变了 → 渐隐跟着重算（2026-11-29 ④）
}

/** 逐板读图层表 → 铺列表；活动文档不是 PCB 时整块收起。
 *  docOverride：双栏预览时活动文档可能是原理图，但右栏有 PCB → 用右栏那份铺列表。 */
async function refreshHwLayers(docOverride = null) {
  const panel = $('#hw-layers');
  const list = $('#hw-layers-list');
  if (!panel || !list) return;
  const doc = docOverride || state.activeHw;
  if (!doc || doc.kind !== 'pcb' || !doc.file) {
    const splitPcb = hwSplitPcbDoc();
    if (splitPcb && splitPcb.file) return refreshHwLayers(splitPcb);
    hwLayerState.file = '';
    hwLayerState.layers = [];
    hwLayerState.visible = [];
    panel.classList.add('hidden');
    hwLayersFloatSync(); // 没 PCB → 图层设置按钮灰掉、浮窗收起（2026-11-29 ②③）
    return;
  }
  panel.classList.remove('hidden');
  hwLayersFloatSync();
  if (hwLayerState.file === doc.file && hwLayerState.layers.length) {
    renderHwLayerList();
    return;
  }
  hwLayerState.file = doc.file;
  hwLayerState.layers = [];
  hwLayerState.visible = [];
  list.innerHTML = `<li class="dim hw-layers-hint">${t('读取图层…')}</li>`;
  let r = null;
  try {
    r = await eproject.kicad.pcbLayers(doc.file);
  } catch (err) {
    r = { ok: false, error: String((err && err.message) || err) };
  }
  if (hwLayerState.file !== doc.file) return; // 期间又切了文档
  if (!r || !r.ok || !(r.layers || []).length) {
    list.innerHTML = `<li class="dim hw-layers-hint">${t('读不到图层')}</li>`;
    return;
  }
  hwLayerState.layers = r.layers;
  hwLayerState.defaults = (r.defaults || []).filter((n) => r.layers.some((l) => l.name === n));
  // 用户 2026-09-30：「图层显示和工程本体独立，第一次导入 eproject 时全显示」。
  // 没存过开关 → 用这块板子读出来的全部图层（不是 V5.0 那 11 层）。
  hwLayerState.visible = hwLayersSaved(doc.file) || hwLayerState.layers.map((l) => l.name);
  renderHwLayerList();
}

/** 连点几下开关只重导一次。 */
let hwLayerTimer = null;
let hwLayerSeq = 0;
function applyHwLayerChange() {
  const warn = $('#hw-layers-warn');
  if (warn) warn.classList.toggle('hidden', hwLayerState.visible.length > 0);
  const file = hwLayerState.file;
  if (!file) return;
  if (!hwLayerState.visible.length) return; // kicad-cli 空图层表会直接报错，就不导出了
  if (hwLayerTimer) clearTimeout(hwLayerTimer);
  hwLayerTimer = setTimeout(() => {
    hwLayerTimer = null;
    persistHwLayers(file, hwLayerState.visible.slice());
    reexportHwPcb(file);
  }, 150);
}

async function persistHwLayers(file, names) {
  const map = { ...((state.settings && state.settings.pcbLayers) || {}), [file]: names };
  try {
    state.settings = await eproject.store.setSettings({ pcbLayers: map });
  } catch (err) {
    toast(t('图层开关没存上：{msg}', { msg: String((err && err.message) || err) }), 'err');
  }
}

/** 重导一块板子，并把它在主视图 / 浮窗里的画面就地换掉（保留缩放平移）。 */
async function reexportHwPcb(file) {
  const seq = ++hwLayerSeq;
  hwSvgCache.delete(file);
  let r = null;
  try {
    r = await eproject.kicad.exportSvg(file, 'pcb');
    if (r && typeof r.svg === 'string') r.svg = stripSvgExportTitle(r.svg);
  } catch (err) {
    r = { ok: false, error: String((err && err.message) || err) };
  }
  if (seq !== hwLayerSeq) return; // 又有新的改动在路上，这次结果作废
  if (!r || !r.ok) {
    toast((r && r.error) || t('渲染失败'), 'err');
    return;
  }
  hwSvgCache.set(file, r);
  if (paneDetached('hw')) {
    // 硬件区在独立窗口里 → 整份内容推过去（含左栏快照，图层勾选状态才同步）
    pushPaneContent('hw');
  } else {
    // 画面里凡是正看着这块板子的预览都就地换图（单栏 = #hw-preview，双栏 = #hw-preview-2）
    for (const host of [$('#hw-preview'), $('#hw-preview-2')]) {
      if (host && host.dataset.docFile === file) updatePreviewSvg(host, r.svg);
    }
  }
  // 浮窗显示的图层取决于非弹窗模式下的设置（用户原话）→ 同一块板子一起换
  const fd = state.floatDoc;
  if (fd && fd.kind === 'pcb' && fd.file === file) updatePreviewSvg($('#float-body'), r.svg);
}

/** 设置某块板子的图层开关（全选 / 仅铜层 / 恢复默认 都走这里）。 */
function setHwLayerVisible(names) {
  const set = new Set(names);
  hwLayerState.visible = hwLayerState.layers.map((l) => l.name).filter((n) => set.has(n));
  renderHwLayerList();
  applyHwLayerChange();
}

/* ============= 硬件区双栏预览：一边原理图、一边 PCB（V5.1，用户 2026-09-29） =============
 * 需求原话：「增加两栏一边显示PCB一边显示原理图的功能，在此显示模式只能在仅硬件的模式下开启。
 * 如果在开启一边原理图一边PCB的显示模式时，点击切换到两栏则至保留原理图的显示，关闭PCB。」
 *
 * 落地规则：
 *   · 左栏 = 原理图（点左侧栏「原理图」列表 → 进左栏），右栏 = PCB（点「PCB」列表 → 进右栏）
 *   · 只在「仅硬件」布局（layoutMode === 1）能开；其余布局下按钮置灰
 *   · 离开「仅硬件」布局 → 自动关掉双栏，且**只保留原理图**（PCB 那一栏关闭）
 *   · 浮窗（⧉）与双栏无关：浮窗永远只是「显示」，不参与跳转，图层跟随非弹窗设置
 */
function hwSplitAllowed() {
  return state.layoutMode === 1;
}

/** 某份文档该画在哪一栏：双栏模式下 PCB 走第二栏，其余（原理图/单栏模式）走主预览。 */
function hwHostForDoc(kind) {
  if (state.hwSplit && kind === 'pcb') return $('#hw-preview-2') || $('#hw-preview');
  return $('#hw-preview');
}

/** 双栏里那一栏的 PCB（用于左栏图层开关：PCB 在哪一栏，开关就跟谁走）。 */
function hwSplitPcbDoc() {
  return state.hwSplit ? state.hwSlot.pcb : null;
}

/** 当前画面上正显示着的文档列表（列表高亮用：双栏时两份都算「在看」）。 */
function hwShownDocs() {
  if (!state.hwSplit) return state.activeHw ? [state.activeHw] : [];
  return [state.hwSlot.sheet, state.hwSlot.pcb].filter(Boolean);
}

function syncHwSplitHeads() {
  const wrap = $('#hw-canvas-wrap');
  const colB = $('#hw-col-b');
  const headA = $('#hw-col-head-a');
  const headB = $('#hw-col-head-b');
  if (!wrap || !colB) return;
  const on = state.hwSplit;
  wrap.classList.toggle('hw-split', on);
  colB.classList.toggle('hidden', !on);
  if (headA) {
    headA.classList.toggle('hidden', !on);
    headA.textContent = on && state.hwSlot.sheet ? `${t('原理图')} · ${state.hwSlot.sheet.name || basename(state.hwSlot.sheet.file)}` : '';
  }
  if (headB) {
    headB.textContent = on && state.hwSlot.pcb ? `PCB · ${state.hwSlot.pcb.name || basename(state.hwSlot.pcb.file)}` : '';
  }
  const btn = $('#btn-hw-split');
  if (btn) {
    // 用户 2026-09-29：从左栏文字按钮挪到硬件区顶栏、改成图标（两个并排的框）
    const allowed = hwSplitAllowed();
    btn.classList.toggle('active', on);
    btn.disabled = !allowed;
    btn.classList.toggle('hidden', paneDetached('hw'));   // 发到独立窗口后由那个窗口的顶栏管
    btn.title = paneDetached('hw') ? t('已发送到独立窗口')
      : (!allowed ? t('仅「硬件」布局可用')
        : (on ? t('取消并排，回到单栏') : t('并排显示原理图与 PCB')));
    btn.setAttribute('aria-label', btn.title);
  }
}

/**
 * 打开 / 关闭双栏。打开时两栏各挑一份文档：优先当前活动文档，其次上一次看过的同类文档，
 * 再退化到列表里的第一份。工程里缺原理图或缺 PCB 时对应栏空着（另一栏照常显示）。
 * 用户 2026-10-26：「切换工程，原理图会变成对应工程的原理图，但是PCB不变」——
 * 「上一次看过的」和「当前活动」都必须**属于当前硬件工程的列表**才作数，
 * 否则切工程后这里会把上一工程的板子又挑回来（hwLastPcb 就是这么把旧 PCB 留在栏里的）。
 */
async function toggleHwSplit(on = !state.hwSplit) {
  if (on && !hwSplitAllowed()) return;
  const k = getActiveProjectKicad() || {};
  const sheets = k.sheets || [];
  const pcbs = k.pcbs || [];
  if (!on) {
    /* 用户 2026-11-03：「关闭并排后，最终显示和选中的图以左边的图为准」——
       左栏＝主预览（原理图槽位），关掉前先把左栏那份记下来，关掉后显示与选中都回到它。 */
    const leftDoc = state.hwSlot.sheet || state.hwSlot.pcb || null;
    state.hwSplit = false;
    state.hwSlot = { sheet: null, pcb: null };
    const p2 = $('#hw-preview-2');
    if (p2) {
      p2.innerHTML = '';
      delete p2.dataset.docFile;
      delete p2.dataset.renderedFile;
      p2._zoom = null;
    }
    syncHwSplitHeads();
    renderHwLists();
    refreshHwLayers();
    // 独立窗口开着的话，两列 → 一列的变化也要推过去（否则那边还挂着第二张图）
    if (paneDetached('hw')) pushPaneContent('hw');
    if (leftDoc) await selectHwDoc(hwDocKind(leftDoc, leftDoc.kind), leftDoc);
    return;
  }
  const curSheet = state.activeHw && state.activeHw.kind === 'sheet' && hwDocInList(sheets, state.activeHw) ? { ...state.activeHw } : null;
  const curPcb = state.activeHw && state.activeHw.kind === 'pcb' && hwDocInList(pcbs, state.activeHw) ? { ...state.activeHw } : null;
  const pickSheet = curSheet || (hwDocInList(sheets, state.hwLastSheet) ? state.hwLastSheet : null) || sheets[0] || null;
  const pickPcb = curPcb || (hwDocInList(pcbs, state.hwLastPcb) ? state.hwLastPcb : null) || pcbs[0] || null;
  if (!pickSheet && !pickPcb) return; // 两边都没东西，开了也是空的
  state.hwSplit = true;
  state.hwSlot = { sheet: pickSheet, pcb: pickPcb };
  syncHwSplitHeads();
  renderHwLists();
  /* 用户 2026-11-03：「点击并排显示不应该从选中的某一种图变成另一种图」——
     两栏都要渲染（selectHwDoc 会把 activeHw 抢成最后跑的那份），渲染完把选中态
     放回进双栏前的那份；它已不在两栏里时才落到左栏。 */
  const keepActive = state.activeHw && hwDocInList([...sheets, ...pcbs], state.activeHw) ? { ...state.activeHw } : null;
  // 两栏各渲染一次（原理图走主预览，PCB 走第二栏）
  if (pickSheet) await selectHwDoc('sheet', pickSheet);
  if (pickPcb) await selectHwDoc('pcb', pickPcb);
  const pickList = [pickSheet, pickPcb].filter(Boolean);
  const back = (keepActive && hwDocInList(pickList, keepActive))
    ? keepActive
    : (state.hwSlot.sheet || state.hwSlot.pcb || null);
  if (back) {
    const bk = hwDocKind(back, back.kind);
    if (!state.activeHw || state.activeHw.file !== back.file) {
      state.activeHw = { ...back, kind: bk };
      renderHwLists();
    }
  }
  syncHwSplitHeads();
  refreshHwLayers();
}

/** 这份文档在不在这个列表里（按文件路径比，兜底按 id）——切工程后拿它挡掉上一工程的残留。 */
function hwDocInList(list, doc) {
  return !!doc && (list || []).some((d) => (d.file && doc.file ? d.file === doc.file : d.id === doc.id));
}

/** 切换工程 / 布局后校验双栏两栏的文档还在不在；不在就换一份或整块关掉。 */
function syncHwSplitSlots() {
  if (!state.hwSplit) return;
  const k = getActiveProjectKicad() || {};
  const sheets = k.sheets || [];
  const pcbs = k.pcbs || [];
  const inList = hwDocInList;
  const sheet = inList(sheets, state.hwSlot.sheet) ? state.hwSlot.sheet : sheets[0] || null;
  const pcb = inList(pcbs, state.hwSlot.pcb) ? state.hwSlot.pcb : pcbs[0] || null;
  const changed = (sheet && sheet !== state.hwSlot.sheet) || (pcb && pcb !== state.hwSlot.pcb);
  state.hwSlot = { sheet, pcb };
  if (!sheet && !pcb) {
    toggleHwSplit(false);
    return;
  }
  if (changed) toggleHwSplit(true);
  else syncHwSplitHeads();
}

/**
 * 离开「仅硬件」布局时按用户要求收尾：关掉双栏、**只保留原理图**、关闭 PCB 栏。
 * （原话：「如果在开启一边原理图一边PCB的显示模式时，点击切换到两栏则至保留原理图的显示，关闭PCB」）
 */
async function closeHwSplitKeepSheet() {
  if (!state.hwSplit) return;
  const sheet = state.hwSlot.sheet || (state.hwLastSheet || null);
  await toggleHwSplit(false);
  if (sheet) await selectHwDoc('sheet', sheet);
}

/* ========= 区域独立窗口：全屏 / 发送到第二屏幕（V5.1，用户 2026-09-29） =========
 * 原话：「添加软件和硬件区域全屏的功能，添加一个一键把软件区域/硬件区域发送到第二屏幕的功能……
 * 把软件/硬件变成全屏的独立于原 eproject 窗口的功能可以测试。如果把软件/硬件区域发送出去，
 * eproject 则不需要显示这个区域。允许同时发送软件和硬件。」
 *
 * 落地：⛶ = 以全屏开独立窗口；⇱ = 发送到第二屏幕（没有第二屏就同屏开一个独立窗口，
 * 界面里会写清楚）。发送出去后本地那一栏只留一条「已发送 / 收回」的占位，不再渲染内容
 * （软件的 iframe 会释放掉，code-server 支持多客户端所以独立窗口照常用；收回时重新连）。
 * 两个区域可以同时发出去；独立窗口被直接关掉时这里会自动恢复。
 */
function paneDetached(kind) {
  return !!(state.detached && state.detached[kind]);
}

/**
 * 用户 2026-09-29：「现在这个全屏按钮也会去找第二窗口，全屏只在当页全屏」。
 * 页内全屏 = 让这一栏铺满工作区（另一栏和分隔条收起），再点一次还原 ——
 * 不开独立窗口、不碰屏幕；用的是 .pane-max-hw / .pane-max-sw 这个一次性状态（不落设置）。
 * 用户 2026-10-26 追加：「全屏指的是，去掉EProject的外框，包括左侧导航栏、工程切换的栏和顶栏，
 * 硬件工作区完全占满整个屏幕」—— 于是再给 body 挂 pane-max-chrome，把顶栏 / 工程切换栏 /
 * 左侧导航栏 / 侧栏一起收掉（styles.css 里那组 display:none），这一栏占满整窗。
 */
function togglePaneMax(kind, on) {
  const split = $('#ws-split');
  if (!split) return false;
  const isHw = kind !== 'sw';
  const cls = isHw ? 'pane-max-hw' : 'pane-max-sw';
  const next = typeof on === 'boolean' ? on : !split.classList.contains(cls);
  split.classList.toggle('pane-max-hw', next && isHw);
  split.classList.toggle('pane-max-sw', next && !isHw);
  document.body.classList.toggle('pane-max-chrome', next);
  syncPaneMaxButtons();
  // 铺满后尺寸变了：让预览重新适配一次（没被用户手动缩放过的那些）
  if (isHw) {
    for (const host of [$('#hw-preview'), $('#hw-preview-2')]) {
      if (host && host._zoom && !host._zoom.touched) fitPreviewContain(host);
    }
  }
  return next;
}

/** ⛶ 的文案/状态跟着页内全屏状态走；独立窗口开着时本地这个按钮没有意义 → 隐藏。 */
function syncPaneMaxButtons() {
  const split = $('#ws-split');
  const pairs = [
    ['hw', $('#btn-hw-fullscreen'), '硬件区'],
    ['sw', $('#btn-sw-fullscreen'), '软件区'],
  ];
  for (const [kind, btn, label] of pairs) {
    if (!btn) continue;
    const detached = paneDetached(kind);
    btn.classList.toggle('hidden', detached);
    const on = !!split && split.classList.contains(kind === 'hw' ? 'pane-max-hw' : 'pane-max-sw');
    btn.classList.toggle('active', on);
    const text = on ? t('退出全屏') : (kind === 'hw' ? t('硬件区全屏') : t('软件区全屏'));
    btn.title = detached ? t('已发送到独立窗口') : text;
    btn.setAttribute('aria-label', btn.title);
  }
}

/** 独立窗口要显示的内容：硬件 = SVG 文本；软件 = code-server 的 URL。 */
async function paneContentFor(kind) {
  if (kind === 'sw') {
    try {
      await ensureVscodiumForActiveSw();
    } catch {
      /* 起不来就让独立窗口显示「还没启动」 */
    }
    return { url: state.vscodium.baseUrl || '', name: (getActiveSw() || {}).name || '' };
  }
  const docs = hwShownDocs();
  // 2026-12-12 用户：「只用显示工程名称」——独立窗口标题取硬件工程名（KiCad 工程文件名），
  // 不再拼“硬件 · <当前图纸名>”。
  const hwEntry = getActiveHw() || {};
  const projectName = hwEntry.projectFile
    ? basename(hwEntry.projectFile).replace(/\.[^.]+$/, '')
    : (hwEntry.name || '');
  // 用户 2026-09-29：独立窗口里现在是**整个硬件区**（左栏一起搬过去了），所以显示的就该是
  // 当前活动文档 —— 而不是像上一版那样固定优先挑 PCB（那时发过去只能看板子）。
  const doc = (state.activeHw && state.activeHw.file ? state.activeHw : null)
    || docs.find((d) => d && d.file)
    // 兜底那份也必须属于当前硬件工程（2026-10-26 切工程残留问题的同一类）
    || (hwDocInList([...((getActiveProjectKicad() || {}).sheets || []), ...((getActiveProjectKicad() || {}).pcbs || [])], state.hwLastPcb) ? state.hwLastPcb : null)
    || null;
  if (!doc) return { name: '', projectName, svg: '', rail: paneRailHtml(), layersOn: hwLayersPanelOn() };
  const exportOne = async (d, hint) => {
    const k = hwDocKind(d, hint);
    let entry = hwSvgCache.get(d.file);
    if (!entry) {
      try {
        entry = await eproject.kicad.exportSvg(d.file, k === 'sheet' ? 'sch' : 'pcb');
        if (entry && typeof entry.svg === 'string') entry.svg = stripSvgExportTitle(entry.svg);
        hwSvgCache.set(d.file, entry);
      } catch {
        entry = null;
      }
    }
    return (entry && entry.ok && entry.svg) || '';
  };
  const payload = {
    svg: await exportOne(doc, doc.kind),
    name: doc.name || basename(doc.file),
    projectName,
    docFile: doc.file,
    rail: paneRailHtml(),
    // 独立窗口顶栏上那个「并排」图标要照出当前状态（用户 2026-09-29）
    split: !!state.hwSplit,
    allowSplit: hwSplitAllowed(),
    // 图层设置按钮的可用态跟着主窗口走（2026-11-29 ②）
    layersOn: hwLayersPanelOn(),
  };
  // 页内开着「原理图 ｜ PCB」双栏时，独立窗口也铺两列（各带自己的缩放/平移）
  if (state.hwSplit) {
    const second = docs.find((d) => d && d.file && d.file !== doc.file) || null;
    if (second) {
      payload.svg2 = await exportOne(second, second.kind);
      payload.docFile2 = second.file;
      payload.name2 = second.name || basename(second.file);
    }
  }
  return payload;
}

/** 一份硬件文档是原理图还是 PCB：条目本身可能没有/带着不靠谱的 kind 字段，
 *  这时按「它出现在项目扫描的哪张列表里」判断，最后才退回 hint。 */
function hwDocKind(doc, hint) {
  if (doc && doc.kind === 'ibom') return 'ibom';
  if (hint === 'ibom') return 'ibom';
  if (doc && (doc.kind === 'sheet' || doc.kind === 'pcb')) return doc.kind;
  const k = getActiveProjectKicad() || {};
  if (doc && doc.file) {
    if ((k.sheets || []).some((s) => s && s.file === doc.file)) return 'sheet';
    if ((k.pcbs || []).some((p) => p && p.file === doc.file)) return 'pcb';
  }
  return hint === 'pcb' ? 'pcb' : 'sheet';
}

/** 硬件区左栏（原理图/PCB 列表、双栏开关、图层开关、AI 解析）的 HTML 快照。
 *  用户 2026-09-29：「把硬件区域发送到第二屏幕需要保持现在在 eproject 中的全部功能」——
 *  独立窗口不只画图，它把这一栏原样搬过去（同一套 CSS、同一份 DOM 结构），
 *  里面的点击/勾选再回主窗口执行，所以发出去之后功能一个不少。 */
function paneRailHtml() {
  const side = $('#pane-hw .hw-side');
  if (!side) return '';
  // 快照归一（2026-11-29）：图层浮窗带「收起」状态过去（独立窗口里由它自己的按钮弹），
  // 渐隐遮罩的滚动透明度不带过去（独立窗口没有那套滚动监听，留着会卡在半透明）。
  const clone = side.cloneNode(true);
  clone.querySelectorAll('#hw-layers-float').forEach((f) => f.classList.add('hidden'));
  clone.querySelectorAll('.hw-fade').forEach((f) => { f.style.opacity = ''; });
  return clone.innerHTML;
}

/* 用户 2026-12-12：硬件区导航栏可拖宽。默认 150px（与原来一致）；范围 120–260。
 * 收起功能已按用户当天后续要求删除（只保留拖宽）；拖柄是 .pane-body 里的绝对定位细条。 */
const HW_SIDE_W_KEY = 'ep-hw-side-w';
const HW_SIDE_MIN = 120;
const HW_SIDE_MAX = 260;
const HW_SIDE_DEF = 150;

function hwSideEls() {
  const pane = $('#pane-hw');
  const body = pane && pane.querySelector('.pane-body');
  return { pane, body, side: body && body.querySelector('.hw-side'), grip: $('#hw-side-resizer') };
}

function hwSideApplyWidth(w) {
  const { body, side } = hwSideEls();
  if (!body || !side) return null;
  const width = Math.min(HW_SIDE_MAX, Math.max(HW_SIDE_MIN, Math.round(Number(w) || HW_SIDE_DEF)));
  body.style.setProperty('--hw-side-w', width + 'px');
  side.style.width = width + 'px';
  side.style.flex = `0 0 ${width}px`;
  return width;
}

function wireHwSide() {
  const { body, grip } = hwSideEls();
  if (!body) return;
  // 老版本留下的收起态清掉（功能已删）
  body.classList.remove('hw-side-collapsed');
  try { localStorage.removeItem('ep-hw-side-collapsed'); } catch { /* ignore */ }
  let w = HW_SIDE_DEF;
  try {
    const v = parseFloat(localStorage.getItem(HW_SIDE_W_KEY) || '');
    if (Number.isFinite(v)) w = v;
  } catch { /* ignore */ }
  w = hwSideApplyWidth(w) || HW_SIDE_DEF;
  if (grip && !grip.dataset.wired) {
    grip.dataset.wired = '1';
    const persist = () => { try { localStorage.setItem(HW_SIDE_W_KEY, String(w)); } catch { /* ignore */ } };
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      try { grip.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      document.body.classList.add('hw-side-resizing');
      const move = (ev) => {
        const left = body.getBoundingClientRect().left;
        w = hwSideApplyWidth(ev.clientX - left) || w;
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.body.classList.remove('hw-side-resizing');
        persist();
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
    // 双击恢复默认宽度
    grip.addEventListener('dblclick', () => {
      w = hwSideApplyWidth(HW_SIDE_DEF) || HW_SIDE_DEF;
      persist();
    });
  }
}

/** 往独立窗口推一次当前内容（换图 / 图层改动 / 收回后重开都要推）。 */
async function pushPaneContent(kind) {
  if (!paneDetached(kind)) return;
  const content = await paneContentFor(kind);
  eproject.pane.push(kind, content);
}

function applyDetachedUi() {
  for (const kind of ['hw', 'sw']) {
    const pane = $(kind === 'hw' ? '#pane-hw' : '#pane-sw');
    const note = $(kind === 'hw' ? '#pane-hw-detached' : '#pane-sw-detached');
    const on = paneDetached(kind);
    if (pane) pane.classList.toggle('pane-detached', on);
    if (note) note.classList.toggle('hidden', !on);
    // 2026-12-12：占位区只留标题；关闭独立窗口即收回（不再放「收回」按钮）
  }
  // 硬件区在独立窗口时，主工作区只能是「软件」布局（用户 2026-12-12：没有双栏和硬件）
  if (paneDetached('hw')) state.layoutMode = 2;
  // 软件区发送出去后释放本地 iframe（code-server 多客户端；收回时再连回来）
  if (paneDetached('sw')) {
    const frame = $('#vscode-web-frame');
    if (frame && frame.getAttribute('src') !== 'about:blank') frame.setAttribute('src', 'about:blank');
    state.vscodium = { running: false, baseUrl: state.vscodium.baseUrl, root: state.vscodium.root };
  }
  // 硬件区发送出去后把本地这份图纸真删掉：不只藏起来 —— 一块 4.5MB / 2.8 万节点的板子
  // 留在 DOM 里照样占内存和合成层（这正是用户同一天要求「降低性能开销」的那张图）。
  if (paneDetached('hw')) {
    for (const host of [$('#hw-preview'), $('#hw-preview-2')]) {
      if (!host) continue;
      host.innerHTML = '';
      delete host.dataset.docFile;
      delete host.dataset.renderedFile;
      host._zoom = null;
    }
  }
  // ⛶（页内全屏）在「这一栏已经发出去」时没有意义 → 顺带把它藏起来/刷文案
  syncPaneMaxButtons();
  // 顶栏上那个「并排」图标同理：发出去之后由独立窗口的顶栏管（那里也有一份），本地这份藏起来
  syncHwSplitHeads();
}

/**
 * 独立窗口里的操作 → 回主窗口执行（用户 2026-09-29：「发送到第二屏幕需要保持现在在 eproject
 * 中的全部功能」）。独立窗口只负责显示与转发，真正的状态和业务全在这里跑，跑完照旧 push 一份回去。
 */
async function handlePaneAction(kind, action = {}) {
  if (!paneDetached(kind)) return;
  if (kind !== 'hw') return;
  const a = action.a;
  if (a === 'doc') {
    if (a.type === 'ibom') {
      const pcb = ((getActiveProjectKicad() || {}).pcbs || []).find((d) => (d.file || '') === (action.file || '')) || null;
      if (pcb) await ibomOpen(pcb);
      return;
    }
    const list = a.type === 'pcb' ? (getActiveProjectKicad() || {}).pcbs || [] : (getActiveProjectKicad() || {}).sheets || [];
    const doc = list.find((d) => (d.file || '') === (action.file || '')) || null;
    if (doc) await selectHwDoc(a.type, doc);
    return;
  }
  if (a === 'layer') {
    const set = new Set(hwLayerState.visible);
    if (action.on) set.add(action.name);
    else set.delete(action.name);
    // 按板子自己的层序还原（--layers 的先后会影响叠放）
    hwLayerState.visible = hwLayerState.layers.map((l) => l.name).filter((n) => set.has(n));
    await applyHwLayerChange();
    return;
  }
  // 其余都是「等价于点主窗口里那个按钮」：按钮自己的处理里已经会 push，这里不重复推
  const btn = {
    layersAll: '#btn-hw-layers-all',
    layersCu: '#btn-hw-layers-cu',
    layersReset: '#btn-hw-layers-reset',
    split: '#btn-hw-split',
    addSheet: '#btn-add-sheet',
    addPcb: '#btn-add-pcb',
    aiParse: '#btn-ai-parse',
    aiParseResult: '#btn-ai-parse-result',
    aiParseSet: '#btn-ai-parse-set',
  }[a];
  if (!btn) return;
  $(btn)?.click();
  // 双栏开关是直接切布局，按钮处理里不一定 push → 这里补一次，保证独立窗口立刻跟上
  if (a === 'split') await pushPaneContent('hw');
}

/** ⛶ / ⇱：打开某一栏的独立窗口；已经开着就只推一次内容。 */
async function detachPane(kind, { fullscreen = false } = {}) {
  // 发送出去了，本地的页内全屏状态就撤掉（收回时是普通并排，不会莫名其妙还是铺满）
  togglePaneMax(kind, false);
  const content = await paneContentFor(kind);
  const r = await eproject.pane.open(kind, { fullscreen, content });
  if (!r || !r.ok) {
    toast((r && r.error) || t('打不开独立窗口'), 'err');
    return false;
  }
  state.detached[kind] = { fullscreen: !!r.fullscreen, secondScreen: r.secondScreen, prevLayout: state.layoutMode };
  applyDetachedUi();
  // 用户 2026-12-12：发送出去后主工作区自动切到「软件」，且只有软件；
  // 关闭独立窗口时再恢复发送前的布局（双栏/硬件）。
  if (kind === 'hw') state.layoutMode = 2;
  applyLayout();
  eproject.pane.push(kind, content); // 页面刚加载好时先给一份（它也会自己来取）
  return true;
}

/** 收回：关掉独立窗口并恢复本地那一栏。 */
async function reclaimPane(kind, { restore = true } = {}) {
  if (!paneDetached(kind)) return;
  const prevLayout = state.detached[kind] && state.detached[kind].prevLayout;
  await eproject.pane.close(kind);
  state.detached[kind] = null;
  applyDetachedUi();
  // 关闭独立硬件窗口 → 恢复发送前的布局（双栏/硬件），布局按钮重新可选
  if (kind === 'hw') {
    state.layoutMode = prevLayout === 1 ? 1 : 0;
    applyLayout();
  }
  if (!restore) return;
  if (kind === 'sw') {
    // 本地 iframe 之前被释放了 → 重新连上 code-server
    try {
      await ensureVscodiumForActiveSw({ force: true, root: (getActiveSw() || {}).rootDir || '' });
    } catch (err) {
      toast(String((err && err.message) || err), 'err');
    }
  } else if (state.activeHw) {
    const doc = { ...state.activeHw };
    if (state.hwSplit) {
      if (state.hwSlot.sheet) await selectHwDoc('sheet', state.hwSlot.sheet);
      if (state.hwSlot.pcb) await selectHwDoc('pcb', state.hwSlot.pcb);
    } else {
      await selectHwDoc(doc.kind, doc);
    }
  }
}


/** Draggable / resizable floating window for schematic or PCB. */
function openFloatViewer(kind, doc, svgHtml) {
  const box = $('#float-viewer');
  const title = $('#float-title');
  const body = $('#float-body');
  title.textContent = `${kind === 'sheet' ? t('原理图') : 'PCB'} · ${basename(doc.file) || doc.name}`;
  box.classList.remove('hidden');
  box.style.zIndex = '90';
  // 浮窗在看哪份图纸（PCB 图层开关改动时要把它一起换掉；点击跳转也靠它避让）
  state.floatDoc = { kind, file: doc.file || '', name: doc.name || '' };
  setupZoomablePreview(body, svgHtml || '');
  body.querySelector('#btn-fs-preview')?.remove();
  requestAnimationFrame(() => fitPreviewContain(body));
  // do NOT clear #hw-preview — main pane and float show drawings at the same time
  const aiBtn = $('#float-ai');
  if (aiBtn) aiBtn.onclick = () => aiAskAboutDrawing(kind, doc.file || '');
  makeFloatDraggable(box);
}

/**
 * 浮动图纸窗口的「AI 分析」：把当前原理图/PCB 交给侧栏 agent。
 * 内置技能 kicad-sch-pcb 就是读 `.kicad_sch` / `.kicad_pcb` 文本的，这里只把提示词
 * **预填**进 AI 输入框（不自动发送），用户可以再补一句再加回车。
 */
function aiAskAboutDrawing(kind, file) {
  const label = kind === 'sheet' ? '原理图' : 'PCB';
  const target = file ? `${label}：${file}` : `当前${label}`;
  switchActivity('ai');
  const input = aiEls().input;
  if (!input) return;
  input.value = `用 kicad-sch-pcb 技能分析这份${target}`;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

function closeFloatViewer() {
  $('#float-viewer').classList.add('hidden');
  $('#float-body').innerHTML = '';
  state.floatDoc = null;
}

function makeFloatDraggable(box) {
  const header = box.querySelector('.float-header');
  if (!header || header.dataset.dragWired === '1') return;
  header.dataset.dragWired = '1';
  let ox = 0;
  let oy = 0;
  // 指针捕获（而不是 window mousemove）：浮窗常被拖到内嵌 VSCodium 的 iframe 上方，
  // 一旦指针进入那个文档，父窗口就收不到 move/up，浮窗会「粘住」跟不动。
  bindPointerDrag(header, {
    cursor: 'move',
    canStart: (e) => !(e.target.closest && e.target.closest('.float-actions')),
    onStart: (e) => {
      const rect = box.getBoundingClientRect();
      ox = e.clientX - rect.left;
      oy = e.clientY - rect.top;
      box.style.zIndex = '95';
    },
    onMove: (e) => {
      let x = e.clientX - ox;
      let y = e.clientY - oy;
      x = Math.min(window.innerWidth - 40, Math.max(0, x));
      y = Math.min(window.innerHeight - 36, Math.max(0, y));
      box.style.left = x + 'px';
      box.style.top = y + 'px';
    },
  });
}

/* ---- HW project modal ---- */

function openHwProjectModal() {
  const p = getSelected();
  const k = getActiveProjectKicad();
  const projName = k?.projectFile
    ? basename(k.projectFile)
    : basename(k?.rootDir || '') || p?.name || t('未关联');
  $('#hw-modal-title').textContent = t('硬件工程【{name}】', { name: projName });
  $('#hw-modal').classList.remove('hidden');

  const sheets = k?.sheets || [];
  const pcbs = k?.pcbs || [];
  const fill = (ul, arr, kind) => {
    ul.innerHTML = '';
    if (!arr.length) {
      ul.innerHTML = `<li class="dim">${t('无')}</li>`;
      return;
    }
    for (const doc of arr) {
      const li = document.createElement('li');
      li.textContent = doc.name;
      li.title = doc.file;
      li.addEventListener('click', () => {
        selectHwDoc(kind, doc);
        closeHwProjectModal();
      });
      ul.appendChild(li);
    }
  };
  fill($('#hw-modal-sheets'), sheets, 'sheet');
  fill($('#hw-modal-pcbs'), pcbs, 'pcb');

  const proUl = $('#hw-modal-pro');
  proUl.innerHTML = '';
  if (k?.projectFile) {
    const li = document.createElement('li');
    li.textContent = basename(k.projectFile);
    li.title = k.projectFile;
    li.addEventListener('click', () => {
      closeHwProjectModal();
      eproject.launch.reveal(k.projectFile).then(report);
    });
    proUl.appendChild(li);
  } else {
    proUl.innerHTML = `<li class="dim">${t('无')}</li>`;
  }

  // file tree of kicad root
  const treeUl = $('#hw-modal-tree');
  treeUl.innerHTML = `<li class="dim">${t('读取中…')}</li>`;
  const root = k?.rootDir || (k?.projectFile ? dirname(k.projectFile) : '');
  if (!root) {
    treeUl.innerHTML = `<li class="dim">${t('未设置硬件目录')}</li>`;
    return;
  }
  eproject.fs.readTree(root).then((r) => {
    if (!r.ok) {
      treeUl.innerHTML = `<li class="dim">${r.message || t('读取失败')}</li>`;
      return;
    }
    // show kicad-relevant files + dirs
    const nodes = r.nodes;
    buildTreeDom(treeUl, nodes, {
      onFile: (path) => {
        const ext = path.split('.').pop()?.toLowerCase() || '';
        if (ext === 'sch' || path.toLowerCase().endsWith('.kicad_sch')) {
          const doc = sheets.find((s) => s.file.toLowerCase() === path.toLowerCase()) || {
            id: uid('sheet'),
            name: basename(path).replace(/\.[^.]+$/, ''),
            file: path,
          };
          selectHwDoc('sheet', doc);
          closeHwProjectModal();
        } else if (ext === 'pcb' || path.toLowerCase().endsWith('.kicad_pcb')) {
          const doc = pcbs.find((s) => s.file.toLowerCase() === path.toLowerCase()) || {
            id: uid('pcb'),
            name: basename(path).replace(/\.[^.]+$/, ''),
            file: path,
          };
          selectHwDoc('pcb', doc);
          closeHwProjectModal();
        } else if (path.toLowerCase().endsWith('.kicad_pro')) {
          closeHwProjectModal();
          eproject.launch.reveal(path).then(report);
        }
      },
    });
  });

  $('#btn-hw-modal-reveal').onclick = () => {
    const target = k?.projectFile || root;
    eproject.launch.reveal(target).then(report);
  };
}

function closeHwProjectModal() {
  $('#hw-modal').classList.add('hidden');
}

async function addHwDoc(kind) {
  const h = getActiveHw();
  if (!h) return toast(t('请先选择项目'), 'err');
  const filters =
    kind === 'sheet'
      ? [{ name: t('KiCad 原理图'), extensions: ['kicad_sch', 'sch'] }]
      : [{ name: 'KiCad PCB', extensions: ['kicad_pcb'] }];
  const file = await eproject.dialog.pickFile({ title: kind === 'sheet' ? t('添加原理图') : t('添加 PCB'), filters });
  if (!file) return;
  const p = getSelected();
  const key = kind === 'sheet' ? 'sheets' : 'pcbs';
  const list = [...(h[key] || [])];
  if (list.some((x) => x.file === file)) return toast(t('已存在该文档'), 'err');
  list.push({ id: uid(kind), name: basename(file).replace(/\.[^.]+$/, ''), file });
  const hardware = (p.hardware || []).map((x) => (x.id === h.id ? { ...x, [key]: list } : x));
  await eproject.store.updateProject(p.id, { hardware });
  await reloadProjects();
  const doc = list[list.length - 1];
  selectHwDoc(kind, doc);
  // 用户 2026-12-18 第 3 条：只要导入 PCB 就立即转 iBOM
  if (kind === 'pcb') ibomEnsure(doc.file, { force: true }).catch(() => {});
}

async function addSoftwareProject() {
  const p = getSelected();
  if (!p) return toast(t('请先选择项目'), 'err');
  const rootDir = await eproject.dialog.pickDir({ title: t('选择软件工程目录') });
  if (!rootDir) return;
  const list = [...(p.software || [])];
  // 同一个目录不要重复入库：直接切换过去，避免下拉里堆一串同名条目
  const norm = (s) => String(s || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  const dup = list.find((s) => norm(s.rootDir) === norm(rootDir));
  if (dup) {
    state.activeSwId = dup.id;
    renderWorkspaceChrome();
    await ensureVscodiumForActiveSw();
    await loadFileTree();
    toast(t('该目录已在软件列表中，已切换过去'), 'ok');
    return;
  }
  list.push({
    id: uid('sw'),
    name: folderLeaf(rootDir, basename(rootDir)), // 与表单同口径：名字 = 目录最下级
    rootDir,
    version: '',
    ide: '',
    entry: '',
    toolchain: '',
    repo: '',
    note: '',
  });
  await eproject.store.updateProject(p.id, { software: list });
  await reloadProjects();
  state.activeSwId = list[list.length - 1].id;
  renderWorkspaceChrome();
  await ensureVscodiumForActiveSw();
  await loadFileTree();
}

/** 工作区「新建工程」（用户 2026-12-18 第 8 条）：弹窗输入文件夹名称 → 建空白软件工程目录并加入当前项目 → 软件区打开它。 */
async function newBlankSoftwareProject() {
  const p = getSelected();
  if (!p) return toast(t('请先选择项目'), 'err');
  const name = await uiPrompt({
    title: t('新建工程'),
    label: t('工程名称（文件夹名称）'),
    placeholder: t('文件夹名称'),
    confirm: t('创建'),
  });
  if (!name) return;
  if (/[<>:"/\\|?*]/.test(name) || name === '.' || name === '..' || /[. ]$/.test(name)) {
    return toast(t('工程名称不能包含 \\ / : * ? " < > |'), 'err');
  }
  // 用户 2026-12-18：创建前让用户选择存放路径（父目录），不再默认写到 C 盘文档目录
  const baseDir = await eproject.dialog.pickDir({ title: t('选择新建工程存放位置') });
  if (!baseDir) return;
  const r = await eproject.workspace.createSoftwareDir({ baseDir, name }).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  if (!r || !r.ok) {
    if (r && r.invalid) return toast(t('工程名称不能包含 \\ / : * ? " < > |'), 'err');
    if (r && r.invalidBase) return toast(t('请选择有效的存放目录'), 'err');
    if (r && r.exists) return toast(t('文件夹已存在：{path}', { path: r.dir }), 'err');
    return toast(t('新建工程失败：{msg}', { msg: (r && r.error) || 'error' }), 'err');
  }
  const hadSw = hasActiveSoftwareProject();
  const sw = {
    id: uid('sw'),
    name: folderLeaf(r.dir, basename(r.dir)),
    rootDir: r.dir,
    version: '',
    ide: '',
    entry: '',
    toolchain: '',
    repo: '',
    note: '',
    extensions: [],
  };
  const list = [...(p.software || []), sw];
  try {
    await eproject.store.updateProject(p.id, { software: list });
    await reloadProjects();
  } catch (err) {
    return toast(t('新建工程失败：{msg}', { msg: String((err && err.message) || err) }), 'err');
  }
  state.activeSwId = sw.id;
  if (!hadSw && state.layoutMode === 1) state.layoutMode = 0; // 原来只有硬件 → 切回双栏，让软件区显示出来
  renderWorkspaceChrome();
  await ensureVscodiumForActiveSw();
  await loadFileTree();
  aiSyncProjectWorkspace({ sync: true }).catch(() => {});
  toast(t('已创建工程：{name}', { name: sw.name }), 'ok');
}

/**
 * 工作区「＋硬件」：选一个硬件目录 → 扫描 KiCad 工程/图纸 → 作为一个新的硬件工程
 * 挂到当前项目上（与「＋软件」同形）。同目录/同工程文件不重复入库，直接切过去。
 */
async function addHardwareProject() {
  const p = getSelected();
  if (!p) return toast(t('请先选择项目'), 'err');
  const dir = await eproject.dialog.pickDir({ title: t('选择硬件工程目录') });
  if (!dir) return;
  const result = await eproject.kicad.scanDir(dir);
  if (!result.ok) return toast(result.message || t('扫描失败'), 'err');
  const projectFile = result.projectFile || '';
  let sheets = result.sheets || [];
  let pcbs = result.pcbs || [];
  if (projectFile) {
    const info = await eproject.kicad.inspectProject(projectFile);
    if (info.ok) {
      sheets = info.sheets || sheets;
      pcbs = info.pcbs || pcbs;
    }
  }
  if (!projectFile && !sheets.length && !pcbs.length) {
    return toast(t('该目录下没有 KiCad 工程或图纸'), 'err');
  }
  const norm = (s) => String(s || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  const same = (h) =>
    norm(h.rootDir) === norm(dir) || (projectFile && norm(h.projectFile) === norm(projectFile));
  const list = [...(p.hardware || [])];
  const dup = list.find(same);
  if (dup) {
    state.activeHwId = dup.id;
    renderHwSelect();
    renderHwLists();
    toast(t('该硬件工程已在列表中，已切换过去'), 'ok');
    return;
  }
  // 名字 = 目录最下级（用户 2026-09-29 的统一口径），取不到时退回工程文件名
  const name =
    folderLeaf(dir, basename(projectFile).replace(/\.[^.]+$/, '')) ||
    t('硬件工程{n}', { n: list.length + 1 });
  list.push({ id: uid('hw'), name, projectFile, rootDir: dir, sheets, pcbs });
  await eproject.store.updateProject(p.id, { hardware: list });
  await reloadProjects();
  const fresh = getSelected()?.hardware || [];
  const added = fresh.find(same) || fresh[fresh.length - 1];
  state.activeHwId = added?.id || null;
  renderHwSelect();
  renderHwLists();
  if (added?.sheets?.[0]) await selectHwDoc('sheet', added.sheets[0]);
  else if (added?.pcbs?.[0]) await selectHwDoc('pcb', added.pcbs[0]);
  for (const pcb of (added?.pcbs || [])) ibomEnsure(pcb.file, { force: true }).catch(() => {});
  await warmHwCache().catch(() => {});
}

function renderSoftwareSelect() {
  const p = getSelected();
  const sel = $('#sw-select');
  sel.innerHTML = '';
  const list = p?.software || [];
  if (!list.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = t('（无软件工程）');
    sel.appendChild(opt);
    state.activeSwId = null;
    fselSync(sel);
    return;
  }
  for (const s of list) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    sel.appendChild(opt);
  }
  if (!list.some((s) => s.id === state.activeSwId)) state.activeSwId = list[0].id;
  sel.value = state.activeSwId;
  syncSelectTitle(sel);
  fselSync(sel);
}

/* ================= project form / dashboard ================= */

function filteredProjects() {
  const q = state.search.trim().toLowerCase();
  return state.projects.filter((p) => {
    if (state.statusFilter !== 'all' && p.status !== state.statusFilter) return false;
    if (!q) return true;
    const hay = [
      p.name, p.code, p.mcu, (p.tags || []).join(' '), p.note, p.remark,
      ...(p.hardware || []).map((h) => h.name + h.projectFile + h.rootDir),
      ...(p.hardware || []).flatMap((h) => (h.sheets || []).map((s) => s.file + s.name)),
      ...(p.hardware || []).flatMap((h) => (h.pcbs || []).map((s) => s.file + s.name)),
      ...(p.software || []).map((s) => s.name + s.rootDir + s.entry),
    ].join(' ').toLowerCase();
    return hay.includes(q);
  });
}

/* ---------- 项目排序与置顶（2026-11-19 用户） ----------
 * 规则：置顶不参与排序、永远排最前（置顶组内保持原顺序）；取消置顶 → 排非置顶区第一个；
 * 新建项目默认排第一个（store.createProject 本来就是 unshift）。排序＝列表里拖动。 */
const PIN_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z"/></svg>';
let projDragId = null;

async function togglePin(id) {
  const p = state.projects.find((x) => x.id === id);
  if (!p) return;
  const pinned = !p.pinned;
  await eproject.store.updateProject(id, { pinned });
  const rest = state.projects.filter((x) => x.id !== id);
  const pinnedList = rest.filter((x) => x.pinned);
  const normalList = rest.filter((x) => !x.pinned);
  // 置顶 → 排置顶区尾；取消置顶 → 排非置顶区第一个（用户 2026-11-19）；两者同式
  const order = [...pinnedList, p, ...normalList];
  await eproject.store.setOrder(order.map((x) => x.id));
  await reloadProjects();
}

async function reorderProjects(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return;
  const all = state.projects.slice();
  const fromIdx = all.findIndex((x) => x.id === fromId);
  if (fromIdx < 0) return;
  const [from] = all.splice(fromIdx, 1);
  const to = all.find((x) => x.id === toId);
  if (!to) return;
  let insertAt;
  if (!!from.pinned === !!to.pinned) {
    // 同组：插到目标前面（组内排序）
    insertAt = all.findIndex((x) => x.id === toId);
  } else {
    // 跨组只动自己组的头/尾（置顶不参与普通排序）
    insertAt = from.pinned ? all.filter((x) => x.pinned).length : all.findIndex((x) => !x.pinned);
    if (insertAt < 0) insertAt = all.length;
  }
  all.splice(insertAt, 0, from);
  await eproject.store.setOrder(all.map((x) => x.id));
  await reloadProjects();
}

/** 项目是否被另一个 EProject 窗口/进程占用。 */
function projectLockedByOther(id) {
  const lock = state.projectLocks && state.projectLocks[id];
  return Boolean(lock && !lock.mine);
}

/**
 * 刷新跨窗口项目锁。主进程把锁文件映射成 {id:{ownerId,mine}}；
 * 每 1.2s 拉一次，让「另一个 EProject 打开项目」在 1 秒左右变成灰色。
 */
async function refreshProjectLocks({ rerender = true } = {}) {
  if (!eproject.projectLocks) return;
  const next = await eproject.projectLocks.list().catch(() => ({}));
  const before = JSON.stringify(state.projectLocks || {});
  const after = JSON.stringify(next || {});
  state.projectLocks = next || {};
  if (before !== after && rerender) renderProjectList();
  return state.projectLocks;
}

function renderProjectList() {
  const list = $('#project-list');
  const items = filteredProjects();
  list.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:16px 12px;color:#858585;font-size:12px;';
    empty.textContent = state.projects.length ? t('没有匹配的项目。') : t('暂无项目。点击 ＋ 新建。');
    list.appendChild(empty);
  }
  // 置顶排最前（2026-11-19 用户）：置顶组在上、组内保持原顺序；sort 稳定，非置顶不动
  items.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  for (const p of items) {
    const el = document.createElement('div');
    const locked = projectLockedByOther(p.id);
    el.className = 'project-item' + (p.id === state.selectedId ? ' active' : '') + (locked ? ' locked' : '');
    el.dataset.locked = locked ? '1' : '';
    if (locked) el.title = t('该项目已在其他 EProject 中打开');
    el.innerHTML = `
      <div class="pi-name"></div>
      <div class="pi-sub">
        <span class="tag-mini pi-ver"></span>
        <span class="tag-mini pi-status"></span>
        <span class="tag-mini">${p.mcu || t('无芯片')}</span>
        <span class="pi-tags"></span>
        <button type="button" class="tag-mini pi-more"></button>
      </div>`;
    el.querySelector('.pi-name').textContent = p.name || t('未命名');
    // 版本号（p.code）放最左侧，是用户数据 → textContent，不拼 innerHTML；没填就不占位
    const verChip = el.querySelector('.pi-ver');
    const ver = String(p.code ?? '').trim();
    if (ver) verChip.textContent = ver;
    else verChip.remove();
    el.querySelector('.pi-status').textContent = statusLabel(p.status);
    // 标签（p.tags）在项目栏要看得见：插在 MCU chip 之后。用 textContent 落文本，
    // 标签是用户输入，不能拼进 innerHTML。
    const tagHost = el.querySelector('.pi-tags');
    for (const tag of p.tags || []) {
      const chip = document.createElement('span');
      chip.className = 'tag-mini pi-tag';
      chip.textContent = tag;
      tagHost.appendChild(chip);
    }
    // 置顶按钮 + 拖动排序（2026-11-19 用户）：hover 才显；置顶后永远排最前
    // 被其他 EProject 打开的项目不允许拖动/点击打开；置顶按钮也收起，避免误操作。
    el.draggable = !locked;
    el.dataset.id = p.id;
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'pi-pin' + (p.pinned ? ' on' : '');
    pin.title = p.pinned ? t('取消置顶') : t('置顶');
    pin.innerHTML = PIN_SVG;
    if (locked) pin.style.display = 'none';
    pin.addEventListener('click', (ev) => {
      ev.stopPropagation();   // 别顺带选中这条项目
      togglePin(p.id);
    });
    el.appendChild(pin);
    el.addEventListener('dragstart', (ev) => {
      projDragId = p.id;
      ev.dataTransfer.effectAllowed = 'move';
      try { ev.dataTransfer.setData('text/plain', p.id); } catch { /* 兼容兜底 */ }
    });
    el.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      el.classList.add('drop-on');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-on'));
    el.addEventListener('drop', (ev) => {
      ev.preventDefault();
      el.classList.remove('drop-on');
      reorderProjects(projDragId, p.id);
      projDragId = null;
    });
    el.addEventListener('dragend', () => {
      projDragId = null;
      list.querySelectorAll('.project-item.drop-on').forEach((x) => x.classList.remove('drop-on'));
    });
    const moreBtn = el.querySelector('.pi-more');
    moreBtn.addEventListener('click', (ev) => {
      ev.stopPropagation(); // 别顺手把项目也选中了
      if (state.piTagExpand.has(p.id)) state.piTagExpand.delete(p.id);
      else state.piTagExpand.add(p.id);
      renderProjectList();
    });
    el.addEventListener('click', () => {
      if (locked) {
        toast(t('该项目已在其他 EProject 中打开'), 'err');
        return;
      }
      selectProject(p.id);
    });
    list.appendChild(el);
    // 必须挂到文档后再量宽度
    fitProjectRow(el, p, moreBtn);
  }
  // 用户 2026-09-28：这里就写项目总数（原来写 `已筛/总数` 这种 `1 / 1`），i18n 键 `{n} 个项目` 早就在字典里。
  $('#project-count').textContent = t('{n} 个项目', { n: state.projects.length });
}


/* ---- 左侧栏全局内容搜索：原理图 / PCB / 软件文本（一次查询三区同时命中） ---- */
let gsearchSeq = 0;
let gsearchTimer = null;
const gsPathKey = (s) => String(s || '').replace(/\//g, '\\').toLowerCase();
/** 父目录（搜索结果显示相对路径时用；扩展回报的文件一定是绝对路径）。 */
const dirOfPath = (p) => {
  const s = String(p || '').replace(/\//g, '\\');
  const i = s.lastIndexOf('\\');
  return i > 2 ? s.slice(0, i) : '';
};

function scheduleGlobalSearch() {
  clearTimeout(gsearchTimer);
  gsearchTimer = setTimeout(() => runGlobalSearch(state.search.trim()), 400);
}

/** 搜索范围：project = 当前项目全部软硬件 / workspace = 当前打开的硬件工程 + 软件工程 / file = 当前打开的文件 */
function searchRange() {
  return ['project', 'workspace', 'file'].indexOf(state.searchRange) >= 0 ? state.searchRange : 'project';
}

function rangeLabel(range = searchRange()) {
  return { project: t('项目'), workspace: t('工程'), file: t('文件') }[range] || t('项目');
}

/** 设置搜索范围（UI + 落库），并重跑当前关键词 */
async function setSearchRange(range, opts = {}) {
  state.searchRange = ['project', 'workspace', 'file'].indexOf(range) >= 0 ? range : 'project';
  $$('#sv-range .filter-chip').forEach((c) => c.classList.toggle('active', c.dataset.range === state.searchRange));
  if (opts.persist !== false) {
    eproject.store.setSettings({ searchRange: state.searchRange }).catch(() => {});
  }
  if (opts.rerun !== false && $('#sv-input')?.value) {
    clearTimeout(svTimer);
    await runSearchView($('#sv-input').value);
  }
}

function buildSearchTargets(range = searchRange()) {
  const seenFile = new Set();
  const seenRoot = new Set();
  const sheets = [];
  const pcbs = [];
  const projects = [];
  const sw = [];
  const active = getSelected();
  const inRange = active ? [active] : [];
  // 当前打开的硬件工程 / 软件工程（「当前工程」范围用）
  const hwInRange = (p) => {
    const all = p.hardware || [];
    if (range !== 'workspace') return all;
    const cur = all.find((h) => h.id === state.activeHwId);
    return cur ? [cur] : all.slice(0, 1);
  };
  const swInRange = (p) => {
    const all = p.software || [];
    if (range !== 'workspace') return all;
    const cur = all.find((w) => w.id === state.activeSwId);
    return cur ? [cur] : all.slice(0, 1);
  };

  // 「当前文件」范围：只查此刻打开的那几个文件（硬件：正在显示的图纸/PCB；软件：当前文件）
  if (range === 'file') {
    const hw = state.activeHw;
    if (hw && hw.file) {
      const bag = (hw.kind === 'pcb' ? pcbs : sheets);
      const key = gsPathKey(hw.file);
      if (!seenFile.has(key)) {
        seenFile.add(key);
        bag.push({ file: hw.file, projectId: active ? active.id : '', name: hw.name || '' });
      }
    }
    if (state.activeFilePath || bridgeState.activeFile) {
      const cur = active ? swInRange(active)[0] : null;
      // 「当前文件」优先用工作台里**真正**打开的文件（扩展回报的 activeFile）：
      // 外壳只知道自己打开过哪个文件，用户在工作台里换标签后它就过期了。
      const file = bridgeState.activeFile || state.activeFilePath;
      const root = (cur && cur.rootDir) || dirOfPath(file);
      sw.push({ file, root, projectId: active ? active.id : '' });
    }
    return { sheets, pcbs, projects, sw };
  }

  for (const p of inRange) {
    for (const h of hwInRange(p)) {
      for (const s of h.sheets || []) {
        const key = gsPathKey(s.file);
        if (s.file && !seenFile.has(key)) { seenFile.add(key); sheets.push({ file: s.file, projectId: p.id }); }
      }
      for (const c of h.pcbs || []) {
        const key = gsPathKey(c.file);
        if (c.file && !seenFile.has(key)) { seenFile.add(key); pcbs.push({ file: c.file, projectId: p.id }); }
      }
      // KiCad 工程文件（.kicad_pro）：网表规则 / 默认设置也属于「硬件文本」
      if (h.projectFile) {
        const key = gsPathKey(h.projectFile);
        if (!seenFile.has(key)) { seenFile.add(key); projects.push({ file: h.projectFile, projectId: p.id, name: h.name || '' }); }
      }
    }
    for (const w of swInRange(p)) {
      const key = gsPathKey(w.rootDir);
      if (w.rootDir && !seenRoot.has(key)) { seenRoot.add(key); sw.push({ root: w.rootDir, projectId: p.id }); }
    }
  }
  return { sheets, pcbs, projects, sw };
}

function targetsEmpty(t) {
  return !t || !(t.sheets?.length || t.pcbs?.length || t.projects?.length || t.sw?.length);
}

async function runGlobalSearch(q) {
  const box = $('#global-results');
  if (!box) return;
  const seq = ++gsearchSeq;
  if (!q) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = '';
  const loading = document.createElement('div');
  loading.className = 'gs-empty';
  loading.textContent = t('搜索中…');
  box.appendChild(loading);
  let r = null;
  try {
    const targets = buildSearchTargets();
    const [hwComps, swRes] = await Promise.all([
      hwComponentSearch(q, targets),
      targets.sw && targets.sw.length
        ? eproject.search.query({ query: q, targets: { sheets: [], pcbs: [], projects: [], sw: targets.sw } })
        : Promise.resolve({}),
    ]);
    r = { hwComps, sw: (swRes && swRes.sw) || [], truncated: !!(swRes && swRes.truncated), skippedDirs: (swRes && swRes.skippedDirs) || [] };
  } catch (err) {
    if (seq !== gsearchSeq) return;
    box.innerHTML = '';
    const d = document.createElement('div');
    d.className = 'gs-empty';
    d.textContent = t('搜索失败：{msg}', { msg: String(err && err.message ? err.message : err) });
    box.appendChild(d);
    return;
  }
  if (seq !== gsearchSeq) return; // 过期响应：丢弃
  renderGlobalResults(q, r || {}, box);
}

/* ---- 侧栏「搜索」视图：一趟同时检索硬件（原理图 / PCB / 工程文件）与软件源码 ---- */
let svSeq = 0;
let svTimer = null;

/** 作用域：all / hw / sw（「硬件 + 软件」是默认，就是用户要的「同时检索」）。 */
function searchScope() {
  return state.searchScope || 'all';
}

/** 按作用域裁剪目标：硬件组与软件组可以只查一边，但默认两边一起查。 */
function searchTargetsScoped() {
  const all = buildSearchTargets();
  const s = searchScope();
  if (s === 'hw') return { sheets: all.sheets, pcbs: all.pcbs, projects: all.projects, sw: [] };
  if (s === 'sw') return { sheets: [], pcbs: [], projects: [], sw: all.sw };
  return all;
}

function scheduleSearchView() {
  clearTimeout(svTimer);
  svTimer = setTimeout(() => runSearchView($('#sv-input')?.value || ''), 350);
}

/** 用户 2026-11-28：硬件搜索只按器件「位号 + 值」匹配（排除网络/连线/文本/属性/工程文件）。
 *  用已解析的器件几何（kicad:geometry：ref+value+坐标）匹配，命中即器件，点击选中对应器件。 */
async function hwComponentSearch(query, targets) {
  const q = String(query || '').trim().toLowerCase();
  // 用户 2026-11-28：硬件搜索只用原理图（只搜 sheet 器件的位号/值，不搜 PCB）
  const files = (targets.sheets || [])
    .map((s) => ({ file: s.file, projectId: s.projectId, kind: 'sheet' }))
    .filter((f) => f.file);
  if (!q || !files.length) return [];
  try { await hwGeomEnsure(files.map((f) => f.file)); } catch { /* 拿不到几何就搜不到器件 */ }
  const byRef = new Map();
  for (const f of files) {
    const items = hwGeomState.files[f.file] || [];
    for (const it of items) {
      const ref = String(it.ref || '');
      const val = String(it.value || '');
      if (!ref || ref.endsWith('?')) continue;
      if (ref.toLowerCase().includes(q) || val.toLowerCase().includes(q)) {
        // 同一位号在原理图+PCB 都有 → 去重（原理图优先），一条器件只出一条
        if (!byRef.has(ref) || f.kind === 'sheet') byRef.set(ref, { ref, value: val, file: f.file, kind: f.kind, projectId: f.projectId });
      }
    }
  }
  return [...byRef.values()];
}

/** 用户 2026-11-28：点硬件搜索结果——器件不在当页就跳到它所在的图纸/PCB，选中高亮并居中。 */
async function hwSearchJump(item) {
  const { sheets, pcbs } = hwAllDocs();
  const list = item.kind === 'pcb' ? pcbs : sheets;
  const doc = list.find((d) => d.file === item.file) || { file: item.file };
  if (doc.file && (state.activeHw || {}).file !== doc.file) {
    await selectHwDoc(item.kind, doc);
    await hwWaitForDoc(hwHostForDoc(item.kind), doc.file);
  }
  await hwSelectItem(item.kind, doc, item, { jump: false });   // 只在器件所在页高亮，不跳对面
  const host = hwHostForDoc(item.kind);
  const tItem = hwGeomOf(doc).find((c) => c.ref === item.ref);
  if (host && tItem) {
    hwZoomToItem(host, tItem);
    hwMarksRender(host, { withValue: true });
  }
}

/** 点击 AI 窗口里的单个器件 chip（2026-12-14）：和硬件搜索点击一样，切到该器件所在图并居中高亮。 */
async function hwJumpToPart(comp) {
  if (!comp || !comp.ref) return;
  const kind = comp.kind === 'pcb' ? 'pcb' : 'sheet';
  const file = comp.file || comp.docFile || '';
  if (!file) return;
  if (!hwGeomState.files[file]) await hwGeomEnsure([file]).catch(() => {});
  await hwSearchJump({ kind, file, ref: String(comp.ref) });
}

async function runSearchView(q) {
  const box = $('#sv-results');
  const status = $('#sv-status');
  if (!box) return;
  const query = String(q == null ? $('#sv-input')?.value || '' : q).trim();
  const seq = ++svSeq;
  // 刷新工作台桥状态：「当前文件」范围要用工作台里真正打开的文件（扩展回报），
  // 而不是外壳记忆的旧值。
  await refreshBridgeState(3000).catch(() => {});
  if (!query) {
    box.innerHTML = '';
    // 用户 2026-09-29：这句「输入关键词，一趟同时检索硬件（原理图 / PCB / 工程文件）与软件源码」
    // 是解释性提示，按用户口径去掉 —— 状态行只留真消息（搜索中… / 共 N 条 / 范围为空）。
    // 注意要清空：否则会留着上一次的「共 N 条」。
    if (status) status.textContent = '';
    return;
  }
  const targets = searchTargetsScoped();
  if (targetsEmpty(targets)) {
    box.innerHTML = '';
    if (status) {
      status.textContent = t('当前范围（{r}）没有可搜索的文件：请先打开图纸 / PCB，或在工作台打开一个软件文件。', { r: rangeLabel() });
    }
    return;
  }
  box.innerHTML = '';
  const loading = document.createElement('div');
  loading.className = 'gs-empty';
  loading.textContent = t('搜索中…');
  box.appendChild(loading);
  if (status) status.textContent = t('搜索中…');
  let r = null;
  try {
    // 硬件：按器件「位号/值」匹配（用户 2026-11-28：只搜器件，排除网络/文本/工程文件）；软件：文本搜索
    const [hwComps, swRes] = await Promise.all([
      hwComponentSearch(query, targets),
      targets.sw && targets.sw.length
        ? eproject.search.query({ query, targets: { sheets: [], pcbs: [], projects: [], sw: targets.sw } })
        : Promise.resolve({}),
    ]);
    r = { hwComps, sw: (swRes && swRes.sw) || [], truncated: !!(swRes && swRes.truncated), skippedDirs: (swRes && swRes.skippedDirs) || [] };
  } catch (err) {
    if (seq !== svSeq) return;
    box.innerHTML = '';
    const d = document.createElement('div');
    d.className = 'gs-empty';
    d.textContent = t('搜索失败：{msg}', { msg: String(err && err.message ? err.message : err) });
    box.appendChild(d);
    if (status) status.textContent = '';
    return;
  }
  if (seq !== svSeq) return; // 过期响应：丢弃
  renderGlobalResults(query, r || {}, box);
  // 用户 2026-11-28：删掉「工程·器件 N 条 · 软件 M 条 · 共 K 条」状态汇总行（计数看结果组头即可）
  if (status) status.textContent = '';
}

/** 进入搜索视图：有关键词就按当前作用域重跑，没有则显示提示。 */
function renderSearchView() {
  runSearchView($('#sv-input')?.value || '');
}

function gsHighlight(host, text, q) {
  // 纯 DOM 文本节点拼装，文件内容永远不进 innerHTML
  const src = String(text || '');
  const lower = src.toLowerCase();
  const needle = String(q || '').toLowerCase();
  let from = 0;
  if (needle) {
    let i = lower.indexOf(needle);
    while (i >= 0) {
      if (i > from) host.appendChild(document.createTextNode(src.slice(from, i)));
      const mark = document.createElement('mark');
      mark.textContent = src.slice(i, i + needle.length);
      host.appendChild(mark);
      from = i + needle.length;
      i = lower.indexOf(needle, from);
    }
  }
  if (from < src.length) host.appendChild(document.createTextNode(src.slice(from)));
}

function renderGlobalResults(q, r, box = $('#global-results')) {
  if (!box) return;
  box.innerHTML = '';
  const hw = r.hwComps || [];
  const sw = r.sw || [];
  const total = hw.length + sw.length;
  if (!total) {
    const d = document.createElement('div');
    d.className = 'gs-empty';
    d.textContent = t('没有匹配的内容。');
    box.appendChild(d);
    return;
  }
  // 硬件 · 器件（位号/值，点击选中对应器件）——只搜器件，排除网络/连线/文本/工程文件
  if (hw.length) {
    const head = document.createElement('div');
    head.className = 'gs-group';
    head.textContent = `${t('硬件')} (${hw.length})`;
    box.appendChild(head);
    for (const item of hw) {
      const el = document.createElement('div');
      el.className = 'gs-item';
      const l1 = document.createElement('div');
      l1.className = 'gs-title';
      l1.textContent = `${t('位号')} ${item.ref}`;
      const l2 = document.createElement('div');
      l2.className = 'gs-snip';
      l2.textContent = `${t('值')} ${item.value}`;
      el.appendChild(l1);
      el.appendChild(l2);
      el.title = item.file;
      el.addEventListener('click', () => hwSearchJump(item));
      box.appendChild(el);
    }
  }
  // 软件 · 源码（文本命中，点击打开文件）
  if (sw.length) {
    const head = document.createElement('div');
    head.className = 'gs-group';
    head.textContent = `${t('软件')} (${sw.length})`;
    box.appendChild(head);
    for (const item of sw) {
      const el = document.createElement('div');
      el.className = 'gs-item';
      const title = document.createElement('div');
      title.className = 'gs-title';
      const fname = item.rel || basename(item.file);
      title.textContent = item.line ? `${fname}:${item.line}` : fname;
      const proj = document.createElement('span');
      proj.className = 'gs-proj';
      const pname = (state.projects.find((p) => p.id === item.projectId) || {}).name || '';
      proj.textContent = ` · ${pname}`;
      title.appendChild(proj);
      el.appendChild(title);
      if (item.line && item.text) {
        const snip = document.createElement('div');
        snip.className = 'gs-snip';
        gsHighlight(snip, item.text, q);
        el.appendChild(snip);
      }
      el.title = item.file;
      el.addEventListener('click', () => openGlobalHit('sw', item, q));
      box.appendChild(el);
    }
  }
  if (r.truncated) {
    const note = document.createElement('div');
    note.className = 'gs-empty';
    note.textContent = t('已达搜索上限，部分结果未显示');
    box.appendChild(note);
  }
  // 软件区只搜「源码」：生成物/依赖目录（build、dist、out、managed_components…）不参与，
  // 说清楚比让用户以为「搜不全」好。
  if (Array.isArray(r.skippedDirs) && r.skippedDirs.length) {
    const note = document.createElement('div');
    note.className = 'gs-empty';
    note.textContent = t('软件区已跳过生成/依赖目录：{dirs}（其中的内容不参与搜索）', {
      dirs: r.skippedDirs.join('、'),
    });
    box.appendChild(note);
  }
}

let openingHitKey = '';
let openingHitAt = 0;

/* ---- 工作台桥（方案①）：状态缓存 ----
 * 直连可用时，软件命中由工作台扩展自己执行 showTextDocument + selection → 精确选中；
 * 不可用（扩展没装上 / 宿主刚重启）时会自动退回合成输入。状态供「当前文件」范围取工作台
 * 真正打开的文件、以及打开进度提示使用（面板上的可见徽标已按用户要求移除）。 */
let bridgeState = { at: 0, ok: false, ready: false, port: 0, activeFile: '', items: [] };

/**
 * 直接读工作台桥接状态（短时间缓存）。状态供「当前文件」范围取工作台真正打开的文件、
 * 以及打开进度提示使用（底部状态栏已按用户要求在 2026-09-25 整条移除）。
 */
async function refreshBridgeState(maxAgeMs = 8000) {
  if (!eproject.vscodium || typeof eproject.vscodium.bridge !== 'function') return bridgeState;
  if (bridgeState.at && Date.now() - bridgeState.at < maxAgeMs) return bridgeState;
  try {
    const r = await eproject.vscodium.bridge();
    const wb = (r && r.workbench) || null;
    bridgeState = {
      at: Date.now(),
      ok: Boolean(r && r.ok),
      ready: Boolean(r && r.ready),
      port: (r && r.port) || 0,
      activeFile: (wb && wb.activeFile) || '',
      items: (r && r.ext && r.ext.items) || [],
    };
  } catch {
    bridgeState = { ...bridgeState, at: Date.now(), ok: false, ready: false };
  }
  return bridgeState;
}

/**
 * 「正在打开」进度提示：切工程/冷启动时首次点击要等宿主把扩展宿主拉起来（可到十几秒），
 * 1.2s 内没完成就显示一条会自己更新的 toast，避免用户以为点了没反应而反复点。
 * 返回 { stop() } —— 打开流程结束时必须调用。
 */
function showOpenProgress() {
  let toastEl = null;
  const started = Date.now();
  const text = () => {
    const secs = Math.round((Date.now() - started) / 1000);
    if (bridgeState.ready) return t('正在打开并选中…');
    if (bridgeState.ok) return t('工作台启动中，正在等直连就绪…（{s}s）', { s: secs });
    return t('正在打开…（{s}s）', { s: secs });
  };
  const render = () => {
    if (!toastEl) {
      toastEl = toast(text(), 'ok', { sticky: true });
    } else if (toastEl.isConnected) {
      toastEl.textContent = text();
    } else {
      toastEl = toast(text(), 'ok', { sticky: true });
    }
  };
  const first = setTimeout(render, 1200);
  const timer = setInterval(() => {
    if (!toastEl) return; // 还没到 1.2s 就不显示
    refreshBridgeState(0).catch(() => {});
    render();
  }, 1000);
  return {
    stop() {
      clearTimeout(first);
      clearInterval(timer);
      if (toastEl && toastEl.isConnected) toastEl.remove();
    },
  };
}

/**
 * 等「工作台扩展重新连上桥」。
 * 为什么需要：切软件工程目录会让 iframe 重新导航 → 工作台整个重载 → 扩展宿主重启，
 * 正在执行的那次打开会被 VS Code 取消（实测 `open:failed Canceled`），桥只能等到超时。
 * 所以点击时若发现扩展还没连上（宿主正在重载），先等它回来再发命令。
 * @returns {Promise<boolean>} 是否等到 ready
 */
async function waitWorkbenchBridge(installed, totalMs) {
  if (bridgeState.ready) return true;
  if (!installed) return false;
  const deadline = Date.now() + Math.max(0, totalMs);
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 700));
    // eslint-disable-next-line no-await-in-loop
    await refreshBridgeState(0).catch(() => {});
    if (bridgeState.ready) return true;
  }
  return bridgeState.ready;
}

async function openGlobalHit(kind, item, q = '') {  // 同一次点击可能被冒泡/重复渲染触发多次 —— 合成输入很贵（每次上万个事件），15s 内同一目标只跑一次
  const hitKey = `${kind}|${item.file}|${item.line || 0}|${q || ''}`;
  const now = Date.now();
  if (openingHitKey === hitKey && now - openingHitAt < 15000) return;
  openingHitKey = hitKey;
  openingHitAt = now;
  const p = state.projects.find((x) => x.id === item.projectId) || getSelected();
  if (!p) return;
  const switchingProject = p.id !== state.selectedId;
  if (switchingProject) selectProject(p.id);
  if (state.view !== 'workspace') switchActivity('workspace');
  if (kind === 'sw') {
    const swEntry = (p.software || []).find((w) => gsPathKey(w.rootDir) === gsPathKey(item.root));
    if (swEntry && swEntry.id !== state.activeSwId) {
      state.activeSwId = swEntry.id;
      renderSoftwareSelect();
    }
    state.activeFilePath = item.file;
    $('#command-center-text').textContent = basename(item.file);
    // 软件命中要在工作台里看得见：仅硬件布局先切回双栏
    if (state.layoutMode === 1) { state.layoutMode = 0; applyLayout(); }
    await ensureVscodiumForActiveSw().catch(() => {});
    const name = item.rel || basename(item.file);
    const qq = item.line ? q || '' : '';
    // 打开 + 定位 + 选中：主进程先走工作台桥（扩展宿主直接 showTextDocument + selection）。
    // 切工程/冷启动时先等扩展宿主连上（重载中的宿主会把打开请求取消掉），期间显示进度。
    const progress = showOpenProgress();
    const extInfo = (bridgeState.items || []).find((i) => i.id === 'eproject.eproject-bridge');
    await refreshBridgeState(0).catch(() => {});
    await waitWorkbenchBridge(extInfo ? extInfo.installed : true, 40000).catch(() => {});
    const r = await eproject.vscodium
      .openFileAt({ file: item.file, line: item.line || 0, col: item.col || 0, query: qq })
      .catch((e) => ({ ok: false, reason: 'error', message: String((e && e.message) || e) }));
    progress.stop();
    if (r && r.ok) {
      // 用户反馈：点击搜索结果后不需要「已在工作台打开 xxx」的右下角提示。
      // 保留选中/定位功能，仅去掉成功 toast；失败/未就绪的提示仍保留。
      refreshBridgeState(0).catch(() => {});
      return;
    }
    const why = (r && r.reason) || 'error';
    refreshBridgeState(0).catch(() => {});
    // 「还没准备好」不是用户操作错了：说清区别，别弹成需要手动粘贴的失败态
    const tries = (r && r.attempts) || [];
    const notConnected = tries.some((a) => a.reason === 'extension-not-connected-yet');
    const notInstalled = tries.some((a) => a.reason === 'extension-not-installed');
    if (notInstalled) {
      toast(t('内置工作台扩展未就位：重启 EProject 会自动安装，之后点一次即可直连跳转'), 'err');
      return;
    }
    if (notConnected) {
      toast(t('工作台还在启动（直连未就绪），等它显示出来后请再点一次'), 'err');
      return;
    }
    const cr = (await eproject.clipboard.write(item.file).catch(() => null)) || {};
    toast(
      t('自动打开未成功（{reason}），已复制 {path}，请在工作台 Ctrl+P 粘贴打开', {
        reason: why,
        path: name,
      }),
      cr.ok ? 'ok' : 'err'
    );
    return;
  }
  const hwList = p.hardware || [];
  if (state.layoutMode === 2) { state.layoutMode = 0; applyLayout(); } // 仅软件布局下看不见硬件预览 → 先切回双栏
  if (kind === 'project') {
    // KiCad 工程文件（.kicad_pro）没有内嵌预览（不是图纸），复制路径交给 KiCad 打开
    const cr = (await eproject.clipboard.write(item.file).catch(() => null)) || {};
    toast(t('已复制工程文件路径：{path}', { path: basename(item.file) }), cr.ok ? 'ok' : 'err');
    return;
  }
  const owner = hwList.find((h) =>
    (kind === 'sheet' ? h.sheets || [] : h.pcbs || []).some((d) => gsPathKey(d.file) === gsPathKey(item.file))
  );
  const list = owner ? (kind === 'sheet' ? owner.sheets || [] : owner.pcbs || []) : [];
  const doc = list.find((d) => gsPathKey(d.file) === gsPathKey(item.file)) || {
    id: uid(kind),
    name: basename(item.file).replace(/\.[^.]+$/, ''),
    file: item.file,
  };
  if (owner && owner.id !== state.activeHwId) {
    state.activeHwId = owner.id;
    renderHwSelect();
    renderHwLists();
  }
  selectHwDoc(kind, doc);
}

function statusLabel(s) {
  return (
    { active: t('进行中'), paused: t('暂停'), done: t('完成'), archived: t('归档') }[s] || s || '—'
  );
}

/** 用户 2026-11-03：「切换工程后，如果没有原理图/PCB，硬件区域应该变成空白，
 *  不应该显示上一张原理图」——新工程一份图都没有时，把主预览/第二栏清成空白，
 *  选中态、图层面板、meta 一并清掉；独立窗口跟着推一次。 */
function clearHwPreviews() {
  state.activeHw = null;
  state.hwSlot = { sheet: null, pcb: null };
  for (const sel of ['#hw-preview', '#hw-preview-2']) {
    const el = $(sel);
    if (!el) continue;
    el.innerHTML = '';
    el.classList.remove('ibom-mode');
    delete el.dataset.docFile;
    delete el.dataset.renderedFile;
    el._zoom = null;
  }
  const meta = $('#hw-meta');
  if (meta) meta.textContent = '';
  renderHwLists();
  refreshHwLayers();
  if (paneDetached('hw')) pushPaneContent('hw');
}

/** 从项目页（编辑/删工程后）返回工作区时，确保硬件预览显示的是当前硬件工程的文档：
 *  之前 selectProject 在非工作区视图不加载图纸，切回来预览会是空白。 */
async function ensureActiveHwDocShown() {
  const hw = getActiveHw();
  if (!hw) { clearHwPreviews(); return; }
  const docs = [
    ...(hw.sheets || []).map((d) => ({ ...d, kind: 'sheet' })),
    ...(hw.pcbs || []).map((d) => ({ ...d, kind: 'pcb' })),
  ];
  if (!docs.length) { clearHwPreviews(); return; }
  if (state.hwSplit) { syncHwSplitSlots(); return; }
  const cur = state.activeHw && docs.find((d) =>
    d.file && state.activeHw.file ? d.file === state.activeHw.file : d.id === state.activeHw.id
  );
  const doc = cur || docs[0];
  const prev = $('#hw-preview');
  if (prev && prev.dataset.docFile === doc.file && prev.dataset.renderedFile === doc.file) return;
  await selectHwDoc(doc.kind, doc);
}

async function selectProject(id, opts = {}) {
  // 需求 3：点击「当前已打开」的工程 → no-op，硬件区不重渲、软件区不重载
  if (!opts.force && id && id === state.selectedId) return;
  if (!opts._skipGuard) {
    const canLeave = await confirmLeaveProjectEdit();
    if (!canLeave) return; // 取消留在编辑；或已保存并留在项目摘要页（不跳转）
  }
  // 多窗口：先抢项目锁，抢不到保持当前项目不变；抢到后再释放旧项目。
  if (id) {
    const lock = await eproject.projectLocks.acquire(id).catch((err) => ({
      ok: false,
      reason: String((err && err.message) || err),
    }));
    await refreshProjectLocks({ rerender: false });
    if (!lock || !lock.ok) {
      toast(t('该项目已在其他 EProject 中打开'), 'err');
      renderProjectList();
      return;
    }
  }
  // 2026-12-10：换项目前先把 AI 那边记下来（旧项目 / 旧工作区，寄存还跑着的对话要用）
  const prevId = state.selectedId;
  if (prevId && prevId !== id) {
    await eproject.projectLocks.release(prevId).catch(() => {});
  }
  const prevP = state.projects.find((x) => x.id === prevId) || null;
  const prevWorkDir = aiWorkDir();
  state.selectedId = id;
  // 2026-12-16 用户：「打开项目」只收打开之后还进行过新对话的；仅切项目/打开不再自动标 opened
  // 记住上次退出时选中的工程（2026-11-23 用户）：下次启动直接进入它
  if (id) {
    eproject.store
      .setSettings({ lastProjectId: id })
      .then((s) => {
        if (s) state.settings = s;
      })
      .catch(() => {});
  }
  hwSvgCache.clear();
  hwMetaCache.clear();
  let p = getSelected();
  // 用户 2026-12-18：工程目录在磁盘上已被删掉时，不弹「找不到文件」提示，直接把失效工程从列表中移除并持久化
  if (p && (await pruneMissingProjectEntries(p).catch(() => false))) p = getSelected();
  if (p) {
    const rem = state.settings?.lastPages?.[p.id] || null;
    const swList = p.software || [];
    const hwList = p.hardware || [];
    // 2026-12-12 用户：进项目时恢复上次退出时的软件/硬件工程选择，不再一律取第一个
    state.activeSwId = rem && swList.some((x) => x.id === rem.swId) ? rem.swId : (swList[0]?.id || null);
    state.activeHwId = rem && hwList.some((x) => x.id === rem.hwId) ? rem.hwId : (hwList[0]?.id || null);
    const hw = hwList.find((x) => x.id === state.activeHwId) || hwList[0] || null;
    // 图纸也按上次的选择恢复：优先该硬件工程自己的 hwDocs，再退回旧格式的 kind/file
    const savedDoc = hw && rem && rem.hwDocs ? rem.hwDocs[hw.id] : null;
    const docRef = savedDoc || (rem && (!rem.hwId || rem.hwId === (hw && hw.id)) ? rem : null);
    const remSheet = docRef && docRef.kind !== 'pcb' ? (hw?.sheets || []).find((x) => x.file === docRef.file) : null;
    const remPcb = docRef && docRef.kind === 'pcb' ? (hw?.pcbs || []).find((x) => x.file === docRef.file) : null;
    state.activeHw = remSheet
      ? { kind: 'sheet', ...remSheet }
      : remPcb
        ? { kind: 'pcb', ...remPcb }
        : hw?.sheets?.[0]
          ? { kind: 'sheet', ...hw.sheets[0] }
          : hw?.pcbs?.[0]
            ? { kind: 'pcb', ...hw.pcbs[0] }
            : null;
    $('#command-center-text').textContent = p.name;
    // 把解析后的选择回写（首次进入也留下记录，下次就有 hwId/swId 可恢复）
    saveProjectSelection({ swId: state.activeSwId || '', hwId: state.activeHwId || '' });
  }
  renderProjectList();
  renderWorkspaceChrome();
  renderProjectCard();
  // 内嵌工作台必须跟随当前工程：换工程后重指向它的软件目录，
  // 否则软件区仍是上一个工程的目录（"工程与 VSCodium 没链接上"）
  ensureVscodiumForActiveSw().catch(() => {});
  if (state.view === 'workspace') {
    loadFileTree();
    renderHwLists();
    // batch pre-render everything, then show current doc
    warmHwCache().then(async () => {
      if (state.activeHw) {
        const kind = state.activeHw.kind;
        const doc = { ...state.activeHw };
        state.activeHw = null;
        await selectHwDoc(kind, doc);
      } else {
        // 用户 2026-11-03：新工程没有原理图/PCB → 硬件区清成空白（不留上一张图）
        clearHwPreviews();
      }
      // 用户 2026-10-26：「切换工程，原理图会变成对应工程的原理图，但是PCB不变」——
      // 双栏两栏都要跟到新工程：不在新文档列表里的那栏换成新工程的第一份。
      syncHwSplitSlots();
    }).catch(() => {});
  } else {
    // still warm cache in background
    warmHwCache().then(() => {
      if (!state.activeHw) clearHwPreviews();
      syncHwSplitSlots();
    }).catch(() => {});
  }
  // 换项目 = 换 AI 工作区：重新生成该项目的 AGENTS.md + 文件清单，会话目录也跟着切
  aiSyncProjectWorkspace({ sync: true }).catch(() => {});
  // 2026-12-10：旧项目里还在跑（或还没看结果）的对话寄存在后台继续收事件；新项目要给一个干净的对话
  aiHandleProjectSwitch(prevP, p, prevWorkDir);
}

function renderWorkspaceChrome() {
  renderSoftwareSelect();
  renderHwSelect();
  renderHwLists();
  applyLayout();
}

function renderProjectCard() {
  const p = getSelected();
  const title = $('#proj-card-title');
  const board = $('#pair-board');
  if (!p) {
    title.textContent = t('未选择项目');
    board.innerHTML = `<p class="dim">${t('在左侧选择一个项目查看映射。')}</p>`;
    const c0 = $('#proj-counts');
    if (c0) c0.innerHTML = '';
    return;
  }
  // 标题：名字 · 版本号 · 状态。没填的项整段跳过、项间只留一个「·」——用户 2026-11-25：
  // 「可以显示两个小标题中间一个点，不需要显示横杠」（改前空版本号占位显示「—」）。
  title.textContent = [p.name, String(p.code || '').trim(), statusLabel(p.status)]
    .filter(Boolean)
    .join('  ·  ');
  const hws = p.hardware || [];
  const sws = p.software || [];
  const note = String(p.note || '').trim();
  const remark = String(p.remark || '').trim();

  // 标签栏（用户 2026-11-25：「在项目介绍上方，增加标签栏。标签栏包含主控和标签。
  // 主控和其他标签的显示格式一致」）：主控 + 标签同一套 .tag-mini 小格（和左侧项目列表一致），
  // 值走 textContent（用户输入不能拼 innerHTML）；都没填就整栏不显示。
  const tagRow = document.createElement('div');
  tagRow.className = 'proj-tags';
  const chipVals = [];
  const mcu = String(p.mcu || '').trim();
  if (mcu) chipVals.push(mcu);
  for (const tg of p.tags || []) if (String(tg || '').trim()) chipVals.push(String(tg).trim());
  for (const v of chipVals) {
    const chip = document.createElement('span');
    chip.className = 'tag-mini';
    chip.textContent = v;
    tagRow.appendChild(chip);
  }

  // 每一块只在有内容时才渲染——用户 2026-11-25：「如果里面有些内容没填，下方标题直接不显示
  // 这部分内容，而不是变成一个横杠」（改前项目介绍空时显示「—」、硬件/软件空时显示「无」）。
  board.innerHTML = '';
  if (chipVals.length) board.appendChild(tagRow);
  const textCard = (heading, text) => {
    const card = document.createElement('article');
    card.className = 'pair-card';
    const h3 = document.createElement('h3');
    h3.textContent = heading;
    const div = document.createElement('div');
    div.className = 'dim pair-text';
    div.textContent = text;
    card.append(h3, div);
    return card;
  };
  if (note) board.appendChild(textCard(t('项目介绍'), note));
  // 2026-12-16 用户：硬件工程陈列和软件一样——所有硬件条目放在同一张卡片里（每项一行「工程名: 路径」），
  // 不再每个硬件工程单独一张卡片。
  if (hws.length) {
    const card = document.createElement('article');
    card.className = 'pair-card';
    const h3 = document.createElement('h3');
    h3.textContent = t('硬件工程');
    const ul = document.createElement('ul');
    ul.className = 'hw-list';
    for (const h of hws) {
      const name = h.name || basename(h.projectFile) || h.rootDir || t('未关联');
      const filesPath = h.projectFile || h.rootDir || '';
      const li = document.createElement('li');
      li.textContent = name + (filesPath ? ': ' + shortPath(filesPath, 50) : '');
      ul.appendChild(li);
    }
    card.append(h3, ul);
    board.appendChild(card);
  }
  if (sws.length) {
    const card = document.createElement('article');
    card.className = 'pair-card';
    const h3 = document.createElement('h3');
    h3.textContent = t('软件工程');
    const ul = document.createElement('ul');
    ul.className = 'sw-list';
    for (const s of sws) {
      const li = document.createElement('li');
      li.textContent = (s.name ? s.name + ': ' : '') + shortPath(s.rootDir, 50);
      ul.appendChild(li);
    }
    card.append(h3, ul);
    board.appendChild(card);
  }
  // 备注（用户 2026-11-25：「在软件下方添加备注栏」）：排在软件工程之后，同样空块不渲染。
  if (remark) board.appendChild(textCard(t('备注'), remark));
  // 右下角计数（用户 2026-09-29）：硬件共 N 项 / 软件共 M 项，项数 = 该侧工程条目数
  const counts = $('#proj-counts');
  if (counts) {
    counts.innerHTML = `<span>${t('硬件共 {n} 项', { n: hws.length })}</span><span>${t('软件共 {m} 项', { m: sws.length })}</span>`;
  }
  // 展开/收起功能已按用户 2026-09-29 要求删除（硬件块不再列每个文件路径），
  // 所以这里不再有 hw-toggle 的绑定，state.hwExpanded / hwKey() 一并移除。
}

function emptyProject() {
  return {
    name: '', code: '', mcu: '', tags: [], status: 'active', note: '', remark: '',
    hardware: [],
    software: [],
  };
}

/* ================= 项目编辑：未保存修改的离开拦截（2026-12-16 用户） =================
 * 用户：「只要编辑了未保存要离开此页…拦截离开此页的这个行为，弹出一个弹出让用户确认是否保存。
 * 用户点保存了，不跳转他要跳转的页，还是留在编辑页，但是是保存的状态，不是编辑页」
 * 做法：
 *  - 打开新建/编辑表单时存一份 payload 快照 projectEditBase；离开前把当前表单/列表状态序列化和快照比。
 *  - 点会离开此页的入口（导航栏 switchActivity、项目列表 selectProject、新建项目 openCreateForm、
 *    进入工作区/关闭窗口）前，若表单可见且有未保存改动 → 弹自定义三按钮框：保存 / 不保存 / 取消。
 *  - 保存：执行 saveForm() 后**不执行**原本的跳转，留在项目页并显示已保存的摘要卡片（表单收起）。
 *  - 不保存：丢弃改动并继续原本的跳转。取消：留在编辑表单。
 *  - 取消按钮（btn-cancel-form）是明确放弃编辑，仍直接丢弃回摘要卡，不额外弹窗。
 */
let projectEditBase = null;
let projectEditPromptOpen = false;

function projectFormVisible() {
  const f = $('#project-form');
  return !!(f && !f.classList.contains('hidden'));
}

/** 与 saveForm 提交结构一致的表单数据（用于脏检查；过滤空项/去首尾空白与保存口径一致）。 */
function projectEditPayload() {
  const form = $('#project-form');
  if (!form) return null;
  return {
    name: form.name ? form.name.value.trim() : '',
    code: form.code ? form.code.value.trim() : '',
    mcu: form.mcu ? form.mcu.value.trim() : '',
    tags: typeof collectTags === 'function' ? collectTags() : [],
    status: form.status ? form.status.value : '',
    note: form.note ? form.note.value : '',
    remark: form.remark ? form.remark.value : '',
    hardware: (state.editHardware || [])
      .map((h) => ({
        ...h,
        sheets: (h.sheets || []).filter((s) => s.file),
        pcbs: (h.pcbs || []).filter((s) => s.file),
      }))
      .filter((h) => h.name || h.projectFile || h.rootDir || h.sheets.length || h.pcbs.length),
    software: (state.editSoftware || [])
      .filter((s) => s.rootDir || s.name)
      .map((s) => ({ ...s })),
  };
}

function projectEditSnapshot() {
  try { return JSON.stringify(projectEditPayload()); } catch { return ''; }
}

function markProjectFormClean() {
  projectEditBase = projectFormVisible() ? projectEditSnapshot() : null;
}

function projectEditDirty() {
  if (!projectFormVisible()) return false;
  if (projectEditBase == null) return true;
  return projectEditSnapshot() !== projectEditBase;
}

/** 放弃编辑内容，收起表单回到项目摘要卡。 */
function discardProjectEdit() {
  try { closeSwExtDialog(); } catch { /* ignore */ }
  const form = $('#project-form');
  if (form) form.classList.add('hidden');
  $('#dashboard-empty')?.classList.remove('hidden');
  state.hwRenaming = null;
  projectEditBase = null;
  projectEditPromptOpen = false;
  renderProjectCard();
}

/** 未保存修改确认框：保存 / 不保存 / 取消（自绘，不用 Windows 原生弹窗）。 */
function uiProjectUnsavedPrompt() {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.style.zIndex = '100';
    const card = document.createElement('div');
    card.className = 'modal-card confirm';
    const msg = document.createElement('div');
    msg.className = 'confirm-msg';
    msg.textContent = t('项目有未保存的修改，是否保存？');
    card.appendChild(msg);
    const foot = document.createElement('div');
    foot.className = 'modal-footer';
    const bSave = document.createElement('button');
    bSave.type = 'button';
    bSave.className = 'btn small primary';
    bSave.textContent = t('保存');
    const bDiscard = document.createElement('button');
    bDiscard.type = 'button';
    bDiscard.className = 'btn small ghost';
    bDiscard.textContent = t('不保存');
    const bCancel = document.createElement('button');
    bCancel.type = 'button';
    bCancel.className = 'btn small ghost';
    bCancel.textContent = t('取消');
    foot.append(bSave, bDiscard, bCancel);
    card.appendChild(foot);
    wrap.appendChild(card);
    let done = false;
    const finish = (choice) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      resolve(choice);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish('cancel'); }
      else if (e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation();
        const ae = document.activeElement;
        if (ae === bDiscard) finish('discard');
        else if (ae === bCancel) finish('cancel');
        else finish('save');
      }
    };
    wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) finish('cancel'); });
    bSave.addEventListener('click', () => finish('save'));
    bDiscard.addEventListener('click', () => finish('discard'));
    bCancel.addEventListener('click', () => finish('cancel'));
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    bSave.focus();
  });
}

/** 离开项目编辑前的决策：true = 可以继续原跳转；false = 留在原地（保存或不保存之外的选择）。 */
async function confirmLeaveProjectEdit() {
  if (!projectFormVisible()) return true;
  if (!projectEditDirty()) { discardProjectEdit(); return true; }
  if (projectEditPromptOpen) return false;
  projectEditPromptOpen = true;
  const choice = await uiProjectUnsavedPrompt();
  projectEditPromptOpen = false;
  if (choice === 'cancel') return false;
  if (choice === 'save') {
    await saveForm();      // 保存后留在项目摘要页（saveForm 自己 showView('projects')），不执行原跳转
    return false;
  }
  discardProjectEdit();
  return true;
}

/** 同步入口（switchActivity / 新建项目 / 关闭窗口）的守卫：无未保存改动就同步放行。 */
function guardProjectEditSync(proceed) {
  if (!projectFormVisible()) { proceed(); return; }
  if (!projectEditDirty()) { discardProjectEdit(); proceed(); return; }
  confirmLeaveProjectEdit().then((ok) => { if (ok) proceed(); });
}

function openCreateForm(opts = {}) {
  if (!opts._skipGuard) { guardProjectEditSync(() => openCreateForm({ _skipGuard: true })); return; }
  state.editingId = null;
  state.editHardware = [];
  state.editHwIndex = 0;
  state.editSoftware = [];
  $('#form-title').textContent = t('新建项目');
  $('#project-form').classList.remove('hidden');
  $('#dashboard-empty').classList.add('hidden');
  showView('projects');
  fillForm(emptyProject());
  renderEditLists();
  fillSwExtChoices();
  markProjectFormClean();
}

function openEditForm(project) {
  state.editingId = project.id;
  state.editHardware = (project.hardware || []).map((h) => ({
    ...h,
    sheets: (h.sheets || []).map((x) => ({ ...x })),
    pcbs: (h.pcbs || []).map((x) => ({ ...x })),
  }));
  state.editHwIndex = 0;
  state.editSoftware = (project.software || []).map((x) => ({
    ...x,
    extensions: Array.isArray(x.extensions) ? x.extensions.slice() : [],
  }));
  $('#form-title').textContent = t('编辑 — {name}', { name: project.name });
  $('#project-form').classList.remove('hidden');
  $('#dashboard-empty').classList.add('hidden');
  showView('projects');
  fillForm(project);
  renderEditLists();
  fillSwExtChoices();
  markProjectFormClean();
}

/**
 * 台账表单的标签编辑器：一个标签一个小格子，格子内直接编辑，末尾「+ 添加」。
 * 值不再走 form.tags（那个 input 已删掉），保存时用 collectTags() 收集。
 */
function collectTags() {
  return [...$$('#tag-chips .tag-chip input')].map((i) => i.value.trim()).filter(Boolean);
}

function renderTagEditor(tags) {
  const host = $('#tag-chips');
  if (!host) return;
  host.innerHTML = '';
  for (const tag of tags || []) addTagChip(tag);
}

/** 用来按内容量宽度的小尺子（字体与 chip 内输入框一致）。 */
let tagMeasure = null;
function autoSizeTagInput(input) {
  if (!tagMeasure) {
    tagMeasure = document.createElement('span');
    tagMeasure.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font-size:12px;font-family:var(--font-ui);';
    document.body.appendChild(tagMeasure);
  }
  tagMeasure.textContent = input.value || t('标签');
  input.style.width = Math.min(240, Math.max(34, tagMeasure.offsetWidth + 14)) + 'px';
}

/** 追加一个标签格子并返回它的输入框（便于调用方 focus）。 */
function addTagChip(value = '') {
  const host = $('#tag-chips');
  if (!host) return null;
  const chip = document.createElement('span');
  chip.className = 'tag-chip';
  const input = document.createElement('input');
  input.value = value;
  input.placeholder = t('标签');
  input.setAttribute('aria-label', t('标签'));
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'tag-del';
  del.textContent = '✕';
  del.title = t('删除标签');
  del.setAttribute('aria-label', t('删除标签'));
  del.addEventListener('click', () => chip.remove());
  input.addEventListener('input', () => autoSizeTagInput(input));
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      input.blur();
    } else if (ev.key === 'Escape') {
      input.value = value; // 取消编辑，回到进来时的值
      input.blur();
    } else if (ev.key === 'Backspace' && !input.value) {
      ev.preventDefault();
      chip.remove();
      const last = $$('#tag-chips .tag-chip input').pop();
      if (last) last.focus();
    }
  });
  input.addEventListener('blur', () => {
    const v = input.value.trim();
    if (!v) {
      chip.remove(); // 空标签不留空框
      return;
    }
    input.value = v;
    autoSizeTagInput(input);
  });
  chip.append(input, del);
  host.appendChild(chip);
  autoSizeTagInput(input);
  return input;
}

function fillForm(p) {
  const form = $('#project-form');
  form.reset();
  form.name.value = p.name || '';
  form.code.value = p.code || '';
  form.mcu.value = p.mcu || '';
  renderTagEditor(p.tags);
  form.status.value = p.status || 'active';
  form.note.value = p.note || '';
  form.remark.value = p.remark || '';
  syncEditHwInputs();
}

/** 表单「当前工程」两个输入框跟随选中的硬件工程。
 *  用户 2026-09-29：「不要右上角的『当前工程：xxxx』」→ 那条标题（#edit-hw-caption）已从 HTML 删除。 */
function syncEditHwInputs() {
  const h = editHw();
  const pro = $('#in-kicad-pro');
  const root = $('#in-kicad-root');
  if (pro) pro.value = h?.projectFile || '';
  if (root) root.value = h?.rootDir || '';
}

/** 表单里没有硬件工程时自动建一个（浏览/扫描按钮不至于无处可写）。 */
function ensureEditHw() {
  if (!state.editHardware.length) {
    state.editHardware.push({ name: '', projectFile: '', rootDir: '', sheets: [], pcbs: [] });
    state.editHwIndex = 0;
  }
  return state.editHardware[state.editHwIndex];
}

/** 记下「项目台账」页当前的滚动位置（用户 2026-09-29 第 6 条：点添加/删除后本页会跳回最上方）。
 *  滚动容器是 #view-projects（overflow:auto），个别情况下也会走 document 滚动，两个都记。 */
function captureScroll() {
  const view = $('#view-projects');
  const sc = document.scrollingElement || document.documentElement;
  return { view: view ? view.scrollTop : 0, doc: sc ? sc.scrollTop : 0 };
}
/** 还原 captureScroll() 记下的位置：立刻一次 + 下一帧一次 + 60ms 后一次（等重排落定）。 */
function restoreScroll(keep) {
  if (!keep) return;
  const apply = () => {
    const view = $('#view-projects');
    if (view) view.scrollTop = keep.view;
    const sc = document.scrollingElement || document.documentElement;
    if (sc) sc.scrollTop = keep.doc;
  };
  apply();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(apply);
  setTimeout(apply, 60);
}

/** 只重画硬件工程列表（不动 #in-kicad-* 输入框，避免打字时光标跳动）。
 *  用户 2026-09-29 的五条改在这里：① 去掉选择圆点，名字框直接排最左、点击即选中；
 *  ② 行内不再显示工程文件路径（右侧「工程文件」已经有了）；③ 去掉「编辑图纸」按钮；
 *  ④ 名字框右侧加「重命名」（点它才进入可编辑态，平时只读）；⑤ 行尾的 ✕ 换成「删除」。 */
function renderHwListRows() {
  const hwUl = $('#edit-hardware');
  if (!hwUl) return;
  hwUl.innerHTML = '';
  if (!state.editHardware.length) {
    // 用户 2026-11-03：「如果无硬件工程，不要显示无硬件工程这行字」——空列表就是空着
    return;
  }
  state.editHardware.forEach((item, idx) => {
    const li = document.createElement('li');
    if (idx === state.editHwIndex) li.classList.add('active');
    const renaming = state.hwRenaming === idx;
    li.innerHTML = `
      <input class="name" placeholder="${t('工程名')}" title="${t('点击选中该工程')}" ${renaming ? '' : 'readonly'} />
      <button type="button" class="btn small ghost rename-btn">${t('重命名')}</button>
      <button type="button" class="btn small del-btn" title="${t('删除')}">${TRASH_SVG}</button>`;
    const nameEl = li.querySelector('.name');
    nameEl.value = item.name || '';
    const pick = () => {
      state.editHwIndex = idx;
      state.hwRenaming = null;
      renderEditLists();
    };
    // 点名字框 = 选中该工程（改名走右边的「重命名」按钮），所以先把默认的聚焦/光标行为拦掉
    nameEl.addEventListener('mousedown', (ev) => {
      if (state.hwRenaming !== idx) { ev.preventDefault(); pick(); }
    });
    nameEl.addEventListener('focus', () => { if (state.hwRenaming !== idx) pick(); });
    nameEl.addEventListener('input', (ev) => {
      item.name = ev.target.value;
      if (state.editHwIndex === idx) syncEditHwInputs();
    });
    nameEl.addEventListener('blur', () => {
      if (state.hwRenaming !== idx) return;
      state.hwRenaming = null;
      renderHwListRows();
    });
    nameEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === 'Escape') { ev.preventDefault(); nameEl.blur(); }
    });
    li.querySelector('.rename-btn').addEventListener('click', () => {
      state.editHwIndex = idx;
      state.hwRenaming = idx;
      renderEditLists();          // 重画后 renderHwListRows 会把这一行的名字框聚焦并全选
    });
    li.querySelector('.del-btn').addEventListener('click', () => {
      const keep = captureScroll();
      state.editHardware.splice(idx, 1);
      if (state.editHwIndex >= state.editHardware.length) {
        state.editHwIndex = Math.max(0, state.editHardware.length - 1);
      }
      if (state.hwRenaming === idx) state.hwRenaming = null;
      renderEditLists();
      restoreScroll(keep);
    });
    hwUl.appendChild(li);
  });
  // 「重命名」进来的那一行：聚焦 + 全选，直接就能改名
  if (state.hwRenaming !== null) {
    const el = hwUl.querySelector('li.active .name');
    if (el && !el.readOnly) { el.focus(); el.select(); }
  }
}

/* ================= 软件行 · 使用的扩展（用户 2026-12-10） =================
 * 每个软件工程可以选「设置 → 扩展」里导入过的扩展；null/未设置 = 默认全不选（用户 2026-12-16），
 * 需要用户手动勾选；[] = 全不选；数组 = 仅这些。
 * 切换软件工程/项目时按这里的集合启停（扩展目录挪进/挪出 extensions-off），工作台进程不重启。 */
async function fillSwExtChoices() {
  const token = (state.swExtToken = (state.swExtToken || 0) + 1);
  try {
    const r = eproject.vscodium?.extProfiles ? await eproject.vscodium.extProfiles() : null;
    if (token !== state.swExtToken) return;
    state.swExtItems = (r && r.items) || [];
  } catch {
    if (token === state.swExtToken) state.swExtItems = [];
  }
  // 清单回来后重画一次（计数/开关状态）；正在这一块里打字就不重画，免得光标跳。
  const ae = document.activeElement;
  const typing = ae && ae.closest && ae.closest('#edit-software') && /^(INPUT|TEXTAREA)$/.test(ae.tagName);
  if (!typing && $('#project-form') && !$('#project-form').classList.contains('hidden')) {
    const keep = captureScroll();
    renderEditLists();
    restoreScroll(keep);
  }
}
function swExtChoices() {
  return Array.isArray(state.swExtItems) ? state.swExtItems : [];
}
function swExtSelectedIds(item, choices) {
  // 用户 2026-12-16：未设置（null）默认全不选，需要用户手动勾选；只有显式数组才启用。
  if (!Array.isArray(item.extensions)) return [];
  const set = new Set(item.extensions.map((x) => String(x).toLowerCase()));
  return choices.filter((c) => set.has(c.id)).map((c) => c.id);
}

/* 2026-12-12 用户：扩展选择从「行下方展开」改成弹窗（IDE 输入框的位置换成这个按钮）。 */
let swExtDialog = null;

function closeSwExtDialog() {
  if (!swExtDialog) return;
  const { overlay, onKey, restoreFocus } = swExtDialog;
  document.removeEventListener('keydown', onKey);
  overlay.remove();
  swExtDialog = null;
  if (restoreFocus && restoreFocus.isConnected) restoreFocus.focus();
}

function openSwExtDialog(item, choices, onCount) {
  closeSwExtDialog();
  const overlay = document.createElement('div');
  overlay.className = 'sw-ext-modal';
  const card = document.createElement('div');
  card.className = 'sw-ext-dialog';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', t('使用的扩展'));

  const head = document.createElement('div');
  head.className = 'sw-ext-head';
  const title = document.createElement('span');
  title.className = 'sw-ext-title';
  title.textContent = t('使用的扩展');
  const count = document.createElement('span');
  count.className = 'sw-ext-badge';
  const applyAllBtn = document.createElement('button');
  applyAllBtn.type = 'button';
  applyAllBtn.className = 'btn small';
  applyAllBtn.textContent = t('全部应用');
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'sw-ext-close';
  closeBtn.title = t('关闭');
  closeBtn.setAttribute('aria-label', t('关闭'));
  closeBtn.textContent = '×';
  head.append(title, count, applyAllBtn, closeBtn);

  const list = document.createElement('div');
  list.className = 'sw-ext-list';
  const on = new Set(swExtSelectedIds(item, choices));
  const switches = new Map();

  const refresh = () => {
    item.extensions = choices.map((c) => c.id).filter((id) => on.has(id));
    for (const [id, sw] of switches) sw.setAttribute('aria-checked', on.has(id) ? 'true' : 'false');
    count.textContent = choices.length ? `${on.size}/${choices.length}` : String(on.size);
    if (typeof onCount === 'function') onCount();
  };

  if (!choices.length) {
    const empty = document.createElement('p');
    empty.className = 'sw-ext-empty';
    empty.textContent = t('还没有导入扩展');
    list.appendChild(empty);
  } else {
    for (const c of choices) {
      const row = document.createElement('div');
      row.className = 'ext-row sw-ext-item';
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'ext-sw';
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', on.has(c.id) ? 'true' : 'false');
      sw.setAttribute('aria-label', c.name || c.id);
      const knob = document.createElement('span');
      knob.className = 'ext-sw-knob';
      sw.appendChild(knob);
      const name = document.createElement('span');
      name.className = 'ext-name';
      name.textContent = c.name || c.id;
      const idEl = document.createElement('code');
      idEl.className = 'mono ext-id';
      idEl.textContent = `${c.id}@${c.version || ''}`;
      sw.addEventListener('click', () => {
        if (on.has(c.id)) on.delete(c.id);
        else on.add(c.id);
        refresh();
      });
      switches.set(c.id, sw);
      row.append(sw, name, idEl);
      list.appendChild(row);
    }
  }

  applyAllBtn.disabled = !choices.length;
  applyAllBtn.addEventListener('click', async () => {
    const ids = swExtSelectedIds(item, choices);
    const pending = uiConfirm(t('是否应用到此项目内全部软件工程，直接关闭仅应用于当前工程。'), { danger: false });
    // uiConfirm 的 .modal 默认 z-index 60；扩展弹窗是 95，二次确认必须盖在它上面
    const modals = document.querySelectorAll('.modal');
    const confirmBox = modals[modals.length - 1];
    if (confirmBox) confirmBox.style.zIndex = '100';
    const yes = await pending;
    if (!yes) return;
    // 只改当前项目的编辑副本（state.editSoftware），不碰其他项目；保存时也只提交当前项目
    for (const sw of state.editSoftware) sw.extensions = ids.slice();
    closeSwExtDialog();
    renderEditLists();
  });
  closeBtn.addEventListener('click', () => closeSwExtDialog());
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) closeSwExtDialog();
  });
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSwExtDialog();
    }
  };
  card.append(head, list);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  swExtDialog = { overlay, onKey, restoreFocus: document.activeElement };
  document.addEventListener('keydown', onKey);
  refresh();
  closeBtn.focus();
}

function renderEditLists() {
  closeSwExtDialog();
  const h = editHw();
  const mkDoc = (arr, kind) => {
    const ul = kind === 'sheet' ? $('#edit-sheets') : $('#edit-pcbs');
    ul.innerHTML = '';
    arr.forEach((item, idx) => {
      const li = document.createElement('li');
      // 用户 2026-09-29：✕ → 「删除」按钮
      li.innerHTML = `<input class="name" placeholder="${t('名称')}" /><input class="file mono" placeholder="${t('文件路径')}" /><button type="button" class="btn small del-btn" title="${t('删除')}">${TRASH_SVG}</button>`;
      li.querySelector('.name').value = item.name || '';
      li.querySelector('.file').value = item.file || '';
      li.querySelector('.name').addEventListener('input', (e) => (arr[idx].name = e.target.value));
      li.querySelector('.file').addEventListener('input', (e) => (arr[idx].file = e.target.value));
      li.querySelector('.del-btn').addEventListener('click', () => {
        const keep = captureScroll();
        arr.splice(idx, 1);
        renderEditLists();
        restoreScroll(keep);
      });
      ul.appendChild(li);
    });
  };
  mkDoc(h?.sheets || [], 'sheet');
  mkDoc(h?.pcbs || [], 'pcb');

  renderHwListRows();

  const swUl = $('#edit-software');
  swUl.innerHTML = '';
  const choices = swExtChoices();
  state.editSoftware.forEach((item, idx) => {
    const li = document.createElement('li');
    li.className = 'sw-row';
    const line = document.createElement('div');
    line.className = 'sw-line';
    line.innerHTML = `
      <input class="name" placeholder="${t('软件名')}" style="max-width:140px" />
      <input class="file rootDir" placeholder="${t('软件根目录')}" />
      <input class="file ver" placeholder="${t('版本号')}" style="max-width:110px" />
      <button type="button" class="btn small del-btn" title="${t('删除')}">${TRASH_SVG}</button>`;
    const q = (s) => line.querySelector(s);
    q('.name').value = item.name || '';
    q('.rootDir').value = item.rootDir || '';
    q('.ver').value = item.version || '';
    q('.name').addEventListener('input', (e) => (state.editSoftware[idx].name = e.target.value));
    q('.rootDir').addEventListener('input', (e) => (state.editSoftware[idx].rootDir = e.target.value));
    q('.ver').addEventListener('input', (e) => (state.editSoftware[idx].version = e.target.value));

    // 2026-12-12 用户：用「扩展选择」取代原来的 IDE 输入框；点按钮弹窗选，不在行下方展开。
    const extBtn = document.createElement('button');
    extBtn.type = 'button';
    extBtn.className = 'btn small sw-ext-pick';
    extBtn.title = t('使用的扩展');
    const extLabel = document.createElement('span');
    extLabel.textContent = t('扩展');
    const extBadge = document.createElement('span');
    extBadge.className = 'sw-ext-badge';
    const updateBadge = () => {
      const n = swExtSelectedIds(item, choices).length;
      extBadge.textContent = choices.length ? `${n}/${choices.length}` : String(n);
    };
    updateBadge();
    extBtn.append(extLabel, extBadge);
    extBtn.addEventListener('click', () => openSwExtDialog(item, choices, updateBadge));
    line.insertBefore(extBtn, q('.del-btn'));

    q('.del-btn').addEventListener('click', () => {
      closeSwExtDialog();
      const keep = captureScroll();
      state.editSoftware.splice(idx, 1);
      renderEditLists();
      restoreScroll(keep);
    });
    li.append(line);
    swUl.appendChild(li);
  });

  syncEditHwInputs();
}

async function saveForm(ev) {
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  const form = $('#project-form');
  const payload = {
    name: form.name.value.trim(),
    code: form.code.value.trim(),
    mcu: form.mcu.value.trim(),
    tags: collectTags(),
    status: form.status.value,
    note: form.note.value,
    remark: form.remark.value,
    hardware: state.editHardware
      .map((h) => ({
        ...h,
        sheets: (h.sheets || []).filter((s) => s.file),
        pcbs: (h.pcbs || []).filter((s) => s.file),
      }))
      .filter((h) => h.name || h.projectFile || h.rootDir || h.sheets.length || h.pcbs.length),
    software: state.editSoftware.filter((s) => s.rootDir || s.name),
  };
  if (!payload.name) { toast(t('请填写项目名称'), 'err'); return false; }
  let createdId = null;
  try {
    if (state.editingId) {
      await eproject.store.updateProject(state.editingId, payload);
      toast(t('已更新'), 'ok');
    } else {
      const created = await eproject.store.createProject(payload);
      createdId = created.id;
      toast(t('已创建'), 'ok');
    }
    closeSwExtDialog();
    await reloadProjects();
    $('#project-form').classList.add('hidden');
    $('#dashboard-empty').classList.remove('hidden');
    state.hwRenaming = null;
    projectEditBase = null; // 已保存，不再是编辑态
    renderProjectCard();
    // 新项目不能先写 state.selectedId：selectProject 靠它判断旧项目并释放旧锁。
    await selectProject(createdId || state.selectedId, { force: true, _skipGuard: true });
    showView('projects');
    return true;
  } catch (err) {
    toast(String(err.message || err), 'err');
    return false;
  }
}

/** 就地重扫某个目录，把图纸/PCB 列表换新（不弹框、不改名除非名字还是自动名）。
 *  返回 { ok, sheets, pcbs } 或 { ok:false, message }，由调用方决定提示语。
 *  改名规则（用户 2026-09-29）：名字 = 文件目录最下级；「自动名」包括空、旧目录最下级、
 *  以及老口径留下的 KiCad 标题/baseName（如「water monitor top module」）——这几种会被纠成目录名；
 *  用户点过「重命名」的其它名字一律不动。 */
async function applyScanDir(h, dir) {
  const result = await eproject.kicad.scanDir(dir);
  if (!result.ok) return { ok: false, message: result.message };
  const keep = captureScroll();
  const leaf = folderLeaf(dir, basename(dir));
  const prevLeaf = folderLeaf(h.rootDir || '', '');
  h.rootDir = dir;
  if (result.projectFile) h.projectFile = result.projectFile;
  h.sheets = result.sheets || [];
  h.pcbs = result.pcbs || [];
  let info = null;
  if (result.projectFile) {
    const r = await eproject.kicad.inspectProject(result.projectFile);
    if (r.ok) {
      info = r;
      h.sheets = r.sheets || h.sheets;
      h.pcbs = r.pcbs || h.pcbs;
    }
  }
  const autoNames = [prevLeaf, info && info.title, info && info.baseName].filter(Boolean);
  if (!h.name || autoNames.includes(h.name)) h.name = leaf;
  renderEditLists();
  restoreScroll(keep);
  return { ok: true, sheets: (h.sheets || []).length, pcbs: (h.pcbs || []).length };
}

async function scanKicadIntoForm() {
  const h = ensureEditHw();
  const dir = await eproject.dialog.pickDir({ title: t('选择文件目录（扫描全部图纸/PCB）') });
  if (!dir) return;
  const r = await applyScanDir(h, dir);
  if (!r.ok) return toast(r.message || t('扫描失败'), 'err');
  const form = $('#project-form');
  if (form && !form.name.value) form.name.value = folderLeaf(dir, '');
}

/* ================= launch result log ================= */

function report(results) {
  const arr = Array.isArray(results) ? results : [results];
  arr.forEach((r) => {
    appendLog(r);
    toast(r.message || (r.ok ? 'OK' : t('失败')), r.ok ? 'ok' : 'err');
  });
}

async function openExtVscode() {
  // V3.0 full fusion: software editing is always the embedded VSCodium workbench
  const sw = getActiveSw();
  if (!sw?.rootDir) {
    return toast(t('请先为项目关联软件根目录，再进入 VSCodium 工作台'), 'err');
  }
  await ensureVscodiumForActiveSw();
  toast(t('软件编辑已完全交给内嵌 VSCodium'), 'ok');
}

async function runBuildCommand() {
  const sw = getActiveSw();
  const cmd = $('#build-cmd').value.trim();
  const out = $('#build-out');
  if (!sw?.rootDir) return toast(t('请先选择带软件目录的项目'), 'err');
  if (!cmd) return toast(t('请输入构建命令'), 'err');
  out.textContent = t('在 {dir}\n$ {cmd}\n…运行中', { dir: sw.rootDir, cmd });
  const r = await eproject.launch.runCommand(sw.rootDir, cmd);
  out.textContent = r.output || (r.ok ? t('完成') : t('失败'));
  toast(r.ok ? t('构建命令完成') : t('构建失败 (code={c})', { c: r.code }), r.ok ? 'ok' : 'err');
  appendLog({ ok: r.ok, tool: 'build', message: `${cmd} → ${r.code}` });
}

function appendLog(entry) {
  const ts = new Date(entry.ts || Date.now()).toLocaleTimeString();
  const line = `[${ts}] [${entry.tool || '?'}] ${entry.ok ? 'OK' : 'FAIL'} — ${entry.message || ''}${entry.target ? `\n  → ${entry.target}` : ''}`;
  state.logs.push(line);
}

/* ================= settings / tools ================= */

// 状态栏不再显示「工具」自检段（VSCodium ✓ · KiCad ✓ · cli ✓）——工具状态只在 设置 → 内置工具 里看，
// 所以原来的 renderStatusTools() 已删除（2026-09-24 用户要求右上角右下角不再显示）。
async function refreshTools() {
  state.tools = await eproject.launch.detect();
  const tools = state.tools;
  $('#tools-detect-text').textContent =
    `VSCodium(内嵌): ${state.vscodium.baseUrl || t('内嵌工作台')}\nKiCad(${tools.kicadCustom ? '本地安装' : '内置'}): ${tools.kicadPath || t('未找到')}\nkicad-cli: ${tools.kicadCliPath || t('未找到')}`;
  $('#tools-detect-text').style.whiteSpace = 'pre-wrap';
  $('#tools-detect-text').style.fontFamily = 'Consolas, monospace';
  $('#tools-detect-text').style.fontSize = '11px';

  // settings → 内置工具: read-only view of the paths that are actually in effect
  const ro = (id, value) => {
    const el = $(id);
    if (el) el.textContent = value || t('未找到');
  };
  // 只显示「KiCad 安装目录」（用户 2026-10-11：不需要显示 .exe；exe 由主进程在选中目录里自动找）
  ro('#ro-kicad-root', tools.kicadRoot);
  ro('#ro-vscodium', state.vscodium.baseUrl || t('内嵌工作台'));
  /* 2026-10-25：没有内置那份 KiCad 了，「恢复内置」按钮已删（KiCad 只有本机这一条路）。 */
}

/** 设置 → 内置工具的状态小球（用户 2026-10-11：「测试状态用灰色红色绿色小球来表示」）。
 *  沿用 .ai-dot 那套配色：灰（off/未测）、黄（busy/测试中）、绿（on/有效）、红（err/无效）。 */
function setToolsDot(sel, state, title) {
  const d = $(sel);
  if (!d) return;
  d.dataset.state = state || 'off';
  if (title) d.title = title;
}

/** 设置 → 内置工具：「测试」——真跑一遍（kicad-cli version + 工作台 URL 探测），结果落到两枚小球上。
 *  没拿到结果也算失败（红），别让球停在黄上骗人。 */
async function testTools() {
  setToolsDot('#ro-kicad-dot', 'busy', t('测试中…'));
  setToolsDot('#ro-vscode-dot', 'busy', t('测试中…'));
  await refreshTools();   // 先按当前设置刷新显示的路径
  let r = null;
  try {
    r = await eproject.kicad.test();
  } catch (e) {
    r = null;
  }
  if (!r) {
    setToolsDot('#ro-kicad-dot', 'err', t('测试失败：{msg}', { msg: 'ipc' }));
    setToolsDot('#ro-vscode-dot', 'err', t('测试失败：{msg}', { msg: 'ipc' }));
    return null;
  }
  const k = r.kicad || {};
  setToolsDot(
    '#ro-kicad-dot',
    k.state === 'on' ? 'on' : 'err',
    k.state === 'on'
      ? t('测试通过：KiCad {v}（{ms}ms）', { v: k.version || '', ms: k.ms || 0 })
      : t('测试失败：{msg}', { msg: k.detail === 'no-cli' ? t('没找到 kicad-cli') : k.detail || t('未知原因') })
  );
  const v = r.vscodium || {};
  setToolsDot(
    '#ro-vscode-dot',
    v.state === 'on' ? 'on' : 'err',
    v.state === 'on'
      ? t('测试通过：工作台有应答（HTTP {code}）', { code: v.status || 0 })
      : t('测试失败：{msg}', { msg: v.detail === 'not-running' ? t('工作台没在跑') : t('没有应答') })
  );
  return r;
}

/* ================= 设置 → 扩展（用户 2026-10-12，第 3 版） =================
 * 口径（用户原话）：
 *  「审查 open vsx 和 MS 商城都有的拓展才允许导入，如果是 MS 商城独有的不允许导入」
 *  「如果不能导入的在这里直接不要显示这个拓展」
 *  「勾选框换成图二这种 UI，已导入使用绿球替代（绿球表示导入，红球表示有问题，没导入则没有球）」
 *  「共几条放在上方按钮同一行，不要审查按钮，点击扫描自动审查」
 *  「导入和移除变成导入，按照当前勾选的导入，以前导入但现在没有勾选的直接移除」
 * 后端 lib/extImport.js：扫本机 ~/.vscode/extensions → 查两个市场（7 天缓存）→ 只放行都查得到的；
 * 导入 = profile 里建目录联接（不复制、不占空间）+ 登记 extensions.json；导入/移除后重启一次工作台才生效。 */
state.ext = state.ext || { items: [], want: new Map(), root: '', reviewing: false, busy: false, gen: 0 };

/** 能导入的 = 审查通过（Open VSX 和 MS 商城都查得到）；不能导入的根本不上屏。 */
function extImportable() {
  return (state.ext.items || []).filter((x) => x.review && x.review.allow === true);
}

/** 行 = 开关（图二那款）+ 显示名 + id@版本 + 状态球。
 *  球：绿 = 已导入且一致（profile 里有那一份 + extensions.json 有登记 + 状态里有记录）；
 *      红 = 有那一份但对不上；没导入 = 没有球（留一个等宽占位保持对齐）。 */
function extRowHtml(r) {
  const on = state.ext.want.get(r.id) === true;
  const dot =
    r.status === 'ok'
      ? `<span class="ext-dot ok" title="${t('已导入')}"></span>`
      : r.status === 'bad'
        ? `<span class="ext-dot bad" title="${t('已导入但有异常（联接 / 登记 / 记录对不上）')}"></span>`
        : '<span class="ext-dot"></span>';
  return `<div class="ext-row" data-id="${r.id}">
      <button class="ext-sw" role="switch" aria-checked="${on ? 'true' : 'false'}" data-id="${r.id}" aria-label="${r.displayName || r.name}"><span class="ext-sw-knob"></span></button>
      <span class="ext-name" title="${r.folder}">${r.displayName || r.name}</span>
      <code class="mono ext-id">${r.id}@${r.version}${r.platform ? ' \u00b7 ' + r.platform : ''}</code>
      ${dot}
    </div>`;
}

function extCounts() {
  const items = extImportable();
  return { n: items.length, on: items.filter((x) => state.ext.want.get(x.id) === true).length };
}

/** 计数写在按钮行右端（用户：「共几几条放在上方按钮同一行」）。 */
function setExtCount(note) {
  const el = $('#ext-count');
  if (!el) return;
  const c = extCounts();
  el.textContent = note || t('共 {n} 条 · 已选 {c}', { n: c.n, c: c.on });
}

function renderExtList() {
  const box = $('#ext-list');
  if (!box) return;
  const items = extImportable();
  box.innerHTML = items.length
    ? items.map(extRowHtml).join('')
    : `<p class="form-sub">${state.ext.reviewing ? t('审查中…') : t('没有可导入的扩展')}</p>`;
  if (!box.dataset.wired) {
    box.dataset.wired = '1';
    // 事件委托：列表每次重画都不用重新绑
    box.addEventListener('click', (e) => {
      const sw = e.target.closest('.ext-sw');
      if (!sw) return;
      const on = sw.getAttribute('aria-checked') !== 'true';
      sw.setAttribute('aria-checked', on ? 'true' : 'false');
      state.ext.want.set(sw.dataset.id, on);
      if (typeof epPopSet !== 'undefined' && epPopSet.open) epPopSet.extDirty = true;
      setExtCount();
    });
  }
  setExtCount();
}

/** 扫描：开关按磁盘现状回填（界面上已经改过的不覆盖）；需要时顺手自动审查一次。
 *  opts.review=true（用户手点「扫描」）→ 强制重查两个市场；否则命中 7 天缓存就不联网。 */
async function scanExtensions(opts = {}) {
  const my = ++state.ext.gen; // 代次：并发扫描时只有最后一次允许落结果
  const r = await eproject.ext.scan();
  if (my !== state.ext.gen) return r; // 有更新的扫描在后面 → 这条丢弃，别把列表盖回旧快照
  state.ext.items = (r && r.items) || [];
  state.ext.root = (r && r.root) || '';
  for (const it of state.ext.items) {
    if (!state.ext.want.has(it.id)) state.ext.want.set(it.id, it.linked === true);
  }
  renderExtList();
  const stale = state.ext.items.filter((x) => !x.review);
  if ((opts.review || stale.length) && !state.ext.reviewing) await reviewExtensions(!!opts.review);
  return r;
}

/** 审查两个市场（后端按 id@版本 缓存 7 天）。force=true 才真重查。 */
async function reviewExtensions(force) {
  if (state.ext.reviewing) return null;
  state.ext.reviewing = true;
  const my = state.ext.gen;
  setExtCount(t('审查中…'));
  try {
    const ids = (state.ext.items || []).map((x) => x.id);
    const r = await eproject.ext.review(ids, !!force);
    if (my !== state.ext.gen) return r; // 期间又扫过一轮 → 这批结论作废
    const res = (r && r.results) || {};
    for (const it of state.ext.items) if (res[it.id]) it.review = res[it.id];
    renderExtList();
    return r;
  } finally {
    state.ext.reviewing = false;
  }
}

/** 「导入」= 把界面上的开关状态同步成磁盘现状：勾了还没导入的建联接，以前导入但现在没勾的直接移除。 */
async function applyExtensions() {
  if (state.ext.busy) return;
  const items = extImportable();
  // on：勾上但状态不是「绿」的 —— 包括还没导入的，也包括有那一份但联接/登记/记录对不上的（顺手修好）；
  // off：以前导入但现在没勾的 —— 直接移除。
  const on = items.filter((x) => state.ext.want.get(x.id) === true && x.status !== 'ok').map((x) => x.id);
  const off = items.filter((x) => state.ext.want.get(x.id) !== true && x.linked).map((x) => x.id);
  if (!on.length && !off.length) {
    setExtCount(t('没有变化'));
    if (typeof epPopSet !== 'undefined') epPopSet.extDirty = false;
    return;
  }
  state.ext.busy = true;
  setExtCount(t('导入中…'));
  try {
    const r = await eproject.ext.apply(on, off);
    if (!r || !r.ok) {
      toast(t('导入失败：{msg}', { msg: (r && r.error) || 'ipc' }), 'err');
      await scanExtensions();
      return;
    }
    const refused = r.refused || [];
    for (const id of r.imported || []) state.ext.want.set(id, true);
    for (const id of r.removed || []) state.ext.want.set(id, false);
    if (typeof epPopSet !== 'undefined') epPopSet.extDirty = false;
    await scanExtensions();
    const a = (r.imported || []).length;
    const b = (r.removed || []).length;
    setExtCount(
      refused.length
        ? t('已导入 {a} 条 · 已移除 {b} 条（挡下 {m} 条：{why}）', { a, b, m: refused.length, why: refused[0].label })
        : t('已导入 {a} 条 · 已移除 {b} 条', { a, b })
    );
    if (a || b) await restartWorkbenchForExtensions();
  } finally {
    state.ext.busy = false;
  }
}

/** 扩展目录是在 code-server 启动时扫的 → 重启一次工作台让改动生效；完事把计数收回默认文案。 */
async function restartWorkbenchForExtensions() {
  // 导入/移除后「已导入清单」和上一轮应用的集合都变了：缓存清掉，下次 ensure 重新按项目集合摆盘。
  state.swExtItems = null;
  state.vscodium.extKey = null;
  try {
    const sw = getActiveSw() || {};
    await eproject.vscodium.restart({ root: sw.rootDir || '' });
    await ensureVscodiumForActiveSw({ force: true, root: sw.rootDir || '' });
  } catch (e) {
    /* 重启失败不影响导入结果，计数行已经说明 */
  }
  setExtCount();
}

/** 换过 KiCad 安装目录之后：SVG/几何缓存都是上一份 KiCad 产出的，清掉并重渲染当前图纸。
 *  kicad-cli 的路径在主进程每次导出时现取（launch.detectTools()），所以不用重启应用。 */
async function afterKicadRootChanged() {
  await refreshTools();
  testTools().catch(() => {});   // 换了 KiCad 就重新测一遍，小球立刻反映新路径有没有效
  try {
    hwSvgCache.clear();
    hwMetaCache.clear();
    if (state.activeHw) await selectHwDoc(state.activeHw.kind, { ...state.activeHw });
    warmHwCache().catch(() => {});
  } catch (e) { /* 硬件区没开就算了 */ }
}

async function loadSettingsForm() {
  state.settings = await eproject.store.getSettings();
  // 语言：EProject 界面（zh/en）与内嵌 VSCodium（zh-cn/en）
  $('#set-ui-lang').value = state.settings.uiLang === 'en' ? 'en' : 'zh';
  $('#set-vscode-lang').value = state.settings.vscodeLang === 'en' ? 'en' : 'zh-cn';
  // 快捷键：草稿从当前配置起，输入框录制后点「保存」才落库
  state.shortcutDraft = { ...(state.settings.shortcuts || {}) };
  syncShortcutInputs();
  const hwModeSel = $('#set-hw-shortcut-mode');
  if (hwModeSel) hwModeSel.value = state.settings.hwLayoutShortcutMode === 'cycle' ? 'cycle' : 'toggle';
  // VSCodium 主题（外观）：选项来自主进程磁盘枚举，当前值来自工作台 settings.json
  await loadThemeOptions();
  // KiCad 图纸主题（外观）：选项来自主进程枚举（内置 + 用户 colors/*.json）
  await loadKiCadThemeOptions();
  // 硬件区背景（外观）：深色/浅色，默认深色
  applyHwBackdrop();
  // 核显加速（外观）：默认开（那行说明已按用户要求删掉，只剩勾选框）
  applyGpuAccel();
  // 2026-12-13 用户：删掉「侧边功能区」调整功能，固定左侧
  // 上面这些值/选项都灌完之后，再把每个原生 select 升成自绘下拉（.ai-sel，和 AI 栏那两条同一套）
  try { uiUpgradeSettingsSelects(); } catch (e) { /* ignore */ }
  // 工具路径不再提供外部配置（KiCad 内置 + 内嵌 VSCodium），刷新只读展示
  await refreshTools();
  // 打开设置页就自动测一次（小球立刻反映「有效/无效」，用户不必非得点「测试」）
  testTools().catch(() => {});
  // 设置 → 扩展：打开设置页就扫一遍本机 ~/.vscode/extensions（只读本地目录，很快；审查要连网，得点按钮）
  scanExtensions().catch(() => {});
  if (state.info) {
    // 关于第一行：只有版本号（用户 2026-10-12：「此处不要点WIN32」）
    $('#about-text').textContent = `EProject ${state.info.productVersion || 'Beta V0.1.1'}`;
    // 第二行：版本发布时间（package.json 的 releaseDate）
    $('#about-release').textContent = state.info.releaseDate
      ? t('版本发布时间：{date}', { date: state.info.releaseDate })
      : '';
  }
}

/** 设置 → 外观：内嵌 VSCodium 颜色主题选项（内置 + 已装扩展，全部来自磁盘枚举）。 */
async function loadThemeOptions() {
  const sel = $('#set-vscode-theme');
  if (!sel || !eproject?.vscodium?.listThemes) return;
  try {
    const r = await eproject.vscodium.listThemes();
    const themes = (r && r.themes) || [];
    const current = (r && r.current) || '';
    sel.textContent = '';
    const add = (value, label) => {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = label;
      sel.appendChild(o);
      return o;
    };
    add('', t('默认'));
    const groups = [
      { match: (u) => u === 'vs-dark', label: t('深色') },
      { match: (u) => u === 'vs', label: t('浅色') },
      { match: (u) => String(u).startsWith('hc'), label: t('高对比') },
    ];
    for (const g of groups) {
      const items = themes.filter((x) => g.match(x.uiTheme || ''));
      if (!items.length) continue;
      const og = document.createElement('optgroup');
      og.label = g.label;
      for (const x of items) {
        const o = document.createElement('option');
        o.value = x.id;
        o.textContent = x.label || x.id;
        og.appendChild(o);
      }
      sel.appendChild(og);
    }
    // 当前值不在清单里（扩展被卸载/手写配置）→ 保留原始占位，避免 select 悄悄回退到默认
    if (current && !Array.from(sel.options).some((o) => o.value === current)) add(current, current);
    sel.value = current || '';
  } catch (err) {
    console.warn('listColorThemes failed', err);
  }
}

/**
 * 硬件区背景（图纸外侧的画布，不含图纸本身）：dark默认/ light，真源 settings.hwBackdrop。
 * 只给 #hw-preview 与浮动查看器 #float-body 加 .bg-dark/.bg-light，由 CSS 变量 --hw-backdrop 驱动。
 */
function hwBackdrop() {
  const v = state.settings && state.settings.hwBackdrop;
  return v === 'light' ? 'light' : 'dark';
}
function applyHwBackdrop(mode = hwBackdrop()) {
  const dark = mode !== 'light';
  for (const el of [$('#hw-preview'), $('#hw-preview-2'), $('#float-body')]) {
    if (!el) continue;
    el.classList.toggle('bg-dark', dark);
    el.classList.toggle('bg-light', !dark);
  }
  const sel = $('#set-hw-backdrop');
  if (sel) sel.value = dark ? 'dark' : 'light';
  return dark ? 'dark' : 'light';
}

/**
 * 核显加速（**设置 → 外观 → 核显加速**；原来那栏是「性能」，2026-10-11 整栏删掉、这个勾选框挪进外观），
 * 真源 settings.gpuAccel（默认开）。
 *
 * 主进程只在**启动时**读它一次（Electron 只接受 ready 之前的
 * disableHardwareAcceleration()，见 main.js），所以这里只做一件事：**把勾选状态回填**。
 * 用户 2026-10-11：「不要下方的文字介绍」—— 原来紧跟其后的那行
 * 「当前生效：已开启 / 已关闭（仅 CPU）/ 重启后生效」（`#gpu-accel-note`）已连同 i18n 三条文案一起删除，
 * 这里不再写任何说明文字。切换本身即时落库、不弹提示（切换类操作一律不弹）。
 */
function gpuAccelEnabled() {
  return !(state.settings && state.settings.gpuAccel === false);
}
function applyGpuAccel(on = gpuAccelEnabled()) {
  const cb = $('#set-gpu-accel');
  if (cb) cb.checked = Boolean(on);
  return Boolean(on);
}

/** 设置 → 外观：KiCad 图纸主题（内置 + 用户 colors/*.json，全部来自主进程枚举）。 */
async function loadKiCadThemeOptions() {
  const sel = $('#set-kicad-theme');
  if (!sel || !eproject?.kicad?.listThemes) return;
  const current = (state.settings && state.settings.kicadTheme) || 'default';
  try {
    const r = await eproject.kicad.listThemes();
    const items = (r && r.items) || [];
    sel.textContent = '';
    for (const it of items) {
      const o = document.createElement('option');
      o.value = it.id;
      o.textContent = it.source === 'user' ? `${t(it.label)}${t('（用户主题）')}` : t(it.label);
      sel.appendChild(o);
    }
    // 主题文件被删/换了机器 → 保留占位项，避免下拉悄悄回退成默认
    if (current && !Array.from(sel.options).some((o) => o.value === current)) {
      const o = document.createElement('option');
      o.value = current;
      o.textContent = `${current}${t('（已失效）')}`;
      sel.appendChild(o);
    }
    sel.value = current;
    const hint = $('#set-kicad-theme-hint');
    if (hint) {
      hint.textContent = t(
        '用户主题目录：{dir}',
        { dir: (r && r.themeDir) || '—' }
      );
    }
  } catch (err) {
    console.warn('kicad.listThemes failed', err);
  }
}

/* ---------------------------------------------------------------- 自绘下拉（设置页共用 .ai-sel） */
/**
 * 把原生 <select> 换成自绘下拉。结构与样式**完全复用**「对话选择 / 模型下拉」那套 .ai-sel：
 * 展开时框的下两角变直角、列表紧贴框底（上沿直角、下沿同圆角）——用户 2026-10-10：
 * 「设置区域这边的下拉框圆角不符合，要和上面相接，和以前改过的下拉框要求一致」。
 * 原生 select 留在 DOM 里（加 .ui-sel-native 隐藏）当数据源：所有 `$('#id').value` 读取、
 * change 监听、以及「选项动态重灌」都不用改。
 */
const UI_SEL_IDS = ['set-ui-lang', 'set-vscode-lang', 'set-vscode-theme', 'set-kicad-theme', 'set-hw-backdrop', 'set-hw-shortcut-mode'];

function uiSelectWrap(sel) {
  const next = sel && sel.nextElementSibling;
  return next && next.classList && next.classList.contains('ai-sel') ? next : null;
}

function uiSelectCloseAll() {
  document.querySelectorAll('.ai-sel.ui-sel.open').forEach((el) => {
    el.classList.remove('open');
    const menu = el.querySelector('.ai-sel-menu');
    if (menu) menu.classList.add('hidden');
    const btn = el.querySelector('.ai-sel-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  });
}
// 点在自己这条下拉里面（按钮/选项/列表）不收起——收合由各自的处理器负责
document.addEventListener('click', (ev) => {
  if (ev.target && ev.target.closest && ev.target.closest('.ai-sel.ui-sel')) return;
  uiSelectCloseAll();
}, true);

/** 把 <select> 当前的 options/值同步到自绘列表（选项被重灌后就调它）。 */
function uiSelectSync(sel) {
  const wrap = uiSelectWrap(sel);
  if (!wrap) return null;
  const menu = wrap.querySelector('.ai-sel-menu');
  const label = wrap.querySelector('.ai-sel-label');
  const btn = wrap.querySelector('.ai-sel-btn');
  const cur = sel.value;
  const rows = [...sel.options].map((o) => ({ v: o.value, text: o.textContent }));
  menu.innerHTML = '';
  let curText = '';
  for (const r of rows) {
    const isCur = r.v === cur;
    if (isCur) curText = r.text;
    const opt = document.createElement('div');
    opt.className = 'ai-sel-opt' + (isCur ? ' active' : '');
    opt.setAttribute('role', 'option');
    opt.setAttribute('aria-selected', isCur ? 'true' : 'false');
    const sp = document.createElement('span');
    sp.className = 'ai-sel-opt-label';
    sp.textContent = r.text;
    opt.appendChild(sp);
    opt.addEventListener('click', (ev) => {
      ev.stopPropagation();
      uiSelectCloseAll();
      if (sel.value !== r.v) {
        sel.value = r.v;
        sel.dispatchEvent(new Event('change', { bubbles: true }));   // 老逻辑（change 监听）照旧触发
      }
      uiSelectSync(sel);
    });
    menu.appendChild(opt);
  }
  label.textContent = curText || (rows[0] ? rows[0].text : '');
  btn.setAttribute('aria-expanded', wrap.classList.contains('open') ? 'true' : 'false');
  return wrap;
}

/** 幂等：第一次调用建自绘结构，之后每次调用只重新同步选项与当前值。 */
function uiSelectUpgrade(sel) {
  if (!sel || sel.tagName !== 'SELECT') return null;
  if (!uiSelectWrap(sel)) {
    const wrap = document.createElement('div');
    wrap.className = 'ai-sel ui-sel';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-sel-btn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span');
    label.className = 'ai-sel-label';
    const caret = document.createElement('span');
    caret.className = 'ai-sel-caret';
    caret.setAttribute('aria-hidden', 'true');
    btn.append(label, caret);
    const menu = document.createElement('div');
    menu.className = 'ai-sel-menu hidden';
    menu.setAttribute('role', 'listbox');
    wrap.append(btn, menu);
    sel.parentNode.insertBefore(wrap, sel.nextSibling);
    sel.classList.add('ui-sel-native');
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      uiSelectSync(sel);            // 选项可能是异步灌进来的 → 展开前再同步一次，列表永远是最新的
      const wasOpen = wrap.classList.contains('open');
      uiSelectCloseAll();
      if (!wasOpen) {
        wrap.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
        menu.classList.remove('hidden');
      }
    });
  }
  return uiSelectSync(sel);
}

/** 设置页所有下拉一次性升级/刷新（选项是动态灌的那两条也要在灌完之后再调一次）。 */
function uiUpgradeSettingsSelects() {
  for (const id of UI_SEL_IDS) {
    const sel = document.getElementById(id);
    if (sel) uiSelectUpgrade(sel);
  }
  // AI 设置页（AI 设置 → 各条下拉）用同一套：选项由引擎异步灌，展开前会再同步一次
  document.querySelectorAll('#view-ai-settings select').forEach((sel) => uiSelectUpgrade(sel));
}

/** Re-render everything whose text is produced in JS (not static markup). */
function relabelDynamicText() {
  renderProjectList();
  renderWorkspaceChrome();
  renderProjectCard();
  refreshTools();
  loadThemeOptions();
  loadKiCadThemeOptions();
  try { uiUpgradeSettingsSelects(); } catch (e) { /* 选项重灌后同步自绘下拉的选项与当前值 */ }
  try { epPopSetShow(epPopSet.cat); } catch (e) { /* 设置弹窗标题/类别文案随语言刷新 */ }
  applyLayoutBtnLabel?.();
  // 快捷键行的标签与顶部栏按钮文案都是点击后生成的，语言切换后要重刷
  rebuildShortcutRows();
  syncFullscreenUi(state.wsFullscreen);
  setNavCollapsed(state.navCollapsed, { persist: false });   // 导航栏按钮文案同理（2026-10-26）
  // 搜索视图的状态行/结果也是动态生成的
  if (!$('#sidebar-search-panel')?.classList.contains('hidden')) renderSearchView();
  if (state.activeHw) selectHwDoc(state.activeHw.kind, { ...state.activeHw });
  else {
    // 用户 2026-12-12：没加载好时直接纯背景，不显示「选择…」提示
    $('#hw-preview').innerHTML = '';
    refreshHwLayers(); // 没有活动文档 → 图层开关一并收起
  }
}

async function saveSettings() {
  const prev = state.settings || {};
  // 工具路径（本机 KiCad + 内嵌 VSCodium）；语言走保存按钮，主题独立即时生效
  const patch = {
    uiLang: $('#set-ui-lang').value === 'en' ? 'en' : 'zh',
    vscodeLang: $('#set-vscode-lang').value === 'en' ? 'en' : 'zh-cn',
    shortcuts: { ...(prev.shortcuts || {}), ...(state.shortcutDraft || {}) },
    hwLayoutShortcutMode: ($('#set-hw-shortcut-mode')?.value === 'cycle') ? 'cycle' : 'toggle',
  };
  const uiLangChanged = (prev.uiLang || 'zh') !== patch.uiLang;
  const vscodeLangChanged = (prev.vscodeLang || 'zh-cn') !== patch.vscodeLang;
  state.settings = await eproject.store.setSettings(patch);

  if (uiLangChanged) {
    // EProject 自身界面：立刻切换，无需重启
    applyUiLang(patch.uiLang);
    relabelDynamicText();
  }
  if (vscodeLangChanged) {
    // code-server 在启动时读取 --locale，所以必须重启内嵌宿主才能让软件区换语言
    const sw = getActiveSw();
    try {
      await vscodiumApi().stop();
      await ensureVscodiumForActiveSw({ force: true, root: sw?.rootDir || '' });
    } catch (err) {
      toast(String(err.message || err), 'err');
    }
  }
  await refreshTools();
  // 快捷键改动立即对主进程与按钮提示生效（主进程每次按键都读最新配置）
  applyLayout();
  // 保存成功 → 设置弹窗的未保存基线跟着刷新（之后再点 X 不应再弹确认）
  if (typeof epPopSet !== 'undefined' && epPopSet.open) epPopSet.baseline = epPopSetCapture();
  toast(t('设置已保存'), 'ok');
}

/* ================= views ================= */

function showView(name) {
  // EProject 设置改为弹窗（2026-12-16 用户）；旧 #view-settings 整页视图已删除
  if (name === 'settings') { epPopSetOpen(); return; }
  // AI 设置只能在 AI 窗口（弹窗）里打开，侧边栏不再有设置视图
  if (name === 'ai-settings') name = 'workspace';
  closeSwExtDialog();
  ['workspace', 'projects', 'tools', 'logs', 'settings', 'ai-settings', 'debug'].forEach((v) => {
    const el = $(`#view-${v}`);
    if (el) el.classList.toggle('hidden', v !== name);
  });
  state.view = name;
}

/** 左侧栏模式：项目列表默认 / 搜索 / 调试 / AI Agent */
function setSidebarMode(mode) {
  const search = mode === 'search';
  const ai = mode === 'ai';
  const dbg = mode === 'debug';
  const term = mode === 'terminal';
  state.sidebarMode = mode;
  $('#sidebar-search-panel')?.classList.toggle('hidden', !search);
  $('#sidebar-ai')?.classList.toggle('hidden', !ai);
  // AI 面板刚显示出来时量一次「聊天框默认高度」（用户 2026-09-29 的分隔线对齐只认默认高度）
  if (ai) syncBottomBarHeight();
  $('#sidebar-debug')?.classList.toggle('hidden', !dbg);
  $('#sidebar-terminal')?.classList.toggle('hidden', !term);
  // AI 面板自带顶栏（状态点 / 齿轮 / ⇄ / ⟳ / ＋），左栏再顶一行「AI AGENT」标题就和右侧
  // AI 窗口显示不一致了 —— 用户 2026-09-26：「删除AI区域最上方的AI Agent文字，确保AI区域
  // 在左右显示的内容完全一致」。标题照旧写好，只是整行在 AI 模式下隐藏。
  document.querySelector('.sidebar-header')?.classList.toggle('hidden', ai);
  const title = $('#sidebar-title');
  if (title) title.textContent = search ? t('搜索') : ai ? t('AI Agent') : dbg ? t('调试（有待完善）') : term ? t('串口终端（有待完善）') : t('项目');
  for (const el of [$('#search-input')?.parentElement, $('#filter-row'), $('#project-list'), document.querySelector('.sidebar-footer')]) {
    if (el) el.classList.toggle('hidden', search || ai || dbg || term);
  }
  $$('.sidebar-actions .icon-btn').forEach((b) => b.classList.toggle('hidden', search || ai || dbg || term));
  // 全局搜索结果属于项目模式：进搜索/调试/AI 时隐藏，回项目时按当前关键词恢复
  const gbox = $('#global-results');
  if (gbox) {
    if (search || ai || dbg || term) gbox.classList.add('hidden');
    else if (gbox.classList.contains('hidden') && ($('#search-input')?.value || '').trim()) scheduleGlobalSearch();
  }
  if (search) setTimeout(() => $('#sv-input')?.focus(), 30);
  if (ai) setTimeout(() => aiRoot('left')?.querySelector('#ai-input')?.focus(), 30);
  updateAiDockTitles();
  // 「已打开」占位跟开合/切换实时同步（2026-11-26）：切走/收起释放、切回重新算
  aiResyncHolds();
  if (ai) aiResolveHeldConflict('left');
}

function switchActivity(view, opts = {}) {
  // EProject 设置（2026-12-16 用户）：不再是整页视图，改成和 AI 设置一样的弹窗；
  // 在未保存守卫之前直接弹窗，不离开当前编辑页/工作区。
  if (view === 'settings') { epPopSetOpen(); return; }
  if (!opts._skipGuard) { guardProjectEditSync(() => switchActivity(view, { _skipGuard: true })); return; }
  // 离开 AI 时（切到别的页签）把设置页/设置导航一起收掉
  if (view !== 'ai') aiLeaveSettings();
  // re-click 工作区 while active → toggle ONLY the project sidebar
  if (view === 'workspace' && state.view === 'workspace') {
    // 左栏正被「AI / 搜索 / 扩展商城」占用时，点工作区是「回到项目栏」，
    // 不是折叠侧栏 —— 否则从 AI 面板点工作区会整条侧栏消失，看着像坏了。
    if (state.sidebarMode && state.sidebarMode !== 'project') {
      setSidebarMode('project');
      $$('.activity-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === 'workspace'));
      $('#main-row').classList.remove('no-sidebar');
      return;
    }
    // 只切换，不弹提示（用户明确要求「折叠展开项目区，不要提示」）
    $('#main-row').classList.toggle('no-sidebar');
    return;
  }
  // AI 窗口：左栏那份由 sidebarMode='ai' 决定显示，右侧那份由 settings.aiDock 决定开不开。
  // 「只有右侧」时点 AI 页签 = 聚焦右栏（左栏保持项目列表）；其余情况 = 左栏显示 AI 窗口。
  if (view === 'ai') {
    $$('.activity-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $('#main-row').classList.remove('no-sidebar');
    if (state.settings?.aiDock === 'right') {
      setSidebarMode('project'); // 左栏保持项目列表，AI 只在右栏
      aiFocus('right');
      setTimeout(() => aiEls().input?.focus(), 30);
    } else {
      aiFocus('left');
      setSidebarMode('ai');
    }
    updateAiDockTitles();
    aiEnsureReady().catch(() => {});
    // 两侧都开着时，另一侧那个窗口也要有自己的会话（各自独立对话）
    if (aiSideOpen('right')) aiOpenWindowSession('right').catch(() => {});
    return;
  }
  // 搜索视图占用左侧栏（一趟检索硬件 + 软件文本），并且**把右侧主区域带回工作区**：
  // 之前主区域保持不动，于是「先点项目、再点搜索」时右边还停在项目编辑页，看着像没切过去。
  if (view === 'search') {
    $$('.activity-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $('#main-row').classList.remove('no-sidebar');
    setSidebarMode('search');
    renderSearchView();
    if (state.view !== 'workspace') {
      showView('workspace');
      renderWorkspaceChrome();
      loadFileTree();
    }
    return;
  }
  // 调试（多合一上位机）：左栏放设备/连接/记录，主区域放波形与各功能页
  if (view === 'debug') {
    $$('.activity-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $('#main-row').classList.remove('no-sidebar');
    setSidebarMode('debug');
    showView('debug');
    if (typeof debugOnEnter === 'function') debugOnEnter();
    return;
  }
  // 串口终端（2026-11-25 日志页改造）：左栏放串口设置 + 数据（和调试页同款），主区域是终端
  if (view === 'logs') {
    $$('.activity-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $('#main-row').classList.remove('no-sidebar');
    setSidebarMode('terminal');
    showView('logs');
    if (typeof termOnEnter === 'function') termOnEnter();
    return;
  }
  setSidebarMode('project');
  $$('.activity-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('#main-row').classList.remove('no-sidebar');
  showView(view);
  if (view === 'workspace') {
    renderWorkspaceChrome();
    if (!getSelected()) {
      // 用户 2026-12-18：没有选中工程（如刚删掉工程）→ 硬件预览/工作台页立即退出，不留上一个工程的画面
      clearHwPreviews();
      ensureVscodiumForActiveSw().catch(() => {});
    } else {
      loadFileTree();
      ensureActiveHwDocShown().catch(() => {});
    }
  }
  if (view === 'projects') {
    $('#project-form').classList.add('hidden');
    $('#dashboard-empty').classList.remove('hidden');
    renderProjectCard();
  }
  if (view === 'tools') refreshTools();
}

async function reloadProjects() {
  const all = await eproject.store.getAll();
  state.projects = all.projects || [];
  state.settings = all.settings || {};
  if (state.selectedId && !state.projects.some((p) => p.id === state.selectedId)) {
    // 不要自动选第一个：它可能正被另一个 EProject 打开；由 boot/调用方按锁选择。
    state.selectedId = null;
  }
  renderProjectList();
}

/* ================= 侧栏 AI Agent（MiMoCode 引擎） =================
 * 引擎是主进程托管的 MiMoCode（源码在仓库 Mimo-Code/ 下，用便携 bun 直跑 TypeScript 源码）。
 * 渲染层是 file:// 页面（Origin: null 不在引擎的 CORS 白名单里），所以：
 *   发送/会话/模型列表 → IPC（eproject.mimo.*）
 *   流式回答 → 主进程订阅引擎 /event，再经 'mimo:event' 推回来
 */

/* ---------------- 两个 AI 窗口：状态模型 ----------------
 * 一台 EProject 只有一份引擎（MiMoCode）、一份凭据、一份引擎配置、一份项目工作区，
 * 但可以有**两个互相独立的 AI 窗口**（左栏 / 右侧），各自持有自己的会话、消息、忙闲与视图。
 * 右侧窗口的 DOM 是左栏面板的克隆（见 aiBuildRightPanel），「左右显示的内容完全一致」因此是
 * 结构上的保证；两份 DOM 里的 id 相同，所以窗口内元素的查询必须**从各自的面板根往下找**。
 * 兼容旧写法：`aiState` 始终指向「当前正在被操作的窗口」的状态对象，引擎级字段在该对象上做成
 * 转发到 aiEngine 的访问器 —— aiState.status / aiState.sessions 这类读写天然全局一份，
 * aiState.msgs / sessionId / busy 这类则是每个窗口各一份。
 */

const aiEngine = {
  status: null,
  engineReady: false,
  starting: false,
  loading: false, // 正在加载模型/会话：状态球黄色（用户 2026-12-15）
  loadErr: false, // 最近一次加载失败：状态球红色，不在输入框下方写失败文字
  models: [],
  sessions: [], // 引擎里的会话清单（两个窗口看到同一份，各自高亮自己的会话）
  defaultModel: null, // {providerID, modelID} —— 新对话用的默认模型（AI 设置里的默认模型）
  providerDefaultModel: null, // /config/providers 给出的厂商默认映射（兜底）
  auth: null, // {authed, providers, home} —— 永远不含 key 本身
  workDir: '', // 项目工作区目录（开启项目工作区时，会话就跑在这里）
  workDirProjectId: '', // 上面这个 workDir 属于哪个项目（2026-12-10：换项目要重算）
  dockDragFrom: 0,
  dockDragX0: 0,
  startPromise: null, // 正在进行的引擎启动（两个窗口共用同一次启动）
  prewarm: null, // 开机预热（boot 里 fire-and-forget，见 aiPrewarmEngine）
};

/** 引擎级字段：两个窗口共享同一份 */
const AI_SHARED_KEYS = [
  'status', 'engineReady', 'starting', 'models', 'sessions', 'defaultModel',
  'auth', 'workDir', 'engineConfig', 'configError', 'dockDragFrom', 'dockDragX0',
  'loading', 'loadErr',
];

/** 会话级模型绑定（2026-12-16）：sessionId -> {providerID, modelID}；
 *  打开会话时优先恢复这里的记录，没有就取历史最后一条消息的 model，再回落默认模型。 */
const aiConvModels = new Map();

/** 一段对话的完整状态（2026-12-10）：项目切换 / 窗口换对话时整块换掉；还在跑的段寄存在 aiParked，
 *  引擎事件按 sessionID 照样往里写，界面不丢。 */
function aiNewConv(info = {}) {
  return {
    sessionId: '',
    projectId: info.projectId || '',
    projectName: info.projectName || '',
    dir: info.dir || '',
    title: info.title || '',
    msgs: new Map(), // messageID -> {id, role, parts:Map, local}
    busy: false,
    pending: null, // 权限询问（当前要答复的那一条）
    pendingQueue: [], // 同一轮并发的多个权限询问排队，避免后一条覆盖前一条后卡死
    lastProgress: 0,
    startedAt: 0,
    doneAt: 0,
    unread: false,
    error: '',
    pendingAttach: null, // 刚发那条的附件/元器件元数据（引擎回声补上）
    limitStopRequested: false,
    limitNotified: false,
    model: info.model || null, // 这个对话绑定的模型（新对话 = 默认模型；切会话时恢复）
  };
}
/** 窗口上按旧名字访问对话字段（sessionId/msgs/busy/...）：读写的都是当前那段对话。 */
const AI_CONV_KEYS = [
  'sessionId', 'projectId', 'projectName', 'dir', 'title', 'msgs', 'busy', 'pending', 'pendingQueue',
  'lastProgress', 'startedAt', 'doneAt', 'unread', 'error', 'pendingAttach', 'model',
];

/** 单次对话最大时长（分钟）：state.settings.mimoMaxConvMinutes，默认 120（2 小时），0 = 不限制。 */
function aiConvLimitMinutes() {
  const v = Number(state.settings && state.settings.mimoMaxConvMinutes);
  return Number.isFinite(v) && v >= 0 ? v : 120;
}
function aiConvExpired(conv) {
  const lim = aiConvLimitMinutes();
  if (!(lim > 0)) return false;
  const t0 = Number(conv && conv.startedAt) || 0;
  return t0 > 0 && Date.now() - t0 >= lim * 60000;
}
function aiConvLimitText() {
  const m = aiConvLimitMinutes();
  return m >= 60 && m % 60 === 0 ? t('{n} 小时', { n: m / 60 }) : t('{n} 分钟', { n: m });
}
/** 定时检查：达到最大时长的对话自动 abort，并立刻复位 UI（与手动停止同一条兜底）。 */
async function aiEnforceConvLimit() {
  if (!(aiConvLimitMinutes() > 0)) return;
  const seen = new Set();
  const convs = [];
  for (const side of AI_SIDES) {
    const c = aiWins[side].state.conv;
    if (c && c.sessionId && !seen.has(c.sessionId)) { seen.add(c.sessionId); convs.push(c); }
  }
  for (const c of aiParked.values()) {
    if (c && c.sessionId && !seen.has(c.sessionId)) { seen.add(c.sessionId); convs.push(c); }
  }
  for (const c of convs) {
    if (!aiConvExpired(c)) continue;
    if (c.busy && !c.limitStopRequested) {
      c.limitStopRequested = true;
      try { await eproject.mimo.abort(c.sessionId, c.dir || aiWorkDir()); } catch { /* ignore */ }
      c.busy = false;
      c.doneAt = Date.now();
      c.unread = true;
      c.limitNotified = true;
      const keep = aiCur;
      for (const side of AI_SIDES) {
        if (aiWins[side].state.conv !== c) continue;
        aiFocus(side);
        aiWins[side].state.hint = t('已达到单次对话最大时长（{d}），已停止当前对话', { d: aiConvLimitText() });
        aiRenderStatus();
        aiRenderMessages();
      }
      aiFocus(keep);
      toast(t('已达到单次对话最大时长（{d}），已停止当前对话', { d: aiConvLimitText() }), 'warn');
    } else if (!c.busy && !c.limitNotified) {
      c.limitNotified = true;
      const keep = aiCur;
      for (const side of AI_SIDES) {
        if (aiWins[side].state.conv !== c) continue;
        aiFocus(side);
        aiWins[side].state.hint = t('本对话已达到单次对话最大时长（{d}），请新开对话继续', { d: aiConvLimitText() });
        aiRenderStatus();
      }
      aiFocus(keep);
    }
  }
}
setInterval(() => { aiEnforceConvLimit().catch(() => {}); }, 15000);

/** 寄存区：换项目时把「还在跑或还没看结果」的对话从窗口挪到这里，事件继续写进来。 */
const aiParked = new Map(); // sessionId -> conv
let aiInboxTick = 0;

/** 一个 AI 窗口的私有状态（会话 / 消息 / 忙闲 / 视图）；对话级字段转发到 st.conv（见 aiNewConv）。 */
function aiNewWindowState() {
  const st = {
    conv: aiNewConv(),
    epoch: 0, // 窗口换对话的代次：异步建会话回来时若代次已变就不要覆盖（2026-12-10）
    hint: '',
    draftImgs: [], // 待发送附图（硬件区框选塞进来的截图），用户点发送才带走（2026-10-26）
    draftFiles: [], // 待发送附件（+ 添加的文件），用户点发送才带走（2026-11-25「AI 栏 +号添加文件」）
    draftParts: [], // 待发送元器件（右键「发送至AI窗口」，2026-11-26）：chip 显示在输入框上方，随消息带给模型
    draftBoxSeq: 0, // 框选批次编号：框选1 / 框选2 …（2026-12-14）
    attachGroups: null, // 附件面板五组候选缓存（null=还没收集）
    draftHidden: '', // 内置提示词的「隐藏上下文」：随消息发给模型，但不在 AI 界面上展示（2026-10-26）
    histOpen: false, // 顶栏历史图标的历史记录浮层是不是展开的（2026-12-16）
    inboxOpen: false, // 顶栏「其他项目的对话」浮层是不是展开的（2026-12-10）
    view: 'chat', // chat（对话）| settings（本栏是设置导航 + 另一侧是设置页）
    setSec: 'api', // 设置导航当前高亮的一段
    prevView: '', // 进设置页之前主区域停在哪个视图（收起时回去）
  };
  for (const key of AI_CONV_KEYS) {
    Object.defineProperty(st, key, {
      get() { return st.conv[key]; },
      set(v) { st.conv[key] = v; },
      enumerable: true,
      configurable: true,
    });
  }
  for (const key of AI_SHARED_KEYS) {
    Object.defineProperty(st, key, {
      get() { return aiEngine[key]; },
      set(v) { aiEngine[key] = v; },
      enumerable: true,
      configurable: true,
    });
  }
  return st;
}

const AI_SIDES = ['left', 'right'];
// 工具调用块的「展开」状态（2026-11-10：路径默认两行折叠、可展开；按 part id 记住，流式重渲染不丢）
const aiToolOpen = new Set();
let aiMsgTick = 0;   // 忙时 30s 刷一次消息列表（工具运行时长走表 / 卡住看得出）
const aiWins = {
  left: { state: aiNewWindowState(), root: null },
  right: { state: aiNewWindowState(), root: null },
};
let aiCur = 'left'; // 当前正在被操作的窗口
let aiState = aiWins.left.state; // 兼容旧代码：永远指向「当前窗口」的状态

/** 把「当前窗口」切到 side（此后所有 aiState.* / aiEls() 都跟着走）。 */
function aiFocus(side) {
  aiCur = AI_SIDES.indexOf(side) >= 0 ? side : 'left';
  aiState = aiWins[aiCur].state;
  return aiCur;
}

/** 事件属于哪个窗口：按 sessionID 找持有它的窗口；找不到返回 ''（调用方自行兜底）。 */
function aiSideForSession(sid) {
  if (!sid) return '';
  for (const s of AI_SIDES) if (aiWins[s].state.sessionId === sid) return s;
  return '';
}

/** 事件属于哪段对话：优先两个窗口的当前对话，其次寄存区（2026-12-10）。 */
function aiConvOwner(sid) {
  if (!sid) return null;
  for (const s of AI_SIDES) {
    const st = aiWins[s].state;
    if (st.conv && st.conv.sessionId === sid) return { conv: st.conv, side: s, st };
  }
  for (const c of aiParked.values()) if (c.sessionId === sid) return { conv: c, side: null, st: null };
  return null;
}

/* ------------------- 换项目：寄存后台对话 + 新项目新对话（2026-12-10） ------------------- */

/** 把窗口当前这段对话寄存起来（只在「还在跑 / 停在权限确认」时）；返回是否寄存。 */
function aiParkConversation(st, prevP, prevWorkDir) {
  const conv = st.conv;
  if (!conv || !conv.sessionId) return false;
  if (!conv.busy && !conv.pending) return false;
  if (!conv.projectId && prevP) {
    conv.projectId = prevP.id;
    conv.projectName = prevP.name;
  }
  if (!conv.dir && prevWorkDir) conv.dir = prevWorkDir;
  if (!conv.startedAt) conv.startedAt = Date.now();
  aiParked.set(conv.sessionId, conv);
  return true;
}

/** 换项目：旧项目里还在跑的对话挪进寄存区（事件继续写进来），窗口换成新项目的空对话。 */
function aiHandleProjectSwitch(prevP, nextP, prevWorkDir) {
  const newId = nextP ? nextP.id : '';
  const oldId = prevP ? prevP.id : '';
  if (oldId === newId) return;
  let parked = false;
  for (const side of AI_SIDES) {
    const st = aiWins[side].state;
    const conv = st.conv;
    if (!conv || !conv.sessionId) continue;
    if (conv.projectId && conv.projectId === newId) continue; // 已经是新项目的对话，不动
    if (aiParkConversation(st, prevP, prevWorkDir)) parked = true;
    st.epoch += 1;
    st.conv = aiNewConv();
    st.hint = '';
    st.draftImgs = [];
    st.draftFiles = [];
    st.draftParts = [];
    st.draftHidden = '';
  }
  if (parked) aiScheduleInbox();
  const keep = aiCur;
  for (const side of AI_SIDES) {
    if (!aiSideOpen(side)) continue;
    aiFocus(side);
    if (!aiWins[side].state.conv.sessionId) {
      const back = aiTakeParkedForProject(newId);
      if (back) {
        const st = aiWins[side].state;
        st.epoch += 1;
        st.conv = back;
        back.unread = false;
        back.doneAt = 0;
      } else {
        aiNewSession().catch(() => {});
      }
    }
  }
  aiFocus(keep);
  aiRenderAll();
  aiUpdateInboxBadge();
}

/** 取回这个项目里最近一段寄存的对话（切回项目/打开 AI 时用）；没有返回 null。 */
function aiTakeParkedForProject(projectId) {
  let best = null;
  for (const c of aiParked.values()) {
    if ((c.projectId || '') !== (projectId || '')) continue;
    if (!(c.busy || c.unread || c.pending)) continue;
    if (!best || (!!c.busy && !best.busy) || ((c.doneAt || c.startedAt || 0) > (best.doneAt || best.startedAt || 0))) best = c;
  }
  if (best) aiParked.delete(best.sessionId);
  return best;
}

/* ------------------------------ 顶栏收件箱（2026-12-10） ------------------------------ */

/** 「非当前项目」里还在跑或已完成但还没看过的对话。 */
function aiInboxEntries() {
  const cur = state.selectedId || '';
  const out = [];
  for (const c of aiParked.values()) {
    if (!c.sessionId) continue;
    if (c.projectId && c.projectId === cur) continue;
    if (!(c.busy || c.unread || c.pending)) continue;
    out.push(c);
  }
  out.sort((a, b) => (Number(!!b.busy) - Number(!!a.busy)) || ((b.doneAt || b.startedAt || 0) - (a.doneAt || a.startedAt || 0)));
  return out;
}

function aiInboxClock(ts) {
  try {
    return new Date(ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function aiUpdateInboxBadge() {
  const n = aiInboxEntries().length;
  for (const side of AI_SIDES) {
    const root = aiRoot(side);
    if (!root) continue;
    const badge = root.querySelector('#ai-inbox-badge');
    const btn = root.querySelector('#btn-ai-inbox');
    if (badge) {
      badge.textContent = n > 9 ? '9+' : String(n);
      badge.classList.toggle('hidden', n === 0);
    }
    if (btn) btn.classList.toggle('has-unread', n > 0);
    if (aiWins[side].state.inboxOpen) aiRenderInboxMenu(side);
  }
}

function aiScheduleInbox() {
  if (aiInboxTick) return;
  aiInboxTick = setTimeout(() => {
    aiInboxTick = 0;
    aiUpdateInboxBadge();
  }, 400);
}

function aiRenderInboxMenu(side) {
  const root = aiRoot(side);
  const box = root ? root.querySelector('#ai-inbox-menu') : null;
  if (!box) return;
  const entries = aiInboxEntries();
  box.innerHTML = '';
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'ai-inbox-empty';
    empty.textContent = t('暂无其他项目的对话');
    box.appendChild(empty);
    return;
  }
  for (const c of entries.slice(0, 20)) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ai-inbox-row';
    const top = document.createElement('div');
    top.className = 'ai-inbox-top';
    const proj = document.createElement('span');
    proj.className = 'ai-inbox-proj';
    proj.textContent = c.projectName || t('未命名项目');
    const status = document.createElement('span');
    status.className = 'ai-inbox-status' + (c.pending ? ' wait' : c.busy ? ' run' : ' done');
    status.textContent = c.pending ? t('等待确认') : c.busy ? t('运行中') : t('已完成');
    top.append(proj, status);
    const title = document.createElement('div');
    title.className = 'ai-inbox-title';
    title.textContent = c.title || t('新对话');
    const meta = document.createElement('div');
    meta.className = 'ai-inbox-meta';
    meta.textContent = aiInboxClock(c.busy ? c.startedAt : c.doneAt || c.startedAt);
    row.append(top, title, meta);
    row.addEventListener('click', () => aiOpenInboxConv(side, c.sessionId));
    box.appendChild(row);
  }
}

function aiSetInboxOpen(open, side = aiCur) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const root = aiRoot(s);
  const menu = root ? root.querySelector('#ai-inbox-menu') : null;
  const btn = root ? root.querySelector('#btn-ai-inbox') : null;
  aiWins[s].state.inboxOpen = !!open;
  if (menu) {
    menu.classList.toggle('hidden', !open);
    if (open) aiRenderInboxMenu(s);
  }
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (!open) return;
  aiSetHistoryPop(false, s); // 收起别的浮层
  try { aiSetModelMenu(false, s); } catch (e) { /* 模型菜单在不同版本里可能没有 */ }
  setTimeout(() => {
    const onDoc = (ev) => {
      if (!aiWins[s].state.inboxOpen) { document.removeEventListener('click', onDoc, true); return; }
      const r = aiRoot(s);
      if (r && (r.querySelector('#ai-inbox-menu')?.contains(ev.target) || r.querySelector('#btn-ai-inbox')?.contains(ev.target))) return;
      aiSetInboxOpen(false, s);
      document.removeEventListener('click', onDoc, true);
    };
    document.addEventListener('click', onDoc, true);
  }, 0);
}

/** 点收件箱里的一条：切到它所属的项目并把这对话接回窗口（标记已读）。 */
async function aiOpenInboxConv(side, sessionId) {
  const conv = aiParked.get(sessionId);
  if (!conv) return;
  const keep = aiCur;
  aiFocus(side);
  aiSetInboxOpen(false, side);
  aiParked.delete(sessionId);
  if (conv.projectId && conv.projectId !== state.selectedId) {
    selectProject(conv.projectId, { force: true });
    await aiSyncProjectWorkspace({ sync: true }).catch(() => {});
  } else {
    await aiEnsureProjectWorkDir();
  }
  const st = aiWins[side].state;
  st.epoch += 1; // 换项目时自动发起的新会话作废，别覆盖这一段
  st.conv = conv;
  conv.unread = false;
  conv.doneAt = 0;
  aiFocus(side);
  if (side === 'left' && state.sidebarMode !== 'ai') switchActivity('ai');
  try { aiShowView('chat'); } catch (e) { /* 设置页没开时无所谓 */ }
  aiRenderSessions();
  aiRenderMessages();
  aiRenderStatus();
  aiResyncHolds();
  aiUpdateInboxBadge();
  aiFocus(keep);
}

/* ===================== AI 窗口弹窗（2026-12-14，2026-12-15 改版） =====================
 * 顶栏按钮把当前 AI 面板 DOM 搬进与「添加文件」同尺寸的居中弹窗：
 * 左侧是「项目 + 对话」树（打开项目 / 置顶项目 / 其他项目），右侧是活的 AI 面板。
 * - 展开/折叠用文件夹图标（展开=开文件夹 / 折叠=关文件夹），不用三角箭头
 * - 项目右键：新建对话 / 置顶(取消置顶) / 在工作区中打开
 * - 对话右键：新建对话 / 删除对话（二次确认）
 * - 弹窗里不显示顶部的对话/模型选择；模型选择、添加文件、发送都放进底部圆角输入框
 */
const aiPop = {
  open: false,
  side: '',
  panel: null,
  parent: null,
  next: null,
  data: [],
  loading: false,
  loadSeq: 0,
  tree: {}, // 树节点显式展开状态：key -> bool；没写用默认值
  modelBox: null,
  modelParent: null,
  modelNext: null,
  ctxMenu: null,
};
const aiTouchedProjects = [];
function aiMarkProjectOpened(id) {
  if (!id) return;
  const i = aiTouchedProjects.indexOf(id);
  if (i >= 0) { if (i === 0) return; }
  // 保持「第一次打开/参与对话」的顺序；当前项目在渲染时永远排第一
  if (i < 0) aiTouchedProjects.push(id);
}
function aiPopPinnedProjects() {
  // 只置顶项目：复用项目栏的 project.pinned（与项目列表置顶是同一份状态）
  return (Array.isArray(state.projects) ? state.projects : []).filter((p) => p && p.pinned).map((p) => p.id);
}
function aiPopPinnedSet() {
  return new Set(aiPopPinnedProjects());
}
function aiPopIsPinnedProject(id) {
  const p = (state.projects || []).find((x) => x && x.id === id);
  return !!(p && p.pinned);
}
function aiPopTreeOpen(key, def) {
  return Object.prototype.hasOwnProperty.call(aiPop.tree, key) ? !!aiPop.tree[key] : !!def;
}
function aiPopTreeToggle(key, def) {
  aiPop.tree[key] = !aiPopTreeOpen(key, def);
  if (aiPop.open) aiPopRenderList();
}
const AI_FOLDER_OPEN_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 14l1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2"/></svg>';
const AI_FOLDER_CLOSED_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
function aiPopFolderEl(open) {
  const el = document.createElement('span');
  el.className = 'ai-pop-folder' + (open ? ' open' : '');
  el.innerHTML = open ? AI_FOLDER_OPEN_SVG : AI_FOLDER_CLOSED_SVG;
  return el;
}
function aiPopSessionTitle(s) {
  const title = (s && (s.title || s.slug || s.name)) || '';
  return title || t('新对话');
}
function aiPopSyncOverlayI18n() {
  const ttl = document.querySelector('#ai-pop-overlay .ai-pop-title');
  if (ttl) ttl.textContent = t('由开源引擎MiMo-Code驱动');
  const close = document.getElementById('btn-ai-pop-close');
  if (close) {
    close.title = t('关闭 AI 窗口');
    close.setAttribute('aria-label', t('关闭 AI 窗口'));
  }
  const setBtn = document.getElementById('btn-ai-pop-settings');
  if (setBtn) {
    setBtn.title = t('AI 设置');
    setBtn.setAttribute('aria-label', t('AI 设置'));
  }
}
function aiPopCloseMenu() {
  const m = aiPop.ctxMenu;
  if (!m) return;
  aiPop.ctxMenu = null;
  try { m._cleanup && m._cleanup(); } catch { /* ignore */ }
  try { m.remove(); } catch { /* ignore */ }
}
function aiPopShowMenu(x, y, items) {
  aiPopCloseMenu();
  const menu = document.createElement('div');
  menu.className = 'ai-pop-menu';
  menu.id = 'ai-pop-menu';
  for (const it of items || []) {
    if (!it || it.sep) {
      const sep = document.createElement('div');
      sep.className = 'ai-pop-menu-sep';
      menu.appendChild(sep);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ai-pop-menu-item' + (it.danger ? ' danger' : '');
    b.textContent = it.label;
    b.addEventListener('mousedown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      aiPopCloseMenu();
      try { Promise.resolve(it.run && it.run()).catch((err) => toast(String((err && err.message) || err), 'err')); } catch (err) { toast(String((err && err.message) || err), 'err'); }
    });
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(Number(x) || 0, window.innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(Number(y) || 0, window.innerHeight - r.height - 8))}px`;
  const onDown = (ev) => { if (!menu.contains(ev.target)) aiPopCloseMenu(); };
  const onKey = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      aiPopCloseMenu();
    }
  };
  const cleanup = () => {
    document.removeEventListener('mousedown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
  };
  menu._cleanup = cleanup;
  aiPop.ctxMenu = menu;
  setTimeout(() => {
    if (aiPop.ctxMenu !== menu) return;
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
  }, 0);
}
function aiPopProjectMenuAt(x, y, projectId) {
  if (!projectId) return;
  const pinned = aiPopIsPinnedProject(projectId);
  aiPopShowMenu(x, y, [
    { label: t('新建对话'), run: () => aiPopNewSession(projectId) },
    { label: pinned ? t('取消置顶') : t('置顶'), run: () => aiPopToggleProjectPin(projectId) },
    { sep: true },
    { label: t('在工作区中打开'), run: () => aiPopOpenWorkspace(projectId) },
  ]);
}
function aiPopProjectMenu(e, projectId) {
  if (e) { e.preventDefault(); e.stopPropagation(); }
  if (!projectId) return;
  aiPopProjectMenuAt(e ? e.clientX : 0, e ? e.clientY : 0, projectId);
}
function aiPopSessionMenu(e, row, s) {
  if (e) { e.preventDefault(); e.stopPropagation(); }
  if (!row || !s || !s.id) return;
  aiPopShowMenu(e ? e.clientX : 0, e ? e.clientY : 0, [
    { label: t('新建对话'), run: () => aiPopNewSession(row.project.id) },
    { label: t('删除对话'), danger: true, run: () => aiPopDeleteSession(row.project.id, s.__dir || row.dir, s) },
  ]);
}
async function aiPopToggleProjectPin(projectId) {
  if (!projectId) return;
  try {
    await togglePin(projectId);
    if (aiPop.open) await aiPopReload().catch(() => {});
  } catch (err) {
    toast(String((err && err.message) || err), 'err');
  }
}
function aiPopOpen(side = aiCur) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  if (aiPop.open) {
    if (aiPop.side === s) { aiPopClose(); return; }
    aiPopClose();
  }
  const panel = aiRoot(s);
  const overlay = document.getElementById('ai-pop-overlay');
  const host = document.getElementById('ai-pop-host');
  if (!panel || !overlay || !host) return;
  aiPopCloseMenu();
  try { aiSetHistoryPop(false, s); } catch { /* ignore */ }
  try { aiSetModelMenu(false, s); } catch { /* ignore */ }
  // 记下原位置；关闭时原样插回去（DOM 搬家，不复制、不重建）
  aiPop.panel = panel;
  aiPop.parent = panel.parentNode;
  aiPop.next = panel.nextSibling;
  aiPop.side = s;
  aiPop.open = true;
  host.appendChild(panel);
  overlay.classList.remove('hidden');
  document.body.classList.add('ai-pop-open');
  aiPopSyncOverlayI18n();
  // 2026-12-16 用户：打开弹窗本身不算「进行过新对话」，不把当前项目标成 opened
  aiFocus(s);
  try { eproject.aiPop?.claim?.(); } catch { /* 多窗口互斥失败不影响本窗口弹出 */ }
  const chatEl = panel.querySelector('#ai-chat');
  if (chatEl) chatEl.classList.toggle('ai-chat-empty', !(aiState.msgs && aiState.msgs.size) && !aiState.pending);
  aiRenderStatus();
  aiRenderSwitchProj(s);
  aiPopRenderListLoading();
  aiPopReload().catch(() => {});
}
function aiPopClose() {
  if (!aiPop.open) return;
  // AI 设置子窗口还开着：先按它自己的未保存守卫关（用户 2026-12-16）
  if (aiPopSet.open) {
    aiPopSetClose().then((closed) => { if (closed && aiPop.open) aiPopClose(); }).catch(() => {});
    return;
  }
  aiPopCloseMenu();
  const side = aiPop.side;
  if (side) { try { aiSetModelMenu(false, side); } catch { /* ignore */ } }
  const { panel, parent, next } = aiPop;
  if (panel && parent) {
    try {
      if (next && next.parentNode === parent) parent.insertBefore(panel, next);
      else parent.appendChild(panel);
    } catch { /* ignore */ }
  }
  const overlay = document.getElementById('ai-pop-overlay');
  overlay?.classList.add('hidden');
  document.body.classList.remove('ai-pop-open');
  aiPop.open = false;
  aiPop.side = '';
  aiPop.panel = null;
  aiPop.parent = null;
  aiPop.next = null;
  if (side) { try { aiFocus(side); } catch { /* ignore */ } }
  try { aiRenderStatus(); aiRenderSwitchProj(side || aiCur); } catch { /* ignore */ }
}
function aiPopRenderListLoading() {
  const box = document.getElementById('ai-pop-projects');
  if (!box) return;
  box.innerHTML = '';
  const d = document.createElement('div');
  d.className = 'ai-pop-loading';
  d.textContent = t('正在加载对话…');
  box.appendChild(d);
}
async function aiPopReload() {
  if (!aiPop.open) return;
  const seq = ++aiPop.loadSeq;
  const projects = Array.isArray(state.projects) ? state.projects.slice() : [];
  const curId = state.selectedId || '';
  const out = await Promise.all(projects.map(async (p) => {
    const data = await aiListProjectSessions(p);
    let sessions = data.sessions;
    const dirs = data.dirs.slice();
    // 当前项目补上 aiWorkDir（防止刚切换/编辑项目后工作区目录还没同步到 projectWorkspace 结果）
    if (p.id === curId) {
      const curDir = aiWorkDir();
      if (curDir && !dirs.some((d) => aiSamePath(d, curDir))) {
        try {
          const r = await eproject.mimo.sessions(curDir);
          const extra = ((r && r.sessions) || []).filter((s) => s && s.id)
            .map((s) => ({ ...s, __dir: curDir, __projectId: p.id, __projectName: p.name || '' }));
          const map = new Map(sessions.map((s) => [s.id, s]));
          for (const x of extra) if (!map.has(x.id)) map.set(x.id, x);
          sessions = [...map.values()].sort((a, b) => aiSessionTs(b) - aiSessionTs(a));
          dirs.unshift(curDir);
        } catch { /* ignore */ }
      }
    }
    // 每个项目最多保留 1 个空对话，清掉历史遗留的一长串 Untitled（2026-12-18 用户）
    try {
      const res = await aiCleanBlankSessionsIn(sessions, { preferDir: dirs[0] || '', preferSide: aiPop.side || '' });
      if (res.deleted.size) sessions = sessions.filter((x) => !res.deleted.has(x.id));
    } catch { /* ignore */ }
    return { project: p, dir: dirs[0] || '', dirs, sessions };
  }));
  if (seq !== aiPop.loadSeq) return;
  aiPop.data = out;
  if (aiPop.open) {
    aiPopRenderList();
    try { aiRenderAll(); } catch { /* ignore */ }
  }
}
function aiPopHeadEl(opts) {
  const row = document.createElement('div');
  row.className = opts.className || 'ai-pop-group-head';
  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'ai-pop-head-main';
  main.appendChild(aiPopFolderEl(!!opts.expanded));
  const name = document.createElement('span');
  name.className = 'ai-pop-pname';
  name.textContent = opts.title || '';
  const cnt = document.createElement('span');
  cnt.className = 'ai-pop-cnt';
  cnt.textContent = opts.count == null ? '' : String(opts.count);
  main.append(name);
  if (opts.count != null) main.append(cnt);
  main.title = opts.contextTitle
    ? `${opts.contextTitle} · ${opts.expanded ? t('收起') : t('展开')}`
    : (opts.expanded ? t('收起') : t('展开'));
  main.addEventListener('click', () => { if (opts.onToggle) opts.onToggle(); });
  row.appendChild(main);
  if (opts.projectId) {
    const acts = document.createElement('span');
    acts.className = 'ai-pop-head-acts';
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'ai-pop-row-btn';
    more.title = t('项目菜单');
    more.setAttribute('aria-label', t('项目菜单'));
    more.textContent = '…';
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      const r = more.getBoundingClientRect();
      aiPopProjectMenuAt(r.left, r.bottom + 4, opts.projectId);
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'ai-pop-row-btn ai-pop-newbtn';
    add.title = t('新建对话');
    add.setAttribute('aria-label', t('新建对话'));
    add.textContent = '+';
    add.addEventListener('click', (e) => {
      e.stopPropagation();
      aiPopNewSession(opts.projectId);
    });
    acts.append(more, add);
    row.appendChild(acts);
  }
  if (opts.onContext) row.addEventListener('contextmenu', opts.onContext);
  return row;
}
function aiPopEmptyEl(text) {
  const em = document.createElement('div');
  em.className = 'ai-pop-empty';
  em.textContent = text || t('暂无对话');
  return em;
}
function aiPopProjectBlock(row, opts = {}) {
  const id = row.project.id;
  const key = `proj:${id}`;
  const def = opts.defaultExpanded === undefined ? false : !!opts.defaultExpanded;
  const expanded = aiPopTreeOpen(key, def);
  const wrap = document.createElement('div');
  wrap.className = 'ai-pop-proj-block';
  wrap.dataset.projectId = id;
  wrap.appendChild(aiPopHeadEl({
    title: row.project.name || t('未命名项目'),
    expanded,
    className: 'ai-pop-proj-head',
    projectId: id,
    contextTitle: row.project.name || '',
    onToggle: () => aiPopTreeToggle(key, def),
    onContext: (e) => aiPopProjectMenu(e, id),
  }));
  if (expanded) {
    const body = document.createElement('div');
    body.className = 'ai-pop-proj-body';
    const sessions = row.sessions || [];
    if (sessions.length) for (const s of sessions) body.appendChild(aiPopSessionRow(row, s));
    else body.appendChild(aiPopEmptyEl(t('暂无对话')));
    wrap.appendChild(body);
  }
  return wrap;
}
function aiPopSessionRow(row, s) {
  const el = document.createElement('div');
  el.className = 'ai-pop-sess';
  el.dataset.sessionId = s.id || '';
  const title = aiPopSessionTitle(s);
  // 只高亮弹窗当前这一侧（从哪边进就是哪边；双侧栏各有对话时不显示两个高亮，2026-12-16 用户）
  const isActive = !!(aiPop.side && aiWins[aiPop.side] && aiWins[aiPop.side].state.sessionId === s.id);
  if (isActive) el.classList.add('active');
  const st = document.createElement('span');
  st.className = 'ai-pop-stitle';
  st.textContent = title;
  st.title = title;
  el.appendChild(st);
  el.title = `${s.__projectName || row.project.name || ''} · ${title}`;
  el.addEventListener('click', () => { aiPopOpenSession(row.project.id, s.__dir || row.dir, s).catch(() => {}); });
  el.addEventListener('contextmenu', (e) => aiPopSessionMenu(e, row, s));
  return el;
}
function aiPopRenderList() {
  const box = document.getElementById('ai-pop-projects');
  if (!box) return;
  box.innerHTML = '';
  const rows = aiPop.data || [];
  const rowById = new Map(rows.map((r) => [r.project.id, r]));
  const curId = state.selectedId || '';
  const curRow = rowById.get(curId) || null;
  const pinnedIds = aiPopPinnedSet();
  // 本次打开/对话过、且没有被置顶到「置顶」组的其他项目（顺序在当前项目下方）
  const touchedOthers = aiTouchedProjects
    .filter((id) => id && id !== curId && !pinnedIds.has(id))
    .map((id) => rowById.get(id))
    .filter((r) => r && r.project.id !== curId && (r.sessions || []).length > 0);
  const openedIds = new Set();
  // 1) 打开项目：当前工作区打开的项目始终列入（哪怕还没对话过，2026-12-16 用户）；
  //    其余项目只列本次打开之后进行过新对话 / 发过消息的（aiTouchedProjects）。
  //    没有对话的项目切走/关闭后不在 aiTouchedProjects 里，就不再属于「打开项目」。
  const openedRows = [];
  if (curRow && curId) {
    openedRows.push(curRow);
    openedIds.add(curId);
  }
  for (const r of touchedOthers) {
    const id = r && r.project && r.project.id;
    if (!id || openedIds.has(id)) continue;
    openedRows.push(r);
    openedIds.add(id);
  }
  const openedExpanded = aiPopTreeOpen('opened', true);
  const openedGroup = document.createElement('div');
  openedGroup.className = 'ai-pop-group';
  openedGroup.appendChild(aiPopHeadEl({
    title: t('打开项目'),
    expanded: openedExpanded,
    count: openedRows.length,
    className: 'ai-pop-group-head',
    onToggle: () => aiPopTreeToggle('opened', true),
  }));
  if (openedExpanded) {
    const body = document.createElement('div');
    body.className = 'ai-pop-body';
    if (openedRows.length) {
      for (const r of openedRows) body.appendChild(aiPopProjectBlock(r, { defaultExpanded: true }));
    } else {
      body.appendChild(aiPopEmptyEl(t('暂无对话')));
    }
    openedGroup.appendChild(body);
  }
  box.appendChild(openedGroup);
  // 2) 置顶：只置顶项目（已在「打开项目」里的不重复列；当前项目若未进打开项目也按置顶显示）
  const pinnedRows = aiPopPinnedProjects().map((id) => rowById.get(id)).filter((r) => r && !openedIds.has(r.project.id));
  const pinnedExpanded = aiPopTreeOpen('pinned', false);
  const pinnedGroup = document.createElement('div');
  pinnedGroup.className = 'ai-pop-group';
  pinnedGroup.appendChild(aiPopHeadEl({
    title: t('置顶'),
    expanded: pinnedExpanded,
    count: pinnedRows.length,
    className: 'ai-pop-group-head',
    onToggle: () => aiPopTreeToggle('pinned', false),
  }));
  if (pinnedExpanded) {
    const body = document.createElement('div');
    body.className = 'ai-pop-body';
    if (pinnedRows.length) for (const r of pinnedRows) body.appendChild(aiPopProjectBlock(r, { defaultExpanded: true }));
    else body.appendChild(aiPopEmptyEl(t('暂无置顶项目')));
    pinnedGroup.appendChild(body);
  }
  box.appendChild(pinnedGroup);
  // 3) 其他项目：默认收起；点项目行展开/收起（不含「打开项目」「置顶」里已有项目）
  for (const r of rows) {
    const id = r.project.id;
    if (!id || openedIds.has(id) || pinnedIds.has(id)) continue;
    box.appendChild(aiPopProjectBlock(r, { defaultExpanded: false }));
  }
}
async function aiPopActivateProject(projectId) {
  const side = aiPop.side || aiCur;
  if (!projectId) return false;
  if (state.selectedId !== projectId) {
    await selectProject(projectId, { force: false });
    if (state.selectedId !== projectId) return false;
    await aiSyncProjectWorkspace({ sync: true }).catch(() => {});
  }
  aiFocus(side);
  const st = aiWins[side].state;
  st.epoch += 1; // 换项目时自动发起的新会话作废
  if (!aiState.engineReady) {
    try { await aiStartEngine(); } catch { /* ignore */ }
    aiFocus(side);
  }
  return true;
}
async function aiPopOpenSession(projectId, dir, s) {
  if (!s || !s.id) return;
  const side = aiPop.side || aiCur;
  const project = aiProjectById(projectId) || null;
  const sessDir = s.__dir || dir || aiProjectPreferredConvDir(project) || aiWorkDir();
  try {
    if (!aiState.engineReady) {
      try { await aiStartEngine(); } catch { /* ignore */ }
    }
    aiFocus(side);
    const ws0 = state.selectedId || '';
    const st = aiWins[side].state;
    st.epoch += 1; // 作废之前挂起的自动建会话
    try { aiShowView('chat'); } catch { /* 设置页没开时无所谓 */ }
    await aiOpenSession(s.id, {
      dir: sessDir,
      projectId: projectId || (project ? project.id : ''),
      projectName: project ? (project.name || '') : '',
      title: aiPopSessionTitle(s),
    });
    aiFocus(side);
    if ((state.selectedId || '') !== ws0) return;
    if (aiPop.open) {
      aiRenderStatus();
      aiRenderSwitchProj(side);
      aiPopRenderList(); // 只刷新高亮，不重新加载全部项目
    }
  } catch (err) {
    toast(t('读取会话失败：{msg}', { msg: String((err && err.message) || err) }), 'err');
  }
}
async function aiPopNewSession(projectId) {
  const side = aiPop.side || aiCur;
  const p = aiProjectById(projectId) || getSelected();
  if (!p) return;
  try {
    if (!aiState.engineReady) {
      try { await aiStartEngine(); } catch { /* ignore */ }
    }
    aiFocus(side);
    const ws0 = state.selectedId || '';
    const st = aiWins[side].state;
    if (p.id === ws0) {
      st.epoch += 1;
      aiMarkProjectOpened(p.id);
      await aiNewSession();
      aiFocus(side);
      if (aiPop.open) await aiPopReload().catch(() => {});
      return;
    }
    // 其他项目：在它自己的会话目录里新建/复用空白对话；不切工作区，只把项目记入 AI 弹窗「打开项目」
    const dir = await aiEnsureConversationDirForProject(p);
    aiFocus(side);
    if ((state.selectedId || '') !== ws0) return;
    st.epoch += 1;
    const epoch0 = st.epoch;
    let lite = [];
    try {
      const rr = await eproject.mimo.sessions(dir);
      lite = ((rr && rr.sessions) || []).filter((x) => x && x.id)
        .map((x) => ({ ...x, __dir: dir, __projectId: p.id, __projectName: p.name || '' }));
    } catch { /* ignore */ }
    const blanks = await aiFindBlankSessionsIn(lite);
    const keep = blanks[0] || null;
    if (keep) {
      await aiOpenSession(keep.id, { dir: keep.__dir || dir, projectId: p.id, projectName: p.name || '', title: keep.title || '' });
    } else {
      const r = await eproject.mimo.newSession({ directory: dir });
      aiFocus(side);
      if (st.epoch !== epoch0 || (state.selectedId || '') !== ws0) return;
      const sess = (r && (r.session || r.result)) || {};
      const defModel = aiDefaultModel();
      st.conv = aiNewConv({ projectId: p.id, projectName: p.name || '', dir, title: '', model: defModel });
      st.conv.sessionId = sess.id || '';
      if (st.conv.sessionId) {
        aiBlankSessions.set(st.conv.sessionId, true);
        if (st.conv.model) aiConvModels.set(st.conv.sessionId, st.conv.model);
      }
      st.conv.startedAt = Date.now();
      st.hint = '';
      aiState.loadErr = false;
      try { await aiApplySessionProjectPermission(st.conv.sessionId, st.conv); } catch { /* ignore */ }
    }
    aiFocus(side);
    if (st.epoch !== epoch0 || (state.selectedId || '') !== ws0) return;
    aiMarkProjectOpened(p.id);
    aiRenderSessions();
    aiRenderMessages();
    aiRenderStatus();
    aiRenderModelSel();
    aiRenderSwitchProj(side);
    aiUpdateInboxBadge();
    if (aiPop.open) await aiPopReload().catch(() => {});
  } catch (err) {
    toast(t('新建会话失败：{msg}', { msg: String((err && err.message) || err) }), 'err');
  }
}
async function aiPopDeleteSession(projectId, dir, s) {
  const title = aiPopSessionTitle(s);
  if (!s || !s.id) return;
  if (!(await uiConfirm(t('删除对话「{name}」？删了就找不回来了。', { name: title })))) return;
  const side = aiPop.side || aiCur;
  try {
    await eproject.mimo.sessionDelete(s.id, s.__dir || dir || aiWorkDir());
    aiConvModels.delete(s.id);
    aiBlankSessions.delete(s.id);
    const parked = aiParked.get(s.id);
    if (parked) aiParked.delete(s.id);
    const activeSides = AI_SIDES.filter((x) => aiWins[x].state.sessionId === s.id);
    if (activeSides.length && projectId === state.selectedId) {
      await aiLoadSessions();
      for (const sd of activeSides) {
        aiFocus(sd);
        const next = (aiState.sessions || [])[0];
        if (next) {
          await aiOpenSession(next.id, {
            dir: next.__dir,
            projectId: next.__projectId,
            projectName: next.__projectName,
            title: next.title || '',
          });
        } else await aiNewSession();
      }
    } else if (activeSides.length) {
      const p = aiProjectById(projectId);
      const data = p ? await aiListProjectSessions(p).catch(() => ({ sessions: [] })) : { sessions: [] };
      const next = (data.sessions || [])[0];
      for (const sd of activeSides) {
        aiFocus(sd);
        if (next) {
          await aiOpenSession(next.id, {
            dir: next.__dir,
            projectId: next.__projectId,
            projectName: next.__projectName,
            title: next.title || '',
          });
        } else {
          await aiPopNewSession(projectId);
        }
      }
    }
    aiFocus(side);
    aiRenderAll();
    toast(t('对话已删除'), 'ok');
    if (aiPop.open) await aiPopReload().catch(() => {});
  } catch (err) {
    aiFocus(side);
    toast(t('删除对话失败：{msg}', { msg: String((err && err.message) || err) }), 'err');
  }
}

/* ===================== AI 设置子窗口（2026-12-15） =====================
 * AI 弹窗顶栏的齿轮不再跳转侧边栏设置页，而是叠一层略小的独立设置窗口（参考 MimoDesktop：
 * 左侧「设置」导航 + 搜索 + 分组，右侧大标题 + 卡片式内容 + 顶部 X / 底部保存）。
 * 右侧内容直接复用现有 #ai-settings 表单（搬进弹窗，关闭还原），旧控件/后端逻辑全部保留，
 * 只是样式在 .ai-pop-set-host 下重排成卡片 + 两列行 / 开关。
 */
const AI_POP_SET_CATS = {
  model: { title: '模型', sections: ['api'] },
  tools: { title: '工具与权限', sections: ['tools', 'toolswitches'] },
  context: { title: '上下文与记忆', sections: ['context'] },
  scope: { title: '指令与监视', sections: ['scope'] },
  skills: { title: '技能', sections: ['skills'] },
  advanced: { title: 'MCP 与高级', sections: ['advanced'] },
  proj: { title: '当前项目', sections: ['proj', 'ws'] },
  global: { title: '全局约束', sections: ['global'] },
};
const aiPopSet = { open: false, cat: 'model', parent: null, next: null, wired: false, dirty: false, confirming: false };
/** 用户在 AI 设置弹窗里改过任何控件（input/change）→ 未保存；所有改动都要点底部「保存」才落库生效。 */
function aiPopSetHasUnsaved() {
  return !!aiPopSet.dirty;
}
function aiPopSetShow(cat) {
  const key = Object.prototype.hasOwnProperty.call(AI_POP_SET_CATS, cat) ? cat : 'model';
  aiPopSet.cat = key;
  const def = AI_POP_SET_CATS[key];
  const h = document.getElementById('ai-pop-set-heading');
  if (h) h.textContent = t(def.title);
  document.querySelectorAll('#ai-pop-set-nav .ai-pop-set-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.cat === key);
  });
  const host = document.getElementById('ai-pop-set-host');
  if (host) host.classList.toggle('ai-pop-set-single', def.sections.length === 1);
  const body = document.getElementById('ai-set-body');
  if (body) {
    body.classList.add('one-sec');
    body.querySelectorAll(':scope > .ai-set-sec').forEach((sec) => {
      const k = String(sec.id || '').replace(/^ai-set-sec-/, '');
      sec.classList.toggle('active', def.sections.includes(k));
    });
  }
  const sc = document.querySelector('.ai-pop-set-scroll');
  if (sc) sc.scrollTop = 0;
}
function aiPopSetWire() {
  if (aiPopSet.wired) return;
  aiPopSet.wired = true;
  document.getElementById('btn-ai-pop-set-close')?.addEventListener('click', () => aiPopSetClose());
  const panel = document.getElementById('ai-settings');
  if (panel && !panel.dataset.aiDirtyWired) {
    panel.dataset.aiDirtyWired = '1';
    const markDirty = (ev) => {
      if (!aiPopSet.open) return;
      const el = ev && ev.target;
      if (!el || !el.closest || !el.closest('#ai-settings')) return;
      aiPopSet.dirty = true;
    };
    panel.addEventListener('input', markDirty, true);
    panel.addEventListener('change', markDirty, true);
  }
  // 2026-12-16 用户：AI 设置窗口必须点右上角 X 关闭，点空白处不关闭（不绑 overlay 点击）。
  // 2026-12-16 用户：「AI设置改成必须点保存才生效，且未保存退出有二次弹窗」
  document.querySelectorAll('#ai-pop-set-nav .ai-pop-set-item').forEach((b) => {
    b.addEventListener('click', () => aiPopSetShow(b.dataset.cat));
  });
  const search = document.getElementById('ai-pop-set-search');
  search?.addEventListener('input', () => {
    const q = String(search.value || '').trim().toLowerCase();
    document.querySelectorAll('#ai-pop-set-nav .ai-pop-set-item').forEach((b) => {
      const hit = !q || String(b.textContent || '').toLowerCase().includes(q);
      b.classList.toggle('hidden', !hit);
    });
    document.querySelectorAll('#ai-pop-set-nav .ai-pop-set-group').forEach((g) => {
      let n = g.nextElementSibling;
      let any = false;
      while (n && !n.classList.contains('ai-pop-set-group')) {
        if (n.classList.contains('ai-pop-set-item') && !n.classList.contains('hidden')) any = true;
        n = n.nextElementSibling;
      }
      g.classList.toggle('hidden', !!q && !any);
    });
  });
  document.getElementById('btn-ai-pop-set-save')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-ai-pop-set-save');
    if (btn) btn.disabled = true;
    try { await aiSaveSettings(); } catch (e) { toast(String((e && e.message) || e), 'err'); } finally { if (btn) btn.disabled = false; }
  });
}
function aiPopSetOpenModal() {
  const overlay = document.getElementById('ai-pop-set-overlay');
  const host = document.getElementById('ai-pop-set-host');
  const panel = document.getElementById('ai-settings');
  if (!overlay || !host || !panel || aiPopSet.open) return;
  aiPopSet.parent = panel.parentNode;
  aiPopSet.next = panel.nextSibling;
  host.appendChild(panel);
  overlay.classList.remove('hidden');
  aiPopSet.open = true;
  aiPopSet.dirty = false;
  aiState.credEdit = null;
  aiPopSetWire();
  aiPopSetShow(aiPopSet.cat || 'model');
  aiLoadSettingsForm().catch(() => {});
}
async function aiPopSetClose() {
  if (!aiPopSet.open || aiPopSet.confirming) return false;
  if (aiPopSetHasUnsaved()) {
    aiPopSet.confirming = true;
    let ok = false;
    try {
      ok = await uiConfirm(t('AI 设置已修改但未保存，确定放弃修改吗？'));
    } finally {
      aiPopSet.confirming = false;
    }
    if (!ok || !aiPopSet.open) return false;
  }
  aiPopSet.dirty = false;
  aiState.credEdit = null;
  const panel = document.getElementById('ai-settings');
  if (panel && aiPopSet.parent) {
    try {
      if (aiPopSet.next && aiPopSet.next.parentNode === aiPopSet.parent) aiPopSet.parent.insertBefore(panel, aiPopSet.next);
      else aiPopSet.parent.appendChild(panel);
    } catch { /* ignore */ }
  }
  document.getElementById('ai-pop-set-overlay')?.classList.add('hidden');
  aiPopSet.open = false;
  aiPopSet.parent = null;
  aiPopSet.next = null;
  return true;
}

/* ===================== EProject 设置弹窗（2026-12-16 用户） =====================
 * 把原来的整页设置（#view-settings）搬进和 AI 设置相同的独立弹窗：左「设置」导航 + 搜索 + 分组，
 * 右侧大标题 + 卡片内容 + 顶部 X / 底部保存；只点 X 关闭（和 AI 设置窗口一致），点空白不关。
 */
const EP_SET_CATS = {
  lang: { title: '语言' },
  shortcuts: { title: '快捷键' },
  appearance: { title: '外观' },
  tools: { title: '内置工具' },
  ext: { title: '扩展' },
  about: { title: '关于' },
};
const epPopSet = { open: false, cat: 'lang', wired: false, baseline: null, gen: 0, confirming: false, extDirty: false };
/** 设置里需要点「保存」才落库的字段快照（语言 / 快捷键草稿 / 硬件区切换方式）。
 *  外观里的主题、背景、核显加速是改选即落库，不算「未保存」；扩展开关单独用 extDirty 记。 */
function epPopSetCapture() {
  const val = (id) => {
    const el = document.getElementById(id);
    return el ? String(el.value == null ? '' : el.value) : '';
  };
  const draft = state.shortcutDraft || {};
  const shortcuts = {};
  for (const k of Object.keys(draft).sort()) shortcuts[k] = String(draft[k] == null ? '' : draft[k]);
  return JSON.stringify({
    uiLang: val('set-ui-lang'),
    vscodeLang: val('set-vscode-lang'),
    hwLayoutShortcutMode: val('set-hw-shortcut-mode'),
    shortcuts,
  });
}
function epPopSetHasUnsaved() {
  if (epPopSet.extDirty) return true;
  return epPopSet.baseline != null && epPopSet.baseline !== epPopSetCapture();
}
function epPopSetClearExtWant() {
  try {
    if (state.ext && state.ext.want && typeof state.ext.want.clear === 'function') state.ext.want.clear();
  } catch { /* ignore */ }
}
function epPopSetShow(cat) {
  const key = Object.prototype.hasOwnProperty.call(EP_SET_CATS, cat) ? cat : 'lang';
  epPopSet.cat = key;
  const h = document.getElementById('ep-pop-set-heading');
  if (h) h.textContent = t(EP_SET_CATS[key].title);
  document.querySelectorAll('#ep-pop-set-nav .ai-pop-set-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.cat === key);
  });
  const host = document.getElementById('ep-pop-set-host');
  if (host) {
    host.querySelectorAll('fieldset[data-ep-sec]').forEach((sec) => {
      sec.hidden = sec.dataset.epSec !== key;
    });
  }
  const sc = document.querySelector('#ep-pop-set-overlay .ai-pop-set-scroll');
  if (sc) sc.scrollTop = 0;
}
function epPopSetWire() {
  if (epPopSet.wired) return;
  epPopSet.wired = true;
  document.getElementById('btn-ep-pop-set-close')?.addEventListener('click', () => epPopSetClose());
  document.querySelectorAll('#ep-pop-set-nav .ai-pop-set-item').forEach((b) => {
    b.addEventListener('click', () => epPopSetShow(b.dataset.cat));
  });
  const search = document.getElementById('ep-pop-set-search');
  search?.addEventListener('input', () => {
    const q = String(search.value || '').trim().toLowerCase();
    document.querySelectorAll('#ep-pop-set-nav .ai-pop-set-item').forEach((b) => {
      const hit = !q || String(b.textContent || '').toLowerCase().includes(q);
      b.classList.toggle('hidden', !hit);
    });
    document.querySelectorAll('#ep-pop-set-nav .ai-pop-set-group').forEach((g) => {
      let n = g.nextElementSibling;
      let any = false;
      while (n && !n.classList.contains('ai-pop-set-group')) {
        if (n.classList.contains('ai-pop-set-item') && !n.classList.contains('hidden')) any = true;
        n = n.nextElementSibling;
      }
      g.classList.toggle('hidden', !!q && !any);
    });
  });
  document.getElementById('btn-ep-pop-set-save')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-ep-pop-set-save');
    if (btn) btn.disabled = true;
    try { await saveSettings(); } catch (e) { toast(String((e && e.message) || e), 'err'); } finally { if (btn) btn.disabled = false; }
  });
}
function epPopSetOpen(cat) {
  const overlay = document.getElementById('ep-pop-set-overlay');
  if (!overlay) return;
  if (typeof cat === 'string' && EP_SET_CATS[cat]) epPopSet.cat = cat;
  const gen = ++epPopSet.gen;
  overlay.classList.remove('hidden');
  epPopSet.open = true;
  epPopSet.baseline = null;
  epPopSet.extDirty = false;
  epPopSetWire();
  epPopSetShow(epPopSet.cat || 'lang');
  // 表单是异步灌的（store/settings + 主题/工具/扩展扫描）：灌完再取基线，否则一打开就被当成已修改
  (async () => {
    try { await loadSettingsForm(); } catch { /* ignore */ }
    if (epPopSet.gen !== gen || !epPopSet.open) return;
    epPopSet.baseline = epPopSetCapture();
  })();
}
async function epPopSetClose() {
  if (!epPopSet.open || epPopSet.confirming) return;
  if (epPopSetHasUnsaved()) {
    epPopSet.confirming = true;
    let ok = false;
    try {
      ok = await uiConfirm(t('设置已修改但未保存，确定放弃修改吗？'));
    } finally {
      epPopSet.confirming = false;
    }
    if (!ok || !epPopSet.open) return;
  }
  const overlay = document.getElementById('ep-pop-set-overlay');
  if (overlay) overlay.classList.add('hidden');
  epPopSet.open = false;
  epPopSet.baseline = null;
  epPopSet.extDirty = false;
  epPopSet.gen++;
  // 扩展开关没点「导入」就关掉 → 丢掉这次勾选，下次打开按磁盘现状重新回填
  epPopSetClearExtWant();
}

/** 窗口根元素：左栏面板 / 右侧面板（两个根都在 HTML 里，克隆内容由 aiBuildRightPanel 挂上）。 */
function aiRoot(side) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const w = aiWins[s];
  if (!w) return null;
  if (!w.root) w.root = s === 'right' ? $('#sidebar-ai-right') : $('#sidebar-ai');
  return w.root || null;
}

/** 窗口内元素（两份 DOM 的 id 相同 → 只能从各自的面板根往下查；CSS 里的 #id 对两份都生效）。 */
function aiEls() {
  const root = aiRoot(aiCur);
  const q = (sel) => (root ? root.querySelector(sel) : null);
  return {
    panel: root,
    dock: $('#sidebar-ai-right'),
    dockSplitter: $('#ai-splitter'),
    dot: q('#ai-dot'),
    settingsBtn: q('#btn-ai-settings'),
    dockBtn: q('#btn-ai-dock'),
    closeDockBtn: q('#btn-ai-close-dock'),   // 用户 2026-09-29：右侧那份的 ✕（只在右侧显示）
    chat: q('#ai-chat'),
    setNav: q('#ai-setnav'),
    historyBtn: q('#btn-ai-history'),
    popBtn: q('#btn-ai-pop'),
    modelBox: q('#ai-model-sel'),   // 模型下拉的挂载点（原来是原生 <select id="ai-model">）
    newBtn: q('#btn-ai-new'),
    historyPop: q('#ai-history-pop'),   // 历史记录浮层（2026-12-16）
    historyList: q('#ai-history-list'),
    messages: q('#ai-messages'),
    input: q('#ai-input'),
    send: q('#btn-ai-send'),
    switchProj: q('#btn-ai-switch-proj'),   // 弹窗输入栏：切换到对话所属项目（2026-12-18）
    attachBtn: q('#btn-ai-attach'),   // + 添加文件（2026-11-25）
    draftFiles: q('#ai-draft-files'),
    abort: q('#btn-ai-abort'),
    hint: q('#ai-hint'),
    // ---- 以下都是「另一侧」的设置页元素（#view-ai-settings，全局唯一，不随窗口变） ----
    setView: $('#ai-settings'),
    // 引擎配置（mimocode.jsonc）那几段
    setPerms: $('#ai-set-perms'),
    setTools: $('#ai-set-tools'),
    setCompactAuto: $('#ai-set-compact-auto'),
    setMemoryWrite: $('#ai-set-memory-write'),
    setDreamAuto: $('#ai-set-dream-auto'),
    setDistillAuto: $('#ai-set-distill-auto'),
    setMaxContext: $('#ai-set-max-context'),
    setCompactReserved: $('#ai-set-compact-reserved'),
    setCheckpointThresholds: $('#ai-set-checkpoint-thresholds'),
    setDreamDays: $('#ai-set-dream-days'),
    setMaxConvMin: $('#ai-set-max-conv-min'),
    setInstructions: $('#ai-set-instructions'),
    setWatcherIgnore: $('#ai-set-watcher-ignore'),
    setSkillPaths: $('#ai-set-skill-paths'),
    setMcp: $('#ai-set-mcp'),
    setLogLevel: $('#ai-set-log-level'),
    setSnapshot: $('#ai-set-snapshot'),
    setFormatter: $('#ai-set-formatter'),
    setLsp: $('#ai-set-lsp'),
    setRetry: $('#ai-set-retry'),
    setPlugins: $('#ai-set-plugins'),
    setProviderTimeout: $('#ai-set-provider-timeout'),
    setConfigDump: $('#ai-set-config-dump'),
    setConfigRefresh: $('#btn-ai-config-refresh'),
    setBack: $('#btn-ai-settings-back'),
    setSave: $('#btn-ai-settings-save'),
    setAuthState: $('#ai-set-auth-state'),
    credList: $('#ai-set-cred-list'),
    credAdd: $('#btn-ai-cred-add'),
    // #ai-set-model-hint 已随「默认模型下方两行小字」删除（2026-11-25）
    setSkills: $('#ai-set-skills'),
    setProj: $('#ai-set-proj-constraints'),
    setProjName: $('#ai-set-proj-name'),
    setProjWs: $('#ai-set-proj-ws'),
    setGlobal: $('#ai-set-global-constraints'),
    setGlobalFile: $('#ai-set-global-file'),
    setWsToggle: $('#ai-set-proj-ws-toggle'),
    setWsFiles: $('#ai-set-proj-ws-files'),
  };
}

/**
 * 右侧 AI 窗口的 DOM = 左栏面板的**克隆**。两份内容因此逐项一致（不是两处手抄），
 * 里面的 id 也相同 —— 所有查询都从各自的面板根往下找，所以不会串台。
 */
/* 用户 2026-09-29：「AI对话和硬件分析的分隔线不对齐，改成对齐会好看」，
   同日追加：「通过拖动对话框上方的分隔线调整对话框高度，如果手动调整了对话框高度，则不需要和
   AI 解析对齐，是默认高度对齐就行，AI解析的分隔线固定高度」。
   → 所以两条线只按**默认高度**对齐：第一次量到一个可见的有效高度就锁住（--bottom-bar-h），
   之后用户把聊天框拖高/拖矮都不再跟随（左栏那块高度固定 = 分隔线固定）。
   锁定条件：面板真的显示出来了（宽度 > 40）—— 侧栏没开 AI / 被折叠时宽度是 0，那时量到的高度
   不代表默认高度（实测同一面板 108px / 123px 两种，差别来自提示文字换行）。 */
let bottomBarH = 0;
function syncBottomBarHeight() {
  if (bottomBarH) return; // 已锁住：固定高度，不再跟随
  const el = document.querySelector('#sidebar-ai .ai-composer') || document.querySelector('.ai-composer');
  if (!el) return;
  // 量的是「默认高度」：两侧各自拖出来的高度（--ai-composer-h，写在面板上）先摘掉再量，否则会把拖过的高度当默认
  const root = document.documentElement;
  const panels = ['#sidebar-ai', '#sidebar-ai-right'].map((s) => $(s)).filter(Boolean);
  const saved = panels.map((p) => [p, p.style.getPropertyValue('--ai-composer-h')]).filter(([, v]) => v);
  for (const [p] of saved) p.style.removeProperty('--ai-composer-h');
  const r = el.getBoundingClientRect();
  for (const [p, v] of saved) p.style.setProperty('--ai-composer-h', v);
  if (r.width < 40 || r.height <= 0) return; // 面板还没显示 → 先不锁
  bottomBarH = Math.round(r.height);
  root.style.setProperty('--bottom-bar-h', bottomBarH + 'px');
}

/** 拖动输入区上方那条分隔线改聊天框高度。**左右两栏各自独立**（用户 2026-09-29：「左右栏可以单独调整高度」）：
 *  拖动只改被拖那一侧的 `--ai-composer-h`（写在面板 #sidebar-ai / #sidebar-ai-right 上，不写 root，
 *  所以两侧互不影响），并按 left/right 分开落库到 settings.aiComposerH = { left, right }。
 *  用事件委派：右侧面板是左侧克隆出来的，逐个挂监听容易漏。 */
const AI_COMPOSER_MIN = 160; // 默认高度（用户 2026-12-14：输入框默认高度对齐截图；也是拖动最小高度）
const AI_COMPOSER_MAX = 240; // 顶到头也就这么高，再多输入框就太空了
function composerPanelOf(el) {
  return (el && el.closest && el.closest('#sidebar-ai, #sidebar-ai-right')) || null;
}
function composerSideOf(el) {
  const p = composerPanelOf(el);
  return p && p.id === 'sidebar-ai-right' ? 'right' : 'left';
}
function bindComposerResize() {
  let drag = null;
  document.addEventListener('pointerdown', (e) => {
    const box = e.target.closest && e.target.closest('.ai-composer');
    if (!box) return;
    const r = box.getBoundingClientRect();
    if (e.clientY - r.top > 5) return; // 只认贴着上边框那 5px（热区见 styles.css 的 ::before）
    drag = { startY: e.clientY, startH: r.height, side: composerSideOf(box), panel: composerPanelOf(box), h: Math.round(r.height) };
    document.body.classList.add('composer-resizing');
    e.preventDefault();
  });
  document.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const h = Math.min(AI_COMPOSER_MAX, Math.max(AI_COMPOSER_MIN, Math.round(drag.startH + (drag.startY - e.clientY))));
    drag.h = h;
    (drag.panel || document.documentElement).style.setProperty('--ai-composer-h', h + 'px');
  });
  const endDrag = () => {
    if (!drag) return;
    const { side, h, panel } = drag;
    drag = null;
    document.body.classList.remove('composer-resizing');
    if (!h) return;
    // 那一侧拖出来的高度单独落库（另一侧不动）
    const cur = (state.settings && state.settings.aiComposerH) || {};
    const base = typeof cur === 'number' ? { left: cur } : cur; // 兼容早期只存一个数字的写法
    const next = Object.assign({}, base, { [side]: Math.round(h) });
    eproject.store.setSettings({ aiComposerH: next }).then((s) => { if (s) state.settings = s; }).catch(() => {});
    if (panel) panel.style.setProperty('--ai-composer-h', Math.round(h) + 'px');
  };
  document.addEventListener('pointerup', endDrag);
  document.addEventListener('pointercancel', endDrag);
}
bindComposerResize();

/** 启动/换布局时把两侧各自拖出来的高度还原（没拖过的那侧就不设，走默认高度）。 */
function restoreComposerHeight() {
  const raw = (state.settings && state.settings.aiComposerH) || {};
  const bySide = typeof raw === 'number' ? { left: raw } : raw; // 兼容早期只存一个数字的写法
  document.documentElement.style.removeProperty('--ai-composer-h'); // 早期版本把高度写在 root（两侧共用），清掉
  for (const [side, sel] of [['left', '#sidebar-ai'], ['right', '#sidebar-ai-right']]) {
    const panel = $(sel);
    if (!panel) continue;
    const h = Number(bySide[side]) || 0;
    // 老库里的 108 是旧默认高度；低于新默认最小值的存值一律忽略，走新的默认 160。
    if (h >= AI_COMPOSER_MIN) panel.style.setProperty('--ai-composer-h', h + 'px');
    else panel.style.removeProperty('--ai-composer-h');
  }
}

// 2026-11-26 卡死根治：resize 洪水里每拍都量 DOM 写变量会拖慢整个窗口 → 150ms 节流（首尾各一次）
let sbhTimer = 0, sbhLast = 0;
window.addEventListener('resize', () => {
  const now = performance.now();
  const run = () => { sbhTimer = 0; sbhLast = performance.now(); syncBottomBarHeight(); };
  if (now - sbhLast >= 150) { run(); return; }
  if (!sbhTimer) sbhTimer = setTimeout(run, 150);
});

function aiBuildRightPanel() {
  const src = $('#sidebar-ai');
  const dst = $('#sidebar-ai-right');
  if (!src || !dst) return false;
  aiWins.left.root = src;
  aiWins.right.root = dst;
  src.dataset.aiSide = 'left';
  dst.dataset.aiSide = 'right';
  if (!dst.dataset.built) {
    for (const node of [...src.children]) dst.appendChild(node.cloneNode(true));
    dst.dataset.built = '1';
    dst.classList.add('hidden');
  }
  // 右侧那份是克隆出来的 → 面板出现后再量一次（锁默认高度只有第一次算数）
  syncBottomBarHeight();
  return true;
}

/** 某个窗口现在是不是「开着」：真可见才算（2026-11-26 用户：收起/切到别的功能也要释放「已打开」）。
 *  nav 收起 / 侧栏切到别的功能 / 右侧 dock 关掉 → 面板不可见 → 不算占着会话。 */
function aiSideOpen(side) {
  const el = side === 'left' ? $('#sidebar-ai') : $('#sidebar-ai-right');
  if (!el || el.classList.contains('hidden')) return false;
  if (side === 'left' && state.sidebarMode !== 'ai') return false;
  return el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0;
}

/** 以窗口为单位跑一遍（把 aiFocus 恢复回来）。 */
function aiEachWindow(fn, sides = AI_SIDES) {
  const keep = aiCur;
  try {
    for (const s of sides) {
      aiFocus(s);
      fn(s);
    }
  } finally {
    aiFocus(keep);
  }
}

/** 引擎级变化（状态点 / 模型清单 / 会话列表）要同时刷到两个窗口。 */
function aiRenderAll() {
  aiEachWindow(() => {
    aiRenderStatus();
    aiRenderSwitchProj();
    aiRenderModelSel();
    aiRenderSessions();
    aiRenderMessages();
  });
}

/** 「已打开」占位跟实时状态走（2026-11-26）：任何影响「哪侧开着 / 谁占着哪个会话」的变化后，
 *  两个窗口的对话下拉都要重画，否则另一侧还挂着过期的「已打开」/缺了新的「已打开」。 */
function aiResyncHolds() {
  aiEachWindow(() => aiRenderSessions());
}

/** 开窗时若本窗记着的会话已被另一侧（正开着的）占走 → 让位，自动切到最新的可用对话（2026-11-26）。
 *  场景：A 开 X → A 关 → B 开走 X → 再开 A，A 不该和 B 抢 X，自动跳到最新历史对话。 */
async function aiResolveHeldConflict(side) {
  const w = aiWins[side];
  if (!w || !w.state.sessionId) return;
  const heldBy = (id, self) => AI_SIDES.some((s) => s !== self && aiSideOpen(s) && aiWins[s].state.sessionId === id);
  if (!heldBy(w.state.sessionId, side)) return; // 没冲突
  const list = aiState.sessions || [];
  const free = list.find((x) => x && x.id && !heldBy(x.id, side)); // 最新（清单首）且没被占的
  aiFocus(side);
  if (free && free.id) {
    try {
      await aiOpenSession(free.id, {
        dir: free.__dir,
        projectId: free.__projectId,
        projectName: free.__projectName,
        title: free.title || '',
      });
    } catch { /* 起不来就留着，下次发送自建 */ }
  } else {
    w.state.sessionId = '';
    w.state.msgs.clear();
    aiRenderSessions();
    aiRenderMessages();
  }
  aiFocus(side);
}


/**
 * 会话工作目录：开了「项目工作区」就是该项目的 AI 工作区文件夹（记忆/杂项 + 文件清单都在那儿，
 * 引擎会把它的 AGENTS.md 当项目约束读进去）；否则退回软件工程根 → 硬件工程 → 项目根。
 */
function aiWorkDir() {
  if (aiState.workDir) return aiState.workDir;
  const sw = typeof getActiveSw === 'function' ? getActiveSw() : null;
  if (sw && sw.rootDir) return sw.rootDir;
  const hw = typeof getActiveHw === 'function' ? getActiveHw() : null;
  if (hw && hw.rootDir) return hw.rootDir;
  const p = typeof getSelected === 'function' ? getSelected() : null;
  return (p && p.rootDir) || '';
}

function aiSetHint(text) {
  aiState.hint = text || '';
  const { hint } = aiEls();
  if (hint) hint.textContent = aiState.hint;
}

function aiRenderStatus() {
  const { dot, send, abort } = aiEls();
  const st = aiState.status || {};
  // 加载中 = 黄，加载失败 = 红（用户 2026-12-15：失败只在状态球体现，下方不写文字）
  const state = (aiState.starting || st.starting || aiState.loading) ? 'busy'
    : aiState.loadErr ? 'err'
    : st.running ? (aiState.busy ? 'busy' : 'on')
    : st.error ? 'err' : 'off';
  if (dot) {
    dot.dataset.state = state;
    // 顶栏不再显示「引擎就绪 · 端口…」文字：状态收进这个点的 tooltip 里
    dot.title = [
      aiState.starting || st.starting ? t('引擎启动中…') : st.running ? t('引擎就绪 · 端口 {port}', { port: st.port }) : st.error ? String(st.error) : t('AI 引擎未启动'),
      st.engine && st.engine.description,
    ].filter(Boolean).join('\n');
  }
  const inPop = aiPanelInPopup(aiCur);
  if (send) {
    // 弹窗里发送/暂停合并（2026-12-18 用户）：空闲=发送、busy=暂停（可点停止）；侧边栏保持原样
    send.disabled = inPop ? (!aiState.busy && !aiState.sessionId) : (aiState.busy || !aiState.sessionId);
    const sendTitle = inPop && aiState.busy ? t('暂停') : t('发送 (Enter)');
    send.title = sendTitle;
    send.setAttribute('aria-label', sendTitle);
  }
  if (abort) abort.disabled = !aiState.busy;
  const chatEl = aiEls().chat;
  if (chatEl) chatEl.classList.toggle('ai-busy', !!aiState.busy);
  const pdot = document.getElementById('ai-pop-dot');
  if (pdot) {
    pdot.dataset.state = state;
    pdot.title = dot && dot.title ? dot.title : t('AI 引擎未启动');
  }
  aiRenderSwitchProj();
}

/** 这个面板是否正搬在 AI 弹窗里（`aiPop.open` 只有一侧）。 */
function aiPanelInPopup(side = aiCur) {
  return !!(aiPop.open && aiPop.side === side && aiRoot(side) && aiRoot(side).closest && aiRoot(side).closest('#ai-pop-overlay'));
}

/** 弹窗输入栏：当前查看的对话不属于工作区项目时显示「切换项目」按钮。 */
function aiRenderSwitchProj(side = aiCur) {
  const root = aiRoot(side);
  const btn = root ? root.querySelector('#btn-ai-switch-proj') : null;
  if (!btn) return;
  const conv = aiWins[side] && aiWins[side].state.conv;
  const pid = conv && conv.sessionId ? (conv.projectId || '') : '';
  const wsId = state.selectedId || '';
  const p = pid && pid !== wsId ? (state.projects || []).find((x) => x && x.id === pid) || null : null;
  const show = !!(aiPanelInPopup(side) && p);
  btn.classList.toggle('hidden', !show);
  if (show) {
    btn.dataset.projectId = pid;
    btn.textContent = t('切换项目');
    const tip = t('在工作区打开项目：{name}', { name: p.name || '' });
    btn.title = tip;
    btn.setAttribute('aria-label', tip);
  }
}

/** 点击弹窗「切换项目」：工作区切到当前对话所属项目；该项目若还没进 AI 弹窗「打开项目」，也标记为打开。
 *  工作区项目（只有一个）与 AI 弹窗打开项目（可多个）是两套状态（2026-12-18 用户）。 */
async function aiSwitchWorkspaceToConv(side = aiCur) {
  const st = aiWins[side] && aiWins[side].state;
  const conv = st && st.conv;
  const pid = conv && conv.sessionId ? (conv.projectId || '') : '';
  if (!pid || pid === state.selectedId) return;
  const p = (state.projects || []).find((x) => x && x.id === pid);
  if (!p) return;
  try {
    await selectProject(pid, { force: false });
    if (state.selectedId !== pid) return; // 取消 / 锁被占 / 守卫拦住
    await aiSyncProjectWorkspace({ sync: true }).catch(() => {});
    aiFocus(side);
    aiMarkProjectOpened(pid);
    aiRenderAll();
    if (aiPop.open) await aiPopReload().catch(() => {});
  } catch (err) {
    toast(String((err && err.message) || err), 'err');
  }
}

/**
 * 历史记录浮层（2026-12-16 用户：删掉原来的对话下拉框，点顶栏历史图标后像 EAI 一样弹出）。
 * 结构照 EAI 的 .ai-hist-pop：浮层挂在面板标题栏下方，列表每行 = 可点开的标题 + 更新时间 + 悬停出现的删除 ✕。
 * 原来的 #ai-sessions 下拉框（AI 栏里那一行 Untitled）已彻底移除。
 */
function aiHistTime(s) {
  const ts = (s && s.time && (s.time.updated || s.time.created)) || (s && (s.updated || s.created)) || 0;
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n < 1e12 ? n * 1000 : n);
  if (Number.isNaN(d.getTime())) return '';
  const p = (v) => String(v).padStart(2, '0');
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function aiRenderSessions() {
  const side = aiCur;
  const E = aiEls();
  const pop = E.historyPop;
  const listEl = E.historyList;
  if (!pop || !listEl) return;
  if (!aiWins[side].state.histOpen) return;
  listEl.innerHTML = '';
  const list = aiState.sessions || [];
  const cur = aiState.sessionId;
  const rows = list.slice(0, 50).map((s) => ({
    id: s.id,
    title: (s.title || s.slug || '').trim() || t('未命名会话'),
    raw: s,
  }));
  // 当前这条可能还没回到列表里（新开的对话）→ 补一条，别让当前会话在历史里消失
  if (cur && !rows.some((r) => r.id === cur)) rows.unshift({ id: cur, title: t('当前对话（新）'), raw: null });
  if (!rows.length) {
    const em = document.createElement('div');
    em.className = 'ai-hist-empty';
    em.textContent = t('暂无历史会话');
    listEl.appendChild(em);
    return;
  }
  for (const r of rows) {
    const wrap = document.createElement('div');
    wrap.className = 'ai-hist-item';
    wrap.dataset.id = r.id;
    const row = document.createElement('button');
    row.type = 'button';
    // 用户 2026-11-10：「一个对话在其中一个窗口选中，则其他窗口不能打开」；
    // 2026-11-26 修：只有**还开着**的另一侧才占（关掉另一侧后立即释放）。
    const held = AI_SIDES.some((s) => s !== side && aiSideOpen(s) && aiWins[s].state.sessionId === r.id);
    row.className = 'ai-hist-row' + (r.id === cur ? ' on' : '') + (held ? ' held' : '');
    row.setAttribute('aria-current', r.id === cur ? 'true' : 'false');
    if (held) row.title = t('已在另一个 AI 窗口打开');
    const txt = document.createElement('span');
    txt.className = 't';
    txt.textContent = r.title;
    txt.title = r.title;
    row.appendChild(txt);
    const bits = [];
    if (held) bits.push(t('已打开'));
    const tm = aiHistTime(r.raw);
    if (tm) bits.push(tm);
    if (bits.length) {
      const meta = document.createElement('span');
      meta.className = 'm';
      meta.textContent = bits.join(' · ');
      row.appendChild(meta);
    }
    row.addEventListener('click', () => {
      if (held) return;
      aiFocus(side);
      aiSetHistoryPop(false, side);
      if (r.id !== aiState.sessionId) {
        const raw = r.raw || {};
        aiOpenSession(r.id, raw.id ? {
          dir: raw.__dir,
          projectId: raw.__projectId,
          projectName: raw.__projectName,
          title: r.title,
        } : {}).catch(() => {});
      }
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ai-hist-del';
    del.title = t('删除这个对话');
    del.setAttribute('aria-label', t('删除这个对话'));
    del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"'
      + ' stroke-linecap="round" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';
    del.addEventListener('click', (ev) => {
      ev.stopPropagation();   // 别顺带选中/打开这条对话
      ev.preventDefault();
      aiFocus(side);
      aiDeleteSession(r.id, r.title, r.raw && r.raw.__dir);
    });
    wrap.append(row, del);
    listEl.appendChild(wrap);
  }
}

/** 展开/收起历史记录浮层（某个窗口展开时，另一侧的立即收起）。 */
function aiSetHistoryPop(open, side = aiCur) {
  for (const s of AI_SIDES) {
    const root = aiRoot(s);
    const el = root ? root.querySelector('#ai-history-pop') : null;
    const btn = root ? root.querySelector('#btn-ai-history') : null;
    const on = !!open && s === side && !!el;
    aiWins[s].state.histOpen = on;
    if (el) {
      el.classList.toggle('on', on);
      el.setAttribute('aria-hidden', on ? 'false' : 'true');
    }
    if (btn) {
      btn.classList.toggle('ai-hist-on', on);
      btn.setAttribute('aria-expanded', on ? 'true' : 'false');
    }
  }
  if (open) {
    try { aiSetModelMenu(false, null); } catch { /* ignore */ }
  }
}

/**
 * 自绘确认框（用户 2026-10-26：「删除对话历史的弹窗自己设计一个，不要用windows的」）。
 * 复用 .modal 观感；Enter＝确定、Esc/点空白/✕＝取消，和原生 confirm 一致；
 * 焦点默认落在「取消」上，删除类操作防误触。
 * @returns {Promise<boolean>}
 */
/** 把「这个工程上次打开哪个软件/硬件/图纸」写进 settings.lastPages[projectId]。
 *  存盘在 projects.json（见 store），应用重启/切项目都从这里恢复。
 *  - swId / hwId：顶部两个工程下拉框的选择
 *  - kind / file：最后一次打开的原理图或 PCB
 *  - hwDocs：每个硬件工程各自最后打开的图纸（切硬件工程再切回来也能还原）
 */
function saveProjectSelection(patch = {}) {
  const pid = state.selectedId;
  if (!pid) return;
  const pages = { ...(state.settings?.lastPages || {}) };
  pages[pid] = { ...(pages[pid] || {}), ...patch };
  state.settings = { ...(state.settings || {}), lastPages: pages };
  eproject.store
    .setSettings({ lastPages: pages })
    .then((s) => {
      if (s) state.settings = s;
    })
    .catch(() => {});
}

/** 记住某工程最后显示的图纸/PCB（2026-11-23 用户：「切换项目后显示上次退出此项目时的页面」）。 */
function rememberHwDoc(kind, doc) {
  const pid = state.selectedId;
  if (!pid || !doc || !doc.file) return;
  const pidState = (state.settings?.lastPages || {})[pid] || {};
  const hwDocs = { ...(pidState.hwDocs || {}) };
  if (state.activeHwId) hwDocs[state.activeHwId] = { kind, file: doc.file };
  saveProjectSelection({
    kind,
    file: doc.file,
    hwId: state.activeHwId || '',
    swId: state.activeSwId || '',
    hwDocs,
  });
}

/**
 * 用户 2026-12-18：打开工程时不再弹「找不到以下文件（可能已被外部删除）」提示；
 * 直接自动清理磁盘上已不存在的软件/硬件工程（根目录不存在），写回项目并清掉失效的 lastPages 选择。
 * 软件工程被清空后，界面与其他无软件工程的项目一样只显示硬件。
 */
async function pruneMissingProjectEntries(p) {
  if (!p) return false;
  const missing = async (dir) => {
    if (!dir) return false;
    try {
      const st = await eproject.fs.stat(dir);
      return !st || st.exists !== true;
    } catch {
      return true;
    }
  };
  const software = [];
  const removedSw = [];
  for (const s of p.software || []) {
    if (s.rootDir && (await missing(s.rootDir))) removedSw.push(s.id);
    else software.push(s);
  }
  const hardware = [];
  const removedHw = [];
  for (const h of p.hardware || []) {
    if (h.rootDir && (await missing(h.rootDir))) removedHw.push(h.id);
    else hardware.push(h);
  }
  if (!removedSw.length && !removedHw.length) return false;
  await eproject.store.updateProject(p.id, { software, hardware });
  const pages = { ...(state.settings?.lastPages || {}) };
  const cur = { ...(pages[p.id] || {}) };
  let pageChanged = false;
  if (cur.swId && removedSw.includes(cur.swId)) { cur.swId = ''; pageChanged = true; }
  if (cur.hwId && removedHw.includes(cur.hwId)) { cur.hwId = ''; pageChanged = true; }
  if (cur.hwDocs) {
    for (const hid of removedHw) {
      if (hid in cur.hwDocs) { delete cur.hwDocs[hid]; pageChanged = true; }
    }
  }
  if (pageChanged) {
    pages[p.id] = cur;
    const s = await eproject.store.setSettings({ lastPages: pages }).catch(() => null);
    if (s) state.settings = s;
  }
  await reloadProjects();
  return true;
}

/** 单按钮提示弹窗（复用 uiConfirm 的自绘弹层样式）。 */
function uiAlert(message) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal';
    const card = document.createElement('div');
    card.className = 'modal-card confirm';
    const msg = document.createElement('div');
    msg.className = 'confirm-msg';
    msg.style.whiteSpace = 'pre-wrap';
    msg.style.userSelect = 'text';
    msg.textContent = String(message || '');
    card.appendChild(msg);
    const foot = document.createElement('div');
    foot.className = 'modal-footer';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn small primary';
    ok.textContent = t('知道了');
    foot.appendChild(ok);
    card.appendChild(foot);
    wrap.appendChild(card);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      resolve(true);
    };
    const onKey = (e) => {
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish();
      }
    };
    wrap.addEventListener('mousedown', (e) => {
      if (e.target === wrap) finish();
    });
    ok.addEventListener('click', finish);
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    ok.focus();
  });
}

function uiConfirm(message, opts = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal';
    const card = document.createElement('div');
    card.className = 'modal-card confirm';
    const msg = document.createElement('div');
    msg.className = 'confirm-msg';
    msg.textContent = String(message || '');
    card.appendChild(msg);
    const foot = document.createElement('div');
    foot.className = 'modal-footer';
    const ok = document.createElement('button');
    ok.type = 'button';
    // 确认框主按钮统一用全局主按钮样式（蓝色 primary），不再标红（用户 2026-12-15：「这个按钮颜色不对，你看一下别的按钮」）
    ok.className = 'btn small primary';
    ok.textContent = t('确定');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn small ghost';
    cancel.textContent = t('取消');
    foot.appendChild(ok);
    foot.appendChild(cancel);
    card.appendChild(foot);
    wrap.appendChild(card);
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    };
    wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) finish(false); });
    ok.addEventListener('click', () => finish(true));
    cancel.addEventListener('click', () => finish(false));
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    cancel.focus();
  });
}

/** 硬件区发送到 AI 时的左右选择弹窗：两个 AI 侧栏都开着时询问发到哪边；返回 'left' / 'right' / null。 */
function uiChooseAiSide() {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal';
    const card = document.createElement('div');
    card.className = 'modal-card confirm';
    const msg = document.createElement('div');
    msg.className = 'confirm-msg';
    msg.textContent = t('发送到哪一侧 AI 侧栏？');
    card.appendChild(msg);
    const foot = document.createElement('div');
    foot.className = 'modal-footer';
    const mk = (label, cls, val) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = t(label);
      b.dataset.side = val || '';
      if (val) b.addEventListener('click', () => finish(val));
      else b.addEventListener('click', () => finish(null));
      return b;
    };
    const left = mk('左边', 'btn small primary', 'left');
    const right = mk('右边', 'btn small primary', 'right');
    const cancel = mk('取消', 'btn small ghost', null);
    foot.append(left, right, cancel);
    card.appendChild(foot);
    wrap.appendChild(card);
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
    };
    wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) finish(null); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    left.focus();
  });
}

/** 自绘单行输入框（同 uiConfirm 风格，不用 Windows 原生 prompt）：返回去空白后的字符串或 null。 */
function uiPrompt(opts = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal';
    const card = document.createElement('div');
    card.className = 'modal-card confirm';
    const head = document.createElement('div');
    head.className = 'modal-header';
    const h2 = document.createElement('h2');
    h2.textContent = opts.title || t('请输入');
    head.appendChild(h2);
    card.appendChild(head);
    const field = document.createElement('div');
    field.className = 'prompt-field';
    const label = document.createElement('label');
    label.textContent = opts.label || '';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'prompt-input';
    input.value = opts.value || '';
    input.placeholder = opts.placeholder || '';
    input.autocomplete = 'off';
    input.spellcheck = false;
    field.append(label, input);
    card.appendChild(field);
    const foot = document.createElement('div');
    foot.className = 'modal-footer';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn small primary';
    ok.textContent = opts.confirm || t('确定');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn small ghost';
    cancel.textContent = t('取消');
    foot.append(ok, cancel);
    card.appendChild(foot);
    wrap.appendChild(card);
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      resolve(val);
    };
    const submit = () => finish(String(input.value || '').trim() || null);
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); submit(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
    };
    wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) finish(null); });
    ok.addEventListener('click', submit);
    cancel.addEventListener('click', () => finish(null));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); submit(); } });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    input.focus();
    input.select();
  });
}

/** 删掉一条对话（引擎里是真删，删了就找不回来）。删的正好是当前这条时，换到剩下最新的一条。 */
async function aiDeleteSession(id, title, dir) {
  const side = aiCur;
  if (!id) return;
  if (!(await uiConfirm(t('删除对话「{name}」？删了就找不回来了。', { name: title || t('未命名会话') })))) return;
  try {
    await eproject.mimo.sessionDelete(id, dir || aiWorkDir());
    aiConvModels.delete(id);
    aiBlankSessions.delete(id);
    aiFocus(side);
    await aiLoadSessions();   // 重新拉列表（两个窗口共用同一份清单）
    // 哪个窗口正开着这条被删的对话，就给它换一条；一条都不剩就新建
    for (const s of AI_SIDES.filter((x) => aiWins[x].state.sessionId === id)) {
      aiFocus(s);
      const next = (aiState.sessions || [])[0];
      if (next) {
        await aiOpenSession(next.id, {
          dir: next.__dir,
          projectId: next.__projectId,
          projectName: next.__projectName,
          title: next.title || '',
        });
      } else await aiNewSession();
    }
    aiFocus(side);
    aiRenderAll();
    toast(t('对话已删除'), 'ok');
  } catch (err) {
    aiFocus(side);
    toast(t('删除对话失败：{msg}', { msg: String((err && err.message) || err) }), 'err');
  }
}

function aiPartText(part) {
  if (!part) return '';
  const st = part.state || {};
  if (part.type === 'text') return part.text || '';
  // 思考（reasoning）不再混进正文：模型会把它写成「思考：……」一大段，正文被淹掉。
  // 单独走 aiMessageReasoning()，渲染成可折叠的灰块（见 aiRenderMessages）。
  if (part.type === 'reasoning') return '';
  if (part.type === 'tool') {
    const input = st.input || part.input || {};
    const what = input.command || input.filePath || input.path || input.pattern || input.description || '';
    const label = part.tool || st.title || 'tool';
    const status = st.status || part.status || '';
    return `⚙ ${label}${what ? ` ${String(what).slice(0, 200)}` : ''}${status ? `  (${status})` : ''}`;
  }
  if (part.type === 'step-start' || part.type === 'step-finish') return '';
  return '';
}

/** 这条消息里的思考文本（reasoning part），渲染成可折叠块用。 */
function aiMessageReasoning(msg) {
  if (!msg) return '';
  const chunks = [];
  for (const p of (msg.parts || new Map()).values()) {
    if (p && p.type === 'reasoning' && p.text) chunks.push(String(p.text));
  }
  return chunks.join('\n').trim();
}

function aiMessageText(msg) {
  if (!msg) return '';
  const parts = [...(msg.parts || new Map()).values()];
  const chunks = [];
  for (const p of parts) {
    const text = aiPartText(p);
    if (text) chunks.push(text);
  }
  if (chunks.length) return chunks.join('\n');
  // 有些事件只带 info（没有 parts）：把已完成消息的文本兜一下
  return msg.text || '';
}

/** 内置提示词的「隐藏上下文」头（hwPartPrompt 等隐藏段以这句开头，好被剥掉）。 */
const AI_BUILTIN_HEAD_RE = /^(?:你是硬件工程师[^\n]*|【当前工作区打开的工程】[^\n]*)\n[\s\S]*?\n\n/;
/** 「发送至AI窗口」元器件信息的隐藏头（2026-11-26）：必须以「你是硬件工程师」开头，
 *  aiStripBuiltInPrompt 的正则才认、才把整段剥掉不显示到气泡（不走 t()，保证中英 UI 都能剥）。 */
const AI_PART_HEAD = '你是硬件工程师，正在看一个已有的工程（不要改文件，只做分析）。';

/**
 * 显示层剥掉内置提示词（用户 2026-10-26：「AI窗口不要展示内置的提示词」）。
 * 发出去的全文带着它（模型要看上下文），界面上只留用户那句问话；
 * 本地气泡和引擎回声都走这里，所以两边显示一致、去重仍按全文比对。
 */
function aiStripSystemReminders(s) {
  return String(s || '')
    .replace(/\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '\n')
    .replace(/\s*<system>[\s\S]*?<\/system>\s*/g, '\n');
}
function aiStripBuiltInPrompt(msg) {
  let s = aiMessageText(msg);
  if (msg && msg.role === 'user') {
    s = s.replace(AI_BUILTIN_HEAD_RE, '');
    // 引擎注入的用户消息正文尾巴（Session environment / Memory paths / Skill catalog 等
    // <system-reminder> 块）只在界面隐藏，发送给模型的全文不变（用户 2026-12-18 第 5 条）。
    s = aiStripSystemReminders(s);
    // 附件内联/路径块（【附件 N 个；…】…）只给模型看，聊天气泡不展示（用户 2026-12-18 第 1 条）
    s = s.replace(/\n*【附件[\s\S]*$/, '');
    s = s.replace(/\n{3,}/g, '\n\n').trim();
  }
  return s;
}

function aiIsNearBottom(box) {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 24;
}

/**
 * 工具调用块（2026-11-10：「调用工具的图标变成锤子图标」「路径会很长，一个路径默认显示两行，
 * 剩余的折叠，可以展开」）：锤子图标 + 工具名 + 状态一行；参数/路径整块默认两行截断，「展开」看全文。
 * 展开状态记在 aiToolOpen（按 part id）：流式输出反复重渲染不丢。
 */
function aiToolWhat(p) {
  const input = (p.state && p.state.input) || p.input || {};
  return String(input.command ?? (input.path ? `${input.path}\n${input.oldText ? `${input.oldText}\n→ ${input.newText}` : input.content ?? ''}` : input.text ?? input.arg ?? ''));
}

function aiToolStatusText(p) {
  const st = (p.state && p.state.status) || p.status || '';
  if (st === 'running') {
    // 这一轮已经不在跑（中止/引擎记账丢了）还挂着 running：明说「已中断」，别永远 (running)
    if (!aiState.busy) return `(${t('已中断')})`;
    const start = p.state && p.state.time && p.state.time.start;
    const mins = start ? Math.floor((Date.now() - Number(start)) / 60000) : -1;
    return mins >= 1 ? `(running · ${t('{n} 分钟', { n: mins })})` : '(running)';
  }
  return st ? `(${st})` : '';
}

function aiToolBlock(p) {
  const wrap = document.createElement('div');
  wrap.className = 'ai-tool';
  const head = document.createElement('div');
  head.className = 'ai-tool-head';
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', 'ai-tool-icon');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('aria-hidden', 'true');
  // 锤子：斜 45° 的锤头 + 锤柄（13px 下依然可辨）
  icon.innerHTML = '<rect x="7.8" y="1" width="7.4" height="3.4" rx="1.2" transform="rotate(45 11.5 2.7)" fill="currentColor"/><path d="M11 5.7 3.2 13.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
  const name = document.createElement('span');
  name.className = 'ai-tool-name';
  const label = String(p.tool || 'tool');
  const first = aiToolWhat(p).trim().split(/\s+/)[0] || '';
  name.textContent = first ? `${label} ${first}` : label;
  const status = document.createElement('span');
  status.className = 'ai-tool-status';
  status.textContent = aiToolStatusText(p);
  head.append(icon, name, status);

  const args = document.createElement('div');
  args.className = 'ai-tool-args';
  args.textContent = aiToolWhat(p);

  const key = String(p.id || `${p.tool}-${aiToolWhat(p).slice(0, 48)}`);
  const tog = document.createElement('button');
  tog.type = 'button';
  tog.className = 'ai-tool-toggle';
  const sync = () => {
    const open = aiToolOpen.has(key);
    args.classList.toggle('open', open);
    tog.textContent = open ? t('收起') : t('展开');
  };
  tog.addEventListener('click', () => {
    if (aiToolOpen.has(key)) aiToolOpen.delete(key); else aiToolOpen.add(key);
    sync();
  });
  sync();
  wrap.append(head, args, tog);
  // 「展开」只在真的超过两行时出现（收起态量高）；展开中的行始终保留按钮好收回去
  requestAnimationFrame(() => {
    const over = args.scrollHeight > args.clientHeight + 2;
    if (!over && !aiToolOpen.has(key)) tog.hidden = true;
  });
  return wrap;
}

/** 发送记录里的附件/元器件 chip（2026-11-26 用户：「发送的记录上应该也有这些文件等，而不是只有我的文字」）：
 *  和输入框上方的草稿 chip 同款（.ai-draft-file），列出随消息带走的文件名 / 元器件位号 / 附图数。 */
// ── Markdown 渲染（2026-11-26 用户：AI 回答里的 粗体/标题/表格/分隔线 是 Markdown，
//  以前按纯文本字面显示；这里渲染成真格式）。安全口径：先把源文转义成纯文本，再套「只有我们生成的」
//  安全标签——AI 输出里的 <script> 等一律变文字，不会执行；链接 URL 只放行 http/https/mailto/#。
function aiEscapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function aiMdInline(s) {
  let x = s;
  x = x.replace(/`([^`]+)`/g, '<code>$1</code>');
  x = x.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>');
  x = x.replace(/__([\s\S]+?)__/g, '<strong>$1</strong>');
  x = x.replace(/~~([\s\S]+?)~~/g, '<del>$1</del>');
  x = x.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) =>
    /^(https?:|mailto:|#|\/)/i.test(u) ? `<a href="${u}" target="_blank" rel="noreferrer">${t}</a>` : `${t}（${u}）`);
  x = x.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  x = x.replace(/(^|[^_\w])_([^_\n]+)_/g, '$1<em>$2</em>');
  return x;
}
function aiMdTable(rows) {
  const cells = (r) => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => aiMdInline(c.trim()));
  const head = cells(rows[0]);
  let h = '<table><thead><tr>' + head.map((c) => `<th>${c}</th>`).join('') + '</tr></thead><tbody>';
  for (let r = 1; r < rows.length; r++) {
    if (/^\s*\|[\s\-:|]*\|?\s*$/.test(rows[r])) continue; // 分隔行 |---|
    h += '<tr>' + cells(rows[r]).map((c) => `<td>${c}</td>`).join('') + '</tr>';
  }
  return h + '</tbody></table>';
}
function aiMarkdownHtml(src) {
  const lines = aiEscapeHtml(src).split('\n');
  let out = ''; let i = 0;
  const isBlank = (l) => /^\s*$/.test(l);
  const isBlock = (l) => /^(#{1,6})\s/.test(l) || /^\s*\|/.test(l) || /^\s*[-*+]\s+/.test(l) || /^\s*\d+\.\s+/.test(l) || /^\s*>\s?/.test(l) || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l);
  while (i < lines.length) {
    const l = lines[i];
    const h = l.match(/^(#{1,6})\s+(.*)$/);
    if (h) { const lv = h[1].length; out += `<h${lv}>${aiMdInline(h[2])}</h${lv}>`; i++; continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { out += '<hr>'; i++; continue; }
    if (/^\s*\|/.test(l)) {
      // 表格必须有紧跟着的分隔行（|---|）才能按表格渲染。流式输出时第一行表头先到、分隔行还没到，
      // 旧实现掉进下面的段落分支：isBlock('|') 为 true 导致 i 不前进 → 死循环卡死整个渲染进程
      // （用户 2026-12-18 第 7 条：带表格的对话卡住，连带硬件/软件区一起卡）。
      if (i + 1 < lines.length && /^\s*\|[\s\-:|]*\|?\s*$/.test(lines[i + 1])) {
        const rows = []; while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(lines[i]); i++; }
        out += aiMdTable(rows); continue;
      }
      out += `<p>${aiMdInline(l)}</p>`; i++; continue;
    }
    if (/^\s*[-*+]\s+/.test(l)) {
      out += '<ul>'; while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) { out += `<li>${aiMdInline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`; i++; } out += '</ul>'; continue;
    }
    if (/^\s*\d+\.\s+/.test(l)) {
      out += '<ol>'; while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) { out += `<li>${aiMdInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`; i++; } out += '</ol>'; continue;
    }
    if (/^\s*>\s?/.test(l)) {
      out += '<blockquote>'; while (i < lines.length && /^\s*>\s?/.test(lines[i])) { out += `<div>${aiMdInline(lines[i].replace(/^\s*>\s?/, ''))}</div>`; i++; } out += '</blockquote>'; continue;
    }
    if (isBlank(l)) { i++; continue; }
    const para = []; while (i < lines.length && !isBlank(lines[i]) && !isBlock(lines[i])) { para.push(lines[i]); i++; }
    if (!para.length && !isBlank(l)) { para.push(l); i++; } // 兜底：任何未识别的块行都必须前进，绝不死循环
    out += `<p>${para.map(aiMdInline).join('<br>')}</p>`;
  }
  return out;
}

function aiAttachChips(attach) {
  if (!attach) return null;
  const items = [];
  for (const f of (attach.files || [])) items.push({ label: f.name || '', title: f.path || '' });
  for (const p of (attach.parts || [])) {
    if (p && typeof p === 'object') items.push({ label: String(p.label || ''), box: p.box || null, comp: p.comp || null, title: '' });
    else items.push({ label: String(p), title: '' });
  }
  if (attach.images) items.push({ label: t('附图 {n} 张', { n: attach.images }), title: '' });
  if (!items.length) return null;
  const row = document.createElement('div');
  row.className = 'ai-attach-row';
  for (const it of items) {
    const chip = document.createElement('span');
    chip.className = 'ai-draft-file';
    if (it.title) chip.title = it.title;
    if (it.box || it.comp) {
      chip.classList.add('clickable');
      chip.title = it.box ? t('点击查看选中的元器件') : t('点击在原理图中定位');
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        if (it.box) hwOpenBoxModal(it.box);
        else if (it.comp) hwJumpToPart(it.comp).catch(() => {});
      });
    }
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = it.label;
    chip.appendChild(nm);
    row.appendChild(chip);
  }
  return row;
}

/** 上下渐隐遮罩的透明度跟滚动位置走（参考 EAI 的 .dm-fade）：往上滚多了→顶渐隐，
 *  下面还有→底渐隐，到底/到顶自动归零。首次调用顺带给本侧对话区挂上滚动监听。 */
function aiUpdateFades(side) {
  const root = aiRoot(side);
  const box = root && root.querySelector('.ai-messages');
  if (!box) return;
  if (!box.dataset.fadeBound) {
    box.dataset.fadeBound = '1';
    box.addEventListener('scroll', () => aiUpdateFades(side), { passive: true });
  }
  const wrap = box.closest('.ai-scrollwrap');
  const top = wrap && wrap.querySelector('.ai-fade-top');
  const bot = wrap && wrap.querySelector('.ai-fade-bot');
  if (!top || !bot) return;
  const H = 22;
  const up = box.scrollTop;
  const down = box.scrollHeight - box.scrollTop - box.clientHeight;
  top.style.opacity = String(Math.min(1, Math.max(0, up / H)));
  bot.style.opacity = String(Math.min(1, Math.max(0, down / H)));
}

function aiPendingCard(side) {
  const card = document.createElement('div');
  card.className = 'ai-perm';
  const title = document.createElement('div');
  title.className = 'ai-perm-title';
  title.textContent = t('AI 请求权限：{what}', { what: aiPermLabel(aiState.pending) });
  card.appendChild(title);
  const pats = Array.isArray(aiState.pending.patterns) ? aiState.pending.patterns.filter(Boolean) : [];
  if (pats.length) {
    const detail = document.createElement('div');
    detail.className = 'ai-perm-detail';
    detail.textContent = pats.join('  ');
    card.appendChild(detail);
  }
  const row = document.createElement('div');
  row.className = 'ai-perm-row';
  const mk = (label, value) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn small';
    b.textContent = label;
    b.addEventListener('click', () => {
      aiFocus(side);
      aiReplyPermission(value);
    });
    row.appendChild(b);
  };
  mk(t('允许'), 'once');
  mk(t('总是允许'), 'always');
  mk(t('拒绝'), 'reject');
  card.appendChild(row);
  return card;
}

/** 思考块的一行预览：加载中跟最新一行的尾巴（前加 …），结束后回到第一行。 */
function aiReasonPreview(text, streaming) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const max = 80;
  if (streaming) {
    const last = lines[lines.length - 1];
    return last.length > max ? `…${last.slice(-max)}` : last;
  }
  const first = lines[0];
  return first.length > max ? `${first.slice(0, max)}…` : first;
}

/** 一条消息的气泡（从 aiRenderMessages 抽出来）：流式时只替换变化的那一条，别整段重排。 */
function aiMessageEl(m, lastAssistantId) {
  const el = document.createElement('div');
  el.className = `ai-msg ${m.role === 'user' ? 'user' : 'assistant'}`;
  if (m.error) el.classList.add('error');
  // 「提示」类消息（未解析就去框选这种）单独一个样式：和 AI 回答区分开，一眼能看到
  if (String(m.id || '').startsWith('notice-')) el.classList.add('notice');
  const role = document.createElement('span');
  role.className = 'ai-role';
  role.textContent = m.role === 'user' ? t('我') : m.role === 'assistant' ? t('AI') : (m.role || '');
  el.appendChild(role);
  const body = document.createElement('div');
  body.className = 'ai-body';
  const partsArr = m.parts ? [...m.parts.values()] : [];
  const lastPart = partsArr.length ? partsArr[partsArr.length - 1] : null;
  const reasonPart = partsArr.find((p) => p && p.type === 'reasoning');
  // 「思考还在加载」= 本轮还在跑、这条是最后一条 assistant、且最后出现的部件仍是 reasoning
  // （回答文本/工具已经出现，或 reasoning 部件带 time.end，就当作思考结束）
  const reasonDone = !!(reasonPart && reasonPart.time && reasonPart.time.end)
    || (!!lastPart && lastPart.type !== 'reasoning');
  const reasonStreaming = aiState.busy && m.id === lastAssistantId && !reasonDone;
  const reason = aiMessageReasoning(m);
  if (reason) {
    const det = document.createElement('details');
    det.className = 'ai-reason';
    // 2026-12-10 用户：思考默认收起、只露一行；加载中跟最新一行，结束后回到第一行。
    // 展开状态记在消息对象上：用户手动展开后，流式重渲染不会又合上。
    det.open = m.reasonOpen === true;
    const sum = document.createElement('summary');
    const title = document.createElement('span');
    title.className = 'ai-reason-title';
    title.textContent = t('思考（{n} 字）', { n: reason.replace(/\s+/g, '').length });
    const line = document.createElement('span');
    line.className = 'ai-reason-line';
    line.textContent = aiReasonPreview(reason, reasonStreaming);
    sum.append(title, line);
    det.appendChild(sum);
    const rbody = document.createElement('div');
    rbody.className = 'ai-reason-body';
    rbody.textContent = reason;
    det.appendChild(rbody);
    det.addEventListener('toggle', () => { m.reasonOpen = det.open; });
    body.appendChild(det);
  }
  // 正文按部件顺序渲染：文本仍把 ``` 围栏拆成 <pre>，工具调用单独成块
  // （2026-11-10：工具块要「锤子图标 + 折叠的路径」，纯文本拼不出来；2026-12-10 收起态只留一行）
  let filled = 0;
  const flushedText = (text, md) => {
    if (!text) return;
    filled++;
    const segs = String(text).split(/```/);
    segs.forEach((seg, i) => {
      if (i % 2 === 1) {
        const pre = document.createElement('pre');
        pre.textContent = seg.replace(/^[a-zA-Z0-9_+-]*\n/, '');
        body.appendChild(pre);
      } else if (seg) {
        const span = document.createElement('div');
        span.className = md ? 'ai-text md' : 'ai-text';
        // AI 回答（md=true）渲染 Markdown（粗体/标题/表格/分隔线…）；用户那句仍纯文本
        if (md) span.innerHTML = aiMarkdownHtml(seg);
        else span.textContent = seg;
        body.appendChild(span);
      }
    });
  };
  const plist = partsArr.length ? partsArr : null;
  if (plist && m.role !== 'user') {
    for (const p of plist) {
      if (!p) continue;
      if (p.type === 'tool') { body.appendChild(aiToolBlock(p)); filled++; continue; }
      flushedText(aiPartText(p), true);
    }
  } else {
    // 发送记录里也列出随消息带走的文件/元器件（2026-11-26）：不是只有用户那句文字
    const achips = aiAttachChips(m.attach);
    if (achips) body.appendChild(achips);
    flushedText(aiStripBuiltInPrompt(m));
  }
  if (!filled) {
    const span = document.createElement('div');
    span.className = 'ai-text dim';
    span.textContent = aiState.busy ? t('…') : '';
    body.appendChild(span);
  }
  if (m.error) {
    const err = document.createElement('div');
    err.className = 'ai-err';
    err.textContent = m.error;
    body.appendChild(err);
  }
  el.appendChild(body);
  return el;
}

// 流式重画的节流：每个 delta 都整段重排会把渲染主线程占满（长对话时表现为整个界面卡死）。
// 数据照旧每个事件都更新，DOM 最多 60ms 画一次；一条消息只替换它自己的气泡。
let aiRenderTimer = 0;
const aiRenderSides = new Set();
const aiRenderForced = new Set();

function aiScheduleMessages(side, opts) {
  if (!side) return;
  aiRenderSides.add(side);
  if (opts && opts.force) aiRenderForced.add(side);
  if (aiRenderTimer) return;
  aiRenderTimer = setTimeout(aiFlushMessages, 60);
}

function aiFlushMessages() {
  clearTimeout(aiRenderTimer);
  aiRenderTimer = 0;
  const sides = [...aiRenderSides];
  const forced = new Set(aiRenderForced);
  aiRenderSides.clear();
  aiRenderForced.clear();
  if (!sides.length) return;
  const keepC = aiCur;
  const keepS = aiState;
  try {
    for (const side of sides) {
      if (!aiSideOpen(side)) continue;
      aiCur = side;
      aiState = aiWins[side].state;
      if (forced.has(side)) {
        const b = aiEls().messages;
        if (b) b._aiIds = '';
      }
      aiRenderMessages();
    }
  } finally {
    aiCur = keepC;
    aiState = keepS;
  }
}

function aiRenderMessages() {
  const box = aiEls().messages;
  if (!box) return;
  const side = aiCur; // 这张卡片属于这个窗口
  aiDropLocalUserDuplicates(); // 渲染前再兜一次，谁先到都不会留下重复气泡
  const stick = aiIsNearBottom(box);
  const msgs = [...aiState.msgs.values()];
  const chatEl = box.closest ? box.closest('.ai-chat') : null;
  if (chatEl) chatEl.classList.toggle('ai-chat-empty', msgs.length === 0 && !aiState.pending);
  // 正在流式的那条 assistant（思考过程在它身上）：思考中默认展开、让人看到思考过程（2026-11-26）
  let lastAssistantId = '';
  for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].role === 'assistant') { lastAssistantId = msgs[i].id; break; } }
  const pendKey = aiState.pending ? String(aiState.pending.id || '1') : '';
  const ids = msgs.map((m) => m.id).join('\u0001');
  const same = !!msgs.length && box._aiIds === ids && box._aiPending === pendKey && !aiState.pending && box.children.length === msgs.length;
  if (!msgs.length) {
    // 空对话时不放任何提示句（用户 2026-09-26：「这句话不需要」）；
    // 只有引擎还没起来时才留一行状态，那是状态不是教学。
    box.innerHTML = '';
    box._aiIds = '';
    box._aiPending = '';
    box._aiRev = new Map();
    if (!aiState.engineReady) {
      const empty = document.createElement('div');
      empty.className = 'ai-empty dim';
      empty.textContent = t('AI 引擎正在启动，请稍等…');
      box.appendChild(empty);
    }
  } else if (same) {
    // 只替换 rev 变过的气泡（通常就是正在流式的那一条），其余消息的 DOM 原样留着
    const revs = box._aiRev || new Map();
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      const rev = m._rev || 0;
      if ((revs.get(m.id) || 0) === rev) continue;
      const el = aiMessageEl(m, lastAssistantId);
      const old = box.children[i];
      if (old) box.replaceChild(el, old); else box.appendChild(el);
      revs.set(m.id, rev);
    }
    box._aiRev = revs;
  } else {
    const keepTop = box.scrollTop;
    box.innerHTML = '';
    box._aiIds = ids;
    box._aiPending = pendKey;
    box._aiRev = new Map();
    for (const m of msgs) {
      box.appendChild(aiMessageEl(m, lastAssistantId));
      box._aiRev.set(m.id, m._rev || 0);
    }
    if (!stick) box.scrollTop = keepTop; // 用户翻到上面看历史时，新输出/重建不许把视口拽回底部
  }
  if (aiState.pending) box.appendChild(aiPendingCard(side));
  // 只有用户本来就在底部（stick）才跟随新输出；忙时也不再强制滚底（用户 2026-12-18 第 6 条）
  if (stick) box.scrollTop = box.scrollHeight;
  // 进度提示跟真实阶段走（2026-11-10：「在下方还显示思考中」——工具还在跑时写工具执行中，别写思考）
  if (aiState.pending) aiSetHint(t('等待确认'));
  else if (aiState.busy) {
    let running = false;
    for (const mm of aiState.msgs.values()) {
      for (const pp of mm.parts.values()) {
        if (pp && pp.type === 'tool' && ((pp.state && pp.state.status) || pp.status) === 'running') running = true;
      }
    }
    // 卡死可见（2026-11-26）：思考阶段 45s 没吐一个 token（也没工具在跑）＝多半卡住，提示可停止
    const stalled = !running && aiState.lastProgress && (Date.now() - aiState.lastProgress > 45000);
    const phase = running ? t('工具执行中…') : stalled ? t('可能卡住，可点停止') : t('思考中…');
    // 只接管阶段提示本身：错误/确认（「等待确认…」）等提示不抢；确认答复完要能恢复阶段提示
    if (aiState.hint === '' || aiState.hint === t('思考中…') || aiState.hint === t('工具执行中…')
      || aiState.hint === t('可能卡住，可点停止') || aiState.hint === t('等待确认')) aiSetHint(phase);
  }
  // 有轮次在跑时 30s 重画一次：工具运行时长要走表，卡住的调用也看得出时长
  clearTimeout(aiMsgTick);
  if (aiState.busy) aiMsgTick = setTimeout(() => {
    const b = aiEls().messages;
    if (b) b._aiIds = ''; // 强制重画：工具时长/占位不靠消息 rev 变
    aiRenderMessages();
  }, 30000);
  aiUpdateFades(side); // 上下渐隐跟着滚动/内容走（2026-11-26）
}

function aiUpsertMessage(id, patch, conv) {
  if (!id) return null;
  const c = conv || aiState.conv;
  const cur = c.msgs.get(id) || { id, role: 'assistant', parts: new Map() };
  Object.assign(cur, patch || {});
  cur._rev = (cur._rev || 0) + 1;
  c.msgs.set(id, cur);
  return cur;
}

/**
 * 撤掉「本地乐观气泡」里的重复项。
 *
 * 引擎会把用户自己发出的那条也广播回来（`message.updated`, `role:user`）。光靠
 * 「收到回声就删本地」是不够的 —— 回声可能比本地那条插入得**更早**（IPC 回程慢），
 * 那一轮就白删了，界面上同一条话出现两个气泡。所以统一按**文本相同**判定：
 * 只要引擎侧已有同文本的用户消息，本地那条就该消失。三个调用点（收到回声后、
 * 插入本地气泡后、每次渲染前）保证无论谁先到都不重复。
 */
function aiDropLocalUserDuplicates(conv) {
  // 比对用「用户真正问的那句」：抹掉内置隐藏头、附件内联块、展示后缀（[附图 N 张] 等），
  // 本地气泡和引擎回声（可能是 sendText=正文+附件块）才配得成一对，不会留两个重复气泡。
  const c = conv || aiState.conv;
  const norm = (s) => aiStripSystemReminders(String(s || '')
    .replace(AI_BUILTIN_HEAD_RE, ''))
    .replace(/\n*【附件[\s\S]*$/, '')
    .replace(/\n\[[^\]]*\]$/, '')
    .trim();
  const echo = new Set();
  const echoMsg = new Map();
  for (const [id, m] of c.msgs) {
    if (String(id).startsWith('local-') || m.role !== 'user') continue;
    const txt = norm(aiMessageText(m));
    if (txt) { echo.add(txt); echoMsg.set(txt, m); }
  }
  if (!echo.size) return;
  for (const [id, m] of [...c.msgs]) {
    if (!String(id).startsWith('local-') || m.role !== 'user') continue;
    const txt = norm(aiMessageText(m));
    if (txt && echo.has(txt)) {
      // 本地那条的附件 chip 元数据带到回声上（谁留下都能显示文件/元器件）
      const e = echoMsg.get(txt);
      if (e && !e.attach && m.attach) e.attach = m.attach;
      c.msgs.delete(id);
    }
  }
}

/** 两个目录是不是同一个（大小写 / 斜杠方向都不计较）。 */
function aiSamePath(a, b) {
  const n = (x) => String(x || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return !!a && !!b && n(a) === n(b);
}

/* ---------------- 权限请求（permission.asked / permission.replied） ----------------
 * 2026-12-15 排查「工具运行时卡住」：引擎 MiMoCode 的 permission.asked 事件形状是
 *   properties = { id, sessionID, permission: 'external_directory', patterns: [...], metadata, always, tool }
 * —— properties.permission 是**字符串类型名**，旧代码把它当嵌套 Request 对象取 .id，结果
 * `p.id` 不存在直接 return，权限卡片永远不出现，工具就一直挂在 running。
 * 这里按引擎 Request 解析（兼容旧对象写法），并维护 pendingQueue，避免并发多条询问时后一条
 * 覆盖前一条。 */
const aiPermCache = new Map(); // sessionId -> {pending, queue}（切换/重新打开对话时恢复用）

function aiPermOf(props) {
  if (!props || typeof props !== 'object') return null;
  if (props.id && props.sessionID) return props;
  const p = props.permission;
  if (p && typeof p === 'object' && p.id) return p; // 旧形状
  if (props.requestID && props.sessionID) return props;
  return null;
}

function aiPermLabel(p) {
  const key = String((p && p.permission) || '');
  const hit = AI_PERM_KEYS.find(([k]) => k === key);
  if (hit) return t(hit[1]);
  return String((p && (p.title || p.permission)) || '?');
}

function aiPermCacheSync(conv) {
  if (!conv || !conv.sessionId) return;
  const q = Array.isArray(conv.pendingQueue) ? conv.pendingQueue : [];
  if (conv.pending || q.length) aiPermCache.set(conv.sessionId, { pending: conv.pending || null, queue: q.slice() });
  else aiPermCache.delete(conv.sessionId);
}

function aiPermAdd(conv, p) {
  if (!conv || !p || !p.id) return false;
  if (conv.pending && conv.pending.id === p.id) return false;
  const q = Array.isArray(conv.pendingQueue) ? conv.pendingQueue : (conv.pendingQueue = []);
  if (q.some((x) => x && x.id === p.id)) return false;
  if (!conv.pending) {
    conv.pending = p;
    aiPermCacheSync(conv);
    return true;
  }
  q.push(p);
  aiPermCacheSync(conv);
  return false;
}

function aiPermClear(conv, rid) {
  if (!conv) return false;
  const q = Array.isArray(conv.pendingQueue) ? conv.pendingQueue : (conv.pendingQueue = []);
  if (conv.pending && (!rid || conv.pending.id === rid)) {
    conv.pending = q.length ? q.shift() : null;
    aiPermCacheSync(conv);
    return true;
  }
  if (rid) {
    const i = q.findIndex((x) => x && x.id === rid);
    if (i >= 0) {
      q.splice(i, 1);
      aiPermCacheSync(conv);
      return true;
    }
  }
  return false;
}

function aiPermClearAll(conv) {
  if (!conv) return;
  conv.pending = null;
  if (Array.isArray(conv.pendingQueue)) conv.pendingQueue.length = 0;
  else conv.pendingQueue = [];
  aiPermCacheSync(conv);
}

/**
 * 引擎事件 → 会话消息。2026-12-10 起事件来自**全局**流（带 directory），会同时到达
 * 所有项目里正在跑的会话：按 sessionID 找到持有它的窗口或寄存的对话，只更新那一段；
 * 不在界面上的一段（寄存区）只记状态、亮角标，不重画聊天区。
 *
 * 事件契约（MiMoCode 0.1.18/0.1.15 源码）：
 *   message.updated       properties:{sessionID, info:{id, role, ...}}
 *   message.part.updated  properties:{sessionID, part:{id, messageID, type, text|state}}
 *   message.part.delta    properties:{sessionID, messageID, partID, field:'text', delta}
 *   session.status        properties:{sessionID, status:{type:'busy'}}
 *   session.idle          properties:{sessionID}
 *   permission.asked      properties:{id, sessionID, permission, ...}
 */
function aiHandleEvent(evt) {
  if (!evt || typeof evt !== 'object') return;
  const type = evt.type || evt.event || '';
  const props = evt.properties || evt.data || evt.payload || evt;
  const sid = props.sessionID || (props.info && props.info.sessionID) || '';

  if (type === 'session.updated' || type === 'session.created') {
    // 只有「当前项目目录」的会话清单变化才需要重拉列表；别的项目在后台新建会话不打扰。
    // 引擎会在流式期间频繁发 session.updated —— 直接重拉会顺带整段重画消息，必须防抖。
    if (!evt.directory || aiSamePath(evt.directory, aiWorkDir()) || aiSamePath(evt.directory, aiState.dir)) {
      aiLoadSessionsSoon();
    }
    return;
  }
  const owner = aiConvOwner(sid);
  if (!owner) {
    // 没有任何窗口/寄存持有它（例如其它客户端建的会话）——不渲染
    if (type === 'permission.asked') {
      // 权限询问没有归属时：派给正忙的窗口，否则留给当前窗口（旧兜底）
      const p = aiPermOf(props);
      if (p && p.id) {
        if (p.sessionID && aiState.sessionId && p.sessionID !== aiState.sessionId) return;
        const busySide = AI_SIDES.filter((s) => aiWins[s].state.busy)[0];
        if (busySide) aiFocus(busySide);
        aiPermAdd(aiState.conv, p);
        aiState.busy = true;
        aiSetHint(t('等待确认'));
        aiRenderStatus();
        aiScheduleMessages(aiCur, { force: true });
      }
    }
    return;
  }
  const conv = owner.conv;
  const parked = !owner.side; // 寄存的一段：只更新数据 + 角标

  if (type === 'message.updated') {
    const info = props.info || props.message;
    if (!info || !info.id) return;
    const err = info.error ? (info.error.data && info.error.data.message) || info.error.name || 'error' : '';
    const mu = aiUpsertMessage(info.id, { role: info.role || 'assistant', info, error: err ? String(err) : '' }, conv);
    if (info.role === 'user') {
      if (sid) aiBlankSessions.set(sid, false);
      // 附件/元器件 chip 跟到引擎回声上（2026-11-26）：回声常顶掉本地气泡，记录里仍要能看到文件/元器件
      if (mu && !mu.attach && conv.pendingAttach) { mu.attach = conv.pendingAttach; conv.pendingAttach = null; }
      aiDropLocalUserDuplicates(conv);
    }
    if (!parked) { aiFocus(owner.side); aiScheduleMessages(owner.side); }
    return;
  }
  if (type === 'message.part.updated') {
    conv.lastProgress = Date.now();
    const part = props.part;
    if (!part || !part.messageID) return;
    const msg = aiUpsertMessage(part.messageID, { role: conv.msgs.get(part.messageID)?.role || 'assistant' }, conv);
    msg.parts.set(part.id || `${part.type}-${msg.parts.size}`, part);
    msg._rev = (msg._rev || 0) + 1;
    if (!parked) { aiFocus(owner.side); aiScheduleMessages(owner.side); }
    return;
  }
  if (type === 'message.part.delta') {
    if (!props.messageID || !props.partID) return;
    conv.lastProgress = Date.now();
    const msg = aiUpsertMessage(props.messageID, { role: 'assistant' }, conv);
    const field = props.field || 'text';
    const cur = msg.parts.get(props.partID) || { id: props.partID, type: field === 'text' ? 'text' : 'reasoning', [field]: '' };
    cur[field] = `${cur[field] || ''}${props.delta || ''}`;
    msg.parts.set(props.partID, cur);
    msg._rev = (msg._rev || 0) + 1;
    if (!parked) { aiFocus(owner.side); aiScheduleMessages(owner.side); }
    return;
  }
  if (type === 'session.status') {
    const st = props.status || {};
    if (st.type === 'busy') {
      conv.busy = true;
      conv.lastProgress = Date.now();
      if (parked) aiScheduleInbox();
      else {
        aiFocus(owner.side);
        aiSetHint(conv.pending ? t('等待确认') : t('思考中…'));
        aiRenderStatus();
      }
    }
    return;
  }
  if (type === 'session.idle') {
    conv.busy = false;
    aiPermClearAll(conv);
    if (parked) {
      conv.doneAt = Date.now();
      conv.unread = true; // 用户还没看结果：留在角标清单里
      aiScheduleInbox();
    } else {
      aiFocus(owner.side);
      aiSetHint('');
      aiRenderStatus();
      aiScheduleMessages(owner.side, { force: true });
      aiLoadSessionsSoon(300);
    }
    return;
  }
  if (type === 'session.error') {
    conv.busy = false;
    aiPermClearAll(conv);
    conv.error = JSON.stringify(props.error || props).slice(0, 200);
    if (parked) {
      conv.doneAt = Date.now();
      conv.unread = true;
      aiScheduleInbox();
    } else {
      aiFocus(owner.side);
      aiState.loadErr = true;
      aiSetHint('');
      aiRenderStatus();
    }
    return;
  }
  if (type === 'permission.asked') {
    const p = aiPermOf(props);
    if (!p || !p.id) return;
    aiPermAdd(conv, p);
    conv.busy = true;
    conv.lastProgress = Date.now();
    if (parked) {
      conv.unread = true; // 停在等确认：也要在角标里看得到
      aiScheduleInbox();
    } else {
      aiFocus(owner.side);
      aiSetHint(t('等待确认'));
      aiRenderStatus();
      aiScheduleMessages(owner.side, { force: true });
    }
    return;
  }
  if (type === 'permission.replied') {
    const rid = String(props.requestID || props.id || '');
    if (!aiPermClear(conv, rid)) return;
    if (parked) {
      aiScheduleInbox();
    } else {
      aiFocus(owner.side);
      if (!conv.pending && conv.busy) aiSetHint(t('思考中…'));
      aiRenderStatus();
      aiScheduleMessages(owner.side, { force: true });
    }
    return;
  }
}

async function aiReplyPermission(response) {
  const conv = aiState.conv;
  const p = conv && conv.pending;
  if (!p) return;
  const sessionId = aiState.sessionId;
  const dir = aiState.dir || aiWorkDir();
  aiPermClear(conv, p.id);
  aiState.busy = true;
  aiSetHint(aiState.pending ? t('等待确认') : t('思考中…'));
  aiRenderStatus();
  aiRenderMessages();
  try {
    await eproject.mimo.permissionReply(p.id, response, dir);
  } catch (err) {
    // 答复失败把卡片放回去（引擎那侧请求还在，可以重试或点停止）
    if (aiState.conv === conv && aiState.sessionId === sessionId) {
      if (conv.pending) conv.pendingQueue.unshift(conv.pending);
      conv.pending = p;
      aiPermCacheSync(conv);
      aiRenderStatus();
      aiRenderMessages();
    }
    aiSetHint(String(err.message || err));
  }
}

/**
 * 引擎同一时刻只允许启动一次：两个窗口同时要引擎（例如右边刚开窗口、左边正好也在起）
 * 就共用这一次启动，而不是第二个调用看到 starting 就立刻返回 false 把请求丢掉。
 */
function aiStartEngine() {
  const side = aiCur;
  if (!aiEngine.startPromise) {
    aiEngine.startPromise = aiStartEngineOnce()
      .catch(() => {})
      .finally(() => { aiEngine.startPromise = null; });
  }
  return aiEngine.startPromise.then(() => {
    aiFocus(side);
    return aiState.engineReady;
  });
}

async function aiStartEngineOnce() {
  const side = aiCur;
  const st = aiState.status || {};
  if (st.running) return aiState.engineReady;
  aiState.starting = true;
  aiState.loading = true;
  aiState.loadErr = false;
  aiSetHint(''); // 启动中/失败只用状态球黄/红表示，不在下方写文字
  aiRenderStatus();
  try {
    const res = await eproject.mimo.start({ root: aiWorkDir() });
    aiFocus(side);
    aiState.status = res || {};
    aiState.engineReady = !!(res && res.running);
    if (!aiState.engineReady) {
      aiState.status = { ...(res || {}), running: false, error: (res && res.error) || 'start failed' };
      aiState.loadErr = true;
      aiSetHint('');
    } else {
      aiSetHint('');
      const okModels = await aiLoadModels();
      const okSessions = await aiLoadSessions();
      aiFocus(side);
      aiState.loadErr = !(okModels && okSessions);
      if (!aiState.sessionId) await aiNewSession();
    }
  } catch (err) {
    aiFocus(side);
    aiState.status = { ...(aiState.status || {}), running: false, error: String((err && err.message) || err) };
    aiState.loadErr = true;
    aiSetHint('');
  } finally {
    aiFocus(side);
    aiState.starting = false;
    aiState.loading = false;
    aiRenderAll();
  }
  return aiState.engineReady;
}

/**
 * 开机预热引擎（用户 2026-09-27：「看一下有没有办法让 AI 窗口启动更快一点，尤其是
 * 不点开功能区时，只有另一侧窗口时启动快一点」）。
 *
 * 为什么需要它：引擎是「bun 直跑 TypeScript 源码」，从 spawn 到 /config/providers 应答实测 ~6s
 * （2026-09-27：09:58:40 spawn → 09:58:46 listening → 09:58:47 就绪）。原来只有「点活动栏 AI 页签」
 * 或点 ⟳ 才会触发 aiEnsureReady()，所以「另一侧窗口就摆在那儿、功能区没点开」时引擎根本没起，
 * 用户看它一眼还得先点一下再等 6 秒。现在（2026-10-26「加载完软硬件功能区后立即加载」）在 boot()
 * 里等软硬件功能区就位后就点火，等界面真要用它时 status.running 已经是 true。
 *
 * 只做三件事：确认项目工作区 → 起引擎 → 载模型和会话清单并渲染；**不切视图、不建新会话**，
 * 免得抢用户的操作（没凭据时也不会把界面拽到 AI 设置页）。真正的界面流程仍归 aiEnsureReady()。
 */
async function aiPrewarmEngine() {
  if (aiEngine.prewarm) return aiEngine.prewarm;
  const side = aiCur;
  aiEngine.prewarm = (async () => {
    aiState.loading = true;
    aiState.loadErr = false;
    try { aiRenderStatus(); } catch { /* ignore */ }
    try {
      await aiSyncProjectWorkspace({ sync: true }); // 会话目录要用它
      if (!aiWorkDir()) return false; // 没工作区就不拿家目录去起引擎
      const cur = await eproject.mimo.status().catch(() => null);
      if (cur && cur.running) {
        aiState.status = cur;
      } else {
        const res = await eproject.mimo.start({ root: aiWorkDir() }).catch(() => null);
        if (!(res && res.running)) {
          aiState.status = { ...(res || {}), running: false, error: (res && res.error) || 'start failed' };
          aiState.loadErr = true;
          return false;
        }
        aiState.status = res;
      }
      aiState.engineReady = true;
      aiEngine.engineReady = true;
      const okModels = await aiLoadModels();
      const okSessions = await aiLoadSessions();
      aiState.loadErr = !(okModels && okSessions);
      aiFocus(side);
      aiRenderAll();
      return true;
    } catch {
      aiState.loadErr = true;
      return false;
    } finally {
      aiState.loading = false;
      try { aiRenderStatus(); } catch { /* ignore */ }
    }
  })().finally(() => {
    aiEngine.prewarm = null;
  });
  return aiEngine.prewarm;
}

/** 引擎应不应该在跑（用户 2026-10-26：「AI引擎一打开软件后，加载完软硬件功能区后立即加载，
 *  不要点开AI窗口再加载」）—— 不再看 AI 窗口在不在界面上：只要选中了项目（引擎 root＝项目工作区，
 *  没项目不拿家目录去起），开机加载完软硬件功能区后就该起，看门狗也按这个口径补起。 */
function aiShouldPrewarm() {
  // 还要有选中的项目：引擎的 root 就是项目工作区，没项目时别拿家目录去起
  return !!getSelected();
}

/* ---- 引擎自动补起（用户 2026-09-27：「不点功能区 AI 就一直不加载」） ----
 * 开机的 aiPrewarmEngine() 只跑一次：那次若失败（端口被占、引擎刚起来就崩、机器忙），
 * 之后没人再试 —— 界面就永远停在「AI 引擎正在启动」，直到用户去点一下功能区
 * （点击才会走 aiEnsureReady()）。这里补一个看门狗：只要界面上有 AI 窗口、引擎又没就绪，
 * 就定期重跑一遍预热（aiPrewarmEngine 是幂等的：在跑就复用、跑过就直接用 status）。
 * 退避：前 6 次每 6s，之后每 20s；成功即归零。**绝不切视图、绝不建会话**（同预热契约）。 */
const aiWatch = { timer: null, fails: 0, busy: false, ticks: 0 };
function aiWatchEngineSchedule(delay) {
  if (aiWatch.timer) clearTimeout(aiWatch.timer);
  aiWatch.timer = setTimeout(aiWatchEngineTick, delay == null ? (aiWatch.fails < 6 ? 6000 : 20000) : delay);
}
function aiWatchEngineStart() {
  aiWatch.fails = 0;
  aiWatchEngineSchedule(6000);
}
async function aiWatchEngineTick() {
  aiWatch.timer = null;
  if (aiWatch.busy) return aiWatchEngineSchedule();
  aiWatch.ticks++;
  // 两个标志（aiEngine.engineReady 来自主进程推送、aiState.engineReady 是界面这一侧用的）
  // **都不能信**：引擎半路被杀、或者端口被换掉时，它们不会自己变回 false。
  // 实测 2026-09-27：两个标志都是 true，而 8790 已经 ECONNREFUSED，界面显示「就绪」但其实不可用。
  // 所以每轮都用一次真实 IPC 复核（status() 是主进程里的内存检查，很便宜）。
  if (!aiShouldPrewarm()) { aiWatch.fails = 0; return aiWatchEngineSchedule(); }
  aiWatch.busy = true;
  try {
    const st = await eproject.mimo.status().catch(() => null);
    // status().running 只看主进程里的子进程句柄：**引擎主进程还活着、但它的 HTTP 服务没起来**
    // （端口没绑上 / 内部崩了）时是假阳性 —— 实测 2026-09-27：running=true、8790 却 ECONNREFUSED，
    // 看门狗以为没事，界面就一直空着。所以再真探一次 HTTP：通了（200/401 都算活着）＝在，
    // ECONNREFUSED/超时 ＝不在。
    let alive = !!(st && st.running);
    if (alive && st && st.baseUrl) {
      alive = await fetch(st.baseUrl, { method: 'HEAD' }).then(() => true).catch(() => false);
    }
    if (!alive && (aiState.engineReady || aiEngine.engineReady)) {
      aiState.engineReady = false;
      aiEngine.engineReady = false;
      aiState.status = st || aiState.status;
    }
    if (!alive) {
      // 先停掉残留：可能是个起不来的僵尸子进程，不停它 start() 会以为「已经在跑」而不重起
      await eproject.mimo.stop().catch(() => {});
      const ok = await aiPrewarmEngine();
      aiWatch.fails = ok ? 0 : aiWatch.fails + 1;
    }
  } catch {
    aiWatch.fails++;
  } finally {
    aiWatch.busy = false;
  }
  aiWatchEngineSchedule();
}

async function aiStopEngine() {
  const side = aiCur;
  try {
    await eproject.mimo.stop();
    aiState.engineReady = false;
    aiEachWindow(() => {
      aiState.sessionId = '';
      aiState.msgs.clear();
    });
    aiFocus(side);
    aiSetHint(t('引擎已停止'));
    aiRenderAll();
  } catch (err) {
    aiSetHint(String(err.message || err));
  }
}

function aiModelKey(m) {
  return m && m.providerID && m.modelID ? `${m.providerID}\u0000${m.modelID}` : '';
}

function aiParseModelRef(str) {
  const s = String(str || '').trim();
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) return null;
  return { providerID: s.slice(0, i), modelID: s.slice(i + 1) };
}

/** 这个模型在当前可用清单里吗？（清单还没加载时不拦，形状对就先用着） */
function aiModelAvailable(m) {
  if (!m || !m.providerID || !m.modelID) return false;
  const list = aiState.models || [];
  if (!list.length) return true;
  return list.some((x) => x.providerID === m.providerID && x.modelID === m.modelID);
}

/** 新对话的默认模型：AI 设置里的「默认模型」（mimocode.jsonc model）→ 厂商默认 → 旧 saved → 首个可用模型。 */
function aiDefaultModel() {
  const list = aiState.models || [];
  for (const m of [aiEngine.defaultModel, aiEngine.providerDefaultModel, state.settings && state.settings.mimoModel]) {
    if (m && aiModelAvailable(m)) return { providerID: m.providerID, modelID: m.modelID };
  }
  return list[0] || null;
}

function aiDefaultFromConfig(cfg) {
  const ref = cfg && cfg.model;
  const cm = aiParseModelRef(ref);
  return aiModelAvailable(cm) ? cm : null;
}

function aiApplyDefaultFromConfig(cfg) {
  const cm = aiDefaultFromConfig(cfg);
  if (cm) { aiEngine.defaultModel = cm; return; }
  const pd = aiEngine.providerDefaultModel;
  const saved = state.settings && state.settings.mimoModel;
  aiEngine.defaultModel = aiModelAvailable(pd) ? { providerID: pd.providerID, modelID: pd.modelID }
    : aiModelAvailable(saved) ? { providerID: saved.providerID, modelID: saved.modelID }
    : ((aiState.models || [])[0] || null);
}

/** 某段对话当前用哪个模型：conversation 绑定优先（失效回落默认），并把默认写回方便显示。 */
function aiConvModel(conv) {
  if (conv && aiModelAvailable(conv.model)) return conv.model;
  const def = aiDefaultModel();
  if (conv && def) conv.model = def;
  return def;
}

/** 从会话历史里取最后一次用到的模型：user 消息在 info.model，assistant 消息在 info.providerID/modelID。 */
function aiModelFromHistory(list) {
  let found = null;
  for (const item of Array.isArray(list) ? list : []) {
    const info = (item && item.info) || item || {};
    let m = null;
    if (info.model && info.model.providerID && info.model.modelID) {
      m = { providerID: String(info.model.providerID), modelID: String(info.model.modelID) };
    } else if (info.providerID && info.modelID) {
      m = { providerID: String(info.providerID), modelID: String(info.modelID) };
    }
    if (m) found = m;
  }
  return found;
}

async function aiLoadModels() {
  try {
    const r = await eproject.mimo.providers();
    const models = (r && r.models) || [];
    aiEngine.models = models;
    const pd = r && r.default;
    aiEngine.providerDefaultModel = pd && pd.providerID && pd.modelID
      ? { providerID: pd.providerID, modelID: pd.modelID }
      : null;
    let cfg = null;
    try {
      const cr = await eproject.mimo.configGet();
      if (cr && cr.config) cfg = cr.config;
    } catch { /* 读不到配置就走厂商默认 */ }
    aiApplyDefaultFromConfig(cfg);
    // 模型按对话绑定：每个窗口各自恢复/回落到自己的模型，只刷新按钮 + 弹窗高亮
    aiEachWindow(() => {
      aiConvModel(aiWins[aiCur].state.conv);
      aiRenderModelSel();
    });
    if (models.length) aiRefreshSettingsModels();
    aiState.loadErr = false;
    return true;
  } catch (err) {
    // 加载失败不写下方文字，只让状态球变红（用户 2026-12-15）
    aiState.loadErr = true;
    aiSetHint('');
    aiRenderStatus();
    return false;
  }
}

/** 当前对话的模型（{providerID, modelID}）：每段对话各自绑定，新对话回落到默认模型。 */
function aiModelFromSelect(side = aiCur) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s] && aiWins[s].state;
  return aiConvModel(st ? st.conv : null);
}

/**
 * 模型按钮：图标 + 小弹窗（2026-12-16 用户：侧边栏界面模型选择变成小弹窗，不再用下拉框）。
 * 按钮留在输入框行里，弹窗本体是面板里的 #ai-model-pop（绝对定位，左右各 10px，贴合面板宽度/最多 354px）。
 */
function aiRenderModelSel() {
  const box = aiEls().modelBox;
  if (!box) return;
  const side = aiCur;
  const wasOpen = !!aiWins[side].state.modelOpen;
  box.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'ai-sel ai-model-icon' + (wasOpen ? ' open' : '');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ai-sel-btn';
  const cur = aiModelFromSelect(side);
  btn.title = t('选择模型') + (cur && cur.modelID ? ` · ${cur.modelID}` : '');
  btn.setAttribute('aria-label', t('选择模型'));
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', wasOpen ? 'true' : 'false');
  // 图标按钮，不显示当前模型名（用户 2026-12-15：做成图标而不是框，默认不需要看到选择什么模型）
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4L12 2.8Z"/><path d="m4.2 7.5 7.8 4.4 7.8-4.4M12 21v-9"/></svg>';
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    aiFocus(side);
    aiSetModelMenu(!aiWins[side].state.modelOpen, side);
  });
  wrap.appendChild(btn);
  box.appendChild(wrap);
  aiRenderModelPop(side);
  if (wasOpen) aiSetModelMenu(true, side);
}

/** 渲染小弹窗里的模型列表（当前对话绑定的模型高亮）。 */
function aiRenderModelPop(side = aiCur) {
  const root = aiRoot(side);
  if (!root) return;
  const listEl = root.querySelector('#ai-model-pop-list');
  if (!listEl) return;
  const list = aiState.models || [];
  const cur = aiConvModel(aiWins[side] && aiWins[side].state.conv);
  const curKey = aiModelKey(cur);
  listEl.innerHTML = '';
  if (!list.length) {
    const em = document.createElement('div');
    em.className = 'ai-model-empty';
    em.textContent = t('暂无可用模型');
    listEl.appendChild(em);
    return;
  }
  // 按厂商分组显示：上面一行厂商名，下面缩进列模型名（2026-12-16 用户：不要显示成「厂商 · 模型」）
  const groups = [];
  const groupBy = new Map();
  for (const m of list) {
    const pid = String(m.providerID || '—');
    let g = groupBy.get(pid);
    if (!g) { g = { providerID: pid, models: [] }; groupBy.set(pid, g); groups.push(g); }
    g.models.push(m);
  }
  for (const g of groups) {
    const head = document.createElement('div');
    head.className = 'ai-model-provider';
    head.textContent = g.providerID;
    listEl.appendChild(head);
    for (const m of g.models) {
      const key = aiModelKey(m);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'ai-model-row' + (key === curKey ? ' active' : '');
      row.dataset.key = key;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', key === curKey ? 'true' : 'false');
      const nm = document.createElement('span');
      nm.className = 'ai-model-name';
      nm.textContent = String(m.modelID || '');
      nm.title = `${m.providerID} · ${m.modelID}`;
      row.appendChild(nm);
      if (key === curKey) {
        const ck = document.createElement('span');
        ck.className = 'ai-model-check';
        ck.textContent = '✓';
        ck.setAttribute('aria-hidden', 'true');
        row.appendChild(ck);
      }
      row.addEventListener('click', (ev) => {
        ev.stopPropagation();
        aiFocus(side);
        aiSetModelMenu(false, side);
        if (key !== curKey) aiModelChanged(m);
      });
      listEl.appendChild(row);
    }
  }
}

/** 小弹窗定位：底边贴在模型按钮上方 8px；随输入框高度/窗口变化重算；上下留白 ≥10px。 */
function aiPositionModelPop(side = aiCur) {
  const root = aiRoot(side);
  if (!root) return;
  const pop = root.querySelector('#ai-model-pop');
  const btn = root.querySelector('#ai-model-sel .ai-sel-btn');
  if (!pop || !btn) return;
  const pr = root.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  const bottom = Math.max(12, Math.round(pr.bottom - br.top + 8));
  pop.style.bottom = `${bottom}px`;
  const topLimit = pr.top + 47; // 顶栏 35 + 分隔线 + 10px 留白
  const avail = Math.floor(br.top - 8 - topLimit);
  pop.style.maxHeight = `${Math.max(96, Math.min(280, avail))}px`;
}

/** 展开/收起模型小弹窗（两个窗口不会同时开着；也不会和历史浮层同时开着）。 */
function aiSetModelMenu(open, side = aiCur) {
  for (const s of AI_SIDES) {
    const root = aiRoot(s);
    const pop = root ? root.querySelector('#ai-model-pop') : null;
    const el = root ? root.querySelector('#ai-model-sel .ai-sel') : null;
    const on = !!open && s === side && !!(pop && el);
    aiWins[s].state.modelOpen = on;
    if (pop) {
      pop.classList.toggle('on', on);
      pop.setAttribute('aria-hidden', on ? 'false' : 'true');
    }
    if (el) {
      el.classList.toggle('open', on);
      const btn = el.querySelector('.ai-sel-btn');
      if (btn) btn.setAttribute('aria-expanded', on ? 'true' : 'false');
    }
  }
  if (open) {
    aiSetHistoryPop(false, null);
    aiRenderModelPop(side);
    aiPositionModelPop(side);
  }
}

function aiProjectById(id) {
  return (Array.isArray(state.projects) ? state.projects : []).find((p) => p && p.id === id) || null;
}
function aiSessionTs(s) {
  const x = s || {};
  const v = (x.time && (x.time.updated || x.time.created || x.timeUpdated || x.timeCreated))
    || x.time_updated || x.time_created || x.timeUpdated || x.timeCreated
    || x.updated || x.created || 0;
  const n = Number(v) || 0;
  return n > 0 && n < 1e12 ? n * 1000 : n;
}
/** 非当前项目在不开项目工作区时，新对话该落在哪个目录（跟工作区项目同样的优先级：上次选中的软件/硬件 → 第一个软件 → 第一个硬件）。 */
function aiProjectPreferredConvDir(p) {
  if (!p) return '';
  if (state.selectedId === p.id && typeof aiWorkDir === 'function') return aiWorkDir();
  const rem = (state.settings && state.settings.lastPages && state.settings.lastPages[p.id]) || null;
  const swList = Array.isArray(p.software) ? p.software : [];
  const hwList = Array.isArray(p.hardware) ? p.hardware : [];
  const sw = (rem && swList.find((x) => x && x.id === rem.swId)) || swList[0] || null;
  if (sw && sw.rootDir) return sw.rootDir;
  const hw = (rem && hwList.find((x) => x && x.id === rem.hwId)) || hwList[0] || null;
  if (hw && hw.rootDir) return hw.rootDir;
  return p.rootDir || '';
}

/** 一个项目的全部会话目录：当前会话目录 + 所有软件/硬件根 + 项目工作区目录。
 *  历史对话可能散在旧的软件/硬件根目录里（用户 2026-12-18：旧项目之前的对话不显示），所以列历史要合并这些目录。 */
async function aiProjectSessionDirs(p) {
  const out = [];
  const add = (d) => {
    const x = String(d || '').trim();
    if (!x) return;
    if (!out.some((y) => aiSamePath(y, x))) out.push(x);
  };
  if (!p) { add(aiWorkDir()); return out; }
  const memoryOn = state.settings.aiAutoProjectWorkspace !== false;
  const filesOn = state.settings.aiWsFileList !== false;
  const wsOn = memoryOn || filesOn;
  let wsDir = '';
  try {
    const info = await eproject.mimo.projectWorkspace({ project: { id: p.id, name: p.name } });
    wsDir = (info && info.dir) || '';
  } catch { /* ignore */ }
  if (state.selectedId === p.id) add(aiWorkDir());
  else if (wsOn && wsDir) add(wsDir);
  else add(aiProjectPreferredConvDir(p));
  for (const sw of Array.isArray(p.software) ? p.software : []) add(sw && sw.rootDir);
  for (const hw of Array.isArray(p.hardware) ? p.hardware : []) add(hw && hw.rootDir);
  if (wsDir) add(wsDir);
  if (!out.length) add(aiProjectPreferredConvDir(p));
  return out;
}

/** 只给「要在某个项目里新开对话」用：非当前项目也不切工作区，直接解析出它该用的会话目录。 */
async function aiEnsureConversationDirForProject(p) {
  if (!p) return aiWorkDir();
  if (state.selectedId === p.id) {
    await aiEnsureProjectWorkDir();
    return aiWorkDir();
  }
  const memoryOn = state.settings.aiAutoProjectWorkspace !== false;
  const filesOn = state.settings.aiWsFileList !== false;
  if (memoryOn || filesOn) {
    const rem = (state.settings && state.settings.lastPages && state.settings.lastPages[p.id]) || null;
    const swList = Array.isArray(p.software) ? p.software : [];
    const hwList = Array.isArray(p.hardware) ? p.hardware : [];
    const sw = (rem && swList.find((x) => x && x.id === rem.swId)) || swList[0] || {};
    const hw = (rem && hwList.find((x) => x && x.id === rem.hwId)) || hwList[0] || {};
    try {
      const info = await eproject.mimo.projectWorkspace({
        sync: true,
        project: { id: p.id, name: p.name },
        memory: memoryOn,
        files: filesOn,
        hardware: {
          rootDir: hw.rootDir || '',
          projectFile: hw.projectFile || '',
          sheets: (hw.sheets || []).map((x) => (typeof x === 'string' ? x : x.file)).filter(Boolean),
          pcbs: (hw.pcbs || []).map((x) => (typeof x === 'string' ? x : x.file)).filter(Boolean),
        },
        software: { roots: sw.rootDir ? [{ rootDir: sw.rootDir }] : [] },
      });
      if (info && info.dir) return info.dir;
    } catch { /* ignore */ }
  }
  return aiProjectPreferredConvDir(p) || aiWorkDir();
}

/** 会话级 external_directory allow 规则：给对话所属项目的所有软/硬件根目录（+ 工作区目录）授权。
 *  用户 2026-12-18：在项目内对话时，AI 应该能读写该项目的全部软硬件工程，不能把同项目其它根目录当「项目外文件夹」再询问。 */
const aiSessionPermSig = new Map(); // sessionId -> 已应用规则签名（避免每次发送都重复 PATCH）
async function aiProjectExternalPermissionRules(p, extraDirs = []) {
  const dirs = [];
  const add = (d) => {
    const x = String(d || '').trim();
    if (!x) return;
    if (!dirs.some((y) => aiSamePath(y, x))) dirs.push(x);
  };
  if (p) {
    add(p.rootDir);
    for (const sw of Array.isArray(p.software) ? p.software : []) add(sw && sw.rootDir);
    for (const hw of Array.isArray(p.hardware) ? p.hardware : []) add(hw && hw.rootDir);
    try {
      const info = await eproject.mimo.projectWorkspace({ project: { id: p.id, name: p.name } });
      if (info && info.dir) add(info.dir);
    } catch { /* ignore */ }
  }
  for (const d of extraDirs) add(d);
  const rules = [];
  for (const d of dirs) {
    const base = String(d).replace(/\\/g, '/').replace(/\/+$/, '');
    if (!base) continue;
    // 引擎 external_directory 询问的 pattern 是 `<parentDir>/*`，Wildcard 的 `*` 可跨 `/`，所以 `<root>/*` 覆盖所有子目录/文件
    rules.push({ permission: 'external_directory', pattern: `${base}/*`, action: 'allow' });
  }
  return { rules, dirs };
}
async function aiApplySessionProjectPermission(sessionId, conv) {
  if (!sessionId || !conv || !aiState.engineReady) return false;
  const pid = conv.projectId || (getSelected() ? getSelected().id : '');
  if (!pid) return false;
  const p = aiProjectById(pid) || getSelected();
  const extra = [];
  if (conv.dir) extra.push(conv.dir);
  let built = null;
  try { built = await aiProjectExternalPermissionRules(p, extra); } catch { built = null; }
  if (!built || !built.rules.length) return false;
  const sig = `${pid}|${built.rules.map((r) => r.pattern.toLowerCase()).sort().join(';')}`;
  if (aiSessionPermSig.get(sessionId) === sig) return true;
  try {
    const r = await eproject.mimo.sessionSetPermission(sessionId, built.rules, conv.dir || aiWorkDir());
    if (r && r.ok !== false) { aiSessionPermSig.set(sessionId, sig); return true; }
  } catch { /* ignore */ }
  return false;
}

async function aiListProjectSessions(p) {
  const dirs = await aiProjectSessionDirs(p);
  const lists = await Promise.all(dirs.map(async (d) => {
    try {
      const r = await eproject.mimo.sessions(d);
      const list = (r && (r.sessions || r.data || r.result)) || [];
      return (Array.isArray(list) ? list : [])
        .filter((s) => s && s.id)
        .map((s) => ({
          ...s,
          __dir: d,
          __projectId: p ? p.id : '',
          __projectName: p ? (p.name || '') : '',
        }));
    } catch { return []; }
  }));
  const map = new Map();
  for (const arr of lists) for (const x of arr) if (!map.has(x.id)) map.set(x.id, x);
  const sessions = [...map.values()].sort((a, b) => aiSessionTs(b) - aiSessionTs(a));
  return { dirs, sessions };
}

async function aiLoadSessions() {
  if (!aiState.engineReady) return false;
  const side = aiCur;
  try {
    const p = getSelected();
    let sessions = [];
    if (p) {
      const data = await aiListProjectSessions(p);
      sessions = data.sessions;
    } else {
      const dir = aiWorkDir();
      const r = await eproject.mimo.sessions(dir);
      sessions = ((r && r.sessions) || []).filter((s) => s && s.id)
        .map((s) => ({ ...s, __dir: dir, __projectId: '', __projectName: '' }));
    }
    aiFocus(side);
    aiState.sessions = sessions; // 共享字段：两个窗口同一份清单（当前项目全部目录合并后的历史）
    aiRenderAll();
    return true;
  } catch {
    // 读取失败只在状态球显示红，不在下方写字（用户 2026-12-15）
    aiState.loadErr = true;
    aiSetHint('');
    try { aiRenderStatus(); } catch { /* ignore */ }
    return false;
  }
}

/**
 * 会话清单的防抖重拉：引擎在流式期间会频繁发 `session.updated`，
 * 每次都 GET + aiRenderAll 会顺带整段重画消息（长对话直接卡死）。
 * 清单/标题晚 1.5s 更新无所谓，流式结束再拉一次即可。
 */
let aiSessionsTimer = 0;
function aiLoadSessionsSoon(ms) {
  clearTimeout(aiSessionsTimer);
  aiSessionsTimer = setTimeout(() => {
    aiSessionsTimer = 0;
    aiLoadSessions().catch(() => {});
  }, ms == null ? 1500 : ms);
}

/* ---------------- 空白对话复用 / 去重（用户 2026-12-18 第 4 条 + 全项目清理） ----------------
 * 进入项目/打开 AI 弹窗时：每个项目只保留最多 1 个 0 消息的 Untitled 空白对话（优先保留当前会话目录/当前打开的那条），
 * 其余空对话硬删除；真实对话（有消息）永远不动。历史目录（旧的软件/硬件根、项目工作区）一起列、一起清理。 */
const aiBlankSessions = new Map(); // sessionId -> true(0 消息空白) / false(有内容)
let aiNewSessionLock = Promise.resolve();
function aiSessionLooksUntitled(s) {
  const t = String((s && s.title) || '').trim();
  return !t || /^(untitled|未命名|未命名会话|新会话|new session)$/i.test(t);
}
async function aiSessionIsBlank(s, dir) {
  if (!s || !s.id) return false;
  if (aiBlankSessions.has(s.id)) return aiBlankSessions.get(s.id);
  try {
    const r = await eproject.mimo.history(s.id, dir);
    const blank = ((r && r.messages) || []).length === 0;
    aiBlankSessions.set(s.id, blank);
    return blank;
  } catch { return false; }
}
async function aiMapLimit(items, limit, fn) {
  const arr = Array.isArray(items) ? items : [];
  const out = new Array(arr.length);
  let idx = 0;
  const n = Math.max(1, Math.min(Number(limit) || 1, arr.length || 1));
  const workers = Array.from({ length: n }, async () => {
    while (true) {
      const i = idx++;
      if (i >= arr.length) return;
      out[i] = await fn(arr[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
async function aiFindBlankSessionsIn(list) {
  const cand = (Array.isArray(list) ? list : []).filter((s) => s && s.id && aiSessionLooksUntitled(s));
  if (!cand.length) return [];
  const flags = await aiMapLimit(cand, 6, async (s) => ((await aiSessionIsBlank(s, s.__dir)) ? s : null));
  const blanks = flags.filter(Boolean);
  blanks.sort((a, b) => aiSessionTs(b) - aiSessionTs(a));
  return blanks;
}
/** 在给定会话清单里把空白会话收敛到最多 1 个；返回 {keep, deleted:Set}。 */
async function aiCleanBlankSessionsIn(list, opts = {}) {
  const blanks = await aiFindBlankSessionsIn(list);
  if (!blanks.length) return { keep: null, deleted: new Set(), blanks: [] };
  if (blanks.length === 1) { aiBlankSessions.set(blanks[0].id, true); return { keep: blanks[0], deleted: new Set(), blanks }; }
  const activeIds = new Set(AI_SIDES.map((sd) => aiWins[sd].state.sessionId).filter(Boolean));
  const busyIds = new Set();
  for (const c of aiParked.values()) if (c && c.sessionId && (c.busy || c.pending)) busyIds.add(c.sessionId);
  const keep = blanks.find((s) => activeIds.has(s.id) && !busyIds.has(s.id))
    || (opts.preferDir && blanks.find((s) => !busyIds.has(s.id) && aiSamePath(s.__dir, opts.preferDir)))
    || blanks.find((s) => !busyIds.has(s.id))
    || blanks[0];
  const deleted = new Set();
  const toDelete = [];
  for (const s of blanks) {
    if (s.id === keep.id) continue;
    if (busyIds.has(s.id)) continue; // 正在跑的空对话不动
    for (const sd of AI_SIDES) {
      const st = aiWins[sd].state;
      if (st.sessionId === s.id) {
        st.conv.sessionId = keep.id;
        st.conv.title = keep.title || '';
        st.conv.projectId = keep.__projectId || st.conv.projectId;
        st.conv.projectName = keep.__projectName || st.conv.projectName;
        st.conv.dir = keep.__dir || st.conv.dir;
      }
    }
    toDelete.push(s);
  }
  await aiMapLimit(toDelete, 6, async (s) => {
    try {
      await eproject.mimo.sessionDelete(s.id, s.__dir);
      deleted.add(s.id);
    } catch { /* 删不掉也不阻塞 */ }
    aiBlankSessions.delete(s.id);
    aiConvModels.delete(s.id);
    if (aiParked.has(s.id) && !busyIds.has(s.id)) aiParked.delete(s.id);
  });
  aiBlankSessions.set(keep.id, true);
  return { keep, deleted, blanks };
}
/** 把当前项目（合并全部目录）里的空白对话收敛到最多 1 个，返回保留的那个（没有返回 null）。 */
async function aiKeepSingleBlankSession(preferDir, preferSide) {
  await aiLoadSessions().catch(() => {});
  const list = Array.isArray(aiState.sessions) ? aiState.sessions.slice() : [];
  const res = await aiCleanBlankSessionsIn(list, { preferDir, preferSide });
  if (res.deleted.size && Array.isArray(aiState.sessions)) {
    aiState.sessions = aiState.sessions.filter((s) => !s || !res.deleted.has(s.id));
  }
  return res.keep;
}
/** 有空白对话就打开它；返回 true 表示已复用，调用方不要再新建。 */
async function aiReuseBlankSession(pid, dir, side, epoch0) {
  const keep = await aiKeepSingleBlankSession(dir, side);
  if (!keep) return false;
  const st = aiWins[side].state;
  if (st.epoch !== epoch0) return true;
  const kdir = keep.__dir || dir;
  if (st.sessionId === keep.id) {
    st.conv.dir = kdir;
    aiFocus(side);
    aiRenderAll();
    return true;
  }
  const p = aiProjectById(pid);
  await aiOpenSession(keep.id, {
    dir: kdir,
    projectId: pid,
    projectName: p ? p.name : '',
    title: keep.title || '',
  });
  return true;
}

async function aiNewSession() {
  const side = aiCur;
  const st = aiWins[side].state;
  const epoch0 = st.epoch;
  if (!aiState.engineReady && !(await aiStartEngine())) return;
  aiFocus(side);
  const p = getSelected();
  const pid = p ? p.id : '';
  await aiEnsureProjectWorkDir();
  aiFocus(side);
  if (st.epoch !== epoch0) return;
  const dir = aiWorkDir();
  let release = null;
  const prevLock = aiNewSessionLock;
  aiNewSessionLock = new Promise((res) => { release = res; });
  await prevLock;
  try {
    if (st.epoch !== epoch0) return;
    if ((getSelected() ? getSelected().id : '') !== pid) return;
    // 用户 2026-12-18 第 4 条：已有空白对话就打开它，不再堆新的 Untitled；同时清掉多余空对话。
    if (await aiReuseBlankSession(pid, dir, side, epoch0)) return;
    const r = await eproject.mimo.newSession({ directory: dir });
    aiFocus(side);
    // 起会话期间用户换了项目/换回了别的对话 → 这条属于旧上下文，不要塞进窗口
    if (st.epoch !== epoch0) return;
    if ((getSelected() ? getSelected().id : '') !== pid) return;
    const s = (r && (r.session || r.result)) || {};
    const defModel = aiDefaultModel(); // 新对话使用默认模型（不继承上一段对话选的模型）
    st.conv = aiNewConv({ projectId: pid, projectName: p ? p.name : '', dir, title: '', model: defModel });
    st.conv.sessionId = s.id || '';
    if (st.conv.sessionId) aiBlankSessions.set(st.conv.sessionId, true);
    if (st.conv.sessionId && st.conv.model) aiConvModels.set(st.conv.sessionId, st.conv.model);
    st.conv.startedAt = Date.now();
    st.hint = '';
    aiState.loadErr = false;
    try { await aiApplySessionProjectPermission(st.conv.sessionId, st.conv); } catch { /* ignore */ }
    aiFocus(side);
    await aiLoadSessions();
    aiFocus(side);
    if (st.epoch !== epoch0) return;
    aiRenderSessions();
    aiRenderMessages();
    aiRenderStatus();
    aiRenderModelSel();
    aiUpdateInboxBadge();
    aiEls().input?.focus();
    if (aiPop.open) aiPopReload().catch(() => {});
  } catch (err) {
    aiFocus(side);
    aiState.loadErr = true;
    aiSetHint('');
    aiRenderStatus();
  } finally {
    if (release) release();
  }
}

async function aiOpenSession(id, opts = {}) {
  if (!id) return;
  const side = aiCur;
  const st = aiWins[side].state;
  const epoch0 = st.epoch;
  const p = getSelected();
  const ws0 = state.selectedId || '';
  const pid = (opts && opts.projectId) || (p ? p.id : '');
  const pObj = pid && pid !== (p ? p.id : '') ? aiProjectById(pid) : p;
  const projName = (opts && opts.projectName) || (pObj ? pObj.name : '');
  const dir = (opts && opts.dir) || aiWorkDir();
  try {
    const [r, pr] = await Promise.all([
      eproject.mimo.history(id, dir),
      typeof eproject.mimo.permissionList === 'function'
        ? eproject.mimo.permissionList(dir).catch(() => null)
        : Promise.resolve(null),
    ]);
    aiFocus(side);
    if (st.epoch !== epoch0) return;
    // 工作区项目在加载期间被切走才作废；跨项目查看/继续历史对话时不要求 pid == 工作区项目（2026-12-18 用户）
    if ((state.selectedId || '') !== ws0) return;
    const list = (r && r.messages) || [];
    const row = (aiState.sessions || []).find((x) => x && x.id === id);
    // 每段对话绑定自己的模型：优先本进程里记住的绑定，其次历史最后一条消息的 model，最后回落到默认模型
    const histModel = aiModelFromHistory(list);
    const remembered = aiConvModels.get(id);
    const bound = [remembered, histModel].find((m) => aiModelAvailable(m)) || aiDefaultModel();
    st.conv = aiNewConv({
      projectId: pid,
      projectName: projName,
      dir,
      title: (opts && opts.title) || (row && (row.title || row.slug)) || sessionTitleFromMessages(list) || '',
      model: bound,
    });
    const conv = st.conv;
    for (const item of list) {
      const info = item.info || item;
      const parts = item.parts || info.parts || [];
      const m = aiUpsertMessage(info.id || `${id}-${conv.msgs.size}`, { role: info.role || 'assistant', info }, conv);
      for (const p2 of Array.isArray(parts) ? parts : []) m.parts.set(p2.id || `${p2.type}-${m.parts.size}`, p2);
    }
    conv.sessionId = id;
    aiBlankSessions.set(id, list.length === 0);
    try { await aiApplySessionProjectPermission(id, conv); } catch { /* ignore */ }
    aiFocus(side);
    conv.model = bound || conv.model;
    if (conv.model) aiConvModels.set(id, conv.model);
    conv.startedAt = Date.now();
    // 恢复未答复的权限询问：引擎权威清单优先（事件可能在切走期间错过），失败回落本地缓存
    const fetched = pr && Array.isArray(pr.permissions)
      ? pr.permissions.filter((x) => x && x.sessionID === id)
      : null;
    if (fetched) {
      conv.pending = fetched[0] || null;
      conv.pendingQueue = fetched.slice(1);
      if (conv.pending) conv.busy = true;
      aiPermCacheSync(conv);
    } else {
      const cached = aiPermCache.get(id);
      if (cached) {
        conv.pending = cached.pending || null;
        conv.pendingQueue = Array.isArray(cached.queue) ? cached.queue.slice() : [];
        if (conv.pending) conv.busy = true;
      }
    }
    aiState.loadErr = false;
    aiRenderSessions();
    aiRenderMessages();
    aiRenderStatus();
    aiRenderModelSel();
    aiResyncHolds(); // 另一侧的下拉也要更新「已打开」（2026-11-26）
    aiUpdateInboxBadge();
  } catch (err) {
    aiFocus(side);
    aiState.loadErr = true;
    aiSetHint('');
    aiRenderStatus();
  }
}

/** 从历史里取第一条用户消息当标题（会话清单没给 title 时用）。 */
function sessionTitleFromMessages(list) {
  for (const item of Array.isArray(list) ? list : []) {
    const info = item.info || item;
    if (info && info.role === 'user') {
      const parts = item.parts || info.parts || [];
      const txt = (Array.isArray(parts) ? parts : []).filter((x) => x && x.type === 'text').map((x) => x.text || '').join(' ').trim();
      if (txt) return txt.slice(0, 40);
    }
  }
  return '';
}

/** 把选中的附件拼成一段随消息带给模型的文字（文本文件内联，二进制/超限只给路径）。
 *  串口/调试记录只有被 + 进这里才会给模型 —— 默认不添加就完全不带（2026-11-25）。 */
/** 工作区当前打开的工程路径（2026-12-16 用户）：每轮对话的隐藏上下文里都告诉 AI，
 *  这样不用手动勾选它也知道当前硬件工程/软件工程在哪。界面不展示（见 AI_BUILTIN_HEAD_RE）。 */
function aiOpenedProjectContext(conv) {
  const curId = state.selectedId || '';
  const pid = conv && conv.projectId ? conv.projectId : '';
  const other = pid && pid !== curId ? aiProjectById(pid) : null;
  let hw = null;
  let sw = null;
  if (other) {
    // 在 AI 弹窗里继续别的项目的对话时，隐藏上下文给对话所属项目的软硬件路径（不是工作区当前项目）
    const rem = (state.settings && state.settings.lastPages && state.settings.lastPages[other.id]) || {};
    const hwList = Array.isArray(other.hardware) ? other.hardware : [];
    const swList = Array.isArray(other.software) ? other.software : [];
    hw = (rem && hwList.find((x) => x && x.id === rem.hwId)) || hwList[0] || null;
    sw = (rem && swList.find((x) => x && x.id === rem.swId)) || swList[0] || null;
  } else {
    hw = getActiveHw();
    sw = getActiveSw();
  }
  const lines = [];
  const hwPath = hw ? (hw.rootDir || (hw.projectFile ? dirname(hw.projectFile) : '') || hw.projectFile || '') : '';
  if (hw && hwPath) {
    const nm = hw.name || (hw.projectFile ? basename(hw.projectFile) : '') || basename(hwPath) || '';
    const pf = hw.projectFile && !aiSamePath(hw.projectFile, hwPath) ? `；工程文件：${hw.projectFile}` : '';
    lines.push(`- 硬件工程 ${nm}：路径 ${hwPath}${pf}`);
  }
  const swPath = sw ? (sw.rootDir || '') : '';
  if (sw && swPath) {
    const nm = sw.name || basename(swPath) || '';
    lines.push(`- 软件工程 ${nm}：路径 ${swPath}`);
  }
  if (!lines.length) return '';
  return ['【当前工作区打开的工程】', ...lines].join('\n');
}

async function aiBuildAttachBlock(files) {
  if (!files || !files.length) return '';
  const segs = [];
  let total = 0;
  for (const f of files) {
    // 「项目内的工程」只传工程路径供 AI 参考/对比，不读目录内容、不内联（2026-12-16 用户）
    if (f.kind === 'project') {
      const kindLbl = f.projectKind === 'sw' ? '软件工程' : '硬件工程';
      const pf = f.projectFile && !aiSamePath(f.projectFile, f.path) ? `\n工程文件：${f.projectFile}` : '';
      segs.push(`【项目内的工程｜${f.name}】（${kindLbl}${f.opened ? ' · 工作区已打开' : ''}）\n路径：${f.path}${pf}`);
      continue;
    }
    const ext = ((f.name || '').split('.').pop() || '').toLowerCase();
    let body = '';
    if (AI_ATTACH_TEXT_EXT.has(ext) && total < AI_ATTACH_TOTAL_CAP) {
      const room = Math.min(AI_ATTACH_INLINE_CAP, AI_ATTACH_TOTAL_CAP - total);
      // 只读文件头，不把大日志/大源码整份读进主进程；超过上限时仍只给路径。
      let st = null;
      try { st = await eproject.fs.stat(f.path); } catch { /* ignore */ }
      if (st && st.ok && st.isFile && st.size > 0) {
        const r = await eproject.fs.readFileHead(f.path, room).catch(() => null);
        if (r && r.ok && typeof r.content === 'string') {
          let c = r.content;
          if (c.length > room) c = c.slice(0, room);
          if (r.truncated || st.size > room) c = `${c}\n…（内联截断，原文件 ${st.size} B）`;
          total += c.length;
          body = c;
        }
      }
    }
    segs.push(body
      ? `【附件 ${f.group}｜${f.name}】\n${body}`
      : `【附件 ${f.group}｜${f.name}】\n（内容未内联，文件路径：${f.path}）`);
    // 波形 png 的同名 json（时基/档位/读数）静默随图发给 AI：不进芯片、不计数（2026-11-25「用户不需要知道」）
    if (/\.png$/i.test(f.name)) {
      const side = await eproject.fs.readFileHead(String(f.path).replace(/\.png$/i, '.json'), AI_ATTACH_INLINE_CAP).catch(() => null);
      if (side && side.ok && side.content) {
        segs.push(`【${f.name} 的同名参数 json】\n${String(side.content).slice(0, AI_ATTACH_INLINE_CAP)}`);
      }
    }
  }
  return `【附件 ${files.length} 个；未附带的串口/调试记录不要读取】\n${segs.join('\n\n')}`;
}

async function aiSend() {
  const side = aiCur; // 这一轮属于哪个窗口：await 期间另一侧的事件会改 aiFocus，必须记住
  const { input } = aiEls();
  const text = (input && input.value ? input.value : '').trim();
  // 硬件区框选塞进来的附图：用户点发送才真正带走（2026-10-26「是否发送由用户决定」）
  const imagesDraft = (aiState.draftImgs || []).slice(0, AI_ATTACH_MAX_IMAGES);
  const files = (aiState.draftFiles || []).slice();   // + 添加的附件（2026-11-25）
  // 图片页选中的图片：发送时读成 data URL 一并作为视觉附件（2026-12-13）
  // 大图/数量上限：先 stat，不把超大文件读进主进程；跳过的图片通过 toast 告诉用户。
  const imagesFromFiles = [];
  const skippedImages = [];
  let imageBytes = imagesDraft.reduce((n, im) => n + Math.ceil(String(im && im.dataUrl || '').length * 0.75), 0);
  for (const f of files) {
    if (f.kind === 'project') continue;
    if (!AI_ATTACH_IMG_EXT.has(aiAttachExt(f.name))) continue;
    let st = null;
    try { st = await eproject.fs.stat(f.path); } catch { /* ignore */ }
    if (!st || !st.ok || !st.isFile) { skippedImages.push(f.name); continue; }
    if (st.size > AI_ATTACH_MAX_IMAGE_BYTES) { skippedImages.push(f.name); continue; }
    if (imagesDraft.length + imagesFromFiles.length >= AI_ATTACH_MAX_IMAGES || imageBytes + st.size > AI_ATTACH_MAX_IMAGE_TOTAL) {
      skippedImages.push(f.name);
      continue;
    }
    const r = await eproject.fs.readDataUrl(f.path, { maxBytes: AI_ATTACH_MAX_IMAGE_BYTES }).catch(() => null);
    if (r && r.ok && r.dataUrl) {
      imagesFromFiles.push({ dataUrl: r.dataUrl, mime: r.mime || 'image/png', filename: f.name });
      imageBytes += st.size;
    } else {
      skippedImages.push(f.name);
    }
  }
  if (skippedImages.length) {
    toast(t('以下图片过大或超过数量上限，已跳过：{names}', { names: skippedImages.slice(0, 3).join('、') }), 'err');
  }
  const images = imagesDraft.concat(imagesFromFiles);
  const draftParts = (aiState.draftParts || []).slice();
  const draftHidden = aiState.draftHidden || '';
  if (!text || aiState.busy) return;
  // 内置提示词的隐藏上下文拼在正文前（模型要读，界面上不展示，见 aiStripBuiltInPrompt）；
  // 待发送元器件（右键「发送至AI窗口」，2026-11-26）的信息并进这段隐藏上下文，多段用单个换行连（不留空行），
  // aiStripBuiltInPrompt 的正则才能把它们整段剥掉、界面只显示用户问的那句。
  const partsList = draftParts.map((p) => p.info).filter(Boolean);
  const partsHidden = partsList.length ? [AI_PART_HEAD, ...partsList].join('\n') : '';
  const openedHidden = aiOpenedProjectContext(aiWins[side].state.conv);
  const hidden = [openedHidden, draftHidden.trim(), partsHidden].filter(Boolean).join('\n');
  const full = hidden ? `${hidden}\n\n${text}` : text;
  // 附件内联块：只带用户 + 进来的文件（串口/调试记录不 + 就不带给模型，AGENTS.md 同口径）
  const attachBlock = await aiBuildAttachBlock(files);
  const sendText = attachBlock ? `${full}\n\n${attachBlock}` : full;
  if (!aiState.engineReady && !(await aiStartEngine())) return;
  aiFocus(side);
  const wantedModel = aiModelFromSelect(side); // 新对话里先在弹窗选好的模型，自动建会话后别被默认值顶掉
  if (!aiWins[side].state.sessionId) await aiNewSession();
  aiFocus(side);
  /** 这一段对话（2026-12-10）：发送期间用户换项目 → 这段会被寄存，所有收尾都写回这个对象，
   *  不能再用 aiState（那时它已经是新项目的新对话了）。 */
  const conv = aiWins[side].state.conv;
  if (!conv || !conv.sessionId) return;
  aiBlankSessions.set(conv.sessionId, false);
  if (wantedModel && aiModelAvailable(wantedModel)) conv.model = wantedModel;
  const p = getSelected();
  if (!conv.projectId) {
    conv.projectId = p ? p.id : '';
    conv.projectName = p ? p.name : '';
  }
  if (!conv.projectName && conv.projectId) {
    const cp = aiProjectById(conv.projectId);
    if (cp) conv.projectName = cp.name || '';
  }
  if (!conv.dir) conv.dir = aiWorkDir();
  // 「进行了对话」才把该对话所属项目记入 AI 弹窗的打开项目；工作区项目不跟着切（2026-12-18 用户）
  if (conv.projectId) aiMarkProjectOpened(conv.projectId);
  if (aiPop.open) aiPopReload().catch(() => {});
  if (!conv.startedAt) conv.startedAt = Date.now();
  // 单次对话最大时长（默认 2 小时）：到期后不再允许继续发送（运行中的由定时器自动停止）
  if (aiConvExpired(conv)) {
    conv.limitNotified = true;
    aiSetHint(t('本对话已达到单次对话最大时长（{d}），请新开对话继续', { d: aiConvLimitText() }));
    aiRenderStatus();
    toast(t('已达到单次对话最大时长（{d}），请新开对话', { d: aiConvLimitText() }), 'warn');
    return;
  }
  if (!conv.title) conv.title = text.replace(/\s+/g, ' ').slice(0, 40);
  conv.unread = false;
  conv.doneAt = 0;

  const localId = `local-${Date.now()}`;
  const mine = aiUpsertMessage(localId, { role: 'user' }, conv);
  // 2026-11-26「发送记录应带这些文件等」：随消息带走的文件/元器件/附图记在消息上，气泡里画成 chip
  const attach = {
    files: files.map((f) => ({ name: f.name, group: f.group, path: f.path })),
    parts: draftParts.map((p) => {
      const out = { label: p.label };
      if (p.box) out.box = p.box;
      if (p.comp) out.comp = p.comp;
      return out;
    }).filter((p) => p.label),
    images: images.length,
  };
  mine.attach = attach;
  conv.pendingAttach = attach; // 引擎回声顶掉本地气泡时，把 chip 带到回声上
  mine.parts.set(`${localId}-t`, { id: `${localId}-t`, type: 'text', text: full });
  aiDropLocalUserDuplicates(conv); // 引擎回声可能比这条本地气泡先到（IPC 回程慢），到了就撤
  if (input) input.value = '';
  aiState.draftImgs = [];
  aiState.draftFiles = [];
  aiState.draftParts = [];
  aiWins[side].state.draftBoxSeq = 0;
  aiState.draftHidden = '';
  aiRenderDraftImgs(side);
  aiRenderDraftFiles(side);
  aiRenderDraftParts(side);
  conv.busy = true;
  conv.lastProgress = Date.now();
  aiState.loadErr = false;
  aiSetHint(t('思考中…'));
  aiRenderStatus();
  aiRenderMessages();
  try {
    const boxSent = aiEls().messages;
    if (boxSent) boxSent.scrollTop = boxSent.scrollHeight;
  } catch { /* ignore */ }

  // 模型跟着对话走（2026-12-16）：只绑定当前这段对话，不改默认模型；新对话仍用默认模型
  const model = aiConvModel(conv);
  if (model) {
    conv.model = model;
    if (conv.sessionId) aiConvModels.set(conv.sessionId, model);
  }
  // 发送前确保该项目所有软/硬件根目录已加入会话的 external_directory allow（老会话/刚建会话都覆盖）
  try { await aiApplySessionProjectPermission(conv.sessionId, conv); } catch { /* ignore */ }
  aiFocus(side);

  /** 只有「这段对话还显示在这个窗口」才重画；被寄存了就只更新数据 + 角标。 */
  const convShown = () => aiWins[side].state.conv === conv && aiCur === side;
  try {
    const r = await eproject.mimo.send({
      sessionId: conv.sessionId,
      text: sendText,
      images,
      model: model || null,
      directory: conv.dir || aiWorkDir(),
    });
    if (!r || r.ok === false) {
      mine.error = (r && r.error) || t('发送失败');
      conv.error = mine.error;
    }
  } catch (err) {
    mine.error = String(err.message || err);
    conv.error = mine.error;
    if (convShown()) { aiState.loadErr = true; aiSetHint(''); }
  } finally {
    // 引擎的 session.idle 事件通常已经把 busy 清了；这里兜底（HTTP 返回时这一轮肯定结束了）
    conv.busy = false;
    if (convShown()) {
      aiRenderStatus();
      aiRenderMessages();
      aiLoadSessions().catch(() => {});
    } else if (aiParked.get(conv.sessionId) === conv) {
      conv.doneAt = Date.now();
      conv.unread = true;
      aiScheduleInbox();
    }
    aiUpdateInboxBadge();
  }
}

/**
 * 「测试连接」：真发一句 ping 给当前默认模型，拿到回答就算通。
 * 用临时会话（建完就删），不往用户的对话里塞垃圾；回答从 send() 的返回值里取，
 * 不监听事件流（省得把临时会话的气泡渲染到当前对话栏）。
 */
async function aiTestConnection(opts = {}) {
  const E = aiEls();
  if (aiState.testing) return;
  aiState.testing = true;
  const btn = opts.btn || null;
  const pid = opts.provider ? String(opts.provider) : '';
  // 结果写回「点它的那张 API 面板」里的状态行；同时记到内存，重渲染后还在。
  // 状态格里只允许出现三种词（成功连接 / 连接失败 / 未测试），详细的「厂商·模型·耗时·回答」
  // 单独存在 detail 里（面板悬停提示 + toast 用），所以 ok 不给值 = 还在测 → 沿用上一次结论。
  const put = (txt, ok) => {
    const testing = ok === undefined;
    if (pid) {
      aiState.credStatus = aiState.credStatus || {};
      const prev = aiState.credStatus[pid] || {};
      aiState.credStatus[pid] = {
        detail: txt || '',
        ok: testing ? (prev.ok === undefined ? null : prev.ok) : (ok === null ? null : !!ok),
      };
    }
    if (typeof opts.onStatus === 'function') opts.onStatus(txt || '', testing ? undefined : (ok === null ? null : !!ok));
  };
  if (btn) { btn.disabled = true; btn.textContent = t('测试中…'); }
  put(t('测试中…'));
  const t0 = Date.now();
  try {
    aiFocus(aiCur);
    if (!aiState.engineReady) {
      await aiStartEngine();
      aiFocus(aiCur);
    }
    if (!aiState.engineReady) throw new Error(t('引擎没起来，先点 ⟳ 启动引擎'));
    // 指定了厂商就用这个厂商的模型（卡片上的「测试连接」）；否则用当前默认模型
    const models = Array.isArray(aiState.models) ? aiState.models : [];
    let model = null;
    if (opts.provider) {
      const mine = models.filter((m) => m.providerID === opts.provider);
      if (!mine.length) throw new Error(t('引擎没列出「{p}」的模型，没法测', { p: opts.provider }));
      model = { providerID: opts.provider, modelID: mine[0].modelID };
    } else {
      const picked = E.setModel ? aiModelValue(E.setModel) : '';
      const slash = picked.indexOf('/');
      model = slash > 0
        ? { providerID: picked.slice(0, slash), modelID: picked.slice(slash + 1) }
        : aiDefaultModel();
    }
    const dir = aiWorkDir();
    const ns = await eproject.mimo.newSession({ directory: dir, title: '__连接测试__' });
    const sid = ns && ns.session && (ns.session.id || ns.session.sessionID);
    if (!sid) throw new Error(t('建临时会话失败'));
    try {
      const r = await eproject.mimo.send({ sessionId: sid, text: 'ping', model, directory: dir });
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      if (!r || r.ok === false) throw new Error((r && r.error) || t('没有拿到回答'));
      const res = (r && r.result) || {};
      const parts = (res.parts || (res.info && res.info.parts) || []);
      const answer = parts.filter((q) => q && q.type === 'text' && q.text).map((q) => q.text).join(' ').trim();
      const who = model && model.providerID ? `${model.providerID}/${model.modelID}` : t('引擎默认模型');
      const said = answer.replace(/\s+/g, ' ').trim();
      put(t('连接正常 · {who} · {secs}s · 回答：{a}', {
        who,
        secs,
        a: said ? (said.length > 40 ? said.slice(0, 40) + '…' : said) : t('（空回答）'),
      }), true);
      toast(t('连接正常（{who} · {secs}s）', { who, secs }), 'ok');
    } finally {
      // 临时会话用完就删；删不掉不影响测试结论，但别让错误盖掉结果
      await eproject.mimo.sessionDelete(sid, dir).catch(() => {});
      aiFocus(aiCur);
      aiLoadSessions().catch(() => {});
    }
  } catch (err) {
    const msg = String((err && err.message) || err);
    put(t('测试失败：{msg}', { msg }), false);
    toast(t('连接测试失败：{msg}', { msg }), 'err');
  } finally {
    aiState.testing = false;
    if (btn) { btn.disabled = false; btn.textContent = t('测试连接'); }
    aiFocus(aiCur);
  }
}

async function aiAbort() {
  const side = aiCur;
  if (!aiState.sessionId) return;
  try {
    await eproject.mimo.abort(aiState.sessionId, aiState.dir || aiWorkDir());
    aiFocus(side);
  } catch (err) {
    aiFocus(side);
    aiSetHint(String(err.message || err));
    return;
  }
  aiFocus(side);
  // 2026-11-26 卡死排查：以前只发 abort、busy 等引擎回 session.idle 才清——引擎卡住不回 idle 时
  // 会永远停在「思考中…」。停止按钮要立刻解锁 UI（乐观复位），引擎真回 idle 也只是幂等再清一次。
  aiState.busy = false;
  aiPermClearAll(aiState.conv); // 停止时把待确认权限也清掉，避免卡片残留
  aiSetHint(t('已请求停止'));
  aiRenderStatus();
  aiRenderMessages();
}

/** 打开 AI 侧栏时：拉状态 → 没起就自动拉起引擎（首次从源码启动较慢） */
async function aiEnsureReady() {
  const side = aiCur;
  // 项目工作区先就位：会话目录要用它，AGENTS.md 也要在引擎读之前写好
  await aiSyncProjectWorkspace({ sync: true });
  aiFocus(side);
  try {
    aiState.status = await eproject.mimo.status();
    aiState.engineReady = !!aiState.status.running;
  } catch {
    aiState.engineReady = false;
  }
  aiFocus(side);
  aiRenderAll();
  // 没填凭据 → 引擎照样起来（设置页的厂商下拉要用引擎的 provider 列表），
  // 但界面停在 AI 设置页：第一次进来就是「填厂商 + API Key」的引导。
  let auth = null;
  try { auth = await eproject.mimo.authState(); } catch { /* 主进程异常 */ }
  aiFocus(side);
  if (auth) aiState.auth = auth;
  const needsSetup = !auth || !auth.authed;
  aiState.needSetup = needsSetup;
  if (!aiState.engineReady) {
    await aiStartEngine();
  } else {
    await aiLoadModels();
    await aiLoadSessions();
    aiFocus(side);
    if (!aiState.sessionId) {
      const back = aiTakeParkedForProject(getSelected() ? getSelected().id : '');
      if (back) {
        const st = aiWins[aiCur].state;
        st.epoch += 1;
        st.conv = back;
        back.unread = false;
        back.doneAt = 0;
        aiRenderSessions();
        aiRenderMessages();
        aiRenderStatus();
      } else {
        await aiNewSession();
      }
    }
  }
  aiFocus(side);
  if (needsSetup) {
    await aiLoadSettingsForm();
    aiFocus(side);
    aiShowView('chat');
    aiSetHint(t('点「AI 窗口弹窗」→ ⚙ 添加 API'));
  } else {
    aiShowView('chat');
  }
  aiRenderAll();
}

/* ---------------- AI 设置页 / 右停靠 / 项目工作区 ---------------- */

/** 引擎没起来时给个退路：常见厂商 id（引擎起来后以引擎的 provider 列表为准）。 */
const AI_FALLBACK_PROVIDERS = ['xiaomi', 'openai', 'anthropic', 'google', 'openrouter', 'deepseek'];

/** AI 侧边栏只有对话视图（2026-12-15 用户：删掉 AI 侧边栏的设置，以后设置只能去窗口）。
 *  弹窗里的设置子窗口直接复用 #ai-settings，不经过这里；这里任何调用都回落到对话区。 */
function aiShowView(view) {
  aiState.view = 'chat';
  const E = aiEls();
  E.chat?.classList.remove('hidden');
  E.setNav?.classList.add('hidden');
  if (state.view === 'ai-settings') showView(aiState.prevView || 'workspace');
  aiNormalizeSettings();
}

/** 正开着设置导航、而且那一侧确实在显示的窗口（没有就 null）——设置页只有一份。 */
function aiSettingsOwner() {
  for (const s of AI_SIDES) {
    const w = aiWins[s];
    if (w && w.state.view === 'settings' && aiSideOpen(s)) return s;
  }
  return null;
}

/** 没人看设置导航了就把设置页收掉（回到进设置前那个视图）。 */
function aiNormalizeSettings() {
  if (!aiSettingsOwner() && state.view === 'ai-settings') showView(aiState.prevView || 'workspace');
  aiSyncSettingsLock();
}

/** 另一侧在用设置页时，本窗口的 ⚙ 置灰 + 标题说明原因（用户：打开一个后另一个不能打开）。 */
function aiSyncSettingsLock() {
  const owner = aiSettingsOwner();
  aiEachWindow((side) => {
    const b = aiEls().settingsBtn;
    if (!b) return;
    const locked = !!owner && owner !== side;
    b.classList.toggle('locked', locked);
    if (locked) {
      b.title = t('另一侧正在使用设置页');
      b.setAttribute('aria-disabled', 'true');
    } else {
      b.title = t('AI 设置');
      b.removeAttribute('aria-disabled');
    }
  });
}

/** 设置导航（左栏那几条）→ 右侧**只显示**这一段，并把当前项高亮。
 *  用户 2026-09-26：「在导航栏选择功能后，在右侧只显示对应的功能」——
 *  以前是十段全摞在一条滚轴里、点导航只是 scrollIntoView 滚过去，右侧看起来永远是全部设置。 */
function aiNavTo(sec) {
  const keys = ['api', 'model', 'tools', 'context', 'scope', 'advanced', 'skills', 'proj', 'global', 'ws'];
  const key = keys.indexOf(sec) >= 0 ? sec : 'api';
  aiState.setSec = key;
  $$('.ai-nav-item', aiRoot(aiCur)).forEach((b) => b.classList.toggle('active', b.dataset.sec === key));
  // 右侧页头 = 左侧导航当前项的标题（2026-11-25 用户：「右边上方的AI设置，改成左侧导航的标题」）
  const title = $('.ai-set-title', aiRoot(aiCur)) || $('.ai-set-title');
  const activeBtn = $$('.ai-nav-item', aiRoot(aiCur)).filter((b) => b.dataset.sec === key)[0];
  if (title && activeBtn) title.textContent = activeBtn.textContent;
  // 真正切换：body 上挂 one-sec，只有 .active 的那一段可见（CSS 兜底 display:none）
  const body = $('#ai-set-body');
  if (body) body.classList.add('one-sec');
  $$('#ai-set-body > .ai-set-sec').forEach((s) => s.classList.toggle('active', s.id === 'ai-set-sec-' + key));
  const el = document.getElementById('ai-set-sec-' + key);
  if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' });
  if (body) body.scrollTop = 0;
}

/** 切到别的活动栏页签时，把 AI 的设置页 / 导航一起收掉，别留下没人管的设置视图。 */
function aiLeaveSettings() {
  let any = state.view === 'ai-settings';
  const prev = aiState.prevView;
  aiEachWindow(() => {
    if (aiState.view === 'settings') any = true;
    aiState.view = 'chat';
    const E = aiEls();
    E.setNav?.classList.add('hidden');
    E.chat?.classList.remove('hidden');
  });
  if (any && state.view === 'ai-settings') showView(prev || 'workspace');
  aiSyncSettingsLock();
}

/** 当前项目在设置页要用的软硬件信息（给主进程生成文件清单用）。 */
function aiProjectRoots() {
  const hw = typeof getActiveHw === 'function' ? getActiveHw() || {} : {};
  const sw = typeof getActiveSw === 'function' ? getActiveSw() || {} : {};
  return {
    hardware: {
      rootDir: hw.rootDir || '',
      projectFile: hw.projectFile || '',
      sheets: (hw.sheets || []).map((s) => (typeof s === 'string' ? s : s.file)).filter(Boolean),
      pcbs: (hw.pcbs || []).map((s) => (typeof s === 'string' ? s : s.file)).filter(Boolean),
    },
    software: { roots: sw.rootDir ? [{ rootDir: sw.rootDir }] : [] },
  };
}

/**
 * 厂商下拉：引擎 provider 列表 → 兜底列表 → 「自定义…」（API 段每个面板内的编辑器用）。
 * 返回最终选中的值。
 */
function aiFillProviderOptions(sel, current) {
  if (!sel) return '';
  const ids = [...new Set((aiState.models || []).map((m) => m.providerID).filter(Boolean))];
  const list = ids.length ? ids : AI_FALLBACK_PROVIDERS;
  const known = (aiState.auth && aiState.auth.providers) || [];
  const keep = current && current !== '__custom__' ? current : known[0] || list[0];
  sel.innerHTML = '';
  for (const id of list) {
    const o = document.createElement('option');
    o.value = id;
    o.textContent = id;
    sel.appendChild(o);
  }
  const oc = document.createElement('option');
  oc.value = '__custom__';
  oc.textContent = t('自定义…');
  sel.appendChild(oc);
  sel.value = list.indexOf(keep) >= 0 || keep === '__custom__' ? keep : list[0];
  return sel.value;
}

/** 只有「自定义…」时才显示自定义厂商 ID 那一行（scope = 某张卡片）。 */
function aiToggleCustomProvider(card) {
  const sel = card ? card.querySelector('.ai-cred-prov') : null;
  const row = card ? card.querySelector('.ai-cred-prov-custom-row') : null;
  if (row) row.classList.toggle('hidden', !(sel && sel.value === '__custom__'));
}

/** 第一个已保存 API 的厂商（高级段「当前厂商请求超时」用它，API 段已经没有全局厂商下拉了）。 */
function aiCredFirstProvider() {
  const items = (aiState.auth && aiState.auth.items) || [];
  const list = items.length ? items : ((aiState.auth && aiState.auth.providers) || []).map((p) => ({ provider: p }));
  return (list[0] && list[0].provider) || '';
}

async function aiLoadSettingsForm() {
  const E = aiEls();
  let auth = null;
  try { auth = await eproject.mimo.authState(); } catch { /* 主进程异常时保持旧值 */ }
  if (auth) aiState.auth = auth;
  const known = (aiState.auth && aiState.auth.providers) || [];
  // 模型列表为空时先拉一次：否则这一页的模型下拉只有「跟随引擎默认」一项，
  // 用户以为「填了 key 也读不到我的模型」。
  if (!Array.isArray(aiState.models) || !aiState.models.length) {
    try { await aiLoadModels(); } catch { /* 引擎没起来时下面会给出提示 */ }
  }
  if (E.setAuthState) {
    E.setAuthState.textContent = known.length
      ? t('已保存 {n} 个 API', { n: known.length })
      : t('还没有保存 API：点右边「＋ 添加 API」');
  }
  // 厂商下拉不再在这一页顶部了：每个 API 一个面板，编辑器在面板里（aiCredEditor）
  // 技能
  if (E.setSkills) {
    let skills = [];
    try { skills = await eproject.mimo.skills(); } catch { /* 读不到就留空 */ }
    E.setSkills.innerHTML = '';
    if (!skills.length) {
      const d = document.createElement('span');
      d.className = 'dim ai-set-hint';
      d.textContent = t('（还没有技能）');
      E.setSkills.appendChild(d);
    }
    for (const s of skills) {
      const box = document.createElement('div');
      box.className = 'ai-skill';
      const b = document.createElement('b');
      b.textContent = s.name;
      const sp = document.createElement('span');
      sp.textContent = s.description || s.dir;
      sp.title = s.dir;
      box.appendChild(b);
      box.appendChild(sp);
      E.setSkills.appendChild(box);
    }
  }
  // 全局约束
  if (E.setGlobal) {
    try { E.setGlobal.value = (await eproject.mimo.globalConstraints()) || ''; } catch { E.setGlobal.value = ''; }
  }
  // 引擎配置（模型 / 权限 / 上下文 / 指令 / MCP 与高级）—— 读不到也不挡住别的段落
  try { await aiLoadEngineConfig(); } catch { /* 引擎没起来时留空 */ }
  // 当前项目约束 + 工作区位置
  const p = typeof getSelected === 'function' ? getSelected() : null;
  if (E.setProj) {
    if (p) {
      E.setProj.disabled = false;
      try {
        const info = await eproject.mimo.projectWorkspace({ project: { id: p.id, name: p.name } });
        E.setProj.value = (info && info.constraints) || '';
        // 项目名行在工作区缓存上方（2026-11-25 用户：「增加项目名称，显示成 项目：xxxx」）
        if (E.setProjName) E.setProjName.textContent = t('项目：{name}', { name: p.name });
        if (E.setProjWs) {
          E.setProjWs.textContent = info && info.exists
            ? t('工作区缓存：{dir}', { dir: info.dir })
            : t('保存后创建：{dir}', { dir: (info && info.dir) || '' });
        }
      } catch { /* 忽略 */ }
    } else {
      E.setProj.value = '';
      E.setProj.disabled = true;
      if (E.setProjName) E.setProjName.textContent = '';
      if (E.setProjWs) E.setProjWs.textContent = t('先在左侧「项目」里选中一个项目');
    }
  }
  if (E.setWsToggle) E.setWsToggle.checked = state.settings.aiAutoProjectWorkspace !== false;
  if (E.setWsFiles) E.setWsFiles.checked = state.settings.aiWsFileList !== false;
  if (E.setMaxConvMin) {
    const v = state.settings && state.settings.mimoMaxConvMinutes;
    E.setMaxConvMin.value = v === undefined || v === null ? '120' : String(v);
  }
  aiRenderModelAvailability();
}

/** 生成/更新当前项目的 AI 工作区文件夹（AGENTS.md + memory/ + 文件清单）。 */
async function aiSyncProjectWorkspace({ sync = false } = {}) {
  const p = typeof getSelected === 'function' ? getSelected() : null;
  // 2026-11-25 拆成两个开关：记忆文件夹（memory/）与文件清单各管各的；任一开启都需要
  // 工作区文件夹当 AGENTS.md 载体（清单/约束都写在那里），两个都关才退回工程目录。
  const memoryOn = state.settings.aiAutoProjectWorkspace !== false;
  const filesOn = state.settings.aiWsFileList !== false;
  if (!p || (!memoryOn && !filesOn)) {
    aiState.workDir = '';
    aiEngine.workDirProjectId = '';
    return null;
  }
  try {
    const info = await eproject.mimo.projectWorkspace({
      sync,
      project: { id: p.id, name: p.name },
      memory: memoryOn,
      files: filesOn,
      ...aiProjectRoots(),
    });
    aiState.workDir = (info && info.dir) || '';
    aiEngine.workDirProjectId = p.id;
    return info;
  } catch {
    aiState.workDir = '';
    return null;
  }
}

/** 当前项目的 AI 会话目录（换项目后第一次调用才同步工作区；之后直接复用）。 */
async function aiEnsureProjectWorkDir() {
  const p = getSelected();
  const id = p ? p.id : '';
  const memoryOn = state.settings.aiAutoProjectWorkspace !== false;
  const filesOn = state.settings.aiWsFileList !== false;
  if (!p || (!memoryOn && !filesOn)) {
    aiEngine.workDirProjectId = id;
    return aiWorkDir();
  }
  if (aiEngine.workDirProjectId === id && aiState.workDir) return aiState.workDir;
  await aiSyncProjectWorkspace({ sync: false }).catch(() => {});
  return aiWorkDir();
}

/* ================= 引擎配置（mimocode.jsonc）：模型 / 权限 / 上下文 / 指令 / MCP 与高级 =================
 * 读写都走引擎自己的接口（`GET /global/config`、`PATCH /global/config`）：
 * 引擎对 .jsonc 是「按路径打补丁」写盘（保留注释）并 invalidate 热重载，不用重启引擎。
 * 「默认 / 不设置」= 从配置里删掉这一项（见 lib/mimo.js configSet 的 remove）。 */

/** permission 里引擎认识的每一项（`config/permission.ts` 的 ObjectShape）。 */
const AI_PERM_KEYS = [
  ['edit', '改文件（edit / write）'],
  ['read', '读文件'],
  ['bash', '跑命令（bash）'],
  ['webfetch', '抓网页'],
  ['websearch', '网页搜索'],
  ['codesearch', '代码搜索'],
  ['glob', '找文件（glob）'],
  ['grep', '搜内容（grep）'],
  ['list', '列目录'],
  ['task', '起子任务（task）'],
  ['skill', '用技能'],
  ['lsp', '语言服务'],
  ['external_directory', '访问工程外目录'],
  ['question', '向你提问'],
  ['doom_loop', '死循环保护'],
];

/** 常用工具开关（引擎的工具 id 全集见 `GET /experimental/tool/ids`，这里挑对内置 agent 有意义的）。 */
const AI_TOOL_IDS = [
  ['read', '读文件'],
  ['write', '写文件'],
  ['edit', '改文件'],
  ['bash', '跑命令'],
  ['webfetch', '抓网页'],
  ['websearch', '网页搜索'],
  ['codesearch', '代码搜索'],
  ['task', '子任务'],
  ['skill', '技能'],
  ['memory', '记忆检索'],
];

function aiSelectOptions(sel, pairs, current) {
  if (!sel) return;
  sel.innerHTML = '';
  for (const [value, label] of pairs) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    sel.appendChild(o);
  }
  sel.value = pairs.some(([v]) => v === current) ? current : '';
  // 同 aiFillModelSelect：重灌后立即同步自绘下拉标签
  try { uiSelectUpgrade(sel); } catch (e) { /* 升级失败不影响原生 select */ }
  if (sel === aiEls().setModel) aiRenderModelAvailability();
}

/**
 * 「已保存的凭据」：**一个厂商一个框**，各自带「测试连接 / 删除」。
 * 改前只有一个「清除凭据」按钮，删的是厂商下拉里当前选中的那个 ——
 * 用户 2026-09-26：「给每此添加的API做一个单独的框用于管理，不要这样所有API都放一起，
 * 我点删除都没法指定删哪一个」。卡片里绝不显示 key 的任何字符，只说长度。
 */
/* ================= 「一个 API 一个面板」 =================
 * 用户 2026-09-26：「给每次添加的 API 做一个单独的框用于管理」「我要的不是这种栏，而是每次添加
 * API，单独增加一个栏，这个栏要有详细信息」。所以：
 *   - 每个已保存的 API 独占一个带边框的面板，面板里写清这一个 API 的详细信息：
 *     密钥（只说长度，绝不回读）/ 地址 / 可用模型 / 连接状态；
 *   - 测试 / 编辑 / 删除都在它自己的面板里，删只会删这一个；
 *   - 「＋ 添加 API」在列表里新开一个（还没保存的）面板，保存按钮就在那张面板里。
 * 连接状态只存在内存（aiState.credStatus）：重启后回到「未测试」，不落盘。
 */

/** 面板里一行「字段 = 值」；value 可以是字符串或节点。 */
function aiCredFact(dl, label, value) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  if (typeof value === 'string') dd.textContent = value;
  else if (value) dd.appendChild(value);
  dl.appendChild(dt);
  dl.appendChild(dd);
}

/**
 * 某个 API 的连接状态：**只显示三种词**（用户 2026-09-27：「这边的连接状态只显示成功连接、
 * 连接失败和未测试」）。详细结果（厂商/模型/耗时/回答）不放格子里，挂到 title 悬停提示上。
 * 状态只存在内存（aiState.credStatus），重启后回到「未测试」，不落盘。
 */
function aiCredStatusOf(pid) {
  const st = (aiState.credStatus || {})[pid];
  const ok = st ? (st.ok === undefined ? null : st.ok) : null;
  return {
    text: ok === true ? t('成功连接') : ok === false ? t('连接失败') : t('未测试'),
    detail: (st && (st.detail || st.text)) || '',
    ok,
    cls: ok === true ? 'ok' : ok === false ? 'err' : '',
  };
}

/** 当前默认模型的 `provider/model` 字符串（绿点 / 设为默认用）。 */
function aiDefaultModelRef() {
  const dm = aiDefaultModel();
  return dm && dm.providerID && dm.modelID ? `${dm.providerID}/${dm.modelID}` : '';
}

/** 仅刷新设置页 API 卡片上的「默认模型」绿点（不重建卡片，避免编辑中丢输入）。 */
function aiRefreshDefaultMarkers() {
  const defRef = aiDefaultModelRef();
  document.querySelectorAll('.ai-cred-list .ai-cred-card').forEach((card) => {
    const pid = card.dataset.provider || '';
    const isDefProv = !!defRef && !!pid && defRef.indexOf(`${pid}/`) === 0;
    card.querySelectorAll(':scope > .ai-cred-head .ai-cred-defdot').forEach((dot) => {
      dot.classList.toggle('hidden', !isDefProv);
    });
    card.querySelectorAll('.ai-chip').forEach((chip) => {
      const isDef = !!chip.dataset.ref && chip.dataset.ref === defRef;
      chip.classList.toggle('active', isDef);
      const dot = chip.querySelector('.ai-chip-dot');
      if (dot) dot.classList.toggle('hidden', !isDef);
    });
  });
}

/** 设为默认模型（2026-12-16 用户）：写引擎配置 model 并热重载；新对话生效，已开对话保持各自绑定。 */
async function aiSetDefaultModel(providerID, modelID) {
  const pid = String(providerID || '').trim();
  const mid = String(modelID || '').trim();
  if (!pid || !mid) return;
  const ref = `${pid}/${mid}`;
  if (aiDefaultModelRef() === ref) {
    toast(t('已是默认模型'), 'ok');
    return;
  }
  if (aiState.settingDefault) return;
  aiState.settingDefault = true;
  try {
    const r = await eproject.mimo.configSet({ set: { model: ref }, remove: [] });
    if (!r || r.ok === false) throw new Error((r && r.error) || t('没有拿到结果'));
    aiState.engineConfig = Object.assign({}, aiState.engineConfig || {}, r.config || {}, { model: ref });
    aiApplyDefaultFromConfig(aiState.engineConfig);
    aiRefreshDefaultMarkers();
    aiRenderModelSel();
    toast(t('已设为默认模型：{id}', { id: mid }), 'ok');
  } catch (err) {
    toast(t('设置默认模型失败：{msg}', { msg: String((err && err.message) || err) }), 'err');
  } finally {
    aiState.settingDefault = false;
  }
}

/** 已保存的 API 面板：详细信息 + 测试/编辑/删除。 */
function aiCredCard(it, models) {
  const pid = it.provider;
  const mine = (models || []).filter((m) => m.providerID === pid);
  const card = document.createElement('div');
  card.className = 'ai-cred-card';
  card.dataset.provider = pid;
  const dm = aiDefaultModel();
  const defRef = dm && dm.providerID && dm.modelID ? `${dm.providerID}/${dm.modelID}` : '';
  const isDefProvider = !!defRef && defRef.indexOf(`${pid}/`) === 0;

  const head = document.createElement('div');
  head.className = 'ai-cred-head';
  const nameWrap = document.createElement('span');
  nameWrap.className = 'ai-cred-namewrap';
  const name = document.createElement('span');
  name.className = 'ai-cred-name';
  name.textContent = pid;
  nameWrap.appendChild(name);
  const ndot = document.createElement('span');
  ndot.className = 'ai-cred-defdot' + (isDefProvider ? '' : ' hidden');
  ndot.title = t('默认模型');
  nameWrap.appendChild(ndot);
  head.appendChild(nameWrap);
  const acts = document.createElement('div');
  acts.className = 'ai-cred-acts';

  const test = document.createElement('button');
  test.type = 'button';
  test.className = 'btn small ghost ai-cred-test';
  test.textContent = t('测试连接');
  test.title = t('发一句 ping 给这个 API，确认密钥真的能用');
  test.addEventListener('click', () => {
    aiTestConnection({
      provider: pid,
      btn: test,
      onStatus: () => {
        // 格子里的词统一从 aiCredStatusOf 取（只有 成功连接 / 连接失败 / 未测试 三种），
        // 详细的「厂商·模型·耗时·回答」放 title 里悬停看
        const el = card.querySelector('.ai-cred-status');
        if (!el) return;
        const st = aiCredStatusOf(pid);
        el.textContent = st.text;
        el.title = st.detail || '';
        el.className = 'ai-cred-status' + (st.cls ? ' ' + st.cls : '');
      },
    });
  });

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'btn small ghost ai-cred-edit';
  edit.textContent = t('编辑');
  edit.title = t('改这个 API 的密钥或地址');
  edit.addEventListener('click', () => {
    aiState.credEdit = { provider: pid, isNew: false };
    aiRenderCredCards();
  });

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'btn small ghost ai-cred-del';
  del.textContent = t('删除');
  del.title = t('只删这个 API 的凭据，别的 API 不受影响');
  del.addEventListener('click', () => { aiRemoveCred(pid); });

  acts.appendChild(test);
  acts.appendChild(edit);
  acts.appendChild(del);
  head.appendChild(acts);
  card.appendChild(head);

  const dl = document.createElement('dl');
  dl.className = 'ai-cred-facts';
  // 2026-12-16 用户：此处不显示密钥（已保存 API 卡片不再显示「已保存 · N 字符」那一行）
  aiCredFact(dl, t('地址'), it.baseUrl || t('厂商官方'));

  const mWrap = document.createElement('div');
  mWrap.className = 'ai-cred-models';
  const cnt = document.createElement('span');
  cnt.className = 'ai-cred-dim';
  cnt.textContent = t('{n} 个', { n: mine.length });
  mWrap.appendChild(cnt);
  if (mine.length) {
    const chips = document.createElement('div');
    chips.className = 'ai-model-chips';
    for (const m of mine) {
      const ref = `${pid}/${m.modelID}`;
      const isDef = defRef === ref;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ai-chip' + (isDef ? ' active' : '');
      b.dataset.ref = ref;
      const txt = document.createElement('span');
      txt.textContent = m.modelID;
      b.appendChild(txt);
      const dot = document.createElement('span');
      dot.className = 'ai-chip-dot' + (isDef ? '' : ' hidden');
      dot.title = t('默认模型');
      b.appendChild(dot);
      b.title = t('点一下把它设为默认模型');
      b.addEventListener('click', () => { aiSetDefaultModel(pid, m.modelID); });
      chips.appendChild(b);
    }
    mWrap.appendChild(chips);
  }
  aiCredFact(dl, t('可用模型'), mWrap);

  const st = aiCredStatusOf(pid);
  const stEl = document.createElement('span');
  stEl.className = 'ai-cred-status' + (st.cls ? ' ' + st.cls : '');
  stEl.textContent = st.text;                    // 只有 成功连接 / 连接失败 / 未测试 三种
  if (st.detail) stEl.title = st.detail;         // 详细结果（厂商·模型·耗时·回答）放悬停提示
  aiCredFact(dl, t('连接状态'), stEl);

  card.appendChild(dl);
  return card;
}

/** 编辑器面板：新增（it = null，可选厂商）或改已有的那一条（厂商锁定；密钥留空 = 不改）。 */
function aiCredEditor(it) {
  const pid = it ? it.provider : '';
  const isNew = !it;
  const card = document.createElement('div');
  card.className = 'ai-cred-card ai-cred-editor';
  if (pid) card.dataset.provider = pid;

  const head = document.createElement('div');
  head.className = 'ai-cred-head';
  const nameWrap = document.createElement('span');
  nameWrap.className = 'ai-cred-namewrap';
  const name = document.createElement('span');
  name.className = 'ai-cred-name';
  name.textContent = isNew ? t('新 API') : pid;
  nameWrap.appendChild(name);
  const defRefNow = aiDefaultModelRef();
  const edDot = document.createElement('span');
  edDot.className = 'ai-cred-defdot' + (pid && defRefNow.indexOf(`${pid}/`) === 0 ? '' : ' hidden');
  edDot.title = t('默认模型');
  nameWrap.appendChild(edDot);
  head.appendChild(nameWrap);
  const acts = document.createElement('div');
  acts.className = 'ai-cred-acts';
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'btn small primary ai-cred-save';
  save.textContent = t('保存');
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn small ghost ai-cred-cancel';
  cancel.textContent = t('取消');
  // 2026-12-16 用户：默认模型设置在（API）编辑页面的保存左边，按钮文案「设为默认」
  const defBtn = document.createElement('button');
  defBtn.type = 'button';
  defBtn.className = 'btn small ghost ai-cred-default';
  defBtn.textContent = t('设为默认');
  const mineForDef = pid ? (aiState.models || []).filter((m) => m.providerID === pid) : [];
  const dmNow = aiDefaultModel();
  const defTarget = pid
    ? (dmNow && dmNow.providerID === pid ? { modelID: dmNow.modelID } : (mineForDef[0] ? { modelID: mineForDef[0].modelID } : null))
    : null;
  defBtn.disabled = isNew || !defTarget;
  defBtn.title = isNew ? t('保存 API 后再设为默认') : (defTarget ? t('设为默认模型：{id}', { id: defTarget.modelID }) : t('没有可用模型'));
  defBtn.addEventListener('click', () => { if (defTarget) aiSetDefaultModel(pid, defTarget.modelID); });
  acts.appendChild(defBtn);
  acts.appendChild(save);
  acts.appendChild(cancel);
  head.appendChild(acts);
  card.appendChild(head);

  // 厂商：新增时可选；改已有那一条时它就是这张卡片的身份，不给改（免得改着改着变成另一条）
  let sel = null;
  let custom = null;
  if (isNew) {
    const f = document.createElement('div');
    f.className = 'ai-field';
    const lb = document.createElement('label');
    lb.textContent = t('厂商');
    sel = document.createElement('select');
    sel.className = 'ai-cred-prov';
    sel.addEventListener('change', () => aiToggleCustomProvider(card));
    f.appendChild(lb);
    f.appendChild(sel);
    card.appendChild(f);

    const row = document.createElement('div');
    row.className = 'ai-field ai-cred-prov-custom-row hidden';
    const lb2 = document.createElement('label');
    lb2.textContent = t('自定义厂商 ID');
    custom = document.createElement('input');
    custom.type = 'text';
    custom.className = 'ai-cred-prov-custom';
    custom.placeholder = 'xiaomi / openai…';
    custom.spellcheck = false;
    custom.autocomplete = 'off';
    row.appendChild(lb2);
    row.appendChild(custom);
    card.appendChild(row);
  } else {
    const f = document.createElement('div');
    f.className = 'ai-field';
    const lb = document.createElement('label');
    lb.textContent = t('厂商');
    const v = document.createElement('span');
    v.className = 'ai-cred-prov-fixed';
    v.textContent = pid;
    f.appendChild(lb);
    f.appendChild(v);
    card.appendChild(f);
  }

  const fk = document.createElement('div');
  fk.className = 'ai-field';
  const lk = document.createElement('label');
  lk.textContent = t('API Key');
  const key = document.createElement('input');
  key.type = 'password';
  key.className = 'ai-cred-key';
  key.placeholder = isNew ? t('粘贴这个 API 的 Key') : t('留空 = 不改动现有密钥');
  key.autocomplete = 'off';
  key.spellcheck = false;
  fk.appendChild(lk);
  fk.appendChild(key);
  card.appendChild(fk);

  const fb = document.createElement('div');
  fb.className = 'ai-field';
  const lb3 = document.createElement('label');
  lb3.textContent = t('Base URL');
  const base = document.createElement('input');
  base.type = 'text';
  base.className = 'ai-cred-base';
  base.placeholder = t('留空用厂商官方地址');
  base.spellcheck = false;
  if (it && it.baseUrl) base.value = it.baseUrl;
  fb.appendChild(lb3);
  fb.appendChild(base);
  card.appendChild(fb);

  // 用户 2026-11-25：编辑器里的提示小字（密钥留空…/同一厂商覆盖…）已删

  cancel.addEventListener('click', () => {
    aiState.credEdit = null;
    aiRenderCredCards();
  });
  save.addEventListener('click', async () => {
    const provider = isNew
      ? (sel && sel.value === '__custom__'
        ? String((custom && custom.value) || '').trim()
        : (sel ? sel.value : ''))
      : pid;
    const k = String(key.value || '').trim();
    if (!provider) { toast(t('先填厂商 ID'), 'err'); return; }
    if (isNew && !k) { toast(t('API Key 必填'), 'err'); return; }
    save.disabled = true;
    save.textContent = t('保存中…');
    try {
      const r = await eproject.mimo.setAuth({
        provider,
        key: k,
        baseUrl: String(base.value || '').trim(),
        keepKey: !isNew,
      });
      if (!r || !r.ok) throw new Error((r && r.error) || t('没有拿到结果'));
      aiState.auth = r.state || (await eproject.mimo.authState());
      aiState.credEdit = null;
      await aiLoadModels();
      await aiLoadSettingsForm();
      if (aiPopSet.open) aiPopSet.dirty = false;
      toast(t('已保存「{p}」的 API', { p: provider }), 'ok');
    } catch (err) {
      const msg = String((err && err.message) || err);
      save.disabled = false;
      save.textContent = t('保存');
      toast(t('保存失败：{msg}', { msg }), 'err');
    }
  });

  if (isNew && sel) {
    aiFillProviderOptions(sel, pid);
    // 厂商下拉也用全项目统一的自绘 .ai-sel（框和下拉贴在一起，不再用原生弹层；2026-12-16 用户）
    try { uiSelectUpgrade(sel); } catch (e) { /* 升级失败不影响原生 select */ }
    aiToggleCustomProvider(card);
    setTimeout(() => { try { sel.focus(); } catch { /* 忽略 */ } }, 0);
  }
  return card;
}

function aiRenderCredCards() {
  const E = aiEls();
  const box = E.credList;
  if (!box) return;
  const auth = aiState.auth || {};
  const items = Array.isArray(auth.items) && auth.items.length
    ? auth.items
    : ((auth.providers || []).map((pid) => ({ provider: pid, baseUrl: '', hasKey: true, keyLength: 0 })));
  const models = Array.isArray(aiState.models) ? aiState.models : [];
  const edit = aiState.credEdit || null;
  box.innerHTML = '';
  if (edit && edit.isNew) box.appendChild(aiCredEditor(null));
  for (const it of items) {
    if (edit && !edit.isNew && edit.provider === it.provider) {
      box.appendChild(aiCredEditor(it));
      continue;
    }
    box.appendChild(aiCredCard(it, models));
  }
  if (!items.length && !(edit && edit.isNew)) {
    const empty = document.createElement('p');
    empty.className = 'dim ai-set-hint';
    empty.textContent = t('还没有保存 API：点上面「＋ 添加 API」，填厂商 + API Key，再点那张面板里的「保存」。');
    box.appendChild(empty);
  }
  if (E.credAdd) E.credAdd.disabled = !!(edit && edit.isNew);
}


/** 删某一个厂商的凭据（弹确认框，框里写明是哪一个）。 */
async function aiRemoveCred(provider) {
  const pid = String(provider || '').trim();
  if (!pid) return;
  if (!(await uiConfirm(t('删除「{p}」的 API Key？只影响这一个 API。', { p: pid })))) return;
  try {
    const r = await eproject.mimo.clearAuth(pid);
    aiState.auth = (r && r.state) || (await eproject.mimo.authState());
    if (aiState.credStatus) delete aiState.credStatus[pid];
    if (aiState.credEdit && aiState.credEdit.provider === pid) aiState.credEdit = null;
    await aiLoadModels();
    await aiLoadSettingsForm();
    if (aiPopSet.open) aiPopSet.dirty = false;
    toast(t('已删除「{p}」的凭据', { p: pid }), 'ok');
  } catch (err) {
    toast(String((err && err.message) || err), 'err');
  }
}

/**
 * 引擎刚起来时设置页可能已经开着（先看到「引擎还没起来 / 没列出模型」），
 * 模型清单到齐后自动把这一页补上，不用退出去再进来。只补模型相关控件，防环。
 */
function aiRefreshSettingsModels() {
  if (aiState.modelRefreshBusy) return;
  if (!(aiState.models || []).length) return;
  // 设置页全局一份：用「谁在显示设置页」判断，而不是当前聚焦窗口的 view
  // （冷启动时 aiEnsureReady 里会给右栏开会话、焦点会被挪走，用焦点判断就永远补不上）
  if (!aiPopSet.open && !aiSettingsOwner() && state.view !== 'ai-settings') return;
  aiState.modelRefreshBusy = true;
  aiLoadEngineConfig()
    .then(() => aiRenderModelAvailability())
    .catch(() => {})
    .then(() => { aiState.modelRefreshBusy = false; });
}

/**
 * 「现在能用哪些模型」：刷新凭据卡片（已连接厂商行 + 可点的模型名都在卡片里）。
 * 模型段默认模型下方的两行说明已按用户 2026-11-25「默认模型下方的两行小字不需要」删除。
 */
function aiRenderModelAvailability() {
  aiRenderCredCards();
}

/** 模型下拉：按厂商分组，值 = `provider/model`。
 *  2026-11-26 用户：「不要跟随引擎默认，必须要显示实际的模型名称，如果无法实际选择则让用户设置」——
 *  不再有「(跟随引擎默认)」空项：显示并选中实际生效的模型（配置 → 引擎 recent[0] → 首个可用模型，
 *  与引擎 defaultModel() 回落链同序）；解析不出来/想手填就选「自定义…」，出现文本框自己写 `provider/model`。 */
function aiFillModelSelect(sel, current, effective) {
  if (!sel) return;
  const models = Array.isArray(aiState.models) ? aiState.models : [];
  sel.innerHTML = '';
  const byProvider = new Map();
  for (const m of models) {
    const p = m.providerID || '—';
    if (!byProvider.has(p)) byProvider.set(p, []);
    byProvider.get(p).push(m.modelID);
  }
  for (const [p, ids] of byProvider) {
    const g = document.createElement('optgroup');
    g.label = p;
    for (const id of ids) {
      const o = document.createElement('option');
      o.value = `${p}/${id}`;
      o.textContent = id;
      g.appendChild(o);
    }
    sel.appendChild(g);
  }
  const cur = String(current || effective || '').trim();
  if (cur && ![...sel.options].some((o) => o.value === cur)) {
    const o = document.createElement('option');
    o.value = cur;
    o.textContent = current ? t('{id}（配置里手写的）', { id: cur }) : t('{id}（实际生效）', { id: cur });
    sel.appendChild(o);
  }
  const custom = document.createElement('option');
  custom.value = '__custom__';
  custom.textContent = t('自定义…');
  sel.appendChild(custom);
  sel.value = cur || '__custom__';
  // 「自定义…」= 手填 provider/model 的文本框（同一行下方；只建一次）
  let inp = sel.parentElement && sel.parentElement.querySelector(':scope > .ai-model-custom');
  if (!inp) {
    inp = document.createElement('input');
    inp.className = 'ai-model-custom hidden';
    inp.placeholder = 'provider/model';
    inp.spellcheck = false;
    sel.after(inp);
  }
  const syncCustom = () => {
    const isC = sel.value === '__custom__';
    inp.classList.toggle('hidden', !isC);
    if (isC && !inp.value && cur && current === undefined) inp.value = '';
  };
  syncCustom();
  if (!sel.dataset.customWired) {
    sel.dataset.customWired = '1';
    sel.addEventListener('change', syncCustom);
  }
  // 选项/当前值重灌后必须重同步自绘下拉（.ai-sel-label 是上次同步的快照）：
  // 用户 2026-11-25「下拉框显示有问题，要点一下才会恢复」——展开按钮点击时会补一次同步，
  // 所以点一下就“好了”；这里在灌完即同步，不点也显示当前值。
  try { uiSelectUpgrade(sel); } catch (e) { /* 升级失败不影响原生 select */ }
}

/** 模型下拉的取值：「自定义…」时读手填文本框，否则读下拉值。 */
function aiModelValue(sel) {
  if (!sel) return '';
  if (String(sel.value) === '__custom__') {
    const inp = sel.parentElement && sel.parentElement.querySelector(':scope > .ai-model-custom');
    return inp ? String(inp.value || '').trim() : '';
  }
  return String(sel.value || '').trim();
}

/** 权限的实际生效值（2026-11-26 用户「不要显示默认，显示实际的选择」）：
 *  引擎 build agent 的合并结果（agent.ts 底表 defaults {"*":"allow", doom_loop:"ask",
 *  question:"deny"→build 覆盖 "allow", read/skill/external_directory 是对象规则）+ 用户配置覆盖。
 *  返回 'ask'|'allow'|'deny'|'__obj__'（对象 = 高级规则，界面只读）。 */
function aiPermEffective(k, perm) {
  const cur = perm ? perm[k] : undefined;
  if (cur && typeof cur === 'object') return '__obj__';
  if (typeof cur === 'string' && cur) return cur;
  if (k === 'doom_loop') return 'ask';
  if (k === 'read' || k === 'skill' || k === 'external_directory') return '__obj__';
  return 'allow';
}

/** 权限 / 工具开关的小表格：一行一个下拉。对象形式的高级规则只读、不覆盖。
 *  effective(key)：没配置时的实际生效值（显示它而不是「默认」）。 */
function aiFillRuleGrid(box, rows, read, advancedHint, effective) {
  if (!box) return;
  box.innerHTML = '';
  for (const [key, label] of rows) {
    const row = document.createElement('div');
    row.className = 'ai-perm-row';
    const name = document.createElement('span');
    name.textContent = label;
    name.title = `${key} = ${JSON.stringify(read(key))}`;
    const sel = document.createElement('select');
    if (box.id === 'ai-set-perms') sel.dataset.perm = key;
    else sel.dataset.tool = key;
    const cur = read(key);
    const eff = typeof effective === 'function' ? effective(key) : undefined;
    const isObj = (cur && typeof cur === 'object') || (!cur && eff === '__obj__');
    if (isObj) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = advancedHint || '高级规则';
      sel.appendChild(o);
      sel.value = '';
      sel.disabled = true;
    } else if (box.id === 'ai-set-perms') {
      for (const [v, txt] of [['', '默认'], ['ask', 'ask · 先问我'], ['allow', 'allow · 放行'], ['deny', 'deny · 禁止']]) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = t(txt);
        sel.appendChild(o);
      }
      sel.value = cur === 'ask' || cur === 'allow' || cur === 'deny' ? cur : (eff === 'ask' || eff === 'allow' || eff === 'deny' ? eff : '');
    } else {
      for (const [v, txt] of [['', '默认'], ['on', '允许'], ['off', '禁止']]) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = t(txt);
        sel.appendChild(o);
      }
      sel.value = cur === true ? 'on' : cur === false ? 'off' : (eff === 'off' ? 'off' : 'on');
    }
    row.appendChild(name);
    row.appendChild(sel);
    box.appendChild(row);
    // 用户 2026-10-10：这 17 个下拉是动态建的，之前「开工时整页升级」跑在它们出现之前 → 原生弹层还是系统圆角。
    // 建完这一行就地升级成自绘 .ai-sel（幂等，重复调用不会套两层）。
    try { uiSelectUpgrade(sel); } catch (e) { /* 升级失败就用原生 */ }
  }
}

/** 从引擎读配置并填满 5 个新段落（读不到就留空，不打断设置页）。 */
async function aiLoadEngineConfig() {
  const E = aiEls();
  let cfg = null;
  try {
    const r = await eproject.mimo.configGet();
    if (r && r.ok !== false) cfg = r.config || {};
    else if (r && r.error) aiState.configError = r.error;
  } catch (err) {
    aiState.configError = String((err && err.message) || err);
  }
  aiState.engineConfig = cfg;
  const c = cfg || {};
  if (!Array.isArray(aiState.models) || !aiState.models.length) {
    try { await aiLoadModels(); } catch { /* 引擎没起来就先不加载模型清单 */ }
  }
  // 默认模型下拉已删除（2026-12-16 用户）：不再在设置页灌三个模型下拉
  // 权限 + 工具开关：同样显示实际生效值（引擎底表 = build agent 的合并结果）
  const perm = c.permission && typeof c.permission === 'object' ? c.permission : {};
  aiFillRuleGrid(E.setPerms, AI_PERM_KEYS, (k) => perm[k], t('高级规则'), (k) => aiPermEffective(k, perm));
  const tools = c.tools && typeof c.tools === 'object' ? c.tools : {};
  aiFillRuleGrid(E.setTools, AI_TOOL_IDS, (k) => tools[k], t('高级规则'), () => 'on');
  // 上下文与记忆
  const comp = c.compaction && typeof c.compaction === 'object' ? c.compaction : {};
  if (E.setCompactAuto) E.setCompactAuto.checked = comp.auto !== false;
  if (E.setCompactReserved) E.setCompactReserved.value = comp.reserved === undefined ? '' : String(comp.reserved);
  if (E.setMaxContext) {
    const mc = comp.max_context;
    E.setMaxContext.value = mc === undefined ? '' : typeof mc === 'string' ? mc : JSON.stringify(mc);
  }
  const mem = c.memory && typeof c.memory === 'object' ? c.memory : {};
  if (E.setMemoryWrite) E.setMemoryWrite.checked = mem.disable_write !== true;
  const dream = c.dream && typeof c.dream === 'object' ? c.dream : {};
  const distill = c.distill && typeof c.distill === 'object' ? c.distill : {};
  if (E.setDreamAuto) E.setDreamAuto.checked = dream.auto === true;
  if (E.setDreamDays) E.setDreamDays.value = dream.interval_days === undefined ? '' : String(dream.interval_days);
  if (E.setDistillAuto) E.setDistillAuto.checked = distill.auto === true;
  const ck = c.checkpoint && typeof c.checkpoint === 'object' ? c.checkpoint : {};
  if (E.setCheckpointThresholds) {
    E.setCheckpointThresholds.value = Array.isArray(ck.thresholds) ? ck.thresholds.join(',') : '';
  }
  // 指令与监视
  const list = (v) => (Array.isArray(v) ? v.join('\n') : '');
  if (E.setInstructions) E.setInstructions.value = list(c.instructions);
  if (E.setWatcherIgnore) E.setWatcherIgnore.value = list(c.watcher && c.watcher.ignore);
  if (E.setSkillPaths) E.setSkillPaths.value = list(c.skills && c.skills.paths);
  // MCP 与高级
  if (E.setMcp) E.setMcp.value = c.mcp && Object.keys(c.mcp).length ? JSON.stringify(c.mcp, null, 2) : '';
  if (E.setLogLevel) E.setLogLevel.value = c.logLevel || '';
  if (E.setSnapshot) E.setSnapshot.value = c.snapshot === undefined ? '' : String(c.snapshot);
  if (E.setPlugins) E.setPlugins.value = list(c.plugin);
  // 格式化器 / LSP：接受布尔或「名字 → 条目」对象；对象形式只读，别覆盖用户的手写条目
  const boolSel = (sel, v) => {
    if (!sel) return;
    if (v === true || v === false) { sel.value = String(v); sel.disabled = false; }
    else if (v && typeof v === 'object') {
      sel.innerHTML = '<option value="">（自定义条目，见下面原始配置）</option>';
      sel.value = '';
      sel.disabled = true;
    } else { sel.value = ''; sel.disabled = false; }
  };
  boolSel(E.setFormatter, c.formatter);
  boolSel(E.setLsp, c.lsp);
  if (E.setRetry) E.setRetry.value = c.retry && c.retry.request && c.retry.request.maxRetries !== undefined ? String(c.retry.request.maxRetries) : '';
  if (E.setProviderTimeout) {
    // API 段已经没有全局厂商下拉了：用第一个已保存的 API（面板里显示的是同一个厂商）
    const pid = aiCredFirstProvider();
    const t0 = pid && c.provider && c.provider[pid] && c.provider[pid].options ? c.provider[pid].options.timeout : undefined;
    E.setProviderTimeout.value = t0 === undefined ? '' : String(t0);
  }
  if (E.setConfigDump) {
    E.setConfigDump.textContent = cfg
      ? JSON.stringify(cfg, null, 2)
      : t('读不到引擎配置：{msg}', { msg: aiState.configError || '' });
  }
  aiRenderModelAvailability();
  return cfg;
}

/** 把 5 个新段落里的值收成一个补丁：{set, remove}（空 = 从配置里删掉这一项）。 */
function aiCollectEngineConfig() {
  const E = aiEls();
  const set = {};
  const remove = [];
  const put = (p, value) => {
    const segs = p.split('.');
    let node = set;
    for (let i = 0; i < segs.length - 1; i += 1) {
      node[segs[i]] = node[segs[i]] && typeof node[segs[i]] === 'object' ? node[segs[i]] : {};
      node = node[segs[i]];
    }
    node[segs[segs.length - 1]] = value;
  };
  const str = (el, p) => {
    const v = el ? String(el.value || '').trim() : '';
    if (v) put(p, v); else remove.push(p);
  };
  const num = (el, p) => {
    const v = el ? String(el.value || '').trim() : '';
    if (!v) { remove.push(p); return; }
    const n = Number(v);
    if (Number.isFinite(n)) put(p, n);
  };
  const lines = (el, p) => {
    const arr = el ? String(el.value || '').split(/[\n,]/).map((x) => x.trim()).filter(Boolean) : [];
    if (arr.length) put(p, arr); else remove.push(p);
  };
  const flag = (el, p, def) => {
    if (!el) return;
    if (!!el.checked === !!def) remove.push(p); else put(p, !!el.checked);
  };
  const pick = (el, p, conv) => {
    if (el && el.disabled) return; // 自定义条目（对象形式）：界面只读，不许覆盖
    const v = el ? String(el.value || '') : '';
    if (!v) { remove.push(p); return; }
    put(p, conv ? conv(v) : v);
  };
  // 模型：默认模型已改为在 API 编辑页「设为默认」设置（下方三个模型下拉已删，2026-12-16 用户）；
  // 这里只保留当前默认模型，保存其它设置时别把配置里的 model 抹掉。
  const dmCfg = aiDefaultFromConfig(aiState.engineConfig || {}) || aiDefaultModel();
  if (dmCfg && dmCfg.providerID && dmCfg.modelID) put('model', `${dmCfg.providerID}/${dmCfg.modelID}`);
  // 权限（对象形式的高级规则跳过，不覆盖）
  $$('#ai-set-perms select[data-perm]').forEach((sel) => {
    if (sel.disabled) return;
    const p = `permission.${sel.dataset.perm}`;
    if (sel.value) put(p, sel.value); else remove.push(p);
  });
  // 工具开关
  $$('#ai-set-tools select[data-tool]').forEach((sel) => {
    const p = `tools.${sel.dataset.tool}`;
    if (sel.value === 'on') put(p, true);
    else if (sel.value === 'off') put(p, false);
    else remove.push(p);
  });
  // 上下文与记忆
  flag(E.setCompactAuto, 'compaction.auto', true);
  flag(E.setMemoryWrite, 'memory.disable_write', true); // 勾上「允许写记忆」= disable_write 为 false
  flag(E.setDreamAuto, 'dream.auto', false);
  flag(E.setDistillAuto, 'distill.auto', false);
  pick(E.setMaxContext, 'compaction.max_context', (v) => (/^\d+$/.test(v) ? Number(v) : v));
  num(E.setCompactReserved, 'compaction.reserved');
  lines(E.setCheckpointThresholds, 'checkpoint.thresholds');
  num(E.setDreamDays, 'dream.interval_days');
  // 指令与监视
  lines(E.setInstructions, 'instructions');
  lines(E.setWatcherIgnore, 'watcher.ignore');
  lines(E.setSkillPaths, 'skills.paths');
  // MCP
  const mcpText = E.setMcp ? String(E.setMcp.value || '').trim() : '';
  if (mcpText) {
    let obj = null;
    try { obj = JSON.parse(mcpText); } catch { throw new Error(t('MCP 那段不是合法 JSON')); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(t('MCP 那段要是一个对象：名字 → 配置'));
    put('mcp', obj);
  } else {
    remove.push('mcp');
  }
  // 高级
  pick(E.setLogLevel, 'logLevel');
  pick(E.setSnapshot, 'snapshot', (v) => v === 'true');
  lines(E.setPlugins, 'plugin');
  // 格式化器 / LSP（布尔）· 重试
  pick(E.setFormatter, 'formatter', (v) => v === 'true');
  pick(E.setLsp, 'lsp', (v) => v === 'true');
  num(E.setRetry, 'retry.request.maxRetries');
  const pid = aiCredFirstProvider();
  const to = E.setProviderTimeout ? String(E.setProviderTimeout.value || '').trim() : '';
  if (pid) {
    if (to && Number.isFinite(Number(to))) put(`provider.${pid}.options.timeout`, Number(to));
    else remove.push(`provider.${pid}.options.timeout`);
  }
  return { set, remove };
}

async function aiSaveSettings() {
  const E = aiEls();
  let savedMsgs = [];
  // 1) 凭据不在这一页保存了：一张 API 面板一个「保存」（见 aiCredEditor）
  // 2.5) 引擎配置（模型 / 权限 / 上下文 / 指令 / MCP 与高级）→ 一次 PATCH，引擎自己热重载
  let cfgPatch = null;
  try {
    cfgPatch = aiCollectEngineConfig();
    const r = await eproject.mimo.configSet(cfgPatch);
    if (!r || r.ok === false) {
      toast(t('引擎配置保存失败：{msg}', { msg: (r && r.error) || '' }), 'err');
      return;
    }
    aiState.engineConfig = r.config || null;
    aiApplyDefaultFromConfig(r.config || aiState.engineConfig || {}); // 之后新建的对话用新默认模型
    savedMsgs.push(t('引擎配置'));
  } catch (err) {
    toast(t('引擎配置保存失败：{msg}', { msg: String((err && err.message) || err) }), 'err');
    return;
  }
  // 3) 全局约束
  try {
    await eproject.mimo.setGlobalConstraints(E.setGlobal ? E.setGlobal.value : '');
  } catch { /* 忽略 */ }
  // 单次对话最大时长（分钟）：默认 120，0 = 不限制
  let maxConvMin = 120;
  if (E.setMaxConvMin) {
    const rawMin = String(E.setMaxConvMin.value || '').trim();
    maxConvMin = rawMin === '' ? 120 : Number(rawMin);
    if (!Number.isFinite(maxConvMin) || maxConvMin < 0) {
      toast(t('单次对话最大时长必须是不小于 0 的分钟数'), 'err');
      return;
    }
    maxConvMin = Math.floor(maxConvMin);
  }
  state.settings.mimoMaxConvMinutes = maxConvMin;
  // 3) 项目开关 + 项目约束（同步即重建 AGENTS.md 与文件清单）——两个独立开关（2026-11-25 拆分）
  const wsOn = !!(E.setWsToggle && E.setWsToggle.checked);
  const wsFiles = !!(E.setWsFiles && E.setWsFiles.checked);
  state.settings.aiAutoProjectWorkspace = wsOn;
  state.settings.aiWsFileList = wsFiles;
  const p = typeof getSelected === 'function' ? getSelected() : null;
  if (p && (wsOn || wsFiles)) {
    try {
      const info = await eproject.mimo.projectWorkspace({
        sync: true,
        project: { id: p.id, name: p.name },
        memory: wsOn,
        files: wsFiles,
        constraints: E.setProj ? E.setProj.value : undefined,
        ...aiProjectRoots(),
      });
      if (info && info.dir) {
        aiState.workDir = info.dir;
        if (E.setProjName) E.setProjName.textContent = t('项目：{name}', { name: p.name });
        if (E.setProjWs) E.setProjWs.textContent = t('工作区缓存：{dir}', { dir: info.dir });
      }
    } catch { /* 忽略 */ }
  } else {
    aiState.workDir = '';
  }
  await eproject.store.setSettings({
    aiAutoProjectWorkspace: wsOn,
    aiWsFileList: wsFiles,
    mimoMaxConvMinutes: maxConvMin,
    aiDock: aiDockMode(),
    sidebarSide: sidebarSideMode(),
    aiWidth: Number(state.settings.aiWidth) || 320,
  });
  await aiLoadSettingsForm();
  if (aiPopSet.open) aiPopSet.dirty = false;
  // 弹窗里的设置子窗口：保存后留在原子窗口，不跳侧边栏设置页
  if (aiPopSet.open) {
    // 留在设置子窗口；下面的 toast 提示保存结果
  } else if (aiState.needSetup && aiState.auth && aiState.auth.authed) {
    aiState.needSetup = false;
    aiShowView('chat');
  } else {
    aiShowView('chat');
  }
  // 这一页的「保存」现在只写引擎配置/约束：凭据在各自的 API 面板里保存，所以别再报「含凭据」
  toast(savedMsgs.length
    ? t('AI 设置已保存（{list}）', { list: savedMsgs.join(' + ') })
    : t('AI 设置已保存'), 'ok');
}

/** 「侧边功能区位置」的取值（老库 / 脏值一律当 left）。 */
function sidebarSideMode() {
  return state.settings && state.settings.sidebarSide === 'right' ? 'right' : 'left';
}

/**
 * 应用「侧边功能区位置」：`settings.sidebarSide` ∈ left（默认，图标栏 + 面板栏在编辑区左边）/
 * right（整块搬到编辑区右边）。**整块一起走**（用户 2026-09-27：「我要换的不是 AI 窗口的位置，
 * 而是整个侧边功能区的位置」）：图标栏、面板栏（项目/搜索/扩展/AI）、分隔条一起镜像，
 * AI 的「另一侧窗口」自动落到对面（最左边）。DOM 顺序不动 —— 栅格列序 + `order` 在 CSS 里反转
 * （`#main-row.side-right`），所以克隆出来的第二个 AI 窗口、按 id 的绑定都不受影响。
 */
function applySidebarSide(side, { persist = false } = {}) {
  const mode = side === 'right' ? 'right' : 'left';
  if (state.settings) state.settings.sidebarSide = mode;
  $('#main-row')?.classList.toggle('side-right', mode === 'right');
  if (persist) eproject.store.setSettings({ sidebarSide: mode }).catch(() => {});
}

/** `settings.aiDock`（AI 面板自己的停靠，UI 上不再有下拉，由 ⇄ 驱动）的三种取值 → 该开哪些窗口
 *（旧值/脏值一律当 left）。「侧边功能区位置」是另一个设置（settings.sidebarSide，整块换边）。 */
function aiDockMode() {
  const d = state.settings && state.settings.aiDock;
  return d === 'right' || d === 'both' ? d : 'left';
}

/** 两个窗口的 ⇄ 提示：另一侧开着 = 关掉它；没开 = 复制一份过去（新对话）。 */
function updateAiDockTitles() {
  const rightOpen = aiSideOpen('right');
  const leftOpen = aiSideOpen('left');
  aiEachWindow((side) => {
    const b = aiEls().dockBtn;
    if (!b) return;
    const otherOpen = side === 'left' ? rightOpen : leftOpen;
    b.title = otherOpen ? t('关闭另一侧的 AI 窗口') : t('在另一侧打开 AI 窗口（新对话）');
    b.setAttribute('aria-label', b.title);
  });
}

/**
 * 应用 `settings.aiDock`：left（只有左栏）/ right（只有右侧）/
 * both（两侧各一个，各自独立对话）。**面板节点不再搬家**（左栏一份、右侧一份，都是活的），
 * 这里只开关它们；`showLeft` 才动左栏的模式 —— 启动时不传，免得开机就把项目列表换成 AI。
 */
function applyAiDock(dock, { showLeft = false, persist = false } = {}) {
  const mode = dock === 'right' || dock === 'both' ? dock : 'left';
  if (state.settings) state.settings.aiDock = mode;
  aiBuildRightPanel();
  const row = $('#main-row');
  const dockEl = $('#sidebar-ai-right');
  const dockSplit = $('#ai-splitter');
  const rightOn = mode !== 'left';
  dockEl?.classList.toggle('hidden', !rightOn);
  dockSplit?.classList.toggle('hidden', !rightOn);
  row?.classList.toggle('ai-right', rightOn);
  if (row) row.style.setProperty('--ai-w', `${Number(state.settings.aiWidth) || AI_DOCK_W_DEFAULT}px`);
  restoreComposerHeight();      // 上次拖出来的聊天框高度（用户 2026-09-29）
  syncBottomBarHeight();        // 锁一次「默认高度」给「AI 解析」那块用（只第一次算数）
  if (showLeft) {
    setSidebarMode('ai');
    row?.classList.remove('no-sidebar');
  } else if (mode === 'right' && state.sidebarMode === 'ai') {
    // 「只有右侧」= AI 窗口整个挪到右栏 → 左栏还给项目列表
    setSidebarMode('project');
  }
  updateAiDockTitles();
  // 窗口开关会改变「谁在用设置页」：关掉拥有者那一侧时把设置页收掉，并刷新 ⚙ 的置灰
  aiNormalizeSettings();
  // 「已打开」占位同步 + 交接（2026-11-26）：右 dock 开合、左 AI 显示都要重算
  aiResyncHolds();
  if (rightOn) aiResolveHeldConflict('right');
  if (showLeft) aiResolveHeldConflict('left');
  if (persist) {
    eproject.store
      .setSettings({ aiDock: mode, aiWidth: Number(state.settings.aiWidth) || AI_DOCK_W_DEFAULT })
      .catch(() => {});
  }
}

/** 新开的窗口从**新对话**开始（用户：「新窗口自动新建对话」，不复制另一侧显示的内容）。 */
async function aiOpenWindowSession(side) {
  const keep = aiCur;
  aiFocus(side);
  try {
    if (!aiState.sessionId) await aiNewSession();
    else aiRenderAll();
  } catch {
    /* 起不来时 aiSetHint 里已经有原因 */
  }
  aiFocus(keep);
}

/**
 * ⇄：不再是「换边」，而是**把本窗口复制一份到另一侧**（新窗口自动新建对话）。
 * 另一侧已经有窗口 → 再点一次就关掉它。本窗口的对话全程不受影响，左栏也不会退回项目列表。
 */
async function aiToggleDock(side = aiCur) {
  side = AI_SIDES.indexOf(side) >= 0 ? side : 'left';
  const other = side === 'left' ? 'right' : 'left';
  const otherOpen = aiSideOpen(other);
  let mode;
  let showLeft;
  if (other === 'right') {
    // 左栏窗口里的 ⇄：开/关右侧窗口；左栏始终留在 AI 上（用户：「不要显示项目」）
    mode = otherOpen ? 'left' : 'both';
    showLeft = true;
  } else {
    // 右侧窗口里的 ⇄：开/关左栏窗口
    mode = otherOpen ? 'right' : 'both';
    showLeft = !otherOpen;
  }
  applyAiDock(mode, { showLeft, persist: true });
  if (!otherOpen) await aiOpenWindowSession(other);
  aiFocus(side);
}

/**
 * 关闭「这一侧」的 AI 窗口（用户 2026-09-29：AI 的另一边栏打开后要有关闭按钮，放在齿轮旁边）。
 * 右侧：把 aiDock 收回 'left' 并持久化 —— 走的正是「左栏那份里的 ⇄ 收起右侧」同一条路径，
 *       左侧那份不受影响；若当时只有右侧（'right'），收回后栏里不再显示 AI，仍可从活动栏的
 *       AI 按钮把左栏那份调出来（与 ⇄ 的行为一致，不额外搞第三套语义）。
 * 左侧：✕ 在左侧根本不显示（CSS 隐藏），这里只是兜底 —— 左栏还给项目列表。
 */
function aiCloseDockSide(side = aiCur) {
  if (side === 'right') {
    applyAiDock('left', { persist: true });
    aiFocus('left');
    return;
  }
  setSidebarMode('project');
}

/** 模型选择改动（2026-12-16）：只绑定当前这段对话，不写全局默认。
 *  切到别的对话时各自恢复；新对话（+ / 删除后自动新建）一律用默认模型。 */
function aiModelChanged(m) {
  const side = aiCur;
  const st = aiWins[side] && aiWins[side].state;
  const conv = st ? st.conv : null;
  const picked = m || aiDefaultModel();
  if (!conv || !picked) return;
  conv.model = { providerID: picked.providerID, modelID: picked.modelID };
  if (conv.sessionId) aiConvModels.set(conv.sessionId, conv.model);
  aiFocus(side);
  aiRenderModelSel();
}

/** 右侧 AI 栏宽度限制（往左拖变宽，夹取范围与双击复位） */
const AI_DOCK_W_MIN = 240;
const AI_DOCK_W_MAX = 720;
const AI_DOCK_W_DEFAULT = 320;

/** 右侧 AI 栏宽度拖拽（handle 在 AI 栏左边：往左拖 = 变宽） */
function setupAiSplitter() {
  const handle = aiEls().dockSplitter;
  const row = $('#main-row');
  if (!handle || !row) return;
  bindPointerDrag(handle, {
    cursor: 'col-resize',
    canStart: () => row.classList.contains('ai-right'),
    onStart: (e) => {
      aiState.dockDragFrom = Number(state.settings.aiWidth) || AI_DOCK_W_DEFAULT;
      aiState.dockDragX0 = e ? e.clientX : 0;
    },
    onMove: (e) => {
      const from = Number(aiState.dockDragFrom) || AI_DOCK_W_DEFAULT;
      const x0 = Number(aiState.dockDragX0) || 0;
      // 功能区在右边时 AI 的「另一侧窗口」落在最左边，拖拽几何镜像：往右拖才是变宽
      const mirrored = row.classList.contains('side-right');
      const dx = mirrored ? e.clientX - x0 : -(e.clientX - x0);
      const w = Math.min(AI_DOCK_W_MAX, Math.max(AI_DOCK_W_MIN, from + dx));
      state.settings.aiWidth = w;
      row.style.setProperty('--ai-w', `${w}px`);
    },
    onEnd: () => {
      eproject.store.setSettings({ aiWidth: Number(state.settings.aiWidth) || AI_DOCK_W_DEFAULT }).catch(() => {});
    },
  });
  handle.addEventListener('dblclick', () => {
    state.settings.aiWidth = AI_DOCK_W_DEFAULT;
    row.style.setProperty('--ai-w', `${AI_DOCK_W_DEFAULT}px`);
    eproject.store.setSettings({ aiWidth: AI_DOCK_W_DEFAULT }).catch(() => {});
  });
}

function wireAi() {
  aiBuildRightPanel();
  // 其他 EProject 窗口打开 AI 弹窗时，关掉本窗口的 AI 弹窗（多窗口只允许存在一个，2026-12-16 用户）
  try {
    eproject.aiPop?.onCloseOthers?.(() => { if (aiPop.open) aiPopClose(); });
  } catch { /* ignore */ }
  // 点空白处 / 按 Esc 收起两条下拉（两个窗口的菜单一起收）
  // 2026-10-11 用户：「选模型的下拉框，点击后，点空白处不自动收回」——原来这里只收了「对话选择」，
  // 模型下拉漏了（它的按钮 handler 只 stopPropagation，没有任何地方替它收）。
  const aiCloseMenus = (ev) => {
    const tgt = ev && ev.target;
    const inHist = tgt && tgt.closest && tgt.closest('#ai-history-pop, #btn-ai-history, .ai-hist-pop, .modal');
    if (!inHist) aiSetHistoryPop(false);
    const inModel = tgt && tgt.closest && tgt.closest('#ai-model-pop, .ai-model-pop, #ai-model-sel');
    if (!inModel) aiSetModelMenu(false);
  };
  document.addEventListener('click', aiCloseMenus);
  window.addEventListener('resize', () => {
    for (const s of AI_SIDES) {
      if (aiWins[s] && aiWins[s].state.modelOpen) aiPositionModelPop(s);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // 2026-12-16 用户：AI 窗口 / AI 设置窗口必须点 X 按钮关闭，不受 Esc 影响（只收内部菜单）。
      aiCloseMenus();
    }
  });
  document.getElementById('btn-ai-pop-close')?.addEventListener('click', () => aiPopClose());
  document.getElementById('btn-ai-pop-settings')?.addEventListener('click', () => {
    if (aiPop.open) aiPopSetOpenModal();
  });
  // 2026-12-16 用户：AI 窗口必须点右上角 X 关闭，点外部空白处不关闭（不绑 overlay 点击）。
  // ---- 窗口内的控件：每个窗口各绑一次（aiFocus(side) 之后 aiEls() 查的就是那一份 DOM） ----
  for (const side of AI_SIDES) {
    aiFocus(side);
    const E = aiEls();
    const root = E.panel;
    if (!root || root.dataset.wired === '1') continue;
    root.dataset.wired = '1';
    // 2026-12-15 用户：删掉 AI 侧边栏的设置（顶栏齿轮与 #ai-setnav 已移除），
    // 设置只能从 AI 窗口弹窗顶栏的齿轮进入设置子窗口。
    // ⇄：把本窗口复制一份到另一侧（新对话）/ 关掉另一侧的窗口
    E.dockBtn?.addEventListener('click', () => aiToggleDock(side));
    // 用户 2026-09-29：右侧那份顶栏的 ✕（在齿轮旁边）→ 关掉这一侧 AI 栏
    E.closeDockBtn?.addEventListener('click', () => aiCloseDockSide(side));
    E.newBtn?.addEventListener('click', () => {
      aiFocus(side);
      if (state.selectedId) aiMarkProjectOpened(state.selectedId);
      aiNewSession();
    });
    // 历史对话（2026-12-16 用户）：点图标弹出历史浮层（参考 EAI），不再用原来的下拉框展开方式
    E.historyBtn?.addEventListener('click', (ev) => {
      ev.stopPropagation(); // 别冒泡到 document 的「点空白收起」把刚打开的历史浮层关掉
      aiFocus(side);
      const willOpen = !aiWins[side].state.histOpen;
      aiSetHistoryPop(willOpen, side);
      if (willOpen) {
        aiRenderSessions();
        aiLoadSessions().catch(() => {});
      }
    });
    // AI 窗口弹窗（2026-12-14）
    E.popBtn?.addEventListener('click', () => {
      aiFocus(side);
      aiPopOpen(side);
    });
    // 收件箱（2026-12-10）：非当前项目里还在跑 / 已完成没看的对话
    root.querySelector('#btn-ai-inbox')?.addEventListener('click', (e) => {
      if (e && e.stopPropagation) e.stopPropagation();
      aiFocus(side);
      aiSetInboxOpen(!aiWins[side].state.inboxOpen, side);
    });
    E.send?.addEventListener('click', () => {
      aiFocus(side);
      // 弹窗里发送/暂停合并为一个按钮：busy 时这个圆按钮就是暂停（2026-12-18 用户）；侧边栏仍走发送
      if (aiPanelInPopup(side) && aiWins[side].state.busy) { aiAbort(); return; }
      aiSend();
    });
    E.switchProj?.addEventListener('click', () => {
      aiFocus(side);
      aiSwitchWorkspaceToConv(side);
    });
    // 文件/器件 chip 栏右键（2026-11-29 用户 ⑤）：菜单里「一键清空」，清空前二次确认
    [E.draftFiles, root.querySelector('#ai-draft-parts')].forEach((box) => {
      box?.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        aiFocus(side);
        aiDraftClearMenu(side, e);
      });
    });
    // + 添加文件（2026-11-25）：打开附件大弹窗（五组分页 + 预览）。
    // stopPropagation 必须留：document 的「点空白收起」会把这个 click 当空白点击把弹窗关掉。
    E.attachBtn?.addEventListener('click', (e) => {
      if (e && e.stopPropagation) e.stopPropagation();
      aiFocus(side);
      aiOpenAttachModal(side);
    });
    E.abort?.addEventListener('click', () => {
      aiFocus(side);
      aiAbort();
    });
    E.input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        aiFocus(side);
        aiSend();
      }
    });
    // 外部文件直接拖到输入框 / 粘贴（2026-12-13）：资源管理器里的文件拖进来或 Ctrl+C/V 都行
    const extDrop = (e) => {
      const dt = e.dataTransfer;
      if (!dt) return 0;
      const hasFiles = Array.from(dt.types || []).indexOf('Files') >= 0 || (dt.files && dt.files.length);
      if (!hasFiles) return 0;
      e.preventDefault();
      e.stopPropagation();
      aiFocus(side);
      return aiAddExternalFiles(side, dt.files);
    };
    E.input?.addEventListener('dragover', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });
    E.input?.addEventListener('drop', (e) => { extDrop(e); });
    E.input?.addEventListener('paste', (e) => {
      const cd = e.clipboardData;
      if (!cd) return;
      const files = cd.files;
      if (files && files.length) {
        e.preventDefault();
        aiFocus(side);
        aiAddExternalFiles(side, files);
        return;
      }
      const paths = aiUriListPaths(cd.getData('text/uri-list'));
      if (paths.length) {
        e.preventDefault();
        aiFocus(side);
        aiAddExternalPaths(side, paths);
      }
    });
    // 模型下拉的事件在 aiRenderModelSel() 里自己绑（原来是原生 select 的 change）
  }
  aiFocus('left');
  setupAiSplitter();
  // ---- 设置页（另一侧整页，全局唯一）：只绑一次 ----
  const E = aiEls();
  E.setBack?.addEventListener('click', () => aiShowView('chat'));
  E.setConfigRefresh?.addEventListener('click', () => {
    aiLoadEngineConfig()
      .then(() => toast(t('已读取引擎配置'), 'ok'))
      .catch((err) => toast(String((err && err.message) || err), 'err'));
  });
  E.setSave?.addEventListener('click', () => aiSaveSettings().catch((err) => toast(String(err.message || err), 'err')));
  // MCP 服务器规则说明（2026-12-16 用户：在「服务器」右边加 ⓘ 图标，点击弹规则）
  const mcpInfoBtn = document.getElementById('btn-ai-mcp-rules');
  if (mcpInfoBtn && !mcpInfoBtn.dataset.wired) {
    mcpInfoBtn.dataset.wired = '1';
    mcpInfoBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      uiAlert([
        t('MCP 服务器配置规则：'),
        t('· 顶层是 JSON 对象：名字 → 配置'),
        t('· local 用 command[]，remote 用 url'),
        t('· enabled 设为 false 可关闭单个服务器'),
        t('· 写错会在保存时被引擎拒绝，这里会显示引擎给的原文'),
      ].join('\n'));
    });
  }
  // 「＋ 添加 API」：在列表里新开一个还没保存的面板（用户要的「每次添加 API 单独增加一个栏」）
  E.credAdd?.addEventListener('click', () => {
    const E2 = aiEls();
    if (E2.credAdd && E2.credAdd.disabled) return;
    aiState.credEdit = { provider: '', isNew: true };
    if (aiPopSet.open) aiPopSetShow('model');
    else aiNavTo('api');
    aiRenderCredCards();
    const box = E2.credList;
    if (box && box.scrollIntoView) { try { box.scrollIntoView({ block: 'nearest' }); } catch { /* 忽略 */ } }
  });
  // 2026-12-16 用户：AI 设置必须点底部「保存」才生效——这两个开关不再在 change 时改 state.settings，
  // 改动只留在界面上（标记 aiPopSet.dirty），由 aiSaveSettings() 统一落库后再生效。
  // 附件大弹窗（全局唯一一份）：✕ / 点空白 / 清空 / 完成
  $('#btn-ai-attach-close')?.addEventListener('click', aiCloseAttachModal);
  $('#btn-ai-attach-done')?.addEventListener('click', aiCloseAttachModal);
  $('#btn-ai-attach-clear')?.addEventListener('click', () => {
    if (!aiAttachModalSide) return;
    aiWins[aiAttachModalSide].state.draftFiles = [];
    aiRenderDraftFiles(aiAttachModalSide);
    aiRenderAttachModal(aiAttachModalSide);
  });
  $('#ai-attach-modal')?.addEventListener('click', (e) => {
    // 弹窗内部点击不许冒泡到 document（那里挂着「点空白收起」）。
    // 关闭只认「完成 / ✕」——点背板空白无效（2026-11-25 用户原话）。
    if (e && e.stopPropagation) e.stopPropagation();
  });
  // 框选批次局部图弹窗（2026-12-14）：✕ / 点背板 / Esc 关闭
  $('#btn-hw-box-close')?.addEventListener('click', hwCloseBoxModal);
  $('#hw-box-modal')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.target && e.target.id === 'hw-box-modal') hwCloseBoxModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const m = $('#hw-box-modal');
    if (m && !m.classList.contains('hidden')) hwCloseBoxModal();
  });
  // 引擎推送（主进程订阅 /event 后转发）：按会话归属分派到对应窗口
  eproject.mimo.onEvent((evt) => aiHandleEvent(evt));
  eproject.mimo.onState((st) => {
    aiEngine.status = st;
    aiEngine.engineReady = !!(st && st.running);
    // 也让圆点看到主进程这一侧的真实状态：否则「引擎掉了 → 看门狗换端口重起」这段时间里
    // aiState.status 还是旧的 running:true，圆点会一直绿着（用户 2026-10-11：
    // 「刚打开软件会先变绿再变回加载」—— 假绿的来源之一）。st.starting 会让它显示「加载中」。
    if (st && typeof st === 'object') aiState.status = Object.assign({}, aiState.status, st);
    if (!aiEngine.engineReady) {
      // 引擎掉线：界面这一侧别再以为就绪，并让看门狗 1.5s 后补起（幂等、不切视图）
      aiState.engineReady = false;
      aiWatchEngineSchedule(1500);
    }
    aiRenderAll();
  });
  eproject.mimo.onLog((line) => {
    if (!line) return;
    try {
      console.log('[mimo]', line);
    } catch {
      /* ignore */
    }
  });
}



/**
 * 指针捕获拖动：按下时把指针捕获到 handle 上，之后所有 pointermove/up 都回到它。
 *
 * 为什么不能用 window 的 mousemove（老实现）：分隔条右边就是内嵌 VSCodium 的 <iframe>，
 * 指针一旦移到 iframe 的文档上，命中测试就把事件派发给那个文档，父窗口的 mousemove/mouseup
 * 一个都收不到 —— 实测右拖 260px 期间父窗口收到 move 事件 0 个，分隔条卡死；往左拖（指针
 * 一直在父文档的硬件区上）则正常，表现成「只能增大软件区域」。捕获后事件按元素派发，
 * 不再依赖命中测试，拖到 iframe 上、拖出窗口再松手都能收到 up。
 */
function bindPointerDrag(handle, { onStart, onMove, onEnd, canStart, cursor } = {}) {
  if (!handle || handle.dataset.pdrag === '1') return;
  handle.dataset.pdrag = '1';
  let pointerId = null;
  // 拖动期间盖一层透明「防误触板」（#drag-shield）：软件区里嵌着 VSCodium 的 iframe，
  // 指针一旦移到那个 iframe 的文档上，命中测试就把事件派给子文档 —— 父窗口收不到 move，
  // 分隔条当场卡死。盖上这一层后事件始终落在主文档里，window 上的监听就能一直接到。
  const shield = $('#drag-shield');
  const showShield = () => {
    if (!shield) return;
    shield.classList.remove('hidden');
    if (cursor) shield.style.cursor = cursor;
  };
  const hideShield = () => { if (shield) shield.classList.add('hidden'); };
  const onWinMove = (e) => {
    if (pointerId === null || e.pointerId !== pointerId) return;
    onMove?.(e);
  };
  const end = (e) => {
    if (pointerId === null) return;
    if (e && e.pointerId !== undefined && e.pointerId !== pointerId) return;
    const id = pointerId;
    pointerId = null;
    hideShield();
    if (cursor) document.body.style.cursor = '';
    try { if (handle.hasPointerCapture && handle.hasPointerCapture(id)) handle.releasePointerCapture(id); } catch { /* noop */ }
    window.removeEventListener('pointermove', onWinMove, true);
    window.removeEventListener('pointerup', end, true);
    window.removeEventListener('pointercancel', end, true);
    onEnd?.(e);
  };
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (canStart && !canStart(e)) return;
    pointerId = e.pointerId;
    try { handle.setPointerCapture(pointerId); } catch { /* noop */ }
    showShield();
    if (cursor) document.body.style.cursor = cursor;
    window.addEventListener('pointermove', onWinMove, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    onStart?.(e);
    e.preventDefault();
  });
  handle.addEventListener('lostpointercapture', (e) => end(e));
}

/* 项目侧栏宽度限制。
   2026-12-16 用户：「侧边栏的最小宽度，让搜索页的标签完全显示」——
   搜索页两行筛选（范围 + 项目/工程/文件；来源 + 硬件/软件/全部）在旧下限 192px 下最后
   一个 chip 右缘 242 超过行右缘 240（被 overflow:hidden 裁 2px，截图「全部」被切）。
   实测中文两行内容宽（含左右各 12px padding）= 206px；留 6px 余量 → 下限 212px，
   此时右侧余量 18px（> UI 要求的 10px）。英文标签更长（Range / Workspace / Hardware /
   Software）实测需要 257px，留余量取 264px；按当前界面语言切换下限。
   项目视图旧的 187px 下限仍满足（212 > 187）。 */
const SIDEBAR_W_MIN_ZH = 212;
const SIDEBAR_W_MIN_EN = 264;
const SIDEBAR_W_MAX = 480;
const SIDEBAR_W_DEFAULT = 280;

function sidebarMinWidth() {
  const lang = (window.EPI18N && typeof window.EPI18N.getLang === 'function') ? window.EPI18N.getLang() : 'zh';
  return lang === 'en' ? SIDEBAR_W_MIN_EN : SIDEBAR_W_MIN_ZH;
}

/** 界面语言切换后如果当前侧栏比新下限窄，把它抬到下限（否则英文搜索标签会又被裁掉）。 */
function ensureSidebarMinWidth() {
  const min = sidebarMinWidth();
  const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w')) || 0;
  if (cur > 0 && cur < min) document.documentElement.style.setProperty('--sidebar-w', min + 'px');
  try { refitProjectRowsSoon(); } catch { /* 启动早期还没有项目行 */ }
}

function setupSplitter() {
  // hardware | software splitter
  const split = $('#ws-split');
  const hw = $('#pane-hw');
  let dragStartPct = 50;
  // 2026-12-13 用户：拖到能收成单栏的阈值时先只把要消失的一栏变灰；松开左键才真正切单栏，
  // 拖回中间即取消（不再在 pointermove 里直接 applyLayout，避免“回不去”）。
  let dragCandidate = '';
  const clearDragPreview = () => {
    dragCandidate = '';
    split.classList.remove('drag-hw-only', 'drag-sw-only');
  };
  bindPointerDrag($('#splitter'), {
    cursor: 'col-resize',
    onStart: () => {
      clearDragPreview();
      dragStartPct = Math.min(70, Math.max(25, Number(state.hwPanePct) || 50));
    },
    onMove: (e) => {
      if (state.layoutMode !== 0) return;
      const rect = split.getBoundingClientRect();
      const x = e.clientX - rect.left;
      /* 用户 2026-12-13：不再要求拖到最边缘；任一栏缩到 1/3 宽度就进入候选态。
       * 往左到 1/3 = 候选隐藏硬件（单软件）；往右到 1/3 = 候选隐藏软件（单硬件）。
       * 松开鼠标才切单栏，期间拖回中间会清掉候选。 */
      const third = rect.width / 3;
      if (x <= third) {
        dragCandidate = 'sw';
        split.classList.add('drag-sw-only');
        split.classList.remove('drag-hw-only');
        hw.style.width = '33.333%';
        return;
      }
      if (x >= rect.width - third) {
        dragCandidate = 'hw';
        split.classList.add('drag-hw-only');
        split.classList.remove('drag-sw-only');
        hw.style.width = '66.667%';
        return;
      }
      clearDragPreview();
      const pct = Math.min(70, Math.max(25, (x / rect.width) * 100));
      hw.style.width = pct + '%';
      state.hwPanePct = pct;
      /* VSCodium iframe refits via CSS */
    },
    onEnd: (e) => {
      const cand = dragCandidate;
      const release = !!e && e.type === 'pointerup';
      clearDragPreview();
      if (!release) {
        // 指针取消/捕获丢失：恢复拖动前的宽度，不切布局
        if (cand) hw.style.width = Math.min(70, Math.max(25, dragStartPct)) + '%';
        return;
      }
      if (!cand) return;
      state.hwPanePct = dragStartPct;
      state.layoutMode = cand === 'sw' ? 2 : 1;
      applyLayout();
    },
  });
  // 双击分隔条恢复 50/50（双栏布局下）
  $('#splitter')?.addEventListener('dblclick', () => {
    if (state.layoutMode !== 0) return;
    clearDragPreview();
    state.hwPanePct = 50;
    hw.style.width = '50%';
  });

  // project sidebar | workspace splitter
  const sidebarSplitter = $('#sidebar-splitter');
  bindPointerDrag(sidebarSplitter, {
    cursor: 'col-resize',
    canStart: () => !$('#main-row').classList.contains('no-sidebar'),
    onMove: (e) => {
      const main = $('#main-row');
      const rect = main.getBoundingClientRect();
      const activityW = 48;
      // 功能区整块在右边时（#main-row.side-right）几何镜像：往左拖才是把面板栏拉宽
      const x = main.classList.contains('side-right')
        ? rect.right - e.clientX - activityW
        : e.clientX - rect.left - activityW;
      const minW = sidebarMinWidth();
      const w = Math.min(SIDEBAR_W_MAX, Math.max(minW, x));
      document.documentElement.style.setProperty('--sidebar-w', w + 'px');
      refitProjectRowsSoon();
      /* VSCodium iframe refits via CSS */
    },
  });
  sidebarSplitter.addEventListener('dblclick', () => {
    document.documentElement.style.setProperty('--sidebar-w', SIDEBAR_W_DEFAULT + 'px');
    refitProjectRowsSoon();
    /* VSCodium iframe refits via CSS */
  });
}

const PI_CHIP_GAP = 6;
/** 「+N」按钮的宽度预留（两位数字也放得下） */
const PI_MORE_RESERVE = 30;

/**
 * 项目行默认只占一行：一行放不下的标签收进「+N」按钮，点开才换行显示全部。
 * 为什么要折叠：多项目时行高必须一致，标签一多就会把行撑成两行、列表长短不齐。
 * 注意 chip 是 flex:0 0 auto（见 styles.css），量出来的宽度才是自然宽度。
 */
function fitProjectRow(el, p, moreBtn) {
  const sub = el.querySelector('.pi-sub');
  const tags = [...el.querySelectorAll('.pi-tags > .pi-tag')];
  const expanded = state.piTagExpand.has(p.id);
  sub.classList.toggle('expanded', expanded);
  if (expanded) {
    moreBtn.textContent = t('收起');
    moreBtn.title = t('收起标签');
    moreBtn.style.display = '';
    return;
  }
  if (!tags.length) {
    moreBtn.style.display = 'none';
    return;
  }
  const avail = sub.clientWidth;
  if (!avail) { // 视图不可见时量不到，先按全收起处理，切回来会重渲染
    tags.forEach((tg) => { tg.style.display = 'none'; });
    moreBtn.textContent = `+${tags.length}`;
    moreBtn.style.display = '';
    return;
  }
  const fixed = [...sub.children].filter((n) => n !== moreBtn && !n.classList.contains('pi-tags'));
  let used = fixed.reduce((a, n, i) => a + (i ? PI_CHIP_GAP : 0) + n.getBoundingClientRect().width, 0);
  let keep = 0;
  for (const tg of tags) {
    const w = tg.getBoundingClientRect().width;
    if (used + PI_CHIP_GAP + w + PI_CHIP_GAP + PI_MORE_RESERVE > avail) break;
    used += PI_CHIP_GAP + w;
    keep += 1;
  }
  tags.forEach((tg, i) => { tg.style.display = i < keep ? '' : 'none'; });
  const hidden = tags.length - keep;
  moreBtn.textContent = hidden ? `+${hidden}` : '';
  moreBtn.style.display = hidden ? '' : 'none';
  moreBtn.title = hidden ? t('展开全部标签') : '';
  if (hidden) moreBtn.setAttribute('aria-label', t('展开全部标签'));
}

/** 侧栏宽度变了（拖分割条 / 双击复位），「一行放得下几个标签」要重算。 */
let piRefitTimer = null;
function refitProjectRowsSoon() {
  clearTimeout(piRefitTimer);
  piRefitTimer = setTimeout(() => {
    if (state.view === 'projects') renderProjectList();
  }, 150);
}

/** VSCodium-like single titlebar: menus + command center + window controls. */
function setupTitlebar() {
  $('#btn-min')?.addEventListener('click', () => eproject.win.minimize());
  $('#btn-max')?.addEventListener('click', async () => {
    const maximized = await eproject.win.maximize();
    const btn = $('#btn-max');
    if (btn) btn.classList.toggle('maximized', !!maximized);
  });
  $('#btn-close')?.addEventListener('click', () => guardProjectEditSync(() => eproject.win.close()));
  eproject.win.onState?.((s) => {
    const btn = $('#btn-max');
    if (btn) btn.classList.toggle('maximized', !!s?.maximized);
  });

  const menus = {
    file: [
      { label: '新建项目', fn: () => openCreateForm() },
      // 用户 2026-09-29：「导出和导入台账的功能先删除」→ 菜单入口一并摘掉（按钮也已注释）。
      // 恢复：取消下面两行注释。
      // { label: '导入台账…', fn: () => $('#btn-import')?.click() },
      // { label: '导出台账…', fn: () => $('#btn-export')?.click() },
      { sep: true },
      { label: '关闭窗口', fn: () => guardProjectEditSync(() => eproject.win.close()) },
    ],
    edit: [
      { label: 'VSCodium 内保存 (Ctrl+S)', fn: () => saveActiveFile() },
      { label: '快速打开 (Ctrl+P)', fn: () => $('#command-center').click() },
      { sep: true },
      { label: '新建项目 (Ctrl+N)', fn: () => openCreateForm() },
    ],
    view: [
      { label: '工作区', fn: () => switchActivity('workspace') },
      { label: '项目', fn: () => switchActivity('projects') },
      { label: '扩展与编译', fn: () => switchActivity('tools') },
      { label: '串口终端', fn: () => switchActivity('logs') },
      { label: '设置', fn: () => switchActivity('settings') },
    ],
    go: [
      { label: '切换项目栏', fn: () => {
        if (state.view === 'workspace') switchActivity('workspace');
        else {
          switchActivity('workspace');
          switchActivity('workspace');
        }
      }},
      { label: '布局切换', fn: () => $('#btn-layout-toggle')?.click() },
    ],
    more: [
      { label: '内嵌 VSCodium IDE', fn: () => openVscodeWeb() },
      { sep: true },
      { label: '打开数据目录', fn: () => eproject.app.openUserData() },
    ],
  };

  const popup = $('#app-menu');
  let openKey = null;
  const closeMenu = () => {
    openKey = null;
    popup.classList.add('hidden');
    $$('.menu-btn').forEach((b) => b.classList.remove('open'));
  };
  const openMenu = (key, btn) => {
    if (openKey === key) return closeMenu();
    openKey = key;
    popup.innerHTML = '';
    for (const item of menus[key] || []) {
      if (item.sep) {
        const s = document.createElement('div');
        s.className = 'sep';
        popup.appendChild(s);
        continue;
      }
      const b = document.createElement('button');
      b.textContent = t(item.label);
      b.addEventListener('click', () => {
        closeMenu();
        item.fn?.();
      });
      popup.appendChild(b);
    }
    popup.classList.remove('hidden');
    $$('.menu-btn').forEach((x) => x.classList.toggle('open', x === btn));
    const rect = btn.getBoundingClientRect();
    popup.style.left = Math.max(0, rect.left) + 'px';
  };

  $$('.menu-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMenu(btn.dataset.menu, btn);
    });
  });
  document.addEventListener('click', () => closeMenu());
}

/** Open embedded VSCodium as the software workbench (always-on fusion path). */
async function openVscodeWeb() {
  await ensureVscodiumForActiveSw();
}

async function startVscodeWeb() {
  await ensureVscodiumForActiveSw();
}

async function stopVscodeWeb() {
  await stopVscodium();
}

function closeVscodeWeb() {
  toast(t('软件栏始终由 VSCodium 占据'), 'ok');
}


/* ================= 布局 & 快捷键 ================= */

/** 某个应用级快捷键当前配置（设置 → 快捷键），缺省回落内置默认。 */
function shortcutFor(name) {
  const defs = (eproject && eproject.shortcuts && eproject.shortcuts.defaults) || {};
  return (state.settings && state.settings.shortcuts && state.settings.shortcuts[name]) || defs[name] || '';
}

/** 当前配置的「切换布局」组合键。 */
function layoutShortcut() {
  return shortcutFor('layout');
}

/** KeyboardEvent → `Ctrl+Alt+L`（与 lib/shortcuts.js 的 comboFromInput 保持同一格式）。 */
function comboFromKeyEvent(e) {
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  const code = e.code || e.key || '';
  let key = '';
  if (/^(Control|Shift|Alt|Meta)(Left|Right)?$/.test(code)) return ''; // 只按了修饰键 → 继续等
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (code.length === 1) key = code.toUpperCase();
  else if (code) key = code;
  if (!key || !parts.length) return '';
  return [...parts, key].join('+');
}

/** 按 state.layoutMode 应用布局类，并把按钮文案刷成「当前布局」（双栏 / 仅硬件 / 仅软件）。 */
function applyLayout() {
  const split = $('#ws-split');
  if (!split) return;
  const noSw = !hasActiveSoftwareProject();
  // 硬件区在独立窗口时，主工作区固定「软件」布局，布局按钮不可切（用户 2026-12-12）
  if (paneDetached('hw') && !noSw) state.layoutMode = 2;
  const effectiveHwOnly = noSw || state.layoutMode === 1;
  const wasHwOnly = effectiveHwOnly;
  split.classList.remove('layout-hw-only', 'layout-sw-only');
  // 用户 2026-09-29：换布局（双栏 / 仅硬件 / 仅软件）时顺手退出「页内全屏」状态，
  // 否则会出现「隐藏的那一栏还留着 pane-max」这种卡住的状态。
  split.classList.remove('pane-max-hw', 'pane-max-sw');
  document.body.classList.remove('pane-max-chrome');   // 外框收起（顶栏/工程栏/导航栏）也一起退出
  syncPaneMaxButtons();
  let label = t('双栏');
  if (noSw) {
    // 当前项目没有软件工程：软件区整栏收起，硬件区占满（不显示空工作台）
    split.classList.add('layout-hw-only');
    label = t('硬件');
  } else if (state.layoutMode === 1) {
    split.classList.add('layout-hw-only');
    label = t('硬件');
  } else if (state.layoutMode === 2) {
    split.classList.add('layout-sw-only');
    label = t('软件');
  }
  // 回到双栏时恢复上一次双栏的宽度（拖到边界收单栏时不会把 25/70 之外的宽度记进去）
  if (state.layoutMode === 0 && !noSw) {
    const hwPane = $('#pane-hw');
    const pct = Math.min(70, Math.max(25, Number(state.hwPanePct) || 50));
    if (hwPane) hwPane.style.width = pct + '%';
  }
  const btn = $('#btn-layout-toggle');
  if (btn) {
    btn.textContent = label;
    btn.disabled = paneDetached('hw') || noSw;
    const sc = layoutShortcut();
    btn.title = noSw
      ? t('当前项目没有软件工程')
      : paneDetached('hw')
        ? t('硬件区已发送到独立窗口')
        : (sc ? t('切换布局 · {key}', { key: sc }) : t('切换布局'));
  }
  // 双栏预览：只在「仅硬件」布局可用。离开该布局 → 关掉 PCB 那一栏、只留原理图
  // （用户 2026-09-29 原话：「点击切换到两栏则至保留原理图的显示，关闭PCB」）
  if (state.hwSplit && !wasHwOnly) closeHwSplitKeepSheet();
  syncHwSplitHeads();
  // 布局/双栏/独立窗口切换后重排预览按钮，避免沿用上一状态的 slot 造成叠位。
  for (const host of [$('#hw-preview'), $('#hw-preview-2')]) {
    if (host && host.querySelector('.zoom-inner > svg')) {
      try { hwPaneButtons(host); } catch { /* ignore */ }
    }
  }
  reportShortcutZones();
}

/** 顶部布局按钮：双栏 → 硬件 → 双栏 → 软件 → 双栏 …（按钮点击与快捷键共用；切换类不弹提示）。 */
function cycleLayout() {
  // 没有软件工程时软件区已收起，布局固定为仅硬件，不允许切走
  if (!hasActiveSoftwareProject()) return;
  // 硬件区发送到独立窗口时固定「软件」，不允许切回双栏/硬件；关闭独立窗口后再恢复
  if (paneDetached('hw')) return;
  // state.layoutMode 被分隔条拖动等外部路径改过时，先把循环下标对齐到当前布局，
  // 否则会出现点一下没反应（例如拖到「硬件」后循环还停在「双栏」）。
  const seq = [0, 1, 0, 2];
  if (seq[state.layoutCycleIdx] !== state.layoutMode) {
    const cur = seq.indexOf(state.layoutMode);
    state.layoutCycleIdx = cur >= 0 ? cur : 0;
  }
  state.layoutCycleIdx = (state.layoutCycleIdx + 1) % seq.length;
  state.layoutMode = seq[state.layoutCycleIdx];
  applyLayout();
}

/**
 * 顶部「全屏」：隐藏 EProject 外框（标题栏/菜单、最左活动栏、侧栏、AI 栏），
 * 保留工作区顶部工程栏（硬件/软件选择、双栏/全屏）——用户 2026-12-12 的图二效果；
 * 不是 Electron 窗口全屏。再点恢复。
 */
function syncFullscreenUi(on) {
  state.wsFullscreen = !!on;
  document.body.classList.toggle('ws-chrome-fullscreen', state.wsFullscreen);
  const btn = $('#btn-ws-fullscreen');
  if (btn) {
    btn.textContent = state.wsFullscreen ? t('退出全屏') : t('全屏');
    btn.title = state.wsFullscreen ? t('退出全屏') : t('全屏');
    btn.classList.toggle('on', state.wsFullscreen);
  }
  if (state.wsFullscreen) {
    requestAnimationFrame(() => {
      for (const host of [$('#hw-preview'), $('#hw-preview-2')]) {
        if (host && host._zoom && !host._zoom.touched) fitPreviewContain(host);
      }
    });
  }
}
function toggleFullscreen() {
  syncFullscreenUi(!state.wsFullscreen);
}

/**
 * 最左导航栏收起 / 展开（用户 2026-10-26：「让最左侧导航栏也能，收起。展开方式和工程切换栏一样」）。
 * 展开交互照抄顶部栏：收起后左缘留 10px 热区，鼠标移上去出 ▸ 小药丸（跟着鼠标上下走），点它展开；
 * 状态落库 settings.navCollapsed，重启后保持。toast 文案与顶部栏同款式（导航栏已收起 / 已展开）。
 */
async function setNavCollapsed(v, { persist = true, toastIt = false } = {}) {
  state.navCollapsed = !!v;
  document.body.classList.toggle('nav-collapsed', state.navCollapsed);
  const pill = $('#btn-nav-expand');
  if (pill) pill.title = t('展开导航栏');
  if (persist && eproject.store?.setSettings) {
    try {
      state.settings = await eproject.store.setSettings({ navCollapsed: state.navCollapsed });
    } catch (err) {
      toast(t('保存失败：{msg}', { msg: String((err && err.message) || err) }), 'err');
    }
  }
  if (toastIt) toast(state.navCollapsed ? t('导航栏已收起') : t('导航栏已展开'), 'ok');
  // 收起/展开导航栏会隐藏/显示 AI 面板 → 「已打开」占位跟着变（2026-11-26）
  aiResyncHolds();
  if (!state.navCollapsed) { aiResolveHeldConflict('left'); aiResolveHeldConflict('right'); }
}

/** 当前鼠标/指针所在区域：neutral（工具栏/侧栏/其他）/ hw / sw。 */
function shortcutZoneAt(x, y) {
  try {
    const el = document.elementFromPoint(x, y);
    if (el && el.closest && el.closest('#pane-hw')) return 'hw';
    if (el && el.closest && el.closest('#pane-sw')) return 'sw';
  } catch { /* ignore */ }
  return 'neutral';
}
/** 用屏幕坐标判 zone（iframe keydown 里带的是 screenX/screenY，父文档拿不到 mousemove）。 */
function shortcutZoneAtScreen(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const hw = document.querySelector('#pane-hw');
  const sw = document.querySelector('#pane-sw');
  const ox = Number(window.screenX) || 0;
  const oy = Number(window.screenY) || 0;
  const inside = (el) => {
    if (!el) return false;
    const b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && x >= ox + b.x && x <= ox + b.x + b.width && y >= oy + b.y && y <= oy + b.y + b.height;
  };
  if (inside(hw)) return 'hw';
  if (inside(sw)) return 'sw';
  return 'neutral';
}
function updateShortcutZone(e) {
  if (!e) return;
  if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
    state.pointerZone = shortcutZoneAt(e.clientX, e.clientY);
  }
}
window.addEventListener('mousemove', updateShortcutZone, true);
window.addEventListener('mouseleave', () => { state.pointerZone = 'neutral'; }, true);
for (const id of ['#pane-hw', '#pane-sw']) {
  const pane = document.querySelector(id);
  if (!pane) continue;
  pane.addEventListener('mouseenter', () => { state.pointerZone = id === '#pane-hw' ? 'hw' : 'sw'; }, true);
  pane.addEventListener('mouseleave', () => { state.pointerZone = 'neutral'; }, true);
}

/** 把两栏 client rect 上报主进程，让主进程用真实光标位置判断 zone（iframe 上也能判）。 */
let shortcutZoneTimer = null;
function reportShortcutZones() {
  if (shortcutZoneTimer) return;
  shortcutZoneTimer = setTimeout(() => {
    shortcutZoneTimer = null;
    try {
      const rect = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return b.width > 0 && b.height > 0 ? { x: b.x, y: b.y, w: b.width, h: b.height } : null;
      };
      if (eproject.shortcuts && eproject.shortcuts.setZones) {
        eproject.shortcuts.setZones({ hw: rect('#pane-hw'), sw: rect('#pane-sw') }).catch(() => {});
      }
    } catch { /* ignore */ }
  }, 40);
}
window.addEventListener('resize', reportShortcutZones);
if (typeof ResizeObserver !== 'undefined') {
  try {
    const ro = new ResizeObserver(reportShortcutZones);
    for (const id of ['#pane-hw', '#pane-sw']) {
      const el = document.querySelector(id);
      if (el) ro.observe(el);
    }
  } catch { /* ignore */ }
}
reportShortcutZones();

/** 硬件区布局快捷键的切换方式：toggle = PCB ↔ 原理图；cycle = 按顺序逐张原理图再 PCB。 */
function hwLayoutShortcutMode() {
  return state.settings && state.settings.hwLayoutShortcutMode === 'cycle' ? 'cycle' : 'toggle';
}

/** 快捷键循环硬件图纸：
 *  - toggle（默认）：原理图 ↔ PCB 互相切换；
 *  - cycle：按顺序 原理图1 → 2 → … → 最后一张 → PCB1 → … → 最后一张 PCB → 原理图1。
 */
async function cycleHwDocShortcut() {
  const h = getActiveHw();
  if (!h) return;
  const sheets = h.sheets || [];
  const pcbs = h.pcbs || [];
  const cur = state.activeHw;
  if (hwLayoutShortcutMode() === 'cycle') {
    const seq = [
      ...sheets.map((doc) => ({ kind: 'sheet', doc })),
      ...pcbs.map((doc) => ({ kind: 'pcb', doc })),
    ];
    if (!seq.length) return;
    let idx = cur ? seq.findIndex((x) => x.kind === cur.kind && x.doc.file === cur.file) : -1;
    const next = seq[(idx + 1) % seq.length];
    if (next) await selectHwDoc(next.kind, next.doc);
    return;
  }
  if (cur && cur.kind === 'sheet' && pcbs.length) {
    const target = (state.hwLastPcb && pcbs.find((p) => p.file === state.hwLastPcb.file)) || pcbs[0];
    if (target) await selectHwDoc('pcb', target);
    return;
  }
  if (cur && cur.kind === 'pcb' && sheets.length) {
    const target = (state.hwLastSheet && sheets.find((s) => s.file === state.hwLastSheet.file)) || sheets[0];
    if (target) await selectHwDoc('sheet', target);
    return;
  }
  const first = sheets[0] || pcbs[0];
  if (first) await selectHwDoc(sheets.includes(first) ? 'sheet' : 'pcb', first);
}

/** 应用级快捷键的统一分发（主进程 onFire 与渲染层 keydown 回落共用）。 */
let lastLayoutShortcutAt = 0;
function fireShortcut(name, zoneOverride) {
  if (name !== 'layout' && name !== 'fullscreen') return;
  const zone = ['hw', 'sw', 'neutral'].includes(zoneOverride) ? zoneOverride : (state.pointerZone || 'neutral');
  // 用户 2026-12-14：软件区域不响应布局/全屏；硬件区域里布局快捷键改为原理图↔PCB。
  if (zone === 'sw') return;
  if (name === 'layout') {
    if (zone === 'hw') {
      cycleHwDocShortcut().catch(() => {});
      return;
    }
    const now = Date.now();
    // globalShortcut / iframe key bridge / before-input 可能在同一拍各来一次；按 120ms 去重。
    if (now - lastLayoutShortcutAt < 120) return;
    lastLayoutShortcutAt = now;
    cycleLayout();
    return;
  }
  toggleFullscreen();
}

/** 鼠标侧键 → Mouse4 / Mouse5；设置里配置了对应值才触发，主进程 app-command 与渲染层 mousedown 共用。 */
let lastMouseFire = { combo: '', at: 0 };
function maybeFireMouseShortcut(button, zoneOverride) {
  const combo = typeof button === 'number'
    ? (button === 3 ? 'Mouse4' : button === 4 ? 'Mouse5' : '')
    : String(button || '');
  if (!/^Mouse[45]$/.test(combo)) return;
  // 设置页正在录制（或焦点在快捷键输入框里）时，侧键只用于录入，不触发应用快捷键
  const ae = document.activeElement;
  if (ae && /^set-sc-/.test(ae.id || '')) return;
  const now = Date.now();
  if (lastMouseFire.combo === combo && now - lastMouseFire.at < 250) return; // 主进程与 mousedown 双路径去重
  lastMouseFire = { combo, at: now };
  const hit = ((eproject.shortcuts && eproject.shortcuts.actions) || [])
    .find((a) => shortcutFor(a.name) === combo);
  if (hit) {
    fireShortcut(hit.name, zoneOverride);
    return;
  }
  // 有些鼠标驱动会把侧键的前进/后退方向报反（配置 Mouse5 却收到 Mouse4）。
  // 当前只有一个鼠标动作时，允许另一侧作为兜底，避免「设置了却完全没反应」。
  const alt = combo === 'Mouse4' ? 'Mouse5' : 'Mouse4';
  const mouseActions = ((eproject.shortcuts && eproject.shortcuts.actions) || [])
    .filter((a) => /^Mouse[45]$/.test(shortcutFor(a.name)));
  if (mouseActions.length === 1 && shortcutFor(mouseActions[0].name) === alt) {
    fireShortcut(mouseActions[0].name, zoneOverride);
  }
}
// 侧键在渲染层的兜底：拦住浏览器默认后退/前进，再按配置触发
window.addEventListener('mousedown', (e) => {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault();
  const t = e.target;
  if (t && /^set-sc-/.test(t.id || '')) return; // 输入框自己录 Mouse4 / Mouse5
  maybeFireMouseShortcut(e.button, state.pointerZone);
}, true);
window.addEventListener('auxclick', (e) => {
  if (e.button === 3 || e.button === 4) e.preventDefault();
}, true);

/** 设置 → 快捷键：按主进程给的条目表（lib/shortcuts.js ACTIONS）生成输入行。 */
function renderShortcutRows() {
  const wrap = $('#sc-rows');
  if (!wrap) return;
  wrap.textContent = '';
  const actions = (eproject.shortcuts && eproject.shortcuts.actions) || [];
  for (const a of actions) {
    const label = document.createElement('label');
    label.className = 'span2';
    label.appendChild(document.createTextNode(t(a.label)));
    const input = document.createElement('input');
    input.id = `set-sc-${a.name}`;
    input.className = 'mono';
    input.readOnly = true;
    input.placeholder = t('点击后按下组合键');
    label.appendChild(input);
    wrap.appendChild(label);
  }
}

/** 单个快捷键输入框的录制逻辑（draft 只在「保存」时落库）；Delete 恢复该项默认。 */
function bindShortcutRow(name) {
  const input = $(`#set-sc-${name}`);
  if (!input) return;
  const draft = () => state.shortcutDraft || (state.shortcutDraft = {});
  input.addEventListener('focus', () => {
    input.classList.add('recording');
    input.value = t('按下组合键…');
  });
  input.addEventListener('blur', () => {
    input.classList.remove('recording');
    syncShortcutInputs();
  });
  input.addEventListener('keydown', (e) => {
    // 录制期间吞掉按键：别触发全局快捷键（否则 Ctrl+Alt+L 会顺手切布局）
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') {
      input.blur();
      return;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      draft()[name] = '';
      input.value = '';
      syncShortcutInputs();
      return;
    }
    const combo = comboFromKeyEvent(e);
    if (!combo) return; // 只按了修饰键 → 继续等
    const norm = eproject.shortcuts.normalize(combo);
    if (!eproject.shortcuts.isValid(norm)) {
      toast(t('快捷键必须包含 Ctrl / Alt / Meta'), 'err');
      return;
    }
    draft()[name] = norm;
    input.value = norm; // 直接回显：blur 事件的时序不保证 syncShortcutInputs 能覆盖到
    input.blur();
  });
  // 鼠标侧键：button 3 = Mouse4（后退键），button 4 = Mouse5（前进键），可单独当快捷键
  input.addEventListener('mousedown', (e) => {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    e.stopPropagation();
    const combo = e.button === 3 ? 'Mouse4' : 'Mouse5';
    draft()[name] = combo;
    input.value = combo;
    input.blur();
  });
}

/** 给所有条目行绑上录制逻辑（行由 renderShortcutRows 生成）。 */
function bindShortcutInput() {
  const actions = (eproject.shortcuts && eproject.shortcuts.actions) || [];
  for (const a of actions) bindShortcutRow(a.name);
}

/** 语言切换后：标签要换语言，整块重建并重新绑定。 */
function rebuildShortcutRows() {
  renderShortcutRows();
  bindShortcutInput();
  syncShortcutInputs();
}

/** 把 draft / 配置刷到设置页的快捷键输入框与「内置固定键」说明。 */
function syncShortcutInputs() {
  const actions = (eproject.shortcuts && eproject.shortcuts.actions) || [];
  for (const a of actions) {
    const input = $(`#set-sc-${a.name}`);
    if (input && document.activeElement !== input) {
      // 注意：清空后的 draft 是空字符串，不能再用 `draft[a] || shortcutFor()`，
      // 否则空值会回落到旧配置，点「清空」看起来像没生效。
      const draft = state.shortcutDraft || {};
      input.value = Object.prototype.hasOwnProperty.call(draft, a.name)
        ? String(draft[a.name] || '')
        : shortcutFor(a.name);
    }
  }
  const builtin = $('#sc-builtin');
  if (builtin) {
    const list = ((eproject.shortcuts && eproject.shortcuts.builtin) || [])
      .map((b) => `${b.combo} ${t(b.label)}`)
      .join(' · ');
    builtin.textContent = list ? t('内置固定键：{list}', { list }) : '';
  }
}

/* ================= wiring ================= */

function wire() {
  const NAV_DBLCLICK_VIEWS = new Set(['workspace', 'ai', 'search', 'projects', 'logs', 'debug']);
  $$('.activity-btn').forEach((btn) => {
    if (!btn.dataset.view) return;
    btn.addEventListener('click', () => switchActivity(btn.dataset.view));
    /* 用户 2026-12-12：删掉「收起」按钮；当已经处于某个视图时，双击对应图标收起导航栏。
     * 用 pointerdown 记下「双击的第一下之前是不是 active」——避免把「双击另一个图标切视图」
     * 误当成收起（第一下切换后第二下再判断会误判）。 */
    if (NAV_DBLCLICK_VIEWS.has(btn.dataset.view)) {
      let lastDownAt = 0;
      let activeAtFirstDown = false;
      btn.addEventListener('pointerdown', () => {
        const now = Date.now();
        if (now - lastDownAt > 500) activeAtFirstDown = btn.classList.contains('active');
        lastDownAt = now;
      });
      btn.addEventListener('dblclick', () => {
        if (activeAtFirstDown && !state.navCollapsed) setNavCollapsed(true);
      });
    }
  });
  wireAi();

  $('#btn-new-project').addEventListener('click', openCreateForm);
  // 标签编辑器：「+ 添加」追加一个空格子并聚焦
  $('#btn-tag-add').addEventListener('click', () => addTagChip('').focus());
  $('#btn-edit-project').addEventListener('click', () => {
    const p = getSelected();
    if (p) openEditForm(p);
  });
  $('#btn-cancel-form').addEventListener('click', () => {
    discardProjectEdit();
  });
  $('#project-form').addEventListener('submit', saveForm);
  $('#btn-delete-project').addEventListener('click', async () => {
    const p = getSelected();
    if (!p) return;
    if (!(await uiConfirm(t('删除「{name}」的台账记录？不影响本地文件。', { name: p.name })))) return;
    await eproject.projectLocks.release(p.id).catch(() => {});
    await eproject.store.deleteProject(p.id);
    state.selectedId = null;
    // 用户 2026-12-18：从项目管理删掉工程 → 软件/硬件立即退出该工程，下拉/列表/预览/工作台页全部清干净
    state.activeSwId = null;
    state.activeHwId = null;
    state.activeHw = null;
    state.hwSlot = { sheet: null, pcb: null };
    hwSvgCache.clear();
    hwMetaCache.clear();
    await reloadProjects();
    // 清掉已删项目的上次页面记录（lastPages）与 lastProjectId
    const pages = { ...(state.settings?.lastPages || {}) };
    const patch = {};
    if (pages[p.id]) {
      delete pages[p.id];
      patch.lastPages = pages;
    }
    if (state.settings?.lastProjectId === p.id) patch.lastProjectId = '';
    if (Object.keys(patch).length) {
      await eproject.store.setSettings(patch).then((s) => { if (s) state.settings = s; }).catch(() => {});
    }
    renderWorkspaceChrome();
    clearHwPreviews();
    await ensureVscodiumForActiveSw().catch(() => {});
    showView('projects');
    renderProjectCard();
    toast(t('已删除'), 'ok');
  });
  $('#btn-goto-workspace').addEventListener('click', () => switchActivity('workspace'));

  /* ---- 用户 2026-09-29 第 8 条：添加硬件工程直接弹选择框；两个「浏览」改成在资源管理器里打开文件夹 ---- */
  const pickKicadPro = () => eproject.dialog.pickFile({
    title: t('选择 KiCad 工程文件'),
    filters: [{ name: 'KiCad', extensions: ['kicad_pro', 'pro'] }],
  });
  /** 把选中的 .kicad_pro 落到某条硬件工程上（路径 + 目录 + 名字 + 扫描图纸/PCB）。
   *  用户 2026-09-29：名字不再取 KiCad 工程里的标题（那是「water monitor top module」这种），
   *  改成按文件目录的最下级命名 —— D:\Projects\BoardA\board_demo.kicad_pro → BoardA。 */
  const applyKicadFile = async (h, f) => {
    h.projectFile = f;
    h.rootDir = dirname(f);
    h.name = folderLeaf(dirname(f), basename(f).replace(/\.[^.]+$/, ''));
    const info = await eproject.kicad.inspectProject(f);
    if (info.ok) {
      h.sheets = info.sheets || [];
      h.pcbs = info.pcbs || [];
      const form = $('#project-form');
      // 台账「项目名称」也只空着才填，同样用目录最下级
      if (form && !form.name.value) form.name.value = folderLeaf(dirname(f), info.baseName || '');
    }
    return h;
  };
  /** 「打开目录」：在文件资源管理器里打开该路径所在文件夹；路径为空时才退回原来的选择框。 */
  const openDirInExplorer = async (rawPath, fallback) => {
    const p = (rawPath || '').trim();
    if (!p) return fallback();
    const dir = dirname(p) || p;
    const r = await eproject.launch.openPath(dir);
    if (r && r.ok === false) toast(r.message || t('打开失败'), 'err');
  };
  /** 重复时：选中已有那条并闪一下（用户要求不弹提示）。 */
  const flashHwRow = (idx) => {
    state.editHwIndex = idx;
    state.hwRenaming = null;
    renderEditLists();
    flashRow('#edit-hardware', idx);
  };
  $('#btn-edit-add-hw').addEventListener('click', async () => {
    const f = await pickKicadPro();
    if (!f) return;
    // 用户 2026-09-29：同路径不许重复添加 —— 已在列表里就选中并闪一下
    const dup = findHwByPath(state.editHardware, f, dirname(f));
    if (dup >= 0) return flashHwRow(dup);
    const h = { id: uid('hw'), name: '', projectFile: '', rootDir: '', sheets: [], pcbs: [] };
    await applyKicadFile(h, f);
    const keep = captureScroll();
    state.editHardware.push(h);
    state.editHwIndex = state.editHardware.length - 1;
    state.hwRenaming = null;
    renderEditLists();
    restoreScroll(keep);
  });
  $('#btn-pick-kicad-pro').addEventListener('click', () => openDirInExplorer(
    $('#in-kicad-pro').value || $('#in-kicad-root').value,
    async () => {
      const f = await pickKicadPro();
      if (!f) return;
      const other = state.editHardware.findIndex((x, i) => i !== state.editHwIndex && samePath(x.projectFile, f));
      if (other >= 0) return flashHwRow(other);   // 这个工程文件已经挂在别的条目上
      const keep = captureScroll();
      await applyKicadFile(ensureEditHw(), f);
      renderEditLists();
      restoreScroll(keep);
    }));
  $('#btn-pick-kicad-root').addEventListener('click', () => openDirInExplorer(
    $('#in-kicad-root').value,
    async () => {
      const d = await eproject.dialog.pickDir({ title: t('文件目录') });
      if (!d) return;
      const h = ensureEditHw();
      h.rootDir = d;
      if (!h.name || h.name === folderLeaf(dirname(h.projectFile || ''), '')) h.name = folderLeaf(d, h.name);
      const keep = captureScroll();
      renderEditLists();
      restoreScroll(keep);
    }));
  // 「当前工程」两个输入框手改也要落到选中的硬件工程上
  const kicadProInput = $('#in-kicad-pro');
  const kicadRootInput = $('#in-kicad-root');
  const bindHwInput = (el, field) => {
    el.addEventListener('input', () => {
      if (!state.editHardware.length) {
        const fresh = { name: '', projectFile: '', rootDir: '', sheets: [], pcbs: [] };
        fresh[field] = el.value;
        state.editHardware.push(fresh);
        state.editHwIndex = 0;
        renderHwListRows();
      } else {
        editHw()[field] = el.value;
      }
    });
  };
  bindHwInput(kicadProInput, 'projectFile');
  bindHwInput(kicadRootInput, 'rootDir');

  /** 第 4 条：「扫描全部图纸」→「刷新列表」，就地重扫当前文件目录；还没目录时才弹选目录框。
   *  重扫实现是顶层的 `applyScanDir()`（和「扫描完成」共用一份，自动名会跟着目录走）。 */
  async function refreshKicadList() {
    const h = ensureEditHw();
    const dir = h.rootDir || (h.projectFile ? dirname(h.projectFile) : '');
    if (!dir) return scanKicadIntoForm();
    const r = await applyScanDir(h, dir);
    if (!r.ok) return toast(r.message || t('刷新失败'), 'err');
    toast(t('已刷新：SCH {s} / PCB {p}', { s: r.sheets, p: r.pcbs }), 'ok');
  }
  $('#btn-scan-kicad').addEventListener('click', refreshKicadList);
  $('#btn-edit-add-sheet').addEventListener('click', async () => {
    const h = ensureEditHw();
    const f = await eproject.dialog.pickFile({
      filters: [{ name: t('原理图'), extensions: ['kicad_sch', 'sch'] }],
    });
    if (f) {
      const dup = (h.sheets || []).findIndex((x) => samePath(x.file, f));
      if (dup >= 0) return flashRow('#edit-sheets', dup);   // 同一张图纸只列一次
      const keep = captureScroll();
      h.sheets = h.sheets || [];
      h.sheets.push({ id: uid('sheet'), name: basename(f).replace(/\.[^.]+$/, ''), file: f });
      renderEditLists();
      restoreScroll(keep);
    }
  });
  $('#btn-edit-add-pcb').addEventListener('click', async () => {
    const h = ensureEditHw();
    const f = await eproject.dialog.pickFile({
      filters: [{ name: 'PCB', extensions: ['kicad_pcb'] }],
    });
    if (f) {
      const dup = (h.pcbs || []).findIndex((x) => samePath(x.file, f));
      if (dup >= 0) return flashRow('#edit-pcbs', dup);   // 同一块 PCB 只列一次
      const keep = captureScroll();
      h.pcbs = h.pcbs || [];
      h.pcbs.push({ id: uid('pcb'), name: basename(f).replace(/\.[^.]+$/, ''), file: f });
      renderEditLists();
      restoreScroll(keep);
    }
  });
  /** 用户 2026-09-29：添加软件工程 = 选文件夹 → 名字用文件夹名；同目录不重复添加（闪一下已有的那行）。 */
  $('#btn-edit-add-sw').addEventListener('click', async () => {
    const dir = await eproject.dialog.pickDir({ title: t('选择软件工程目录') });
    if (!dir) return;
    const dup = findSwByRoot(state.editSoftware, dir);
    if (dup >= 0) return flashRow('#edit-software', dup);
    const keep = captureScroll();
    state.editSoftware.push({
      id: uid('sw'),
      name: folderLeaf(dir, basename(dir)),
      rootDir: dir,
      version: '',
      ide: '',
      extensions: [],
    });
    renderEditLists();
    restoreScroll(keep);
  });

  $('#btn-add-sheet').addEventListener('click', () => addHwDoc('sheet'));
  $('#btn-add-pcb').addEventListener('click', () => addHwDoc('pcb'));
  // 双栏预览（V5.1）：一边原理图、一边 PCB；仅「仅硬件」布局可用
  $('#btn-hw-split')?.addEventListener('click', () => toggleHwSplit());
  syncHwSplitHeads();
  // 区域独立窗口：全屏改为顶部全局「全屏」；发送第二屏幕只给硬件（预览按钮）；关窗自动收回
  // 独立窗口被直接关掉（点它的 × 或用系统快捷键）→ 本地那一栏自动恢复
  eproject.pane?.onClosed?.((kind) => reclaimPane(kind === 'sw' ? 'sw' : 'hw'));
  // 独立窗口里的点击/勾选 → 回到这里执行（发送到第二屏幕后功能不缩水）
  eproject.pane?.onAction?.((payload) => {
    const kind = payload && payload.kind === 'sw' ? 'sw' : 'hw';
    handlePaneAction(kind, (payload && payload.action) || {});
  });
  // 渲染层重载后（比如按 F5）：硬件区/软件区可能还在独立窗口里，UI 要跟着还原
  (async () => {
    try {
      const st = await eproject.pane.state();
      state.detached = { hw: !!st.hw, sw: !!st.sw };
      if (st.hw || st.sw) {
        applyDetachedUi();
        if (st.hw) pushPaneContent('hw');
        if (st.sw) pushPaneContent('sw');
      }
    } catch {
      /* 老版本/异常都不影响主流程 */
    }
  })();
  // PCB 图层开关（V5.1）：全选 / 仅铜层 / 恢复默认；勾选走 renderHwLayerList 的 change
  $('#btn-hw-layers-all')?.addEventListener('click', () => {
    if (hwLayerState.layers.length) setHwLayerVisible(hwLayerState.layers.map((l) => l.name));
  });
  $('#btn-hw-layers-cu')?.addEventListener('click', () => {
    setHwLayerVisible(hwLayerState.layers.filter((l) => l.group === 'copper').map((l) => l.name));
  });
  $('#btn-hw-layers-reset')?.addEventListener('click', () => {
    setHwLayerVisible(hwLayerState.defaults.slice());
  });
  // 渐隐与浮窗位置跟着窗口尺寸走（2026-11-29 ②④）
  window.addEventListener('resize', () => {
    hwFadesRefresh($('#hw-side-scroll'));
    hwFadesRefresh($('#hw-layers-list'));
    const flt = $('#hw-layers-float');
    if (flt && !flt.classList.contains('hidden')) {
      const btn = document.querySelector('.hw-layerbtn.on');
      if (btn) hwLayersFloatOpen(btn); // 重新贴到按钮下
    }
  });
  $('#btn-add-sw').addEventListener('click', addSoftwareProject);
  $('#btn-new-sw-project')?.addEventListener('click', newBlankSoftwareProject);
  $('#btn-add-hw').addEventListener('click', addHardwareProject);
  $('#btn-hw-modal-close').addEventListener('click', closeHwProjectModal);
  $('#btn-hw-modal-close2').addEventListener('click', closeHwProjectModal);
  $('#hw-modal').addEventListener('click', (e) => {
    if (e.target.id === 'hw-modal') closeHwProjectModal();
  });
  // layout toggle: both → hw only → sw only（按钮显示「当前布局」，快捷键见 设置 → 快捷键）
  applyLayoutBtnLabel = applyLayout;
  $('#btn-layout-toggle').addEventListener('click', () => cycleLayout());
  // 用户 2026-12-12：全局「全屏」替换原「收起顶栏 / 收起」——隐藏 EProject 外框（图二效果）
  $('#btn-ws-fullscreen')?.addEventListener('click', () => toggleFullscreen());
  // 切换工程后下拉框里的完整名会变，tooltip 跟着刷新（微条里名字是裁切的）
  for (const id of ['#hw-select', '#sw-select']) {
    $(id)?.addEventListener('change', (e) => syncSelectTitle(e.target));
  }
  // 最左导航栏展开（收起改由「双击当前视图图标」，用户 2026-12-12）
  const navHint = $('#nav-hint');
  const navPill = $('#btn-nav-expand');
  navHint?.addEventListener('mousemove', (ev) => {
    if (!state.navCollapsed || !navPill) return;
    const r = navHint.getBoundingClientRect();
    const h = navPill.offsetHeight || 64;
    const y = Math.max(0, Math.min(Math.max(0, r.height - h), ev.clientY - r.top - h / 2));
    navPill.style.top = `${Math.round(y)}px`;
  });
  navPill?.addEventListener('click', () => setNavCollapsed(false));
  // 主进程拦到的快捷键（焦点在 VSCodium iframe 里时也生效）
  // 工作台状态推送（主进程在变化时主动推，不用轮询）——底部状态栏已在 2026-09-25 移除，
  // 这里只留下其它功能要用的字段（ok / activeFile）
  eproject.vscodium?.onState?.((st) => {
    const wb = (st && st.workbench) || null;
    bridgeState = {
      ...bridgeState, at: Date.now(),
      ok: Boolean(st && st.ok),
      activeFile: (wb && wb.activeFile) || '',
    };
  });
  eproject.shortcuts?.onFire?.((payload) => {
    if (payload?.name) fireShortcut(payload.name, payload.zone);
  });
  // 主进程 app-command 捕获的鼠标侧键（焦点在 VSCodium iframe 里也生效）
  eproject.shortcuts?.onMouse?.((payload) => {
    if (payload?.button) maybeFireMouseShortcut(payload.button, payload.zone);
  });

  $('#sw-select').addEventListener('change', async (e) => {
    state.activeSwId = e.target.value;
    saveProjectSelection({ swId: state.activeSwId || '', hwId: state.activeHwId || '' });
    await loadFileTree();
    // 切换软件工程后必须把内嵌工作台也指向新目录，
    // 否则软件区还停在上一个工程（工作台与工程"没链接上"的观感来源之一）
    await ensureVscodiumForActiveSw();
  });

  $('#hw-select').addEventListener('change', async (e) => {
    state.activeHwId = e.target.value;
    state.activeHw = null;
    const h = getActiveHw();
    renderHwLists();
    // 切到另一个硬件工程：恢复这个硬件工程上次打开的图纸（没有就用第一份）
    const rem = (state.settings?.lastPages || {})[state.selectedId] || null;
    const saved = h && rem?.hwDocs ? rem.hwDocs[h.id] : null;
    const savedDoc = saved
      ? (saved.kind === 'pcb' ? (h.pcbs || []) : (h.sheets || [])).find((d) => d.file === saved.file)
      : null;
    if (savedDoc) await selectHwDoc(saved.kind, savedDoc);
    else if (h?.sheets?.[0]) await selectHwDoc('sheet', h.sheets[0]);
    else if (h?.pcbs?.[0]) await selectHwDoc('pcb', h.pcbs[0]);
    else {
      // 用户 2026-12-12：没有原理图/PCB 时纯背景，不再显示提示
      $('#hw-preview').innerHTML = '';
    }
    saveProjectSelection({ hwId: state.activeHwId || '', swId: state.activeSwId || '' });
    // 用户 2026-10-26：换硬件工程时双栏两栏都要跟过去（此前 PCB 栏还留着上一个硬件工程的板子）
    syncHwSplitSlots();
    await warmHwCache().catch(() => {});
  });
  // GPU 进程死亡 → 软件区黑屏自愈（2026-11-23）
  eproject.app.onGpuLost?.(() => {
    forceWorkbenchRenav();
    toast(t('图形进程已重启，软件区已重新加载'), 'ok');
  });
  // 保存按钮已删（2026-11-10）：保存只在右键菜单「VSCodium 内保存 (Ctrl+S)」和 Ctrl+S 快捷键里
  // 用户 2026-12-12：原「收起顶栏」按钮删除，行为搬到顶部「全屏」按钮

  $('#ext-vscode').addEventListener('click', openExtVscode);
  $('#btn-sc-reset').addEventListener('click', () => {
    // 用户 2026-12-13：按钮改为「清空」——清掉当前草稿里的所有快捷键，而不是回落默认。
    const draft = (state.shortcutDraft = state.shortcutDraft || {});
    for (const a of ((eproject.shortcuts && eproject.shortcuts.actions) || [])) draft[a.name] = '';
    $$('#sc-rows input').forEach((i) => i.blur());
    syncShortcutInputs();
    toast(t('已清空快捷键（点保存生效）'), 'ok');
  });
  renderShortcutRows();
  bindShortcutInput();
  $('#btn-redetect').addEventListener('click', async () => {
    await refreshTools();
    toast(t('已重新检测'), 'ok');
  });

  // build command (compile without extensions; or use embedded VSCodium)
  $$('[data-preset]').forEach((b) =>
    b.addEventListener('click', () => {
      $('#build-cmd').value = b.dataset.preset;
    })
  );
  $('#btn-run-build')?.addEventListener('click', runBuildCommand);

  // 设置弹窗底部的保存按钮由 epPopSetWire 绑定；旧的语言/快捷键内联保存按钮已并入底部保存
  // VSCodium 主题：改选即写入工作台 settings.json（独立于「保存」按钮）。
  // 实测（2026-09-23）：配置监视器对 colorTheme 的热应用不可靠（fresh boot 下 6s 内
  // 无变化、删键也不回退视觉）→ 一律由外壳重载 iframe，走 boot 读取 settings.json 的
  // 确定性路径（与语言切换重启同一机制）；重载 ~2-4s，?folder= 原样保留。
  $('#set-vscode-theme')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    try {
      const r = await eproject.vscodium.setTheme(val);
      if (!r || r.ok === false) throw new Error((r && (r.error || r.message)) || 'setTheme failed');
      if (val) toast(t('VSCodium 主题已切换为 {name}', { name: val }), 'ok');
      else toast(t('已恢复默认主题，工作台重载中…'), 'ok');
      const fr = $('#vscode-web-frame');
      if (fr && fr.src && fr.src !== 'about:blank') {
        const u = new URL(fr.src);
        u.searchParams.set('_t', String(Date.now())); // 同 src 赋值未必触发导航 → 加参强制重载
        fr.src = u.href;
      }
    } catch (err) {
      toast(t('主题切换失败：{msg}', { msg: String(err && err.message ? err.message : err) }), 'err');
    }
  });
  // KiCad 图纸主题：改选即落库（独立于「保存」），并清空 SVG 缓存 + 立刻重渲染当前图纸。
  // 主进程每次导出发都从 store 读 kicadTheme，所以不需要重启或重载工作台。
  $('#set-kicad-theme')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    const label = (e.target.selectedOptions && e.target.selectedOptions[0]?.textContent) || val;
    try {
      state.settings = await eproject.store.setSettings({ kicadTheme: val });
      hwSvgCache.clear();
      hwMetaCache.clear();
      if (state.activeHw) await selectHwDoc(state.activeHw.kind, { ...state.activeHw });
      warmHwCache().catch(() => {});
      toast(t('KiCad 图纸主题已切换为 {name}', { name: label }), 'ok');
    } catch (err) {
      toast(t('主题切换失败：{msg}', { msg: String(err && err.message ? err.message : err) }), 'err');
    }
  });
  // 硬件区背景：改选即落库 + 立即换画布底色（不需要重渲染图纸）
  $('#set-hw-backdrop')?.addEventListener('change', async (e) => {
    const val = e.target.value === 'light' ? 'light' : 'dark';
    try {
      state.settings = await eproject.store.setSettings({ hwBackdrop: val });
      applyHwBackdrop(val);
      toast(t('硬件区背景已切换为{name}', { name: t(val === 'light' ? '浅色' : '深色') }), 'ok');
    } catch (err) {
      toast(t('主题切换失败：{msg}', { msg: String(err && err.message ? err.message : err) }), 'err');
    }
  });
  // 2026-12-13 用户：删掉「侧边功能区」调整功能，固定左侧
  // 核显加速：勾选即落库 —— 但真正生效要重启（主进程只在 app ready 之前决定，
  // 运行中无法切 GPU/CPU 光栅）；按用户要求不写任何说明文字、也不弹提示。
  $('#set-gpu-accel')?.addEventListener('change', async (e) => {
    const val = Boolean(e.target.checked);
    try {
      state.settings = await eproject.store.setSettings({ gpuAccel: val });
      applyGpuAccel(val);
    } catch (err) {
      toast(t('设置失败：{msg}', { msg: String(err && err.message ? err.message : err) }), 'err');
    }
  });
  // 设置 → 内置工具：换成用户自己安装的 KiCad（安装目录那行里的「浏览」）
  // 选目录 → 主进程自己在该目录（或它的上一级）里找 bin/kicad-cli → 落库 → 重新检测。
  // 成功不弹提示（切换类操作一律不弹），那行「KiCad 安装目录」自己就是反馈；只有选错目录才 toast。
  $('#btn-browse-kicad')?.addEventListener('click', async () => {
    const dir = await eproject.dialog.pickDir({ title: t('选择 KiCad 安装目录') });
    if (!dir) return;
    const r = await eproject.kicad.setRoot(dir);
    if (!r || !r.ok) {
      toast(t('这个目录里没有 KiCad（找不到 bin/kicad-cli.exe）'), 'err');
      return;
    }
    await afterKicadRootChanged();
  });
  // 设置 → 内置工具 →「测试」：真跑一遍并把结果显示在两枚小球上（原「重新检测」只刷路径）
  $('#btn-tools-test')?.addEventListener('click', () => { testTools().catch(() => {}); });
  // 设置 → 扩展：扫描（点它就自动重查两个市场）+ 导入（按当前开关把磁盘同步成勾选的样子）
  $('#btn-ext-scan')?.addEventListener('click', () => { scanExtensions({ review: true }).catch(() => {}); });
  $('#btn-ext-apply')?.addEventListener('click', () => { applyExtensions().catch(() => {}); });

  // 用户 2026-09-29：「导出和导入台账的功能先删除」→ 上面那两个按钮（与文件菜单项）已注释掉，
  // 这里必须用 ?. 绑定，否则按钮不在时会给 null 挂 listener 直接抛错、后面的初始化全停。
  // 恢复：把那两行按钮/菜单项的注释取消，这里不用动。
  $('#btn-export')?.addEventListener('click', async () => {
    const r = await eproject.store.exportAll();
    if (r.ok) toast(t('已导出 {path}', { path: r.filePath }), 'ok');
  });
  $('#btn-import')?.addEventListener('click', async () => {
    const r = await eproject.store.importAll();
    if (r.ok) {
      await reloadProjects();
      toast(t('导入 +{a} 更新 {u}', { a: r.added, u: r.updated }), 'ok');
    }
  });

  $('#search-input').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderProjectList();
    scheduleGlobalSearch();
  });
  $$('#filter-row .filter-chip').forEach((chip) =>
    chip.addEventListener('click', () => {
      $$('#filter-row .filter-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.statusFilter = chip.dataset.status;
      renderProjectList();
    })
  );

  // 侧栏「搜索」视图：一趟检索硬件（原理图 / PCB / 工程文件）与软件源码
  $('#sv-input')?.addEventListener('input', scheduleSearchView);
  $('#sv-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.target.value = '';
      clearTimeout(svTimer);
      runSearchView('');
    } else if (e.key === 'Enter') {
      clearTimeout(svTimer);
      runSearchView(e.target.value);
    }
  });
  $$('#sv-scope .filter-chip').forEach((chip) =>
    chip.addEventListener('click', async () => {
      $$('#sv-scope .filter-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.searchScope = chip.dataset.scope || 'all';
      clearTimeout(svTimer);
      // 切到「软件」时补一次桥状态：这样「当前文件」范围能立刻用上工作台里真正打开的文件
      if (state.searchScope === 'sw') {
        await refreshBridgeState(0).catch(() => {});
        if (!state.activeFilePath && bridgeState.activeFile) state.activeFilePath = bridgeState.activeFile;
      }
      runSearchView($('#sv-input')?.value || '');
    })
  );
  // 搜索范围：整个项目 / 当前工程 / 当前文件（落库 settings.searchRange）
  $$('#sv-range .filter-chip').forEach((chip) =>
    chip.addEventListener('click', () => {
      setSearchRange(chip.dataset.range || 'project');
    })
  );

  // quick open
  const qi = $('#quick-input');
  $('#command-center').addEventListener('click', () => {
    $('#quick-open').classList.remove('hidden');
    qi.value = '';
    renderQuick(qi.value);
    qi.focus();
  });
  qi.addEventListener('input', () => renderQuick(qi.value));
  $('#quick-open').addEventListener('click', (e) => {
    if (e.target.id === 'quick-open') $('#quick-open').classList.add('hidden');
  });

  window.addEventListener('keydown', (e) => {
    // 应用级快捷键（设置 → 快捷键）。焦点在 VSCodium iframe 里时由主进程拦截后再送回来，
    // 走的是 onFire，所以这里不会重复触发。
    const combo = comboFromKeyEvent(e);
    const hit = combo && ((eproject.shortcuts && eproject.shortcuts.actions) || []).find((a) => combo === shortcutFor(a.name));
    if (hit) {
      e.preventDefault();
      fireShortcut(hit.name);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      if (state.view === 'workspace') {
        e.preventDefault();
        saveActiveFile();
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      $('#command-center').click();
    }
    if (e.key === 'Escape') {
      $('#quick-open').classList.add('hidden');
      $('#hw-modal').classList.add('hidden');
      if (!$('#float-viewer').classList.contains('hidden')) closeFloatViewer();
    }
  });

  $('#float-close')?.addEventListener('click', closeFloatViewer);
  $('#btn-vscode-web')?.addEventListener('click', openVscodeWeb);
  // lifecycle is silent / always-on — no start-stop buttons in UI

  setupSplitter();
  eproject.launch.onLog((entry) => appendLog(entry));
}

function renderQuick(q) {
  const list = $('#quick-list');
  const query = (q || '').toLowerCase();
  const items = state.projects.filter((p) => !query || `${p.name} ${p.code} ${p.mcu}`.toLowerCase().includes(query));
  list.innerHTML = '';
  items.forEach((p) => {
    const el = document.createElement('div');
    el.className = 'quick-item';
    el.textContent = `${p.name} · ${p.code || p.mcu || ''}`;
    el.addEventListener('click', () => {
      selectProject(p.id);
      $('#quick-open').classList.add('hidden');
      switchActivity('workspace');
    });
    list.appendChild(el);
  });
}

async function boot() {
  wire();
  wireHwSide();
  // 周期探活：宿主被外部杀掉/崩溃时自愈（子框架失败不会冒泡到外壳）
  setInterval(() => {
    probeWorkbench().catch(() => {});
  }, 20000);
  // 工作台桥状态（徽标 + 「当前文件」范围用）——宿主还没起来也能拿到端口/扩展是否就位
  refreshBridgeState(0).catch(() => {});
  // project sidebar visible on start
  $('#main-row').classList.remove('no-sidebar');
  state.info = await eproject.app.info();
  // 不在界面显示版本号

  // Pre-warm the embedded VSCodium host (empty root) in parallel with project loading.
  // Switching folders later only changes the ?folder= query, avoiding a cold restart.
  const vscodiumBoot = ensureVscodiumForActiveSw().catch((err) => {
    console.error('vscodium pre-warm error', err);
  });

  await reloadProjects();
  // 多窗口：加载锁后先刷新一次，项目列表里其他 EProject 已打开的项目会显示为灰色。
  await refreshProjectLocks({ rerender: false });
  renderProjectList();
  setInterval(() => { refreshProjectLocks().catch(() => {}); }, 1200);
  // 界面语言必须先于任何渲染生效，否则动态文案会用错语言
  applyUiLang(state.settings?.uiLang || 'zh');
  // 布局按钮初始就显示「当前布局」（双栏 / 仅硬件 / 仅软件），而不是「布局」两个字
  applyLayout();
  syncFullscreenUi(false); // 全屏外框态不落库；启动总是正常外框
  // 最左导航栏收起态跟着设置走（2026-10-26）
  await setNavCollapsed(state.settings?.navCollapsed, { persist: false });
  // 硬件区背景：默认深色，启动即应用
  applyHwBackdrop();
  // AI 面板停靠（左栏 / 右侧独立侧边栏）：跟随设置，启动即应用
  applyAiDock(state.settings?.aiDock || 'left');
  // 侧边功能区固定左侧（2026-12-13 用户删除「侧边功能区」调整功能）
  applySidebarSide('left');
  // 搜索范围跟随设置（重启后保持）
  await setSearchRange(state.settings?.searchRange || 'project', { persist: false, rerun: false });
  // 下拉统一升级：设置页/AI 设置页的静态 select 在这里一次扫完；
  // 工具与权限 / 工具开关那批是渲染时现建的，靠观察器补上（uiSelectUpgrade 幂等）。
  try { uiUpgradeSettingsSelects(); } catch (e) { /* ignore */ }
  try {
    const aiView = document.getElementById('view-ai-settings');
    if (aiView && typeof MutationObserver === 'function' && !aiView.dataset.selWatch) {
      aiView.dataset.selWatch = '1';
      new MutationObserver((muts) => {
        for (const m of muts) {
          for (const node of m.addedNodes) {
            if (!node || node.nodeType !== 1) continue;
            if (node.tagName === 'SELECT') uiSelectUpgrade(node);
            if (node.querySelectorAll) node.querySelectorAll('select').forEach((sel) => uiSelectUpgrade(sel));
          }
        }
      }).observe(aiView, { childList: true, subtree: true });
    }
  } catch (e) { /* ignore */ }
  await refreshTools();
  // 进入上次退出时选中的工程（2026-11-23 用户）；记录失效或被其他窗口占用时，选第一个未占用项目
  const lastId = state.settings?.lastProjectId;
  const pickId = lastId && state.projects.some((x) => x.id === lastId) ? lastId : state.projects[0]?.id;
  if (pickId && !projectLockedByOther(pickId)) await selectProject(pickId);
  if (!state.selectedId) {
    for (const p of state.projects) {
      if (projectLockedByOther(p.id)) continue;
      await selectProject(p.id);
      if (state.selectedId) break;
    }
  }
  switchActivity('workspace');
  // 项目 AI 工作区（记忆/杂项文件夹 + 项目文件清单）：启动时同步一次
  aiSyncProjectWorkspace({ sync: true }).catch(() => {});
  // 只看这一次不够：那次失败（端口被占/引擎刚起就崩）之后没人再试，界面会一直停在
  // 「AI 引擎正在启动」。挂一个看门狗定期补起（成功即停手，全程不切视图、不建会话）。
  aiWatchEngineStart();
  setupTitlebar();
  // Software editing is fully VSCodium — attach the active project folder.
  try {
    await vscodiumBoot;
    await ensureVscodiumForActiveSw();
  } catch (err) {
    console.error(err);
    toast(String(err.message || err), 'err');
  }
  // 用户 2026-10-26：「AI引擎一打开软件后，加载完软硬件功能区后立即加载，不要点开AI窗口再加载」
  // → 软硬件功能区（硬件区图纸 + 软件区 VSCodium 连接）都就位后立刻起引擎，不看 AI 窗口开没开；
  //   不 await，起引擎这 ~6s 不挡界面（看门狗 aiWatchEngineStart 兜底补起）。
  if (aiShouldPrewarm()) aiPrewarmEngine().catch(() => {});
}

boot().catch((err) => {
  console.error(err);
  toast(String(err.message || err), 'err');
});

/* ============================ 器件点击联动（用户 2026-09-30 需求 ①） ============================
 * 需求原话：「元器件和 PCB 器件可点击，点击原理图元器件，PCB 自动跳转选择并放大，点击 PCB 器件，
 *            原理图自动选中」。
 *
 * 为什么这么实现：
 *   · kicad-cli 导出的 SVG **没有元素 id**（实测整图只有 path/polygon），所以「点中了哪个器件」
 *     不能靠读 DOM —— 只能拿 lib/hwGeom.js 解析出的**毫米坐标**自己做命中测试。
 *   · 预览的 viewBox 就是图纸毫米坐标（frameSvgToContent 把它设成内容 bbox），
 *     缩放的 zs.{scale,x,y,baseX,baseY} 足够做 px↔mm 精确往返（和滚轮缩放用的是同一套换算）。
 *   · 高亮画在 KiCad SVG **内部**的一个 <g> 里：同一个 viewBox、随缩放/平移自动跟随，不用自己同步变换。
 *   · 单栏 → 同一个预览切到另一侧文档；双栏 → 在另一栏里选中并放大居中（双栏是手动模式，不自动开）。
 * 本文件是 EProject 的渲染端（无模块系统，全部挂在全局作用域）。
 */
const hwGeomState = {
  files: {},        // file -> items[]（来自 kicad:geometry，按文件缓存）
  sel: null,        // { ref, kind, file } 当前选中
  lastClick: null,
};
const HW_HIT_RADIUS_MM = 8;      // 没有外形框（原理图符号）时的“就近选中”半径
/* 选中高亮的观感（用户 2026-10-09：「选择器件后的高亮不明显」）：
 * 之前 stroke-width 写的是 max(0.08, b.w/60)（毫米量级的数），可这行同时开了
 * vector-effect: non-scaling-stroke —— 那个宽度会被当成**像素**用，于是永远只有 0.08px，
 * 画了等于没画。现在：描边写死像素值 + 外面套一圈半透明光晕 + 半透明填充。 */
const HW_MARK_FILL = 'rgba(34, 167, 255, .16)';
const HW_MARK_STROKE = '#3aa9ff';
const HW_MARK_GLOW = 'rgba(58, 169, 255, .20)';   // 光晕只做一点提亮，不能盖过图纸本身
const HW_MARK_W = 2.2;           // 描边像素宽（non-scaling → 任何缩放倍率下视觉厚度一致）
const HW_MARK_GLOW_W = 3.5;      // 光晕像素宽（原来 7px，放大后像给器件套了个蓝泡泡）

/** 硬件区里所有可能显示图纸/PCB 的预览（含浮窗）。 */
function hwPreviewHosts() {
  return [$('#hw-preview'), $('#hw-preview-2'), $('#float-body')].filter(Boolean);
}

/** 取几何（按文件缓存；拿不到就静默降级——点击不选中，其它功能照常）。 */
async function hwGeomEnsure(files) {
  const need = [...new Set((files || []).filter((f) => f && !hwGeomState.files[f]))];
  if (!need.length) return;
  try {
    const r = await eproject.kicad.geometry({ files: need });
    for (const [f, items] of Object.entries((r && r.map) || {})) hwGeomState.files[f] = Array.isArray(items) ? items : [];
  } catch (e) {
    for (const f of need) hwGeomState.files[f] = [];
  }
}

/** 当前工程的全部图纸 + PCB（联动时要在两边找同一个位号）。 */
function hwAllDocs() {
  const k = getActiveProjectKicad();
  return { sheets: (k && k.sheets) || [], pcbs: (k && k.pcbs) || [] };
}
function hwDocKindOf(doc) {
  const { sheets, pcbs } = hwAllDocs();
  const has = (arr) => arr.some((d) => d && doc && (d.file ? d.file === doc.file : d.id === doc.id));
  if (has(pcbs)) return 'pcb';
  if (has(sheets)) return 'sheet';
  return (doc && doc.kind) || 'sheet';
}
function hwGeomOf(doc) {
  return (doc && doc.file && hwGeomState.files[doc.file]) || [];
}
/** 位号在哪些文档里出现（返回 [{kind, doc}]，原理图优先）。 */
function hwDocsWithRef(ref) {
  const { sheets, pcbs } = hwAllDocs();
  const out = [];
  for (const s of sheets) if (hwGeomOf(s).some((c) => c.ref === ref)) out.push({ kind: 'sheet', doc: s });
  for (const p of pcbs) if (hwGeomOf(p).some((c) => c.ref === ref)) out.push({ kind: 'pcb', doc: p });
  return out;
}

/** 器件在图纸里的框（mm）；没有 pad 包围盒时给一个以原点为中心的小框。 */
/**
 * forHit=true → 用**紧贴图形**的框（点选/右键命中的判定范围，不能把四周的留白也算成器件）；
 * 默认 → 用带虚拟引脚余量的框（高亮框，四边都留出引脚长度，视觉上完全包裹器件）。
 */
function hwItemBox(item, forHit = false, fallback = 2.2) {
  if (!item) return { x: 0, y: 0, w: 0, h: 0 };
  const b = (forHit && item.hitBox) || item.bbox;
  if (b) {
    const w = Math.max(0.4, b.x1 - b.x0);
    const h = Math.max(0.4, b.y1 - b.y0);
    return { x: b.x0, y: b.y0, w, h };
  }
  const r = fallback / 2;
  return { x: item.x - r, y: item.y - r, w: fallback, h: fallback };
}

/** 预览里的高亮层：**独立的小 SVG** 叠在图纸 SVG 上（同一个 .zoom-inner 变换 → 自动跟随缩放/平移）。
 *
 *  用户 2026-10-26「优化硬件区域性能，现在有点卡」的实测根因：高亮原来画在图纸 SVG 内部，
 *  而 Chromium 对 SVG 是「改一处、整张重画」—— 缩放时补偿描边宽度、手势停顿后重画高亮，
 *  每一次都把 2.3 万个图元的图纸重新光栅化（实测一次 190~490ms 的卡帧）。挪到独立小 SVG 之后，
 *  高亮随便改，图纸那张大 SVG 在交互中完全不被牵连。 */
function hwMarksGroup(preview, create) {
  const inner = preview && preview.querySelector('.zoom-inner');
  const svg = inner && inner.querySelector(':scope > svg:not(.hw-marks-svg)');
  if (!inner || !svg) return null;
  let box = inner.querySelector(':scope > svg.hw-marks-svg');
  if (!box && create) {
    box = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    box.setAttribute('class', 'hw-marks-svg');
    inner.appendChild(box);
  }
  if (!box) return null;
  syncMarksSvg(svg, box);
  let g = box.querySelector('g.hw-marks');
  if (!g && create) {
    g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('class', 'hw-marks');
    box.appendChild(g);
  }
  return g;
}

/** 高亮层与图纸同一坐标系：viewBox / 宽高照抄图纸 SVG（不同步就错位）。 */
function syncMarksSvg(svg, box) {
  if (!svg || !box) return;
  const vb = svg.getAttribute('viewBox');
  if (vb && box.getAttribute('viewBox') !== vb) box.setAttribute('viewBox', vb);
  for (const a of ['width', 'height']) {
    const v = svg.getAttribute(a);
    if (v && box.getAttribute(a) !== v) box.setAttribute(a, v);
  }
}

/** 把当前选中的器件画到某个预览上（在该预览正在显示的那份文档里找同位号）。 */
/**
 * 缩放是外层 CSS `transform: scale()`（applyZoom 里按 rasterScale 算出的 k），SVG 自己那层
 * non-scaling-stroke 只抵消 SVG 内部的 viewBox→viewport 映射，挡不住外层的 CSS 缩放 ——
 * 用户 2026-10-10：「缩放时边框粗细会变」。所以按当前 k 反向补偿描边宽度：
 * 视觉宽度恒 = 基础像素宽。手势一开始（还没重新栅格化）就立刻生效，不必等 180ms 的 sharpen。
 */
function hwMarksRescale(preview) {
  const g = hwMarksGroup(preview, false);   // 顺带把高亮层的 viewBox/宽高与图纸同步
  if (!g) return;
  const zs = getZoom(preview);
  const k = zs.rasterScale ? zs.scale / zs.rasterScale : 1;
  const f = k > 0.02 ? k : 1;
  if (g.__f === f) return;                  // 倍率没变就别动 DOM（高亮层虽小，也没必要每帧写）
  g.__f = f;
  for (const r of g.querySelectorAll('rect[data-hw-base]')) {
    const base = parseFloat(r.dataset.hwBase) || 0;
    if (base > 0) r.setAttribute('stroke-width', String(+(base / f).toFixed(4)));
  }
}

function hwMarksRender(preview, opts = {}) {
  const g = hwMarksGroup(preview, true);
  if (!g) return 0;
  while (g.firstChild) g.removeChild(g.firstChild);
  g.__f = null;   // 重建过 → 下一次 rescale 必须重写描边
  const docFile = preview.dataset ? (preview.dataset.renderedFile || preview.dataset.docFile || '') : '';
  const sel = hwGeomState.sel;
  if (!sel || !docFile) return 0;
  // 在这个预览**自己的**文档里找同位号：点了 PCB 器件跳到原理图那一侧时，两侧都要有高亮。
  const hit = hwGeomOf({ file: docFile }).find((c) => c.ref === sel.ref);
  if (!hit || hwIsGnd(hit)) return 0;     // GND 不进选中（用户 2026-10-11），也不画高亮
  const b = hwItemBox(hit);
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (attrs) => {
    const r = document.createElementNS(NS, 'rect');
    r.setAttribute('x', String(b.x));
    r.setAttribute('y', String(b.y));
    r.setAttribute('width', String(b.w));
    r.setAttribute('height', String(b.h));
    r.setAttribute('rx', String(Math.min(b.w, b.h) * 0.12));
    r.setAttribute('vector-effect', 'non-scaling-stroke');
    for (const [k, v] of Object.entries(attrs)) r.setAttribute(k, v);
    if (r.getAttribute('stroke-width')) r.dataset.hwBase = r.getAttribute('stroke-width');
    return r;
  };
  // 先铺外发光（宽而淡），再压一根亮实线 —— 深色 PCB 和浅色原理图上都跳得出来
  g.appendChild(mk({ fill: 'none', stroke: HW_MARK_GLOW, 'stroke-width': String(HW_MARK_GLOW_W), 'stroke-linejoin': 'round' }));
  const rect = mk({ fill: HW_MARK_FILL, stroke: HW_MARK_STROKE, 'stroke-width': String(HW_MARK_W), 'stroke-linejoin': 'round' });
  g.appendChild(rect);
  // 用户 2026-09-30 需求 ⑤：「选中器件只需要高亮器件，不要显示其名称和参数」
  // —— 位号/参数改到「PCB 上鼠标悬浮」时用浮标显示（见 hwHoverMove）。
  hwMarksRescale(preview);
  void opts;
  return 1;
}

/** 刷新所有预览上的高亮（applyZoom / 换图之后都会调它 —— 这是早就留好的钩子）。 */
function hwOverlayRefresh() {
  for (const host of hwPreviewHosts()) {
    try { hwMarksRender(host); } catch (e) { /* ignore */ }
  }
}

/** px → 图纸毫米（与滚轮缩放同一套换算）。 */
function hwPxToMm(preview, clientX, clientY) {
  const zs = getZoom(preview);
  const { rect, padL, padT } = previewBox(preview);
  const px = clientX - rect.left - padL;
  const py = clientY - rect.top - padT;
  return { x: zs.baseX + (px - zs.x) / zs.scale, y: zs.baseY + (py - zs.y) / zs.scale, scale: zs.scale };
}

/**
 * 「地」符号（GND / GNDA / AGND / DGND / GNDPWR…）—— 用户 2026-10-11：
 * 「原理图忽略 GND，GND 不能被选中，不用右键分析」。
 * 判定：KiCad 的电源符号（位号以 # 开头，如 #PWR045）且值/库符号名里带 GND。
 * 真器件（位号不带 #）一律不受影响；VCC/+3V3 这类电源符号仍按原来处理。
 */
function hwIsGnd(item) {
  if (!item) return false;
  if (!/^#/.test(item.ref || '')) return false;
  return /GND/i.test(`${item.value || ''} ${item.libId || ''}`);
}

/** 毫米点 → 器件：优先落在外形框里，其次就近（靠近程度按框大小加权，避免大芯片抢走点击）。 */
function hwHitTest(items, pt) {
  let best = null;
  for (const c of items) {
    if (!c || !Number.isFinite(c.x)) continue;
    if (hwIsGnd(c)) continue;     // 用户 2026-10-11：原理图忽略 GND —— 光标落在 GND 上不算命中
    const b = hwItemBox(c, true);   // 命中判定用紧框
    // 用户 2026-10-09：「我鼠标没移到实际图标上，居然就能选中」→ 不再做「就近吸附」，
    // 只有光标真的落在外形框里才算命中（外加 0.35mm 的宽容度，补偿外形框本身比笔画略大）。
    const slop = 0.35;
    const inside = pt.x >= b.x - slop && pt.x <= b.x + b.w + slop && pt.y >= b.y - slop && pt.y <= b.y + b.h + slop;
    const power = /^#/.test(c.ref) ? 2.5 : 1;    // #PWR/#FLG 这类电源符号让位给真器件
    if (inside) {
      const area = (b.w * b.h) * power;
      if (!best || area < best.area) best = { item: c, area };
    }
  }
  return best ? best.item : null;
}

/** PCB 焊盘命中（2026-12-16 用户：悬停在焊盘上显示 PIN Number）。
 *  按 footprint 旋转后的绝对坐标 + 焊盘自身角度做点在旋转矩形/圆内判定。 */
function hwPadHit(items, pt) {
  let best = null;
  for (const c of items) {
    if (!c || hwIsGnd(c) || !Array.isArray(c.padList)) continue;
    for (const p of c.padList) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !p.w || !p.h) continue;
      const dx = pt.x - p.x;
      const dy = pt.y - p.y;
      const rad = ((p.rot || 0) * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      // 焊盘本地轴 → 板坐标是逆时针（y 向下）；反变换取转置：
      //   u = dx*cos - dy*sin, v = dx*sin + dy*cos
      const u = dx * cos - dy * sin;
      const v = dx * sin + dy * cos;
      const slop = 0.1;
      const inside = p.shape === 'circle'
        ? (dx * dx + dy * dy) <= Math.pow(Math.max(p.w, p.h) / 2 + slop, 2)
        : Math.abs(u) <= p.w / 2 + slop && Math.abs(v) <= p.h / 2 + slop;
      if (inside) {
        const area = p.w * p.h;
        if (!best || area < best.area) best = { item: c, pad: p, area };
      }
    }
  }
  return best;
}

/** 把某个预览取景到指定器件（放大 + 居中）。 */
function hwZoomToItem(preview, item, minScale = 0) {
  const { cw, ch } = previewBox(preview);
  const zs = getZoom(preview);
  const b = hwItemBox(item);
  const padX = Math.max(6, b.w * 0.8);
  const padY = Math.max(6, b.h * 0.8);
  const want = Math.min(cw / (b.w + padX * 2), ch / (b.h + padY * 2));
  const scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.max(want, minScale)));
  zs.scale = scale;
  zs.x = cw / 2 - (b.x + b.w / 2 - zs.baseX) * scale;
  zs.y = ch / 2 - (b.y + b.h / 2 - zs.baseY) * scale;
  zs.touched = true;
  // 只做 transform：不再 resize SVG 重光栅（撤层后浏览器按倍率自动重栅格化）
  hwZoomEndNow(preview);
  applyZoom(preview);
}

/** 选中一个器件：两边预览都刷新高亮；需要时把另一侧切到含该位号的文档并放大居中。 */
async function hwSelectItem(kind, doc, item, opts = {}) {
  if (!item) return null;
  if (hwIsGnd(item)) return null;   // 用户 2026-10-11：GND 不能被选中（所有选中路径的统一闸门）
  hwGeomState.sel = { ref: item.ref, kind, file: doc && doc.file };
  hwOverlayRefresh();

  const other = kind === 'pcb' ? 'sheet' : 'pcb';
  const counter = hwPreviewHosts().find((h) => h !== opts.host && h.dataset && h.dataset.docFile !== (doc && doc.file));
  // 用户 2026-09-30 需求 ①：点器件后的跳转只在硬件区双栏时开启；
  // 单栏时点只高亮（要跳转走右键菜单「跳转到 PCB 显示」，见需求 ④）。
  const wantsJump = opts.jump !== false && (state.hwSplit === true || opts.force === true);
  if (!wantsJump) return hwGeomState.sel;

  // 找出对面那一侧含同位号的文档（原理图优先）
  const candidates = hwDocsWithRef(item.ref).filter((c) => c.kind === other);
  if (!candidates.length) {
    // 对面没有这个位号：只在当前预览里给个提示，不动布局
    hwFlashHint(item.ref);
    return hwGeomState.sel;
  }
  const target = candidates[0];

  // 双栏：在另一栏里显示并放大；单栏：同一个预览切过去（双栏是手动模式，绝不自动开）
  let host = null;
  if (state.hwSplit) {
    host = hwHostForDoc(other === 'pcb' ? 'pcb' : 'sheet');
    const showing = host && host.dataset && host.dataset.docFile;
    if (showing !== target.doc.file) {
      await selectHwDoc(target.kind, target.doc);
      await hwWaitForDoc(host, target.doc.file);
    }
  } else {
    await selectHwDoc(target.kind, target.doc);
    host = $('#hw-preview');
    await hwWaitForDoc(host, target.doc.file);
  }
  const tItem = hwGeomOf(target.doc).find((c) => c.ref === item.ref);
  if (host && tItem) {
    hwZoomToItem(host, tItem);
    hwMarksRender(host, { withValue: true });
    // 换图之后外壳还会跑一次 contain-fit（把整张图缩回可见），会盖掉上面的取景 ——
    // 这里在它落地后再取一次，保证「跳过去就是放大的、居中的」。
    for (const delay of [260, 700]) {
      setTimeout(() => {
        try {
          if (host.dataset && host.dataset.renderedFile !== target.doc.file) return;
          hwZoomToItem(host, tItem);
          hwMarksRender(host, { withValue: true });
        } catch (e) { /* ignore */ }
      }, delay);
    }
  }
  return hwGeomState.sel;
}

/** 等预览真正换成目标文档（换图是异步的：要等 kicad-cli 出图 / 缓存命中）。 */
function hwWaitForDoc(host, file, timeout = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      const done = host && host.dataset && host.dataset.renderedFile === file && host.querySelector('.zoom-inner > svg');
      if (done) return resolve(true);
      if (Date.now() - t0 > timeout) return resolve(false);
      setTimeout(tick, 120);
    };
    tick();
  });
}

/** 对面没有该位号时给个轻提示（不弹 toast，按用户偏好只做短暂描边闪烁）。 */
function hwFlashHint(ref) {
  for (const host of hwPreviewHosts()) {
    const g = hwMarksGroup(host, false);
    if (!g || !g.firstChild) continue;
    host.classList.add('hw-flash');
    setTimeout(() => host.classList.remove('hw-flash'), 700);
  }
}

/** 点击落点 → 命中器件 → 选中 + 联动。 */
async function hwClickAt(host, clientX, clientY) {
  const file = host && host.dataset ? host.dataset.docFile : '';
  if (!file) return null;
  if (!Object.keys(hwGeomState.files).length) await hwPrimeGeom();   // 首次点击顺手取几何
  const kind = hwDocKindOf({ file });
  const items = hwGeomOf({ file });
  if (!items.length) return null;
  const pt = hwPxToMm(host, clientX, clientY);
  if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  const hit = hwHitTest(items, pt);
  if (!hit) { hwGeomState.sel = null; hwOverlayRefresh(); return null; }
  hwGeomState.lastClick = { ref: hit.ref, at: Date.now() };
  // 浮窗（⧉）按用户要求「只是显示，不参与跳转」：在浮窗里点击只高亮，不切换任何一侧。
  const jump = !(host.id === 'float-body');
  return hwSelectItem(kind, { file }, hit, { host, jump });
}

/** 绑定：pointerdown 记位置，click 里用位移阈值区分「点击」和「拖动/平移」。 */
function hwBindItemClick() {
  let down = null;
  document.addEventListener('pointerdown', (e) => {
    const host = e.target && e.target.closest ? e.target.closest('.hw-preview') : null;
    down = host ? { host, x: e.clientX, y: e.clientY } : null;
  }, true);
  document.addEventListener('click', (e) => {
    const host = e.target && e.target.closest ? e.target.closest('.hw-preview') : null;
    if (!down || !host || down.host !== host) { down = null; return; }
    const moved = Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y);
    down = null;
    if (moved > 4) return;                 // 这是拖动，不是点击
    if (e.target && e.target.closest && e.target.closest('button, .fs-btn, .hw-boxbtn')) return; // 点的是预览里的按钮
    if (hwGeomState.capture) return;       // 框选模式（需求 ③）接管点击
    hwClickAt(host, e.clientX, e.clientY).catch(() => {});
  }, true);
}

/** 把当前工程的图纸/PCB 几何先取齐（联动要在两边找位号，缺一边就跳不过去）。 */
async function hwPrimeGeom() {
  const { sheets, pcbs } = hwAllDocs();
  await hwGeomEnsure([...sheets, ...pcbs].map((d) => d.file));
}

if (typeof window !== 'undefined') {
  window.hwGeom = {
    prime: hwPrimeGeom, ensure: hwGeomEnsure, state: hwGeomState,
    select: hwSelectItem, clickAt: hwClickAt, hitTest: hwHitTest,
    pxToMm: hwPxToMm, boxOf: hwItemBox, refresh: hwOverlayRefresh,
  };
  try { hwBindItemClick(); } catch (e) { /* ignore */ }
}

/* ===================== 硬件器件的 AI 能力（用户 2026-09-30 需求 ②③④） =====================
 * ② 右键菜单：在预览里选中器件后右键 → 「分析元器件作用」「查找硬件问题」…
 *    （用户 2026-10-26：不直接发 —— 把提示词**放进 AI 输入框**，发不发由用户决定）。
 *    门禁：必须先用 AI 解析过硬件（拿得到 解析结果.json）。
 * ③ 框选分析：在原理图/PCB 上画框 → 把框里那片图截成 PNG，连同说明放进 AI 输入框。
 *    门禁：解析完成；当前模型不支持图像输入时只提醒、不拦（用户 2026-10-26 改成用户决定发送）。
 * ④ 窗口编排：AI 动作进来时自动选窗口 —— 当前对话没内容就地解析；有内容就开另一侧；
 *    两侧都有内容就在「功能栏另一侧」那个窗口里新开一个对话。
 *
 * 为什么不当成新面板：这些入口都长在硬件预览上，复用 .hw-preview 自己的定位祖先（跟 ⛶ 同一个
 * parent），不新增 HTML 节点、不改 #hw-preview 的 position（那会把 ⛶ 的定位语义改掉）。
 */

const HW_MENU_ID = 'hw-ctx-menu';
const HW_STYLE_ID = 'hw-ai-style';
const HW_BOX_MIN_MM = 1.2;        // 小于这个尺寸的框当误触（mm）
const HW_SHOT_PX = 1100;          // 截图长边像素

/* ---------------------------------------------------------------- 样式 */

function hwInjectAiStyle() {
  if (document.getElementById(HW_STYLE_ID)) return;
  const css = `
  #${HW_MENU_ID}{position:fixed;z-index:9999;min-width:196px;padding:4px;border:1px solid var(--border,#3c3c3c);
    background:var(--card,#252526);color:var(--foreground,#ccc);border-radius:4px;box-shadow:0 6px 22px #0009;
    font-size:12.5px;user-select:none}
  #${HW_MENU_ID} .it{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:3px;cursor:pointer;white-space:nowrap}
  #${HW_MENU_ID} .it:hover{background:#094771}
  #${HW_MENU_ID} .it[aria-disabled="true"]{opacity:.45;cursor:default}
  #${HW_MENU_ID} .it[aria-disabled="true"]:hover{background:transparent}
  #${HW_MENU_ID} .sep{height:1px;margin:4px 6px;background:var(--border,#3c3c3c)}
  #${HW_MENU_ID} .hd{padding:5px 9px 6px;color:var(--muted-foreground,#8a8a8a);font-size:11.5px;
    max-width:260px;white-space:normal;line-height:1.4}
  #${HW_MENU_ID} .key{margin-left:auto;color:#7d7d7d;font-size:11px}
  #hw-menu-tip{position:fixed;z-index:10000;max-width:280px;padding:6px 9px;border:1px solid var(--border,#3c3c3c);
    background:var(--card,#252526);color:var(--foreground,#ccc);border-radius:4px;box-shadow:0 6px 22px #0009;
    font-size:11.5px;line-height:1.5;pointer-events:none;opacity:.96}
  #hw-props{position:fixed;z-index:9998;min-width:236px;max-width:430px;border:1px solid var(--border,#3c3c3c);
    background:var(--card,#252526);color:var(--foreground,#ccc);border-radius:4px;box-shadow:0 8px 26px #000a;
    font-size:12.5px;user-select:text;cursor:text}
  #hw-props .bar{cursor:move}
  #hw-props .bar{display:flex;align-items:center;justify-content:space-between;padding:6px 9px;
    border-bottom:1px solid var(--border,#3c3c3c);color:var(--muted-foreground,#8a8a8a);font-size:11.5px}
  #hw-props .bar .x{cursor:pointer;width:22px;height:22px;display:flex;align-items:center;justify-content:center;
    font-size:16px;line-height:1;border-radius:3px;color:#a6a6a6}
  #hw-props .bar .x:hover{color:#fff;background:#3a3a3a}
  #hw-props .bd{padding:6px 9px 8px}
  /* 用户 2026-11-03：「字体显示是上方对齐，改成下方对齐」——键/值按行底对齐；
     两列行高锁成同一个值（18px），flex-end 才能让两段字的基线贴齐 */
  #hw-props .r{display:flex;gap:10px;padding:3px 0;align-items:flex-end}
  #hw-props .k{width:66px;flex:none;color:var(--muted-foreground,#8a8a8a);line-height:18px}
  #hw-props .v{word-break:break-all;font-family:Consolas,monospace;font-size:11.5px;line-height:18px;
    position:relative;top:1px}
  .hw-preview .hw-boxbtn, .hw-preview .hw-layerbtn{position:absolute;width:24px;height:24px;border:1px solid #6e6e6e;background:var(--bg-input,#3c3c3c);
    color:#fff;border-radius:3px;cursor:pointer;font-size:12px;line-height:1;padding:0;display:inline-flex;
    align-items:center;justify-content:center;z-index:3;box-shadow:0 1px 4px #00000066}
  .hw-preview .hw-boxbtn:hover, .hw-preview .hw-layerbtn:hover{background:#4a4a4a;border-color:#909090}
  .hw-preview .hw-boxbtn.on, .hw-preview .hw-layerbtn.on{background:#0e639c;border-color:#1177bb}
  .hw-preview .hw-layerbtn:disabled{opacity:.4;cursor:default}
  .hw-selbox{position:absolute;z-index:4;border:1px dashed #4da3ff;background:#4da3ff22;pointer-events:none;display:none}
  .hw-preview.hw-boxing{cursor:crosshair}
  #hw-hover-tip{position:fixed;z-index:10000;display:none;pointer-events:none;max-width:300px;
    padding:5px 8px;border:1px solid #4d4d4d;background:#252526f2;color:#e6e6e6;border-radius:4px;
    font-size:12px;line-height:1.35;box-shadow:0 4px 14px #0008}
  #hw-hover-tip b{font-weight:600;color:#fff}
  #hw-hover-tip .sub{color:#9d9d9d;font-size:11.5px;margin-top:1px}
  .hw-preview .fs-btn.active{background:#0e639c;border-color:#1177bb}
  .hw-preview .fs-btn:disabled{opacity:.4;cursor:default}
  `;
  const st = document.createElement('style');
  st.id = HW_STYLE_ID;
  st.textContent = css;
  document.head.appendChild(st);
}

/* ---------------------------------------------------------------- 硬件工程 & 门禁 */

/** 当前硬件工程的根目录（AI 解析结果就放在它下面的 .eproject-ai 里）。 */
function hwRootDir() {
  const k = getActiveProjectKicad() || {};
  const direct = k.root || k.dir || k.hwRoot || k.path || '';
  if (direct) return String(direct);
  for (const d of [].concat(k.sheets || [], k.pcbs || [])) {
    if (d && d.file) return String(d.file).replace(/[\\/][^\\/]*$/, '');
  }
  return '';
}

/** 门禁：AI 是否已经解析过这个硬件工程（拿得到结果文件）。 */
async function hwParseReady() {
  const root = hwRootDir();
  if (!root) return { ready: false, reason: t('还没选中硬件工程') };
  try {
    const st = await eproject.aiParse.status(root);
    if (st && st.ok && st.hasResult) return { ready: true, root, status: st };
    return { ready: false, root, reason: t('需要先对硬件做一次 AI 解析') };
  } catch (e) {
    return { ready: false, root, reason: t('需要先对硬件做一次 AI 解析') };
  }
}

/** 门禁：当前模型能不能看图（拿不到能力信息时按能看图处理，发不出去引擎会报错）。 */
async function hwImageReady() {
  try {
    const sel = (typeof aiModelFromSelect === 'function' && aiModelFromSelect()) || aiDefaultModel();
    const caps = await eproject.mimo.modelCapabilities(sel ? { providerID: sel.providerID, modelID: sel.modelID } : {});
    if (caps && caps.attachment === false) return { ready: false, reason: t('当前模型不支持图像输入') };
    return { ready: true, caps };
  } catch (e) {
    return { ready: true, caps: null };
  }
}

/* ---------------------------------------------------------------- 发给 AI（④ 的窗口编排都在这） */

/** 保证某一侧 AI 窗口是开着的。 */
function hwEnsureSideOpen(side) {
  try {
    const dock = aiDockMode();
    if (side === 'right') { if (dock === 'left') applyAiDock('both', {}); }
    else if (dock === 'right') applyAiDock('both', {});
    else if (state.sidebarMode !== 'ai') applyAiDock(dock, { showLeft: true });
  } catch (e) { /* 打不开就退回当前窗口，别把动作丢了 */ }
}

function hwSideHasContent(side) {
  const w = aiWins[side];
  if (!w || !aiSideOpen(side)) return false;
  const st = w.state || {};
  if (!st.sessionId) return false;
  return !!(st.msgs && st.msgs.size > 0);
}

/**
 * 用户第四条：AI 动作来袭时怎么开窗口 ——
 *   当前对话没内容 → 就地解析；有内容 → 另一侧（没开就开、开着的空对话直接用）；
 *   两侧都有内容 → 在「功能栏另一侧」那个窗口里新开一个对话。
 * 返回实际用的窗口。
 */
function hwAiSideVisible(side) {
  try {
    if (aiSideOpen(side)) return true;
    // AI 弹窗里搬进去的那侧也算打开着的 AI 侧栏
    return !!(aiPop.open && aiPop.side === side);
  } catch { return false; }
}

/** 硬件区发送到 AI：已有打开的 AI 侧栏就直接用它（不新建对话）；左右两侧都开着 → 弹窗询问发左边还是右边；
 *  一侧都没开才打开当前侧。返回 {side, fresh} 或 null（用户取消选择）。 */
async function hwPickAiSide() {
  const open = AI_SIDES.filter(hwAiSideVisible);
  if (open.length >= 2) {
    const picked = await uiChooseAiSide();
    if (!picked) return null;
    aiFocus(picked);
    return { side: picked, fresh: false };
  }
  if (open.length === 1) {
    const side = open[0];
    aiFocus(side);
    return { side, fresh: false };
  }
  const cur = aiCur;
  hwEnsureSideOpen(cur);
  aiFocus(cur);
  return { side: cur, fresh: false };
}

/**
 * 把一段话（可带图）**放进 AI 输入框**，发不发由用户决定。
 * 用户 2026-10-26：「右键元器件发送AI窗口和框选，在发送给AI时，放到输入框内，
 * 是否发送由用户决定，不要直接发送」——所以这里只做开窗（④ 的规则照旧）+ 填输入框 + 挂附图，
 * 会话也不再提前建：用户真按了发送，aiSend 自己会建/续会话。
 * hidden（内置提示词的上下文）只进 draftHidden，输入框里不展示（2026-10-26「AI窗口不要展示
 * 内置的提示词」），发送时由 aiSend 拼进正文。
 * @param {{text:string, hidden?:string, images?:Array<{dataUrl:string,mime?:string,filename?:string}>}} payload
 */
async function hwPrefillAi(payload = {}) {
  const text = String(payload.text || '').trim();
  const hidden = String(payload.hidden || '').trim();
  if (!text) return { ok: false, error: t('没有内容') };
  const images = Array.isArray(payload.images) ? payload.images.filter((i) => i && i.dataUrl) : [];
  const pick = await hwPickAiSide();
  if (!pick) return { ok: false, cancelled: true };
  const side = pick.side;
  aiFocus(side);
  const { input } = aiEls();
  const cur = input && input.value ? String(input.value).trim() : '';
  if (input) input.value = cur ? `${cur}\n\n${text}` : text;
  if (hidden) aiState.draftHidden = [aiState.draftHidden, hidden].filter(Boolean).join('\n\n');
  if (images.length) {
    aiState.draftImgs = (aiState.draftImgs || []).concat(images);
    aiRenderDraftImgs(side);
  }
  if (input) {
    input.focus();
    try { input.selectionStart = input.selectionEnd = input.value.length; } catch (e) { /* 某些输入框不给设 */ }
  }
  return { ok: true, side };
}

/** 待发送附图画在输入框上方（每侧一份，× 可删）；发送成功后由 aiSend 清掉。 */
function aiRenderDraftImgs(side = aiCur) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const root = aiRoot(s);
  const box = root ? root.querySelector('#ai-draft-imgs') : null;
  if (!box) return;
  const imgs = aiWins[s].state.draftImgs || [];
  box.classList.toggle('hidden', !imgs.length);
  box.innerHTML = '';
  imgs.forEach((im, i) => {
    const chip = document.createElement('div');
    chip.className = 'ai-draft-img';
    chip.title = im.filename || '';
    const img = document.createElement('img');
    img.src = im.dataUrl;
    img.alt = im.filename || 'image';
    chip.appendChild(img);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ai-draft-x';
    x.title = t('移除');
    x.setAttribute('aria-label', t('移除'));
    x.textContent = '×';
    x.addEventListener('click', () => {
      const arr = aiWins[s].state.draftImgs || [];
      arr.splice(i, 1);
      aiWins[s].state.draftImgs = arr;
      aiRenderDraftImgs(s);
    });
    chip.appendChild(x);
    box.appendChild(chip);
  });
}

/* ===================== AI 附件：+ 添加文件（2026-11-25） =====================
 * 发送行左侧的 + 打开五组文件多选：当前工作区的原理图 / PCB / 软件工程的文件 /
 * 串口助手保存文件 / 调试界面保存文件。选中的文件发消息时内联带给模型。
 * 串口与调试记录默认不给 AI 读（AGENTS.md 同步写明「只读被附带的」）——
 * 所以这两组只有用户在这里 + 进来的才会随消息出现。 */
const AI_ATTACH_TEXT_EXT = new Set(['txt', 'log', 'csv', 'md', 'json', 'c', 'h', 'cpp', 'hpp', 'cc', 'py', 'js', 'ts', 'jsx', 'tsx', 'ino', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'html', 'css', 'sh', 'bat', 'ps1', 'kicad_sch', 'kicad_pcb', 'kicad_pro', 'sch', 'brd', 'net']);
const AI_ATTACH_IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);
const AI_ATTACH_OTHER_EXT = new Set(['txt', 'doc', 'docx', 'pdf', 'xls', 'xlsx', 'csv']);
const AI_ATTACH_GROUP_CAP = 200;          // 每组最多列这么多（软件工程文件可能很多）
const AI_ATTACH_INLINE_CAP = 48 * 1024;   // 单文件内联上限
const AI_ATTACH_TOTAL_CAP = 200 * 1024;   // 每条消息内联总量上限
const AI_ATTACH_MAX_IMAGES = 8;           // 单条消息最多图片数
const AI_ATTACH_MAX_IMAGE_BYTES = 10 * 1024 * 1024;       // 单张图最大 10MB
const AI_ATTACH_MAX_IMAGE_TOTAL = 24 * 1024 * 1024;       // 图片总大小上限 24MB
const AI_ATTACH_MAX_DRAFT_FILES = 40;     // 附件 chip 数量上限
const AI_ATTACH_PREVIEW_IMAGE_BYTES = 12 * 1024 * 1024;   // 预览图片最大 12MB
const AI_ATTACH_PREVIEW_TEXT_BYTES = 64 * 1024;           // 文本预览最多读 64KB
let aiAttachModalSide = '';               // 附件大弹窗当前服务哪个 AI 窗口（draftFiles 每侧一份）

function aiAttachExt(name) {
  return (String(name || '').split('.').pop() || '').toLowerCase();
}
function aiAttachFmtSize(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`;
  return v ? `${v} B` : '';
}
/** 附件目录统一挂在当前硬件工程下（和 技术手册/调试 同一套）；没有硬件工程就返回 ''。 */
function aiAttachHwRoot() {
  const hw = getActiveHw();
  return (hw && hw.rootDir) || '';
}
const AI_ATTACH_SUBDIR_EN = { 图片: 'Images', 技术手册: 'Datasheets', 其他文件: 'OtherFiles', 调试: 'Debug' };
function aiAttachDirName(base, sub) {
  const seg = AI_ATTACH_SUBDIR_EN[sub] || sub;
  return base ? `${base}/EProjectData/${seg}` : '';
}
async function aiAttachListDir(dir) {
  if (!dir) return [];
  const r = await eproject.fs.listDir(dir).catch(() => null);
  return r && r.ok ? (r.entries || []).filter((e) => !e.isDir) : [];
}

/** 小并发 map：避免大项目里 N 个软件工程串行 readTree。 */
async function aiMapLimit(items, limit, fn) {
  const list = Array.from(items || []);
  const out = new Array(list.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), list.length) }, worker));
  return out;
}

/** 收集八组候选。返回 [{ key, label, dir?, items: [{ path, name, sub, groupKey }] }]，
 *  组内按 mtime 新→旧；图片/技术手册/其他文件带目录，页底显示导入/打开文件夹。 */
async function aiAttachCandidates() {
  const hw = getActiveHw();
  const proj = getSelected();
  const base = (hw && hw.rootDir) || '';
  const groups = [];
  const filesOf = (list) => (list || []).map((s) => (typeof s === 'string' ? s : s && s.file)).filter(Boolean);
  const byMtimeDesc = (a, b) => (b.mtime || 0) - (a.mtime || 0);
  // ① 原理图 ② PCB：当前硬件工程登记过的文件
  groups.push({ key: 'sch', label: t('原理图'), items: filesOf(hw && hw.sheets).map((f) => ({ path: f, name: f.split(/[\\/]/).pop(), sub: '' })) });
  groups.push({ key: 'pcb', label: t('PCB'), items: filesOf(hw && hw.pcbs).map((f) => ({ path: f, name: f.split(/[\\/]/).pop(), sub: '' })) });
  // ③ 软件工程的文件：当前项目各软件根目录（跳过 EProject数据/调试 —— 那是串口/调试记录，只走 ④⑤）
  const swItems = [];
  const swRoots = ((proj && proj.software) || []).filter((s) => s && s.rootDir);
  const swTrees = await aiMapLimit(swRoots, 3, async (s) => ({
    s,
    tr: await eproject.fs.readTree(s.rootDir, {
      maxFiles: AI_ATTACH_GROUP_CAP * 4,
      maxNodes: 5000,
      maxDepth: 12,
    }).catch(() => null),
  }));
  for (const { s, tr } of swTrees) {
    if (!tr || !tr.ok) continue;
    for (const n of tr.nodes || []) {
      if (n.isDir) continue;
      if (/EProject(?:Data|数据)[\\/](?:Debug|调试)[\\/]/.test(n.path || '')) continue;
      const ext = (n.name.split('.').pop() || '').toLowerCase();
      if (!AI_ATTACH_TEXT_EXT.has(ext)) continue;
      // 路径不显示第一级（与工程名同名那级），从后面一级开始（2026-11-25）
      const relParts = n.path.slice(s.rootDir.length + 1).split(/[\\/]/);
      relParts.pop();
      const rootBase = String(s.rootDir).split(/[\\/]/).filter(Boolean).pop() || '';
      if (relParts.length && (relParts[0] === (s.name || '') || relParts[0] === rootBase)) relParts.shift();
      swItems.push({ path: n.path, name: n.name, sub: relParts.join(' / ') });
      if (swItems.length >= AI_ATTACH_GROUP_CAP) break;
    }
    if (swItems.length >= AI_ATTACH_GROUP_CAP) break;
  }
  groups.push({ key: 'sw', label: t('软件工程'), items: swItems });
  // 图片（2026-12-13）：<硬件工程>/EProject数据/图片/；导入的图片放这里，按时间新→旧
  const imgDir = aiAttachDirName(base, '图片');
  const imgItems = (await aiAttachListDir(imgDir))
    .filter((e) => AI_ATTACH_IMG_EXT.has(aiAttachExt(e.name)))
    .sort(byMtimeDesc).slice(0, AI_ATTACH_GROUP_CAP)
    .map((e) => ({
      path: e.path, name: e.name, size: e.size, groupKey: 'img',
      sub: [aiAttachExt(e.name).toUpperCase(), aiAttachFmtSize(e.size)].filter(Boolean).join(' · '),
    }));
  groups.push({ key: 'img', label: t('图片'), dir: imgDir, items: imgItems });
  // 技术手册（2026-12-12）：<硬件工程>/EProject数据/技术手册/ —— 每次打开弹窗都重新扫（用户要求看新增文件）
  const ds = hw && hw.rootDir ? await eproject.datasheet.scan(hw.rootDir).catch(() => null) : null;
  groups.push({
    key: 'ds',
    label: t('技术手册'),
    dir: (ds && ds.dir) || (hw && hw.rootDir ? `${hw.rootDir}/EProjectData/Datasheets` : ''),
    items: ((ds && ds.items) || []).map((e) => ({ path: e.path, name: e.name, size: e.size, sub: ['PDF', aiAttachFmtSize(e.size)].filter(Boolean).join(' · ') })),
  });
  // ④ 串口助手保存文件 ⑤ 调试界面保存文件：<硬件工程>/EProject数据/调试/
  //    ⑤=波形 png（2026-11-25「可选文件只有 png」）：同名 .json 不列出来，发送时自动随图带给 AI（用户无感知）
  const dir = hw && hw.rootDir ? `${hw.rootDir}/EProjectData/Debug` : '';
  const list = async (sub) => {
    const r = await eproject.fs.listDir(`${dir}/${sub}`).catch(() => null);
    return r && r.ok ? (r.entries || []).filter((e) => !e.isDir) : [];
  };
  const comm = (await list('Comm')).sort(byMtimeDesc);
  // 串口助手保存 = 文件名含 serial_terminal（新）或「串口终端」（历史遗留）
  const isSerial = (e) => /serial_terminal|串口终端/i.test(e.name);
  const serial = comm.filter(isSerial).slice(0, AI_ATTACH_GROUP_CAP)
    .map((e) => ({ path: e.path, name: e.name, sub: '通讯' }));
  const dbg = (await list('Waveforms')).filter((e) => /\.png$/i.test(e.name))
    .sort(byMtimeDesc).slice(0, AI_ATTACH_GROUP_CAP)
    .map((e) => ({ path: e.path, name: e.name, sub: '波形' }));
  groups.push({ key: 'serial', label: t('串口助手保存'), items: serial });
  groups.push({ key: 'dbg', label: t('调试界面保存'), items: dbg });
  // ⑦ 项目内的工程（2026-12-16 用户）：本项目台账里的全部硬件/软件工程，供 AI 参考/对比；
  //    工作区当前打开的（当前硬件工程 + 当前软件工程）打 opened=true，进弹窗时默认勾选。
  const projItems = [];
  const activeHw = getActiveHw();
  const activeSw = getActiveSw();
  const sameAsActive = (x, active) => !!(x && active && (x.id === active.id || (x.rootDir && active.rootDir && aiSamePath(x.rootDir, active.rootDir))));
  for (const h of ((proj && proj.hardware) || [])) {
    const rootPath = h.rootDir || (h.projectFile ? dirname(h.projectFile) : '') || h.projectFile || '';
    if (!rootPath) continue;
    const name = h.name || (h.projectFile ? basename(h.projectFile) : '') || basename(rootPath) || t('未关联');
    const opened = sameAsActive(h, activeHw);
    projItems.push({
      path: rootPath,
      name,
      groupKey: 'proj',
      projectKind: 'hw',
      projectFile: h.projectFile || '',
      opened,
      sub: [t('硬件工程'), opened ? t('工作区已打开') : '', shortPath(h.projectFile || rootPath, 50)].filter(Boolean).join(' · '),
    });
  }
  for (const sw of ((proj && proj.software) || [])) {
    const rootPath = sw.rootDir || '';
    if (!rootPath) continue;
    const name = sw.name || basename(rootPath) || t('未关联');
    const opened = sameAsActive(sw, activeSw);
    projItems.push({
      path: rootPath,
      name,
      groupKey: 'proj',
      projectKind: 'sw',
      projectFile: '',
      opened,
      sub: [t('软件工程'), opened ? t('工作区已打开') : '', shortPath(rootPath, 50)].filter(Boolean).join(' · '),
    });
  }
  groups.push({ key: 'proj', label: t('项目内的工程'), items: projItems });
  // ⑥ 其他文件（2026-12-13）：txt / word / pdf / excel / csv，<硬件工程>/EProject数据/其他文件/
  const otherDir = aiAttachDirName(base, '其他文件');
  const otherItems = (await aiAttachListDir(otherDir))
    .filter((e) => AI_ATTACH_OTHER_EXT.has(aiAttachExt(e.name)))
    .sort(byMtimeDesc).slice(0, AI_ATTACH_GROUP_CAP)
    .map((e) => ({
      path: e.path, name: e.name, size: e.size, groupKey: 'other',
      sub: [aiAttachExt(e.name).toUpperCase(), aiAttachFmtSize(e.size)].filter(Boolean).join(' · '),
    }));
  groups.push({ key: 'other', label: t('其他文件'), dir: otherDir, items: otherItems });
  return groups;
}

/** 外部文件直接拖入 / 粘贴到 AI 输入框（2026-12-13）：
 *  路径来自 webUtils（Electron 33 不再给 File.path），统一挂进 draftFiles，发消息时照常内联/带路径。
 *  返回实际新增数量；无路径的文件忽略。 */
function aiExternalPathOf(file) {
  if (!file) return '';
  try {
    const p = eproject.webUtils && eproject.webUtils.pathForFile
      ? eproject.webUtils.pathForFile(file)
      : file.path;
    return String(p || '');
  } catch { return ''; }
}
async function aiAddExternalPaths(side, paths) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s] && aiWins[s].state;
  if (!st) return 0;
  st.draftFiles = st.draftFiles || [];
  const input = (paths || []).map((p) => String(p || '')).filter(Boolean);
  if (!input.length) return 0;
  // 外部绝对路径先交给主进程登记/复制到项目内；fs IPC 只读项目根，避免把任意路径暴露给渲染层。
  const hwRoot = (getActiveHw() && getActiveHw().rootDir) || '';
  let staged = null;
  try {
    staged = await eproject.attach.stage({ hwRoot, paths: input });
  } catch { /* fallback below */ }
  if (staged && !staged.ok) {
    toast(t('未关联硬件工程，无法添加外部文件'), 'err');
    return 0;
  }
  let candidates = input.map((p) => ({ path: p, name: p.split(/[\\/]/).pop() || p }));
  if (staged && staged.ok) {
    candidates = (staged.items || []).map((it) => ({ path: it.path, name: it.name || String(it.path).split(/[\\/]/).pop(), copied: it.copied }));
  }
  let added = 0;
  const skipped = [];
  for (const c of candidates) {
    const p = String(c.path || '');
    if (!p) continue;
    if (st.draftFiles.length >= AI_ATTACH_MAX_DRAFT_FILES) { skipped.push(c.name || p); continue; }
    if (st.draftFiles.some((f) => f.path === p)) continue;
    st.draftFiles.push({ path: p, name: c.name || p, group: t('外部文件') });
    added += 1;
  }
  if (added) {
    aiRenderDraftFiles(s);
    const E = aiEls();
    if (E.input) E.input.focus();
  }
  if (skipped.length) toast(t('以下文件超出附件数量上限，已跳过：{names}', { names: skipped.slice(0, 3).join('、') }), 'err');
  else if (staged && Array.isArray(staged.skipped) && staged.skipped.length) {
    toast(t('以下文件过大，已跳过：{names}', { names: staged.skipped.slice(0, 3).join('、') }), 'err');
  }
  return added;
}
function aiAddExternalFiles(side, files) {
  const list = Array.from(files || []);
  const paths = [];
  for (const f of list) {
    const p = aiExternalPathOf(f);
    if (p) paths.push(p);
  }
  return aiAddExternalPaths(side, paths);
}
/** text/uri-list（资源管理器复制文件时常见）→ 本地路径 */
function aiUriListPaths(text) {
  return String(text || '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^file:\/\//i.test(line))
    .map((line) => {
      try {
        const u = new URL(line);
        let p = decodeURIComponent(u.pathname || '');
        if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
        return p.replace(/\//g, '\\');
      } catch { return ''; }
    })
    .filter(Boolean);
}


/** 「项目内的工程」附件条目：路径是工程目录（硬件另带 .kicad_pro 工程文件），发送时只给路径不内联。 */
function aiAttachProjectDraft(it) {
  return {
    path: it.path,
    name: it.name,
    group: t('项目内的工程'),
    kind: 'project',
    projectKind: it.projectKind || '',
    projectFile: it.projectFile || '',
    opened: !!it.opened,
  };
}

/** 进弹窗时把工作区已打开的工程默认加进附件列表（已存在同路径不重复加）。 */
function aiAttachSeedOpenedProjects(side, groups) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s] && aiWins[s].state;
  const g = Array.isArray(groups) ? groups.find((x) => x.key === 'proj') : null;
  if (!st || !g) return false;
  const arr = (st.draftFiles || []).slice();
  let changed = false;
  for (const it of g.items || []) {
    if (!it.opened) continue;
    if (arr.some((f) => f.path === it.path)) continue;
    if (arr.length >= AI_ATTACH_MAX_DRAFT_FILES) break;
    arr.push(aiAttachProjectDraft(it));
    changed = true;
  }
  if (changed) {
    st.draftFiles = arr;
    aiRenderDraftFiles(s);
  }
  return changed;
}

/** + 打开附件大弹窗（2026-11-25「做成大弹窗，不同内容分页显示，文件需要预览」）。
 *  九个分页（原理图 / PCB / 软件工程 / 图片 / 技术手册 / 串口助手保存 / 调试界面保存 / 项目内的工程 / 其他文件），左列表右预览。
 *  归属哪个 AI 窗口由 side 记住（draftFiles 是每侧一份）。 */
function aiOpenAttachModal(side) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s].state;
  aiAttachModalSide = s;
  if (typeof st.attachTabKey !== 'string') st.attachTabKey = 'sch';
  if (!st.attachPreviewCache) st.attachPreviewCache = {};
  const m = $('#ai-attach-modal');
  if (m) m.classList.remove('hidden');
  // 用户 2026-12-12：每次打开都重新扫一遍（技术手册目录可能有新文件）；不再用 attachGroups 缓存。
  st.attachGroups = 'loading';
  aiRenderAttachModal(s);
  aiAttachCandidates().then((g) => {
    st.attachGroups = g;
    aiRenderAttachModal(s);
  }).catch(() => {
    st.attachGroups = [];
    aiRenderAttachModal(s);
  });
}

/** 关闭附件大弹窗（Esc / 点空白 / ✕ / 完成）。 */
function aiCloseAttachModal() {
  const m = $('#ai-attach-modal');
  if (m && !m.classList.contains('hidden')) {
    m.classList.add('hidden');
    if (aiAttachModalSide) aiRenderDraftFiles(aiAttachModalSide);
  }
}

/** 弹窗内容：页签行 + 文件区（列表在上、导入/打开文件夹在下）+ 预览壳 + 已选数。 */
function aiUpdateAttachCount(side) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s] && aiWins[s].state;
  const count = $('#ai-attach-count');
  if (!count || !st) return;
  const selN = (st.draftFiles || []).length;
  count.textContent = selN ? t('已选 {n}', { n: selN }) : '';
}

/** 只移动高亮，不重建整个附件列表（勾选/预览时避免 200 行 DOM 重排）。 */
function aiMarkAttachPreviewRow(side) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s] && aiWins[s].state;
  const list = $('#ai-attach-list');
  if (!list || !st) return;
  const active = st.attachPreview && st.attachPreview.path;
  for (const row of list.querySelectorAll('.ai-attach-row')) {
    row.classList.toggle('preview', !!active && row.dataset.path === active);
  }
}

/** 预览缓存按条目数和总字节双重限额，避免大图长期占内存。 */
function aiPutAttachPreview(st, key, data) {
  if (!st.attachPreviewCache) st.attachPreviewCache = {};
  const cache = st.attachPreviewCache;
  const sizeOf = (d) => {
    if (!d) return 0;
    if (d.bytes) return Number(d.bytes) || 0;
    if (d.dataUrl) return Math.ceil(String(d.dataUrl).length * 0.75);
    if (d.text) return String(d.text).length;
    return 0;
  };
  const maxEntries = 24;
  const maxBytes = 24 * 1024 * 1024;
  delete cache[key];
  const keys = Object.keys(cache);
  let total = keys.reduce((n, k) => n + sizeOf(cache[k]), 0);
  while (keys.length && (keys.length >= maxEntries || total + sizeOf(data) > maxBytes)) {
    const k = keys.shift();
    total -= sizeOf(cache[k]);
    delete cache[k];
  }
  cache[key] = data;
}

function aiRenderAttachModal(side) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s].state;
  const groups = st.attachGroups;
  const tabs = $('#ai-attach-tabs');
  const list = $('#ai-attach-list');
  if (!tabs || !list) return;
  aiUpdateAttachCount(s);
  // 页签
  tabs.innerHTML = '';
  const gs = Array.isArray(groups) ? groups : [];
  // 2026-12-16 修：attachGroups='loading' 时这里曾把 activeKey 回落成 sch 并写回 st.attachTabKey，
  // 导致任何页签点导入/取消（后面都会 rescan → loading）就跳回「原理图」。加载中保留原页签。
  const savedKey = (typeof st.attachTabKey === 'string' && st.attachTabKey) ? st.attachTabKey : 'sch';
  const hasTabs = gs.length > 0;
  const activeKey = hasTabs
    ? (gs.some((g) => g.key === savedKey) ? savedKey : ((gs[0] && gs[0].key) || 'sch'))
    : savedKey;
  if (hasTabs) st.attachTabKey = activeKey;
  gs.forEach((g) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ai-attach-tab' + (activeKey === g.key ? ' active' : '');
    b.textContent = `${g.label}（${g.items.length}）`;
    b.addEventListener('click', () => {
      st.attachTabKey = g.key;
      if (g.key === 'proj') st.attachPreview = null;
      aiRenderAttachModal(s);
    });
    tabs.appendChild(b);
  });
  // 当前页：列表在上，导入/打开文件夹在底部（2026-12-13 用户）
  list.innerHTML = '';
  if (!Array.isArray(groups)) {
    const l = document.createElement('div');
    l.className = 'ai-attach-empty';
    l.textContent = t('加载中');
    list.appendChild(l);
  } else {
    const g = gs.find((x) => x.key === activeKey) || gs[0] || { items: [] };
    const hwRoot = aiAttachHwRoot();
    const canImport = ['ds', 'img', 'other'].indexOf(g.key) >= 0;
    const rescan = async () => {
      const st2 = aiWins[s].state;
      st2.attachGroups = 'loading';
      aiRenderAttachModal(s);
      st2.attachGroups = await aiAttachCandidates().catch(() => []);
      aiRenderAttachModal(s);
    };
    const rows = document.createElement('div');
    rows.className = 'ai-attach-rows';
    const selected = new Set((st.draftFiles || []).map((f) => f.path));
    if (!g.items.length) {
      const e = document.createElement('div');
      e.className = 'ai-attach-empty';
      e.textContent = t('无');
      rows.appendChild(e);
    }
    for (const it of g.items) {
      const row = document.createElement('div');
      const isProjRow = g.key === 'proj';
      // 工作区已打开的工程：默认勾选、锁定不可取消（灰色勾）；其它工程仍可勾选
      const isLocked = isProjRow && !!it.opened;
      row.className = 'ai-attach-row' + (isProjRow ? ' proj-row' : '')
        + (st.attachPreview && st.attachPreview.path === it.path ? ' preview' : '');
      row.dataset.path = it.path;
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      if (isLocked) {
        cb.checked = true;
        cb.disabled = true;
        cb.className = 'locked';
        cb.title = t('工作区已打开的工程默认附带，不能取消');
      } else {
        cb.checked = selected.has(it.path);
        cb.addEventListener('change', () => {
          const arr = aiWins[s].state.draftFiles || [];
          const idx = arr.findIndex((f) => f.path === it.path);
          if (cb.checked && idx < 0) {
            if (arr.length >= AI_ATTACH_MAX_DRAFT_FILES) {
              cb.checked = false;
              toast(t('最多添加 {n} 个附件', { n: AI_ATTACH_MAX_DRAFT_FILES }), 'err');
              return;
            }
            arr.push(isProjRow
              ? aiAttachProjectDraft(it)
              : { path: it.path, name: it.name, group: g.label });
          } else if (!cb.checked && idx >= 0) arr.splice(idx, 1);
          aiWins[s].state.draftFiles = arr;
          aiRenderDraftFiles(s);
          aiUpdateAttachCount(s);
        });
      }
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = it.name;
      row.appendChild(cb);
      row.appendChild(nm);
      // 项目内的工程不要工程名下面的小字（2026-12-16 用户）
      if (!isProjRow) {
        const pth = document.createElement('span');
        pth.className = 'pth';
        pth.textContent = it.sub || '';
        row.appendChild(pth);
      }
      // 其他文件里的 PDF：一键拷进技术手册目录（2026-12-13 用户第 6 条）
      if (g.key === 'other' && /\.pdf$/i.test(it.name)) {
        const toDs = document.createElement('button');
        toDs.type = 'button';
        toDs.className = 'ai-attach-row-act';
        toDs.textContent = t('发送至技术手册');
        toDs.disabled = !hwRoot;
        toDs.title = hwRoot ? t('发送至技术手册') : t('未关联硬件工程');
        toDs.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!hwRoot) return;
          await eproject.datasheet.import(hwRoot, [it.path]).catch(() => null);
          toast(t('已发送至技术手册'), 'ok');
          await rescan();
        });
        row.appendChild(toDs);
      }
      // 点行=预览（勾选框/转存按钮自己管）；项目内的工程右侧不显示任何内容（2026-12-16 用户）
      if (!isProjRow) {
        row.addEventListener('click', (e) => {
          if (e.target === cb || (e.target && e.target.classList && e.target.classList.contains('ai-attach-row-act'))) return;
          aiAttachPreview(s, Object.assign({}, it, { groupKey: g.key }));
        });
      }
      rows.appendChild(row);
    }
    list.appendChild(rows);
    // 底部动作条：技术手册 / 图片 / 其他文件都用同一个位置、同一种布局
    if (canImport || g.dir) {
      const bar = document.createElement('div');
      bar.className = 'ai-attach-actions';
      const dirEl = document.createElement('div');
      dirEl.className = 'ai-attach-dir';
      const shownDir = String(g.dir || '').replace(/[\\/]+/g, '\\');
      dirEl.textContent = shownDir ? `目录：${shownDir}` : t('未关联硬件工程');
      dirEl.title = g.dir || '';
      const imp = document.createElement('button');
      imp.type = 'button';
      imp.className = 'btn small';
      imp.disabled = !g.dir;
      if (g.key === 'ds') imp.textContent = t('导入 PDF…');
      else if (g.key === 'img') imp.textContent = t('导入图片…');
      else if (g.key === 'other') imp.textContent = t('导入文件…');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'btn small ghost';
      open.textContent = t('打开文件夹');
      open.disabled = !g.dir;
      imp.addEventListener('click', async () => {
        if (!g.dir) return;
        if (g.key === 'ds') {
          await eproject.datasheet.import(hwRoot).catch(() => null);
        } else if (g.key === 'img') {
          const res = await eproject.attach.import({
            dir: g.dir,
            title: t('导入图片…'),
            filters: [{ name: t('图片'), extensions: Array.from(AI_ATTACH_IMG_EXT) }],
          }).catch(() => null);
          if (res && Array.isArray(res.skipped) && res.skipped.length) {
            toast(t('以下文件过大，已跳过：{names}', { names: res.skipped.slice(0, 3).join('、') }), 'err');
          }
        } else if (g.key === 'other') {
          const res = await eproject.attach.import({
            dir: g.dir,
            title: t('导入文件…'),
            filters: [{ name: t('其他文件'), extensions: Array.from(AI_ATTACH_OTHER_EXT) }],
          }).catch(() => null);
          if (res && Array.isArray(res.skipped) && res.skipped.length) {
            toast(t('以下文件过大，已跳过：{names}', { names: res.skipped.slice(0, 3).join('、') }), 'err');
          }
        }
        st.attachPreviewCache = {};
        await rescan();
      });
      open.addEventListener('click', async () => {
        if (g.key === 'ds') await eproject.datasheet.reveal(hwRoot).catch(() => null);
        else await eproject.attach.reveal(g.dir).catch(() => null);
      });
      bar.appendChild(dirEl);
      bar.appendChild(imp);
      bar.appendChild(open);
      list.appendChild(bar);
    }
  }
  if (st.attachTabKey === 'proj') {
    // 项目内的工程：右侧不显示任何内容（2026-12-16 用户）
    const pvBox = $('#ai-attach-preview');
    if (pvBox) pvBox.innerHTML = '';
  } else {
    aiRenderAttachPreview(s);
  }
}

/** 原理图/PCB → SVG（复用工作区的 hwSvgCache；探针可覆盖本函数做替身）。 */
async function aiAttachKicadSvg(filePath, kind) {
  let r = hwSvgCache.get(filePath);
  if (!r) {
    r = await eproject.kicad.exportSvg(filePath, kind).catch(() => null);
    if (r && typeof r.svg === 'string') r.svg = stripSvgExportTitle(r.svg);
    if (r) hwSvgCache.set(filePath, r);
  }
  return r || { ok: false };
}

/** 点文件行 → 右侧预览：文本直接显示，波形 png 走 debug.readRecord，原理图/PCB 出 SVG 缩略图。 */
async function aiAttachPreview(side, item) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s].state;
  st.attachPreview = { path: item.path, name: item.name, loading: true };
  aiMarkAttachPreviewRow(s);
  aiRenderAttachPreview(s);
  if (!st.attachPreviewCache) st.attachPreviewCache = {};
  let data = st.attachPreviewCache[item.path];
  if (!data) {
    const ext = aiAttachExt(item.path);
    const groupKey = item.groupKey || '';
    if (groupKey === 'proj') {
      data = { type: 'project', kind: item.projectKind || '', path: item.path, projectFile: item.projectFile || '', opened: !!item.opened };
    } else if (AI_ATTACH_IMG_EXT.has(ext) && groupKey !== 'dbg') {
      // 图片页/其他页的图片：二进制 → data URL（2026-12-13）；先看大小，绝不整读超大图
      let fst = null;
      try { fst = await eproject.fs.stat(item.path); } catch { /* ignore */ }
      if (fst && fst.ok && fst.isFile && fst.size > AI_ATTACH_PREVIEW_IMAGE_BYTES) {
        data = { type: 'none', reason: 'too-large', bytes: fst.size };
      } else {
        const r = await eproject.fs.readDataUrl(item.path, { maxBytes: AI_ATTACH_PREVIEW_IMAGE_BYTES }).catch(() => null);
        data = r && r.ok && r.dataUrl ? { type: 'img', dataUrl: r.dataUrl, bytes: r.bytes || 0 } : { type: 'none' };
      }
    } else if (/\.png$/i.test(item.path)) {
      const hwRoot = (getActiveHw() && getActiveHw().rootDir) || '';
      const r = hwRoot
        ? await eproject.debug.readRecord({ hwRoot, kind: '波形', file: item.name }).catch(() => null)
        : null;
      data = r && r.ok && r.dataUrl ? { type: 'img', dataUrl: r.dataUrl } : { type: 'none' };
    } else if (ext === 'pdf') {
      // PDF 不在弹窗里渲染，发送时按文件路径带给 AI（AI 用 pdf 技能读）
      data = { type: 'pdf', bytes: item.size || 0, groupKey };
    } else if (['doc', 'docx', 'xls', 'xlsx'].indexOf(ext) >= 0) {
      // Word / Excel：同样按路径带给 AI（AI 用 docx / xlsx 技能读）
      data = { type: 'office', bytes: item.size || 0, groupKey };
    } else if (/\.(kicad_sch|kicad_pcb|sch|brd)$/i.test(item.path)) {
      // 原理图/PCB：SVG 缩略图（2026-11-25「图像显示、缩略图、不能滚轮放大」）——
      // 用 <img> 而不是工作区那套 setupZoomablePreview（那套自带滚轮缩放/拖拽）
      const kind = /\.(kicad_pcb|brd)$/i.test(item.path) ? 'pcb' : 'sch';
      const r = await aiAttachKicadSvg(item.path, kind);
      data = r && r.ok && r.svg
        ? { type: 'img', dataUrl: 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(r.svg))) }
        : { type: 'none' };
    } else {
      // 文本只读前 64KB：大日志/大源码不整份进主进程
      const r = await eproject.fs.readFileHead(item.path, AI_ATTACH_PREVIEW_TEXT_BYTES).catch(() => null);
      if (r && r.ok && typeof r.content === 'string') {
        data = { type: 'text', text: r.content, bytes: r.size || r.content.length, cut: !!r.truncated };
      } else {
        data = { type: 'none' };
      }
    }
    aiPutAttachPreview(st, item.path, data);
  }
  st.attachPreview = { path: item.path, name: item.name, data };
  aiMarkAttachPreviewRow(s);
  aiRenderAttachPreview(s);
}

/** 预览区渲染：文件名 + 大小 → 文本 / 图 / 占位。 */
function aiRenderAttachPreview(side) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s].state;
  const box = $('#ai-attach-preview');
  if (!box) return;
  const pv = st.attachPreview;
  box.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'ai-attach-pv-head';
  const nm = document.createElement('span');
  nm.className = 'ai-attach-pv-name';
  nm.textContent = pv ? pv.name : t('预览');
  head.appendChild(nm);
  if (pv && pv.data && pv.data.bytes) {
    const sz = document.createElement('span');
    sz.className = 'ai-attach-pv-size';
    sz.textContent = pv.data.bytes > 1024 ? `${(pv.data.bytes / 1024).toFixed(1)} KB` : `${pv.data.bytes} B`;
    head.appendChild(sz);
  }
  box.appendChild(head);
  const body = document.createElement('div');
  body.className = 'ai-attach-pv-body';
  if (!pv || pv.loading) {
    const e = document.createElement('div');
    e.className = 'ai-attach-empty';
    e.textContent = pv && pv.loading ? t('加载中') : '';
    body.appendChild(e);
  } else if (pv.data.type === 'text') {
    const pre = document.createElement('pre');
    pre.textContent = pv.data.text + (pv.data.cut ? '\n…（截断）' : '');
    body.appendChild(pre);
  } else if (pv.data.type === 'img') {
    const img = document.createElement('img');
    img.className = 'ai-attach-pv-thumb';
    img.src = pv.data.dataUrl;
    img.alt = pv.name;
    body.appendChild(img);
    // 缩略图不许滚轮放大（2026-11-25）
    body.addEventListener('wheel', (e) => { if (e.preventDefault) e.preventDefault(); }, { passive: false });
  } else if (pv.data.type === 'pdf') {
    const e = document.createElement('div');
    e.className = 'ai-attach-empty';
    e.textContent = pv.data.groupKey === 'other'
      ? t('PDF 文件（发送时按文件路径带给 AI）')
      : t('PDF 技术手册（发送时按文件路径带给 AI）');
    body.appendChild(e);
    if (pv.path) {
      const p = document.createElement('div');
      p.className = 'ai-attach-pv-path';
      p.textContent = pv.path;
      body.appendChild(p);
    }
  } else if (pv.data.type === 'project') {
    const info = document.createElement('div');
    info.className = 'ai-attach-pv-info';
    const kindText = pv.data.kind === 'hw' ? t('硬件工程') : t('软件工程');
    const lines = [
      `${kindText}${pv.data.opened ? ' · ' + t('工作区已打开') : ''}`,
      `${t('路径')}：${pv.data.path}`,
    ];
    if (pv.data.projectFile && !aiSamePath(pv.data.projectFile, pv.data.path)) lines.push(`${t('工程文件')}：${pv.data.projectFile}`);
    info.textContent = lines.join('\n');
    body.appendChild(info);
  } else if (pv.data.type === 'office') {
    const e = document.createElement('div');
    e.className = 'ai-attach-empty';
    e.textContent = t('Word / Excel 文档（发送时按文件路径带给 AI）');
    body.appendChild(e);
    if (pv.path) {
      const p = document.createElement('div');
      p.className = 'ai-attach-pv-path';
      p.textContent = pv.path;
      body.appendChild(p);
    }
  } else {
    const e = document.createElement('div');
    e.className = 'ai-attach-empty';
    e.textContent = pv.data.reason === 'too-large'
      ? t('文件过大（{size}），不加载预览', { size: aiAttachFmtSize(pv.data.bytes || 0) })
      : t('无');
    body.appendChild(e);
  }
  box.appendChild(body);
}

/** 待发送附件芯片画在输入框上方（每侧一份，× 可删）；发送成功后由 aiSend 清掉。 */
function aiRenderDraftFiles(side = aiCur) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const root = aiRoot(s);
  const box = root ? root.querySelector('#ai-draft-files') : null;
  if (!box) return;
  const files = aiWins[s].state.draftFiles || [];
  box.classList.toggle('hidden', !files.length);
  box.innerHTML = '';
  files.forEach((f, i) => {
    const chip = document.createElement('div');
    chip.className = 'ai-draft-file';
    chip.title = f.path || '';
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = f.name || '';
    chip.appendChild(nm);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ai-draft-x';
    x.title = t('移除');
    x.setAttribute('aria-label', t('移除'));
    x.textContent = '×';
    x.addEventListener('click', () => {
      const arr = aiWins[s].state.draftFiles || [];
      arr.splice(i, 1);
      aiWins[s].state.draftFiles = arr;
      aiRenderDraftFiles(s);
    });
    chip.appendChild(x);
    box.appendChild(chip);
  });
  aiUpdateAttachCount(s);
  aiSyncAttachChecks(s);
}

function aiSyncAttachChecks(side) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s] && aiWins[s].state;
  const list = $('#ai-attach-list');
  if (!st || !list) return;
  const selected = new Set((st.draftFiles || []).map((f) => f.path));
  for (const row of list.querySelectorAll('.ai-attach-row')) {
    const cb = row.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = selected.has(row.dataset.path);
  }
}

/** 待发送元器件 chip（右键「发送至AI窗口」，2026-11-26）：和文件 chip 同款，× 可删。
 *  2026-12-14 用户：删掉超过 10 个的折叠功能；框选批次显示为一枚「框选N」chip，点击看局部图；
 *  单个器件 chip 点击在硬件区定位/居中高亮。 */
function aiRenderDraftParts(side = aiCur) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const root = aiRoot(s);
  const box = root ? root.querySelector('#ai-draft-parts') : null;
  if (!box) return;
  const st = aiWins[s].state;
  const parts = st.draftParts || [];
  box.classList.toggle('hidden', !parts.length);
  box.innerHTML = '';
  parts.forEach((p, i) => {
    const chip = document.createElement('div');
    chip.className = 'ai-draft-file';
    const canClick = !!(p.box || p.comp);
    if (canClick) chip.classList.add('clickable');
    chip.title = p.box ? t('点击查看选中的元器件') : (p.comp ? t('点击在原理图中定位') : (p.info || ''));
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = p.label || '';
    chip.appendChild(nm);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ai-draft-x';
    x.title = t('移除');
    x.setAttribute('aria-label', t('移除'));
    x.textContent = '×';
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      const arr = aiWins[s].state.draftParts || [];
      arr.splice(i, 1);
      aiWins[s].state.draftParts = arr;
      aiRenderDraftParts(s);
    });
    chip.appendChild(x);
    if (canClick) {
      chip.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('.ai-draft-x')) return;
        if (p.box) hwOpenBoxModal(p.box);
        else if (p.comp) hwJumpToPart(p.comp).catch(() => {});
      });
    }
    box.appendChild(chip);
  });
  aiUpdatePartsCount(s); // 计数跟 chip 实时走（2026-11-29 追加②：删一条也要 N→N-1）
}

/** chip 计数行（2026-11-29 追加①②）：「已选 N 个参考」＝当前挂着的器件 chip 数，
 *  增/删/清空都从 draftParts 重算——不再是一次性写死的提示。 */
function aiUpdatePartsCount(side) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s] && aiWins[s].state;
  if (!st) return;
  const n = (st.draftParts || []).length;
  st.hint = n ? t('已选 {n} 个参考', { n }) : '';
  const root = aiRoot(s);
  const hint = root ? root.querySelector('#ai-hint') : null;
  if (hint) hint.textContent = st.hint;
}

/** 右键 chip 栏弹菜单（2026-11-29 用户 ⑤）：一键清空文件/器件 chip，清空前二次确认。 */
function aiDraftClearMenu(side, e) {
  const s = AI_SIDES.indexOf(side) >= 0 ? side : aiCur;
  const st = aiWins[s] && aiWins[s].state;
  if (!st) return;
  const n = (st.draftFiles || []).length + (st.draftParts || []).length;
  if (!n) return; // 空的没有可清的
  hwMenuShow({
    items: [{ label: t('一键清空'), run: () => { aiDraftClearAsk(s); } }],
  }, e.clientX, e.clientY);
}

async function aiDraftClearAsk(s) {
  if (!(await uiConfirm(t('清空全部文件和器件？')))) return;
  aiFocus(s);
  aiWins[s].state.draftFiles = [];
  aiWins[s].state.draftParts = [];
  aiWins[s].state.draftBoxSeq = 0;
  aiRenderDraftFiles(s);
  aiRenderDraftParts(s); // 顺带把计数清零（aiUpdatePartsCount）
  toast(t('已清空'), 'ok');
}

/** 「发送至AI窗口」/框选批量（2026-11-26）：把一个或多个器件挂成输入框上方的 chip，发不发由用户决定。
 *  用户 2026-12-14：
 *  - 单个器件：chip 用 hwPartAiLabel（U 显示值，其他显示位号），点击 chip 在图里居中高亮；
 *  - 框选（opts.box）：整个框只挂一枚 chip（「框选N」/「框选<U值> N」），点击弹局部原理图。 */
async function hwSendPartsToAi(hitList, kind, docFile, opts = {}) {
  const list = (hitList || []).filter(Boolean);
  if (!list.length) return;
  const pick = await hwPickAiSide();
  if (!pick) return;
  const side = pick.side;
  aiFocus(side);
  const st = aiWins[side].state;
  st.draftParts = st.draftParts || [];
  if (opts.box) {
    const seq = (Number(st.draftBoxSeq) || 0) + 1;
    st.draftBoxSeq = seq;
    const label = hwBoxAiLabel(list, seq);
    const infos = list.map((it) => hwPartInfo(it, kind, docFile).info).filter(Boolean);
    const info = [t('框选器件（{n} 个）', { n: list.length }), ...infos].join('\n');
    const box = { label, kind, file: docFile || '', items: list, mm: opts.mm || null, seq };
    st.draftParts.push({ key: `box@@${docFile || ''}@@${seq}@@${Date.now()}`, label, info, box });
    aiRenderDraftParts(side);
    const { input } = aiEls();
    if (input) input.focus();
    return;
  }
  for (const hit of list) {
    const { label, info } = hwPartInfo(hit, kind, docFile);
    const key = `${hit && hit.ref ? hit.ref : ''}@@${docFile || ''}`;
    if (!st.draftParts.some((p) => p.key === key)) {
      st.draftParts.push({
        key,
        label,
        info,
        comp: { ref: hit && hit.ref || '', kind, file: docFile || '' },
      });
    }
  }
  aiRenderDraftParts(side);
  const { input } = aiEls();
  if (input) input.focus();
}
async function hwSendPartToAi(hit, kind, docFile) {
  return hwSendPartsToAi([hit], kind, docFile);
}

/** 框（毫米坐标）里的器件：与框相交的都收（跳过 GND，跟点选同口径）——框选批量用（2026-11-26）。 */
function hwItemsInBox(file, mmBox) {
  const items = hwGeomOf({ file });
  const out = [];
  const slop = 0.35;
  for (const c of items) {
    if (!c || !Number.isFinite(c.x) || hwIsGnd(c)) continue;
    const b = hwItemBox(c, true);
    if ((b.x - slop) < mmBox.x1 && (b.x + b.w + slop) > mmBox.x0 && (b.y - slop) < mmBox.y1 && (b.y + b.h + slop) > mmBox.y0) out.push(c);
  }
  return out;
}

/**
 * 不用弹窗的一行状态：写进 AI 窗口自己的提示行（那里本来就是提示用的）。
 */
function hwToastLine(msg) {
  try { aiSetHint(String(msg || '')); } catch (e) { /* ignore */ }
}

/**
 * 用户 2026-10-10：「需要解析一次的提示，放在对话栏里面，以对话的形式发送，这样会明显一点」。
 * 把一句话作为**对话消息**放进 AI 窗口（底部提示行太不显眼了）。
 * 角色用「提示」而不是 assistant —— 渲染上是气泡，但标签不是「AI」，不会被误当成 AI 的回答；
 * 消息 id 用 notice- 前缀，不参与 user 回声去重（aiDropLocalUserDuplicates 只认 user / local-）。
 */
async function hwNoticeInChat(text) {
  const msg = String(text || '').trim();
  if (!msg) return false;
  let side = aiCur;
  try {
    const pick = await hwPickAiSide();   // 已开的侧栏直接用；两边都开时弹窗选边；没开才打开
    if (!pick) return false;
    side = pick.side;
  } catch (e) { /* 开不动就退到当前窗口 */ }
  aiFocus(side);
  // ⚠️ 不能在引擎没就绪时 await aiNewSession()：它会一直等到引擎超时（现在 300s），提示迟迟出不来。
  // 引擎就绪才建会话；没就绪就直接把话放进消息列表渲染出来（本地消息，不需要会话也能显示）。
  if (!aiState.sessionId && aiState.engineReady) {
    try { await aiNewSession(); aiFocus(side); } catch (e) { /* 建会话失败也照样把话放上去 */ }
  }
  const localId = `notice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const m = aiUpsertMessage(localId, { role: t('提示') });
  m.parts.set(`${localId}-t`, { id: `${localId}-t`, type: 'text', text: msg });
  aiSetHint('');
  aiRenderMessages();
  aiRenderStatus();
  return true;
}

/* ---------------------------------------------------------------- ② 右键菜单 */

let hwMenuEl = null;
let hwMenuIdx = -1;

function hwMenuHide() {
  if (hwMenuEl) { hwMenuEl.remove(); hwMenuEl = null; hwMenuIdx = -1; }
  document.removeEventListener('mousedown', hwMenuOutside, true);
  window.removeEventListener('blur', hwMenuHide);
  document.removeEventListener('keydown', hwMenuKeys, true);
  hwMenuTipHide();
}

function hwMenuOutside(e) {
  if (hwMenuEl && !hwMenuEl.contains(e.target)) hwMenuHide();
}

function hwMenuKeys(e) {
  if (!hwMenuEl) return;
  const items = [...hwMenuEl.querySelectorAll('.it')].filter((el) => el.getAttribute('aria-disabled') !== 'true');
  if (e.key === 'Escape') { e.preventDefault(); hwMenuHide(); return; }
  if (!items.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    hwMenuIdx = (hwMenuIdx + (e.key === 'ArrowDown' ? 1 : -1) + items.length + 1) % (items.length + 1) - 1;
    if (hwMenuIdx < 0) hwMenuIdx = e.key === 'ArrowDown' ? 0 : items.length - 1;
    items.forEach((el, i) => { el.style.outline = i === hwMenuIdx ? '1px solid #1177bb' : 'none'; });
  } else if (e.key === 'Enter' && hwMenuIdx >= 0) {
    e.preventDefault();
    items[hwMenuIdx].click();
  }
}

/**
 * @param {{head?:string, hint?:string, items:Array<{label:string, key?:string, disabled?:boolean, run:Function}>}} menu
 */
let hwMenuAt = { x: 0, y: 0 };

function hwMenuShow(menu, x, y) {
  hwMenuHide();
  hwMenuAt = { x, y };
  hwInjectAiStyle();
  const el = document.createElement('div');
  el.id = HW_MENU_ID;
  if (menu.head) {
    const h = document.createElement('div');
    h.className = 'hd';
    h.textContent = menu.head;
    el.appendChild(h);
  }
  for (const it of menu.items || []) {
    if (it.sep) { const s = document.createElement('div'); s.className = 'sep'; el.appendChild(s); continue; }
    const row = document.createElement('div');
    row.className = 'it';
    row.setAttribute('role', 'menuitem');
    if (it.disabled) row.setAttribute('aria-disabled', 'true');
    const label = document.createElement('span');
    label.textContent = it.label;
    row.appendChild(label);
    if (it.key) { const k = document.createElement('span'); k.className = 'key'; k.textContent = it.key; row.appendChild(k); }
    if (!it.disabled) {
      row.addEventListener('click', () => { hwMenuHide(); try { it.run(); } catch (e) { /* ignore */ } });
    } else if (menu.hint) {
      // 用户 2026-10-09 第 3 条：灰掉的项不要直接把「需要先做一次解析」写在菜单里，
      // 鼠标停在这一项上再显示（350ms 起算，移开即收）。
      let tipT = null;
      const tipOff = () => { clearTimeout(tipT); hwMenuTipHide(); };
      row.addEventListener('mouseenter', () => {
        clearTimeout(tipT);
        tipT = setTimeout(() => hwMenuTipShow(row, menu.hint), 350);
      });
      row.addEventListener('mouseleave', tipOff);
      // 兜底：真实鼠标离开时 mouseout 一定会来；鼠标进到行内的 span 也会冒泡 mouseout，
      // 所以只在「跑到这一行外面」时才收。鼠标离开整个菜单也收。
      row.addEventListener('mouseout', (e) => { if (!row.contains(e.relatedTarget)) tipOff(); });
      el.addEventListener('mouseleave', tipOff);
    }
    el.appendChild(row);
  }
  el.style.left = '-9999px';
  el.style.top = '-9999px';
  document.body.appendChild(el);
  const r = el.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - r.width - 8);
  const top = Math.min(y, window.innerHeight - r.height - 8);
  el.style.left = `${Math.max(4, left)}px`;
  el.style.top = `${Math.max(4, top)}px`;
  hwMenuEl = el;
  hwMenuIdx = -1;
  document.addEventListener('mousedown', hwMenuOutside, true);
  document.addEventListener('keydown', hwMenuKeys, true);
  window.addEventListener('blur', hwMenuHide);
}

/** 器件的一句话描述（原理图/PCB 用词不同）。 */
let hwMenuTipEl = null;
let hwMenuTipWatch = false;
function hwMenuTipShow(anchorEl, text) {
  hwMenuTipHide();
  const el = document.createElement('div');
  el.id = 'hw-menu-tip';
  el.textContent = text;
  document.body.appendChild(el);
  const r = anchorEl.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  let x = r.right + 8;
  if (x + w > window.innerWidth - 6) x = Math.max(6, r.left - w - 8);
  let y = r.top + r.height / 2 - h / 2;
  y = Math.max(6, Math.min(y, window.innerHeight - h - 6));
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  el.__anchor = anchorEl;
  hwMenuTipEl = el;
  // 不靠 mouseleave：鼠标移开时那个事件不一定会送到这一行（实测 CDP 下就没有）。
  // 全局 mouseover 一定会来 —— 指针下面换了个元素就判定一次。
  if (!hwMenuTipWatch) {
    hwMenuTipWatch = true;
    document.addEventListener('mouseover', (e) => {
      if (!hwMenuTipEl) return;
      const a = hwMenuTipEl.__anchor;
      if (a && a.contains(e.target)) return;
      hwMenuTipHide();
    }, true);
  }
}
function hwMenuTipHide() {
  if (hwMenuTipEl && hwMenuTipEl.parentNode) hwMenuTipEl.parentNode.removeChild(hwMenuTipEl);
  hwMenuTipEl = null;
}

/** 用户 2026-10-09 第 4 条：右键菜单里的「属性」——把器件的参数集中放这里。
 *  用户 2026-11-02：「需要可以由鼠标选中内容，同时点击空白处框就消失」——
 *  内容选中靠 CSS user-select:text（上面 #hw-props 那条），关闭靠框外 mousedown。 */
let hwPropsCloser = null;
function hwShowProps(item, kind, docFile) {
  const old = document.getElementById('hw-props');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  if (hwPropsCloser) {
    document.removeEventListener('mousedown', hwPropsCloser, true);
    hwPropsCloser = null;
  }
  const rows = [];
  const push = (k, v) => { if (v !== undefined && v !== null && String(v) !== '') rows.push([k, String(v)]); };
  push(t('位号'), item.ref);
  push(t('值'), item.value);
  if (kind === 'pcb') push(t('封装'), item.footprint || item.libId || '');
  else push(t('库'), item.libId);
  push(t('图纸'), docFile || '');
  push(t('坐标'), `${Number(item.x).toFixed(2)}, ${Number(item.y).toFixed(2)} mm`);
  const b = item.bbox;
  if (b) push(t('外形框'), `${(b.x1 - b.x0).toFixed(2)} × ${(b.y1 - b.y0).toFixed(2)} mm`);
  push(kind === 'pcb' ? t('焊盘数') : t('引脚数'), item.pins || item.pads || '');
  push(t('旋转'), (item.rot || 0) + '°');
  const el = document.createElement('div');
  el.id = 'hw-props';
  const bar = document.createElement('div');
  bar.className = 'bar';
  const title = document.createElement('span');
  title.textContent = t('属性');
  const close = document.createElement('span');
  close.className = 'x';
  close.textContent = '×';
  const dismiss = () => {
    if (hwPropsCloser) {
      document.removeEventListener('mousedown', hwPropsCloser, true);
      hwPropsCloser = null;
    }
    if (el.parentNode) el.parentNode.removeChild(el);
  };
  close.addEventListener('click', dismiss);
  bar.appendChild(title);
  bar.appendChild(close);
  el.appendChild(bar);
  const body = document.createElement('div');
  body.className = 'bd';
  rows.forEach(([k, v]) => {
    const r = document.createElement('div');
    r.className = 'r';
    const kk = document.createElement('span');
    kk.className = 'k';
    kk.textContent = k;
    const vv = document.createElement('span');
    vv.className = 'v';
    vv.textContent = v;
    r.appendChild(kk);
    r.appendChild(vv);
    body.appendChild(r);
  });
  el.appendChild(body);
  document.body.appendChild(el);
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const cx = Math.min(hwMenuAt.x + 12, window.innerWidth - w - 8);
  const cy = Math.min(hwMenuAt.y + 12, window.innerHeight - h - 8);
  el.style.left = Math.max(8, cx) + 'px';
  el.style.top = Math.max(8, cy) + 'px';
  // 2026-11-26 用户：「此框需要能拖动」——按标题栏拖动属性框（点 × 不拖）
  bar.addEventListener('mousedown', (ev) => {
    if (ev.target === close) return;
    ev.preventDefault();
    const sx = ev.clientX, sy = ev.clientY;
    const ox = el.offsetLeft, oy = el.offsetTop;
    const move = (e) => {
      el.style.left = Math.max(4, Math.min(window.innerWidth - 48, ox + (e.clientX - sx))) + 'px';
      el.style.top = Math.max(4, Math.min(window.innerHeight - 32, oy + (e.clientY - sy))) + 'px';
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  /* 点框外任意处（含空白、图纸、别的器件）就关；框内按下不关 —— 选中文字要拖，
     mousedown 落在框内一律放过。监听挂捕获阶段，下一拍生效：属性是从右键菜单里点
     出来的，同一波交互的 mousedown 不能算「框外点击」把自己关掉。 */
  hwPropsCloser = (ev) => {
    if (el.contains(ev.target)) return;
    dismiss();
  };
  setTimeout(() => {
    if (el.parentNode && hwPropsCloser) document.addEventListener('mousedown', hwPropsCloser, true);
  }, 0);
}

function hwPartLabel(item) {
  // 用户 2026-10-09 第 4 条：「不要直接显示元器件参数」→ 右键菜单头只留位号，
  // 值/封装/库/引脚数这些进「属性」。发给 AI 的正文由 hwPartPrompt 单独拼，不受影响。
  return t('位号 {ref}', { ref: item.ref });
}

/** 发送至 AI 窗口时 chip 上的显示名（用户 2026-12-14）：
 *  位号是 U（芯片）→ 显示值；其他器件保持现在的「位号 X」。 */
function hwPartAiLabel(item) {
  const ref = String(item && item.ref || '').trim();
  if (/^U/i.test(ref)) {
    const v = String(item && item.value || '').trim();
    if (v) return v;
  }
  return hwPartLabel(item);
}

/** 「发送至AI窗口」的元器件信息（2026-11-26 用户：三个提问功能合并成一个「发送至AI窗口」）。
 *  label = 输入框上方 chip 上显示的那枚（U 显示值，其他显示位号）；
 *  info = 隐藏上下文（无空行，头由 aiSend 统一加），随消息带给模型、界面不展示。 */
function hwPartInfo(item, kind, docFile) {
  const root = hwRootDir();
  const side = kind === 'pcb' ? t('PCB') : t('原理图');
  const where = docFile ? String(docFile).replace(/^.*[\\/]/, '') : '';
  const label = hwPartAiLabel(item);
  const refLine = /^U/i.test(String(item && item.ref || '')) ? t('位号：{ref}', { ref: item.ref || '' }) : '';
  const info = [
    t('询问的器件：{part}', { part: label }),
    refLine,
    item.value ? t('型号：{v}', { v: item.value }) : '',
    item.libId ? t('库/封装：{lib}', { lib: item.libId }) : '',
    t('所在：{side} 文件 {file}', { side, file: where }),
    t('硬件工程目录：{root}', { root }),
    t('技术手册目录：{dir}（需要器件手册时用 datasheet 技能下载到这里；用户也可以在 AI 窗口 + → 技术手册 里选）', { dir: `${root}/EProjectData/Datasheets` }),
  ].filter(Boolean).join('\n');
  return { label, info };
}

/** 提示词拆两段（用户 2026-10-26：「AI窗口不要展示内置的提示词」）：
 *  hidden = 内置上下文（角色/工程目录/图纸/器件/解析结果位置）—— 照旧拼进消息发给模型，
 *           但输入框和聊天气泡都不展示（见 aiStripBuiltInPrompt）；
 *  text = 用户在 AI 输入框里看得到、可改的那句问话。 */
function hwPartPrompt(item, kind, docFile, action) {
  const root = hwRootDir();
  const side = kind === 'pcb' ? t('PCB') : t('原理图');
  const where = docFile ? String(docFile).replace(/^.*[\\\\/]/, '') : '';
  const hidden = [
    t('你是硬件工程师，正在看一个已有的工程（不要改文件，只做分析）。'),
    t('硬件工程目录：{root}', { root }),
    t('当前上下文：{side} 文件 {file}', { side, file: where }),
    t('相关器件：{part}', { part: hwPartLabel(item, kind, docFile) }),
    t('技术手册目录：{dir}（需要器件手册时用 datasheet 技能下载到这里；用户也可以在 AI 窗口 + → 技术手册 里选）', { dir: `${root}/EProjectData/Datasheets` }),
  ].join('\n');
  if (action === 'why') {
    return { hidden, text: t('请分析这个器件在这块板子上的作用：它挂在哪些网络上、和谁配合、为什么选这个值/封装；如果它的选型或摆放有问题，会表现出什么现象。只讲这个器件，不要泛泛介绍这类元件。') };
  }
  if (action === 'fault') {
    return { hidden, text: t('请排查与这个器件相关的硬件问题：焊接与封装常见坑、耐压/容差/功率余量、去耦与回流路径、与 MCU 引脚的配合。给出可执行的结论（要改哪里、怎么改），没问题的项也要说清楚为什么没问题。') };
  }
  if (action === 'pins') {
    return { hidden, text: t('请列出这个器件的每个引脚分别连到哪个网络、接到哪些器件/引脚，整理成一份清单；再说说这些连接是否合理。') };
  }
  return { hidden, text: t('请说明这个器件的作用与相关问题。') };
}

/* ---------------------------------------------------------------- ③ 框选分析 */

const hwBoxState = { armed: new WeakSet(), dragging: null };

/** 在预览的 ⛶ 旁边挂一个「框选」按钮（同 parent → 定位语义与 ⛶ 完全一致）。 */
function hwPaneButtons(host) {
  if (!host || !host.classList || !host.classList.contains('hw-preview')) return;
  hwInjectAiStyle();
  /* 用户 2026-12-12：预览还没加载出图纸（空态/加载中）时纯背景，不摆预览按钮；
   * 也顺手清掉上一张图留下的按钮，避免它们停在左上角。 */
  if (!host.querySelector('.zoom-inner > svg')) {
    host.querySelectorAll('.fs-btn, .hw-boxbtn, .hw-layerbtn, #btn-hw-split').forEach((b) => b.remove());
    return;
  }
  const fs = host.querySelector('#btn-fs-preview') || host.querySelector('.fs-btn');
  const parent = (fs && fs.parentElement) || host;
  const BTN = 24, GAP = 6;
  const top = (fs ? fs.offsetTop : 8) || 8;
  // 锚点固定按 ⧉ 按钮（#btn-fs-preview）算，不要拿 host.querySelector('.fs-btn')：
  // 双栏/独立窗口切换时 DOM 里可能先出现别的 .fs-btn，拿错锚点会让框选/图层和 ⧉ 叠在同一格。
  // 有「发送到第二屏幕」时：detach right 10、⧉ right 40、后续从 70 开始；
  // 没有 detach 时：⧉ right 10、后续从 40 开始。
  const hasDetach = host.id === 'hw-preview' && !paneDetached('hw');
  const baseRight = hasDetach ? 10 + BTN + GAP : 10;
  const rightOf = (slot) => baseRight + BTN + GAP + slot * (BTN + GAP);
  let slot = 0;

  // ⓪ 发送硬件区到第二屏幕：只给硬件主预览，放在最右边（⧉ 右边一格）
  if (hasDetach) {
    let dt = host.querySelector('.hw-detach-btn');
    if (!dt) {
      dt = document.createElement('button');
      dt.type = 'button';
      dt.className = 'fs-btn hw-detach-btn';
      dt.innerHTML = HW_DETACH_ICON;
      dt.title = t('把硬件区发送到第二屏幕');
      dt.setAttribute('aria-label', dt.title);
      dt.addEventListener('mousedown', (e) => e.stopPropagation());
      dt.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        detachPane('hw', { fullscreen: false });
      });
      parent.appendChild(dt);
    }
    dt.title = t('把硬件区发送到第二屏幕');
    dt.setAttribute('aria-label', dt.title);
    dt.style.right = '10px';
    dt.style.top = `${top}px`;
    // ⧉ 让到左边一格，后面双栏/框选/图层继续以 ⧉ 为锚点往左排
    if (fs) fs.style.right = `${baseRight}px`;
  } else {
    host.querySelector('.hw-detach-btn')?.remove();
    if (fs) fs.style.right = '10px';
  }

  // ⑤ iBOM（2026-12-18 用户：放到「弹出为浮动窗」左边、并排显示右边）：
  //    只在当前预览是 PCB 时出现；放在 slot 0（最靠近 ⧉ 的位置），并排显示/框选/图层依次向左排
  const hostFile = host.dataset ? (host.dataset.docFile || host.dataset.renderedFile || '') : '';
  const showIbom = /\.kicad_pcb$/i.test(hostFile);
  let ib = host.querySelector('.hw-ibombtn');
  if (showIbom) {
    if (!ib) {
      ib = document.createElement('button');
      ib.type = 'button';
      ib.className = 'fs-btn hw-ibombtn';
      ib.innerHTML = HW_IBOM_ICON;
      ib.addEventListener('mousedown', (e) => e.stopPropagation());
      ib.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        const k = getActiveProjectKicad() || {};
        const pcb = (k.pcbs || []).find((x) => x.file === hostFile);
        if (pcb) ibomOpen(pcb).catch(() => {});
      });
      parent.appendChild(ib);
    }
    ib.title = t('iBOM 显示');
    ib.setAttribute('aria-label', ib.title);
    ib.style.right = `${rightOf(slot)}px`;
    ib.style.top = `${top}px`;
    slot += 1;
  } else if (ib) {
    ib.remove();
  }

  // ① 双栏开关：只挂在主预览上（它是整块硬件区的开关，不是某一栏的）
  if (host.id === 'hw-preview' && !paneDetached('hw')) {
    let sv = host.querySelector('#btn-hw-split');
    if (!sv) {
      sv = document.createElement('button');
      sv.type = 'button';
      sv.id = 'btn-hw-split';
      sv.className = 'fs-btn hw-split-btn';
      sv.innerHTML = HW_SPLIT_ICON;
      sv.addEventListener('mousedown', (e) => e.stopPropagation());
      sv.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        toggleHwSplit();
      });
      parent.appendChild(sv);
    }
    sv.style.right = `${rightOf(slot)}px`;
    sv.style.top = `${top}px`;
    slot += 1;
  } else {
    // 双栏开关在「仅非主预览/已发送独立窗口」下必须移除，否则旧 right 会和新按钮叠在一起。
    host.querySelector('#btn-hw-split')?.remove();
  }

  // ③ 框选：每个预览都挂
  let btn = host.querySelector('.hw-boxbtn');
  if (!btn) {
    btn = document.createElement('button');
    btn.className = 'hw-boxbtn';
    btn.type = 'button';
    btn.innerHTML = HW_BOX_ICON;
    btn.title = t('框选一批器件发送 AI 窗口（也可以按住 Alt 直接拖框）');
    btn.addEventListener('mousedown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const on = !btn.classList.contains('on');
      btn.classList.toggle('on', on);
      host.classList.toggle('hw-boxing', on);
      if (on) hwBoxState.armed.add(host); else hwBoxState.armed.delete(host);
    });
    parent.appendChild(btn);
  }
  btn.style.right = `${rightOf(slot)}px`;
  btn.style.top = `${top}px`;

  // ④ 图层设置按钮（2026-11-29 用户 ②③）：框选左侧一格；点开图层设置浮窗、再点收起
  slot += 1;
  let lb = host.querySelector('.hw-layerbtn');
  if (!lb) {
    lb = document.createElement('button');
    lb.className = 'hw-layerbtn';
    lb.type = 'button';
    lb.innerHTML = HW_LAYERS_ICON;
    lb.title = t('图层设置');
    lb.addEventListener('mousedown', (e) => e.stopPropagation());
    lb.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (lb.disabled) return;
      hwLayersFloatToggle(lb);
    });
    parent.appendChild(lb);
  }
  lb.style.right = `${rightOf(slot)}px`;
  lb.style.top = `${top}px`;
  hwLayersFloatSync(); // 初始禁用态跟图层面板走


  // 双栏开关的 title / 禁用态由 syncHwSplitHeads 统一维护，这里补一次初始态
  try { syncHwSplitHeads(); } catch (e) { /* ignore */ }
}

const HW_SPLIT_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><rect x="3" y="5" width="7.4" height="14" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.7"/><rect x="13.6" y="5" width="7.4" height="14" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>';
/* 用户 2026-11-03：「重绘框选分析……在框的右下角增加十字」——圆角框 + 右下角十字 */
const HW_BOX_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><rect x="3" y="3" width="13" height="13" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M18.8 15.8v6M15.8 18.8h6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
/* 图层设置（2026-11-29）：三层叠片 */
const HW_LAYERS_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M12 3 3 7.5 12 12l9-4.5L12 3z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="m3 12 9 4.5L21 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="m3 16.5 9 4.5 9-4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/* iBOM（交互式 BOM）：表格/清单图标 */
const HW_IBOM_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3.5" width="16" height="17" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>';
/* 发送硬件区到第二屏幕（2026-12-12 从功能区顶栏挪到预览按钮最右） */
const HW_DETACH_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path stroke-linecap="butt" d="M12.8 12.35H20.3A1.3 1.3 0 0 0 21.6 11.05V5.25A1.3 1.3 0 0 0 20.3 3.95H12.7A1.3 1.3 0 0 0 11.4 5.25V10.45"/><path d="M16.5 12.35v1.65"/><path d="M14.9 14h3.2"/><rect x="3.8" y="10.45" width="9" height="6.2" rx="1.2"/><path d="M3.8 16.65 2.4 20.05h11.8l-1.4-3.4"/></g></svg>';

function hwBoxArmed(host) {
  return host.classList.contains('hw-boxing') || hwBoxState.armed.has(host);
}

function hwBoxEl(host) {
  let el = host.querySelector('.hw-selbox');
  if (!el) {
    const fs = host.querySelector('.fs-btn');
    const parent = (fs && fs.parentElement) || host;
    el = document.createElement('div');
    el.className = 'hw-selbox';
    parent.appendChild(el);
  }
  return el;
}

/** 框的屏幕坐标 → 该预览的输入事件（预览自己那套手势会被拦下）。 */
function hwBoxBind(host) {
  if (host.dataset.hwBoxBound) return;
  host.dataset.hwBoxBound = '1';
  host.addEventListener('pointerdown', (e) => {
    const want = hwBoxArmed(host) || e.altKey;
    if (!want || e.button !== 0) return;
    if (!host.querySelector('.zoom-inner svg')) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    const el = hwBoxEl(host);
    const parent = el.parentElement;
    const pr = parent.getBoundingClientRect();
    hwBoxState.dragging = { host, el, ox: e.clientX, oy: e.clientY, pr, x: e.clientX, y: e.clientY };
    el.style.display = 'block';
    el.style.left = `${e.clientX - pr.left}px`;
    el.style.top = `${e.clientY - pr.top}px`;
    el.style.width = '0px';
    el.style.height = '0px';
    try { host.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  }, true);
  host.addEventListener('pointermove', (e) => {
    const d = hwBoxState.dragging;
    if (!d || d.host !== host) return;
    e.preventDefault();
    e.stopPropagation();
    const x0 = Math.min(d.ox, e.clientX), y0 = Math.min(d.oy, e.clientY);
    const x1 = Math.max(d.ox, e.clientX), y1 = Math.max(d.oy, e.clientY);
    d.el.style.left = `${x0 - d.pr.left}px`;
    d.el.style.top = `${y0 - d.pr.top}px`;
    d.el.style.width = `${x1 - x0}px`;
    d.el.style.height = `${y1 - y0}px`;
    d.x = e.clientX; d.y = e.clientY;
  }, true);
  const end = (e) => {
    const d = hwBoxState.dragging;
    if (!d || d.host !== host) return;
    hwBoxState.dragging = null;
    e.preventDefault();
    e.stopPropagation();
    d.el.style.display = 'none';
    const host2 = host;
    const btn = host2.querySelector('.hw-boxbtn');
    if (btn && btn.classList.contains('on')) { btn.classList.remove('on'); host2.classList.remove('hw-boxing'); }
    hwBoxState.armed.delete(host2);        // 一次性：画完就撤，Alt+拖 随时可用
    const box = { x0: Math.min(d.ox, d.x), y0: Math.min(d.oy, d.y), x1: Math.max(d.ox, d.x), y1: Math.max(d.oy, d.y) };
    if (box.x1 - box.x0 < 8 || box.y1 - box.y0 < 8) return;
    hwBoxSendParts(host2, box);
  };
  host.addEventListener('pointerup', end, true);
  host.addEventListener('pointercancel', end, true);
}

/** 框选批次 chip 文案：无 U 器件 → 「框选N」；框里有 U 器件 → 「框选<U值> N」。 */
function hwBoxAiLabel(items, seq) {
  const u = (items || []).find((it) => /^U/i.test(String(it && it.ref || '')) && String(it && it.value || '').trim());
  const n = Number(seq) || 1;
  if (u) return t('框选{value} {n}', { value: String(u.value).trim(), n });
  return t('框选{n}', { n });
}

/** 选中器件在图纸（mm）里的局部视野：取选中器件包围盒 + 留白；没有 bbox 时退回框选范围。 */
function hwBoxItemsViewBox(items, fallbackMm) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of (items || [])) {
    if (!it) continue;
    const b = hwItemBox(it, false);
    if (!(b.w > 0 && b.h > 0)) continue;
    x0 = Math.min(x0, b.x);
    y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w);
    y1 = Math.max(y1, b.y + b.h);
  }
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !(x1 > x0) || !(y1 > y0)) {
    if (fallbackMm && Number.isFinite(fallbackMm.x0)) {
      x0 = fallbackMm.x0; y0 = fallbackMm.y0; x1 = fallbackMm.x1; y1 = fallbackMm.y1;
    } else return null;
  }
  const w = x1 - x0, h = y1 - y0;
  const pad = Math.max(1.5, Math.max(w, h) * 0.22);
  return { x: x0 - pad, y: y0 - pad, w: w + pad * 2, h: h + pad * 2 };
}

let hwBoxModalToken = 0;
function hwCloseBoxModal() {
  const modal = $('#hw-box-modal');
  if (modal) modal.classList.add('hidden');
  const pv = $('#hw-box-preview');
  if (pv) pv.innerHTML = '';
  hwBoxModalToken += 1;
}

/** 点击「框选N」chip：弹窗显示选中的器件，局部裁剪原理图/PCB 并描出选中框（2026-12-14 用户）。 */
async function hwOpenBoxModal(box) {
  if (!box || !box.file) return;
  const modal = $('#hw-box-modal');
  const title = $('#hw-box-title');
  const pv = $('#hw-box-preview');
  if (!modal || !pv) return;
  const token = ++hwBoxModalToken;
  if (title) title.textContent = box.label || '';
  pv.innerHTML = '';
  const ld = document.createElement('div');
  ld.className = 'hw-box-loading';
  ld.textContent = t('加载中');
  pv.appendChild(ld);
  modal.classList.remove('hidden');
  const kind = box.kind === 'pcb' ? 'pcb' : 'sch';
  const r = await aiAttachKicadSvg(box.file, kind).catch(() => null);
  if (token !== hwBoxModalToken) return;
  if (!r || !r.ok || !r.svg) {
    pv.innerHTML = '';
    const er = document.createElement('div');
    er.className = 'hw-box-error';
    er.textContent = t('无法预览');
    pv.appendChild(er);
    return;
  }
  const wrap = document.createElement('div');
  wrap.innerHTML = r.svg;
  const svg = wrap.querySelector('svg');
  if (!svg) {
    pv.innerHTML = '';
    const er = document.createElement('div');
    er.className = 'hw-box-error';
    er.textContent = t('无法预览');
    pv.appendChild(er);
    return;
  }
  const vb = hwBoxItemsViewBox(box.items, box.mm);
  if (vb) svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
  svg.removeAttribute('width');
  svg.removeAttribute('height');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  const NS = 'http://www.w3.org/2000/svg';
  const g = document.createElementNS(NS, 'g');
  g.setAttribute('class', 'hw-box-marks');
  for (const it of (box.items || [])) {
    if (!it) continue;
    const b = hwItemBox(it, false);
    if (!(b.w > 0 && b.h > 0)) continue;
    const rect = document.createElementNS(NS, 'rect');
    rect.setAttribute('x', String(b.x));
    rect.setAttribute('y', String(b.y));
    rect.setAttribute('width', String(b.w));
    rect.setAttribute('height', String(b.h));
    rect.setAttribute('rx', String(Math.min(b.w, b.h) * 0.12));
    rect.setAttribute('fill', HW_MARK_FILL);
    rect.setAttribute('stroke', HW_MARK_STROKE);
    rect.setAttribute('stroke-width', '2');
    rect.setAttribute('stroke-linejoin', 'round');
    rect.setAttribute('vector-effect', 'non-scaling-stroke');
    g.appendChild(rect);
  }
  svg.appendChild(g);
  pv.innerHTML = '';
  pv.appendChild(svg);
}

/** 框选 → 批量选中框里器件 → 发到 AI 窗口（不做分析，2026-11-26 用户：「框选改成批量选中器件发送AI窗口，无需进行AI分析」）。 */
async function hwBoxSendParts(host, box) {
  const file = host.dataset ? host.dataset.renderedFile || host.dataset.docFile || '' : '';
  const kind = /\.kicad_pcb$/i.test(file) ? 'pcb' : 'sch';
  if (!(file in hwGeomState.files)) await hwPrimeGeom();   // 首次框选取几何
  const a = hwGeom.pxToMm(host, box.x0, box.y0);
  const b = hwGeom.pxToMm(host, box.x1, box.y1);
  const mm = { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) };
  const items = hwItemsInBox(file, mm);
  if (!items.length) { hwToastLine(t('框里没有器件')); return; }
  await hwSendPartsToAi(items, kind, file, { box: true, mm });
  // 计数「已选 N 个参考」由 aiUpdatePartsCount 随 chip 实时重算（2026-11-29 追加①②），
  // 这里不再一次性写死批次数。
}

/**
 * 把预览里框住的区域转成 PNG。
 * 预览的 SVG 就是图纸内容本身（viewBox = 内容毫米包围盒），所以「框 → 毫米 → viewBox」一步到位，
 * 缩放和平移根本不用管。
 */
async function hwBoxCapture(host, box, file) {
  const svg = host.querySelector('.zoom-inner svg');
  if (!svg) return null;
  const vb = svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal : null;
  if (!vb || !vb.width || !vb.height) return null;
  const a = hwGeom.pxToMm(host, box.x0, box.y0);
  const b = hwGeom.pxToMm(host, box.x1, box.y1);
  const mm = { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) };
  let w = mm.x1 - mm.x0, h = mm.y1 - mm.y0;
  if (w < HW_BOX_MIN_MM || h < HW_BOX_MIN_MM) return null;
  // 裁到图纸范围内
  const cx0 = Math.max(vb.x, mm.x0), cy0 = Math.max(vb.y, mm.y0);
  const cx1 = Math.min(vb.x + vb.width, mm.x1), cy1 = Math.min(vb.y + vb.height, mm.y1);
  if (!(cx1 > cx0 && cy1 > cy0)) return null;
  const x = cx0, y = cy0; w = cx1 - cx0; h = cy1 - cy0;
  const out = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  out.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  out.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
  out.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
  const scale = HW_SHOT_PX / Math.max(w, h);
  const px = Math.max(24, Math.round(w * scale));
  const py = Math.max(24, Math.round(h * scale));
  out.setAttribute('width', String(px));
  out.setAttribute('height', String(py));
  for (const child of svg.childNodes) {
    if (child.nodeType !== 1) continue;
    if (child.classList && child.classList.contains('hw-marks')) continue;   // 别把上次的高亮框烧进图里
    out.appendChild(child.cloneNode(true));
  }
  const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  bg.setAttribute('x', String(x));
  bg.setAttribute('y', String(y));
  bg.setAttribute('width', String(w));
  bg.setAttribute('height', String(h));
  bg.setAttribute('fill', '#ffffff');
  out.insertBefore(bg, out.firstChild);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
${new XMLSerializer().serializeToString(out)}`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
  const img = new Image();
  const decoded = new Promise((res, rej) => { img.onload = () => res(true); img.onerror = () => rej(new Error('decode')); });
  img.src = url;
  try { await decoded; } catch (e) { return null; }
  const cv = document.createElement('canvas');
  cv.width = px;
  cv.height = py;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, px, py);
  ctx.drawImage(img, 0, 0, px, py);
  return { dataUrl: cv.toDataURL('image/png'), mm };
}

/* ---------------------------------------------------------------- 装配 */

/** 给每个预览挂上：框选按钮 + 框选手势 + 右键菜单。 */
function hwAttachAi(mount) {
  const hosts = [mount, mount.window].filter((h) => h && h.classList && h.classList.contains('hw-preview'));
  for (const host of hosts) {
    hwPaneButtons(host);
    hwBoxBind(host);
    hwHoverBind(host);
  }
}

function hwBindHardwareAi() {
  hwInjectAiStyle();
  // 预览是复用的 DOM（切图纸只换内容），所以按钮/手势按需补挂：任何一次右键或点击前先补一遍
  document.addEventListener('contextmenu', async (e) => {
    const host = e.target && e.target.closest ? e.target.closest('.hw-preview') : null;
    if (!host) return;
    hwAttachAi(host);
    const file = host.dataset ? host.dataset.renderedFile || host.dataset.docFile || '' : '';
    let items = hwGeom.state.files[file] || [];
    if (!items.length) {
      // 用户 2026-10-09：没选过器件直接右键，也要自动选中光标下的器件再出菜单。
      // 几何是懒加载的 → 现场补一次；文件没换过时之后就只是内存查表。
      try { if (file) await hwGeomEnsure([file]); } catch (err) { /* 拿不到就按原来的走 */ }
      hwAttachAi(host);
      items = hwGeom.state.files[file] || [];
    }
    if (!items.length) return;                     // 这张图还没有几何数据 → 交给默认菜单
    const mm = hwGeom.pxToMm(host, e.clientX, e.clientY);
    const hit = hwGeom.hitTest(items, mm);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    const kind = /\.kicad_pcb$/i.test(file) ? 'pcb' : 'sch';
    hwSelectItem(kind, { file }, hit);
    // 2026-11-26 用户：原三个提问功能（分析元器件作用/查找硬件问题/引脚与网络）取消，
    // 合并成一个「发送至AI窗口」——把元器件信息发到 AI 输入框上方的 chip，发不发由用户决定。
    // 需求 ④：单栏时跳转从这里走（双栏时点一下自动跳，菜单里就不重复给）
    const jumpItems = [];
    if (!state.hwSplit) {
      const otherKind = kind === 'pcb' ? 'sheet' : 'pcb';
      const hasOther = hwDocsWithRef(hit.ref).some((c) => c.kind === otherKind);
      if (hasOther) {
        jumpItems.push({
          label: otherKind === 'pcb' ? t('跳转到 PCB 显示') : t('跳转到原理图显示'),
          run: () => { hwSelectItem(kind, { file }, hit, { host, force: true }).catch(() => {}); },
        });
        jumpItems.push({ sep: true });
      }
    }
    hwMenuShow({
      head: hwPartLabel(hit, kind, file),
      items: [
        ...jumpItems,
        { label: t('发送至AI窗口'), run: () => { hwSendPartToAi(hit, kind, file); } },
        { sep: true },
        { label: t('属性'), run: () => { try { hwShowProps(hit, kind, file); } catch (err) { /* ignore */ } } },
        { label: t('复制位号'), run: () => { try { navigator.clipboard.writeText(hit.ref || ''); } catch (err) { /* ignore */ } } },
        { label: t('在此居中放大'), run: () => { try { hwZoomToItem(host, hit); } catch (err) { /* ignore */ } } },
      ],
    }, e.clientX, e.clientY);
  }, true);

  // 每次预览渲染完补一次按钮/手势（挂载点在下面几个函数里，见 app.js 尾部）
  hwAttachAiAll();
}

function hwAttachAiAll() {
  for (const sel of ['#hw-preview', '#hw-preview-2', '#float-body']) {
    const el = document.querySelector(sel);
    if (el && el.classList.contains('hw-preview')) hwAttachAi(el);
  }
}

setTimeout(() => { try { hwBindHardwareAi(); } catch (e) { /* ignore */ } }, 0);

/* ===================== ⑤ PCB 上悬浮显示「位号 · 值」（用户 2026-09-30） =====================
 * 需求原话：「选中器件只需要高亮器件，不要显示其名称和参数，如果在 PCB 中鼠标停留在元器件上
 * 可以显示其名称和参数」。所以：选中 = 只画高亮框（hwMarksRender 已不再写文字）；
 * 参数改到这里，鼠标停在 PCB 的某个器件上时用一个小浮标显示。
 */
const HW_HOVER_ID = 'hw-hover-tip';
const hwHoverState = { last: 0, pressed: false };

function hwHoverTipEl() {
  let el = document.getElementById(HW_HOVER_ID);
  if (!el) {
    hwInjectAiStyle();
    el = document.createElement('div');
    el.id = HW_HOVER_ID;
    document.body.appendChild(el);
  }
  return el;
}

function hwHoverHide() {
  const el = document.getElementById(HW_HOVER_ID);
  if (el) el.style.display = 'none';
}

/** 悬停绑在预览上：按住不放（平移/框选）时不弹，移动节流 80ms（不影响手感）。 */
function hwHoverBind(host) {
  if (!host || host.dataset.hwHoverBound) return;
  host.dataset.hwHoverBound = '1';
  host.addEventListener('pointerdown', () => { hwHoverState.pressed = true; hwHoverHide(); }, true);
  host.addEventListener('pointerup', () => { hwHoverState.pressed = false; }, true);
  host.addEventListener('pointercancel', () => { hwHoverState.pressed = false; hwHoverHide(); }, true);
  host.addEventListener('pointermove', (e) => {
    if (hwHoverState.pressed || hwBoxState.dragging) return;
    const now = Date.now();
    if (now - hwHoverState.last < 80) return;
    hwHoverState.last = now;
    try { hwHoverMove(host, e); } catch (err) { /* 悬浮失败不影响其它功能 */ }
  }, true);
  host.addEventListener('pointerleave', hwHoverHide);
}

function hwHoverMove(host, e) {
  const file = host.dataset ? (host.dataset.renderedFile || host.dataset.docFile || '') : '';
  if (!/\.kicad_pcb$/i.test(file)) return hwHoverHide();      // 只在 PCB 上显示（用户点名 PCB）
  const items = hwGeomOf({ file });
  if (!items.length) return hwHoverHide();
  const pt = hwPxToMm(host, e.clientX, e.clientY);
  if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return hwHoverHide();
  const padHit = hwPadHit(items, pt);
  const hit = padHit ? padHit.item : hwHitTest(items, pt);
  if (!hit || !hit.ref || /^#/.test(hit.ref)) return hwHoverHide();
  const el = hwHoverTipEl();
  el.textContent = '';
  const a = document.createElement('b');
  a.textContent = hit.ref;
  el.appendChild(a);
  const sub = [hit.value, hit.libId].filter(Boolean).join(' · ');
  if (sub) {
    const d = document.createElement('div');
    d.className = 'sub';
    d.textContent = sub;
    el.appendChild(d);
  }
  if (padHit && padHit.pad) {
    const pin = document.createElement('div');
    pin.className = 'sub pin';
    pin.textContent = `Pin: ${padHit.pad.num || '-'}`;
    el.appendChild(pin);
  }
  el.style.display = 'block';
  const pad = 14;
  let x = e.clientX + pad;
  let y = e.clientY + pad;
  const r = el.getBoundingClientRect();
  if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - pad;
  if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - pad;
  el.style.left = `${Math.max(6, x)}px`;
  el.style.top = `${Math.max(6, y)}px`;
}
