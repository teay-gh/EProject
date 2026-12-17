/* EProject V5.3 — 串口终端（2026-11-25，日志页改造）
 * 用户：「日志功能改成串口终端」「在串口终端页，不用显示项目栏，而是串口的部分设置，就和调试页一样」
 * 「同时串口的数据可以保存，和调试栏一样」。
 * 串口链路完全复用调试页那套（eproject.debug.* → lib/debug/zookee.js → zookee-bridge.ps1）：
 *   zookeePorts / zookeeConnect({port,baud}) / zookeeSend(hex) / zookeeReadRaw / zookeeDisconnect；
 * 接收靠 readRaw 轮询（桥的监视泵挂在命令循环之后，轮询 read 本身就是喂泵，最稳）。
 * 保存走 debug.saveComm（通讯记录 .log），落盘位置 = 当前硬件工程的 EProject数据/调试/通讯/。
 */
(function () {
  'use strict';

  const $ = (sel, root = document) => (root || document).querySelector(sel);
  const $$ = (sel, root = document) => Array.from((root || document).querySelectorAll(sel));
  const T = (s) => (typeof t === 'function' ? t(s) : s);
  const api = () => (window.eproject && window.eproject.debug) || null;
  const toastOf = (msg, kind, opts) => { try { toast(msg, kind, opts); } catch (e) { /* app.js 未就绪 */ } };

  const POLL_MS = 150;          // 收流轮询间隔
  const POLL_COUNT = 4096;      // 每次最多取的字节数
  const POLL_TMO = 30;          // read 命令在桥里最多等这么久
  const MAX_LINES = 5000;       // 终端缓冲上限（旧行丢弃）
  const EOL = { none: '', crlf: '\r\n', lf: '\n', cr: '\r' };

  const D = {
    ready: false,
    connected: false,
    demo: false,
    port: '',
    baud: 115200,
    lines: [],        // { t, dir: 'tx'|'rx'|'sys', text }
    hwRoot: '',
    poll: null,
    busy: false,
    pending: '',      // rx 半行缓存：按行拆分显示
  };

  /* ---------------------------------------------------------------- 工具 */
  function hwRoot() {
    try {
      const hw = typeof getActiveHw === 'function' ? getActiveHw() : null;
      return (hw && (hw.rootDir || hw.root)) || '';
    } catch (e) { return ''; }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  /** hex → 可打印文本（非可打印字节显示为 .），与 lib/debug/zookee.js 的 hexToText 同口径。 */
  function hexToText(hex) {
    const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
    const bytes = [];
    for (let i = 0; i + 1 < clean.length; i += 2) bytes.push(parseInt(clean.substr(i, 2), 16));
    try {
      return new TextDecoder('utf-8').decode(new Uint8Array(bytes)).replace(/[^\x20-\x7e\r\n\u4e00-\u9fff]/g, '.');
    } catch (e) {
      return String.fromCharCode.apply(null, bytes).replace(/[^\x20-\x7e]/g, '.');
    }
  }

  function addLine(dir, text) {
    const t = new Date().toLocaleTimeString('zh-CN');
    D.lines.push({ t, dir, text });
    if (D.lines.length > MAX_LINES) D.lines.splice(0, D.lines.length - MAX_LINES);
    render();
  }

  function render() {
    const out = $('#term-out');
    if (!out) return;
    out.innerHTML = D.lines.map((l) => {
      const arrow = l.dir === 'tx' ? '→' : l.dir === 'rx' ? '←' : '·';
      return `<div>[${escapeHtml(l.t)}]  ${arrow}  ${escapeHtml(l.text)}</div>`;
    }).join('');
    out.scrollTop = out.scrollHeight;
  }

  function setDot(text, state) {
    const dot = $('#term-dot');
    if (!dot) return;
    dot.dataset.state = state || 'off';
    dot.title = String(text || '');
  }

  function setPill(text, cls) {
    const pill = $('#term-pill');
    if (!pill) return;
    pill.textContent = String(text || '');
    pill.classList.toggle('info', cls === 'info');
    pill.classList.toggle('ok', cls === 'ok');
    pill.classList.toggle('warn', cls === 'warn');
  }

  /* ---------------------------------------------------------------- 初始化 */
  function init() {
    if (D.ready) return;
    if (!$('#view-logs')) return;
    D.ready = true;
    wire();
    if (window.FSel) {
      FSel.attachAll(document.getElementById('sidebar-terminal'));
      FSel.attachAll(document.getElementById('view-logs'));
    }
    D.hwRoot = hwRoot();
    refreshPorts();
    refreshRecords();
  }

  function wire() {
    $('#term-port-refresh')?.addEventListener('click', refreshPorts);
    $('#term-connect')?.addEventListener('click', () => connect());
    $('#term-disconnect')?.addEventListener('click', () => disconnect());
    $('#term-send')?.addEventListener('click', () => send());
    $('#term-clear')?.addEventListener('click', () => { D.lines = []; render(); });
    $('#term-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); send(); }
    });
    $('#term-open-dir')?.addEventListener('click', () => openDataDir());
    $('#term-refresh-records')?.addEventListener('click', () => refreshRecords());
    $('#term-records')?.addEventListener('click', (e) => {
      const li = e.target.closest('[data-rec]');
      if (li) openRecord(li.dataset.rec);
    });
  }

  /* ---------------------------------------------------------------- 串口 */
  async function refreshPorts() {
    const a = api();
    if (!a) return;
    const ports = await a.zookeePorts();
    // DEMO 假端口不进界面（和调试页同口径：演示只给验证脚本用）
    const list = (Array.isArray(ports) ? ports : (ports && ports.ports) || [])
      .filter((p) => String((p && (p.name || p.port)) || p) !== 'DEMO');
    const sel = $('#term-port');
    if (!sel) return;
    sel.innerHTML = '';
    if (!list.length) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = T('没有检测到串口');
      sel.appendChild(o);
      if (window.FSel) FSel.sync(sel);
      return;
    }
    list.forEach((p) => {
      const o = document.createElement('option');
      o.value = p.name || p.port || p;
      o.textContent = `${p.name || p.port || p}${p.desc ? ' · ' + p.desc : ''}`;
      sel.appendChild(o);
    });
    if (window.FSel) FSel.sync(sel);
  }

  /** 连接。opts.mode='demo' 只给验证脚本用（window.termApi.connect({mode:'demo'})），界面没有演示开关。 */
  async function connect(opts) {
    const a = api();
    if (!a) return;
    const mode = (opts && opts.mode) || 'real';
    const port = (opts && opts.port) || $('#term-port')?.value || '';
    const baud = Number((opts && opts.baud) || $('#term-baud')?.value || 115200) || 115200;
    if (mode !== 'demo' && !port) {
      setDot(T('没有检测到串口'), 'err');
      toastOf(T('没有检测到串口'), 'err');
      return;
    }
    setDot(T('连接中…'), 'busy');
    setPill(T('连接中…'), 'warn');
    const r = await a.zookeeConnect({ port, baud, mode });
    if (!r || !r.ok) {
      setDot(String((r && r.error) || T('连接失败')), 'err');
      setPill(T('未连接'), '');
      toastOf(String((r && r.error) || T('连接失败')), 'err');
      return;
    }
    D.connected = true;
    D.demo = !!r.demo;
    D.port = r.port || port;
    D.baud = r.baud || baud;
    setDot(`${D.port} · ${D.baud}`, 'on');
    setPill(T('已连接'), 'ok');
    $('#term-connect').disabled = true;
    $('#term-disconnect').disabled = false;
    addLine('sys', T('已连接') + ` ${D.port} · ${D.baud}`);
    startPoll();
  }

  async function disconnect() {
    const a = api();
    stopPoll();
    await a?.zookeeDisconnect?.();
    D.connected = false;
    setDot(T('未连接'), 'off');
    setPill(T('未连接'), '');
    $('#term-connect').disabled = false;
    $('#term-disconnect').disabled = true;
    addLine('sys', T('已断开'));
  }

  /** 收流：定时 readRaw（轮询 read 同时也在喂桥的监视泵）。 */
  function startPoll() {
    stopPoll();
    D.poll = setInterval(pollOnce, POLL_MS);
  }

  function stopPoll() {
    if (D.poll) { clearInterval(D.poll); D.poll = null; }
    D.busy = false;
  }

  async function pollOnce() {
    const a = api();
    if (!a || !D.connected || D.busy) return;
    D.busy = true;
    try {
      const r = await a.zookeeReadRaw({ count: POLL_COUNT, timeoutMs: POLL_TMO });
      if (r && r.ok && r.bytes > 0) {
        addLine('rx', hexToText(r.hex || '').replace(/\r?\n$/, ''));
      }
    } catch (e) { /* 单次读失败不停轮询 */ }
    D.busy = false;
  }

  /** 发送：文本 → UTF-8 hex（和调试页通讯页同编码），行尾按左栏下拉补。 */
  async function send() {
    const a = api();
    if (!a) return;
    const input = $('#term-input');
    const text = String(input?.value || '');
    if (!text) return;
    if (!D.connected) { toastOf(T('请先连接设备'), 'err'); return; }
    const eol = EOL[$('#term-eol')?.value] ?? '';
    const payload = text + eol;
    const hex = Array.from(new TextEncoder().encode(payload)).map((b) => b.toString(16).padStart(2, '0')).join('');
    addLine('tx', text + (eol ? ' ⏎' : ''));
    const r = await a.zookeeSend(hex);
    if (!r || !r.ok) {
      addLine('sys', String((r && r.error) || T('发送失败')));
      return;
    }
    if (input) input.value = '';
  }

  /* ---------------------------------------------------------------- 数据（和调试栏同款） */
  async function saveLog() {
    const a = api();
    if (!a) return;
    if (!D.hwRoot) D.hwRoot = hwRoot(); // 只在没设过时才回落到当前硬件工程（探针 setHwRoot 不被覆盖）
    if (!D.hwRoot) { toastOf(T('未关联硬件工程'), 'err'); return; }
    if (!D.lines.length) { toastOf(T('还没有通讯记录'), 'err'); return; }
    const lines = D.lines.map((l) => `${l.t}  ${l.dir === 'tx' ? '→' : l.dir === 'rx' ? '←' : '·'}  ${l.text}`);
    const r = await a.saveComm({
      hwRoot: D.hwRoot,
      name: 'serial_terminal',   // 2026-11-25：保存文件一律英文命名（不再叫「串口终端」）
      lines,
      meta: { device: 'serial', port: D.port, baud: D.baud, demo: !!D.demo },
    });
    if (r && r.ok) { toastOf(T('通讯记录已保存') + ` → ${r.file}`); refreshRecords(); }
    else toastOf(String((r && r.error) || T('保存失败')), 'err');
  }

  async function refreshRecords() {
    const a = api();
    if (!a) return;
    if (!D.hwRoot) D.hwRoot = hwRoot();
    if (!D.hwRoot) return;
    const r = await a.listRecords({ hwRoot: D.hwRoot });
    if (!r || !r.ok) return;
    const ul = $('#term-records');
    if (!ul) return;
    // 串口页只列串口保存的记录（2026-11-25「调试的文件归调试，串口归串口」）：
    // serial_terminal（旧名「串口终端」）之外的（波形/电压/调试通讯）归调试页
    const recs = (r.records || []).filter((x) => /serial_terminal|串口终端/i.test(x.file));
    ul.innerHTML = recs.length
      ? recs.slice(0, 20).map((x) => `<li data-rec="${escapeHtml(x.file)}" data-kind="${x.kind}" title="${escapeHtml(x.dir)}"><span class="dbg-rec-kind">${T('串口')}</span><span class="dbg-rec-name">${escapeHtml(x.file)}</span></li>`).join('')
      : `<li class="dim">${T('暂无记录')}</li>`;
  }

  /** 读入一条 .log 通讯记录（覆盖终端缓冲）。 */
  async function openRecord(file) {
    const a = api();
    if (!a) return;
    const r = await a.readRecord({ hwRoot: D.hwRoot, kind: '通讯', file });
    if (!r || !r.ok) { toastOf(String((r && r.error) || T('读取失败')), 'err'); return; }
    const lines = String(r.text || '').split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
    D.lines = lines.map((l) => {
      const m = l.match(/^(\S+)\s+([→←·])\s+([\s\S]*)$/);
      return m ? { t: m[1], dir: m[2] === '→' ? 'tx' : m[2] === '←' ? 'rx' : 'sys', text: m[3] } : { t: '', dir: 'sys', text: l };
    });
    render();
    toastOf(T('已读入通讯记录') + ` ${D.lines.length}`);
  }

  async function openDataDir() {
    const a = api();
    if (!a) return;
    D.hwRoot = hwRoot();
    if (!D.hwRoot) { toastOf(T('未关联硬件工程'), 'err'); return; }
    const r = await a.openDataDir({ hwRoot: D.hwRoot, sub: 'debug' });
    if (!r || !r.ok) toastOf(String((r && r.error) || T('打开失败')), 'err');
  }

  /* ---------------------------------------------------------------- 对外钩子 */

  /* 供探针断言 */
  window.__termDebug = D;

  window.termOnEnter = function termOnEnter() {
    init();
    D.hwRoot = hwRoot();
    refreshRecords();
    render();
  };

  /**
   * 验证脚本 / 自动化入口（界面没有演示模式开关，和 debugApi 同一约定）：
   *   window.termApi.connect({ mode: 'demo' })   // 演示传输，不需要真串口
   *   window.termApi.send('hello')
   *   window.termApi.state() / .lines()
   *   window.termApi.setHwRoot(dir)              // 保存落盘位置（探针隔离用）
   *   window.termApi.save()
   */
  window.termApi = {
    connect: (opts) => connect(opts),
    disconnect: () => disconnect(),
    send: (text) => {
      const input = $('#term-input');
      if (input) input.value = String(text || '');
      return send();
    },
    save: () => saveLog(),
    setHwRoot: (dir) => { D.hwRoot = String(dir || ''); },
    state: () => ({ connected: D.connected, demo: D.demo, port: D.port, baud: D.baud, hwRoot: D.hwRoot, lines: D.lines.length }),
    lines: () => D.lines.map((l) => ({ ...l })),
  };

  // 顶部「保存」按钮属于视图，不属于侧栏；初始化时一并挂上
  document.addEventListener('DOMContentLoaded', () => {
    $('#term-save')?.addEventListener('click', () => saveLog());
    init();
  });
  if (document.readyState !== 'loading') {
    $('#term-save')?.addEventListener('click', () => saveLog());
    init();
  }
})();
