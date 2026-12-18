'use strict';
/*
 * EProject V5.3 — 原理图 / PCB 摘要提取（主进程侧，给 AI 解析用）
 *
 * 目的（用户原话）：「解析原理图和 PCB 是为了软件区域能够了解到主控的相关信息以及器件如何
 * 控制还有对应引脚」。所以这里不做花哨的图形分析，只抽三样东西——**可信、可核对**：
 *   ① 元器件清单：位号 / 型号 / 封装库（来自 .kicad_sch 的 symbol 与 .kicad_pcb 的 footprint）
 *   ② 引脚 → 网络：直接读 .kicad_pcb 里每个 footprint 的 pad 与其 (net …)，这就是网表的真身，
 *      比从原理图猜测连线可靠得多（KiCad 更新 PCB 时网表已经算好了）
 *   ③ 主控与它挂的器件：按库名/型号认出 MCU（ESP32/STM32/RP2040/…），再按「与主控共用网络」
 *      反推哪些器件由主控控制，以及挂在主控的哪个引脚上
 *
 * 解析器就是一个 S 表达式分词器（KiCad 10 的 .kicad_pcb / .kicad_sch 都是 S 表达式）：
 * 括号配对 + 字符串字面量跳过，维护一个 tag 栈，只关心 footprint / pad / net / property /
 * symbol / lib_id。4 MB 的 PCB 一次过，实测几百毫秒。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MCU_HINT = /(mcu|esp32|esp8266|esp-?p4|stm32|rp2040|rp2350|atmega|attiny|ch32|gd32|nrf5|nrf52|nrf91|msp430|pic1[68]|samd|stc8|stc15|wch|befores?|xiao|raspberry\s*pi\s*pico)/i;
// 电源/地网络：+3V3_SYS、+5V_BAT、VDD_3V3、VBUS、VREF+、GND 这些都不是「信号」，
// 不排除的话去耦电容会全被算成「主控控制的器件」（实测 138 个里一大半是 100nF）。
const POWER_NET = /^(\+|-)?(gnd|agnd|dgnd|pgnd|earth|vss|vdd|vddio|vcc|vbat|vbus|vin|vmid|vref|pwr|1v8|2v5|3v3|5v0|5v|12v|24v|48v)([a-z0-9_+.\-]*)$/i;

/** 极简 S 表达式遍历：对每个起始 tag 回调 {tag, strings[], at, end, depth}。 */
function walkSexpr(text, onOpen) {
  const stack = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      // 字符串：KiCad 里 \" 是转义引号
      let j = i + 1;
      let s = '';
      while (j < n) {
        if (text[j] === '\\' && j + 1 < n) { s += text[j + 1]; j += 2; continue; }
        if (text[j] === '"') break;
        s += text[j];
        j++;
      }
      if (stack.length) stack[stack.length - 1].strings.push(s);
      i = j + 1;
      continue;
    }
    if (ch === '(') {
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) j++;
      let k = j;
      while (k < n && !/[\s()"]/.test(text[k])) k++;
      const tag = text.slice(j, k);
      const frame = { tag, strings: [], start: i, depth: stack.length };
      stack.push(frame);
      if (onOpen) onOpen(frame, stack);
      i = k;
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop();
      if (frame && frame.onClose) frame.onClose(frame, stack);
      i++;
      continue;
    }
    i++;
  }
}

/**
 * 从 .kicad_pcb 抽元器件 + 引脚网络。
 *
 * 注意：walkSexpr 的 onOpen 回调发生在「帧刚打开」时，那一刻 frame.strings 还是空的
 * （字符串要等读进去才 push）。所以**所有取值都必须在 onClose 里做** —— 早先写在 onOpen
 * 里，结果 441 个器件全成了空位号、0 条网络（实测踩过）。
 */
