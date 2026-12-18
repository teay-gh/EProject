'use strict';

/**
 * EProject V5.3 — 侧栏 AI Agent 的引擎托管（MiMoCode）。
 *
 * 引擎来自仓库内 `Mimo-Code/` 的 MiMoCode v0.1.18 源码（bun monorepo，包目录 `packages/cli`），
 * 用便携 bun 直接跑 TypeScript 源码（`bun run --conditions=browser src/index.ts serve`），
 * 不编译、也不依赖编译好的 exe。
 *
 * 与 lib/vscodium.js 同一套生命周期手法：pickPort → spawn → waitForHttp → ping → stop(杀进程树)。
 * 渲染层是 file:// 页面，Origin: null 不在 MiMoCode 的 CORS 白名单里，
 * 所以聊天请求一律经主进程代理（本模块的 api()），渲染层只拿 IPC 结果。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const mimoPatches = require('./mimoPatches');

const ROOT = path.join(__dirname, '..'); // 应用根（打包后 = resources/app）
const REPO = path.join(ROOT, '..');
/* 引擎目录：仓库内的 `Mimo-Code/`（MiMoCode v0.1.18 源码；旧 `MimoC/` 已弃用）。
   从上级仓库迁出到独立仓库后，ROOT 的上一级不再是工程仓库 —— 只按 REPO 找会找不到引擎。 */
const MIMO_DIRS = [path.join(ROOT, 'Mimo-Code'), path.join(REPO, 'Mimo-Code')];
const MIMO_DIR = MIMO_DIRS.find((d) => { try { return fs.existsSync(d); } catch { return false; } }) || MIMO_DIRS[0];
const MIMO_SRC = MIMO_DIR;
const MIMO_PKG = path.join(MIMO_SRC, 'packages', 'cli');
const BUNDLED_BUN = path.join(MIMO_DIR, 'tools', 'bun-windows-x64', 'bun.exe');
const PRISTINE_BACKUP = path.join(MIMO_DIR, '_backup-pristine'); // 兼容旧信息字段；v0.1.18 起上游基准确认为 tag v0.1.18

/**
 * 内置 agent 的专属数据根目录（`%USERPROFILE%\.eproject-mimocode`）。
 *
 * 隔离靠的是 `MIMOCODE_HOME` 指向它（config/data/state/cache 四根目录全搬到它下面）
 * 加 `ENGINE_ISOLATION_ENV` 那几个开关，**跟目录名叫什么无关**；这个名字只是
 * 「一眼看出是 EProject 的东西」。与用户本机那套（`~/.mimocode` 安装、
 * `~/.local/share/mimocode` 库、`~/.config/mimocode` 配置）互不重叠。
 * 中途一度改名为 `.eproagent`（2026-09-25），用户确认原名同样是隔离的，已改回；
 * 若磁盘上还留着 `.eproagent` 目录，启动时会自动搬迁到本名字（见 migrateLegacyHome）。
 */
const BUILTIN_HOME_DIR = '.eproject-mimocode';
const LEGACY_HOME_DIRS = ['.eproagent'];

/** 内置技能（随 EProject 发版）：启动时同步进 agent 的技能根。 */
const SKILLS_SRC = path.join(ROOT, 'skills');

// 引擎自己的端口段。**必须和 code-server 的 8787 起那段分开**：2026-10-11 用户报
// 「状态球刚打开软件会先变绿再变回加载」——根因就是两边都在 8790 起往上找空端口：
// 内嵌 VSCodium（`lib/vscodium.js`，`pickPort(8787)`）先占住 8790/8791…，引擎随后选到同一个
// 号、绑不上就退出；而 `waitForHttp` 只要**收到任何 HTTP 应答**就判就绪（code-server 对
// `/config/providers` 回 404 也算）→ 界面先变绿、再掉回加载、看门狗换号重起才真绿。
const DEFAULT_PORT = 8890;
// 从 TS 源码冷启动：实测引擎进程启动后 ~72s 才打出第一行日志（开始打开数据库），
// 真正开始应答 ≈74s；机器一忙（比如同时开两个实例）就会顶破 120s，用户会看到「引擎启动超时」。
// 给到 300s，并在等待期间照旧每 150ms 探一次，一起来就立刻判定就绪。
const READY_TIMEOUT_MS = 300000;

let child = null;
let lastStopPid = 0;
let port = 0;
let baseUrl = '';
let engineInfo = null;
let workspace = ''; // 引擎会话默认工作目录
let lastError = '';
let starting = null;
let skillsInfo = { synced: 0, names: [] }; // 本次启动同步进 agent 技能根的内置技能
let eventsReq = null;
let eventsBuf = '';
/** 2026-12-10：优先订全局事件（所有项目目录的会话事件都收得到）；旧引擎没有该路由时退回 instance 流。 */
let eventUseGlobal = true;
/**
 * 每次启动随机生成的服务密码。两个作用：
 *  1) 打开 InstanceMiddleware 的「用户自管密码」分支 —— 只有这时引擎才允许
 *     `?directory=` 指向 cwd 之外的目录（引擎源码里写明 desktop 就是这么用的），
 *     否则会话目录被钉死在引擎 cwd（= Mimo-Code 源码目录）里，改不了用户的工程。
 *  2) 给 127.0.0.1 上的引擎加一道口令（Basic auth），本进程之外的进程连不上。
 * 密码只在主进程内存里，渲染层永远拿不到，也不写盘。
 */
let serverPassword = '';
const SERVER_USER = 'mimocode';

function authHeader() {
  if (!serverPassword) return null;
  return `Basic ${Buffer.from(`${SERVER_USER}:${serverPassword}`).toString('base64')}`;
}

// 引擎输出的滚动日志（设置页/侧栏可读）
const LOG_MAX = 400;
const logLines = [];
let stateListeners = [];
let eventListeners = [];
let logListeners = [];

/* ------------------------------------------------------------------ 小工具 */

function whichSync(cmd) {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout) {
      return (
        r.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean) || ''
      );
    }
  } catch {
    /* ignore */
  }
  return '';
}

function firstExisting(list) {
  for (const p of list) {
    if (p && fs.existsSync(p)) return p;
  }
  return '';
}

function log(line) {
  const text = String(line == null ? '' : line).replace(/\r$/, '');
  if (!text.trim()) return;
  const row = `${new Date().toISOString().slice(11, 19)} ${text}`;
  logLines.push(row);
  if (logLines.length > LOG_MAX) logLines.splice(0, logLines.length - LOG_MAX);
  for (const cb of logListeners) {
    try {
      cb(row);
    } catch {
      /* ignore */
    }
  }
}

function store() {
  try {
    return require('./store');
  } catch {
    return null;
  }
}

function settings() {
  try {
    return (store() && store().getSettings()) || {};
  } catch {
    return {};
  }
}

/** 引擎数据根：默认完全隔离（不动用户 CLI/Desktop 的库与配置）。 */
function mimoHome() {
  const s = settings();
  const raw = String(s.mimoHome || '').trim();
  if (raw === 'user' || raw === 'share') return '';
  if (raw) return path.resolve(raw);
  return path.join(os.homedir(), BUILTIN_HOME_DIR);
}

/**
 * 是否已有可用的模型凭据：只看隔离目录自己的 `data/auth.json`。
 * **绝不**从用户本机（`~/.local/share/mimocode`）复制 —— 内置 agent 必须独立登录，
 * 凭据只能由用户在「AI 设置 → API」里自己填（见 IPC `mimo:set-auth`）。
 */
function hasAuth(home) {
  if (!home) return false;
  try {
    const raw = fs.readFileSync(path.join(home, 'data', 'auth.json'), 'utf8');
    const obj = JSON.parse(raw);
    return Boolean(obj && Object.keys(obj).length);
  } catch {
    return false;
  }
}

