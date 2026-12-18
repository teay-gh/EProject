'use strict';
/*
 * EProject V5.3 — 硬件工程「EProject数据」落盘（主进程侧）
 *
 * 目录约定（用户要求：调试与 AI 解析共用一个主文件夹，但内容互相隔开）：
 *   <硬件工程>/EProject数据/
 *        调试/波形/<时间戳>_<设备>.png      ← 截取的波形图片（+ 同名 .json 记录参数）
 *        调试/电压/<时间戳>_<设备>.csv      ← 采集到的电压序列
 *        调试/通讯/<时间戳>_<设备>.log      ← 串口 / 命令通讯记录
 *        调试/记录索引.md                    ← 给人和 AI 看的清单（每次保存后重写）
 *        AI解析/                             ← 第 4 条功能（原理图 / PCB 解析）用，互不干扰
 *        README.md                           ← 目录说明（AI 工作区直接读它就知道去哪找）
 *
 * 为什么放在硬件工程里：硬件工程目录同时是 AI 工作区（MimoCode）的项目根目录，
 * 放这里 AI 就能「直接访问相关信息」，不用另配权限。
 */

const fs = require('fs');
const path = require('path');

const ROOT_NAME = 'EProjectData';
const DEBUG_DIR = 'Debug';
const AI_DIR = 'AIAnalysis';
const SUBDIRS = { wave: 'Waveforms', voltage: 'Voltage', comm: 'Comm' };
const INDEX_NAME = 'index.md';
const LEGACY_ROOT = 'EProject数据';

/** 把旧中文目录布局迁移成全英文路径（新路径已存在时不覆盖，递归合并）。 */
function moveMerge(from, to) {
  if (!from || !to || from === to) return;
  if (!fs.existsSync(from)) return;
  if (!fs.existsSync(to)) {
    try { fs.renameSync(from, to); return; } catch { /* 跨盘/占用等 → 走逐个搬运 */ }
  }
  let st = null;
  try { st = fs.statSync(from); } catch { return; }
  if (!st.isDirectory()) {
    if (!fs.existsSync(to)) { try { fs.renameSync(from, to); } catch { /* ignore */ } }
    return;
  }
  let names = [];
  try { names = fs.readdirSync(from); } catch { return; }
  for (const name of names) moveMerge(path.join(from, name), path.join(to, name));
  try { fs.rmdirSync(from); } catch { /* 非空或占用就留着 */ }
}

/** 旧路径（EProject数据/调试/波形…）→ 全英文（EProjectData/Debug/Waveforms…）。幂等。 */
function migrateLegacyLayout(hwRoot) {
  const rootDir = String(hwRoot || '').trim();
  if (!rootDir) return '';
  const oldRoot = path.join(rootDir, LEGACY_ROOT);
  const newRoot = path.join(rootDir, ROOT_NAME);
  if (fs.existsSync(oldRoot)) moveMerge(oldRoot, newRoot);
  const root = fs.existsSync(newRoot) ? newRoot : '';
  if (!root) return '';
  moveMerge(path.join(root, '调试'), path.join(root, DEBUG_DIR));
  moveMerge(path.join(root, 'AI解析'), path.join(root, AI_DIR));
  moveMerge(path.join(root, '技术手册'), path.join(root, 'Datasheets'));
  moveMerge(path.join(root, '图片'), path.join(root, 'Images'));
  moveMerge(path.join(root, '其他文件'), path.join(root, 'OtherFiles'));
  const dbg = path.join(root, DEBUG_DIR);
  if (fs.existsSync(dbg)) {
    moveMerge(path.join(dbg, '波形'), path.join(dbg, SUBDIRS.wave));
    moveMerge(path.join(dbg, '电压'), path.join(dbg, SUBDIRS.voltage));
    moveMerge(path.join(dbg, '通讯'), path.join(dbg, SUBDIRS.comm));
    moveMerge(path.join(dbg, '记录索引.md'), path.join(dbg, INDEX_NAME));
  }
  const ai = path.join(root, AI_DIR);
  if (fs.existsSync(ai)) {
    moveMerge(path.join(ai, '手册'), path.join(ai, 'Manuals'));
    moveMerge(path.join(ai, '解析结果.md'), path.join(ai, 'result.md'));
    moveMerge(path.join(ai, '解析结果.json'), path.join(ai, 'result.json'));
    moveMerge(path.join(ai, '输入摘要.json'), path.join(ai, 'input.json'));
    moveMerge(path.join(ai, 'AI原始回答.md'), path.join(ai, 'ai-raw.md'));
  }
  return root;
}

function stamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeName(s, fallback = 'record') {
  let t = String(s == null ? '' : s).trim();
  // 2026-11-25「所有调试和串口保存的文件都使用英文命名」：已知设备中文名先译成英文，
  // 其余非 ASCII 字符一律剔除 —— 文件名从此只可能是 ASCII。
  for (const [zh, en] of Object.entries(NAME_EN)) t = t.split(zh).join(en);
  t = t.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_+/g, '_').replace(/^[\._]+/, '').slice(0, 60);
  return t || fallback;
}

/** 设备中文名 → 英文文件名片段（文件名英文化的词汇表）。 */
const NAME_EN = {
  串口终端: 'serial_terminal', 串口助手: 'serial_monitor', 串口: 'serial',
  示波器: 'oscilloscope', 逻辑分析仪: 'logic_analyzer', 信号发生器: 'signal_generator',
  电源: 'power', 电压: 'voltage', 波形: 'wave', 通讯: 'comm', 调试: 'debug', 记录: 'record',
};

/** 历史文件名英文化（只改名、内容不动）：把目录里带非 ASCII 的旧文件名换成英文版。
 *  挂在 ensure() 里 —— 保存与列表都过它，旧数据第一次被看到就自动治好。 */
function migrateEnglishNames(dir) {
  const renamed = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return renamed; }
  for (const f of names) {
    if (!/[^\x00-\x7F]/.test(f)) continue;
    const ext = path.extname(f);
    const base = path.basename(f, ext);
    const m = base.match(/^(\d{8}-\d{6})_(.*)$/);
    const nb = m ? `${m[1]}_${safeName(m[2], 'record')}` : safeName(base, 'record');
    let target = `${nb}${ext}`;
    let i = 2;
    while (names.includes(target)) { target = `${nb}_${i}${ext}`; i += 1; }
    try {
      fs.renameSync(path.join(dir, f), path.join(dir, target));
      renamed.push({ from: f, to: target });
    } catch { /* 文件正被占用等，下回再试 */ }
  }
  return renamed;
}

function dataRoot(hwRoot) {
  if (!hwRoot) throw new Error('缺少硬件工程目录');
  migrateLegacyLayout(hwRoot);
  return path.join(hwRoot, ROOT_NAME);
}
function debugDir(hwRoot) { return path.join(dataRoot(hwRoot), DEBUG_DIR); }
function aiDir(hwRoot) { return path.join(dataRoot(hwRoot), AI_DIR); }

/** 建目录 + （首次）写说明文件，返回几个关键路径。 */
function ensure(hwRoot) {
  migrateLegacyLayout(hwRoot);
  const root = dataRoot(hwRoot);
  const dbg = debugDir(hwRoot);
  const subs = {
    [SUBDIRS.wave]: path.join(dbg, SUBDIRS.wave),
    [SUBDIRS.voltage]: path.join(dbg, SUBDIRS.voltage),
    [SUBDIRS.comm]: path.join(dbg, SUBDIRS.comm),
  };
  for (const d of [root, dbg, aiDir(hwRoot), ...Object.values(subs)]) fs.mkdirSync(d, { recursive: true });
  const readme = path.join(root, 'README.md');
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(readme, [
      `# EProject Data`,
      ``,
      `本目录由 EProject 自动创建/维护，AI 工作区可以直接读取（全英文路径，兼容中英文系统）：`,
      ``,
      `- \`Debug/\`：多合一调试上位机（Zookee 串口 / Scopy M2K）产出的采集数据`,
      `  - \`Waveforms/\`：截取的波形图片（\`.png\`），同名 \`.json\` 记录当时的时基/档位/设备/读数`,
      `  - \`Voltage/\`：采集到的电压序列（\`.csv\`，含时间戳与各通道电压）`,
      `  - \`Comm/\`：串口收发 / iio 命令的通讯记录（\`.log\`）`,
      `  - \`index.md\`：以上记录的清单（每次保存后重写）`,
      `- \`AIAnalysis/\`：原理图 / PCB 的 AI 解析结果（与调试数据分开存放）`,
      `- \`Datasheets/\`：技术手册 PDF`,
      `- \`Images/\`、\`OtherFiles/\`：AI 输入框的图片与其他附件`,
      ``,
      `工程信息：${path.basename(hwRoot)}`,
      ``,
    ].join('\n'), 'utf8');
  }
  // 历史文件名英文化（2026-11-25）：保存与列表都经过这里，旧数据第一次被看到就自动改名
  for (const d of [subs[SUBDIRS.wave], subs[SUBDIRS.voltage], subs[SUBDIRS.comm]]) migrateEnglishNames(d);
  return { root, debug: dbg, ai: aiDir(hwRoot), waves: subs[SUBDIRS.wave], volts: subs[SUBDIRS.voltage], comms: subs[SUBDIRS.comm] };
}

