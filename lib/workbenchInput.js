'use strict';

/**
 * EProject V3.0 — 让内嵌 VSCodium 工作台「打开指定文件，跳到指定行/列，并选中搜索关键词」。
 *
 * 为什么不调接口（2026-09-24 实测结论，详见 skill eproject）：
 *   1) 工作台路由只认 folder / workspace（vendor/ide/code-server/out/node/routes/vscode.js:118），
 *      `?file=` / `?line=` 一律忽略；
 *   2) code-server 官方的「在已运行实例里打开」链路是通的但最后一跳没接线：
 *      注册表管道 \\.\pipe\code-server-ipc-<sha256(user-data-dir)> → GET /session 能拿到
 *      编辑器 socket `\\.\pipe\vscode-ipc-<guid>-sock`，POST {type:'open', fileURIs:[...]} 也回 200，
 *      但浏览器工作台毫无反应（{type:'status'} 回的是 "The --status argument is not yet supported in browsers."）。
 *   所以这里用 Electron 的 webContents.debugger（**进程内** CDP，不需要 --remote-debugging-port）
 *   发合成输入，走工作台自己的 UI：
 *      点工作台拿焦点 → Ctrl+P → 输入「绝对路径:行:列」→ Enter → Ctrl+F → 全选 → 输入关键词 → Enter → Esc
 *   2026-09-24 在临时实例上逐段实测通过（打开标签、行号 124、状态栏显示「已选择7」）。
 *
 * 只用 Electron + Node 内置模块（项目约定：零第三方依赖）。
 */

const path = require('path');
const { BrowserWindow } = require('electron');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getWindow() {
  const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  return wins.find((w) => /EProject/i.test(w.getTitle() || '')) || wins[0] || null;
}

/** 读工作台 iframe 的矩形（渲染层里量，返回窗口坐标，供合成鼠标事件用） */
async function frameRect(wc) {
  try {
    return await wc.executeJavaScript(
      `(() => {
         const f = document.querySelector('#vscode-web-frame');
         if (!f) return null;
         const r = f.getBoundingClientRect();
         if (r.width < 120 || r.height < 120) return null;
         return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), left: Math.round(r.x), top: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), src: String(f.src || '') };
       })()`,
      true
    );
  } catch {
    return null;
  }
}

/**
 * 收集 CDP 事件；同时用 Target.setAutoAttach 把**跨域 iframe（工作台）**当成独立 target 抓出来。
 * 关键：工作台 iframe 是 file:// 页面里的 http://127.0.0.1:8787 —— 跨域即 OOPIF，它的
 * Runtime 上下文不会出现在页面 session 里，必须靠 autoAttach 拿到它自己的 sessionId。
 */
function eventCollector(wc) {
  const attached = [];
  const onMsg = (_event, method, params) => {
    if (method === 'Target.attachedToTarget' && params && params.targetInfo) {
      attached.push({ sessionId: params.sessionId, info: params.targetInfo });
    }
    if (method === 'Target.detachedFromTarget' && params) {
      const i = attached.findIndex((a) => a.sessionId === params.sessionId);
      if (i >= 0) attached.splice(i, 1);
    }
  };
  wc.debugger.on('message', onMsg);
  return {
    attached,
    dispose() {
      try {
        wc.debugger.removeListener('message', onMsg);
      } catch {
        /* 忽略 */
      }
    },
  };
}

/** 工作台那一个 target（http://127.0.0.1:<port> 的 iframe/page） */
function workbenchSession(attached) {
  const hits = attached.filter((a) => /^https?:\/\/127\.0\.0\.1:\d+/.test(String((a.info && a.info.url) || '')));
  return hits.length ? hits[hits.length - 1] : null;
}

/**
 * 拿到工作台的 CDP session。两条路：
 * ① autoAttach 事件里已经报上来的（我们 attach 之后新建的会话）
 * ② 主动 Target.getTargets 找 url 形如 http://127.0.0.1:<port> 的目标再 attachToTarget
 * —— ② 是必须的：若调试器早被别处 attach（attachedHere=false），事件可能收不到。
 */
async function ensureWorkbenchSession(wc, collector) {
  let sess = collector ? workbenchSession(collector.attached) : null;
  if (sess) return sess;
  try {
    const t = await wc.debugger.sendCommand('Target.getTargets');
    const list = (t && t.targetInfos) || [];
    const hit = list.filter((x) => /^https?:\/\/127\.0\.0\.1:\d+/.test(String(x.url || ''))).pop();
    if (!hit) return null;
    const a = await wc.debugger.sendCommand('Target.attachToTarget', { targetId: hit.targetId, flatten: true });
    if (a && a.sessionId) return { sessionId: a.sessionId, info: hit, own: true };
  } catch {
    /* 已经在别处 attach / 目标还没起来 —— 交给轮询重试 */
  }
  return null;
}

