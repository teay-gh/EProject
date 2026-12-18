'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const kicadThemes = require('./kicadThemes');

const IGNORE_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.git',
  '.history',
  '__pycache__',
  '.vscode',
  '.idea',
  'Debug',
  'Release',
  '.cache',
]);

const KICAD_SCH = new Set(['.kicad_sch', '.sch']);
const KICAD_PCB = new Set(['.kicad_pcb']);
const KICAD_PRO = new Set(['.kicad_pro', '.pro']);

function walkFiles(dir, depth = 0, acc = []) {
  if (depth > 8) return acc;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') && ent.name !== '.') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (IGNORE_DIRS.has(ent.name)) continue;
      walkFiles(full, depth + 1, acc);
    } else if (ent.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

function displayName(file) {
  return path.basename(file, path.extname(file));
}

/**
 * Stable document id for one file path.
 * NOTE: never build this by truncating Buffer.from(path).toString('base64') —
 * files in the same directory share their leading bytes, so a short prefix
 * collides for the whole folder. That collision made every row in the hardware
 * pane look "selected" at once (state.activeHw.id === item.id matched all).
 * A hash of the full path is unique and stable across rescans.
 */
function fileId(prefix, file) {
  const hex = crypto.createHash('sha1').update(String(file)).digest('hex').slice(0, 16);
  return `${prefix}_${hex}`;
}

/** Collect ALL schematic / pcb / project files under a directory. */
function scan(dir) {
  if (!dir || !fs.existsSync(dir)) {
    return { ok: false, message: `目录不存在: ${dir}`, projectFile: '', sheets: [], pcbs: [] };
  }
  const files = walkFiles(dir);
  const projects = [];
  const sheets = [];
  const pcbs = [];

  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    if (KICAD_PRO.has(ext)) projects.push(f);
    else if (KICAD_SCH.has(ext)) sheets.push(f);
    else if (KICAD_PCB.has(ext)) pcbs.push(f);
  }

  const sortByName = (a, b) =>
    path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true });

  sheets.sort(sortByName);
  pcbs.sort(sortByName);
  projects.sort(sortByName);

  // 列表要显示「KiCad 里的图纸名」（用户 2026-10-09：「我的命名没有 01,02,03,04」）——
  // 文件名只是磁盘上的名字，光看它会把 01_power_input 当成图纸名。读根图纸的
  // Sheetname/Sheetfile 配对拿到真名；读不到就留空，调用方退回文件名。
  let nameIdx = new Map();
  try {
    const rootSch = chooseRootSheet(sheets, projects[0] || '');
    if (rootSch) nameIdx = sheetNameIndex(rootSch);
  } catch (err) {
    /* 读不到就算了，退回文件名 */
  }

  return {
    ok: true,
    rootDir: dir,
    projectFile: projects[0] || '',
    allProjects: projects,
    sheets: sheets.map((f) => ({
      id: fileId('sheet', f),
      name: displayName(f),
      sheetName: nameIdx.get(pathKey(f)) || '',
      file: f,
    })),
    pcbs: pcbs.map((f) => ({ id: fileId('pcb', f), name: displayName(f), file: f })),
  };
}

/** From a .kicad_pro, gather sibling + recursive sheets/pcbs. */
function inspectProject(projectFile) {
  if (!projectFile || !fs.existsSync(projectFile)) {
    return { ok: false, message: `文件不存在: ${projectFile}` };
  }
  const rootDir = path.dirname(projectFile);
  const base = path.basename(projectFile, path.extname(projectFile));
  const result = {
    ok: true,
    projectFile,
    rootDir,
    baseName: base,
    title: base,
    sheets: [],
    pcbs: [],
    company: '',
    rev: '',
    date: '',
  };

  const scanned = scan(rootDir);
  if (scanned.ok) {
    result.sheets = scanned.sheets;
    result.pcbs = scanned.pcbs;
    // ensure root sheet named like project is first
    result.sheets.sort((a, b) => {
      const am = a.name === base ? 0 : 1;
      const bm = b.name === base ? 0 : 1;
      return am - bm || a.name.localeCompare(b.name);
    });
    result.pcbs.sort((a, b) => {
      const am = a.name === base ? 0 : 1;
      const bm = b.name === base ? 0 : 1;
      return am - bm || a.name.localeCompare(b.name);
    });
  }

  const rootSch = result.sheets.find((s) => s.name === base);
  if (rootSch) {
    try {
      const meta = peekSch(rootSch.file);
      result.title = meta.title || result.title;
      result.company = meta.company || '';
      result.rev = meta.rev || '';
      result.date = meta.date || '';
    } catch {
      /* ignore */
    }
  }

  try {
    const json = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
    if (json.meta && json.meta.filename) {
      result.baseName = String(json.meta.filename).replace(/\.[^.]+$/, '');
    }
  } catch {
    /* ignore */
  }

  return result;
}