function writeIndex(hwRoot) {
  const p = ensure(hwRoot);
  const list = (dir) => {
    try { return fs.readdirSync(dir).filter((f) => !f.startsWith('.')).sort().reverse(); } catch { return []; }
  };
  const ts = (dir, f) => { try { return fs.statSync(path.join(dir, f)).mtime.toLocaleString('zh-CN'); } catch { return ''; } };
  const sz = (dir, f) => { try { return fs.statSync(path.join(dir, f)).size; } catch { return 0; } };
  const kb = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
  const sec = (title, dir, ext) => {
    const files = list(dir).filter((f) => f.toLowerCase().endsWith(ext));
    if (!files.length) return [`### ${title}`, ``, `（暂无）`, ``];
    return [`### ${title}`, ``, ...files.map((f) => `- \`${f}\` — ${ts(dir, f)} · ${kb(sz(dir, f))}`), ``];
  };
  const out = [
    `# 调试记录索引`, ``,
    `工程：${path.basename(hwRoot)} · 最近更新：${new Date().toLocaleString('zh-CN')}`, ``,
    `> 由 EProject V5.3 调试功能自动维护；AI 工作区可直接读本文件了解已采到的数据，`,
    `> 原始文件在同级 \`${SUBDIRS.wave}/\`、\`${SUBDIRS.voltage}/\`、\`${SUBDIRS.comm}/\` 目录下。`, ``,
    ...sec('波形图片', p.waves, '.png'),
    ...sec('电压序列', p.volts, '.csv'),
    ...sec('通讯记录', p.comms, '.log'),
  ];
  fs.writeFileSync(path.join(p.debug, INDEX_NAME), out.join('\n'), 'utf8');
  return out.join('\n');
}

/** 波形图片：dataURL 或纯 base64 → png + 同名 json（参数、读数、设备）。 */
function saveWave({ hwRoot, name, dataUrl, meta = {} }) {
  const p = ensure(hwRoot);
  const b64 = String(dataUrl || '').replace(/^data:image\/png;base64,/, '');
  if (!b64) return { ok: false, error: '没有图片数据' };
  const file = `${stamp()}_${safeName(name, 'wave')}.png`;
  const abs = path.join(p.waves, file);
  const buf = Buffer.from(b64, 'base64');
  fs.writeFileSync(abs, buf);
  const side = abs.replace(/\.png$/, '.json');
  fs.writeFileSync(side, JSON.stringify({ kind: '波形图片', file, savedAt: new Date().toISOString(), ...meta }, null, 2), 'utf8');
  writeIndex(hwRoot);
  return { ok: true, file, abs, sidecar: side, bytes: buf.length };
}

