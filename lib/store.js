'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const shortcuts = require('./shortcuts');
const { app } = require('electron');

const STORE_VERSION = 2;

let storePath = null;
let data = null;
let saveTimer = null;
let saveSeq = 0;
let saveChain = Promise.resolve();

function snapshotText() {
  return JSON.stringify(data, null, 2);
}

function writeSnapshot(seq) {
  const tmp = `${storePath}.tmp.${seq}`;
  return fs.promises.writeFile(tmp, snapshotText(), 'utf8')
    .then(() => {
      if (seq !== saveSeq) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        return null;
      }
      return fs.promises.rename(tmp, storePath);
    })
    .catch((err) => {
      console.warn('[store] 异步保存失败:', err && err.message);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    });
}

function persist() {
  ensurePath();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const seq = ++saveSeq;
    saveChain = saveChain.then(() => writeSnapshot(seq)).catch(() => {});
  }, 120);
}

/** app 退出前把尚未落盘的设置同步写完（异步写可能还在队列里）。 */
function flushPersistSync() {
  if (!data) return;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  saveSeq += 1; // 让排队中的旧异步快照失效
  try {
    ensurePath();
    const tmp = `${storePath}.tmp.flush`;
    fs.writeFileSync(tmp, snapshotText(), 'utf8');
    fs.renameSync(tmp, storePath);
  } catch (err) {
    console.warn('[store] 退出保存失败:', err && err.message);
  }
}

function defaultData() {
  return {
    storeVersion: STORE_VERSION,
    settings: {
      vscodiumPath: '',
      vscodePath: '',
      kicadPath: '',
      kicadCliPath: '',
      kicadEeschemaPath: '',
      kicadPcbnewPath: '',
      // 语言：EProject 界面 zh|en；内嵌 VSCodium zh-cn|en（code-server --locale）
      uiLang: 'zh',
      vscodeLang: 'zh-cn',
      // 全局快捷键（设置 → 快捷键）；组合键格式见 lib/shortcuts.js
      shortcuts: { ...shortcuts.DEFAULTS },
      // 硬件区布局快捷键的切换方式：toggle = PCB ↔ 原理图（默认）；cycle = 原理图逐张→PCB→原理图
      hwLayoutShortcutMode: 'toggle',
      // 2026-12-13：布局快捷键默认空的一次性迁移标记（清掉老库隐式 Ctrl+Alt+L 后置 true，
      // 之后用户手动设回 Ctrl+Alt+L 不会被再次清空）
      shortcutsLayoutV2: true,
      // 硬件区 SVG 渲染主题（设置 → 外观）；取值见 lib/kicadThemes.js
      kicadTheme: 'default',
      // 侧栏搜索范围：project（整个项目）/ workspace（当前软硬件工程）/ file（当前打开的文件）
      searchRange: 'project',
      // 硬件区背景（图纸外侧的画布，不含图纸本身）：dark默认/ light
      hwBackdrop: 'dark',
      // PCB 图层显示（硬件区左栏的图层开关）：{ "<pcb 文件>": ["F.Cu", …] }，缺省 = 默认 11 层。
      // 用户 2026-09-29 明确：由 EProject 自己记住，不读也不写 KiCad 的 .kicad_prl。
      pcbLayers: {},
      // 核显加速（设置 → 性能）：true默认 / false = 关掉硬件加速，只走 CPU（Skia 软件光栅）。
      // Electron 只在 app ready 之前接受 disableHardwareAcceleration()，所以主进程在**模块加载时**
      // 用 readGpuAccelSync() 直接读盘决定（store.init() 挂在 whenReady 链上，太晚）。
      gpuAccel: true,
      // KiCad 安装目录（设置 → 内置工具）：'' = 还没选本机 KiCad（2026-10-25 起无内置兜底）；
      // 设成用户自己装的 KiCad 根（如 D:\Kicad）就整套走它（见 lib/kicadBundled.js resolveKicadRoot）。
      kicadRoot: '',
      // AI 面板停靠：left（左侧栏，默认）/ right（EProject 右侧独立侧边栏）
      aiDock: 'left',
      // 侧边功能区（图标栏 + 面板栏）整体停在哪一侧：left默认/ right
      sidebarSide: 'left',
      // AI 右侧停靠时的栏宽
      aiWidth: 320,
      // 是否为每个项目建独立工作区文件夹（记忆/杂项 + 自动把项目文件路径给 AI），默认开
      aiAutoProjectWorkspace: true,
      aiWsFileList: true,
      // 单次对话最大时长（分钟）：默认 120（2 小时），0 = 不限制
      mimoMaxConvMinutes: 120,
      lastProjectId: '',
    },
    projects: [],
  };
}