function parsePcb(text) {
  const components = [];
  const netNames = new Set();
  let cur = null;
  let pad = null;
  walkSexpr(text, (frame) => {
    if (frame.tag === 'footprint') {
      cur = { ref: '', value: '', lib: '', descr: '', datasheet: '', pads: [], sheet: '' };
      frame.onClose = () => {
        if (cur) { cur.lib = frame.strings[0] || ''; components.push(cur); }
        cur = null;
      };
    } else if (frame.tag === 'pad') {
      pad = { name: '', net: '', type: '', shape: '' };
      frame.onClose = () => {
        const a = frame.strings;
        pad.name = a[0] || '';
        pad.type = a[1] || '';
        pad.shape = a[2] || '';
        if (cur) { cur.pads.push(pad); if (pad.net) netNames.add(pad.net); }
        pad = null;
      };
    } else if (frame.tag === 'net') {
      frame.onClose = () => { if (pad) pad.net = frame.strings[0] || ''; };
    } else if (frame.tag === 'property') {
      frame.onClose = () => {
        if (!cur) return;
        const key = frame.strings[0] || '';
        const val = frame.strings[1] || '';
        if (key === 'Reference') cur.ref = val;
        else if (key === 'Value') cur.value = val;
        else if (key === 'Datasheet') cur.datasheet = val;
        else if (key === 'Sheetname') cur.sheet = val;
      };
    } else if (frame.tag === 'descr') {
      frame.onClose = () => { if (cur && !cur.descr) cur.descr = frame.strings[0] || ''; };
    }
  });
  return { components, netNames: [...netNames] };
}

/** 从 .kicad_sch 抽位号 → 型号/库（原理图里的 Value 更可信）。同样只在 onClose 里取值。 */
function parseSch(text) {
  const out = new Map();
  const labels = new Set();
  let sym = null;
  walkSexpr(text, (frame) => {
    if (frame.tag === 'symbol') {
      sym = { ref: '', value: '', libId: '' };
      frame.onClose = () => {
        if (sym && sym.ref && !sym.ref.endsWith('?')) {
          const prev = out.get(sym.ref);
          // 同一器件可能在多张图纸里出现：合并，Value 取非空的那个
          out.set(sym.ref, {
            ref: sym.ref,
            value: sym.value || (prev && prev.value) || '',
            libId: sym.libId || (prev && prev.libId) || '',
          });
        }
        sym = null;
      };
    } else if (frame.tag === 'lib_id') {
      frame.onClose = () => { if (sym) sym.libId = frame.strings[0] || ''; };
    } else if (frame.tag === 'property') {
      frame.onClose = () => {
        if (!sym) return;
        const key = frame.strings[0] || '';
        const val = frame.strings[1] || '';
        if (key === 'Reference') sym.ref = val;
        else if (key === 'Value') sym.value = val;
      };
    } else if (frame.tag === 'global_label' || frame.tag === 'label' || frame.tag === 'hierarchical_label') {
      frame.onClose = () => { const s2 = frame.strings[0]; if (s2) labels.add(s2); };
    }
  });
  return { components: [...out.values()], labels: [...labels] };
}

/**
 * 焊盘号 → 符号引脚名（原理图里的 GPIO 名）。返回 Map(libId → Map(焊盘号 → 引脚名))。
 *
 * 为什么要这一步：PCB 网表给的引脚是**外侧焊盘号**（QFN 的 19），而软件要用的是原理图符号里
 * 那个引脚名（GPIO18）。用户 2026-09-28 指着图纸说：「此处解析得到的引脚号是原理图中的
 * GPIO 号不是外侧的编号」。两边的对应关系只存在于原理图的符号定义里：
 *   (lib_symbols
 *     (symbol "MCU_Espressif:ESP32-P4NRWxx"        ← 这一层才是库号（= 实例的 lib_id）
 *       (symbol "ESP32-P4NRWxx_1_0"                ← 单元，引脚在这层
 *         (pin bidirectional line (at …)
 *           (name "GPIO18" …) (number "19" …)))))
 * 只有 lib_symbols 这一支里的 pin 才是"定义"；器件实例里的 (pin "19" (uuid …)) 没有名字。
 */
function parsePinNames(text) {
  const byLib = new Map();
  let cur = null;
  walkSexpr(text, (frame, stack) => {
    if (!stack.some((f) => f.tag === 'lib_symbols')) return;
    if (frame.tag === 'pin') {
      cur = { name: '', number: '' };
      frame.onClose = () => {
        // 取最外层那个 symbol = 库号（子单元名带 _0_1/_1_0 后缀，不是库号）
        const top = stack.find((f) => f.tag === 'symbol');
        const lib = top ? (top.strings[0] || '') : '';
        if (lib && cur && cur.number) {
          if (!byLib.has(lib)) byLib.set(lib, new Map());
          byLib.get(lib).set(String(cur.number), String(cur.name || ''));
        }
        cur = null;
      };
      return;
    }
    if (cur && (frame.tag === 'name' || frame.tag === 'number')) {
      frame.onClose = () => {
        const v = frame.strings[0] || '';
        if (!v) return;
        if (frame.tag === 'name') cur.name = v;
        else cur.number = v;
      };
    }
  });
  return byLib;
}

