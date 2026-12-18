'use strict';

/* 用户 2026-12-10：让「所有扩展」的选文件/选文件夹都走主进程原生对话框。
 *
 * 背景：工作台 code-server 在外壳的跨源 iframe 里，浏览器的 showOpenFilePicker /
 * showDirectoryPicker 对跨源子 frame 直接抛 SecurityError，扩展的
 * vscode.window.showOpenDialog 只能静默失败。扩展宿主（node）已经在用工作台桥的
 * /pick-folder；这里补的是**工作台页面自己**那条路径：web 版 file dialog service 的
 * showOpenDialog 先问外壳（postMessage → renderer/app.js 代弹原生对话框），
 * 失败才退回原来的浏览器实现。
 *
 * 落地：vendor/ide/code-server/.../workbench.web.main.internal.js 里
 * `async showOpenDialog(o){...let t=oo();` 之后插一段，文件末尾追加
 * `window.__epPick` 助手（放末尾，避免破坏 bundle 开头的 "use strict"）。
 * 幂等：文件里已有 MARK 就跳过。调用点：lib/vscodium.js 启动 code-server 前。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
/* web 版真正被加载的是 out/vs/code/browser/workbench/workbench.js（19MB，ES module）；
 * out/vs/workbench/workbench.web.main.internal.js 是桌面版入口，web 不加载，别改它。 */
const FILE = path.join(
  ROOT,
  'vendor/ide/code-server/lib/vscode/out/vs/code/browser/workbench/workbench.js'
);
const MARK = '/* [eproject-workbench-dialog:v2] */';
const V1_MARK = '/* [eproject-workbench-dialog] */';

const ANCHOR =
  'async showOpenDialog(o){let e=this.getFileSystemSchema(o);if(this.shouldUseSimplified(e))return super.showOpenDialogSimplified(e,o);let t=oo();';

const BRANCH =
  'var __epPaths=[];if(typeof window.__epPick==="function"){try{' +
  'if(!o.canSelectFiles){__epPaths=await window.__epPick("folder",false,[])}' +
  'else{__epPaths=await window.__epPick("file",!!o.canSelectMany,o.filters||[])}}catch(__e){}}' +
  'if(__epPaths&&__epPaths.length){return __epPaths.map(function(p){return Qee.file(p)})}';

/* --- 2) pickFileAndOpen（VS Code 自己的「打开文件 / Ctrl+O」） --- */
const PICK_OPEN_IF = 'if(o.defaultUri||(o.defaultUri=await this.defaultFilePath(e)),this.shouldUseSimplified(e))';
const PICK_OPEN_ANCHOR = PICK_OPEN_IF + 'return super.pickFileAndOpenSimplified(e,o,!1);';
const PICK_OPEN_BRANCH =
  'var __epOpen=[];if(typeof window.__epPick==="function"){try{__epOpen=await window.__epPick("file",false,[])}catch(__e){}}' +
  'if(__epOpen&&__epOpen.length){var __epOpenUri=Qee.file(__epOpen[0]);' +
  'this.addFileToRecentlyOpened(__epOpenUri);' +
  'return this.openerService.open(__epOpenUri,{fromUserGesture:!0,editorOptions:{pinned:!0}})}';

/* --- 3) showSaveDialog（扩展的保存对话框） --- */
const SAVE_ANCHOR =
  'async showSaveDialog(o){let e=this.getFileSystemSchema(o);if(this.shouldUseSimplified(e))return super.showSaveDialogSimplified(e,o);let t=oo();';
const SAVE_BRANCH =
  'if(typeof window.__epPick==="function"){try{' +
  'var __epSaveUri=await window.__epPick("save",false,o.filters||[],o.defaultUri?He(o.defaultUri):"");' +
  'if(__epSaveUri&&__epSaveUri.length)return Qee.file(__epSaveUri[0])}catch(__e){}}';

/* --- 4) pickFileToSave（VS Code 自己的「另存为」） --- */
const SAVE_AS_ANCHOR =
  'if(this.shouldUseSimplified(t))return super.pickFileToSaveSimplified(t,i);let n=oo();';
