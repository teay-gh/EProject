'use strict';
/** ESP-IDF 插件的「Web 门禁」补丁（用户 2026-11-02：「导入ESP-IDF插件，缺失串口选择、烧录功能」）。
 *
 * 根因（实测，bundle dist/extension.js 逐处核对）：
 *   ① 串口选择 / 烧录那一组状态栏按钮被整组门禁 `r.env.uiKind!==r.UIKind.Web&&`：
 *      ge.flashType（UART 烧录方式）、ge.port（COM 串口选择）、ge.monitorPort、
 *      ge.flash（烧录）、ge.monitor、ge.debug、ge.buildFlashMonitor，外加 registerOpenOCDStatusBarItem。
 *   ② 烧录 / 监视 / 烧录+监视三个命令处理函数在 Web 宿主里直接 `return` 去执行
 *      web 专用命令（re.Flash / re.Monitor / re.FlashAndMonitor）——code-server 没有这些命令，
 *      于是「点了没反应」。
 *   内置工作台是 code-server（vscode.env.uiKind === UIKind.Web），所以这两块全没了；
 *   桌面 VS Code（Desktop）不受影响。串口枚举本身没问题：serialport 原生绑定在
 *   code-server 同款 node（v22）下实测能列出 COM 口。
 *
 * 做法：在 **profile（~/.eproject-vscodium/extensions）里维护一份实体副本**并打补丁。
 * 导入走的是目录联接（junction → ~/.vscode/extensions 原目录），这里把联接**实体化成副本**
 * 再补丁 —— 绝不改用户的原目录（extImport 的只读规矩），桌面 VS Code 用的原件不受影响。
 * 补丁是纯文本替换：固定 3 处门禁 + 5 处 web 重定向，条数对不上就不动手（扩展版本变了会跳过），
 * 带标记注释、幂等；新版本目录出现时自动再打。
 *
 * 触发点：lib/vscodium.js 起工作台前（start()）、lib/extImport.js 导入完成后
 * （importOne 重导入时会把目录换回联接，所以导入后必须再收一次尾）。 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const MARK = '/* [eproject-web-patch] esp-idf: 解除 uiKind=Web 门禁（串口选择/烧录按钮 + 命令 web 重定向） */';
const GATE = 'r.env.uiKind!==r.UIKind.Web&&';
const GATE_COUNT = 3;
const REDIR = 'r.env.uiKind===r.UIKind.Web)return';
const REDIR_COUNT = 5;

/* 2026-12-10：新建项目 / 添加组件的「选文件夹」按钮在 Web 宿主里走
 * vscode.window.showOpenDialog → 浏览器 showDirectoryPicker；外壳是 file://、工作台是
 * http://127.0.0.1，跨源 iframe 会被 Chrome 拒绝，按钮点了没反应。
 * 改成先请求主进程桥（/pick-folder，原生对话框），拿不到再退回原来的 API。 */
const OPEN_MARK = '/* [eproject-web-patch] esp-idf: 选文件夹走主进程原生对话框 */';
const OPEN_FROM = 'async openFolder(){const e=await r.window.showOpenDialog({canSelectFolders:!0,canSelectFiles:!1,canSelectMany:!1});if(e&&e.length>0)return e[0].fsPath}';
// 只用 process.env（lib/vscodium.js 给 code-server 设的 EPROJECT_BRIDGE_PORT/TOKEN，
// 扩展宿主继承）；不 require fs/os —— 这是 webpack 产物里的运行时字符串，避免 require 被
// webpack 接管后拿不到 Node 内置模块。
const OPEN_TO = 'async openFolder(){' + OPEN_MARK +
  'try{const port=process.env.EPROJECT_BRIDGE_PORT||"",tok=process.env.EPROJECT_BRIDGE_TOKEN||"";' +
  'if(port&&tok){const res=await fetch("http://127.0.0.1:"+port+"/pick-folder?t="+encodeURIComponent(tok),{method:"POST"});' +
  'const out=await res.json();if(out&&out.ok&&out.path)return out.path}}catch(_e){}' +
  'const e=await r.window.showOpenDialog({canSelectFolders:!0,canSelectFiles:!1,canSelectMany:!1});if(e&&e.length>0)return e[0].fsPath}';
