'use strict';

/**
 * EProject Bridge —— 跑在**内嵌工作台的扩展宿主**里（Node，可用 http/fs）。
 *
 * 它只做两件事：
 *   1) 长连主进程的本地桥（127.0.0.1，NDJSON 事件流），收到 { type:'open', file, line, col, len } 时
 *      用 VS Code 自己的 API 打开文件并**精确选中**关键词：
 *          showTextDocument(uri, { selection: new Range(...), preview:false })
 *      —— 不依赖窗口焦点、不依赖按键/坐标，因此不会再出现「quick-open 里填好了却卡在回车」。
 *   2) 把「当前活动文件/光标」回报给主进程，让 EProject 的「当前文件」搜索范围用的是
 *      **工作台里真正打开的文件**，而不是外壳记忆的旧值。
 *
 * 连接信息（端口 + 令牌）来自：
 *   ① 启动环境变量 EPROJECT_BRIDGE_PORT / EPROJECT_BRIDGE_TOKEN（lib/vscodium.js 在 spawn 时注入）
 *   ② profile 里的 eproject-bridge.json（兜底：宿主被别的进程拉起时也能找到）
 * 只连 127.0.0.1；令牌只用于防止本机其它程序误撞端口，不是安全边界。
 */

const vscode = require('vscode');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 8000;
const STATE_DEBOUNCE_MS = 150;
const EXT_VERSION = '1.2.0';
/** 诊断日志（与外壳主进程的 eproject-navigation.log 对照看）。 */
const LOG_FILE = (() => {
  const envFile = process.env.EPROJECT_BRIDGE_LOG;
  if (envFile) return envFile;
  return path.join(os.homedir(), '.eproject-vscodium', 'logs', 'eproject-bridge-ext.log');
})();
const LOG_TAIL = 2000;