const SAVE_AS_BRANCH =
  'if(typeof window.__epPick==="function"){try{' +
  'var __epSaveAsUri=await window.__epPick("save",false,i.filters||[],He(o));' +
  'if(__epSaveAsUri&&__epSaveAsUri.length)return Qee.file(__epSaveAsUri[0])}catch(__e){}}';

const HELPER =
  MARK +
  ';(function(){if(window.__epPick)return;' +
  'window.__epPick=function(kind,multiple,filters,suggested){return new Promise(function(resolve){' +
  'var id="ep-"+Math.random().toString(36).slice(2);var done=false;' +
  'function on(e){if(e.source!==window.parent)return;var d=e.data;' +
  'if(!d||d.type!=="eproject:pick-result"||d.id!==id)return;' +
  'done=true;window.removeEventListener("message",on);resolve(Array.isArray(d.paths)?d.paths:[])}' +
  'window.addEventListener("message",on);' +
  'try{window.parent.postMessage({type:"eproject:pick",id:id,kind:kind,multiple:!!multiple,filters:filters||[],suggested:suggested||""},"*")}' +
  'catch(_){resolve([])}' +
  'setTimeout(function(){if(!done){done=true;window.removeEventListener("message",on);resolve([])}},180000)' +
  '})}})();';

function ensure() {
  try {
    if (!fs.existsSync(FILE)) return { ok: false, changed: false, message: '找不到工作台 bundle: ' + FILE };
    let s = fs.readFileSync(FILE, 'utf8');
    let changed = false;

    // 老 v1：助手在文件末尾，先切掉，下面重新追加 v2（v1 的 showOpenDialog 分支保留）
    if (s.includes(V1_MARK)) {
      s = s.slice(0, s.indexOf(V1_MARK)).replace(/\s+$/, '');
      changed = true;
    }

    if (!s.includes('__epPaths')) {
      if (!s.includes(ANCHOR)) return { ok: false, changed, message: 'showOpenDialog 结构变了，补丁跳过' };
      s = s.replace(ANCHOR, ANCHOR + BRANCH);
      changed = true;
    }
    const pickOpenMalformed = PICK_OPEN_IF + PICK_OPEN_BRANCH + 'return super.pickFileAndOpenSimplified(e,o,!1);';
    if (s.includes(pickOpenMalformed)) {
      // 之前误插进 if 的单语句体（if(...)var __epOpen=...）→ 还原成「分支在 if 之前」
      s = s.replace(pickOpenMalformed, PICK_OPEN_BRANCH + PICK_OPEN_ANCHOR);
      changed = true;
    } else if (!s.includes('__epOpenUri')) {
      if (!s.includes(PICK_OPEN_ANCHOR)) return { ok: false, changed, message: 'pickFileAndOpen 结构变了，补丁跳过' };
      // 必须插在 if/return 之前，否则是死代码/破坏单语句 if
      s = s.replace(PICK_OPEN_ANCHOR, PICK_OPEN_BRANCH + PICK_OPEN_ANCHOR);
      changed = true;
    }
    if (!s.includes('__epSaveUri')) {
      if (!s.includes(SAVE_ANCHOR)) return { ok: false, changed, message: 'showSaveDialog 结构变了，补丁跳过' };
      s = s.replace(SAVE_ANCHOR, SAVE_ANCHOR + SAVE_BRANCH);
      changed = true;
    }
    if (!s.includes('__epSaveAsUri')) {
      if (!s.includes(SAVE_AS_ANCHOR)) return { ok: false, changed, message: 'pickFileToSave 结构变了，补丁跳过' };
      s = s.replace(SAVE_AS_ANCHOR, SAVE_AS_ANCHOR + SAVE_AS_BRANCH);
      changed = true;
    }
    if (!s.includes(MARK)) {
      s += '\n' + HELPER;
      changed = true;
    }

    if (changed) fs.writeFileSync(FILE, s);
    return { ok: true, changed };
  } catch (e) {
    return { ok: false, changed: false, message: String((e && e.message) || e) };
  }
}

module.exports = { ensure, MARK, FILE };