// v1（带 require("fs") 的版本）→ 升级成 env-only；已经打过的目录也能迁移。
const OPEN_TO_V1 = 'async openFolder(){' + OPEN_MARK +
  'try{const fs=require("fs"),path=require("path"),os=require("os");' +
  'let port=process.env.EPROJECT_BRIDGE_PORT||"",tok=process.env.EPROJECT_BRIDGE_TOKEN||"";' +
  'if(!port||!tok){const f=process.env.EPROJECT_BRIDGE_FILE||path.join(os.homedir(),".eproject-vscodium","eproject-bridge.json");' +
  'const j=JSON.parse(fs.readFileSync(f,"utf8"));port=j.port;tok=j.token}' +
  'if(port&&tok){const res=await fetch("http://127.0.0.1:"+port+"/pick-folder?t="+encodeURIComponent(tok),{method:"POST"});' +
  'const out=await res.json();if(out&&out.ok&&out.path)return out.path}}catch(_e){}' +
  'const e=await r.window.showOpenDialog({canSelectFolders:!0,canSelectFiles:!1,canSelectMany:!1});if(e&&e.length>0)return e[0].fsPath}';

function defaultRoot() {
  try {
    return require('./vscodium').userDataRoot();
  } catch {
    return path.join(os.homedir(), '.eproject-vscodium');
  }
}

/** 目录是不是联接/junction（真副本返回 false）。 */
function isLinkLike(dir) {
  try {
    return fs.realpathSync(dir).toLowerCase() !== path.resolve(dir).toLowerCase();
  } catch {
    return false;
  }
}

/** 把目录联接实体化成真副本：先整份复制到旁边，再删联接本身，再改名顶上。
 *  删联接用 rmdirSync —— junction 在 Windows 上 unlinkSync 会 EPERM，而 rmSync(recursive)
 *  对联接只删链接、对真目录才递归，两种语义混着不放心，这里写死 rmdirSync（只删链接）。 */
function materialize(dir) {
  const real = fs.realpathSync(dir);
  const tmp = dir + '.eproject-copy';
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.cpSync(real, tmp, { recursive: true });
  fs.rmdirSync(dir);
  fs.renameSync(tmp, dir);
}

/** 对 dist/extension.js 打补丁。幂等（标记命中即跳过该段）；条数不对不硬闯。 */
function patchBundle(file) {
  let s = fs.readFileSync(file, 'utf8');
  const notes = [];
  let changed = false;
  if (!s.includes(MARK)) {
    const gates = s.split(GATE).length - 1;
    const redirs = s.split(REDIR).length - 1;
    if (gates === GATE_COUNT && redirs === REDIR_COUNT) {
      s = MARK + '\n' + s.split(GATE).join('').split(REDIR).join('!1)return');
      changed = true;
      notes.push(`门禁 ${gates} 处 + web 重定向 ${redirs} 处`);
    } else {
      notes.push(`门禁/重定向跳过（${gates}/${GATE_COUNT} 处、${redirs}/${REDIR_COUNT} 处）`);
    }
  }
  if (s.includes(OPEN_TO_V1)) {
    s = s.replace(OPEN_TO_V1, OPEN_TO);
    changed = true;
    notes.push('选文件夹补丁升级（env-only）');
  } else if (!s.includes(OPEN_MARK)) {
    if (s.includes(OPEN_FROM)) {
      s = s.replace(OPEN_FROM, OPEN_TO);
      changed = true;
      notes.push('选文件夹→主进程原生对话框');
    } else {
      notes.push('选文件夹补丁跳过（openFolder 结构变了）');
    }
  }
  if (changed) fs.writeFileSync(file, s, 'utf8');
  return notes.length ? notes.join(' + ') : 'already';
}

/** 幂等入口：profile 里所有 espressif.esp-idf-extension-* 目录 → 实体化 + 补丁。 */
function ensureEspIdfWebPatch(root) {
  const out = [];
  const extRoot = path.join(root || defaultRoot(), 'extensions');
  let names = [];
  try {
    names = fs.readdirSync(extRoot);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.startsWith('espressif.esp-idf-extension-')) continue;
    const dir = path.join(extRoot, name);
    let isDir = false;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch {}
    if (!isDir) continue;
    try {
      if (isLinkLike(dir)) {
        materialize(dir);
        out.push(`${name}: 已实体化（联接→副本，原目录未动）`);
      }
      out.push(`${name}: ${patchBundle(path.join(dir, 'dist', 'extension.js'))}`);
    } catch (e) {
      out.push(`${name}: ERROR ${e.message}`);
    }
  }
  return out;
}

module.exports = { ensureEspIdfWebPatch };
