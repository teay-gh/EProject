'use strict';

/**
 * EProject V5.3 — 工作台桥（主进程侧）。
 *
 * 目标（方案①）：让「搜索结果点击 → 工作台打开文件并精确选中关键词」不再依赖
 * 合成输入 / 焦点 / 时序，而是**工作台侧自己执行** `showTextDocument(uri, {selection})`。
 *
 * 分工：
 *   主进程（本文件）  起一个只绑 127.0.0.1 的 HTTP 桥，存待办命令，收结果；
 *   工作台扩展        `resources/workbench-ext/eproject-bridge/`（启动时同步进 profile 的
 *                     `extensions/`），扩展宿主是 Node 进程 → 能连本机 HTTP，
 *                     收到命令后调用 VS Code API 打开/选中，并把「当前活动文件」回报上来。
 *
 * 为什么用 HTTP 而不是文件轮询：扩展宿主与 code-server 同机同用户，localhost 延迟极低，
 * 且不需要工作台参与（跨源 iframe、file:// 外壳都碰不到它）。
 *
 * 端口/令牌：每次启动先探测空闲端口（8975 起），再写进 profile 的
 * `eproject-bridge.json`；工作台扩展通过**启动环境变量**（`lib/vscodium.js` 传入）
 * 与这个文件两路拿到端口和令牌。令牌只防本机其它程序误撞端口，不是安全边界。
 *
 * 只用 Node 内置模块（项目约定：零第三方依赖）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT_START = 8975;
const PORT_TRIES = 20;
const PORT_FILE = 'eproject-bridge.json';
const EXT_VERSION = '1.2.0';
const OPEN_TIMEOUT_MS = 10000;
const EVENT_HOLD_MS = 60000; // 事件流最长挂起时间，之后收线让扩展重连（越长越少 churn）
const PING_INTERVAL_MS = 15000;
const RECENT_MS = 60000; // 「最近见过扩展」窗口：刚断线时先等重连，别急着退回合成输入
const SEQ_MAX_AGE = 10 * 60 * 1000;

let server = null;
let port = 0;
let token = '';
let profileDir = '';
let lastError = '';

/** 已连接的事件流（通常只有一个：工作台扩展）。 */
const streams = new Set();
/** 待办命令：请求 id → { resolve, timer }。 */
const pending = new Map();
/**
 * 已发出的事件序号 → { seq, at }。
 * 扩展会在每次心跳里报「最后收到的 seq」—— 桥据此判断有没有事件在断流窗口里丢了，
 * 丢了就立刻重发（而不是让上层白等 10s 超时，再退到合成输入这种慢兜底）。
 */
const sentEvents = new Map();
let nextSeq = 0;
/** 扩展最后确认收到的序号。 */
let lastAck = 0;
/** 扩展回报的工作台状态（当前活动文件等）。 */
let extState = {
  activeFile: '', line: 0, col: 0, at: 0, version: '',
  // 状态栏镜像：缩进 / 行尾 / 编码 / 语言（工作台扩展报上来的）
  indent: 0, insertSpaces: true, eol: '', encoding: '', languageId: '',
};
/** 状态变化时的回调（主进程拿它推给渲染端，避免轮询）。 */
let stateListener = null;
let lastSeenAt = 0;

const log = (...a) => {
  try {
    console.log('[workbenchBridge]', ...a);
  } catch {
    /* ignore */
  }
};

function listenOnce(srv, p) {
  return new Promise((resolve) => {
    const onErr = () => {
      srv.removeListener('listening', onOk);
      resolve(false);
    };
    const onOk = () => {
      srv.removeListener('error', onErr);
      resolve(true);
    };
    srv.once('error', onErr);
    srv.once('listening', onOk);
    srv.listen(p, '127.0.0.1');
  });
}

function writeJson(res, code, obj) {
  try {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    /* 连接已断 */
  }
}

function streamWrite(res, obj) {
  try {
    res.write(JSON.stringify(obj) + '\n');
    return true;
  } catch {
    return false;
  }
}

