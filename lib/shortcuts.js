'use strict';

/**
 * EProject V3.0 — 快捷键定义（主进程 before-input-event 与渲染层设置面板共用一份）。
 *
 * 组合键字符串统一为 `Ctrl+Alt+L` 形式：修饰键顺序固定 Ctrl → Alt → Shift → Meta，
 * 末段用物理键（KeyboardEvent.code 派生的 `L` / `1` / `F5` / `Space` …），
 * 因此在任何输入法/大小写状态下都能稳定比较。
 *
 * 为什么放主进程：内嵌 VSCodium 是同文档 iframe，焦点在编辑器里时渲染层的
 * window keydown 收不到（事件归 iframe 文档），只有 WebContents 的
 * before-input-event 能拦到，所以「切换布局」这类应用级快捷键由主进程负责。
 */

/** 可配置快捷键的默认值（修改此处即改全局默认）。 */
const DEFAULTS = {
  // 2026-12-13 用户：布局切换默认为空，必须手动设置（不再内置 Ctrl+Alt+L）
  layout: '',
  // 2026-12-14 用户：新增全屏切换快捷键（键盘/Mouse4/5 均可）
  fullscreen: '',
};

/** 设置面板里展示的条目（顺序即界面顺序）。 */
const ACTIONS = [
  { name: 'layout', label: '切换布局' },
  { name: 'fullscreen', label: '全屏' },
];

/** 渲染层固定内置、不参与配置的快捷键（设置面板只做说明）。 */
const BUILTIN = [
  { combo: 'Ctrl+S', label: '保存当前文件' },
  { combo: 'Ctrl+P', label: '快速打开' },
];

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];

/** `ctrl+alt+l` / `CTRL + ALT + KeyL` → `Ctrl+Alt+L`；无法识别时返回 ''。 */
function normalizeCombo(str) {
  const raw = String(str || '')
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!raw.length) return '';
  const mods = [];
  let key = '';
  for (const part of raw) {
    const low = part.toLowerCase();
    if (low === 'ctrl' || low === 'control') mods.push('Ctrl');
    else if (low === 'alt' || low === 'option') mods.push('Alt');
    else if (low === 'shift') mods.push('Shift');
    else if (low === 'meta' || low === 'cmd' || low === 'super' || low === 'win') mods.push('Meta');
    else key = keyFromCode(part);
  }
  if (!key) return '';
  const ordered = MODIFIER_ORDER.filter((m) => mods.includes(m));
  return [...ordered, key].join('+');
}

/** `KeyL`/`Digit1`/`F5`/`Space`/`ArrowUp` → `L`/`1`/`F5`/`Space`/`ArrowUp`。 */
function keyFromCode(code) {
  const c = String(code || '');
  if (!c) return '';
  if (/^key[a-z]$/i.test(c)) return c.slice(3).toUpperCase();
  if (/^digit[0-9]$/i.test(c)) return c.slice(5);
  if (/^numpad[0-9]$/i.test(c)) return `Num${c.slice(6)}`;
  // 鼠标侧键（MouseEvent.button 3/4）统一成 Mouse4 / Mouse5
  if (/^mouse[45]$/i.test(c)) return `Mouse${c.slice(5)}`;
  // 直接给字符时统一大写，保证 `ctrl+alt+l` 与 `Ctrl+Alt+L` 判等
  if (c.length === 1) return c.toUpperCase();
  return c;
}

/** Electron `before-input-event` 的 input → 组合键串（无修饰键返回 ''）。 */
function comboFromInput(input) {
  if (!input) return '';
  // 单按修饰键（ControlLeft/ShiftLeft…）不构成组合键
  if (/^(Control|Shift|Alt|Meta)(Left|Right)?$/.test(String(input.code || ''))) return '';
  const mods = [];
  if (input.control) mods.push('Ctrl');
  if (input.alt) mods.push('Alt');
  if (input.shift) mods.push('Shift');
  if (input.meta) mods.push('Meta');
  if (!mods.length) return '';
  const key = keyFromCode(input.code || input.key || '');
  if (!key) return '';
  return [...MODIFIER_ORDER.filter((m) => mods.includes(m)), key].join('+');
}

/** 读当前配置里的某个快捷键；缺省或配置非法时回落到 DEFAULTS。 */
function current(settings, name) {
  const configured = settings && settings.shortcuts && settings.shortcuts[name];
  const norm = normalizeCombo(configured);
  if (norm && isValidCombo(norm)) return norm;
  return DEFAULTS[name] || '';
}

/** 组合键是否合法：必须含 Ctrl/Alt/Meta（Shift 单独不算），且有末段键；鼠标侧键可单独使用。 */
function isValidCombo(combo) {
  const norm = normalizeCombo(combo);
  if (!norm) return false;
  const parts = norm.split('+');
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (!key) return false;
  if (/^Mouse[45]$/.test(key)) return true;
  return mods.includes('Ctrl') || mods.includes('Alt') || mods.includes('Meta');
}

module.exports = { DEFAULTS, ACTIONS, BUILTIN, normalizeCombo, keyFromCode, comboFromInput, current, isValidCombo };