function peekSch(schPath) {
  if (!schPath || !fs.existsSync(schPath)) {
    return { title: '', company: '', rev: '', date: '', paper: '', components: { references: [], values: [] } };
  }
  const text = fs.readFileSync(schPath, 'utf8');
  const pick = (re) => {
    const m = text.match(re);
    return m ? m[1].trim().replace(/^"|"$/g, '') : '';
  };
  return {
    title: pick(/\(title\s+"([^"]*)"\)/) || pick(/^Title\s+"(.*)"/m),
    company: pick(/\(company\s+"([^"]*)"\)/) || pick(/^Comp\s+"(.*)"/m),
    rev: pick(/\(rev\s+"([^"]*)"\)/) || pick(/^Rev\s+"(.*)"/m),
    date: pick(/\(date\s+"([^"]*)"\)/) || pick(/^Date\s+"(.*)"/m),
    paper: pick(/\(paper\s+"([^"]*)"\)/),
    components: extractRefs(text),
  };
}

function extractRefs(text) {
  const refs = new Set();
  for (const m of text.matchAll(/\(property\s+"Reference"\s+"([^"]+)"/g)) {
    const r = m[1];
    if (r && !r.endsWith('?') && !r.startsWith('#PWR')) refs.add(r);
  }
  const values = new Set();
  for (const m of text.matchAll(/\(property\s+"Value"\s+"([^"]+)"/g)) {
    values.add(m[1]);
  }
  return {
    references: [...refs].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    values: [...values].slice(0, 50),
  };
}

function findKicadCli(explicit) {
  // 2026-10-25：KiCad 只能是用户在 设置 → 内置工具 里选的本机安装（不再随工程带一份）
  // （`settings.kicadRoot`，由 kicadBundled 统一解析）。下面按优先级收集候选，取第一个真实存在的。
  const candidates = [];
  try {
    const launch = require('./launch');
    const tools = launch.detectTools();
    if (tools.kicadCliPath) candidates.push(tools.kicadCliPath);
    if (tools.kicadDir) {
      candidates.push(path.join(tools.kicadDir, 'kicad-cli.exe'));
      candidates.push(path.join(tools.kicadDir, 'kicad-cli'));
    }
  } catch {
    /* ignore */
  }
  if (explicit && /kicad-cli(\.exe)?$/i.test(String(explicit))) candidates.push(explicit);
  /* 2026-10-25：不再有「内置/共享 vendor/kicad」，也不再猜写死的本机路径 ——
     只认设置里选的那份（settings.kicadRoot，经 kicadBundled 解析）+ 最后兜一次 PATH。 */
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['kicad-cli'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout) {
      candidates.push(r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean));
    }
  } catch {
    /* ignore */
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return '';
}

/**
 * Pick the SVG that corresponds to the requested sheet among a multi-sheet export.
 * Export names: root.svg, root-child.svg, root-other.svg
 * Requested file basename: root → root.svg; child → root-child.svg or child.svg
 */
/** 一份 .kicad_sch 里所有层次图纸的「图纸名 → 图纸文件」配对（子层递归）。
 *  为什么需要它：kicad-cli 导出的 SVG 是按**图纸名**命名的（实测 `<图纸名>-Power_Rail.svg`，
 *  而文件叫 02_power_rail.kicad_sch）—— 只按文件名猜，前几张图纸会全部落到根图纸那一页。 */