/** 从「库号 → 引脚表」里挑出某个器件的引脚表：库号直配优先，其次按型号在后备键里找。 */
function pickPinMap(byLib, comp) {
  if (!comp || !byLib.size) return null;
  const keys = [comp.libId, String(comp.libId || '').split(':').pop(), comp.value, String(comp.lib || '').split(':').pop()];
  for (const k of keys) {
    if (!k) continue;
    const m = byLib.get(k);
    if (m && m.size) return m;
  }
  const v = String(comp.value || '').toUpperCase();
  if (v) for (const [lib, m] of byLib) if (m.size && lib.toUpperCase().includes(v)) return m;
  return null;
}

/** 按位号前缀给器件分类：无源件 / 芯片 / 模组 / 连接器 / 其它。 */
function kindOf(ref) {
  const p = String(ref || '').replace(/[0-9].*$/, '').toUpperCase();
  if (/^(R|C|L|FB|Y|XTAL|CST|TP|FID|D|LED|TVS|ESD|F|FL)$/.test(p)) return 'passive';
  if (/^(U|Q|IC|MCU|SOC)$/.test(p)) return 'ic';
  if (/^(A|M|MOD|BT)$/.test(p)) return 'module';
  if (/^(J|P|CN|CON|SW|S|K|BTN|H|X)$/.test(p)) return 'connector';
  return 'other';
}

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
}

/** 目录扫描：找出原理图 / PCB。 */
function findFiles(rootDir) {
  const schematics = [];
  const pcbs = [];
  const projects = [];
  let names = [];
  try { names = fs.readdirSync(rootDir); } catch (e) { return { schematics, pcbs, projects }; }
  for (const name of names) {
    const full = path.join(rootDir, name);
    let st;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (!st.isFile()) continue;
    if (/\.kicad_sch$/i.test(name)) schematics.push(full);
    else if (/\.kicad_pcb$/i.test(name)) pcbs.push(full);
    else if (/\.kicad_pro$/i.test(name)) projects.push(full);
  }
  schematics.sort();
  pcbs.sort();
  return { schematics, pcbs, projects };
}

/**
 * 主入口：把整个硬件工程压成一份摘要。
 * @returns {{ok:boolean, root:string, files:object, components:Array, mcu:object|null,
 *            controlled:Array, nets:object, labels:string[], stats:object, error?:string}}
 */