/** 旧数据目录名（曾用名）→ 当前名字的一次性搬迁。 */
function migrateLegacyHome(home) {
  if (fs.existsSync(home)) return '';
  for (const name of LEGACY_HOME_DIRS) {
    const old = path.join(os.homedir(), name);
    if (!fs.existsSync(old)) continue;
    try {
      fs.renameSync(old, home);
      log(`旧数据目录已搬迁：${old} → ${home}（会话/设置/凭据都带过来了）`);
      return old;
    } catch (err) {
      log(`旧数据目录搬迁失败，将新建隔离目录：${err.message || err}`);
      return '';
    }
  }
  return '';
}

function ensureIsolatedHome(home) {
  if (!home) return { ok: true, copied: false };
  const movedFrom = migrateLegacyHome(home);
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  // 不再复制用户本机的凭据（用户 2026-09-26 明确要求：内置 agent 必须自己登录才能用）。
  // auth.json 只由「AI 设置 → API」写入，没填就是未登录，引擎如实报 401。
  return { ok: true, copied: false, movedFrom, authed: hasAuth(home) };
}

/* ------------------------------------------------- 内置技能（随 EProject 发版） */

/** 目录树是否与另一份一致（相对路径 + 大小 + mtime，够便宜也够准）。 */
function sameTree(a, b) {
  const walk = (dir, base, out) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = base ? `${base}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, rel, out);
      else {
        const st = fs.statSync(full);
        out.push(`${rel}:${st.size}:${Math.round(st.mtimeMs)}`);
      }
    }
    return out;
  };
  try {
    return walk(a, '', []).join('|') === walk(b, '', []).join('|');
  } catch {
    return false;
  }
}

/**
 * 把仓库 `skills/` 下的技能同步进 agent 的技能根
 * （`<MIMOCODE_HOME>/config/skills/`；引擎配置目录按 `{skill,skills}/**\/SKILL.md` 扫描，
 * 是「开箱自带技能」的落点）。内容有变才覆盖，避免每次启动都动盘。
 */
function syncBundledSkills(home) {
  if (!home || !fs.existsSync(SKILLS_SRC)) return { synced: 0, names: [] };
  const destRoot = path.join(home, 'config', 'skills');
  const names = [];
  try {
    fs.mkdirSync(destRoot, { recursive: true });
    for (const name of fs.readdirSync(SKILLS_SRC)) {
      const src = path.join(SKILLS_SRC, name);
      if (!fs.statSync(src).isDirectory()) continue;
      if (!fs.existsSync(path.join(src, 'SKILL.md'))) continue;
      const dest = path.join(destRoot, name);
      if (sameTree(src, dest)) {
        names.push(name);
        continue;
      }
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(src, dest, { recursive: true });
      names.push(name);
      log(`已安装内置技能：${name} → ${dest}`);
    }
    if (names.length) log(`内置技能就位（${names.length}）：${names.join(', ')}`);
  } catch (err) {
    log(`内置技能同步失败：${err.message || err}`);
  }
  return { synced: names.length, names };
}

/* ------------------------------------------------------- 引擎（源码 / exe）解析 */

/**
 * 解析引擎：固定用仓库内 `Mimo-Code/`（v0.1.18）的 TypeScript 源码 + bun 直接运行，不编译。
 * - 源码模式：bun 跑 `packages/cli/src/index.ts`（改了源码重启即生效，无需构建）
 * - 只保留 `EPROJECT_MIMO_ENGINE` 显式指定的兜底，不再自动回退旧 MimoC/bin 或 ~/.mimocode 的 exe
 */
function resolveEngine() {
  const envBin = String(process.env.EPROJECT_MIMO_ENGINE || '').trim();
  if (envBin && fs.existsSync(envBin)) {
    return { kind: 'binary', bin: envBin, cwd: path.dirname(envBin), source: 'env' };
  }

  const entry = path.join(MIMO_PKG, 'src', 'index.ts');
  const modules = path.join(MIMO_SRC, 'node_modules');
  const bun =
    firstExisting([String(process.env.EPROJECT_MIMO_BUN || '').trim(), BUNDLED_BUN]) || whichSync('bun');
  if (!bun) {
    return {
      kind: 'none',
      error: `找不到 bun：请把便携 bun 放到 ${BUNDLED_BUN}，或全局安装 bun / 设 EPROJECT_MIMO_BUN`,
    };
  }
  if (!fs.existsSync(entry)) {
    return { kind: 'none', error: `找不到 MiMo-Code 源码入口：${entry}` };
  }
  if (!fs.existsSync(modules)) {
    return {
      kind: 'source-unprepared',
      bun,
      entry,
      cwd: MIMO_PKG,
      src: MIMO_SRC,
      source: 'mimo-code-source',
      error: `源码依赖未安装（缺 ${modules}）：在 ${MIMO_SRC} 执行 bun ci --ignore-scripts（不要编译）`,
    };
  }
  return { kind: 'source', bun, entry, cwd: MIMO_PKG, src: MIMO_SRC, source: 'mimo-code-source' };
}

function engineDescription() {
  const e = engineInfo || resolveEngine();
  if (e.kind === 'source') return `源码 ${path.relative(REPO, e.entry)} · bun ${e.bun}`;
  if (e.kind === 'source-unprepared') return `源码（依赖未装）· bun ${e.bun}`;
  if (e.kind === 'binary') return `可执行文件 ${e.bin}`;
  return '未找到引擎';
}

/* --------------------------------------------------------------- HTTP 客户端 */

/* 端口是否真的空闲。
 * **必须用 exclusive: true**：Windows 上不加这个，bind 走 SO_REUSEADDR，本机已有监听时
 * 会**假报空闲** —— 实测 2026-09-27：pickPort 返回 8799（早被一个孤儿进程占着）→ 引擎
 * “引擎就绪”7 秒后报 `Failed to start server on port 8799`、exit code=1 → 界面永远停在
 * 「AI 引擎正在启动」。exclusive 在 Windows 上走 SO_EXCLUSIVEADDRUSE，占用时直接 EADDRINUSE。 */
/** 光靠 bind 判「端口空闲」在 Windows 上会骗人：别人用 SO_REUSEADDR 占着的端口，
 *  自己再 bind 往往也能成功（2026-10-11 实测就是这么选到 code-server 正占着的号的）。
 *  先做一次真实连接探测，连上 = 有人在听 = 不能用。 */
function portAnswers(p, timeoutMs = 700) {
  return new Promise((resolve) => {
    const probe = net.connect({ port: p, host: '127.0.0.1' });
    let done = false;
    const finish = (answers) => {
      if (done) return;
      done = true;
      try { probe.destroy(); } catch (e) { /* ignore */ }
      resolve(answers);
    };
    probe.setTimeout(timeoutMs, () => finish(false)); // 超时视为没人听（bind 那一步还会兜底）
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
  });
}

function bindFree(p) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen({ port: p, host: '127.0.0.1', exclusive: true });
  });
}

async function isPortFree(p) {
  if (await portAnswers(p)) return false; // 有东西在应答（code-server / 上次残留的引擎…）
  return bindFree(p);
}

async function pickPort(preferred = DEFAULT_PORT) {
  for (let p = preferred; p < preferred + 20; p++) {
    if (await isPortFree(p)) return p;
  }
  return preferred + 50;
}

/** 等到目标 URL 有「像我们引擎」的应答。`shouldAbort` 让我们自己的子进程一退出就立刻放弃，
 *  否则要白等到 300s 超时（换端口重试时这一步很关键）。 */