/** 事件流：扩展长连，主进程有命令/心跳就往下写。 */
function handleEvents(req, res) {
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });
  const stream = { res, timer: null };
  streams.add(stream);
  lastSeenAt = Date.now();
  streamWrite(res, { type: 'hello', version: EXT_VERSION, port });
  notifyReady();
  log('extension stream connected', req.socket && req.socket.remotePort);

  const ping = setInterval(() => {
    if (!streamWrite(res, { type: 'ping', at: Date.now() })) cleanup();
  }, PING_INTERVAL_MS);
  const close = setTimeout(() => {
    // 到点主动收线：扩展会立刻重连，避免半死连接把命令吞掉
    cleanup(true);
  }, EVENT_HOLD_MS);

  function cleanup(hard) {
    clearInterval(ping);
    clearTimeout(close);
    streams.delete(stream);
    if (hard) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  }
  req.on('close', () => cleanup(false));
  req.on('error', () => cleanup(false));
}

/** 把一条命令推给扩展（可能有多条流，全部推；扩展按 id 去重语义天然安全）。 */
function pushEvent(ev) {
  let n = 0;
  for (const s of Array.from(streams)) {
    if (streamWrite(s.res, ev)) n += 1;
  }
  return n;
}

/**
 * 发一条命令（带递增 seq 便于确认送达）。若一条都没推出去，返回 { sent:0 }，
 * 调用方据此直接判失败，不用等超时。
 */
function dispatch(ev) {
  const seq = ++nextSeq;
  const withSeq = { ...ev, seq };
  const sent = pushEvent(withSeq);
  if (sent) sentEvents.set(seq, { seq, at: Date.now(), ev: withSeq });
  const cutoff = Date.now() - SEQ_MAX_AGE;
  for (const [k, v] of sentEvents) if (v.at < cutoff) sentEvents.delete(k);
  return { sent, seq };
}

/**
 * 心跳/回执里带的 ack —— 刻意只按「扩展明说缺哪个号」重发，避免把同一个事件无限重发：
 *   - ack 是数字：表示「连续收到到第 N 号」→ 丢弃 seq <= N 的记录
 *   - ack 是数组（missing）：扩展报出确切缺的 seq 列表 → 每个**只重发一次**
 * 重发用同一 seq（扩展侧按 id 去重，不会重复开标签，也不会让 nextSeq 膨胀）。
 */
function handleAck(ack) {
  if (Array.isArray(ack)) {
    let resent = 0;
    for (const raw of ack) {
      const seq = Number(raw);
      const rec = sentEvents.get(seq);
      if (!rec) continue; // 太老/已丢弃，不追
      if (rec.resent) continue;
      rec.resent = true;
      rec.at = Date.now();
      if (pushEvent(rec.ev)) resent += 1;
      else break; // 没送出去就别标记（下轮还能再试）
    }
    if (resent) log(`resent ${resent} missing event(s)`);
    return resent;
  }
  const n = Number(ack) || 0;
  if (n > lastAck) lastAck = n;
  let dropped = 0;
  for (const [seq] of Array.from(sentEvents)) {
    if (seq <= n) {
      sentEvents.delete(seq);
      dropped += 1;
    }
  }
  return dropped;
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve) => {
    let data = '';
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        resolve(null);
        return;
      }
      data += c;
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const q = url.searchParams;
  if (q.get('t') !== token) return writeJson(res, 403, { ok: false, reason: 'bad-token' });
  lastSeenAt = Date.now();

  if (url.pathname === '/events' && req.method === 'GET') return handleEvents(req, res);

  if (url.pathname === '/result' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body) return writeJson(res, 400, { ok: false });
    if (body.active && typeof body.active === 'object') applyWorkbenchState(body.active);
    if (body.ack !== undefined) handleAck(body.ack);
    else if (body.lastSeq !== undefined) handleAck(body.lastSeq);
    const entry = pending.get(String(body.id || ''));
    if (entry) {
      pending.delete(entry.id);
      clearTimeout(entry.timer);
      entry.resolve(body.result || { ok: false, reason: 'empty-result' });
    }
    return writeJson(res, 200, { ok: true, waiting: pending.size, streams: streams.size, ack: lastAck });
  }

  if (url.pathname === '/state' && req.method === 'POST') {
    const body = await readBody(req);
    if (body) {
      if (body.ack !== undefined) handleAck(body.ack);
      else if (body.lastSeq !== undefined) handleAck(body.lastSeq);
      applyWorkbenchState(body);
    }
    return writeJson(res, 200, { ok: true, ack: lastAck });
  }

  // 扩展里的「选择文件夹」：跨源 iframe（file:// 外壳 × http 工作台）里
  // showDirectoryPicker 会被 Chrome 以 "Cross origin sub frames aren't allowed to show a
  // file picker" 拒绝，扩展拿不到路径。这里用主进程的原生对话框兜底，返回绝对路径。
  if (url.pathname === '/pick-folder' && req.method === 'POST') {
    try {
      const { dialog, BrowserWindow } = require('electron');
      const wins = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed());
      const win = wins.find((w) => w.isVisible()) || wins[0] || null;
      const opts = { title: '选择文件夹', properties: ['openDirectory', 'createDirectory'] };
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      return writeJson(res, 200, { ok: true, path: r.canceled ? '' : (r.filePaths[0] || '') });
    } catch (e) {
      return writeJson(res, 500, { ok: false, reason: String((e && e.message) || e) });
    }
  }

  // 技术手册（2026-12-12）：AI 窗口的 datasheet 技能通过这里调用主进程的下载管线
  // （立创/厂商双通道要隐藏 Chromium，引擎侧没有 Electron，只能在主进程跑）。
  // body: { ref, part, url?, query?, hwRoot? }；下载到 <hwRoot>/EProjectData/Datasheets/。
  if (url.pathname === '/datasheet' && req.method === 'POST') {
    try {
      const body = (await readBody(req)) || {};
      const root = resolveHwRoot(body.hwRoot);
      if (!root) return writeJson(res, 400, { ok: false, reason: 'no-hw-root' });
      const parse = require('./ai/parse');
      const rec = require('./debug/records');
      try { rec.migrateLegacyLayout(root); } catch { /* ignore */ }
      const aiDir = parse.aiDir(root);
      fs.mkdirSync(path.join(aiDir, 'Manuals'), { recursive: true });
      const common = { ref: body.ref || '', part: body.part || '', url: body.url || '', query: body.query || '', dir: aiDir, deadline: Date.now() + 180000 };
      const r = body.url
        ? await parse.findDatasheet(common)
        : await parse.findDatasheetRace(common);
      let saved = '';
      if (r && r.status === 'downloaded' && r.file) {
        const src = path.join(aiDir, 'Manuals', r.file);
        const outDir = path.join(root, rec.ROOT_NAME, 'Datasheets');
        fs.mkdirSync(outDir, { recursive: true });
        const dst = path.join(outDir, r.file);
        try { fs.copyFileSync(src, dst); saved = dst; } catch { saved = src; }
      }
      return writeJson(res, 200, {
        ok: !!(r && r.status === 'downloaded'),
        ...r,
        dir: path.join(root, rec.ROOT_NAME, 'Datasheets'),
        saved,
      });
    } catch (e) {
      return writeJson(res, 500, { ok: false, reason: String((e && e.message) || e) });
    }
  }

  return writeJson(res, 404, { ok: false, reason: 'not-found' });
}