function nowIso() {
  return new Date().toISOString();
}

function uid(prefix) {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

function getStorePath() {
  return storePath;
}

function ensurePath() {
  if (!storePath) {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    storePath = path.join(dir, 'projects.json');
  }
  return storePath;
}

function normalizeSheet(item, index) {
  if (!item) return null;
  if (typeof item === 'string') {
    return {
      id: uid('sheet'),
      name: path.basename(item, path.extname(item)) || `图纸${index + 1}`,
      file: String(item),
    };
  }
  return {
    id: item.id || uid('sheet'),
    name: String(item.name || path.basename(item.file || '', path.extname(item.file || '')) || `图纸${index + 1}`),
    file: String(item.file || ''),
  };
}

function normalizePcb(item, index) {
  if (!item) return null;
  if (typeof item === 'string') {
    return {
      id: uid('pcb'),
      name: path.basename(item, path.extname(item)) || `PCB${index + 1}`,
      file: String(item),
    };
  }
  return {
    id: item.id || uid('pcb'),
    name: String(item.name || path.basename(item.file || '', path.extname(item.file || '')) || `PCB${index + 1}`),
    file: String(item.file || ''),
  };
}

function normalizeSoftwareItem(item, index) {
  if (!item) return null;
  return {
    id: item.id || uid('sw'),
    name: String(item.name || `软件${index + 1}`),
    rootDir: String(item.rootDir || ''),
    entry: String(item.entry || ''),
    toolchain: String(item.toolchain || ''),
    version: String(item.version || ''), // 用户 2026-09-29：软件行新增「版本号 / IDE」
    ide: String(item.ide || ''),
    repo: String(item.repo || ''),
    note: String(item.note || ''),
    // 用户 2026-12-10：此软件工程要用的扩展（只允许设置里导入的）。
    // 用户 2026-12-16：null/未设置 = 默认全不选（需要用户手动勾选）；[] = 全部不启用；数组 = 仅这些。
    extensions: Array.isArray(item.extensions)
      ? Array.from(new Set(item.extensions.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)))
      : null,
  };
}

/**
 * One KiCad hardware project: project file + root dir + its own schematics/PCBs.
 * V3.0: an EProject project owns a LIST of these (`hardware`), mirroring `software`,
 * so the workspace can offer 「工程名 + 添加」 exactly like the software side.
 */
function normalizeHardwareItem(item, index) {
  if (!item) return null;
  const projectFile = String(item.projectFile || '');
  const rootDir = String(item.rootDir || (projectFile ? path.dirname(projectFile) : ''));
  const base = path.basename(projectFile || rootDir || '');
  const name = String(item.name || base.replace(/\.[^.]+$/, '') || `硬件工程${index + 1}`);
  return {
    id: item.id || uid('hw'),
    name,
    projectFile,
    rootDir,
    sheets: Array.isArray(item.sheets) ? item.sheets.map(normalizeSheet).filter(Boolean) : [],
    pcbs: Array.isArray(item.pcbs) ? item.pcbs.map(normalizePcb).filter(Boolean) : [],
  };
}