function waitForHttp(url, timeoutMs = READY_TIMEOUT_MS, shouldAbort) {
  const started = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        // **只认引擎的应答**：引擎对 /config/providers 要么 200（已带鉴权）要么 401/403（要鉴权）。
        // 404 等其它状态码说明这端口上是别的东西（实测：内嵌 code-server 就回 404）→ 继续等，
        // 不能算就绪。2026-10-11 用户看到的「先变绿再变回加载」就是这里把 404 当成了就绪。
        if (res.statusCode === 401 || res.statusCode === 403 || (res.statusCode >= 200 && res.statusCode < 300)) resolve(true);
        else again();
      });
      req.setTimeout(3000, () => {
        req.destroy();
        again();
      });
      req.on('error', again);
    };
    const again = () => {
      if (shouldAbort && shouldAbort()) return resolve(false);
      if (Date.now() - started >= timeoutMs) return resolve(false);
      // 150ms 一探（原 400ms）：实测引擎 09:58:46 就在 listening，400ms 那一版到 09:58:47 才判就绪。
      setTimeout(attempt, 150);
    };
    attempt();
  });
}

function request(method, urlPath, body, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!baseUrl) return reject(new Error('引擎未启动'));
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const url = new URL(urlPath, baseUrl);
    const auth = authHeader();
    const req = http.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(auth ? { authorization: auth } : {}),
          ...(payload ? { 'content-length': payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          if (res.statusCode >= 400) {
            const msg =
              (json && (json.error || json.message || json.data?.message)) || text.slice(0, 400) || `HTTP ${res.statusCode}`;
            const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
            err.status = res.statusCode;
            err.body = json || text;
            return reject(err);
          }
          resolve(json !== null ? json : text);
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const api = {
  get: (p, t) => request('GET', p, undefined, t),
  post: (p, b, t) => request('POST', p, b === undefined ? {} : b, t),
  patch: (p, b, t) => request('PATCH', p, b === undefined ? {} : b, t),
  del: (p, t) => request('DELETE', p, undefined, t),
};

/**
 * 引擎的 `?directory=` **必须是本机原生形式**（Windows = 反斜杠）。
 * 实测（MiMoCode 0.1.15/0.1.18 源码）：用正斜杠查询 `GET /session?directory=D:/a/b` 返回 0 条，
 * 换成 `D:\a\b` 才返回该项目真实会话（新建会话时引擎会把正斜杠规范化后入库，
 * 于是「能建会话但列不出来」——侧栏会话列表会莫名其妙是空的）。
 * EProject 台账里的路径普遍是正斜杠，所以这里统一转一次。
 */
function nativeDir(p) {
  if (!p) return '';
  try {
    return path.resolve(p);
  } catch {
    return p;
  }
}

/** 带 directory 查询串的路径（会话要落在项目目录上，agent 才有正确的 cwd）。 */
function withDir(p, dir) {
  const d = nativeDir(dir || workspace);
  if (!d) return p;
  return `${p}${p.includes('?') ? '&' : '?'}directory=${encodeURIComponent(d)}`;
}

/* ----------------------------------------------------------------- 事件流 SSE */

function stopEventStream() {
  if (eventsReq) {
    try {
      eventsReq.destroy();
    } catch {
      /* ignore */
    }
    eventsReq = null;
  }
  eventsBuf = '';
}

function emitEvent(evt) {
  for (const cb of eventListeners) {
    try {
      cb(evt);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 订阅事件流。
 *
 * 2026-12-10（用户：切换项目后旧对话不能停）：改订引擎的**全局** `/global/event`。
 * 原来的 `/event?directory=<当前工作区>` 是按 instance 广播的 —— 切到另一个项目后，
 * 旧项目里还在跑的会话事件收不到；新项目里新建的会话事件也收不到（连接还绑在旧目录）。
 * `/global/event` 每条事件都带 `directory`，一次连接就能同时收到所有项目的会话事件。
 * 旧引擎没有该路由时自动退回原来的 instance 流（带 directory 查询串）。
 */
function startEventStream() {
  stopEventStream();
  if (!baseUrl) return;
  const url = new URL('/event', baseUrl);
  const dir = nativeDir(workspace);
  const useGlobal = eventUseGlobal;
  const reqPath = useGlobal ? '/global/event' : `/event${dir ? `?directory=${encodeURIComponent(dir)}` : ''}`;
  const auth = authHeader();
  const req = http.request(
    {
      method: 'GET',
      hostname: url.hostname,
      port: url.port,
      path: reqPath,
      headers: { accept: 'text/event-stream', ...(auth ? { authorization: auth } : {}) },
    },
    (res) => {
      // 全局事件路由不存在（旧引擎）→ 退回 instance 流并重连
      if (res.statusCode && res.statusCode !== 200) {
        res.resume();
        if (useGlobal) eventUseGlobal = false;
        if (child) setTimeout(() => startEventStream(), 1200);
        return;
      }
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        eventsBuf += chunk;
        let idx;
        while ((idx = eventsBuf.indexOf('\n')) >= 0) {
          const line = eventsBuf.slice(0, idx).replace(/\r$/, '');
          eventsBuf = eventsBuf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          let payload = null;
          try {
            payload = JSON.parse(raw);
          } catch {
            continue;
          }
          // 全局事件 = { directory, project, workspace, payload:{type,properties} }
          // 统一压回渲染层认识的 { type, properties, directory }
          if (payload && payload.payload && typeof payload.payload === 'object') {
            emitEvent({ ...payload.payload, directory: payload.directory || '' });
          } else if (payload && typeof payload === 'object') {
            emitEvent({ ...payload, directory: payload.directory || dir || '' });
          }
        }
      });
      res.on('end', () => {
        if (child) setTimeout(() => startEventStream(), 1500);
      });
    }
  );
  req.on('error', () => {
    if (child) setTimeout(() => startEventStream(), 2000);
  });
  req.end();
  eventsReq = req;
}

/* ------------------------------------------------------------------- 生命周期 */

function emitState() {
  const st = status();
  for (const cb of stateListeners) {
    try {
      cb(st);
    } catch {
      /* ignore */
    }
  }
}

function status() {
  return {
    ok: !!child,
    running: !!child,
    starting: !!starting,
    port,
    baseUrl,
    workspace,
    home: mimoHome() || '(用户默认 profile)',
    // 「开箱自带」的技能：随 EProject 发版、启动时同步进 agent 技能根
    skills: skillsInfo.names.slice(),
    engine: engineInfo
      ? { kind: engineInfo.kind, source: engineInfo.source, description: engineDescription() }
      : null,
    error: lastError,
    log: logLines.slice(-120),
  };
}

async function buildSpawnArgs(engine, portNum) {
  const netArgs = ['serve', `--hostname=127.0.0.1`, `--port=${portNum}`];
  if (engine.kind === 'source') {
    return { cmd: engine.bun, args: ['run', '--conditions=browser', engine.entry, ...netArgs] };
  }
  return { cmd: engine.bin, args: netArgs };
}

const ENGINE_ISOLATION_ENV = {
  // ── 与本机 MiMoCode / Claude Code 的硬隔离（内置 agent 只认自己的数据根目录）──
  MIMOCODE_DISABLE_CLAUDE_CODE: '1', // 不继承 ~/.claude 的 CLAUDE.md / 规则文件
  MIMOCODE_DISABLE_CLAUDE_CODE_MCP: '1', // 不合并 ~/.claude.json 里的 MCP server
  MIMOCODE_DISABLE_CLAUDE_CODE_COMMANDS: '1', // 不加载 ~/.claude/commands 斜杠命令
  MIMOCODE_DISABLE_AGENTS_SKILLS: '1', // 不扫 ~/.agents 的技能（技能由 EProject 自己发）
  MIMOCODE_DISABLE_PROVIDER_ENV: '1', // 不读环境变量里的第三方 provider 密钥
};

function engineEnv(home) {
  const env = { ...process.env };
  env.MIMOCODE_DISABLE_AUTOUPDATE = '1'; // 别去替换用户 PATH 上的 exe，也别挂在交互询问上
  // 2026-12-16 隐私：关闭 MiMoCode 上游默认开启的用量分析上报（tracking.miui.com），
  // 并清掉可能从宿主机环境继承的 OTEL 导出配置；EProject 不发送遥测。
  env.MIMOCODE_ENABLE_ANALYSIS = '0';
  delete env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete env.OTEL_EXPORTER_OTLP_HEADERS;
  if (home) env.MIMOCODE_HOME = home; // 四根目录整体隔离
  // 用户 shell 里可能设过这些；不清掉的话等于把本机那份 MiMoCode 又接回来了
  delete env.MIMOCODE_CONFIG_DIR;
  delete env.MIMOCODE_DB;
  for (const [k, v] of Object.entries(ENGINE_ISOLATION_ENV)) env[k] = v;
  serverPassword = crypto.randomBytes(18).toString('hex');
  env.MIMOCODE_SERVER_PASSWORD = serverPassword; // 同时打开「目录不限于 cwd」这一分支
  // 侧栏 agent 的默认权限：项目内放开，避免每条命令都弹窗
  env.MIMOCODE_PERMISSION = env.MIMOCODE_PERMISSION || JSON.stringify({ bash: 'allow', edit: 'allow', webfetch: 'allow' });
  delete env.ELECTRON_RUN_AS_NODE;
  // ⭐ bun 的转译缓存默认不固定（实测：缓存目录为空时 HTTP 就绪 42.3s，同一份缓存热了 21.1s，
  //    而 %TEMP% 下根本看不到 bun-* → 系统一清理就退回「首次从源码启动较慢」）。
  //    固定到隔离 home 的 cache/ 里，只会在第一次（或源码被改过）慢一次。
  {
    const cacheDir = path.join(home || (env.MIMOCODE_HOME || ''), 'cache', 'bun-transpiler');
    try { fs.mkdirSync(cacheDir, { recursive: true }); } catch (e) { /* 建不出来就让 bun 自己选 */ }
    if (cacheDir) env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = cacheDir;
  }
  return env;
}

async function start(opts = {}) {
  if (child && !opts.force) {
    return { ok: true, already: true, ...status() };
  }
  if (starting) return starting;
  starting = (async () => {
    lastError = '';
    eventUseGlobal = true; // 新起的引擎重新试全局事件路由
    const engine = resolveEngine();
    engineInfo = engine;
    if (engine.kind === 'none' || engine.kind === 'source-unprepared') {
      lastError = engine.error || '引擎不可用';
      starting = null;
      emitState();
      return { ok: false, error: lastError, ...status() };
    }

    // 固定流程（2026-12-16）：源码引擎启动前校验上游固定版本 && EProject 两处补丁都在；
    // 缺补丁就拒绝启动，否则 MIMOCODE_HOME 隔离可能失效（还会读本机 ~/.mimocode）或旧配置顶挂引擎。
    if (engine.kind === 'source') {
      const pc = mimoPatches.checkMimoPatches({ root: MIMO_SRC });
      if (!pc.ok) {
        lastError = `Mimo-Code 补丁/版本校验失败：${pc.errors.join('；')}。请在 EProject 目录执行 npm run mimo:patch 后重试`;
        log(`[mimo-patch] ${lastError}`);
        starting = null;
        emitState();
        return { ok: false, error: lastError, ...status() };
      }
      log(`补丁校验通过：${pc.manifest.tag} @ ${String(pc.manifest.commit).slice(0, 12)} · ${pc.patches.map((x) => x.id).join(', ')}`);
    }

    workspace = nativeDir(opts.root && fs.existsSync(opts.root) ? opts.root : workspace || opts.root || os.homedir());
    const home = mimoHome();
    const cred = ensureIsolatedHome(home);
    if (!cred.ok) log(`凭据复制失败：${cred.error}`);
    skillsInfo = syncBundledSkills(home); // 内置技能（kicad-sch-pcb 等）就位后再起引擎

    // 起引擎。端口可能被别的东西（内嵌 code-server / 上次残留的引擎）抢着，
    // 于是出现「HTTP 已经有人应答 → 判就绪 → 自己的子进程却绑不上而退出」→ 界面假绿（用户 2026-10-11 报的现象）。
    // 这里最多试 3 个端口，并且把「就绪」判成：应答像引擎（200/401/403）**且**自己的子进程还活着。
    let ready = false;
    for (let attempt = 0; attempt < 3 && !ready; attempt++) {
      const portNum = await pickPort(attempt === 0 && opts.port ? opts.port : DEFAULT_PORT + attempt);
      const { cmd, args } = await buildSpawnArgs(engine, portNum);
      const env = engineEnv(home);

      log(`启动引擎：${cmd} ${args.join(' ')}`);
      log(`cwd=${engine.cwd}${home ? ` MIMOCODE_HOME=${home}` : ' （共享用户 profile）'}`);

      const c = spawn(cmd, args, {
        cwd: engine.cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = c;
      port = portNum;
      baseUrl = `http://127.0.0.1:${portNum}`;

      c.stdout.setEncoding('utf8');
      c.stderr.setEncoding('utf8');
      c.stdout.on('data', (d) => String(d).split(/\r?\n/).forEach((l) => log(`[out] ${l}`)));
      c.stderr.on('data', (d) => String(d).split(/\r?\n/).forEach((l) => log(`[err] ${l}`)));
      c.on('exit', (code) => {
        log(`引擎退出 code=${code}`);
        if (child === c) {
          child = null;
          baseUrl = '';
          port = 0;
        }
        stopEventStream();
        emitState();
      });

      const gone = () => c.exitCode !== null || c.signalCode !== null || !child || child !== c;
      ready = await waitForHttp(`${baseUrl}/config/providers`, READY_TIMEOUT_MS, gone);
      if (ready) {
        // 再过一小会儿确认它没在答完就死（端口被共享绑定/引擎内部再绑同一个号时会这样）。
        await new Promise((r) => setTimeout(r, 700));
        if (gone()) {
          log('就绪后子进程已退出（端口被别的进程占着？）→ 换端口重试');
          ready = false;
        }
      }
      if (!ready) {
        lastError = `引擎启动超时（${Math.round(READY_TIMEOUT_MS / 1000)}s 内没有应答）`;
        log(lastError);
        killTree(c.pid);
        if (child === c) {
          child = null;
          baseUrl = '';
          port = 0;
        }
      }
    }

    if (!ready) {
      starting = null;
      emitState();
      return { ok: false, error: lastError, ...status() };
    }

    lastError = ''; // 前两次端口失败后重试成功时，清掉遗留的「启动超时」文案
    startEventStream();
    log(`引擎就绪：${baseUrl}`);
    starting = null;
    emitState();
    return { ok: true, ...status() };
  })();
  try {
    return await starting;
  } finally {
    if (!child) starting = null;
  }
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      // serve 会 fork 子进程（server-proxy），只杀父进程会留下端口/库锁。
      // 2026-11-23：taskkill 一律异步发 —— 同步 spawnSync 在这台机器上会随机挂死，
      // 主进程冻在退出流程 → 关窗后僵尸实例 → 踩掉现役实例的工作台（软件区黑屏根因）。
      const k = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      });
      k.unref();
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    /* ignore */
  }
}

function stop() {
  stopEventStream();
  const pid = child && child.pid;
  if (pid) {
    lastStopPid = pid;
    log(`停止引擎 pid=${pid}`);
    killTree(pid);
  }
  child = null;
  baseUrl = '';
  port = 0;
  serverPassword = '';
  emitState();
  return { ok: true };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitPidGone(pid, timeoutMs = 6000) {
  if (!pid) return true;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { process.kill(pid, 0); } catch { return true; }
    await delay(60);
  }
  return false;
}

/** 退出前用：杀宿主进程树并等它真的退出，避免 EProject 关了对话还在后台跑。 */
async function stopAndWait(timeoutMs = 8000) {
  const pid = (child && child.pid) || lastStopPid;
  stop();
  if (!pid) return { ok: true };
  let gone = await waitPidGone(pid, timeoutMs);
  if (!gone && process.platform === 'win32') {
    try {
      const { execFile } = require('child_process');
      await new Promise((resolve) => {
        execFile('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, timeout: 5000 }, () => resolve());
      });
    } catch { /* ignore */ }
    gone = await waitPidGone(pid, 2000);
  } else if (!gone) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    gone = await waitPidGone(pid, 1500);
  }
  if (gone) lastStopPid = 0;
  return { ok: gone, pid };
}

async function restart(opts = {}) {
  stop();
  await new Promise((r) => setTimeout(r, 800));
  return start({ ...opts, force: true });
}

async function ping(timeoutMs = 2500) {
  if (!baseUrl) return false;
  try {
    await request('GET', '/config/providers', undefined, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------- 业务封装 */

/**
 * 模型排序：先按版本号**降序**（v2.6 排在 v2.5 前），同版本内按「基础 → flash → pro →
 * pro-ultraspeed」的固定次序，最后用 id 字典序兜底。
 *
 * 为什么要自己排：引擎 `/config/providers` 返回的是它内部 JSON 对象的**插入顺序**
 * （对象键序），既不是字母序也不是版本序 —— 照着列就会是
 * `v2.6-pro / v2.5 / v2.6-pro-ultraspeed / v2.5-pro / v2.6-flash / v2.5-pro-ultraspeed`
 * 这种把同版本拆散的样子（用户 2026-09-25 截图反馈）。排序放在这里，主进程/渲染层
 * 谁取都用同一份顺序。
 */
const MODEL_VARIANT_RANK = ['', 'flash', 'pro', 'pro-ultraspeed', 'ultraspeed'];

function modelSortKey(modelID) {
  const id = String(modelID || '');
  const m = id.match(/v?(\d+(?:\.\d+)*)/);
  const version = m ? m[1].split('.').map((n) => Number(n) || 0) : [];
  const suffix = m ? id.slice(m.index + m[0].length).replace(/^[-_.]+/, '') : id;
  const rank = MODEL_VARIANT_RANK.indexOf(suffix);
  return { version, rank: rank < 0 ? 50 : rank, suffix, id };
}

function compareModels(a, b) {
  const ka = modelSortKey(a.modelID);
  const kb = modelSortKey(b.modelID);
  const len = Math.max(ka.version.length, kb.version.length);
  for (let i = 0; i < len; i++) {
    const va = ka.version[i] || 0;
    const vb = kb.version[i] || 0;
    if (va !== vb) return vb - va; // 版本号大的在前
  }
  if (ka.rank !== kb.rank) return ka.rank - kb.rank;
  if (ka.suffix !== kb.suffix) return ka.suffix < kb.suffix ? -1 : 1;
  return ka.id < kb.id ? -1 : ka.id > kb.id ? 1 : 0;
}

async function providers() {
  const raw = await api.get('/config/providers', 60000);
  // 实测形状：{ providers: [{ id, name, models: { <modelID>: {...} } }], default: { <providerID>: <modelID> } }
  const list = raw?.providers || [];
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    const pid = p.id || p.providerID || p.name || '';
    const models = p.models && typeof p.models === 'object' ? Object.keys(p.models) : p.models || [];
    for (const m of models) out.push({ providerID: pid, modelID: typeof m === 'string' ? m : m.id || m.modelID });
  }
  out.sort(compareModels); // 引擎给的是 JSON 键序（同版本会被拆散），这里按版本分组
  let def = null;
  const d = raw?.default || raw?.defaults || null;
  if (d && typeof d === 'object') {
    const pid = Object.keys(d)[0];
    if (pid) def = { providerID: pid, modelID: d[pid] };
  }
  return { ok: true, models: out, default: def, raw };
}

/** 引擎默认模型（/config/providers 的 default 映射）——没选模型时用它。 */
/** 模型是否支持图像输入：读引擎 /config/providers 里 models[<id>].attachment。
 *  只有引擎明确写 false 才拦；字段缺失（老引擎不带）按支持处理，真发不了引擎会回报错误。 */
async function modelCapabilities(payload = {}) {
  let want = payload.providerID && payload.modelID ? { providerID: payload.providerID, modelID: payload.modelID } : null;
  if (!want) want = settings().mimoModel || null;
  if (!want || !want.providerID) {
    try { want = await defaultModel(); } catch { want = null; }
  }
  if (!want || !want.providerID) return { ok: true, attachment: true, known: false, model: null };
  try {
    const raw = await api.get('/config/providers', 60000);
    const list = (raw && raw.providers) || [];
    const p = (Array.isArray(list) ? list : []).find((x) => (x.id || x.providerID || x.name) === want.providerID);
    const m = p && p.models && typeof p.models === 'object' ? p.models[want.modelID] : null;
    const known = !!(m && (Object.prototype.hasOwnProperty.call(m, 'attachment') || Object.prototype.hasOwnProperty.call(m, 'vision')));
    const ok = !(m && (m.attachment === false || m.vision === false));
    return { ok: true, attachment: ok, known, model: want };
  } catch (e) {
    return { ok: true, attachment: true, known: false, model: want, error: String((e && e.message) || e) };
  }
}

async function defaultModel() {
  try {
    const r = await providers();
    return r.default;
  } catch {
    return null;
  }
}

function slugTitle(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > 40 ? `${t.slice(0, 40)}…` : t || '新会话';
}

async function newSession(opts = {}) {
  const dir = opts.directory || workspace || os.homedir();
  const body = { directory: dir };
  if (opts.title) body.title = slugTitle(opts.title);
  const s = await api.post(withDir('/session', dir), body, 30000);
  return { ok: true, session: s };
}

async function listSessions(dir) {
  const raw = await api.get(withDir('/session', dir || workspace), 20000);
  const list = Array.isArray(raw) ? raw : raw?.sessions || raw?.data || [];
  return { ok: true, sessions: list };
}

/** 给会话合并权限规则（PATCH /session/:id，body {permission: Ruleset}）。
 *  用于把项目全部软/硬件根目录加入 external_directory allow，避免 AI 读写同项目其它工程时弹「项目外文件夹」确认。 */
async function sessionSetPermission(sessionId, rules, dir) {
  if (!sessionId) throw new Error('缺少会话 id');
  const list = (Array.isArray(rules) ? rules : []).filter((r) => r && r.permission && r.pattern && r.action);
  if (!list.length) return { ok: true, session: null, skipped: true };
  const session = await api.patch(withDir(`/session/${encodeURIComponent(sessionId)}`, dir || workspace), { permission: list }, 15000);
  return { ok: true, session };
}

/** 删会话：设置页的「测试连接」用它清掉临时会话，不给用户留垃圾对话。 */
async function sessionDelete(sessionId, dir) {
  if (!sessionId) throw new Error('缺少会话 id');
  await api.del(withDir(`/session/${encodeURIComponent(sessionId)}`, dir || workspace), 15000);
  return { ok: true };
}

async function history(sessionId, dir) {
  const raw = await api.get(withDir(`/session/${encodeURIComponent(sessionId)}/message`, dir), 30000);
  const list = Array.isArray(raw) ? raw : raw?.messages || raw?.data || [];
  return { ok: true, messages: list };
}

async function send(payload = {}) {
  const sessionId = payload.sessionId;
  if (!sessionId) throw new Error('缺少会话 id');
  let model = payload.model || settings().mimoModel || null;
  if (!model || !model.providerID || !model.modelID) model = await defaultModel();
  // 图片（框选分析用）：引擎的 part 形状是 { type:'file', mime, url }，url 收 data:URL。
  const parts = [{ type: 'text', text: String(payload.text || '') }];
  for (const im of Array.isArray(payload.images) ? payload.images : []) {
    const url = im && (im.dataUrl || im.url);
    if (!url) continue;
    parts.push({
      type: 'file',
      mime: im.mime || 'image/png',
      url: String(url),
      filename: im.filename || 'region.png',
    });
  }
  const body = { parts };
  if (model && model.providerID && model.modelID) {
    body.model = { providerID: model.providerID, modelID: model.modelID };
  }
  if (payload.agent) body.agent = payload.agent;
  const dir = payload.directory || workspace;
  const res = await api.post(withDir(`/session/${encodeURIComponent(sessionId)}/message`, dir), body, 600000);
  // 引擎把模型/上游错误放在 result.info.error 里，HTTP 仍是 200 —— 不兜住的话
  // 界面上会出现一条「空回答」而看不到原因（实测 mimo-v2.6-pro-ultraspeed 就是 400）。
  const err = res && res.info && res.info.error;
  const msg = err && ((err.data && err.data.message) || err.message || err.name);
  return { ok: !err, error: msg ? String(msg) : '', result: res };
}

async function abort(sessionId, dir) {
  await api.post(withDir(`/session/${encodeURIComponent(sessionId)}/abort`, dir || workspace), {}, 15000);
  return { ok: true };
}

async function permissionReply(id, response, dir) {
  // 引擎的 POST /permission/:id/reply 校验体是 { reply: 'once'|'always'|'reject' }；
  // 这里以前发的是 { response }，就算点「允许」也会 400，权限请求永远卡住（2026-12-15 修）。
  // 权限服务是按 Instance（directory）隔离的：不带 ?directory= 会打到别的默认实例上，
  // 接口回 200 但请求仍未答复 —— 实测 bash_delete 卡住就是这个原因。必须带会话目录。
  const reply = response === 'always' || response === 'reject' ? response : 'once';
  await api.post(withDir(`/permission/${encodeURIComponent(id)}/reply`, dir || workspace), { reply }, 15000);
  return { ok: true };
}

/** 列出引擎里所有还没答复的权限请求（重新打开对话 / 刷新界面后恢复权限卡片用）。 */
async function permissionList(dir) {
  const res = await api.get(withDir('/permission', dir || workspace), 15000);
  const list = Array.isArray(res) ? res : (res && (res.permissions || res.items)) || [];
  return { ok: true, permissions: Array.isArray(list) ? list : [] };
}

/* ------------------------------------------------- AI 设置：凭据 / 技能 / 约束 / 项目工作区 */

/** 引擎的凭据文件（`<home>/data/auth.json`，形状 `{ provider: {type:'api', key, metadata} }`）。 */
function authFile(home) {
  return path.join(home || mimoHome(), 'data', 'auth.json');
}

/**
 * 有哪些 provider 已经填过 key —— **只看隔离目录自己的文件**，不碰用户本机那份，
 * 也绝不把 key 的任何一个字符带出主进程。
 *
 * 除了 provider 名字，还给渲染层每个厂商一行**安全元信息**（`items`），好让设置页
 * 一个厂商一个框地管理（用户 2026-09-26：「给每次添加的 API 做一个单独的框用于管理，
 * 我点删除都没法指定删哪一个」）：base_url、有没有 key、key 有几个字符。
 * `keyLength` 只是长度，不含任何字符 —— 别在这里加 last4/mask 之类的东西。
 */
function authState() {
  const home = mimoHome();
  const providers = [];
  const items = [];
  try {
    const obj = JSON.parse(fs.readFileSync(authFile(home), 'utf8')) || {};
    for (const id of Object.keys(obj)) {
      const rec = obj[id] && typeof obj[id] === 'object' ? obj[id] : {};
      const key = typeof rec.key === 'string' ? rec.key : '';
      providers.push(id);
      items.push({
        provider: id,
        type: String(rec.type || 'api'),
        baseUrl: (rec.metadata && rec.metadata.base_url) || '',
        hasKey: key.length > 0,
        keyLength: key.length,
      });
    }
  } catch { /* 没填过或文件损坏都算未登录 */ }
  return { home, authed: providers.length > 0, providers, items };
}

/**
 * 用户在「AI 设置 → API」填的厂商 + key：写进隔离目录自己的 auth.json（0600）。
 * `keepKey` = 编辑已有那一条时「密钥留空」的情况：沿用原来那把 key，只改 base_url
 * （渲染层读不到 key，所以只能让主进程自己把旧值接回来）。
 */
function setAuth({ provider, key, baseUrl, keepKey = false } = {}) {
  const id = String(provider || '').trim();
  const secret = String(key || '').trim();
  if (!id) throw new Error('provider 必填');
  const file = authFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* 首次写入 */ }
  const prev = data[id] && typeof data[id] === 'object' ? data[id] : {};
  const useKey = secret || (keepKey ? String(prev.key || '') : '');
  if (!useKey) throw new Error('API Key 必填');
  const info = { type: 'api', key: useKey };
  const base = String(baseUrl || '').trim();
  if (base) info.metadata = { base_url: base };
  data[id] = info;
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  log(`AI 凭据已保存：${id}（值不写日志）`);
  return authState();
}

/** 清除某个 provider（不传 provider = 全清）的凭据。 */
function clearAuth(provider) {
  const file = authFile();
  const id = String(provider || '').trim();
  try {
    if (!fs.existsSync(file)) return authState();
    if (!id) {
      fs.rmSync(file, { force: true });
    } else {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
      delete data[id];
      if (Object.keys(data).length) fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
      else fs.rmSync(file, { force: true });
    }
    log(`AI 凭据已清除：${id || '（全部）'}`);
  } catch (err) {
    log(`清除凭据失败：${err.message || err}`);
  }
  return authState();
}

/** 引擎最近使用的模型（`<home>/state/model.json` 的 recent）——解析「实际生效模型」用。
 *  引擎 defaultModel() 的回落链：config.model → recent[0] → 首个可用厂商首个模型（provider.ts）。 */
function recentModels() {
  try {
    const p = path.join(mimoHome(), 'state', 'model.json');
    const x = JSON.parse(fs.readFileSync(p, 'utf8'));
    const recent = Array.isArray(x && x.recent)
      ? x.recent.filter((it) => it && it.providerID && it.modelID)
        .map((it) => ({ providerID: String(it.providerID), modelID: String(it.modelID) }))
      : [];
    return { ok: true, recent };
  } catch { return { ok: true, recent: [] }; }
}

/** 已装技能（隔离目录里随发版同步进来的那批 + 用户自己放的），给 AI 设置页展示。 */
function skillsList() {
  const dir = path.join(mimoHome(), 'config', 'skills');
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return out; }
  for (const name of names.sort()) {
    const file = path.join(dir, name, 'SKILL.md');
    let description = '';
    try {
      const text = fs.readFileSync(file, 'utf8');
      const fm = /^---\s*[\s\S]*?description:\s*(.+)$/m.exec(text);
      const h1 = /^#\s+(.+)$/m.exec(text);
      description = (fm && fm[1] ? fm[1] : h1 && h1[1] ? h1[1] : '').trim().replace(/^["']|["']$/g, '');
    } catch { /* 没有 SKILL.md 就当普通目录 */ }
    out.push({ name, description, dir: path.join(dir, name) });
  }
  return out;
}

/* ------------------------------------------------- 约束（AGENTS.md）与项目工作区 */

/** 全局约束 = `<home>/config/AGENTS.md`（引擎的 globalFiles() 读的就是这个路径）。 */
function globalAgentsFile() {
  return path.join(mimoHome(), 'config', 'AGENTS.md');
}
function readGlobalConstraints() {
  try { return fs.readFileSync(globalAgentsFile(), 'utf8'); } catch { return ''; }
}
function writeGlobalConstraints(text) {
  const file = globalAgentsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = String(text || '').trim();
  if (!body) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, body.endsWith('\n') ? body : body + '\n', 'utf8');
  log(`全局约束已更新（${body.length} 字符）`);
  return { ok: true, file, chars: body.length };
}

/* ------------------------------------------------- 引擎配置（<home>/config/mimocode.jsonc） */

/**
 * 引擎全局配置文件。引擎自己按这个顺序找（`config/config.ts` 的 `globalConfigFile()`）：
 * mimocode.jsonc → mimocode.json → config.json，都没有就用第一个（首次启动引擎会写一个 starter）。
 */
function globalConfigFile() {
  const dir = path.join(mimoHome(), 'config');
  for (const name of ['mimocode.jsonc', 'mimocode.json', 'config.json']) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return f;
  }
  return path.join(dir, 'mimocode.jsonc');
}

/** 宽容 JSON 解析：容忍 // 行注释、/* *​/ 块注释与尾逗号（配置文件是 JSONC）。 */
function parseJsonc(text) {
  let out = '';
  let inStr = false;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += n === undefined ? '' : n; i += 1; }
      else if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; quote = c; out += c; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i += 1; out += '\n'; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1; i += 1; continue; }
    out += c;
  }
  out = out.replace(/,\s*([}\]])/g, '$1'); // 尾逗号
  const m = out.match(/[{[][\s\S]*[}\]]/); // 砍掉 $schema 之类的注释块之后，只留对象
  return JSON.parse(m ? m[0] : out);
}