async function evalIn(wc, sessionId, expression) {
  const r = await wc.debugger.sendCommand('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, sessionId);
  if (r && r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 200));
  return r && r.result ? r.result.value : undefined;
}

async function click(wc, x, y) {
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

async function key(wc, keyStr, code, vk, modifiers = 0) {
  const base = { modifiers, key: keyStr, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown' }, base));
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
}

/** 逐字符输入（Monaco 的自定义输入框认这种；insertText 对查找框无效） */
async function typeText(wc, text) {
  for (const ch of String(text)) {
    const isAlnum = /^[a-zA-Z0-9]$/.test(ch);
    const upper = ch.toUpperCase();
    const code = /^[a-zA-Z]$/.test(ch) ? 'Key' + upper : /^[0-9]$/.test(ch) ? 'Digit' + ch : '';
    const vk = isAlnum ? upper.charCodeAt(0) : 0;
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: ch,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      text: ch,
      unmodifiedText: ch,
    });
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: ch,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await sleep(12);
  }
}

/**
 * 用真实鼠标事件把编辑器里某个关键词划选出来。
 * 在 iframe 里用 DOM Range 量出关键词首尾字符坐标（iframe 自身坐标系），加 iframe 在父页面的偏移后再发鼠标事件。
 * @returns {Promise<boolean>} 是否已经把鼠标拖选动作发出去
 */
async function dragSelect(wc, sess, rect, query, line) {
  if (!query || !line || !rect) return false;
  const box = await evalIn(
    wc,
    sess.sessionId,
    `(function(){
       const q = ${JSON.stringify(String(query))}.toLowerCase();
       const want = String(${Number(line) || 0});
       const lines = Array.from(document.querySelectorAll('.view-lines .view-line'));
       // 视图行 ↔ 行号栏要按 style.top 对齐（按数组下标对不准：行号栏条目数与视图行数可能不等）
       const marginRows = Array.from(document.querySelectorAll('.margin-view-overlays > div'));
       const lineOf = (el) => {
         const top = el.style ? el.style.top : '';
         if (!top) return '';
         const row = marginRows.find(r => r.style && r.style.top === top);
         const n = row ? row.querySelector('.line-numbers') : null;
         return n ? (n.textContent || '').trim() : '';
       };
       let host = null;
       for (let i = 0; i < lines.length; i++) {
         if (lineOf(lines[i]) === want && (lines[i].textContent || '').toLowerCase().indexOf(q) >= 0) { host = lines[i]; break; }
       }
       if (!host) {
         for (let i = 0; i < lines.length; i++) {
           if ((lines[i].textContent || '').toLowerCase().indexOf(q) >= 0) { host = lines[i]; break; }
         }
       }
       if (!host) return null;
       const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT, null);
       let node = null, off = -1;
       while (walker.nextNode()) {
         const t = walker.currentNode.nodeValue || '';
         const j = t.toLowerCase().indexOf(q);
         if (j >= 0) { node = walker.currentNode; off = j; break; }
       }
       if (!node) return null;
       const r1 = document.createRange();
       r1.setStart(node, off); r1.setEnd(node, off + 1);
       const r2 = document.createRange();
       r2.setStart(node, off + q.length - 1); r2.setEnd(node, off + q.length);
       const a = r1.getBoundingClientRect(), b = r2.getBoundingClientRect();
       if (!a || !a.width) return null;
       return { x1: a.left + 2, x2: b.right - 2, y: a.top + a.height / 2, lineText: (host.textContent || '').slice(0, 70) };
     })()`,
    15000
  ).catch(() => null);
  if (!box) return false;
  const y = Math.round(rect.top + box.y);
  const x1 = Math.round(rect.left + box.x1);
  const x2 = Math.round(rect.left + box.x2);
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y, button: 'none', buttons: 0 });
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(90);
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round((x1 + x2) / 2), y, button: 'left', buttons: 1 });
  await sleep(60);
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x2, y, button: 'left', buttons: 1 });
  await sleep(90);
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(350);
  return true;
}

/**
 * 打开文件 + 定位 + 选中关键词。
 * @param {{file:string, line?:number, col?:number, query?:string, waitMs?:number}} opts
 * @returns {Promise<{ok:boolean, reason?:string, tabs?:string[], cursor?:string|null, target?:string, message?:string}>}
 */
