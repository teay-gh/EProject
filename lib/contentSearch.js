'use strict';

/**
 * EProject V5.3 — 左侧栏全局内容搜索（主进程）。
 *
 * 一次查询同时覆盖四类目标（硬件 + 软件同一趟）：
 *   sheets   — 台账里登记的原理图（*.kicad_sch）
 *   pcbs     — 台账里登记的 PCB（*.kicad_pcb）
 *   projects — 台账里登记的 KiCad 工程文件（*.kicad_pro：网表规则 / 默认设置）
 *   sw       — 各项目的软件根目录（文本内容全文匹配）
 *
 * 约束（防止大工程把主进程拖死）：
 *   - 单文件 > 8MB 跳过；含 NUL 视为二进制跳过（KiCad PCB 普遍 2~6MB，须放行）
 *   - 总扫描文件数 / 总读取字节数双重上限，到顶即 truncated
 *   - 跳过生成物/依赖目录（build、dist、out、managed_components、node_modules、.git…）
 *     与 *-backups、.history；这些目录里的内容**不参与搜索**，界面会提示最近跳过了什么
 *   - 每组最多 1000 条命中（单文件最多 100 条）；真被截断时 truncated=true，界面照实提示
 * 只用 Node 内置模块（项目约定：零第三方依赖）。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MAX_FILES = 4000;
const MAX_BYTES = 64 * 1024 * 1024; // 64MB 总读取上限
const MAX_FILE_SIZE = 8 * 1024 * 1024; // 单文件 8MB（真实 .kicad_pcb 常 2~6MB，1MB 上限会漏掉整块板图）
const MAX_HITS_PER_GROUP = 3000; // 40 → 200 → 1000 → 3000：真实工程实测一块 PCB 搜 3 个字符就有 647 处命中
const HITS_PER_FILE = 1000; // 3/2 → 10 → 100 → 1000：每条命中的价值是「点一下跳到那一行」，藏起来才是真的搜不全
const SNIPPET_LEN = 220;

const SKIP_DIRS = new Set([
  '.git', '.svn', '.hg', '.vs', '.idea', '.pio', '.vscode',
  'node_modules', '__pycache__', 'build', 'dist', 'out', 'managed_components',
  'dependencies.lock', '.history', '.cache', 'coverage',
]);

/** 面向用户的「被跳过目录」摘要：只列生成/依赖目录，不含 VCS 细节（界面提示用）。 */
const SKIP_DIRS_NOTE = ['build', 'dist', 'out', 'managed_components', 'node_modules', '.vscode'];

function skipDir(name) {
  if (SKIP_DIRS.has(name)) return true;
  if (/[-_]backups?$/i.test(name)) return true; // KiCad 自动备份目录
  return false;
}

/** 截取命中行：去掉行首行尾空白，按命中位置裁出上下文 */
function snippetAround(text, pos, qLen) {
  const start = Math.max(0, pos - 60);
  const end = Math.min(text.length, pos + qLen + 140);
  let s = text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) s = '…' + s;
  if (end < text.length) s = s + '…';
  return s.slice(0, SNIPPET_LEN);
}

/**
 * 硬件命中分类（2026-11-13 用户：「搜索结果包含器件和连线，只需要显示器件本体即可」）：
 *   conn = 连线/网络（PCB 的 (net …) 网络声明、焊盘内联网络引用、走线/过孔/铺铜；
 *           原理图的 wire/bus/网络标签）；part = 其余（器件的 Reference/Value/封装属性等）。
 * 判据两条：① 行首就是连线类记录；② 命中落在 (net N "…")/(net_name "…") 的引号网络名里。
 */
function hwHitKind(lineText, matchIdx) {
  const trimmed = lineText.trimStart();
  const connHeads = [
    '(net ', '(net_name ', '(segment ', '(via ', '(arc ', '(zone ',
    '(wire ', '(bus ', '(junction ', '(no_connect ',
    '(label ', '(global_label ', '(hierarchical_label ', '(netclass_flag ',
  ];
  for (const h of connHeads) {
    if (trimmed.startsWith(h)) return 'conn';
  }
  const qo = lineText.lastIndexOf('"', Math.max(0, matchIdx - 1));
  if (qo > 0) {
    const before = lineText.slice(0, qo).trimEnd();
    const open = before.lastIndexOf('(');
    if (open >= 0) {
      const head = before.slice(open + 1).trimEnd();
      if (head === 'net' || head === 'net_name' || head.startsWith('net ') || head.startsWith('net_name ')) {
        return 'conn';
      }
    }
  }
  return 'part';
}

/** 统计 content 里 lowerQ 出现的总次数（只看数量，不做任何切片，成本 = 一次 indexOf 扫描）。 */
function countMatches(lower, lowerQ) {
  let n = 0;
  let from = 0;
  for (;;) {
    const i = lower.indexOf(lowerQ, from);
    if (i === -1) return n;
    n += 1;
    from = i + (lowerQ.length || 1);
  }
}