function digest(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return { ok: false, error: '硬件工程目录不存在：' + (rootDir || ''), components: [] };
  const files = findFiles(rootDir);
  const inputs = [];
  const schComponents = new Map();
  const labels = new Set();
  const pinNamesByLib = new Map();   // 库号 → Map(焊盘号 → 原理图引脚名/GPIO 名)
  for (const f of files.schematics) {
    const buf = fs.readFileSync(f);
    inputs.push({ kind: 'schematic', file: path.basename(f), bytes: buf.length, sha1: sha1(buf) });
    const r = parseSch(buf.toString('utf8'));
    for (const c of r.components) {
      const prev = schComponents.get(c.ref);
      schComponents.set(c.ref, {
        ref: c.ref,
        value: c.value || (prev && prev.value) || '',
        libId: c.libId || (prev && prev.libId) || '',
      });
    }
    r.labels.forEach((l) => labels.add(l));
    const pn = parsePinNames(buf.toString('utf8'));
    for (const [lib, m] of pn) {
      if (!pinNamesByLib.has(lib)) pinNamesByLib.set(lib, new Map());
      const dst = pinNamesByLib.get(lib);
      for (const [k, v] of m) dst.set(k, v);
    }
  }

  const pcbInfo = [];
  const components = [];
  const allNets = new Set();
  for (const f of files.pcbs) {
    const buf = fs.readFileSync(f);
    inputs.push({ kind: 'pcb', file: path.basename(f), bytes: buf.length, sha1: sha1(buf) });
    const r = parsePcb(buf.toString('utf8'));
    r.netNames.forEach((n) => allNets.add(n));
    for (const c of r.components) {
      const sch = schComponents.get(c.ref) || null;
      components.push({
        ref: c.ref,
        value: (sch && sch.value) || c.value || '',
        kind: kindOf(c.ref),
        lib: c.lib,
        libId: (sch && sch.libId) || c.lib || '',
        pins: c.pads.length,
        // 引脚名 → 网络（PCB 网表就是权威来源）
        pinNets: c.pads.filter((p) => p.net).map((p) => ({ pin: p.name, net: p.net })),
        descr: (c.descr || '').slice(0, 200),
        sheet: c.sheet || '',
      });
      pcbInfo.push(c);
    }
  }

  // 原理图里有、但 PCB 上没有的器件（未布线/未放）也列出来，避免漏
  for (const [ref, c] of schComponents) {
    if (!components.some((x) => x.ref === ref)) {
      components.push({ ref, value: c.value, kind: kindOf(ref), lib: '', libId: c.libId, pins: 0, pinNets: [], descr: '', sheet: '' });
    }
  }
  components.sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }));

  // 主控：库名/型号像 MCU 且引脚最多
  const mcuCand = components.filter((c) => MCU_HINT.test(`${c.value} ${c.lib} ${c.libId}`) && c.pins > 8);
  mcuCand.sort((a, b) => b.pins - a.pins);
  const mcuRaw = mcuCand[0] || null;
  let mcu = null;
  if (mcuRaw) {
    const pinNets = {};
    mcuRaw.pinNets.forEach((p) => { pinNets[p.pin] = p.net; });
    // 焊盘号 → 原理图引脚名（GPIO18 这种）。软件区要的就是这个：不是 QFN 外侧的 19。
    const pm = pickPinMap(pinNamesByLib, mcuRaw);
    const pinNames = {};
    if (pm) for (const [pad, name] of pm) pinNames[pad] = name;
    mcu = {
      ref: mcuRaw.ref,
      value: mcuRaw.value,
      lib: mcuRaw.lib,
      libId: mcuRaw.libId,
      pins: mcuRaw.pins,
      pinNets,
      pinNames,
      // 其它候选（多主控的板子，比如 ESP32-P4 + ESP32-C6）
      others: mcuCand.slice(1, 5).map((c) => ({ ref: c.ref, value: c.value, pins: c.pins })),
    };
  }

  // 由主控控制/连接的器件：与主控共用网络（排除电源/地网络）
  const mcuNets = new Map();               // net → 主控引脚[]
  if (mcu) {
    for (const [pin, net] of Object.entries(mcu.pinNets)) {
      if (!net || POWER_NET.test(net)) continue;
      if (!mcuNets.has(net)) mcuNets.set(net, []);
      mcuNets.get(net).push(pin);
    }
  }
  const controlled = [];
  for (const c of components) {
    if (!mcu || c.ref === mcu.ref) continue;
    const hits = c.pinNets.filter((p) => p.net && mcuNets.has(p.net));
    if (!hits.length) continue;
    controlled.push({
      ref: c.ref,
      value: c.value,
      kind: c.kind,
      lib: c.lib || c.libId,
      pins: c.pins,
      // 它自己的哪些脚接到了主控的哪些脚（软件要照这个写驱动）
      links: hits.map((p) => ({ pin: p.pin, net: p.net, mcuPins: mcuNets.get(p.net) })),
      signals: [...new Set(hits.map((p) => p.net))],
    });
  }
  // 真器件（芯片/模组/连接器）排前面，无源件最后 —— 界面/提示词都按这个顺序看
  const kindRank = (k) => (k === 'ic' ? 0 : k === 'module' ? 1 : k === 'connector' ? 2 : k === 'other' ? 3 : 4);
  controlled.sort((a, b) => (kindRank(a.kind) - kindRank(b.kind)) || a.ref.localeCompare(b.ref, 'en', { numeric: true }));

  const powerNets = [...allNets].filter((n) => POWER_NET.test(n));
  const signalNets = [...allNets].filter((n) => !POWER_NET.test(n));

  return {
    ok: true,
    root: rootDir,
    parsedAt: new Date().toISOString(),
    files: {
      schematics: files.schematics.map((f) => path.basename(f)),
      pcbs: files.pcbs.map((f) => path.basename(f)),
      projects: files.projects.map((f) => path.basename(f)),
    },
    inputs,
    components,
    mcu,
    controlled,
    labels: [...labels].sort(),
    nets: { total: allNets.size, power: powerNets.sort(), signal: signalNets.sort() },
    stats: {
      components: components.length,
      connected: components.filter((c) => c.pinNets.length).length,
      mcuControlled: controlled.length,
      mcuControlledDevices: controlled.filter((c) => c.kind !== 'passive').length,
      nets: allNets.size,
    },
  };
}