async function openFileAt(opts = {}) {
  const file = String(opts.file || '');
  const line = Number(opts.line) || 0;
  const col = Number(opts.col) || 0;
  const query = String(opts.query || '');
  if (!file) return { ok: false, reason: 'no-file' };

  const win = getWindow();
  if (!win) return { ok: false, reason: 'no-window' };
  const wc = win.webContents;

  let attachedHere = false;
  try {
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3');
      attachedHere = true;
    }
  } catch (e) {
    return { ok: false, reason: 'debugger-busy', message: String((e && e.message) || e) };
  }

  const collector = eventCollector(wc);
  let sess = null;
  try {
    // 把跨域 iframe（工作台）自动挂进来，并保证不暂停它；已在别处 attach 时重发也安全
    await wc.debugger.sendCommand('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => {});

    // 1) 等工作台就绪（拿到它的 session，且 iframe 里出现 .monaco-workbench）
    const deadline = Date.now() + (Number(opts.waitMs) || 40000);
    while (Date.now() < deadline) {
      if (!sess) sess = await ensureWorkbenchSession(wc, collector);
      if (sess) {
        const ready = await evalIn(wc, sess.sessionId, `!!document.querySelector('.monaco-workbench')`).catch(() => false);
        if (ready) break;
      }
      await sleep(500);
    }
    if (!sess) return { ok: false, reason: 'workbench-not-ready' };

    // 2) 读 iframe 位置（不可见/未布局就没法给焦点）
    const rect = await frameRect(wc);
    if (!rect) return { ok: false, reason: 'frame-hidden' };

    // 状态栏「行 X，列 Y (已选择 N)」是这版 Monaco（EditContext 输入）唯一能读到的光标/选区真源
    const readStatus = () => evalIn(wc, sess.sessionId, `(function(){
      const firstNum = (s) => { let out = ''; for (const ch of String(s)) { if (ch >= '0' && ch <= '9') out += ch; else if (out) break; } return out ? Number(out) : null; };
      const st = Array.from(document.querySelectorAll('.statusbar-item')).map(s => (s.textContent || '').trim())
        .find(t => t.indexOf('行 ') === 0 || t.indexOf('Ln ') === 0) || '';
      let line = null;
      for (const k of ['行 ', 'Ln ']) { const i = st.indexOf(k); if (i >= 0) { line = firstNum(st.slice(i + k.length)); break; } }
      let chars = 0;
      const zh = st.indexOf('已选择');
      if (zh >= 0) chars = firstNum(st.slice(zh + 3)) || 0;
      else {
        const en = st.indexOf('selected');
        if (en >= 0) { const p = st.slice(0, en).split(/[^0-9]+/).filter(Boolean); chars = p.length ? Number(p[p.length - 1]) : 0; }
      }
      return { text: st, line, chars };
    })()`, 10000).catch(() => null);

    // 3) 点一下工作台，把键盘焦点交给它
    await click(wc, rect.x, rect.y);
    await sleep(350);

    // 4) Ctrl+P → 输入 绝对路径:行:列 → Enter
    await key(wc, 'p', 'KeyP', 80, 2 /* Ctrl */);
    await sleep(650);
    const target = line > 0 ? `${file}:${line}${col > 0 ? ':' + col : ''}` : file;
    await wc.debugger.sendCommand('Input.insertText', { text: target });
    await sleep(900);
    await key(wc, 'Enter', 'Enter', 13);
    await sleep(1600);

    // 5) 选中搜索到的文本
    //    首选：鼠标拖选 —— 在 iframe 里用 DOM Range 量出关键词首尾坐标，再发真实的鼠标按下/移动/抬起
    //          （跟用户手动划选一致，不依赖查找框的焦点状态）
    //    退化：Ctrl+F 查找 + Enter 选中
    const st0 = await readStatus();
    const pickLine = (st0 && st0.line) || line;
    // 拖选前重新量一次 iframe 位置：命中点击会切布局（搜索视图 → 工作区），位置可能刚变
    const rectNow = (await frameRect(wc)) || rect;
    let picked = await dragSelect(wc, sess, rectNow, query, pickLine);
    let st1 = picked ? await readStatus() : null;
    if (!(st1 && st1.chars)) {
      // 再试一次（位置/滚动可能刚稳定）
      await sleep(400);
      picked = await dragSelect(wc, sess, (await frameRect(wc)) || rectNow, query, pickLine);
      st1 = picked ? await readStatus() : null;
    }
    let selCharsNow = st1 ? st1.chars : 0;
    if (query && line > 0 && !selCharsNow) {
      await key(wc, 'f', 'KeyF', 70, 2);
      await sleep(700);
      // 清空 + 聚焦查找框：直接用 DOM 更稳（避免 Ctrl+A 落到编辑器上变成全选）
      await evalIn(
        wc,
        sess.sessionId,
        `(function(){
           const el = document.querySelector('.monaco-findInput input, .find-widget input');
           if (!el) return false;
           el.focus(); el.value = '';
           el.dispatchEvent(new Event('input', { bubbles: true }));
           return true;
         })()`
      ).catch(() => {});
      await sleep(250);
      await typeText(wc, query);
      await sleep(800);
      await key(wc, 'Enter', 'Enter', 13);
      await sleep(600);
      await key(wc, 'Escape', 'Escape', 27);
      await sleep(400);
      selCharsNow = (await readStatus() || {}).chars || 0;
    }

    // 6) 校验：工作台里出现该文件标签 +（能取到时）光标停在目标行
    const info = await evalIn(
      wc,
      sess.sessionId,
      `(function(){
         const tabs = Array.from(document.querySelectorAll('.tabs-container .tab, .tab'))
           .map(t => (t.querySelector('.label-name') || t).textContent.trim()).filter(Boolean);
         const cursor = Array.from(document.querySelectorAll('.statusbar-item'))
           .map(s => s.textContent.trim()).find(t => /(Ln|行)\s*[\d,，]+/.test(t)) || null;
         // 选中的文字：Monaco 这版用 EditContext，选中文本不进 DOM，改由状态栏字符数判定
         // 「选中了什么」：Monaco 这版用 EditContext 输入，选中文字不进 DOM ——
         // 真源在状态栏：中文「行 126，列 15 (已选择7)」/ 英文「Ln 126, Col 15 (7 selected)」
         const firstNum = (s) => { let out = ''; for (const ch of String(s)) { if (ch >= '0' && ch <= '9') out += ch; else if (out) break; } return out ? Number(out) : null; };
         const lastNum = (s) => { const p = String(s).split(/[^0-9]+/).filter(Boolean); return p.length ? Number(p[p.length - 1]) : null; };
         const status = Array.from(document.querySelectorAll('.statusbar-item'))
           .map(s => (s.textContent || '').trim()).find(t => t.indexOf('行 ') === 0 || t.indexOf('Ln ') === 0) || null;
         let selChars = 0;
         if (status) {
           const zh = status.indexOf('已选择');
           const en = status.indexOf('selected');
           if (zh >= 0) selChars = firstNum(status.slice(zh + 3)) || 0;
           else if (en >= 0) selChars = lastNum(status.slice(0, en)) || 0;
         }
         const lineNo = status ? (function () {
           const keys = ['行 ', 'Ln '];
           for (const k of keys) { const i = status.indexOf(k); if (i >= 0) return firstNum(status.slice(i + k.length)); }
           return null;
         })() : null;
         const selEl = document.querySelector('.selected-text');
         const host = selEl ? selEl.closest('.view-line') : null;
         return {
           tabs,
           cursor: status,
           selChars,
           lineNo,
           lineText: host ? (host.textContent || '').trim().slice(0, 80) : null,
         };
       })()`
    ).catch(() => null);

    const base = path.basename(file);
    const opened = !!(info && info.tabs && info.tabs.indexOf(base) >= 0);
    // 选中判定：状态栏「已选择 N」= 关键词长度 → 认定就是搜索词被选中（DOM 里拿不到选中文字）
    const selChars = Number((info && info.selChars) || 0);
    const selected =
      query.length > 0 && selChars > 0
        ? {
            chars: selChars,
            text: selChars === query.length ? query : null,
            line: (info && info.lineNo) || line || null,
            lineText: (info && info.lineText) || null,
          }
        : null;
    return {
      ok: opened,
      reason: opened ? undefined : 'unverified',
      tabs: info ? info.tabs : null,
      cursor: info ? info.cursor : null,
      selected,
      target,
    };
  } catch (e) {
    return { ok: false, reason: 'error', message: String((e && e.message) || e) };
  } finally {
    if (sess && sess.own) {
      try {
        await wc.debugger.sendCommand('Target.detachFromTarget', { sessionId: sess.sessionId });
      } catch {
        /* 忽略 */
      }
    }
    if (collector) collector.dispose();
    if (attachedHere) {
      try {
        if (wc.debugger.isAttached()) wc.debugger.detach();
      } catch {
        /* 忽略 */
      }
    }
  }
}

module.exports = { openFileAt };