function elog(...parts) {
  try {
    const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`;
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line, 'utf8');
    // 简单限长：超过 ~256KB 就保留尾部
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > 256 * 1024) {
        const keep = fs.readFileSync(LOG_FILE, 'utf8').split('\n').slice(-LOG_TAIL).join('\n');
        fs.writeFileSync(LOG_FILE, keep, 'utf8');
      }
    } catch {
      /* ignore */
    }
  } catch {
    /* 日志永远不能影响功能 */
  }
}

/** @type {{port:number, token:string, source:string}} */
let conn = { port: 0, token: '', source: '' };

let out = null; // 当前事件流（ClientRequest）
let stopped = false;
let retryMs = RECONNECT_MIN_MS;
let retryTimer = null;
let stateTimer = null;
let statusItem = null;
/** 已见过的命令 id（桥重发时去重：同一 id 只执行一次，避免重复开标签）。 */
const seenIds = new Set();
let seenOrder = [];
/** 已收到的事件 seq（用于算出「缺了哪几号」，桥据此精确重发）。 */
const seenSeq = new Set();
let seenSeqOrder = [];
let maxSeq = 0;
let lastSeq = 0;

/* ------------------------------------------------------------------ */
/* 连接信息                                                            */
/* ------------------------------------------------------------------ */

function readPortFile() {
  const candidates = [];
  const envFile = process.env.EPROJECT_BRIDGE_FILE;
  if (envFile) candidates.push(envFile);
  candidates.push(path.join(os.homedir(), '.eproject-vscodium', 'eproject-bridge.json'));
  for (const f of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && j.port) {
        return { port: Number(j.port), token: String(j.token || ''), source: f, at: String(j.at || ''), pid: Number(j.pid) || 0 };
      }
    } catch {
      /* 下一个候选 */
    }
  }
  return null;
}

/**
 * 连接信息解析（2026-09-24 实测定型）：
 *  - 端口文件 = **当前**桥写的（含时间戳），比 env 新 → **优先**。
 *  - 但文件可能是上一次运行留下的（旧实例在退出/崩溃前的最后一份）+ 桥已死：
 *    这时按时间戳判断「超过 15 分钟就当陈旧」，退回 env 里的端口兜底。
 *  - env 是宿主启动那一刻的快照，只在文件缺失/陈旧时用。
 *
 * 曾经的坑（两个方向都踩过）：
 *  ① 先信 env：外壳重启过而宿主没重启时 env 端口早失效 → 无限 ECONNREFUSED。
 *  ② 只信文件、且外壳 stop() 时删文件：旧扩展比外壳活得久 → 文件消失后退回陈旧 env，
 *     同样无限 ECONNREFUSED。所以现在 stop() 不再删文件，两端都做兜底。
 */
const FILE_FRESH_MS = 15 * 60 * 1000;
let filePortFailures = 0;
let preferEnv = false;

function resolveConn() {
  const envPort = Number(process.env.EPROJECT_BRIDGE_PORT || 0);
  const envConn = envPort
    ? { port: envPort, token: String(process.env.EPROJECT_BRIDGE_TOKEN || ''), source: 'env-fallback' }
    : null;

  if (!preferEnv) {
    const fromFile = readPortFile();
    if (fromFile && fromFile.port) {
      const t = Date.parse(fromFile.at || '');
      const stale = Number.isFinite(t) ? Date.now() - t > FILE_FRESH_MS : false;
      if (!stale) return fromFile;
      elog('portfile-stale', { at: fromFile.at, port: fromFile.port });
      if (envConn) return envConn;
      return fromFile; // 没有 env 兜底就还是用它（总比不连强）
    }
    if (envConn) return envConn;
    return { port: 0, token: '', source: '' };
  }

  if (envConn) return envConn;
  return readPortFile() || { port: 0, token: '', source: '' };
}

/* ------------------------------------------------------------------ */
/* HTTP 小工具                                                         */
/* ------------------------------------------------------------------ */

function post(url, obj, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let body;
    try {
      body = JSON.stringify(obj);
    } catch {
      return resolve(false);
    }
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(true));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end(body);
  });
}

function bridgeUrl(p) {
  return `http://127.0.0.1:${conn.port}${p}?t=${encodeURIComponent(conn.token)}`;
}

/* ------------------------------------------------------------------ */
/* 事件流（NDJSON 长连）                                               */
/* ------------------------------------------------------------------ */

function scheduleReconnect() {
  if (stopped) return;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, retryMs);
  retryMs = Math.min(RECONNECT_MAX_MS, Math.round(retryMs * 1.8));
}

function connect() {
  if (stopped) return;
  conn = resolveConn();
  if (!conn.port) {
    retryMs = RECONNECT_MAX_MS;
    scheduleReconnect();
    return;
  }
  let buf = '';
  elog('connect', { port: conn.port, source: conn.source });
  const req = http.get(bridgeUrl('/events'), (res) => {
    if (res.statusCode !== 200) {
      elog('connect:bad-status', { code: res.statusCode });
      res.resume();
      scheduleReconnect();
      return;
    }
    retryMs = RECONNECT_MIN_MS;
    out = req;
    setStatus(true);
    filePortFailures = 0;
    elog('stream:open', { port: conn.port, source: conn.source });
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        handleEvent(msg);
      }
    });
    res.on('end', () => {
      out = null;
      setStatus(false);
      elog('stream:end');
      scheduleReconnect();
    });
  });
  req.setTimeout(0);
  req.on('error', (e) => {
    out = null;
    setStatus(false);
    const msg = String((e && e.message) || e);
    elog('stream:error', { message: msg, port: conn.port, source: conn.source });
    // 文件里的端口连续连不上（陈旧的 eproject-bridge.json）→ 退回 env 里的端口
    if (conn.source !== 'env-fallback' && /ECONNREFUSED|ECONNRESET|EHOSTUNREACH/.test(msg)) {
      filePortFailures += 1;
      if (filePortFailures >= 3 && Number(process.env.EPROJECT_BRIDGE_PORT || 0)) {
        preferEnv = true;
        retryMs = RECONNECT_MIN_MS;
        elog('fallback-to-env', { envPort: process.env.EPROJECT_BRIDGE_PORT });
      }
    }
    scheduleReconnect();
  });
}