function readSheetPairs(schFile, seen = new Set(), acc = []) {
  const key = String(schFile || '').toLowerCase();
  if (!key || seen.has(key) || !fs.existsSync(schFile)) return acc;
  seen.add(key);
  let text = '';
  try {
    text = fs.readFileSync(schFile, 'utf8');
  } catch {
    return acc;
  }
  const dir = path.dirname(schFile);
  // 层图纸块：(sheet (at ..) (size ..) ... (property "Sheetname" "X") (property "Sheetfile" "y.kicad_sch") ...)
  for (const raw of text.split(/\(sheet\b/).slice(1)) {
    const chunk = raw.slice(0, 1200);
    const nm = chunk.match(/\(property\s+"Sheetname"\s+"([^"]*)"/);
    const fl = chunk.match(/\(property\s+"Sheetfile"\s+"([^"]*)"/);
    if (!nm || !fl) continue;
    const abs = path.resolve(dir, fl[1]);
    acc.push({ name: nm[1], file: abs });
    readSheetPairs(abs, seen, acc);
  }
  return acc;
}

/** 路径归一化 key：调用方可能给 D:/a/b 也可能给 D:\a\b，大小写也不定 —— 一律统一。 */
function pathKey(file) {
  return path.resolve(String(file || '')).toLowerCase();
}

/** sheet 文件 → 图纸名（key 用 pathKey）。 */
function sheetNameIndex(rootSch) {
  const map = new Map();
  for (const p of readSheetPairs(rootSch)) {
    const k = pathKey(p.file);
    if (!map.has(k)) map.set(k, p.name);
  }
  return map;
}

function pickSvgForSheet(svgFiles, sheetPath, sheetName = '') {
  if (!svgFiles.length) return '';
  const base = path.basename(sheetPath, path.extname(sheetPath)).toLowerCase();
  const names = svgFiles.map((f) => ({ file: f, name: path.basename(f, '.svg').toLowerCase() }));
  const want = String(sheetName || '').toLowerCase();

  // 1) 图纸名（权威：导出名 = <根名>-<图纸名>.svg，根图纸自己就是 <根名>.svg）
  if (want) {
    let hit = names.find((n) => n.name === want) || names.find((n) => n.name.endsWith(`-${want}`));
    if (hit) return hit.file;
  }

  // 2) 文件名精确/后缀（直接导出一张子图纸时，输出名就是它的文件名）
  let hit = names.find((n) => n.name === base);
  if (hit) return hit.file;
  hit = names.find((n) => n.name.endsWith(`-${base}`));
  if (hit) return hit.file;

  // 3) 到这一步说明这张图纸在这次导出里没出现 —— 返回空，让调用方单独导出它，
  //    **绝不要**退化成「唯一没有横线的页」：那会把每一张子图纸都显示成第一页。
  return '';
}

function findKicadCliCached(explicit) {
  return findKicadCli(explicit);
}

/* kicad-cli 偶尔会挂住（实测：连续导出多张图纸时有一次卡在子进程里不出来，
 * 于是那一张预览永远停在「渲染中…」）。所以给它一个硬超时：到点就整棵杀掉并报错，
 * 调用方（exportSvg / exportAllDocs）各自 catch 掉，其余图纸照常显示。 */
const CLI_TIMEOUT_MS = Number(process.env.EPROJECT_KICAD_CLI_TIMEOUT || 120000);

function runCli(cli, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { windowsHide: true });
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch {
        /* 杀不掉就算了，下面照样报错 */
      }
      reject(new Error(`kicad-cli 超时（${Math.round(CLI_TIMEOUT_MS / 1000)}s）：${args.slice(0, 2).join(' ')}`));
    }, CLI_TIMEOUT_MS);
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr || `kicad-cli exit ${code}`));
    });
  });
}

const PCB_LAYERS =
  'F.Cu,B.Cu,F.SilkS,B.SilkS,F.Mask,B.Mask,F.Paste,B.Paste,Edge.Cuts,F.Fab,B.Fab';

/**
 * 默认显示的 PCB 图层 —— 就是用户 2026-09-29 之前看到的那一套（11 层）。
 * 之所以要把它变成**默认值**而不是唯一值：同一天用户要求「把 PCB 的图层和隐藏功能
 * 加入 eproject 硬件区」，且明确「完全独立：不看 .kicad_prl，EProject 自己记住每个
 * PCB 的图层开关」。所以默认渲染与旧版逐像素一致，用户没动过开关时行为不变。
 */
