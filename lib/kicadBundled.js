'use strict';

/**
 * EProject — KiCad 运行时（**只用本机安装的 KiCad**，不再随工程分发）。
 *
 * 2026-10-25 用户口径：「不迁移 kicad 依赖，以后都只能选本机的 kicad」。
 * 所以这里没有「内置/共享 vendor/kicad」这条路了：
 *   - 唯一来源 = 设置 → 内置工具 里用「浏览」选的安装目录（`settings.kicadRoot`，选中含 bin\ 的那一层）；
 *   - 没选 / 选的目录里找不到 bin\kicad-cli(.exe) → 检测结果全空，界面上显示「未找到」；
 *   - `EPROJECT_KICAD_ROOT` 环境变量仍可临时覆盖（自测用），但必须是有效安装才认。
 */

const fs = require('fs');
const path = require('path');

function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function firstExisting(candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return '';
}

/** 这个目录看起来像不像一个 KiCad 安装（bin 下有 kicad-cli / kicad）。 */
function isKicadRoot(root) {
  if (!dirExists(root)) return false;
  const bin = path.join(root, 'bin');
  return (
    fileExists(path.join(bin, 'kicad-cli.exe')) ||
    fileExists(path.join(bin, 'kicad-cli')) ||
    fileExists(path.join(bin, 'kicad.exe')) ||
    fileExists(path.join(bin, 'kicad'))
  );
}

/** 环境变量覆盖（必须是有效安装，防止一个坏路径把检测钉死）。 */
function envKicadRoot() {
  const r = process.env.EPROJECT_KICAD_ROOT ? String(process.env.EPROJECT_KICAD_ROOT).trim() : '';
  return r && isKicadRoot(r) ? r : '';
}

/** 用户在 设置 → 内置工具 里选的本地 KiCad 安装目录（`settings.kicadRoot`，'' = 还没选）。 */
function customKicadRoot() {
  try {
    const st = require('./store').getSettings();
    const r = st && st.kicadRoot ? String(st.kicadRoot).trim() : '';
    if (r && isKicadRoot(r)) return r;
  } catch {
    /* store 还没起来（或单测里没有 store）→ 当作没选 */
  }
  return '';
}

/** 实际生效的 KiCad 根；没选 = ''（没有内置兜底）。 */
function resolveKicadRoot() {
  return envKicadRoot() || customKicadRoot() || '';
}

/** 实际生效的 bin 目录（PATH 注入用）；没选 = ''。 */
function kicadBinDir() {
  const r = resolveKicadRoot();
  return r ? path.join(r, 'bin') : '';
}

/* 兼容旧引用：内置位置已经不存在，永远是空串。 */
const VENDOR_KICAD = '';
const VENDOR_BIN = '';

function detect() {
  const isWin = process.platform === 'win32';
  const ex = isWin ? '.exe' : '';
  const empty = {
    bundled: false,
    custom: false,
    root: '',
    bundledRoot: '',
    kicadCliPath: '',
    kicadPath: '',
    kicadEeschemaPath: '',
    kicadPcbnewPath: '',
    kicadDir: '',
    kicadOk: false,
    kicadCliOk: false,
  };
  const root = resolveKicadRoot();          // 每次 detect 都重算 → 设置里改完立刻生效，不用重启
  if (!root) return empty;
  const bin = path.join(root, 'bin');
  const kicadCli = firstExisting([
    path.join(bin, `kicad-cli${ex}`),
    path.join(bin, 'kicad-cli'),
  ]);
  const kicad = firstExisting([
    path.join(bin, `kicad${ex}`),
    path.join(bin, 'kicad'),
  ]);
  const eeschema = firstExisting([
    path.join(bin, `eeschema${ex}`),
    path.join(bin, 'eeschema'),
  ]);
  const pcbnew = firstExisting([
    path.join(bin, `pcbnew${ex}`),
    path.join(bin, 'pcbnew'),
  ]);
  return {
    bundled: false,
    custom: true,
    root,
    bundledRoot: '',
    kicadCliPath: kicadCli,
    kicadPath: kicad,
    kicadEeschemaPath: eeschema,
    kicadPcbnewPath: pcbnew,
    kicadDir: bin,
    kicadOk: Boolean(kicad),
    kicadCliOk: Boolean(kicadCli),
  };
}

/** 检查本机 KiCad 能否直接用。 */
function verify() {
  const d = detect();
  return {
    ok: d.kicadCliOk || d.kicadOk,
    ...d,
    hint: d.kicadCliOk
      ? `本机 KiCad: ${d.kicadCliPath}`
      : '未选择本机 KiCad —— 在 设置 → 内置工具 里点「浏览」选 KiCad 安装目录（含 bin\\）',
  };
}

module.exports = {
  VENDOR_KICAD,
  VENDOR_BIN,
  resolveKicadRoot,
  bundledKicadRoot: () => '',      // 兼容旧调用：内置位置已取消
  customKicadRoot,
  envKicadRoot,
  kicadBinDir,
  isKicadRoot,
  detect,
  verify,
  fileExists,
  dirExists,
};