/** 把一份 JSON 对象原样写回配置文件（只在「删除键」时才用；改写会丢注释，见 configSet 注释）。 */
function writeConfigObject(obj) {
  const file = globalConfigFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  return file;
}

/**
 * 读引擎**有效**全局配置：走引擎 `GET /global/config`（不是自己解析文件），
 * 拿到的是引擎规范化之后真正在用的那份。
 */
async function configGet() {
  const config = (await api.get('/global/config', 30000)) || {};
  return { ok: true, config, file: globalConfigFile() };
}

/**
 * 写引擎配置。
 * - `set`：走引擎 `PATCH /global/config`（`config.ts` 的 `updateGlobal`）。引擎对 .jsonc 用
 *   `patchJsonc` **只改这几个路径、保留注释与格式**，写盘后 `invalidate()` → 实例重建、
 *   配置**热重载**，不用重启引擎；非法值由引擎自己的 schema 挡（400），我们如实抛出。
 * - `remove`：引擎的 patch 只能设值不能删键（HTTP 传不了 undefined），所以删键由主进程改文件，
 *   再用一次空 PATCH 触发引擎的 invalidate 重新读盘。**这一步会重写文件、丢掉其中的注释**，
 *   只在你明确点了「跟随默认 / 不设置」时发生。
 * `path` 支持点号路径，如 `permission.bash`、`compaction.auto`。
 */