/**
 * 扫一个文件的内容，把命中追加进 out（不区分大小写）。
 * 返回「因为到达 cap 而被丢弃的命中数」——上层据此把 truncated 置位，界面才不会假装结果完整。
 * 行号增量维护：命中位置天然递增，老实现每条都 slice+split 整个文件，正是当初把上限压到
 * 10 条的原因之一（大 .map / 大 PCB 上会卡住主进程）。
 */
async function grepText(content, q, lowerQ, cap, out, classify) {
  const lower = content.toLowerCase();
  let from = 0;
  let line = 1;
  let countedTo = 0; // 已经计入 line 的字符位置
  let dropped = 0;
  for (;;) {
    const i = lower.indexOf(lowerQ, from);
    if (i === -1) break;
    // 把 countedTo → i 之间的换行补进行号
    let nl = content.indexOf('\n', countedTo);
    while (nl !== -1 && nl < i) {
      line += 1;
      countedTo = nl + 1;
      nl = content.indexOf('\n', countedTo);
    }
    if (out.length < cap) {
      const lineStart = content.lastIndexOf('\n', i - 1) + 1;
      let lineEnd = content.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = content.length;
      const lineText = content.slice(lineStart, lineEnd);
      const matchIdx = i - lineStart;
      const hit = { line, col: matchIdx + 1, text: snippetAround(lineText, matchIdx, q.length) };
      if (classify) hit.kind = classify(lineText, matchIdx) || 'part';
      out.push(hit);
    } else {
      dropped += 1;
    }
    from = i + (q.length || 1);
  }
  return dropped;
}

/**
 * 读一个文件并把命中追加进 out（不区分大小写）。
 * 返回被 cap 丢掉的命中数；文件被跳过（超大/二进制/读不到）时返回 0。
 */
async function grepFile(file, lowerQ, q, cap, out, budget, classify) {
  if (out.length >= cap) return 0;
  let st;
  try {
    st = await fsp.stat(file);
  } catch {
    return 0;
  }
  if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_SIZE) return 0;
  budget.files += 1;
  budget.bytes += st.size;
  let buf;
  try {
    buf = await fsp.readFile(file);
  } catch {
    return 0;
  }
  if (buf.includes(0)) return 0; // 二进制
  let content;
  try {
    content = buf.toString('utf8');
  } catch {
    return 0;
  }
  return await grepText(content, q, lowerQ, cap - out.length, out, classify);
}

/** 文件名命中（不读内容）——用户常直接搜图纸名 */
function nameHit(file, lowerQ) {
  return path.basename(file).toLowerCase().includes(lowerQ);
}

async function walk(root, onFile, budget) {
  const queue = [root];
  while (queue.length) {
    if (budget.files >= MAX_FILES || budget.bytes >= MAX_BYTES) return;
    const dir = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (budget.files >= MAX_FILES || budget.bytes >= MAX_BYTES) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skipDir(e.name)) queue.push(full);
      } else if (e.isFile()) {
        await onFile(full);
      }
    }
  }
}

/**
 * @param {string} query 用户输入（原样，内部转小写比较）
 * @param {{sheets?:Array, pcbs?:Array, projects?:Array, sw?:Array}} targets
 *   sheets/pcbs/projects: [{ file, projectId, name }]
 *   sw:                   [{ root, projectId }]
 */
