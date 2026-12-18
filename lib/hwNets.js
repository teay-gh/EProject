'use strict';

/**
 * EProject — PCB 网络表：相连器件查询（2026-11-23 用户：「评估能不能直接找到硬件相连的器件，
 * 右键增加相连器件列表，过滤电源和 GND 连接器件」）。
 *
 * 数据源取 PCB 文件（*.kicad_pcb）：焊盘上的 `(net N "网络名")` 是权威连接关系 ——
 * 不用推导几何连线，直接由「网络 → 挂在这张网上的器件」反查。
 * 原理图连线推导（wire/标签/电源符几何并查集）复杂度高、跨图边界多，暂不做；
 * 没有 PCB 的工程在界面明说「没有 PCB 网络表」。
 *
 * 过滤规则（用户 2026-11-23）：
 *   - GND 系网络（含 AGND/DGND…）不过滤掉就全是地线器件
 *   - 电源网络＝「数字+V」形态：3V3 / 5V / 12V / 1V8 / +4V_BAT …（正则 \d+(\.\d+)?V）
 * 过滤后只按信号网络分组列出相连器件；纯电源/GND 器件自然一条都不剩。
 *
 * 只用 Node 内置模块（项目约定：零第三方依赖）。
 */

const fsp = require('fs').promises;

// file -> { mtime, data }：同一份板图只解析一次（真实 .kicad_pcb 2~6MB，右键菜单要即时弹）
const cache = new Map();

/** 括号配平切出 (keyword …) 整块（引号内跳过，支持 \" 转义）。 */
function findBlocks(src, keyword) {
  const out = [];
  const needle = '(' + keyword;
  let i = src.indexOf(needle);
  while (i !== -1) {
    const after = src[i + needle.length] || ' ';
    if (after !== ' ' && after !== '"' && after !== ')') {
      i = src.indexOf(needle, i + needle.length);
      continue;
    }
    let depth = 0;
    let inStr = false;
    let j = i;
    for (; j < src.length; j++) {
      const ch = src[j];
      if (inStr) {
        if (ch === '\\') j++;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      }
    }
    out.push(src.slice(i, j + 1));
    i = src.indexOf(needle, j + 1);
  }
  return out;
}

function parse(src) {
  const comps = [];
  const byRef = new Map();
  for (const blk of findBlocks(src, 'footprint')) {
    const ref =
      (blk.match(/property\s+"Reference"\s+"([^"]*)"/) ||
        blk.match(/fp_text\s+reference\s+"([^"]*)"/) ||
        [])[1] || '';
    const value =
      (blk.match(/property\s+"Value"\s+"([^"]*)"/) ||
        blk.match(/fp_text\s+value\s+"([^"]*)"/) ||
        [])[1] || '';
    if (!ref) continue;
    const nets = [];
    // 焊盘网络两种写法都认：(net 5 "GND") 带编号 / (net "Net-(U25-VCC)") KiCad 9 无编号（2026-11-23 实测）
    for (const m of blk.matchAll(/\(net\s+(?:\d+\s+)?"([^"]*)"\)/g)) nets.push(m[1]);
    const comp = { ref, value, nets };
    comps.push(comp);
    byRef.set(ref, comp);
  }
  const netRefs = new Map();
  for (const c of comps) {
    for (const n of c.nets) {
      if (!netRefs.has(n)) netRefs.set(n, new Set());
      netRefs.get(n).add(c.ref);
    }
  }
  return { comps, byRef, netRefs };
}

async function load(file) {
  const st = await fsp.stat(file);
  const hit = cache.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit.data;
  const src = (await fsp.readFile(file)).toString('utf8');
  const data = parse(src);
  cache.set(file, { mtime: st.mtimeMs, data });
  return data;
}

/** 电源 / GND 网络判定（用户口径：GND 系 + 任何「数字+V」网络；2026-11-23 追加
 *  VCC/VIN/VBAT 这类具名电源网络）。词表子串匹配：VCC/VDD/VEE/VSS/VIN/VBUS/VBAT/
 *  VOUT/VSYS/VREG/BAT —— BAT 覆盖 BAT+ 这种电池轨；PWR/VREF 不滤（PWR_GOOD/VREF_ADC
 *  这类是状态/参考信号，要滤用户再说）。 */
const POWER_TOKENS = ['VCC', 'VDD', 'VEE', 'VSS', 'VIN', 'VBUS', 'VBAT', 'VOUT', 'VSYS', 'VREG', 'BAT'];

function isPowerNet(name) {
  const up = String(name || '').toUpperCase();
  if (!up.trim()) return true; // 空网络名＝未连接
  if (up.includes('GND')) return true;
  if (/\d+(\.\d+)?V/.test(up)) return true; // 3V3 / 5V / 12V / 1V8 / +4V_BAT …
  for (const tok of POWER_TOKENS) {
    if (up.includes(tok)) return true;
  }
  return false;
}

/**
 * 查一个位号的相连器件：按信号网络分组，每组列出同网的其它器件（位号+值）。
 * 返回 { ok, ref, value, nets:[{net, parts:[{ref, value}]}], filteredNets }；
 * 位号不在板上 → { ok:false, error:'not-found' }。
 */
async function connectedRefs(pcbFile, ref) {
  const data = await load(pcbFile);
  const comp = data.byRef.get(String(ref || '').trim());
  if (!comp) return { ok: false, error: 'not-found', ref: String(ref || '') };
  const nets = [];
  let filteredNets = 0;
  const seen = new Set();
  for (const n of comp.nets) {
    if (seen.has(n)) continue;
    seen.add(n);
    if (isPowerNet(n)) {
      filteredNets += 1;
      continue;
    }
    const refs = [...(data.netRefs.get(n) || [])].filter((r) => r !== comp.ref);
    if (!refs.length) continue; // 没有别的器件（悬空脚/单焊盘网络）
    nets.push({
      net: n,
      parts: refs.map((r) => {
        const c = data.byRef.get(r);
        return { ref: r, value: (c && c.value) || '' };
      }),
    });
  }
  return { ok: true, ref: comp.ref, value: comp.value, nets, filteredNets };
}

module.exports = { connectedRefs, isPowerNet };