/** Migrate V1.x single-file + single-software shape to V1.1 arrays. */
function migrateProject(raw) {
  const k = raw.kicad || {};
  const sheets = [];
  const pcbs = [];

  if (Array.isArray(k.sheets)) {
    k.sheets.map(normalizeSheet).filter(Boolean).forEach((s) => sheets.push(s));
  } else if (k.schFile) {
    sheets.push(normalizeSheet(k.schFile, 0));
  }

  if (Array.isArray(k.pcbs)) {
    k.pcbs.map(normalizePcb).filter(Boolean).forEach((s) => pcbs.push(s));
  } else if (k.pcbFile) {
    pcbs.push(normalizePcb(k.pcbFile, 0));
  }

  let software = [];
  if (Array.isArray(raw.software)) {
    software = raw.software.map(normalizeSoftwareItem).filter(Boolean);
  } else if (raw.software && typeof raw.software === 'object' && (raw.software.rootDir || raw.software.entry)) {
    software = [normalizeSoftwareItem({ ...raw.software, name: raw.software.name || '默认软件' }, 0)];
  }

  // V3.0: one EProject project can own several KiCad projects (`hardware`).
  // Older stores kept a single `kicad` object → migrate it to hardware[0].
  let hardware = [];
  if (Array.isArray(raw.hardware)) {
    hardware = raw.hardware.map(normalizeHardwareItem).filter(Boolean);
  }
  if (!hardware.length && (k.projectFile || k.rootDir || sheets.length || pcbs.length)) {
    hardware = [
      normalizeHardwareItem(
        { id: k.id, name: k.name, projectFile: k.projectFile, rootDir: k.rootDir, sheets, pcbs },
        0
      ),
    ].filter(Boolean);
  }

  return {
    id: raw.id || crypto.randomUUID(),
    name: String(raw.name || '未命名项目').trim(),
    code: String(raw.code || '').trim(),
    mcu: String(raw.mcu || '').trim(),
    tags: Array.isArray(raw.tags)
      ? raw.tags.map((t) => String(t).trim()).filter(Boolean)
      : String(raw.tags || '')
          .split(/[,，\s]+/)
          .map((t) => t.trim())
          .filter(Boolean),
    status: ['active', 'paused', 'done', 'archived'].includes(raw.status) ? raw.status : 'active',
    pinned: !!raw.pinned,   // 置顶（2026-11-19 用户）：置顶不参与排序、永远排最前
    note: String(raw.note || ''),
    remark: String(raw.remark || ''), // 备注（2026-11-25 用户）：独立于项目介绍
    hardware,
    software,
    createdAt: raw.createdAt || nowIso(),
    updatedAt: raw.updatedAt || nowIso(),
  };
}

function normalizeProjectInput(input = {}) {
  // keep id/createdAt out — callers add
  const migrated = migrateProject({ ...input, id: input.id || 'tmp', createdAt: input.createdAt, updatedAt: input.updatedAt });
  delete migrated.id;
  delete migrated.createdAt;
  delete migrated.updatedAt;
  return migrated;
}