/** /datasheet 未给 hwRoot 时，用上次打开项目的第一个硬件工程目录兜底。 */
function resolveHwRoot(input) {
  const p = String(input || '').trim();
  if (p && fs.existsSync(p)) return p;
  try {
    const store = require('./store');
    const settings = (store.getSettings && store.getSettings()) || {};
    const id = settings.lastProjectId || '';
    const proj = id && store.getProject ? store.getProject(id) : null;
    const hw = proj && Array.isArray(proj.hardware)
      ? proj.hardware.find((h) => h && h.rootDir && fs.existsSync(h.rootDir))
      : null;
    return (hw && hw.rootDir) || '';
  } catch {
    return '';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeServer() {
  const srv = http.createServer((req, res) => {
    handleRequest(req, res).catch((e) => {
      try {
        writeJson(res, 500, { ok: false, reason: String((e && e.message) || e) });
      } catch {
        /* ignore */
      }
    });
  });
  srv.on('clientError', (_e, sock) => {
    try {
      sock.destroy();
    } catch {
      /* ignore */
    }
  });
  return srv;
}

/** 起桥 + 写端口文件。返回 { ok, port, reason }。 */
async function start(opts = {}) {
  if (opts.profileDir) profileDir = String(opts.profileDir);
  if (server) return { ok: true, port, already: true };
  const preferred = Number(opts.port) || PORT_START;
  for (let p = preferred; p < preferred + PORT_TRIES; p++) {
    // 首选端口上多试几次：上一次运行的 socket 可能还在 TIME_WAIT / 旧实例正在退出。
    // 抢不到就退到下一个端口 —— 扩展读的是端口文件，退化没问题，前提是文件写对。
    const attempts = p === preferred ? 3 : 1;
    let srv = null;
    let ok = false;
    for (let i = 0; i < attempts && !ok; i++) {
      srv = makeServer();
      // eslint-disable-next-line no-await-in-loop
      ok = await listenOnce(srv, p);
      if (!ok) {
        try {
          srv.close();
        } catch {
          /* ignore */
        }
        // eslint-disable-next-line no-await-in-loop
        await sleep(150);
      }
    }
    if (!ok) continue;
    server = srv;
    port = p;
    token = String(opts.token || crypto.randomBytes(16).toString('hex'));
    writePortFile();
    log(`listening on 127.0.0.1:${port}`);
    return { ok: true, port, token };
  }
  lastError = `no free port in ${preferred}..${preferred + PORT_TRIES - 1}`;
  return { ok: false, reason: lastError };
}

function portFilePath() {
  return profileDir ? path.join(profileDir, PORT_FILE) : '';
}

function writePortFile() {
  const file = portFilePath();
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ port, token, version: EXT_VERSION, pid: process.pid, at: new Date().toISOString() }, null, 2),
      'utf8'
    );
    return true;
  } catch {
    return false;
  }
}