const DEFAULT_PCB_LAYERS = PCB_LAYERS.split(',');

/** 分组：铜层 / 技术层 / 用户层（对齐 KiCad 外观面板的三大块）。 */
const TECHNICAL_LAYERS = new Set([
  'F.Adhes', 'B.Adhes', 'F.Paste', 'B.Paste', 'F.SilkS', 'B.SilkS',
  'F.Mask', 'B.Mask', 'F.CrtYd', 'B.CrtYd', 'F.Fab', 'B.Fab',
  'Edge.Cuts', 'Margin',
]);
const GROUP_LABEL = { copper: '铜层', technical: '技术层', user: '用户层' };

/** 悬浮提示用的中文名（KiCad 官方物料名，不是教程文案，仅 title）。 */
const LAYER_HINT = {
  'F.Cu': '顶层铜箔', 'B.Cu': '底层铜箔', 'F.SilkS': '顶层丝印', 'B.SilkS': '底层丝印',
  'F.Mask': '顶层阻焊', 'B.Mask': '底层阻焊', 'F.Paste': '顶层助焊', 'B.Paste': '底层助焊',
  'F.Adhes': '顶层胶水', 'B.Adhes': '底层胶水', 'F.CrtYd': '顶面外框', 'B.CrtYd': '底面外框',
  'F.Fab': '顶面装配', 'B.Fab': '底面装配', 'Edge.Cuts': '板框', Margin: '页边距',
  'Dwgs.User': '用户绘图', 'Cmts.User': '注释', 'Eco1.User': 'ECO1', 'Eco2.User': 'ECO2',
};

function layerGroup(name, type) {
  const t = String(type || '').toLowerCase();
  if (t === 'signal' || t === 'power' || t === 'mixed') return 'copper';
  if (TECHNICAL_LAYERS.has(name)) return 'technical';
  return 'user';
}

/**
 * 读一块板子 `(layers …)` 表里**实际存在**的图层（按 KiCad 层号排序）。
 * 只读文件头部：该表紧跟在 `(kicad_pcb` 之后，7 MB 的板子也只在头 512 KB 里。
 * 注意别把它和 stackup 里的 `(layer "F.SilkS" (type …))` 混淆 —— 两者的形状不同，
 * 这里只在 `(layers` 那一对括号的范围内匹配。
 */
