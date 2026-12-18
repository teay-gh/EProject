'use strict';

/**
 * KiCad InteractiveHtmlBom（iBOM）插件调用（用户 2026-12-18 第 3 条）。
 *
 * iBOM 是 KiCad 的第三方插件（org_openscopeproject_InteractiveHtmlBom）：
 * 只要 PCB 导入 EProject，就立即调用插件 CLI 生成 `<PCB 目录>/bom/ibom.html`，
 * 硬件区通过 iframe 直接显示这份交互式 BOM。
 *
 * 约定：
 *  - 插件目录默认在 `Documents/KiCad/<版本>/3rdparty/plugins/org_openscopeproject_InteractiveHtmlBom`；
 *    可用环境变量 EPROJECT_IBOM_PLUGIN 覆盖。
 *  - Python 优先用 KiCad 自带的 `<kicadRoot>/bin/python.exe`（插件只依赖标准库；设置
 *    INTERACTIVE_HTML_BOM_NO_DISPLAY=1 避免启动 wx 界面），可用 EPROJECT_IBOM_PYTHON 覆盖。
 *  - 输出固定 `bom/ibom.html`；已有且不比 PCB 旧时不重复生成（force=true 时强制重生成）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const PLUGIN_DIR_NAME = 'org_openscopeproject_InteractiveHtmlBom';
const TIMEOUT_MS = Number(process.env.EPROJECT_IBOM_TIMEOUT || 60000);

function pluginScriptIn(dir) {
  if (!dir) return '';
  const direct = path.join(dir, 'generate_interactive_bom.py');
  if (fs.existsSync(direct)) return direct;
  const nested = path.join(dir, PLUGIN_DIR_NAME, 'generate_interactive_bom.py');
  if (fs.existsSync(nested)) return nested;
  return '';
}

function findPlugin(opts = {}) {
  if (process.env.EPROJECT_IBOM_PLUGIN) {
    const hit = pluginScriptIn(process.env.EPROJECT_IBOM_PLUGIN);
    if (hit) return hit;
  }
  const docs = opts.documentsDir || path.join(os.homedir(), 'Documents');
  const bases = [];
  const kicadDocs = path.join(docs, 'KiCad');
  try {
    const versions = fs.readdirSync(kicadDocs, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .map((ent) => ent.name)
      .sort((a, b) => {
        const na = parseFloat(a) || 0;
        const nb = parseFloat(b) || 0;
        return nb - na;
      });
    for (const ver of versions) bases.push(path.join(kicadDocs, ver, '3rdparty', 'plugins'));
  } catch { /* Documents/KiCad 不存在 */ }
  // 常见兜底（KiCad 官方/便携安装的脚本目录）
  if (opts.kicadRoot) bases.push(path.join(opts.kicadRoot, 'share', 'kicad', 'scripting', 'plugins'));
  for (const base of bases) {
    const hit = pluginScriptIn(path.join(base, PLUGIN_DIR_NAME)) || pluginScriptIn(base);
    if (hit) return hit;
  }
  return '';
}