async function search(query, targets = {}) {
  const q = String(query || '').trim();
  if (q.length < 1) {
    return { ok: true, query: q, sheets: [], pcbs: [], projects: [], sw: [], truncated: false };
  }
  const lowerQ = q.toLowerCase();
  const budget = { files: 0, bytes: 0 };

  const sheets = [];
  const pcbs = [];
  const projs = [];
  const swHits = [];
  let truncated = false;

  // 1) 原理图：文件名命中优先 + 内容命中
  for (const t of targets.sheets || []) {
    if (!t || !t.file) continue;
    if (sheets.length >= MAX_HITS_PER_GROUP) { truncated = true; break; }
    // 文件名命中先记一条（用户常直接搜图纸名），但**不能**因此跳过内容命中：
    // 实测 04_i2c_sensor.kicad_sch 搜 i2c 时，老实现只回 1 条文件行，文件里 18 处内容命中全丢。
    if (nameHit(t.file, lowerQ)) {
      sheets.push({ projectId: t.projectId, name: t.name || '', file: t.file, line: 0, text: path.basename(t.file) });
    }
    const out = [];
    const dropped = await grepFile(t.file, lowerQ, q, HITS_PER_FILE, out, budget, hwHitKind);
    if (dropped > 0) truncated = true;
    for (const h of out) sheets.push({ projectId: t.projectId, name: t.name || '', file: t.file, ...h });
  }

  // 2) PCB：同上
  for (const t of targets.pcbs || []) {
    if (!t || !t.file) continue;
    if (pcbs.length >= MAX_HITS_PER_GROUP) { truncated = true; break; }
    if (nameHit(t.file, lowerQ)) {
      pcbs.push({ projectId: t.projectId, name: t.name || '', file: t.file, line: 0, text: path.basename(t.file) });
    }
    const out = [];
    const dropped = await grepFile(t.file, lowerQ, q, HITS_PER_FILE, out, budget, hwHitKind);
    if (dropped > 0) truncated = true;
    for (const h of out) pcbs.push({ projectId: t.projectId, name: t.name || '', file: t.file, ...h });
  }

  // 3) KiCad 工程文件（.kicad_pro）：文件名叫命中，或内容里有（netclass/DRC/默认设置）
  for (const t of targets.projects || []) {
    if (!t || !t.file) continue;
    if (projs.length >= MAX_HITS_PER_GROUP) { truncated = true; break; }
    if (nameHit(t.file, lowerQ)) {
      projs.push({ projectId: t.projectId, name: t.name || '', file: t.file, line: 0, text: path.basename(t.file) });
    }
    const out = [];
    const dropped = await grepFile(t.file, lowerQ, q, HITS_PER_FILE, out, budget, hwHitKind);
    if (dropped > 0) truncated = true;
    for (const h of out) projs.push({ projectId: t.projectId, name: t.name || '', file: t.file, ...h });
  }

  // 4) 软件区：目录遍历全文匹配（文件名命中也收）；target 也可以只给一个文件（「当前文件」范围）
  const seen = new Set();
  for (const t of targets.sw || []) {
    if (!t || (!t.root && !t.file)) continue;
    if (swHits.length >= MAX_HITS_PER_GROUP) { truncated = true; break; }
    if (t.file) {
      // 单文件目标：只查这一个文件（rel 相对 root，缺失时用文件名）
      const one = path.resolve(t.file);
      if (seen.has(one) || !fs.existsSync(one)) continue;
      seen.add(one);
      const root = path.resolve(t.root || path.dirname(one));
      const rel = path.relative(root, one).replace(/\\/g, '/');
      const out = [];
      const dropped = await grepFile(one, lowerQ, q, HITS_PER_FILE, out, budget);
      if (dropped > 0) truncated = true; // 单文件超过上限：如实标记，不假装结果完整
      for (const h of out) swHits.push({ projectId: t.projectId, root, rel, file: one, ...h });
      continue;
    }
    const root = path.resolve(t.root);
    if (seen.has(root)) continue;
    seen.add(root);
    if (!fs.existsSync(root)) continue;
    await walk(root, async (file) => {
      if (swHits.length >= MAX_HITS_PER_GROUP) return;
      if (budget.files >= MAX_FILES || budget.bytes >= MAX_BYTES) return;
      const rel = path.relative(root, file).replace(/\\/g, '/');
      if (path.basename(file).toLowerCase().includes(lowerQ)) {
        // 文件名命中 ≠ 内容命中：两条都要给（老实现这里 return，把同文件的内容命中全吞了）
        swHits.push({ projectId: t.projectId, root, rel, file, line: 0, text: path.basename(file) });
      }
      const out = [];
      const dropped = await grepFile(file, lowerQ, q, HITS_PER_FILE, out, budget);
      if (dropped > 0) truncated = true;
      for (const h of out) swHits.push({ projectId: t.projectId, root, rel, file, ...h });
    }, budget);
  }

  if (budget.files >= MAX_FILES || budget.bytes >= MAX_BYTES) truncated = true;
  // 用户 2026-11-13：「搜索结果包含器件和连线，只需要显示器件本体即可」——
  // 硬件命中已按 kind 打标：只要存在器件命中，连线命中（网络/走线/铺铜/网络标签）就不上屏；
  // 搜网络名这种「只有连线命中」的情况照旧显示，否则网络名永远搜不到东西。
  const hwGroups = [sheets, pcbs, projs];
  if (hwGroups.some((arr) => arr.some((h) => h.kind === 'part'))) {
    for (const arr of hwGroups) {
      const keep = arr.filter((h) => h.kind !== 'conn');
      arr.length = 0;
      arr.push(...keep);
    }
  }
  // 界面提示：软件区搜索会跳过这些生成/依赖目录（有软件目标时才返回，避免误导）
  const swScanned = (targets.sw || []).some((x) => x && (x.root || x.file));
  if (sheets.length >= MAX_HITS_PER_GROUP || pcbs.length >= MAX_HITS_PER_GROUP || projs.length >= MAX_HITS_PER_GROUP || swHits.length >= MAX_HITS_PER_GROUP) {
    truncated = true;
  }
  return {
    ok: true,
    query: q,
    sheets,
    pcbs,
    projects: projs,
    sw: swHits,
    truncated,
    stats: budget,
    skippedDirs: swScanned ? SKIP_DIRS_NOTE : [],
  };
}

module.exports = { search };