/** 给 AI 的精简文本（避免把整份 JSON 塞进提示词）。 */
/**
 * 主控引脚在报告/提示词里的写法：优先原理图里的引脚名（GPIO18），拿不到才用焊盘号。
 * 用户 2026-09-28：「解析得到的引脚号是原理图中的 GPIO 号不是外侧的编号」。焊盘号仍留在
 * 数据里（pinNets 的 key / json），需要对应 PCB 时随时能查。
 */
function mcuPinLabel(mcu, pad) {
  const n = mcu && mcu.pinNames ? mcu.pinNames[pad] : '';
  return n ? String(n) : `pad${pad}`;
}

function digestToPrompt(d) {
  if (!d || !d.ok) return '（没有可用的原理图/PCB 摘要）';
  const L = [];
  L.push(`# 硬件工程摘要：${path.basename(d.root)}`);
  L.push(`文件：原理图 ${d.files.schematics.join('、') || '无'}；PCB ${d.files.pcbs.join('、') || '无'}`);
  L.push(`统计：器件 ${d.stats.components} 个，已连线 ${d.stats.connected} 个，网络 ${d.stats.nets} 条，与主控相连的器件 ${d.stats.mcuControlled} 个`);
  if (d.mcu) {
    L.push('');
    L.push(`## 主控：${d.mcu.ref} = ${d.mcu.value}（库 ${d.mcu.libId || d.mcu.lib}，${d.mcu.pins} 脚）`);
    L.push(`引脚名取自原理图符号（GPIO 名，例如 GPIO18）；这是软件要用的编号，不要用 QFN 外侧的焊盘号。`);
    const rows = Object.entries(d.mcu.pinNets);
    L.push('引脚 → 网络：');
    // 提示词别铺太长：模型读得越快，回一份完整 JSON 的时间越短（实测 11k 字要 4 分钟左右）
    for (const [pin, net] of rows.slice(0, 80)) L.push(`  ${mcuPinLabel(d.mcu, pin)} → ${net}`);
    if (rows.length > 80) L.push(`  …另外 ${rows.length - 80} 个引脚（完整表见 result.json）`);
    if (d.mcu.others.length) L.push(`另有疑似主控：${d.mcu.others.map((o) => `${o.ref}(${o.value}, ${o.pins}脚)`).join('、')}`);
  } else {
    L.push('（没识别出主控：请按器件型号人工判断）');
  }
  L.push('');
  L.push('## 由主控控制/连接的器件（引脚对应关系）');
  const devs = d.controlled.filter((c) => c.kind !== 'passive');
  const passives = d.controlled.filter((c) => c.kind === 'passive');
  for (const c of devs.slice(0, 30)) {
    const links = c.links.map((l) => `${l.pin}↔主控${l.mcuPins.map((m) => mcuPinLabel(d.mcu, m)).join('/')}(${l.net})`).join('，');
    L.push(`- ${c.ref} ${c.value} [${c.lib}]（${c.kind}）：${links}`);
  }
  if (devs.length > 30) L.push(`- …另外 ${devs.length - 30} 个器件（完整清单见 result.json）`);
  if (passives.length) {
    L.push('');
    L.push(`（另有 ${passives.length} 个无源件/去耦挂在主控网络上，例如 ${passives.slice(0, 8).map((c) => `${c.ref} ${c.value}`).join('、')}）`);
  }
  L.push('');
  L.push('## 信号网络（非电源）');
  L.push(d.nets.signal.slice(0, 120).join('、') + (d.nets.signal.length > 120 ? ` …共 ${d.nets.signal.length} 条` : ''));
  if (d.labels.length) L.push(`\n原理图标签：${d.labels.slice(0, 40).join('、')}`);
  return L.join('\n');
}

module.exports = { digest, digestToPrompt, parsePcb, parseSch, parsePinNames, pickPinMap, mcuPinLabel, findFiles, walkSexpr, MCU_HINT, POWER_NET, kindOf };
