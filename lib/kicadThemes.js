/**
 * KiCad 图纸配色主题（硬件区用 kicad-cli 导出 SVG 时的 --theme）。
 *
 * 实测结论（vendor/kicad 的 kicad-cli 10.0.1 + GUI 10.0.1，2026-09-23）：
 *  - `--theme` 只认「内部 id」与「用户主题文件名」；GUI 里显示的英文名
 *    （"KiCad Default" / "KiCad Classic" / "Black & White" / "High Contrast" …）
 *    传给 CLI 会被静默忽略——导出结果与完全不带 --theme 时逐字节一致（除元数据时间戳）。
 *  - 真正生效的内置 id 只有两个：`_builtin_default`（与不带 --theme 相同）和
 *    `_builtin_classic`（经典配色，实测调色板由 #006464/#840000 变为 #008484/#840084）。
 *    其他候选 id（_builtin_dark / _builtin_black_and_white / _builtin_high_contrast /
 *    _builtin_solarized…）实测均不存在，静默回落。
 *  - 用户主题 = `<配置目录>/<版本>/colors/*.json`（GUI「首选项 → 颜色 → 保存主题」写这里）；
 *    `--theme <文件名去扩展名>` 与 `--theme <meta.name>` 都能命中。
 *  - 黑白：原理图 `-b`；PCB **只认长选项 `--black-and-white`**（`-b` 报 Unknown argument）。
 *  - 配置目录：环境变量 KICAD_CONFIG_HOME 优先（实测隔离生效），否则 %APPDATA%/kicad。
 *  - KiCad 的 GUI 配置文件里记录的是 `"color_theme": "_builtin_default"` 这类 id，
 *    不是显示名——这也是按显示名调用无效的原因。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

/** 内置选项：id 与 kicad-cli 实际认的取值分开描述。 */
const BUILTIN = [
  { id: 'default', label: '跟随图纸设置', theme: '', blackWhite: false },
  { id: 'classic', label: 'KiCad 经典配色', theme: '_builtin_classic', blackWhite: false },
  { id: 'bw', label: '黑白', theme: '', blackWhite: true },
];

function configRoot() {
  if (process.env.KICAD_CONFIG_HOME) return process.env.KICAD_CONFIG_HOME;
  const appData =
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'kicad');
}

let versionCache = new Map();
/** kicad-cli 的版本目录名（10.0.1 → 10.0）；失败时回落为配置目录里序号最大的版本。 */
function versionDir(cli) {
  const key = String(cli || '');
  if (versionCache.has(key)) return versionCache.get(key);
  let dir = '';
  try {
    const r = spawnSync(cli, ['version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const v = String(r.stdout || '').trim().match(/^(\d+)\.(\d+)/);
    if (v) dir = `${v[1]}.${v[2]}`;
  } catch {
    dir = '';
  }
  if (!dir) {
    try {
      const cands = fs
        .readdirSync(configRoot(), { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^\d+\.\d+$/.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => parseFloat(b) - parseFloat(a));
      dir = cands[0] || '';
    } catch {
      dir = '';
    }
  }
  versionCache.set(key, dir);
  return dir;
}

/** 用户主题目录（GUI 保存的主题 JSON 所在处）。 */
function userThemeDir(cli) {
  const v = versionDir(cli);
  return v ? path.join(configRoot(), v, 'colors') : '';
}

/** 磁盘上的用户主题：id 用文件名（CLI 认），label 优先取 meta.name。 */
function listUserThemes(cli) {
  const dir = userThemeDir(cli);
  if (!dir) return [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files.sort()) {
    const name = f.replace(/\.json$/i, '');
    let label = name;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const meta = (j && j.meta) || {};
      if (meta.name && String(meta.name).trim()) label = String(meta.name).trim();
    } catch {
      /* 坏 JSON 也照旧列出，选中时由 CLI 回落 */
    }
    out.push({ id: `user:${name}`, label, theme: name, blackWhite: false, file: path.join(dir, f) });
  }
  return out;
}

/** 设置页下拉的全部可选项。 */
function list(cli) {
  const items = BUILTIN.map((b) => ({ id: b.id, label: b.label, source: 'builtin' }));
  for (const u of listUserThemes(cli)) {
    items.push({ id: u.id, label: u.label, source: 'user', file: u.file });
  }
  return { items, configRoot: configRoot(), versionDir: versionDir(cli), themeDir: userThemeDir(cli) };
}

/** 把设置里的 id 解析成 CLI 取值；未知/失效 id 一律回落「默认」。 */
function resolve(cli, id) {
  const want = String(id || '').trim();
  if (!want) return { id: 'default', theme: '', blackWhite: false, label: BUILTIN[0].label };
  const builtin = BUILTIN.find((b) => b.id === want);
  if (builtin) return { id: builtin.id, theme: builtin.theme, blackWhite: builtin.blackWhite, label: builtin.label };
  if (want.startsWith('user:')) {
    const name = want.slice(5);
    const hit = listUserThemes(cli).find((u) => u.id === want);
    if (hit) return { id: hit.id, theme: hit.theme, blackWhite: false, label: hit.label };
    // 主题文件被删了：回落默认，但保留 id 让界面能显示「已失效」
    return { id: 'default', theme: '', blackWhite: false, label: BUILTIN[0].label, missing: name };
  }
  return { id: 'default', theme: '', blackWhite: false, label: BUILTIN[0].label, missing: want };
}

/** 解析结果 → kicad-cli 参数（kind: 'sch' | 'pcb'）。 */
function cliArgs(resolved, kind = 'sch') {
  const r = resolved || {};
  if (r.blackWhite) return [kind === 'pcb' ? '--black-and-white' : '-b'];
  if (r.theme) return ['--theme', r.theme];
  return [];
}

module.exports = {
  BUILTIN,
  configRoot,
  versionDir,
  userThemeDir,
  listUserThemes,
  list,
  resolve,
  cliArgs,
};