/**
 * 记录收到的事件号，并算出「缺号」。
 * 断流时可能整条命令丢失：桥按我们报的缺号**精确重发**（只重发一次，不放大）。
 */
function ackPayload() {
  if (!maxSeq) return 0; // 还没收到过任何事件
  const missing = [];
  for (let s = Math.max(1, maxSeq - 200); s <= maxSeq; s++) {
    if (!seenSeq.has(s)) missing.push(s);
  }
  // 上限 20 个，避免极端情况下报一长串
  return missing.length ? missing.slice(0, 20) : maxSeq;
}

function noteSeq(seq) {
  if (typeof seq !== 'number' || !Number.isFinite(seq)) return;
  if (seq > maxSeq) maxSeq = seq;
  lastSeq = seq;
  if (!seenSeq.has(seq)) {
    seenSeq.add(seq);
    seenSeqOrder.push(seq);
    // 只保留最近的 400 个号（足够覆盖一次断流窗口）
    while (seenSeqOrder.length > 400) {
      const old = seenSeqOrder.shift();
      if (old <= maxSeq - 220) seenSeq.delete(old);
    }
  }
}

function handleEvent(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type !== 'ping') elog('event', { type: msg.type, seq: msg.seq, id: msg.id, file: msg.file });
  if (typeof msg.seq === 'number') noteSeq(msg.seq);
  if (msg.type === 'open') {
    const id = String(msg.id || '');
    // 桥在断流后会把没收到的命令重发一遍：同一 id 只执行一次
    if (id && seenIds.has(id)) {
      // 仍然回报一次，免得桥一直等这条的结果
      post(bridgeUrl('/result'), {
        id,
        result: { ok: true, reason: 'duplicate-ignored' },
        active: activeSnapshot(),
        lastSeq,
        ack: ackPayload(),
      });
      return;
    }
    if (id) {
      seenIds.add(id);
      seenOrder.push(id);
      if (seenOrder.length > 200) {
        const old = seenOrder.shift();
        seenIds.delete(old);
      }
    }
    runOpen(msg).catch(() => {});
  }
  // hello / ping 只需保持连接
}

/* ------------------------------------------------------------------ */
/* 打开 + 选中                                                         */
/* ------------------------------------------------------------------ */

/** 文件路径 → Uri（已存在文件的绝对路径优先；否则按工作区相对路径解析）。 */
function toUri(file) {
  const p = String(file || '').trim();
  if (!p) return null;
  try {
    if (path.isAbsolute(p)) return vscode.Uri.file(path.normalize(p));
  } catch {
    /* 退到工作区相对路径 */
  }
  for (const folder of vscode.workspace.workspaceFolders || []) {
    try {
      return vscode.Uri.joinPath(folder.uri, p.replace(/\\/g, '/'));
    } catch {
      /* 下一个 */
    }
  }
  return null;
}

/** 字符偏移 → 文档位置（按 \n 计数，够快也够准）。 */
function offsetToPosition(text, offset) {
  const safe = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < safe; i++) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return new vscode.Position(line, safe - lineStart);
}

/**
 * 定位策略（保证「选中」这件事 100% 发生）：
 *   1) 有 query：在命中行列附近 ±200k 字符内找关键词 → 选中它（与主进程搜索同一处文本）
 *   2) 附近没有但全文有：仍选中全文首次出现处（看得见比看不见有用）
 *   3) 全文没有关键词：只把光标放到 (line, col)，按 len 选一小段（可能为空）
 */