async function configSet({ set, remove } = {}) {
  const sets = set && typeof set === 'object' && !Array.isArray(set) ? set : {};
  const paths = (Array.isArray(remove) ? remove : []).map((k) => String(k || '').trim()).filter(Boolean);
  const removed = [];
  if (paths.length) {
    const file = globalConfigFile();
    let obj = {};
    try { obj = parseJsonc(fs.readFileSync(file, 'utf8')); } catch { obj = {}; }
    for (const p of paths) {
      const segs = p.split('.').filter(Boolean);
      let node = obj;
      for (let i = 0; i < segs.length - 1; i += 1) {
        node = node && node[segs[i]];
        if (!node || typeof node !== 'object') { node = null; break; }
      }
      if (node && typeof node === 'object' && segs[segs.length - 1] in node) {
        delete node[segs[segs.length - 1]];
        removed.push(p);
      }
    }
    if (removed.length) writeConfigObject(obj);
  }
  // 一次 PATCH：既写入 set，也（即使 set 为空也）触发引擎 invalidate → 重新读盘 + 热重载
  const config = (await api.patch('/global/config', sets, 30000)) || {};
  log(`引擎配置已更新：set=${Object.keys(sets).join(',') || '（无）'} remove=${removed.join(',') || '（无）'}`);
  return { ok: true, config, file: globalConfigFile(), removed };
}