function init() {
  ensurePath();
  if (fs.existsSync(storePath)) {
    try {
      data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    } catch {
      data = defaultData();
    }
  } else {
    data = defaultData();
  }
  if (!data.settings) data.settings = defaultData().settings;
  if (data.settings.vscodiumPath === undefined) data.settings.vscodiumPath = '';
  // language prefs (V2.0 language switch UI) — keep old stores valid
  if (!['zh', 'en'].includes(data.settings.uiLang)) data.settings.uiLang = 'zh';
  if (!['zh-cn', 'en'].includes(data.settings.vscodeLang)) data.settings.vscodeLang = 'zh-cn';
  // 快捷键：老库没有 → 补默认；有但缺项 → 补齐（避免设置页出现空框）
  data.settings.shortcuts = {
    ...shortcuts.DEFAULTS,
    ...(data.settings.shortcuts && typeof data.settings.shortcuts === 'object' ? data.settings.shortcuts : {}),
  };
  // 2026-12-13 用户：布局切换默认为空，必须手动设置。老库沿用的隐式默认 Ctrl+Alt+L、
  // 以及「只按了 Ctrl」录出来的 Ctrl+ControlLeft 只在首次迁移时清掉（之后手动设回 Ctrl+Alt+L 不再清除）。
  if (!data.settings.shortcutsLayoutV2) {
    const raw = String(data.settings.shortcuts.layout || '');
    if (raw === 'Ctrl+Alt+L' || /(?:^|\+)Control(?:Left|Right)$/.test(raw)) data.settings.shortcuts.layout = '';
    data.settings.shortcutsLayoutV2 = true;
  }
  // KiCad 图纸主题：老库没有 → 默认（lib/kicadThemes.js 的 id）
  if (typeof data.settings.kicadTheme !== 'string' || !data.settings.kicadTheme) {
    data.settings.kicadTheme = 'default';
  }
  // 侧栏搜索范围：老库没有 → 整个项目
  if (['project', 'workspace', 'file'].indexOf(data.settings.searchRange) < 0) {
    data.settings.searchRange = 'project';
  }
  // 硬件区背景：老库没有 → 深色
  if (['dark', 'light'].indexOf(data.settings.hwBackdrop) < 0) {
    data.settings.hwBackdrop = 'dark';
  }
  // 硬件区布局快捷键切换方式：老库没有/脏值 → toggle
  if (['toggle', 'cycle'].indexOf(data.settings.hwLayoutShortcutMode) < 0) {
    data.settings.hwLayoutShortcutMode = 'toggle';
  }
  // 核显加速：老库没有 / 脏值 → 开（true）；只有明确写 false 才关
  data.settings.gpuAccel = data.settings.gpuAccel !== false;
  if (typeof data.settings.kicadRoot !== 'string') data.settings.kicadRoot = '';
  // AI 面板停靠：老库没有 → 左侧
  if (['left', 'right', 'both'].indexOf(data.settings.aiDock) < 0) data.settings.aiDock = 'left';
  // 侧边功能区停靠（图标栏 + 面板栏）：老库没有 / 脏值 → 左边
  if (['left', 'right'].indexOf(data.settings.sidebarSide) < 0) data.settings.sidebarSide = 'left';
  if (!(Number(data.settings.aiWidth) >= 240)) data.settings.aiWidth = 320;
  // 项目独立工作区：老库没有 → 开（默认开）
  data.settings.aiAutoProjectWorkspace = data.settings.aiAutoProjectWorkspace !== false;
  data.settings.aiWsFileList = data.settings.aiWsFileList !== false;
  // 单次对话最大时长（分钟）：默认 120；0 = 不限制
  {
    const v = Number(data.settings.mimoMaxConvMinutes);
    data.settings.mimoMaxConvMinutes = Number.isFinite(v) && v >= 0 ? Math.floor(v) : 120;
  }
  // 对话置顶功能已删除（2026-12-15）：清掉旧字段；项目置顶继续用 project.pinned
  try { delete data.settings.aiPinnedSessions; } catch { /* ignore */ }
  // PCB 图层开关（用户 2026-09-29：EProject 自己记住每块板子显示哪些层，完全不碰 KiCad 的 .kicad_prl）
  // 形状：{ "<pcb 文件绝对路径>": ["F.Cu", …] }；空数组/脏值一律丢掉（回落默认 11 层），
  // 条目上限 300（图层开关是路径键，长期用下来不能无限长）。
  (function normalizePcbLayers() {
    const raw = data.settings.pcbLayers;
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [file, names] of Object.entries(raw)) {
        if (!file || !Array.isArray(names)) continue;
        const clean = names.map((n) => String(n || '').trim()).filter(Boolean);
        if (clean.length) out[String(file)] = [...new Set(clean)];
      }
    }
    const keys = Object.keys(out);
    data.settings.pcbLayers = keys.length > 300
      ? Object.fromEntries(keys.slice(-300).map((k) => [k, out[k]]))
      : out;
  })();
  // V2.0: migrate old vscodePath → vscodiumPath only when it points at VSCodium
  if (!data.settings.vscodiumPath && data.settings.vscodePath && /vscodium|codium/i.test(data.settings.vscodePath)) {
    data.settings.vscodiumPath = data.settings.vscodePath;
  }
  if (!Array.isArray(data.projects)) data.projects = [];

  // always run migration so V1.0 stores open cleanly
  data.projects = data.projects.map((p) => migrateProject(p));
  data.storeVersion = STORE_VERSION;
  persist();
  return data;
}