function locate(doc, line, col, len, query) {
  const text = doc.getText();
  const lower = text.toLowerCase();
  const safeLine = Math.max(0, Math.min(Number(line) || 0, Math.max(0, doc.lineCount - 1)));
  const lineText = doc.lineAt(safeLine).text;
  const safeCol = Math.max(0, Math.min(Number(col) || 0, lineText.length));
  const q = String(query || '');
  const wantLen = Math.max(0, Number(len) || 0);

  if (q) {
    const anchorOffset = doc.offsetAt(new vscode.Position(safeLine, safeCol));
    const near = lower.indexOf(q.toLowerCase(), Math.max(0, anchorOffset - 1));
    let at = near >= 0 && near - anchorOffset <= 200000 ? near : -1;
    if (at < 0) at = lower.indexOf(q.toLowerCase());
    if (at >= 0) {
      const start = offsetToPosition(text, at);
      const end = offsetToPosition(text, at + q.length);
      const range = new vscode.Range(start, end);
      return { range, matched: true, text: text.slice(at, at + q.length) };
    }
  }

  const start = new vscode.Position(safeLine, safeCol);
  const end = new vscode.Position(safeLine, Math.min(lineText.length, safeCol + wantLen));
  const range = new vscode.Range(start, end);
  return { range, matched: false, text: wantLen > 0 ? text.slice(doc.offsetAt(start), doc.offsetAt(end)) : '' };
}

/**
 * 「Canceled」是 VS Code 在最开始几百毫秒/工作台刚重建时会抛的**瞬时**错误
 * （2026-09-24 实测：openTextDocument 在 58ms 后就被 cancel，工作台其实随后把文件开出来了）。
 * 这种不是真失败，重试几次即可；重试期间宿主若被重启（切工程/换目录）则无从挽救，交给桥兜底。
 */
function isTransientOpenError(e) {
  const m = String((e && e.message) || e);
  return /cancel/i.test(m) || /no editor/i.test(m) || /disposed/i.test(m);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openAndReveal(uri, msg) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const doc = await vscode.workspace.openTextDocument(uri);
      const loc = locate(doc, msg.line, msg.col, msg.len, msg.query);
      // eslint-disable-next-line no-await-in-loop
      const editor = await vscode.window.showTextDocument(doc, {
        selection: loc.range,
        preview: false,
        preserveFocus: false,
      });
      return { doc, loc, editor };
    } catch (e) {
      lastErr = e;
      if (!isTransientOpenError(e) || attempt === 3) throw e;
      elog('open:retry', { attempt: attempt + 1, message: String((e && e.message) || e) });
      // eslint-disable-next-line no-await-in-loop
      await sleep(250 * (attempt + 1));
    }
  }
  throw lastErr || new Error('open failed');
}

async function runOpen(msg) {
  const id = String(msg.id || '');
  const file = String(msg.file || '');
  const started = Date.now();
  const base = { id, file };
  elog('open:start', { id, file, line: msg.line, col: msg.col, len: msg.len, q: msg.query, seq: msg.seq });

  try {
    const uri = toUri(file);
    if (!uri) {
      elog('open:bad-uri', { file });
      return reply({ ...base, ok: false, reason: 'bad-uri' });
    }
    // 打不开就明确回原因：目录、二进制、权限、编码都会在这里暴露
    const { doc, loc, editor } = await openAndReveal(uri, msg);
    if (editor && !loc.matched && msg.query) {
      // 没找到关键词时至少把目标行滚进视野中央（失败无所谓，不影响已打开的事实）
      try {
        await vscode.commands.executeCommand('revealLine', { lineNumber: loc.range.start.line, at: 'center' });
      } catch {
        /* ignore */
      }
    }
    elog('open:ok', { id, line: loc.range.start.line, col: loc.range.start.character, matched: loc.matched, text: loc.text, ms: Date.now() - started });
    return reply({
      ...base,
      ok: true,
      opened: true,
      line: loc.range.start.line,
      col: loc.range.start.character,
      lineCount: doc.lineCount,
      matched: loc.matched,
      selected: { text: loc.text, line: loc.range.start.line, col: loc.range.start.character, length: loc.text.length },
      ms: Date.now() - started,
    });
  } catch (e) {
    elog('open:failed', { id, message: String((e && e.message) || e).slice(0, 200) });
    return reply({
      ...base,
      ok: false,
      reason: 'open-failed',
      message: String((e && e.message) || e).slice(0, 300),
      ms: Date.now() - started,
    });
  }
}