/** 电压序列：rows = [[时间, 通道名, 电压V], …] 或 [{t,ch,v}]。 */
function saveVoltage({ hwRoot, name, rows = [], meta = {} }) {
  const p = ensure(hwRoot);
  const file = `${stamp()}_${safeName(name, 'voltage')}.csv`;
  const abs = path.join(p.volts, file);
  const lines = ['时间,通道,电压(V)'];
  for (const r of rows) {
    if (Array.isArray(r)) lines.push(r.map((x) => String(x)).join(','));
    else lines.push([r.t, r.ch, r.v].map((x) => String(x)).join(','));
  }
  fs.writeFileSync(abs, lines.join('\n') + '\n', 'utf8');
  fs.writeFileSync(abs.replace(/\.csv$/, '.json'), JSON.stringify({ kind: '电压序列', file, savedAt: new Date().toISOString(), points: rows.length, ...meta }, null, 2), 'utf8');
  writeIndex(hwRoot);
  return { ok: true, file, abs, points: rows.length };
}

/** 通讯记录：lines = ['时间  方向  内容', …]。 */
function saveComm({ hwRoot, name, lines = [], meta = {} }) {
  const p = ensure(hwRoot);
  const file = `${stamp()}_${safeName(name, 'comm')}.log`;
  const abs = path.join(p.comms, file);
  const head = [
    `# EProject V5.3 通讯记录`,
    `# 设备：${meta.device || '-'}  端口：${meta.port || '-'}  波特率：${meta.baud || '-'}`,
    `# 保存时间：${new Date().toLocaleString('zh-CN')}  条数：${lines.length}`,
    '',
  ];
  fs.writeFileSync(abs, head.concat(lines.map(String)).join('\n') + '\n', 'utf8');
  writeIndex(hwRoot);
  return { ok: true, file, abs, lines: lines.length };
}

/** 记录清单（界面侧栏「采集数据」用）。 */
function listRecords({ hwRoot, limit = 30 } = {}) {
  if (!hwRoot) return { ok: false, error: '缺少硬件工程目录' };
  const p = ensure(hwRoot);
  const scan = (dir, ext, kind) => {
    try {
      return fs.readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith(ext))
        .map((f) => {
          const st = fs.statSync(path.join(dir, f));
          return { kind, file: f, bytes: st.size, mtime: st.mtime.toISOString(), dir };
        })
        .sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
        .slice(0, limit);
    } catch { return []; }
  };
  return {
    ok: true,
    dataRoot: p.root,
    debug: p.debug,
    records: [...scan(p.waves, '.png', '波形'), ...scan(p.volts, '.csv', '电压'), ...scan(p.comms, '.log', '通讯')]
      .sort((a, b) => (a.mtime < b.mtime ? 1 : -1)),
  };
}

/** 打开记录（图片给 base64，文本给正文，供界面预览）。 */
function readRecord({ hwRoot, kind, file }) {
  const p = ensure(hwRoot);
  const dir = kind === '电压' ? p.volts : kind === '通讯' ? p.comms : p.waves;
  let abs = path.join(dir, path.basename(file));
  if (!fs.existsSync(abs)) {
    // ensure() 可能刚把旧中文名迁成英文（2026-11-25）：按同一词汇表译名兜底再找一次
    const b = path.basename(file);
    const ext = path.extname(b);
    const alt = path.join(dir, `${safeName(path.basename(b, ext), 'record')}${ext}`);
    if (fs.existsSync(alt)) abs = alt;
  }
  if (!fs.existsSync(abs)) return { ok: false, error: '记录不存在' };
  if (/\.png$/i.test(abs)) {
    const b = fs.readFileSync(abs);
    const side = abs.replace(/\.png$/, '.json');
    return {
      ok: true, kind, file: path.basename(abs), bytes: b.length, mime: 'image/png',
      dataUrl: 'data:image/png;base64,' + b.toString('base64'),
      meta: fs.existsSync(side) ? JSON.parse(fs.readFileSync(side, 'utf8')) : null,
    };
  }
  return { ok: true, kind, file: path.basename(abs), text: fs.readFileSync(abs, 'utf8').slice(0, 200000), bytes: fs.statSync(abs).size };
}

module.exports = {
  ROOT_NAME, DEBUG_DIR, AI_DIR, SUBDIRS, INDEX_NAME,
  dataRoot, debugDir, aiDir, ensure, writeIndex, stamp, safeName,
  saveWave, saveVoltage, saveComm, listRecords, readRecord,
  migrateLegacyLayout,
};