function findPython(opts = {}) {
  const cands = [];
  if (process.env.EPROJECT_IBOM_PYTHON) cands.push(process.env.EPROJECT_IBOM_PYTHON);
  if (opts.kicadRoot) cands.push(path.join(opts.kicadRoot, 'bin', 'python.exe'));
  // 已知默认安装位置兜底
  cands.push('D:/Kicad/bin/python.exe', 'C:/Program Files/KiCad/10.0/bin/python.exe', 'C:/Program Files/KiCad/9.0/bin/python.exe');
  for (const c of cands) {
    try { if (c && fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
}

function outputPath(pcbFile) {
  return path.join(path.dirname(pcbFile), 'bom', 'ibom.html');
}

/** 项目里已有的其它命名 iBOM 文件（例如用户以前在 KiCad 插件里生成的 `bom/FE22_板2_v2.0_ibom.html`）：
 *  非强制模式下优先复用它们，避免再生成一份重复文件，也避免个别板子卡在插件解析上。 */
function findExistingAlias(pcbFile) {
  const dir = path.dirname(pcbFile);
  const found = [];
  for (const base of [path.join(dir, 'bom'), dir]) {
    let ents = [];
    try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (!ent.isFile()) continue;
      const nm = ent.name;
      if (!/\.html$/i.test(nm) || !/ibom/i.test(nm)) continue;
      const full = path.join(base, nm);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.size > 1000) found.push({ path: full, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0] || null;
}

const inflight = new Map(); // pcbFile -> Promise

function ensure(pcbFile, opts = {}) {
  const file = String(pcbFile || '');
  if (!file || !/\.kicad_pcb$/i.test(file)) return Promise.resolve({ ok: false, error: '不是 KiCad PCB 文件' });
  let pcbStat = null;
  try { pcbStat = fs.statSync(file); } catch { return Promise.resolve({ ok: false, error: 'PCB 文件不存在' }); }
  const out = outputPath(file);
  let outStat = null;
  try { outStat = fs.statSync(out); } catch { /* 还没有生成 */ }
  const fresh = !opts.force && outStat && outStat.isFile() && outStat.size > 1000 &&
    (pcbStat && outStat.mtimeMs >= pcbStat.mtimeMs - 2000);
  const baseResult = (cached) => ({
    ok: true,
    cached: !!cached,
    htmlPath: out,
    fileUrl: pathToFileURL(out).href,
    mtimeMs: outStat ? outStat.mtimeMs : Date.now(),
  });
  if (fresh) return Promise.resolve(baseResult(true));
  if (!opts.force) {
    const alias = findExistingAlias(file);
    if (alias) {
      return Promise.resolve({
        ok: true,
        cached: true,
        alias: true,
        htmlPath: alias.path,
        fileUrl: pathToFileURL(alias.path).href,
        mtimeMs: alias.mtimeMs,
      });
    }
  }
  if (inflight.has(file)) return inflight.get(file);
  const plugin = findPlugin(opts);
  if (!plugin) {
    return Promise.resolve({
      ok: false,
      pluginMissing: true,
      error: '未找到 KiCad InteractiveHtmlBom 插件（请先在 KiCad 插件管理器安装 iBOM）',
    });
  }
  const py = findPython(opts);
  const p = new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let child;
    let timer = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      inflight.delete(file);
      resolve(res);
    };
    try {
      child = spawn(py, [
        plugin,
        '--no-browser',
        '--dest-dir', 'bom',
        '--name-format', 'ibom',
        file,
      ], {
        cwd: path.dirname(file),
        windowsHide: true,
        env: {
          ...process.env,
          INTERACTIVE_HTML_BOM_NO_DISPLAY: '1',
          PYTHONIOENCODING: 'utf-8',
        },
      });
    } catch (err) {
      return finish({ ok: false, error: `启动 iBOM 插件失败：${String((err && err.message) || err)}` });
    }
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, error: `iBOM 转换超时（${Math.round(TIMEOUT_MS / 1000)}s）` });
    }, TIMEOUT_MS);
    child.stdout.on('data', (d) => { stdout += String(d); if (stdout.length > 8000) stdout = stdout.slice(-8000); });
    child.stderr.on('data', (d) => { stderr += String(d); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
    child.on('error', (err) => {
      finish({ ok: false, error: `无法启动 iBOM 转换（${py}）：${String((err && err.message) || err)}` });
    });
    child.on('close', (code) => {
      let st = null;
      try { st = fs.statSync(out); } catch { /* ignore */ }
      if (st && st.isFile() && st.size > 1000) {
        return finish({
          ok: true,
          cached: false,
          htmlPath: out,
          fileUrl: pathToFileURL(out).href,
          mtimeMs: st.mtimeMs,
        });
      }
      const tail = (stderr || stdout || '').trim().split(/\r?\n/).slice(-6).join('\n');
      finish({ ok: false, error: `iBOM 转换失败（exit ${code}）${tail ? `：${tail}` : ''}` });
    });
  });
  inflight.set(file, p);
  return p;
}

module.exports = { ensure, findPlugin, findPython, outputPath };