function parseBoardLayers(pcbFile) {
  let text = '';
  try {
    const fd = fs.openSync(pcbFile, 'r');
    const buf = Buffer.alloc(512 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    text = buf.slice(0, n).toString('utf8');
  } catch {
    return [];
  }
  const start = text.indexOf('(layers');
  if (start < 0) return [];
  let depth = 0;
  let end = -1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return [];
  const block = text.slice(start, end);
  const out = [];
  const re = /\(\s*(\d+)\s+"([^"]+)"\s+(\w+)(?:\s+"([^"]*)")?/g;
  let m;
  while ((m = re.exec(block))) {
    const id = Number(m[1]);
    const name = m[2];
    const type = m[3];
    const userName = m[4] || '';
    const group = layerGroup(name, type);
    out.push({
      id,
      name,
      type,
      userName,
      group,
      groupLabel: GROUP_LABEL[group],
      hint: LAYER_HINT[name] || userName || '',
      kicadUser: userName,
    });
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}

/**
 * 图层名数组 → kicad-cli 的 --layers 取值；空/非法一律回落默认层。
 *
 * ⚠️ 顺序有意义：kicad-cli 按 --layers 给的先后**叠放**图层，实测同 11 层换个次序
 * 导出的 SVG 字节不同（体积一样、绘制次序不同）。所以默认那 11 层永远保持 V5.0 时代
 * 的原始次序（DEFAULT_PCB_LAYERS 的字面顺序）—— 用户没动开关时画面与 V5.0 逐像素一致；
 * 用户额外勾的非默认层（丝印/助焊/用户层等）排在后面，等于「点了就画在最上层」。
 */
function normalizePcbLayers(layers) {
  const arr = (Array.isArray(layers) ? layers : String(layers || '').split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);
  if (!arr.length) return DEFAULT_PCB_LAYERS.slice();
  const uniq = [...new Set(arr)];
  const legacy = new Map(DEFAULT_PCB_LAYERS.map((n, i) => [n, i]));
  // 稳定排序：默认层按老次序在前，其余保持调用方给的次序（板子层号顺序）排在后
  return uniq
    .map((n, i) => ({ n, i, rank: legacy.has(n) ? legacy.get(n) : 1000 }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.i - b.i))
    .map((x) => x.n);
}

async function exportPcbSvg(filePath, cli, extraArgs = [], layers = []) {
  // 用户 2026-09-30：「图层显示和工程本体独立，第一次导入 eproject 时全显示」——
  // 没有存过开关就用这块板子自己的**全部**图层（原来是回落 V5.0 的 11 层）。
  let want = (Array.isArray(layers) ? layers : String(layers || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  if (!want.length) {
    try {
      want = parseBoardLayers(filePath).map((l) => l.name);
    } catch {
      want = [];
    }
  }
  layers = want;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eproject-pcb-'));
  const outFile = path.join(outDir, 'board.svg');
  await runCli(cli, [
    'pcb',
    'export',
    'svg',
    '--output',
    outFile,
    ...extraArgs,
    '--layers',
    normalizePcbLayers(layers).join(','),
    '--mode-single',
    // 完整页面（--exclude-drawing-sheet 去掉图框/标题栏），保证整板落在 SVG 的
    // viewBox 内。**绝对不要用 --scale**：它只放大几何、不放大 viewBox，
    // 结果 viewBox 只覆盖左上角一块（实测 --scale 2 时内容 331×199 而 viewBox
    // 仅 160×98 → 只能看到约 1/4 的板子，就是「PCB 显示不完全」的根因）。
    '--page-size-mode',
    '0',
    '--exclude-drawing-sheet',
    filePath,
  ]);
  if (fs.existsSync(outFile)) return fs.readFileSync(outFile, 'utf8');
  const any = fs.readdirSync(outDir).filter((f) => f.endsWith('.svg'));
  if (!any.length) throw new Error('PCB SVG 导出失败：未生成输出文件。');
  return fs.readFileSync(path.join(outDir, any[0]), 'utf8');
}

/** Export one schematic (may write root.svg + root-child.svg pages). Returns list of files. */
async function exportSchPages(filePath, cli, extraArgs = []) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eproject-sch-'));
  await runCli(cli, ['sch', 'export', 'svg', '--output', outDir, ...extraArgs, filePath]);
  return fs
    .readdirSync(outDir)
    .filter((f) => f.toLowerCase().endsWith('.svg'))
    .map((f) => path.join(outDir, f));
}

function chooseRootSheet(sheetFiles, projectFile) {
  if (!sheetFiles.length) return '';
  const projBase = projectFile
    ? path.basename(projectFile, path.extname(projectFile)).toLowerCase()
    : '';
  if (projBase) {
    const hit = sheetFiles.find(
      (f) => path.basename(f, path.extname(f)).toLowerCase() === projBase
    );
    if (hit) return hit;
  }
  // prefer shallowest / shortest basename without being a hierarchical child name
  return [...sheetFiles].sort(
    (a, b) => path.basename(a).length - path.basename(b).length
  )[0];
}

/**
 * Pre-render ALL schematic sheets and PCBs in one go (cached SVG map).
 * Hierarchical schematics are exported once from the root and mapped to each sheet file.
 */
async function exportAllDocs(sheetFiles = [], pcbFiles = [], projectFile = '', explicitCli = '', themeId = '', pcbLayers = {}) {
  const cli = findKicadCliCached(explicitCli);
  if (!cli) {
    return {
      ok: false,
      error: '未找到 kicad-cli，无法内嵌渲染图纸。请在 设置 → 内置工具 里点「浏览」选本机 KiCad 安装目录（含 bin\\）。',
      docs: {},
    };
  }
  const theme = kicadThemes.resolve(cli, themeId);
  const schArgs = kicadThemes.cliArgs(theme, 'sch');
  const pcbArgs = kicadThemes.cliArgs(theme, 'pcb');
  const layerMap = pcbLayers && typeof pcbLayers === 'object' ? pcbLayers : {};

  const docs = {}; // filePath -> { ok, svg } | { ok:false, error }
  const sheets = [...new Set(sheetFiles.filter(Boolean))];
  const pcbs = [...new Set(pcbFiles.filter(Boolean))];

  // 1) schematic hierarchy in one export
  const rootSch = chooseRootSheet(sheets, projectFile);
  const covered = new Set();
  if (rootSch) {
    try {
      const pages = await exportSchPages(rootSch, cli, schArgs);
      // 根图纸里记着「图纸名 → 图纸文件」；导出的 SVG 名用的是图纸名（见 readSheetPairs 说明）
      const nameIdx = sheetNameIndex(rootSch);
      for (const sch of sheets) {
        const picked = pickSvgForSheet(pages, sch, nameIdx.get(pathKey(sch)) || '');
        if (picked) {
          docs[sch] = { ok: true, svg: fs.readFileSync(picked, 'utf8') };
          covered.add(sch);
        }
      }
    } catch (err) {
      docs[rootSch] = { ok: false, error: String(err.message || err) };
      covered.add(rootSch);
    }
  }

  // 2) any remaining standalone sheets
  for (const sch of sheets) {
    if (covered.has(sch)) continue;
    try {
      const pages = await exportSchPages(sch, cli, schArgs);
      const picked = pickSvgForSheet(pages, sch);
      docs[sch] = { ok: true, svg: fs.readFileSync(picked, 'utf8') };
    } catch (err) {
      docs[sch] = { ok: false, error: String(err.message || err) };
    }
  }

  // 3) each PCB —— 每块板子用它自己的图层开关（缺省 = 默认 11 层）
  for (const pcb of pcbs) {
    try {
      docs[pcb] = { ok: true, svg: await exportPcbSvg(pcb, cli, pcbArgs, layerMap[pcb]) };
    } catch (err) {
      docs[pcb] = { ok: false, error: String(err.message || err) };
    }
  }

  return { ok: true, docs, usedCli: cli };
}

/**
 * Export one schematic or pcb to SVG for embedded preview.
 */
async function exportSvg(filePath, kind = 'sch', explicitCli = '', themeId = '', layers = null) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`文件不存在: ${filePath}`);
  }
  const cli = findKicadCli(explicitCli);
  if (!cli) {
    throw new Error('未找到 kicad-cli，无法内嵌渲染图纸。请在 设置 → 内置工具 里点「浏览」选本机 KiCad 安装目录（含 bin\\）。');
  }

  const theme = kicadThemes.resolve(cli, themeId);

  if (kind === 'pcb') {
    return exportPcbSvg(filePath, cli, kicadThemes.cliArgs(theme, 'pcb'), layers || []);
  }

  const pages = await exportSchPages(filePath, cli, kicadThemes.cliArgs(theme, 'sch'));
  if (!pages.length) throw new Error('SVG 导出失败：未生成输出文件。');
  let chosen = pages.length === 1 ? pages[0] : '';
  if (!chosen) {
    // 一次导出出多张（说明传进来的是根图纸）：用根图纸里的「图纸名 → 文件」表挑对应那一页。
    let nameIdx = new Map();
    try {
      const sc = scan(path.dirname(filePath));
      if (sc.ok) {
        const root = chooseRootSheet(sc.sheets.map((x) => x.file), sc.projectFile);
        if (root) nameIdx = sheetNameIndex(root);
      }
    } catch {
      /* 挑不出来就退回第一页 */
    }
    chosen = pickSvgForSheet(pages, filePath, nameIdx.get(pathKey(filePath)) || '') || pages[0];
  }
  return fs.readFileSync(chosen, 'utf8');
}

module.exports = {
  scan,
  inspectProject,
  peekSch,
  exportSvg,
  exportAllDocs,
  extractRefs,
  pickSvgForSheet,
  readSheetPairs,
  sheetNameIndex,
  pathKey,
  fileId,
  parseBoardLayers,
  normalizePcbLayers,
  DEFAULT_PCB_LAYERS,
};
