'use strict';
/**
 * 器件几何（点击/框选器件用）。
 *
 * 为什么单独一个模块：kicad-cli 导出的 SVG **没有元素 id**（实测：整张图就是一堆 path/polygon，
 * 找不到任何能对应位号的钩子），所以「点中哪个器件」只能靠**毫米坐标自己算**：
 * 从 .kicad_sch / .kicad_pcb 里把每个器件的原点读出来，再用预览的 viewBox 把鼠标位置换算成毫米做命中测试。
 *
 * 用户 2026-09-30 第 1 条需求（元器件与 PCB 器件可点击、两边联动）的数据层。
 * 刻意不碰 lib/ai/kicadDigest.js —— 那里是给 AI 解析用的（只有位号/网络，没有坐标），
 * 复用它的 walkSexpr 要改公共解析器，风险不划算；这里自带一份最小实现。
 */

const fs = require('fs');
const path = require('path');

/** 极简 S 表达式遍历：回调拿到 { tag, tokens[], start, depth }，tokens 兼顾字符串与裸数字（按出现顺序）。 */
function walkSexpr(text, onOpen) {
  const stack = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      let s = '';
      while (j < n) {
        if (text[j] === '\\' && j + 1 < n) { s += text[j + 1]; j += 2; continue; }
        if (text[j] === '"') break;
        s += text[j];
        j++;
      }
      if (stack.length) stack[stack.length - 1].tokens.push(s);
      i = j + 1;
      continue;
    }
    if (ch === '(') {
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) j++;
      let k = j;
      while (k < n && !/[\s()"]/.test(text[k])) k++;
      const frame = { tag: text.slice(j, k), tokens: [], start: i, depth: stack.length };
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
    // 裸 token（数字、无引号的符号名）：既不是字符串也不是括号 —— 收进当前帧的 tokens。
    // 少了这一支，(at 100.5 50 0) 里的坐标就全丢了（第一版实测 0 个器件就是这么来的）。
    if (!/\s/.test(ch)) {
      let k = i;
      while (k < n && !/[\s()"]/.test(text[k])) k++;
      if (stack.length) stack[stack.length - 1].tokens.push(text.slice(i, k));
      i = k;
      continue;
    }
    i++;
  }
}

const num = (v) => {
  const f = parseFloat(v);
  return Number.isFinite(f) ? f : null;
};

/**
 * 库符号图形 → 局部坐标点集（符号空间：**y 向上**）。
 *
 * 为什么要读库符号：`(symbol (at x y))` 给的只是器件**原点**。芯片的原点在符号中心附近，
 * 用它 ±2mm 画框就只有一个小方块（用户 2026-10-09 第 1 条：「元器件框选范围没有包含整个元器件，
 * 尤其是芯片类」）；GND 这类电源符号的原点在引脚端，框还会整体偏出去（第 2 条）。
 * 真正的外形（rectangle/polyline/circle/arc/pin）在 lib_symbols 里，得自己变换过来。
 *
 * 返回 Map<库名, { units: Map<unit, points[]>, pins: [] }>；库名形如 "power:GND"。
 */
/**
 * 实例的 `lib_id` 与 lib_symbols 里的名字**写法不统一**，必须多路兜底：
 *   - 同一个工程里可能写全名（"Device:LED"）也可能只写短名（"LED"）；
 *   - 派生符号在库里存成带序号的名字（"BZX84Cxx_1"），而实例引用基名（"Diode:BZX84Cxx"）。
 * 实测跨工程 4100 个器件里，缺外形框的全是名字没对上的。
 */
function libShortName(name) {
  const nm = String(name || '');
  return nm.includes(':') ? nm.slice(nm.indexOf(':') + 1) : nm;
}
function resolveLib(libs, libId) {
  if (!libId) return null;
  const id = String(libId);
  const short = libShortName(id);
  const direct = libs.get(id) || libs.get(short);
  if (direct) return direct;
  for (const lib of libs.values()) {
    const s = libShortName(lib.name);
    if (s === short || s.replace(/_[0-9]+$/, '') === short) return lib;
  }
  return null;
}

function schLibGraphics(text) {
  const libs = new Map();
  let inLibs = false;
  let lib = null;        // 当前顶层库符号
  let unit = null;       // 当前子单元的收集数组
  let prim = null;       // 正在拼的图元（pin / rect / arc / circle）
  const put = (x, y) => { if (unit && Number.isFinite(x) && Number.isFinite(y)) unit.push({ x, y }); };
  const nums = (f) => f.tokens.map(num).filter((v) => v !== null);
  // 名字（"Device:C" / "GND_0_1"）必须从源码切片取：onOpen 时 tokens 还是空的。
  const nameAt = (frame) => {
    const m = /^\([A-Za-z_]+\s+"([^"]*)"/.exec(text.slice(frame.start, frame.start + 200));
    return m ? m[1] : '';
  };
  // ⚠️ walkSexpr 是流式的：onOpen 时 tokens 空；**坐标在子帧里**（rectangle 的 start/end、
  // arc 的 start/mid/end、polyline 的 xy）——所以 onClose 时要用第二个参数拿父帧来判类型。
  const collect = (tag, frame, parent) => {
    const parentTag = parent ? parent.tag : '';
    const xs = nums(frame);
    if (!xs.length) return;
    if (tag === 'start' || tag === 'end') {
      if (parentTag === 'rectangle' || parentTag === 'rect') {
        if (tag === 'start') { prim = { kind: 'rect', x: xs[0], y: xs[1] }; put(xs[0], xs[1]); }
        else { if (prim && prim.kind === 'rect') { put(prim.x, prim.y); put(xs[0], xs[1]); } prim = null; }
        return;
      }
      if (parentTag === 'arc') { put(xs[0], xs[1]); return; }        // arc 的 start/mid/end 各是一个点
    }
    if (tag === 'mid') { if (parentTag === 'arc' && xs.length >= 2) put(xs[0], xs[1]); return; }
    if (tag === 'xy') { put(xs[0], xs[1]); return; }                 // polyline 的顶点
    if (tag === 'center') { prim = { kind: 'circle', cx: xs[0], cy: xs[1] }; return; }
    if (tag === 'radius') {
      if (prim && prim.kind === 'circle') {
        const r = xs[0];
        put(prim.cx - r, prim.cy); put(prim.cx + r, prim.cy); put(prim.cx, prim.cy - r); put(prim.cx, prim.cy + r);
      }
      return;
    }
    if (tag === 'at') {
      if (prim && prim.kind === 'pin' && prim.x === undefined) { prim.x = xs[0]; prim.y = xs[1]; prim.a = xs[2] || 0; }
      return;
    }
    if (tag === 'length') {
      if (prim && prim.kind === 'pin' && prim.x !== undefined) {
        const rad = ((prim.a || 0) * Math.PI) / 180;
        put(prim.x, prim.y);
        put(prim.x + Math.cos(rad) * xs[0], prim.y + Math.sin(rad) * xs[0]);
        // 引脚角度指向体内：0=该脚在左边、180=右边、90=下边、270=上边。长度按边取最大值，
        // 用来给「对边」补虚拟余量（用户 2026-10-09：框要视觉上完全包裹）。
        const a = ((prim.a || 0) % 360 + 360) % 360;
        const side = a === 0 ? 'left' : a === 180 ? 'right' : a === 90 ? 'bottom' : 'top';
        const L = Math.abs(xs[0]) || 0;
        if (L > (lib.sideLen[side] || 0)) lib.sideLen[side] = L;
        prim = null;
      }
      return;
    }
  };
  const INTERESTING = new Set(['rectangle', 'rect', 'start', 'mid', 'end', 'xy', 'center', 'radius', 'at', 'length']);
  walkSexpr(text, (frame) => {
    if (frame.tag === 'lib_symbols') {
      inLibs = true;
      frame.onClose = () => { inLibs = false; lib = null; unit = null; prim = null; };
      return;
    }
    if (!inLibs) return;
    if (frame.tag === 'symbol') {
      if (!lib) {
        // 顶层库符号：名字形如 "Device:C" / "STEP_Sensor:QMI8658B"
        const name = nameAt(frame);
        lib = { name, units: new Map(), pinNames: [], pinNums: [], sideLen: { left: 0, right: 0, top: 0, bottom: 0 } };
        // KiCad 6 格式的符号把图形**直接挂在顶层 symbol 下**（没有 _0_1 / _1_1 子单元），
        // 所以顶层也准备一个 unit-0 收集数组，否则这类符号一个点都收不到（实测 logo_note 就是）。
        lib.units.set(0, []);
        unit = lib.units.get(0);
        libs.set(name, lib);
        const short = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
        if (short && !libs.has(short)) libs.set(short, lib);
        // 这个顶层库符号解析完就复位，否则后面每个库符号都会被当成它的子单元
        frame.onClose = () => { lib = null; unit = null; prim = null; };
      } else {
        // 子单元 "<名>_<unit>_<convert>"：同一 unit 的多个 convert（外形风格）**累加**，
        // 不能覆盖 —— QMI8658B 的引脚在 _1_0、外形在 _1_1，覆盖就把外形丢了。
        const sub = nameAt(frame);
        const m = /_([0-9]+)_([0-9]+)$/.exec(sub);
        const u = m ? Number(m[1]) : 0;
        if (!lib.units.has(u)) lib.units.set(u, []);
        unit = lib.units.get(u);
        const base = lib.units.get(0);
        frame.onClose = () => { unit = base || null; prim = null; };
      }
      return;
    }
    if (!lib) return;
    if (frame.tag === 'pin') {
      prim = { kind: 'pin' };
      frame.onClose = () => { if (prim && prim.kind === 'pin') prim = null; };
      return;
    }
    if (frame.tag === 'name' || frame.tag === 'number') {
      frame.onClose = () => {
        const v = frame.tokens.find((x) => typeof x === 'string' && x);
        if (!v) return;
        if (frame.tag === 'number') lib.pinNums.push(v);
        else lib.pinNames.push(v);
      };
      return;
    }
    if (INTERESTING.has(frame.tag)) {
      frame.onClose = (f, st) => collect(frame.tag, f, st && st[st.length - 1]);
    }
  });
  return libs;
}

/** 符号局部点 → 原理图毫米（符号空间 y 向上，图纸 y 向下）。镜像先做，再旋转。 */
function schPlace(lx, ly, inst) {
  let x = lx;
  let y = ly;
  if (inst.mirror === 'x') y = -y;
  if (inst.mirror === 'y') x = -x;
  const r = ((inst.rot || 0) * Math.PI) / 180;
  const cs = Math.cos(r);
  const sn = Math.sin(r);
  const rx = x * cs - y * sn;
  const ry = x * sn + y * cs;
  return { x: inst.x + rx, y: inst.y - ry };
}

/**
 * 原理图器件坐标 + 外形框。KiCad 的 symbol 实例自带 (at x y rot)，单位 mm，图纸坐标（y 向下，
 * 与 SVG 的 viewBox 一致）。只有带有效位号（不是 "R?"）的实例才算器件 —— 库符号定义
 * （lib_symbols 里的同名 tag）也会走到这里，但它们没有 Reference 属性，位号为空，天然被过滤掉。
 */
function schPositions(file) {
  const text = fs.readFileSync(file, 'utf8');
  const libs = schLibGraphics(text);
  const out = new Map();
  let inLibs = false;
  let sym = null;
  walkSexpr(text, (frame) => {
    if (frame.tag === 'lib_symbols') {
      inLibs = true;
      frame.onClose = () => { inLibs = false; };
      return;
    }
    if (inLibs) return;
    if (frame.tag === 'symbol') {
      sym = { ref: '', value: '', libId: '', x: null, y: null, rot: 0, mirror: '', unit: 1 };
      frame.onClose = () => {
        if (sym && sym.ref && !sym.ref.endsWith('?') && sym.x !== null) {
          const prev = out.get(sym.ref);
          if (!prev) out.set(sym.ref, sym);
          else if (prev.x === null && sym.x !== null) out.set(sym.ref, sym);
        }
        sym = null;
      };
    } else if (frame.tag === 'lib_id') {
      frame.onClose = () => { if (sym) sym.libId = frame.tokens[0] || ''; };
    } else if (frame.tag === 'unit') {
      frame.onClose = () => { if (sym) sym.unit = num(frame.tokens[0]) || 1; };
    } else if (frame.tag === 'mirror') {
      frame.onClose = () => { if (sym) sym.mirror = frame.tokens[0] || ''; };
    } else if (frame.tag === 'at') {
      frame.onClose = () => {
        // 只认「实例自己的第一个 at」：后面紧跟的 (property … (at …)) 是文字摆放位置，不能当器件坐标
        if (sym && sym.x === null) {
          sym.x = num(frame.tokens[0]);
          sym.y = num(frame.tokens[1]);
          sym.rot = num(frame.tokens[2]) || 0;
        }
      };
    } else if (frame.tag === 'property') {
      frame.onClose = () => {
        if (!sym) return;
        const key = frame.tokens[0] || '';
        const val = frame.tokens[1] || '';
        if (key === 'Reference') sym.ref = val;
        else if (key === 'Value') sym.value = val;
      };
    }
  });
  return [...out.values()]
    .filter((c) => c.x !== null && c.y !== null)
    .map((c) => {
      // 用库符号图形算真实包围盒：全单位（_0_*） + 这个实例用的那一单元
      const lib = resolveLib(libs, c.libId);
      let bbox = null;
      let hitBox = null;
      let pins = 0;
      if (lib) {
        const pts = []
          .concat(lib.units.get(0) || [])
          .concat(lib.units.get(c.unit) || []);
        if (pts.length) {
          // 先在**符号局部坐标**里算紧贴图形的框，再补虚拟余量，最后整体变换 —— 这样旋转/镜像后
          // 余量跟着器件走，不会跑到别的边上去。
          const lx = pts.map((p) => p.x);
          const ly = pts.map((p) => p.y);
          const raw = { x0: Math.min(...lx), y0: Math.min(...ly), x1: Math.max(...lx), y1: Math.max(...ly) };
          const sl = lib.sideLen || { left: 0, right: 0, top: 0, bottom: 0 };
          const horiz = Math.max(sl.left, sl.right);
          const vert = Math.max(sl.top, sl.bottom);
          const anyLen = Math.max(horiz, vert);
          // 用户 2026-10-10：「边框离器件有点远，可以靠近一点，但要包裹住引脚和引脚号」。
          // 所以**有引脚的那一边不再加余量**（引脚本身就撑开了距离，再加一层会让那条边
          // 变成「引脚 + 余量」，和没引脚的对边形成 2:1 的不对称）；只有没有引脚的边才补
          // 「虚拟引脚」：优先取对边的引脚长度，对边也没有就借另一轴那一边的。
          const m = {
            left: sl.left ? 0 : (sl.right || (vert ? anyLen : 0)),
            right: sl.right ? 0 : (sl.left || (vert ? anyLen : 0)),
            top: sl.top ? 0 : (sl.bottom || (horiz ? anyLen : 0)),      // 符号空间 y 向上 → top 是 +y
            bottom: sl.bottom ? 0 : (sl.top || (horiz ? anyLen : 0)),
          };
          const pad = { x0: raw.x0 - m.left, x1: raw.x1 + m.right, y0: raw.y0 - m.bottom, y1: raw.y1 + m.top };
          const cornerBox = (b) => {
            const cs = [{ x: b.x0, y: b.y0 }, { x: b.x1, y: b.y0 }, { x: b.x0, y: b.y1 }, { x: b.x1, y: b.y1 }].map((p) => schPlace(p.x, p.y, c));
            const cx = cs.map((p) => p.x);
            const cy = cs.map((p) => p.y);
            return { x0: Math.min(...cx), y0: Math.min(...cy), x1: Math.max(...cx), y1: Math.max(...cy) };
          };
          bbox = cornerBox(pad);        // 高亮框：四边都留出引脚长度 → 视觉上完全包裹
          hitBox = cornerBox(raw);      // 命中判定：仍按紧贴图形的实际范围
        }
        pins = (lib.pinNums || []).length;
      }
      const names = (lib && lib.pinNames) || [];
      return {
        ref: c.ref, value: c.value, libId: c.libId, x: c.x, y: c.y, rot: c.rot, mirror: c.mirror || '', bbox, hitBox, pins,
        sideLen: lib.sideLen ? { ...lib.sideLen } : null,   // 各边引脚长度：探针用来断言「余量只加在没引脚的边」
        pinHint: names.length ? names.filter((v) => v).slice(0, 12).join(' / ') : '',
      };
    });
}

/**
 * PCB 器件坐标 + 外形框。footprint 的 (at x y rot) 是器件原点；再把该器件所有 pad 的 (at …) 收进来算包围盒，
 * 这样点击命中面积才贴近器件真实大小（只用原点会漏掉大芯片的外围焊盘）。
 */
/** 封装图元（fp_line/fp_rect/fp_circle/fp_arc/fp_poly，KiCad 9 是 gr_*）的局部坐标收集。 */
const FP_GRAPH = new Set(['fp_line', 'fp_rect', 'fp_circle', 'fp_arc', 'fp_poly',
                          'gr_line', 'gr_rect', 'gr_circle', 'gr_arc', 'gr_poly', 'polygon']);
function collectFpPts(tag, frame, parent, fp) {
  if (!fp) return;
  const parentTag = parent ? parent.tag : '';
  const xs = frame.tokens.map(num).filter((v) => v !== null);
  if (!xs.length) return;
  const put = (x, y) => { if (Number.isFinite(x) && Number.isFinite(y)) fp.pts.push({ x, y }); };
  if (tag === 'xy') { if (xs.length >= 2) put(xs[0], xs[1]); return; }
  if (tag === 'start' || tag === 'end') {
    if (parentTag === 'fp_rect' || parentTag === 'gr_rect' || parentTag === 'rectangle' || parentTag === 'rect') {
      if (tag === 'start') fp.__rect = { x: xs[0], y: xs[1] };
      else if (fp.__rect) { put(fp.__rect.x, fp.__rect.y); put(xs[0], xs[1]); fp.__rect = null; }
      return;
    }
    put(xs[0], xs[1]);
    return;
  }
  if (tag === 'mid') { put(xs[0], xs[1]); return; }
  if (tag === 'center') { fp.__circ = { x: xs[0], y: xs[1] }; return; }
  if (tag === 'radius' || (tag === 'end' && parentTag === 'fp_circle')) {
    if (fp.__circ) { const r = xs[0]; put(fp.__circ.x - r, fp.__circ.y); put(fp.__circ.x + r, fp.__circ.y); put(fp.__circ.x, fp.__circ.y - r); put(fp.__circ.x, fp.__circ.y + r); fp.__circ = null; }
    return;
  }
}

function pcbPositions(file) {
  const text = fs.readFileSync(file, 'utf8');
  const out = [];
  let fp = null;
  let pad = null;
  walkSexpr(text, (frame) => {
    if (frame.tag === 'footprint') {
      fp = { ref: '', value: '', libId: '', footprint: '', x: null, y: null, rot: 0, pads: [], pts: [] };
      frame.onClose = (f) => {
        if (fp && f && f.tokens && f.tokens[0]) fp.footprint = String(f.tokens[0]);
        if (fp && fp.ref && !fp.ref.endsWith('?')) {
          // pad 的 (at …) 是相对 footprint 原点的 —— 必须按 footprint 的旋转+平移换算成图纸坐标，
          // 否则包围盒全挤在原点附近（实测 C18 的框是 -0.95..0.95，看着像 2mm 的小方块）。
          const rad = ((fp.rot || 0) * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          // KiCad 的 (at x y rot) 正角是**逆时针**（板面 y 向下）；本地坐标 → 板坐标用
          //   dx = x*cos + y*sin, dy = -x*sin + y*cos
          // 旧实现写成顺时针（dx = x*cos - y*sin, dy = x*sin + y*cos），对 90° 摆放的器件
          // 会把每个焊盘/图形整体转反 180°（pin1 左上 ↔ 右下，用户 2026-12-18 第 2 条）。
          const toAbs = (p) => ({
            x: fp.x + (p.x * cos + p.y * sin),
            y: fp.y + (-p.x * sin + p.y * cos),
          });
          // 焊盘 + 封装自己的图形（丝印/装配线/图形件）都要算进去：只靠焊盘的话，
          // 纯图形封装（logo、kibuzzard 这类）一个焊盘都没有 → 完全没框。
          const padItems = fp.pads
            .filter((p) => p.x !== null)
            .map((p) => {
              const a = toAbs(p);
              return {
                num: p.num || '',
                shape: p.shape || '',
                x: a.x,
                y: a.y,
                rot: p.rot || 0,
                w: p.w || 0,
                h: p.h || 0,
              };
            });
          const local = fp.pads.filter((p) => p.x !== null).map((p) => ({ x: p.x, y: p.y })).concat(fp.pts || []);
          const abs = local.map(toAbs);
          const xs = abs.map((p) => p.x);
          const ys = abs.map((p) => p.y);
          const bbox = xs.length
            ? { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
            : null;
          out.push({ ref: fp.ref, value: fp.value, libId: fp.libId, footprint: fp.footprint, x: fp.x, y: fp.y, rot: fp.rot, bbox, padList: padItems });
        }
        fp = null;
      };
    } else if (frame.tag === 'pad') {
      pad = { num: '', shape: '', x: null, y: null, rot: 0, w: 0, h: 0 };
      frame.onClose = (f) => {
        if (pad) {
          pad.num = String((f && f.tokens && f.tokens[0]) || '');
          pad.shape = String((f && f.tokens && f.tokens[2]) || '');
        }
        if (fp && pad && pad.x !== null) fp.pads.push(pad);
        pad = null;
      };
    } else if (frame.tag === 'at') {
      frame.onClose = () => {
        const x = num(frame.tokens[0]);
        const y = num(frame.tokens[1]);
        const rot = num(frame.tokens[2]) || 0;
        if (pad) { if (pad.x === null) { pad.x = x; pad.y = y; pad.rot = rot; } return; }
        if (fp && fp.x === null) { fp.x = x; fp.y = y; fp.rot = rot; }
      };
    } else if (frame.tag === 'size') {
      frame.onClose = () => {
        if (!pad) return;
        const w = num(frame.tokens[0]);
        const h = num(frame.tokens[1]);
        if (w !== null) pad.w = w;
        if (h !== null) pad.h = h;
      };
    } else if (frame.tag === 'property') {
      frame.onClose = () => {
        if (!fp) return;
        const key = frame.tokens[0] || '';
        const val = frame.tokens[1] || '';
        if (key === 'Reference') fp.ref = val;
        else if (key === 'Value') fp.value = val;
      };
    } else if (FP_GRAPH.has(frame.tag) || frame.tag === 'xy' || frame.tag === 'center' ||
               frame.tag === 'radius' || frame.tag === 'start' || frame.tag === 'mid' || frame.tag === 'end') {
      frame.onClose = (f, st) => collectFpPts(frame.tag, f, st && st[st.length - 1], fp);
    }
  });
  return out
    .filter((c) => c.x !== null && c.y !== null)
    .map((c) => ({ ...c, pads: (c.padList || []).length }));
}

/** 一次读齐：原理图各张图纸 + PCB 的器件坐标。 */
function readGeometry({ sheets = [], pcbs = [] } = {}) {
  const out = { sheets: [], pcbs: [], errors: [] };
  for (const s of sheets) {
    const file = typeof s === 'string' ? s : s.file || s.path || '';
    const name = typeof s === 'string' ? path.basename(s, '.kicad_sch') : s.name || path.basename(file, '.kicad_sch');
    if (!file || !fs.existsSync(file)) { out.errors.push('缺少图纸：' + (file || name)); continue; }
    try { out.sheets.push({ name, file, items: schPositions(file) }); }
    catch (e) { out.errors.push(name + '：' + e.message); }
  }
  for (const p of pcbs) {
    const file = typeof p === 'string' ? p : p.file || p.path || '';
    const name = typeof p === 'string' ? path.basename(p, '.kicad_pcb') : p.name || path.basename(file, '.kicad_pcb');
    if (!file || !fs.existsSync(file)) { out.errors.push('缺少 PCB：' + (file || name)); continue; }
    try { out.pcbs.push({ name, file, items: pcbPositions(file) }); }
    catch (e) { out.errors.push(name + '：' + e.message); }
  }
  return out;
}

module.exports = { walkSexpr, schPositions, pcbPositions, readGeometry };
module.exports.__libs = schLibGraphics;   // 调试/验收用：看库符号图形解析结果