/** 可用 agent 列表（`GET /agent`，引擎自带 build/plan/compose/max + 用户自定义）。 */
async function agentsList() {
  try {
    const raw = await api.get(withDir('/agent', workspace), 20000);
    const list = Array.isArray(raw) ? raw : [];
    return list.map((a) => ({ name: a.name, mode: a.mode, description: a.description || '' }));
  } catch {
    return [];
  }
}

/** 每个项目一个工作区文件夹：`<home>/project-workspaces/<名字>-<id后6位>/`。 */
function legacyProjectSlug(project) {
  const raw = String((project && (project.name || project.code)) || 'project').trim();
  const base = raw.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
  const id = String((project && project.id) || '').slice(-6) || 'x';
  return `${base}-${id}`;
}
function projectSlug(project) {
  // 路径全英文（2026-12-14）：项目名可能含中文，工作区目录只用 ASCII 安全字符
  const raw = String((project && (project.name || project.code)) || 'project').trim();
  const base = raw
    .normalize('NFKD')
    .replace(/[^\x00-\x7F]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'project';
  const id = String((project && project.id) || '').slice(-6) || 'x';
  return `${base}-${id}`;
}
function projectWorkspaceDir(project) {
  const base = path.join(mimoHome(), 'project-workspaces');
  const dir = path.join(base, projectSlug(project || {}));
  const old = path.join(base, legacyProjectSlug(project || {}));
  if (old !== dir) {
    try {
      if (fs.existsSync(old) && !fs.existsSync(dir)) fs.renameSync(old, dir);
    } catch { /* ignore */ }
  }
  return dir;
}

/** 目录遍历：跳过生成/依赖目录（与 lib/contentSearch.js 的 SKIP_DIRS 一致），并设上限。 */
const WS_SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'dist', 'out', 'managed_components', '.vscode', '__pycache__', '.history', '.idea', 'target', 'bin', 'obj']);
const WS_FILE_CAP = 1500;
function walkFiles(root, cap, out) {
  const stack = [root];
  let capped = false;
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (WS_SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        // 串口/调试记录默认不给 AI（2026-11-25「不添加就不读取」）：EProjectData/Debug 整棵跳过
        if (ent.name === 'Debug' && /[\\/]EProjectData$/.test(dir)) continue;
        if (ent.name === '调试' && /[\\/]EProject数据$/.test(dir)) continue;
        stack.push(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        if (out.length >= cap) { capped = true; continue; }
        out.push(path.join(dir, ent.name));
      }
    }
  }
  return capped;
}