function stop() {
  for (const s of Array.from(streams)) {
    try {
      s.res.end();
    } catch {
      /* ignore */
    }
  }
  streams.clear();
  for (const [, entry] of pending) {
    clearTimeout(entry.timer);
    try {
      entry.resolve({ ok: false, reason: 'bridge-stopped' });
    } catch {
      /* ignore */
    }
  }
  pending.clear();
  if (server) {
    try {
      server.close();
    } catch {
      /* ignore */
    }
  }
  server = null;
  port = 0;
  token = '';
  // 故意**不删**端口文件：工作台扩展宿主是 code-server 的子进程，可能比外壳活得久
  // （stop() 只杀到直接子进程）。若此刻删掉文件，旧扩展就会退回 env 里的陈旧端口 →
  // 无限 ECONNREFUSED（2026-09-24 实测）。文件留旧值无害：扩展按时间戳判断新旧，
  // 且连不上会自己退回 env 兜底；新实例启动会立刻覆盖。
  return { ok: true };
}

/**
 * 扩展是否**当前在线**（有活动的事件流）。
 * 注意：不能把「最近见过」也算 ready —— 工作台重启后扩展会掉线再重连，
 * 那时若误判为在线，一条命令会卡到超时才退兜底。
 */
function isReady() {
  return Boolean(server) && streams.size > 0;
}

/** 最近有扩展活动（含刚断线）——只用于「等重连」和状态显示。 */
function isRecent() {
  return Boolean(server) && Date.now() - lastSeenAt < RECENT_MS;
}

function readyWaiters() {
  if (!readyWaiters.list) readyWaiters.list = [];
  return readyWaiters.list;
}

/**
 * 等扩展连上（宿主刚重启时最有用）。
 * 若刚刚还有扩展活动（isRecent），说明它在重连路上 → 按 timeoutMs 等；
 * 否则说明扩展根本没装/没激活 → 立刻返回 false，让上层及早走兜底。
 */
function waitReady(timeoutMs = 3000) {
  if (isReady()) return Promise.resolve(true);
  if (!isRecent()) return Promise.resolve(false);
  return new Promise((resolve) => {
    const list = readyWaiters();
    let entry = null;
    const done = (v) => {
      const i = list.indexOf(entry);
      if (i >= 0) list.splice(i, 1);
      if (entry) clearTimeout(entry.timer);
      resolve(v);
    };
    entry = {
      done,
      timer: setTimeout(() => done(false), Math.max(0, timeoutMs)),
    };
    list.push(entry);
  });
}

/** 事件流连上时叫醒等待者（由 handleEvents 调用）。 */
/** 扩展报来的一份工作台状态 → 归一化后存下并通知外壳。 */
function applyWorkbenchState(src) {
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  extState = {
    activeFile: String(src.file || ''),
    line: num(src.line, 0),
    col: num(src.col, 0),
    indent: num(src.indent, 0),
    insertSpaces: src.insertSpaces !== false,
    eol: String(src.eol || ''),
    encoding: String(src.encoding || ''),
    languageId: String(src.languageId || ''),
    version: String(src.version || extState.version || ''),
    at: Date.now(),
  };
  notifyState();
}

/** 注册状态监听（主进程用，把状态推到渲染端）。传 null 解除。 */
function onState(cb) {
  stateListener = typeof cb === 'function' ? cb : null;
}

function notifyState() {
  try {
    if (stateListener) stateListener({ ok: Boolean(server), port, workbench: { ...extState } });
  } catch {
    /* 监听方自己出错不该影响桥 */
  }
}