function requireInit() {
  if (!data) init();
  return data;
}

function getAll() {
  return requireInit();
}

function getProject(id) {
  return requireInit().projects.find((p) => p.id === id) || null;
}

function createProject(input) {
  const db = requireInit();
  const project = {
    id: crypto.randomUUID(),
    ...normalizeProjectInput(input),
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  db.projects.unshift(project);
  persist();
  return project;
}

function updateProject(id, input) {
  const db = requireInit();
  const idx = db.projects.findIndex((p) => p.id === id);
  if (idx < 0) throw new Error(`项目不存在: ${id}`);
  const prev = db.projects[idx];
  const next = {
    id: prev.id,
    createdAt: prev.createdAt,
    ...normalizeProjectInput({ ...prev, ...input }),
    updatedAt: nowIso(),
  };
  // preserve nested ids when incoming omitted them
  db.projects[idx] = next;
  persist();
  return next;
}

function deleteProject(id) {
  const db = requireInit();
  const before = db.projects.length;
  db.projects = db.projects.filter((p) => p.id !== id);
  if (db.projects.length === before) throw new Error(`项目不存在: ${id}`);
  persist();
  return true;
}

/** 按给定 id 顺序重排项目列表（2026-11-19 用户：项目排序功能）；列表里没有的 id 保持原相对顺序追加在后。 */
function setOrder(ids) {
  const db = requireInit();
  const map = new Map(db.projects.map((p) => [p.id, p]));
  const next = [];
  for (const id of ids) {
    const p = map.get(id);
    if (p) {
      next.push(p);
      map.delete(id);
    }
  }
  for (const p of db.projects) if (map.has(p.id)) next.push(p);
  db.projects = next;
  persist();
  return next;
}

function getSettings() {
  return { ...requireInit().settings };
}

function setSettings(patch = {}) {
  const db = requireInit();
  db.settings = { ...db.settings, ...patch };
  persist();
  return { ...db.settings };
}

function exportTo(filePath) {
  const db = requireInit();
  fs.writeFileSync(filePath, JSON.stringify(db, null, 2), 'utf8');
  return true;
}

function importFrom(filePath) {
  const incoming = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const db = requireInit();
  const map = new Map(db.projects.map((p) => [p.id, p]));
  let added = 0;
  let updated = 0;
  for (const item of incoming.projects || []) {
    if (!item) continue;
    const migrated = migrateProject(item);
    if (!migrated.id) migrated.id = crypto.randomUUID();
    if (map.has(migrated.id)) {
      const idx = db.projects.findIndex((p) => p.id === migrated.id);
      db.projects[idx] = migrated;
      updated += 1;
    } else {
      db.projects.push(migrated);
      added += 1;
    }
  }
  if (incoming.settings) db.settings = { ...db.settings, ...incoming.settings };
  persist();
  return { ok: true, added, updated, total: db.projects.length };
}

/**
 * 核显加速开关的**早期同步读取**（不需要 init()，也不改任何文件）。
 *
 * 为什么单独一个函数：Electron 只在 app ready 之前接受
 * `app.disableHardwareAcceleration()`，而 store.init() 挂在 app.whenReady 链上（见 main.js）——
 * 那时候再决定已经晚了（GPU 进程/合成器参数都定下来了）。
 *
 * 读不到文件 / JSON 坏了 / 形状不对 → 一律返回 true（按「开」处理）：
 * 读盘失败不该把应用悄悄降级成 CPU 渲染。
 */
function readGpuAccelSync() {
  try {
    const p = ensurePath();
    if (!fs.existsSync(p)) return true;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return !(raw && raw.settings && raw.settings.gpuAccel === false);
  } catch {
    return true;
  }
}

module.exports = {
  init,
  getStorePath,
  readGpuAccelSync,
  getAll,
  setOrder,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  getSettings,
  setSettings,
  flushPersistSync,
  exportTo,
  importFrom,
  migrateProject,
};