const WS_CONSTRAINTS_START = '<!-- EProject:项目约束（在 EProject 的 AI 设置里编辑）-->';
const WS_CONSTRAINTS_END = '<!-- /EProject:项目约束 -->';

/** 从已有 AGENTS.md 里取出用户写的「项目约束」段（自动生成的部分原样丢弃、下次重建）。 */
function readProjectConstraints(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const i = text.indexOf(WS_CONSTRAINTS_START);
    const j = text.indexOf(WS_CONSTRAINTS_END);
    if (i < 0 || j < 0) return '';
    return text.slice(i + WS_CONSTRAINTS_START.length, j).trim();
  } catch { return ''; }
}

/** 生成项目工作区的 AGENTS.md（约束 + 自动文件清单），并建好 memory/ 目录。
 *  memory/files 两个维度（2026-11-25 用户拆分）：memory=记忆文件夹（memory/ + 记忆指示），
 *  files=自动文件清单；清单不生成时连目录扫描都不做。 */
function renderProjectAgents({ project, constraints, hardware, software, capped, memory = true, files = true }) {
  const name = (project && project.name) || '未命名项目';
  const lines = [];
  lines.push(`# EProject 项目：${name}`);
  lines.push('');
  if (memory) {
    lines.push('> 这个文件夹是 EProject 给本项目建的 AI 工作区（记忆 / 杂项文件都放这里，不要写进项目源码目录）。');
  }
  if (files) {
    lines.push('> 下面的「项目文件清单」由 EProject 自动生成；项目文件变化时请让 EProject 重新生成，而不是手改本文件。');
  }
  lines.push('');
  lines.push(WS_CONSTRAINTS_START);
  if (constraints) lines.push(constraints);
  lines.push(WS_CONSTRAINTS_END);
  lines.push('');
  // 附件规则（2026-11-25 用户：「如果不添加串口/调试保存文件则 AI 不进行读取」）：
  // 串口/调试记录默认不读，只有用户在 AI 输入框用 + 附带了具体文件才读那些。
  lines.push('> 附件规则：EProjectData/Debug 下的串口/调试记录（Comm .log、Voltage .csv、Waveforms .png/.json）默认不要读取；只有用户在对话里附带了具体文件时，才读取被附带的那些。');
  lines.push('');
  if (files) {
    const hw = hardware || {};
    const sw = software || {};
    const hwFiles = []
      .concat(hw.projectFile ? [hw.projectFile] : [])
      .concat((hw.sheets || []).map((s) => (typeof s === 'string' ? s : s.file)).filter(Boolean))
      .concat((hw.pcbs || []).map((s) => (typeof s === 'string' ? s : s.file)).filter(Boolean));
    lines.push('## 项目文件清单（自动生成）');
    lines.push('');
    lines.push(`### 硬件工程`);
    lines.push(`- 工程根目录：${hw.rootDir || '（未设置）'}`);
    if (hwFiles.length) for (const f of hwFiles) lines.push(`- ${f}`);
    else lines.push('- （没有登记原理图 / PCB）');
    lines.push('');
    lines.push('### 软件工程');
    for (const s of sw.roots || []) {
      lines.push(`- 根目录：${s.rootDir}`);
      const files2 = s.files || [];
      if (files2.length) for (const f of files2) lines.push(`  - ${f}`);
      else lines.push('  - （目录为空或未扫描到文件）');
      if (s.truncated) lines.push(`  - …（文件过多，只列了前 ${files2.length} 个）`);
    }
    if (!(sw.roots || []).length) lines.push('- （未关联软件工程）');
    const total = hwFiles.length + (sw.roots || []).reduce((a, s) => a + (s.files || []).length, 0);
    lines.push('');
    lines.push(`> 清单里共有 ${total} 个文件路径${capped ? '（部分目录文件过多，已截断）' : ''}。所有路径都是绝对路径，可直接用于阅读/修改。`);
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * 建/更新项目工作区：文件夹 + AGENTS.md + memory/README.md。
 * constraints 传 undefined 时保留文件里已写的约束。
 * memory（建立记忆文件夹）/ files（自动文件清单）两个独立开关（2026-11-25 用户拆分）。
 */
function ensureProjectWorkspace({ project, hardware, software, constraints, memory = true, files = true } = {}) {
  const dir = projectWorkspaceDir(project);
  fs.mkdirSync(dir, { recursive: true }); // 载体目录永远建（memory=false 时也要有地方放 AGENTS.md）
  if (memory) {
    fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
    const readme = path.join(dir, 'memory', 'README.md');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(readme, [
        '# 记忆 / 杂项文件',
        '',
        '这个目录属于当前项目，放 AI 的长期笔记、临时脚本、导出文件等；',
        '不要在这里放项目源码（源码仍在项目自己的目录里）。',
        '',
      ].join('\n'), 'utf8');
    }
  }
  const agents = path.join(dir, 'AGENTS.md');
  const roots = [];
  if (files) {
    for (const s of (software && software.roots) || []) {
      const rootDir = String((s && s.rootDir) || '').trim();
      if (!rootDir || !fs.existsSync(rootDir)) continue;
      const files2 = [];
      const truncated = walkFiles(rootDir, WS_FILE_CAP, files2);
      roots.push({ rootDir, files: files2.sort(), truncated });
    }
  }
  const capped = roots.some((s) => s.truncated);
  const keep = constraints === undefined ? readProjectConstraints(agents) : String(constraints || '');
  const body = renderProjectAgents({ project, constraints: keep, hardware, software: { roots }, capped, memory, files });
  fs.writeFileSync(agents, body, 'utf8');
  const fileCount = roots.reduce((a, s) => a + s.files.length, 0);
  log(`项目工作区已就绪：${dir}（记忆文件夹 ${memory ? '开' : '关'} · 软件文件 ${files ? fileCount + ' 个' : '不清单'}）`);
  return { ok: true, dir, agents, memory: memory ? path.join(dir, 'memory') : '', constraints: keep, fileCount, truncated: capped };
}

/** 读项目工作区现状（不写）：路径、约束、是否已存在。 */
function projectWorkspaceInfo(project) {
  const dir = projectWorkspaceDir(project);
  const agents = path.join(dir, 'AGENTS.md');
  return { dir, agents, exists: fs.existsSync(agents), constraints: readProjectConstraints(agents) };
}

module.exports = {
  // 生命周期
  start,
  stop,
  stopAndWait,
  restart,
  status,
  ping,
  // 能力
  providers,
  defaultModel,
  newSession,
  listSessions,
  sessionDelete,
  sessionSetPermission,
  history,
  send,
  abort,
  permissionReply,
  permissionList,
  // 元信息（设置页展示）
  resolveEngine,
  engineDescription,
  mimoHome,
  syncBundledSkills,
  // AI 设置（凭据 / 技能 / 约束 / 项目工作区）
  authState,
  setAuth,
  clearAuth,
  skillsList,
  recentModels,
  readGlobalConstraints,
  writeGlobalConstraints,
  globalConfigFile,
  configGet,
  configSet,
  agentsList,
  globalAgentsFile,
  projectWorkspaceDir,
  projectWorkspaceInfo,
  ensureProjectWorkspace,
  SKILLS_SRC,
  MIMO_SRC,
  MIMO_PKG,
  PRISTINE_BACKUP,
  // 订阅
  onState(cb) {
    stateListeners.push(cb);
    return () => stateListeners = stateListeners.filter((f) => f !== cb);
  },
  onEvent(cb) {
    eventListeners.push(cb);
    return () => eventListeners = eventListeners.filter((f) => f !== cb);
  },
  onLog(cb) {
    logListeners.push(cb);
    return () => logListeners = logListeners.filter((f) => f !== cb);
  },
};