function notifyReady() {
  for (const w of readyWaiters().slice()) w.done(true);
}

function status() {
  return {
    ok: Boolean(server),
    port,
    ready: isReady(),
    recent: isRecent(),
    streams: streams.size,
    // 工作台侧回报的状态（当前活动文件/光标）—— 与「内置扩展清单 ext」区分开命名
    workbench: extState.activeFile ? { ...extState } : null,
    lastSeenAgoMs: lastSeenAt ? Date.now() - lastSeenAt : -1,
    error: lastError || '',
  };
}

function normFile(p) {
  try {
    return path.resolve(String(p || '')).replace(/\//g, '\\').toLowerCase();
  } catch {
    return String(p || '').toLowerCase();
  }
}

/**
 * 让工作台打开文件 → 跳到 line/col → 选中 [col, col+len) 这段文本。
 * 事件带 seq；若扩展在断流窗口里漏收了（心跳 ack 出现空洞），桥会立刻重发同一 id，
 * 扩展对同一 id 只执行一次（重发不会开出两个标签）。
 * @returns {Promise<{ok:boolean, reason?:string, opened?:boolean, selected?:object|null, lineCount?:number}>}
 */
async function openInWorkbench(opts = {}) {
  const file = String(opts.file || '');
  if (!file) return { ok: false, reason: 'no-file' };
  if (!server) return { ok: false, reason: 'bridge-not-started' };
  if (!fs.existsSync(file)) return { ok: false, reason: 'file-missing' };
  if (streams.size === 0) return { ok: false, reason: 'extension-offline' };

  const id = crypto.randomBytes(8).toString('hex');
  const line = Math.max(0, (Number(opts.line) || 1) - 1); // 1 基 → 0 基
  const col = Math.max(0, (Number(opts.col) || 1) - 1);
  const len = Math.max(0, Number(opts.len) || 0);
  const timeoutMs = Math.max(2000, Number(opts.timeoutMs) || OPEN_TIMEOUT_MS);

  const build = () => ({
    type: 'open',
    id,
    file,
    uri: fileToUri(file),
    line,
    col,
    len,
    query: String(opts.query || ''),
    at: Date.now(),
  });

  const waitForResult = () =>
    new Promise((resolve) => {
      const entry = {
        id,
        resolve,
        timer: setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            // 超时后不再重发这条 id 的事件（否则会在打开下一个文件时突然弹出来）
            for (const [seq, rec] of sentEvents) if (rec.ev && rec.ev.id === id) sentEvents.delete(seq);
            resolve({ ok: false, reason: 'timeout' });
          }
        }, timeoutMs),
      };
      pending.set(id, entry);
    });

  const { sent } = dispatch(build());
  if (!sent) return { ok: false, reason: 'extension-offline' };
  const r = await waitForResult();
  // 扩展答了但没成功（如 open-failed）时，把它的原因记下来 —— 否则上层只看到 timeout，
  // 排查时完全没有线索（2026-09-24 实测教训）。
  if (r && !r.ok && r.reason) log(`open failed: ${r.reason}${r.message ? ' :: ' + r.message : ''}`);
  return r;
}

/** 最近一次扩展回报的工作台状态（含当前活动文件），可选要求「新鲜」。 */
function getState(maxAgeMs = 0) {
  const fresh = !maxAgeMs || Date.now() - extState.at <= maxAgeMs;
  return {
    ready: isReady(),
    port,
    activeFile: fresh ? extState.activeFile : '',
    line: fresh ? extState.line : 0,
    col: fresh ? extState.col : 0,
    indent: fresh ? extState.indent : 0,
    insertSpaces: extState.insertSpaces,
    eol: fresh ? extState.eol : '',
    encoding: fresh ? extState.encoding : '',
    languageId: fresh ? extState.languageId : '',
    ageMs: extState.at ? Date.now() - extState.at : -1,
  };
}
/** Windows 路径 → file URI（%编码，交给 pathToFileURL 避免手写漏编码）。 */
function fileToUri(p) {
  try {
    return require('url').pathToFileURL(path.resolve(p)).href;
  } catch {
    return '';
  }
}

module.exports = {
  start,
  stop,
  isReady,
  isRecent,
  waitReady,
  notifyReady,
  status,
  openInWorkbench,
  getState,
  onState,
  fileToUri,
  normFile,
  EXT_VERSION,
  PORT_FILE,
  get port() {
    return port;
  },
  get token() {
    return token;
  },
};