async function reply(result) {
  // ack 让桥知道「缺了哪几号」：精确重发，不必等超时
  const ok = await post(bridgeUrl('/result'), { id: result.id, result, active: activeSnapshot(), lastSeq, ack: ackPayload() });
  elog('reply', { id: result.id, ok: result.ok, posted: ok });
}

/* ------------------------------------------------------------------ */
/* 活动文件回报                                                        */
/* ------------------------------------------------------------------ */

function activeSnapshot() {
  const ed = vscode.window.activeTextEditor;
  if (!ed) {
    return {
      file: '', line: 0, col: 0, version: EXT_VERSION,
      indent: 0, insertSpaces: true, eol: '', encoding: '', languageId: '',
    };
  }
  const doc = ed.document;
  const opt = ed.options || {};
  let encoding = '';
  try {
    encoding = String(vscode.workspace.getConfiguration('files').get('encoding') || '');
  } catch {
    /* 取不到就不报，外壳那边会隐藏这一项 */
  }
  return {
    file: doc.uri.scheme === 'file' ? doc.uri.fsPath : doc.uri.toString(),
    line: ed.selection.active.line + 1,
    col: ed.selection.active.character + 1,
    // 以下四项给外壳「底部状态栏镜像」用（等价于工作台状态栏右侧那几项）
    indent: Number(opt.tabSize) || 0,
    insertSpaces: opt.insertSpaces !== false,
    eol: (vscode.EndOfLine && doc.eol === vscode.EndOfLine.CRLF) ? 'CRLF' : 'LF',
    encoding,
    languageId: doc.languageId || '',
    version: EXT_VERSION,
  };
}

function reportStateSoon() {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => {
    const s = activeSnapshot();
    post(bridgeUrl('/state'), { ...s, lastSeq, ack: ackPayload() }).catch(() => {});
  }, STATE_DEBOUNCE_MS);
}

/* ------------------------------------------------------------------ */
/* 状态栏（可选的可见反馈，默认一直显示一个小项）                      */
/* ------------------------------------------------------------------ */

function setStatus(connected) {
  try {
    if (!statusItem) {
      statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, -1);
      statusItem.command = 'eproject.bridgeStatus';
      statusItem.name = 'EProject Bridge';
    }
    statusItem.text = connected ? '$(plug) EProject' : '$(debug-disconnect) EProject';
    statusItem.tooltip = connected
      ? `EProject 桥已连接（127.0.0.1:${conn.port}）`
      : 'EProject 桥未连接（外壳未运行？）';
    statusItem.show();
  } catch {
    /* 状态栏不是关键路径 */
  }
}

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */

function activate(context) {
  elog('activate', { version: EXT_VERSION, node: process.version, extPath: context.extensionPath, envPort: process.env.EPROJECT_BRIDGE_PORT || '', home: os.homedir() });
  context.subscriptions.push(
    vscode.commands.registerCommand('eproject.bridgeStatus', () => {
      const s = activeSnapshot();
      vscode.window.showInformationMessage(
        `EProject Bridge v${EXT_VERSION} · ${conn.source || '未连接'} · 127.0.0.1:${conn.port || '-'} · seq ${lastSeq} · 当前文件 ${s.file || '（无）'}`
      );
    }),
    vscode.commands.registerCommand('eproject.openAt', async (arg) => {
      if (arg && arg.file) await runOpen({ id: 'manual', ...arg });
    }),
    vscode.window.onDidChangeActiveTextEditor(() => reportStateSoon()),
    vscode.window.onDidChangeTextEditorSelection(() => reportStateSoon()),
    // 缩进 / 编码这类设置改了也要重报（状态栏上的「空格: 4」「UTF-8」跟着变）
    vscode.workspace.onDidChangeConfiguration(() => reportStateSoon()),
    { dispose: () => stop() }
  );
  connect();
  reportStateSoon();
}

function stop() {
  stopped = true;
  clearTimeout(retryTimer);
  clearTimeout(stateTimer);
  try {
    if (out) out.destroy();
  } catch {
    /* ignore */
  }
  out = null;
}

function deactivate() {
  stop();
}

module.exports = { activate, deactivate };
