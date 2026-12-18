'use strict';
/*
 * EProject V5.3 — 调试（多合一上位机）渲染层
 *
 * 来源：仓库主目录 上位机/ 下的两套现成上位机
 *   ① 上位机/MEIL_Work          → Zookee 串口示波器/频谱/信号发生/PWM/电源（协议见 lib/debug/zookee.js）
 *   ② 上位机/Scopy-<版本>/scopy-x86_64 → ADALM-2000 (M2K) 的 libiio 工具链（见 lib/debug/iio.js）
 *
 * 界面风格跟着 EProject 走：深色 + 同一套 CSS 变量/按钮/下拉，主区域用「工具轨道 + 分页」，
 * 左侧栏放设备与连接、采集数据（落盘到 <硬件工程>/EProject数据/调试/…）。
 *
 * 采集能力：截取波形图片（PNG）、收集电压（CSV）、通讯信息（LOG）——都存进硬件工程，
 * 供 AI 工作区直接读取（AI 项目根目录就是硬件工程目录）。
 *
 * 全局依赖（都来自 app.js，脚本按 index.html 顺序加载）：t / state / getActiveHw / toast
 */
(function () {
  const $ = (sel, root = document) => (root || document).querySelector(sel);
  const $$ = (sel, root = document) => Array.from((root || document).querySelectorAll(sel));
  const T = (s) => (typeof t === 'function' ? t(s) : s);
  const api = () => (window.eproject && window.eproject.debug) || null;
  const toastOf = (msg, kind, opts) => { try { toast(msg, kind, opts); } catch (e) { /* app.js 未就绪 */ } };
  const fmt = (v, n = 3) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(n));

  const D = {
    ready: false,
    device: 'zookee',          // zookee | m2k
    connected: false,
    demo: false,
    uri: 'usb:',
    tables: { timebase: [], vdiv: [], specFreq: [], waveTypes: [] },
    hwRoot: '',
    dataDir: '',
    pane: 'wave',
    acq: false,
    timer: null,
    busy: false,
    osc: null,                 // {ok, freq1, freq2, ch1[], ch2[]}  单位 mV
    spec: null,
    wave: null,
    pwm: null,
    volts: [],                 // 采集到的电压行 [{t, ch, v}]
    comm: [],                  // 通讯行 [{t, dir, text, raw}]
    tree: null,                // M2K 设备树
    m2kScanAt: 0,              // 上次 IIO 扫描的时间戳（TTL 内不再自动重扫）
    m2kScanning: false,        // 扫描进行中（防叠加）
    voltCh: 0,                 // 电压表读示波器哪一路探头（0=CH1 / 1=CH2）
    presets: null,
    m2k: null,                 // 最近一次 M2K 波形（capture 结果）
    t0: 0,
  };

  /* ---------------------------------------------------------------- 工具函数 */

  function hwRoot() {
    try {
      const hw = getActiveHw && getActiveHw();
      return (hw && (hw.rootDir || hw.root)) || '';
    } catch (e) { return ''; }
  }

  function css(name, fallback) {
    try {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (e) { return fallback; }
  }

  function fillSelect(sel, items, current) {
    if (!sel) return;
    sel.innerHTML = '';
    items.forEach((it, i) => {
      const o = document.createElement('option');
      if (typeof it === 'string') { o.value = String(i); o.textContent = it; }
      else { o.value = String(it.value != null ? it.value : i); o.textContent = it.label; }
      sel.appendChild(o);
    });
    if (current != null) sel.value = String(current);
    if (window.FSel) FSel.sync(sel);   // 自绘那份的标题跟着走（没挂过 / 还没填时是空操作）
  }

  function addComm(dir, text, raw) {
    const t = new Date().toLocaleTimeString('zh-CN');
    D.comm.push({ t, dir, text, raw });
    if (D.comm.length > 2000) D.comm.splice(0, D.comm.length - 2000);
    renderComm();
  }

  /* ---------------------------------------------------------------- 初始化 */

  function init() {
    if (D.ready) return;
    if (!$('#view-debug')) return;
    D.ready = true;
    wire();
    // 调试页的下拉一律走自绘（原生 <select> 的系统弹层是白底 + 自带圆角，和这套深色 UI 贴不到一起）：
    // 左栏（设备/串口）+ 主区（波形/频谱/电压/信号发生里的那些）
    if (window.FSel) {
      FSel.attachAll(document.getElementById('sidebar-debug'));
      FSel.attachAll(document.getElementById('view-debug'));
    }
    fillSelect($('#dbg-volt-ch'), [{ value: 0, label: 'CH1' }, { value: 1, label: 'CH2' }], D.voltCh);
    D.hwRoot = hwRoot();
    refreshStatus();
    refreshRecords();
    bindKb();
  }

  function wire() {
    // 设备切换
    $('#dbg-device')?.addEventListener('change', (e) => {
      D.device = e.target.value === 'm2k' ? 'm2k' : 'zookee';
      applyDeviceVisibility();
      // 用户 2026-10-11「两个设备切换会卡顿」：根因是每次切到 M2K 都重跑 iio_info -s，没插设备时要等满 12s
      // 超时（以前主进程同步 spawn，整段冻住）。现在只在「没扫过 / 上一次结果过期」时才自动扫，
      // 想立刻重扫点「扫描设备」；M2K 那枚圆点会一直显示上次结果。
      if (D.device === 'm2k' && !D.tree && m2kScanStale()) m2kScan();
    });

    // Zookee 连接
    $('#dbg-port-refresh')?.addEventListener('click', refreshPorts);
    $('#dbg-connect')?.addEventListener('click', () => connectZookee());
    $('#dbg-disconnect')?.addEventListener('click', () => disconnectZookee());

    // M2K
    $('#dbg-m2k-scan')?.addEventListener('click', () => m2kScan());
    $('#dbg-m2k-launch')?.addEventListener('click', () => m2kLaunch());
    // 波形页 M2K 参数（2026-11-11）：时基＝写采样率后重采，电压档位只改显示；游标开关
    $('#dbg-m2k-tb')?.addEventListener('change', async (e) => {
      const a = api();
      if (!a) return;
      const hit = M2K_TB.find((t) => t.label === e.target.value) || M2K_TB[0];
      const w = await a.m2kWrite({ uri: D.uri, device: 'm2k-adc', channel: '', attr: 'sampling_frequency', value: hit.fs });
      if (!w || !w.ok) { toastOf(String((w && w.error) || T('写入失败')), 'err'); return; }
      D.m2kFs = hit.fs;
      await m2kCapture();
      drawWave();
      renderReadout();
    });
    $('#dbg-m2k-vd')?.addEventListener('change', () => { drawWave(); renderReadout(); });
    $('#dbg-cursor')?.addEventListener('change', (e) => {
      D.cursor.on = !!e.target.checked;
      drawWave();
      renderReadout();
    });
    bindCursors($('#dbg-canvas'));
    // 示波器显示链（Scopy 对齐，2026-11-25）：偏移/耦合/探头/触发/门/Autoset + 画布拖线
    const scopeSync = () => {
      const g = (id) => ($(id) ? $(id).value : null);
      D.chDisp[0].off = Number(g('#dbg-off1')) || 0;
      D.chDisp[1].off = Number(g('#dbg-off2')) || 0;
      D.chDisp[0].couple = g('#dbg-cpl1') || 'DC';
      D.chDisp[1].couple = g('#dbg-cpl2') || 'DC';
      D.chDisp[0].probe = Number(g('#dbg-prb1')) || 1;
      D.chDisp[1].probe = Number(g('#dbg-prb2')) || 1;
      D.trig.src = Number(g('#dbg-trig-src') ?? -1);
      D.trig.edge = g('#dbg-trig-edge') || 'rise';
      D.trig.level = Number(g('#dbg-trig-lvl')) || 0;
      D.trig.hyst = Number(g('#dbg-trig-hyst')) || 0;
      D.trig.mode = g('#dbg-trig-mode') || 'auto';
      drawWave();
      renderReadout();
    };
    ['#dbg-off1', '#dbg-off2', '#dbg-cpl1', '#dbg-cpl2', '#dbg-prb1', '#dbg-prb2',
      '#dbg-trig-src', '#dbg-trig-edge', '#dbg-trig-lvl', '#dbg-trig-hyst', '#dbg-trig-mode'].forEach((sel) => {
      $(sel)?.addEventListener('change', scopeSync);
    });
    $('#dbg-autoset')?.addEventListener('click', () => scopeAutoset());
    bindPlotHandles($('#dbg-canvas'));
    // M2K 信号源常数输出 / 电源双路跟踪（2026-11-25）
    $('#dbg-m2k-sdev')?.addEventListener('change', () => fillM2kChannels('s'));
    $('#dbg-m2k-sig-apply')?.addEventListener('click', () => applySigM2k());
    $('#dbg-m2k-vdev')?.addEventListener('change', () => { fillM2kChannels('v'); });
    $('#dbg-m2k-ddev')?.addEventListener('change', () => { fillM2kChannels('d'); });
    $('#dbg-m2k-run')?.addEventListener('click', () => m2kRunCommand());
    $('#dbg-psu-m2k-apply')?.addEventListener('click', () => applyPsuM2k());
    $('#dbg-psu-read')?.addEventListener('click', () => readPsu());
    $('#dbg-volt-ch')?.addEventListener('change', (e) => {
      D.voltCh = String(e.target.value) === '1' ? 1 : 0;
      renderVoltFromOsc();
    });

    // 顶部动作
    $('#dbg-acq')?.addEventListener('click', () => toggleAcq());
    $('#dbg-shot')?.addEventListener('click', () => captureShot());
    $('#dbg-volt-rec')?.addEventListener('click', () => recordVoltage());
    $('#dbg-volt-read')?.addEventListener('click', () => readVoltage());
    $('#dbg-psu-apply')?.addEventListener('click', () => applyPsu());
    $('#dbg-clear')?.addEventListener('click', () => clearAll());

    // 工具轨道
    $$('#view-debug .dbg-tab').forEach((b) => b.addEventListener('click', () => setPane(b.dataset.pane)));

    // 波形控制
    $('#dbg-tb')?.addEventListener('change', (e) => { D.tbIndex = Number(e.target.value); writeOscCfg(); });
    $('#dbg-vd')?.addEventListener('change', (e) => { D.vdIndex = Number(e.target.value); writeOscCfg(); drawWave(); });
    $('#dbg-spec-freq')?.addEventListener('change', (e) => setSpecFreq(Number(e.target.value)));
    ['#dbg-ch1', '#dbg-ch2'].forEach((s) => $(s)?.addEventListener('change', () => drawWave()));

    /* 用户 2026-09-28「优化显示清晰度」：画布是 width:100%，窗口/分栏一变宽就要按新尺寸重设
       backing store，否则又是拉伸放大的糊图。只在尺寸真的对不上时重画，避免自激循环。
       2026-11-26 卡死根治（用户「窗口模式下调整边框很容易卡死」）：原来 window resize 事件
       每拍无条件 drawWave+drawSpec（隐藏页也画），拖边框时 resize 洪水 × 全量重画 × backing
       store 重分配把渲染线程打满（实测心跳最大间隔 153/242ms）——统一走节流重画（≥150ms 一次、
       首尾各一次），且只在画布可见时画。 */
    let drawTimer = 0, lastDraw = 0;
    function scheduleScopeDraw() {
      const now = performance.now();
      const run = () => {
        drawTimer = 0;
        lastDraw = performance.now();
        if (document.hidden) return;
        const cv = $('#dbg-canvas');
        if (cv && cv.clientWidth > 0) drawWave();
        const sc = $('#dbg-spec-canvas');
        if (sc && sc.clientWidth > 0) drawSpec();
      };
      if (now - lastDraw >= 150) { run(); return; }
      if (!drawTimer) drawTimer = setTimeout(run, 150);
    }
    if (window.ResizeObserver) {
      const ro = new ResizeObserver((entries) => {
        entries.forEach((e) => {
          if (!canvasNeedsRefit(e.target)) return;
          scheduleScopeDraw();
        });
      });
      [$('#dbg-canvas'), $('#dbg-spec-canvas')].forEach((cv) => cv && ro.observe(cv));
    }
    window.addEventListener('resize', scheduleScopeDraw);

    // 信号发生
    $('#dbg-sig-apply')?.addEventListener('click', () => applySignal());
    $('#dbg-pwm-apply')?.addEventListener('click', () => applyPwm());

    // 通讯
    $('#dbg-comm-do')?.addEventListener('click', () => commSend());
    $('#dbg-comm-read')?.addEventListener('click', () => commRead());
    $('#dbg-comm-save')?.addEventListener('click', () => saveCommLog());
    $('#dbg-comm-clear')?.addEventListener('click', () => { D.comm = []; renderComm(); });
    $('#dbg-comm-mon')?.addEventListener('change', (e) => setMonitor(!!e.target.checked));
    $('#dbg-comm-send')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') commSend(); });

    // 记录
    $('#dbg-open-dir')?.addEventListener('click', () => openDataDir());
    $('#dbg-refresh-records')?.addEventListener('click', () => refreshRecords());
    $('#dbg-records')?.addEventListener('click', (e) => {
      const li = e.target.closest('[data-rec]');
      if (li) openRecord(li.dataset.rec, li.dataset.kind);
    });

    // 主进程推来的串口接收事件
    api()?.onZookeeEvent?.((evt) => {
      if (!evt || evt.evt !== 'rx') return;
      const hex = evt.hex || '';
      const text = hexToText(hex);
      const showHex = !!$('#dbg-comm-hex')?.checked;
      addComm('rx', showHex ? hex : text, hex);
    });

    applyDeviceVisibility();
  }

  function bindKb() {
    document.addEventListener('keydown', (e) => {
      if (D.busy || $('#view-debug')?.classList.contains('hidden')) return;
      const focus = document.activeElement;
      if (focus && /INPUT|TEXTAREA|SELECT/.test(focus.tagName)) return;
      if (e.code === 'Space') { e.preventDefault(); toggleAcq(); }
      else if (e.key === 's' || e.key === 'S') captureShot();
    });
  }

  function applyDeviceVisibility() {
    $$('#view-debug [data-dev]').forEach((el) => {
      el.classList.toggle('hidden', el.dataset.dev !== D.device);
    });
    $('#dbg-zk-cfg')?.classList.toggle('hidden', D.device !== 'zookee');
    $('#dbg-m2k-cfg')?.classList.toggle('hidden', D.device !== 'm2k');
    updateDevicePill();
  }

  /**
   * 设备徽标（用户 2026-09-28）：「未连接就显示未连接，连接成功再根据当前选项显示 zookee/scopy」。
   * 没连上时这枚只写「未连接」（灰），连上之后才按当前选项写 `Zookee · 串口` / `M2K · Scopy`（紫色 .info）。
   * 两个设备的「连上」口径不同：Zookee 看 D.connected（串口握手成功），M2K 看 D.tree（设备树读到了）。
   */
  function deviceReady() {
    return D.device === 'm2k' ? !!(D.tree && D.tree.length) : !!D.connected;
  }

  function updateDevicePill() {
    const pill = $('#dbg-pill-dev');
    if (!pill) return;
    const ready = deviceReady();
    pill.textContent = ready ? (D.device === 'm2k' ? 'M2K · Scopy' : 'Zookee · 串口') : T('未连接');
    updateConnPill();   // 左侧连接状态牌跟着一起更新（2026-11-19 修「连上了还显示未连接」）
    pill.classList.toggle('info', ready);
    pill.classList.remove('hidden');
  }

  function setPane(name) {
    D.pane = name;
    $$('#view-debug .dbg-tab').forEach((b) => b.classList.toggle('active', b.dataset.pane === name));
    $$('#view-debug .dbg-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== name));
    if (name === 'wave') drawWave();
    if (name === 'spec') drawSpec();
  }

  /* ---------------------------------------------------------------- 状态 / 设备 */

  async function refreshStatus() {
    const a = api();
    if (!a) return;
    D.hwRoot = hwRoot();
    const st = await a.status({ hwRoot: D.hwRoot });
    if (st && st.ok) {
      D.tables = st.zookeeTables || D.tables;
      D.dataDir = st.dataDebug || '';
      // 落盘目录不在栏里显示了（用户 2026-09-28：不要显示路径）——挂到「打开目录」的 title 上
      const btn = $('#dbg-open-dir');
      if (btn) {
        btn.title = st.dataDebug ? st.dataDebug : T('未关联硬件工程');
        btn.dataset.dir = st.dataDebug || '';
      }
      if (!D.scopyDir) {
        D.scopyDir = st.scopyDir || '';
        // 只在这一轮还没扫过时铺「Scopy 包在不在」这条基线状态，别把扫描结果刷掉
        if (!D.m2kScanAt) setM2kState(D.scopyDir ? T('Scopy 已就绪') : T('没找到 Scopy 便携包（上位机/Scopy-*）'), D.scopyDir ? 'off' : 'err');
      }
    }
    buildTables();
    refreshPorts();
    if (D.device === 'm2k' && !D.tree && m2kScanStale()) m2kScan();
  }

  function buildTables() {
    const tb = D.tables.timebase || [];
    if (tb.length && !$('#dbg-tb').options.length) {
      fillSelect($('#dbg-tb'), tb, D.tbIndex == null ? 9 : D.tbIndex);
      fillSelect($('#dbg-vd'), D.tables.vdiv || [], D.vdIndex == null ? 4 : D.vdIndex);
      fillSelect($('#dbg-spec-freq'), D.tables.specFreq || [], D.specIndex == null ? 1 : D.specIndex);
      fillSelect($('#dbg-sig-type'), (D.tables.waveTypes || []).map((n, i) => ({ value: i, label: n })), 2);
      D.tbIndex = Number($('#dbg-tb').value);
      D.vdIndex = Number($('#dbg-vd').value);
      D.specIndex = Number($('#dbg-spec-freq').value);
    }
  }

  async function refreshPorts() {
    const a = api();
    if (!a) return;
    const ports = await a.zookeePorts();
    // 演示传输那个假端口（DEMO）不进界面：用户 2026-09-28「不要演示模式，你要测试可以单独写脚本」
    // （脚本仍可 window.debugApi.connect({mode:'demo'})；这里只保证界面里没有那条假串口）
    const list = (Array.isArray(ports) ? ports : (ports && ports.ports) || [])
      .filter((p) => String((p && (p.name || p.port)) || p) !== 'DEMO');
    const sel = $('#dbg-port');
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

  /**
   * 连接 Zookee。opts.mode='demo' 只给验证脚本用（UI 里没有演示模式开关了：
   * 用户 2026-09-28「不要演示模式，你要测试可以单独写脚本」）——脚本走 window.debugApi。
   */
  async function connectZookee(opts) {
    const a = api();
    if (!a) return;
    const mode = (opts && opts.mode) || (D.demo ? 'demo' : 'real');
    D.demo = mode === 'demo';
    const port = $('#dbg-port')?.value || '';
    // 本机没串口时别把 PowerShell 原始异常糊到界面上，直接说人话（点仍是红=失败）
    if (mode !== 'demo' && !port) {
      setZkState(T('没有检测到串口'), 'err');
      toastOf(T('没有检测到串口'), 'err');
      return;
    }
    setZkState(T('连接中…'), 'busy');
    const r = await a.zookeeConnect({ port, baud: 9600, mode });
    if (!r || !r.ok) {
      setZkState(String((r && r.error) || T('连接失败')), 'err');
      toastOf(String((r && r.error) || T('连接失败')), 'err');
      return;
    }
    D.connected = true;
    D.demo = !!r.demo;
    setZkState(`${r.port || port} · ${r.baud || 9600}${r.demo ? ' · ' + T('演示模式（无硬件）') : ''}`, 'on');
    // 状态徽标只说连接状态；「演示模式（无硬件）」由旁边那个徽标单独表达（别重复两遍）
    setPill(T('已连接'), 'ok');
    updateDevicePill();                       // 连上了 → 设备徽标才显示 Zookee · 串口
    $('#dbg-pill-demo')?.classList.toggle('hidden', !r.demo);
    $('#dbg-connect').disabled = true;
    $('#dbg-disconnect').disabled = false;
    await readSignalParams();
    await readVoltage();
    addComm('sys', T('已连接') + ` ${r.port || port}`);
  }

  async function disconnectZookee() {
    const a = api();
    stopAcq();
    await a?.zookeeDisconnect?.();
    D.connected = false;
    setZkState(T('未连接'), 'off');
    setPill(T('未连接'), '');
    updateDevicePill();                       // 断开 → 设备徽标回到「未连接」
    $('#dbg-pill-demo')?.classList.add('hidden');
    $('#dbg-connect').disabled = false;
    $('#dbg-disconnect').disabled = true;
    addComm('sys', T('已断开'));
  }

  /**
   * 串口状态：不再往栏里写文字，改成「串口」旁边那枚圆点（和 AI 面板同一套 .ai-dot）。
   * off=灰（未连接）/ busy=黄（连接中）/ on=绿（已连接）/ err=红（失败）；文案进 title。
   * 用户 2026-09-28：「不要未连接三个字，在串口旁边用和 AI 界面一样的灰色圆形、黄色圆形、
   * 绿色圆形、红色圆形表示状态」。
   */
  function setZkState(text, state) {
    const dot = $('#dbg-zk-dot');
    if (!dot) return;
    dot.dataset.state = state || 'off';
    dot.title = String(text || '');
  }

  /**
   * M2K 状态：同样不在栏里写字 —— 用户 2026-10-11「不用下面的这个说明，使用红黄绿圆球表示状态」。
   * off=灰（未扫描 / Scopy 就绪）、busy=黄（扫描中）、on=绿（扫到设备）、err=红（没扫到、读树失败）；文案进 title。
   */
  function setM2kState(text, state) {
    const dot = $('#dbg-m2k-dot');
    if (!dot) return;
    dot.dataset.state = state || 'off';
    dot.title = String(text || '');
  }

  /* 上一次 IIO 扫描的时间：TTL 内不再自动重扫（两个设备来回切不再反复冻住主进程）。 */
  const M2K_SCAN_TTL = 60000;
  function m2kScanStale() {
    return !D.m2kScanAt || (Date.now() - D.m2kScanAt) > M2K_SCAN_TTL;
  }

  function setPill(text, kind) {
    const el = $('#dbg-pill-state');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('ok', 'warn', 'err');
    if (kind) el.classList.add(kind);
  }

  /**
   * 连接状态牌（2026-11-19 用户：「器件连接上后，仍然显示未连接」）——
   * 这枚牌子原来只有 Zookee 断开流程会写一次，M2K 路径没人碰它，永远停在「未连接」。
   * 现在跟随当前设备的真实状态：M2K=扫到设备树，Zookee=串口已连。
   */
  function updateConnPill() {
    const ready = deviceReady();
    setPill(ready ? T('已连接') : T('未连接'), ready ? 'ok' : '');
  }

  /* ---------------------------------------------------------------- Zookee 读取 */

  async function writeOscCfg() {
    const a = api();
    if (!a || !D.connected) return;
    D.tbIndex = Number($('#dbg-tb')?.value ?? D.tbIndex);
    D.vdIndex = Number($('#dbg-vd')?.value ?? D.vdIndex);
    await a.zookeeSet({ what: 'osc', timebase: D.tbIndex, vdiv: D.vdIndex });
  }

  async function setSpecFreq(idx) {
    D.specIndex = idx;
    const a = api();
    if (!a || !D.connected) return;
    await a.zookeeSet({ what: 'spec', freq: idx });
  }

  async function readOsc() {
    const a = api();
    if (!a || !D.connected) return null;
    const r = await a.zookeeRead({ what: 'osc' });
    if (r && r.ok) D.osc = r;
    return r;
  }

  async function readSpec() {
    const a = api();
    if (!a || !D.connected) return null;
    const r = await a.zookeeRead({ what: 'spec' });
    if (r && r.ok) D.spec = r;
    return r;
  }

  async function readSignalParams() {
    const a = api();
    if (!a || !D.connected) return;
    const w = await a.zookeeRead({ what: 'wave' });
    if (w && w.ok) {
      D.wave = w;
      $('#dbg-sig-vpp').value = fmt(w.vpp, 2);
      $('#dbg-sig-freq').value = fmt(w.freq, 0);
      $('#dbg-sig-off').value = fmt(w.offset, 2);
      $('#dbg-sig-duty').value = fmt(w.duty, 1);
      $('#dbg-sig-type').value = String(w.waveType);
    }
    const p = await a.zookeeRead({ what: 'pwm' });
    if (p && p.ok) {
      D.pwm = p;
      $('#dbg-pwm-freq').value = fmt(p.freq, 0);
      $('#dbg-pwm-duty').value = fmt(p.duty, 1);
    }
    renderSignalKv();
  }

  async function applySignal() {
    const a = api();
    if (!a) return;
    if (!D.connected) { toastOf(T('请先连接设备'), 'err'); return; }
    const payload = {
      what: 'wave',
      wave_type: Number($('#dbg-sig-type').value),
      vpp: Number($('#dbg-sig-vpp').value),
      freq: Number($('#dbg-sig-freq').value),
      offset: Number($('#dbg-sig-off').value),
      duty: Number($('#dbg-sig-duty').value),
    };
    const r = await a.zookeeSet(payload);
    if (!r || !r.ok) { toastOf(String((r && r.error) || T('设置失败')), 'err'); return; }
    toastOf(T('已下发信号参数'));
    await readSignalParams();
  }

  async function applyPwm() {
    const a = api();
    if (!a) return;
    if (!D.connected) { toastOf(T('请先连接设备'), 'err'); return; }
    const r = await a.zookeeSet({
      what: 'pwm',
      freq: Number($('#dbg-pwm-freq').value),
      duty: Number($('#dbg-pwm-duty').value),
    });
    if (!r || !r.ok) { toastOf(String((r && r.error) || T('设置失败')), 'err'); return; }
    toastOf(T('已下发 PWM 参数'));
    await readSignalParams();
  }

  async function applyPsu() {
    const a = api();
    if (!a) return;
    if (!D.connected) { toastOf(T('请先连接设备'), 'err'); return; }
    const v = Number($('#dbg-psu-set').value);
    const r = await a.zookeeSet({ what: 'power', value: v });
    if (!r || !r.ok) { toastOf(String((r && r.error) || T('设置失败')), 'err'); return; }
    toastOf(T('电源已设置') + ` ${v} V`);
    await readPsu();
  }

  /* ---------------------------------------------------------------- M2K（Scopy） */

  async function m2kScan() {
    const a = api();
    if (!a) return;
    if (D.m2kScanning) return;            // 正在扫就别叠第二次（连点也不会排队）
    D.m2kScanning = true;
    setM2kState(T('扫描中…'), 'busy');     // 黄
    try {
      const s = await a.m2kScan();
      D.m2kScanAt = Date.now();
      if (s && s.contexts && s.contexts.length) {
        D.uri = s.contexts[0].uri;
        $('#dbg-m2k-uri').value = D.uri;
        setM2kState(`${D.uri} · ${s.contexts[0].description || ''}`.trim(), 'on');   // 绿
        await m2kTree();
      } else {
        const uri = $('#dbg-m2k-uri')?.value || 'usb:';
        setM2kState((s && s.note) || T('没扫描到设备'), 'err');                       // 红（文案进 title）
        if (uri && uri !== 'usb:') { D.uri = uri; await m2kTree(); }
      }
    } finally {
      D.m2kScanning = false;
    }
  }

  async function m2kTree() {
    const a = api();
    if (!a) return;
    const r = await a.m2kTree({ uri: D.uri });
    if (!r || !r.ok) {
      setM2kState(String((r && r.error) || T('读取设备树失败')), 'err');
      D.tree = [];                            // 读不到 = 没连上，徽标别继续挂着 M2K · Scopy
      updateDevicePill();
      return;
    }
    D.tree = r.devices || [];
    updateDevicePill();                       // M2K 读到设备树 → 徽标才显示 M2K · Scopy
    const names = D.tree.map((d) => d.name || d.id);
    setM2kState(`${D.uri} · ${names.length} ${T('个设备')}`, 'on');
    const pre = window.__dbgPresets || null;
    // 波形页不再选设备/通道（2026-11-11）：认出 m2k-adc、读当前采样率、铺时基/电压档位选项
    const adc = D.tree.find((d) => (d.name || d.id) === 'm2k-adc') || D.tree[0];
    const fsAttr = ((adc && adc.attributes) || []).find((x) => x.name === 'sampling_frequency');
    D.m2kFs = fsAttr ? Number(fsAttr.value) || 0 : 0;
    fillM2kWaveSelects();
    // 兜底（2026-11-11）：树里没解析到采样率就直接读一次设备属性 —— 时间轴要有 fs 才能换算
    if (!D.m2kFs) {
      const cr = await a.m2kCommand({ tool: 'iio_attr.exe', args: ['-u', D.uri, '-d', (adc && (adc.name || adc.id)) || 'm2k-adc', 'sampling_frequency', '-q'] });
      const num = Number(String((cr && cr.stdout) || '').trim());
      if (Number.isFinite(num) && num > 0) { D.m2kFs = num; fillM2kWaveSelects(); }
    }
    const ins = D.tree.filter((d) => (d.channels || []).some((c) => c.type === 'input'));
    const outs = D.tree.filter((d) => (d.channels || []).some((c) => c.type === 'output'));
    fillSelect($('#dbg-m2k-vdev'), (ins.length ? ins : D.tree).map((d) => ({ value: d.name || d.id, label: d.name || d.id })), null);
    fillSelect($('#dbg-m2k-ddev'), (outs.length ? outs : D.tree).map((d) => ({ value: d.name || d.id, label: d.name || d.id })), null);
    fillSelect($('#dbg-m2k-sdev'), (outs.length ? outs : D.tree).map((d) => ({ value: d.name || d.id, label: d.name || d.id })), null);
    fillM2kChannels('v');
    fillM2kChannels('d');
    fillM2kChannels('s');
    if (pre) D.presets = pre;
  }

  function channelsOf(devName) {
    const d = (D.tree || []).find((x) => (x.name || x.id) === devName);
    return d ? d.channels || [] : [];
  }

  /** 波形页 M2K 参数下拉（2026-11-11 用户）：时基 = 采样率的另一种说法（1000 点 ÷ 10 格），
   *  6 档恰好整数：1us/10us/100us/1ms/10ms/100ms 每格；电压档位 = 纵向显示档（自动＝跟随波形）。 */
  const M2K_TB = [
    { label: '1us', fs: 100000000 }, { label: '10us', fs: 10000000 }, { label: '100us', fs: 1000000 },
    { label: '1ms', fs: 100000 }, { label: '10ms', fs: 10000 }, { label: '100ms', fs: 1000 },
  ];
  function fillM2kWaveSelects() {
    const tb = $('#dbg-m2k-tb');
    if (tb && !tb.options.length) {
      M2K_TB.forEach((t) => {
        const o = document.createElement('option');
        o.value = t.label; o.textContent = t.label;
        tb.appendChild(o);
      });
    }
    const cur = M2K_TB.find((t) => t.fs === Number(D.m2kFs)) || M2K_TB[0];
    if (tb) tb.value = cur.label;
    const vd = $('#dbg-m2k-vd');
    if (vd && !vd.options.length) {
      ['自动', '50mV', '100mV', '200mV', '500mV', '1V', '2V', '5V', '10V'].forEach((v) => {
        const o = document.createElement('option');
        o.value = v; o.textContent = v;
        vd.appendChild(o);
      });
    }
  }

  function fillM2kChannels(which) {
    if (!D.tree) return;
    if (which === 'v') {
      const dev = $('#dbg-m2k-vdev')?.value;
      fillSelect($('#dbg-m2k-vch'), channelsOf(dev).map((c) => ({ value: c.id, label: c.id })), null);
    }
    if (which === 'd') {
      const dev = $('#dbg-m2k-ddev')?.value;
      fillSelect($('#dbg-m2k-dch'), channelsOf(dev).map((c) => ({ value: c.id, label: c.id })), null);
    }
    if (which === 's') {
      const dev = $('#dbg-m2k-sdev')?.value;
      fillSelect($('#dbg-m2k-sch'), channelsOf(dev).map((c) => ({ value: c.id, label: c.id })), null);
    }
  }

  /** M2K 波形采集（2026-11-11 用户：「不需要选择设备、通道和点数」）：
   *  设备固定 m2k-adc、通道取前两路输入、点数固定 1000 —— 配上 6 档采样率正好是
   *  1us/10us/100us/1ms/10ms/100ms 每格的整数时基（1000 点 ÷ 10 格）。 */
  async function m2kCapture() {
    const a = api();
    if (!a) return null;
    const dev = (D.tree || []).find((d) => (d.name || d.id) === 'm2k-adc') || (D.tree || [])[0] || {};
    const chs = (dev.channels || []).filter((c) => c.scan).slice(0, 2).map((c) => c.id);
    const r = await a.m2kCapture({
      uri: D.uri,
      device: dev.name || dev.id,
      channels: [...new Set(chs)],
      samples: 1000,
    });
    if (r && r.ok) D.m2k = r;
    return r;
  }

  /**
   * M2K「可调 DC」= 往外输出：按该输出通道的 scale 把目标伏特换成 raw 再写 attribute raw。
   * 只写 raw 不写 scale（scale 是量程常量，不是设定值）；写完读回一次，界面显示的是真值。
   */
  async function applyPsuM2k() {
    const a = api();
    if (!a) return;
    if (!D.tree) { toastOf(T('请先扫描 M2K 设备'), 'err'); return; }
    const dev = $('#dbg-m2k-ddev')?.value;
    const ch = $('#dbg-m2k-dch')?.value;
    const want = Number($('#dbg-psu-m2k-v')?.value);
    if (!dev || !ch || !Number.isFinite(want)) { toastOf(T('请先选输出通道并填电压'), 'err'); return; }
    const cur = await a.m2kRead({ uri: D.uri, device: dev, channel: ch });
    if (!cur || !cur.ok || cur.scale == null) { toastOf(String((cur && cur.error) || T('读通道量程失败')), 'err'); return; }
    const raw = Math.round(want / cur.scale);
    const w = await a.m2kWrite({ uri: D.uri, device: dev, channel: ch, attr: 'raw', value: raw });
    if (!w || !w.ok) { toastOf(String((w && w.error) || T('写入失败')), 'err'); return; }
    // 双路跟踪（2026-11-25 Scopy「两路可跟踪输出」）：勾上后另一路写同值（v0↔v1）
    if ($('#dbg-psu-track')?.checked) {
      const other = ch === 'v0' ? 'v1' : ch === 'v1' ? 'v0' : '';
      if (other) {
        const cur2 = await a.m2kRead({ uri: D.uri, device: dev, channel: other });
        if (cur2 && cur2.ok && cur2.scale != null) {
          await a.m2kWrite({ uri: D.uri, device: dev, channel: other, attr: 'raw', value: Math.round(want / cur2.scale) });
        }
      }
    }
    toastOf(T('已输出') + ` ${want} V（raw ${raw}）`);
    await readPsu();
  }

  /**
   * M2K 信号源常数输出（2026-11-25 Scopy「constant 模式」补全）：按 dac 通道 scale 把目标伏特
   * 换成 raw 写 attribute raw。波形发生（正弦/方波/自定义）需要 libm2k 缓冲推送，iio 层只到
   * raw/scale —— 本轮不做（诚实边界，见交付说明）。
   */
  async function applySigM2k() {
    const a = api();
    if (!a) return;
    if (!D.tree) { toastOf(T('请先扫描 M2K 设备'), 'err'); return; }
    const dev = $('#dbg-m2k-sdev')?.value;
    const ch = $('#dbg-m2k-sch')?.value;
    const want = Number($('#dbg-m2k-sv')?.value);
    if (!dev || !ch || !Number.isFinite(want)) { toastOf(T('请先选输出通道并填电压'), 'err'); return; }
    const cur = await a.m2kRead({ uri: D.uri, device: dev, channel: ch });
    if (!cur || !cur.ok || cur.scale == null) { toastOf(String((cur && cur.error) || T('读通道量程失败')), 'err'); return; }
    const raw = Math.round(want / cur.scale);
    const w = await a.m2kWrite({ uri: D.uri, device: dev, channel: ch, attr: 'raw', value: raw });
    if (!w || !w.ok) { toastOf(String((w && w.error) || T('写入失败')), 'err'); return; }
    toastOf(T('已输出') + ` ${want} V（raw ${raw}）`);
  }

  async function m2kRunCommand() {
    const a = api();
    if (!a) return;
    const line = String($('#dbg-m2k-cmd')?.value || '').trim();
    if (!line) return;
    const parts = line.split(/\s+/);
    const tool = parts.shift();
    addComm('tx', line);
    const r = await a.m2kCommand({ tool, args: parts });
    const out = [r && r.stdout, r && r.stderr, r && r.error].filter(Boolean).join('\n').trim();
    addComm('rx', out || T('（无输出）'));
  }

  async function m2kLaunch() {
    const a = api();
    if (!a) return;
    const r = await a.m2kLaunch();
    toastOf(r && r.ok ? T('已打开 Scopy') : String((r && r.error) || T('打开失败')), r && r.ok ? undefined : 'err');
  }

  /* ---------------------------------------------------------------- 采集循环 */

  function toggleAcq() {
    if (D.acq) stopAcq();
    else startAcq();
  }

  function startAcq() {
    if (D.device === 'zookee' && !D.connected) { toastOf(T('请先连接设备'), 'err'); return; }
    if (D.device === 'm2k' && !D.tree) { toastOf(T('请先扫描 M2K 设备'), 'err'); return; }
    D.acq = true;
    D.t0 = Date.now();
    const btn = $('#dbg-acq');
    if (btn) btn.textContent = T('停止采集');
    writeOscCfg();
    tick();
  }

  function stopAcq() {
    D.acq = false;
    if (D.timer) { clearTimeout(D.timer); D.timer = null; }
    const btn = $('#dbg-acq');
    if (btn) btn.textContent = T('开始采集');
  }

  async function tick() {
    if (!D.acq) return;
    if (D.busy) { schedule(120); return; }
    D.busy = true;
    try {
      if (D.device === 'zookee') {
        const r = await readOsc();
        if (r && r.ok) { drawWave(); renderReadout(); renderVoltFromOsc(); }
        else if (r && r.error) { addComm('sys', String(r.error)); }
        if (D.pane === 'spec') { const s = await readSpec(); if (s && s.ok) drawSpec(); }
        const p = await api()?.zookeeRead?.({ what: 'power' });
        if (p && p.ok) renderPsu(p.voltage, T('Zookee 电源输出'));
      } else {
        const r = await m2kCapture();
        if (r && r.ok) { drawWave(); renderReadout(); renderVoltFromOsc(); }
        else if (r && r.error) { addComm('sys', String(r.error)); }
      }
    } finally {
      D.busy = false;
    }
    schedule(300);
  }

  function schedule(ms) {
    if (!D.acq) return;
    if (D.timer) clearTimeout(D.timer);
    D.timer = setTimeout(tick, ms);
  }

  /* ---------------------------------------------------------------- 画图 */

  function waveSeries() {
    const show1 = !!$('#dbg-ch1')?.checked;
    const show2 = !!$('#dbg-ch2')?.checked;
    if (D.device === 'm2k') {
      const m = D.m2k;
      if (!m || !m.ok) return [];
      const out = [];
      (m.channels || []).forEach((c, i) => {
        if (i === 0 && !show1) return;
        if (i === 1 && !show2) return;
        out.push({ name: `CH${i + 1} ${c.id}`, color: i === 0 ? '#4ec9b0' : '#c586c0', data: (c.volts && c.volts.length ? c.volts : c.raw).map((v) => (c.volts && c.volts.length ? v * 1000 : v)), unit: c.volts && c.volts.length ? 'mV' : 'code' });
      });
      return out;
    }
    const o = D.osc;
    if (!o || !o.ok) return [];
    const out = [];
    if (show1) out.push({ name: 'CH1', color: '#4ec9b0', data: o.ch1Mv || [], unit: 'mV' });
    if (show2) out.push({ name: 'CH2', color: '#c586c0', data: o.ch2Mv || [], unit: 'mV' });
    return out;
  }

  /* ==================== 示波器显示链（Scopy 对齐，2026-11-25 补全） ====================
   * 通道：垂直偏移（Scopy Vertical Position）/ 软件 AC 耦合 / 探头衰减 1x·10x；
   * 触发：源/边沿/电平/迟滞/模式 —— 软件触发＝按过平点对齐整帧（Scopy 同款语义：
   *   普通模式无触发保持旧帧，自动模式自由跑）；
   * 拖线（Scopy 官方交互实测口径）：右端蓝色手柄=触发电平、plot 左侧通道色手柄=垂直偏移；
   *   游标线另有端部拖动（bindCursors）。（门设置 2026-11-25 应用户要求删除。） */
  D.chDisp = D.chDisp || [
    { off: 0, couple: 'DC', probe: 1 },
    { off: 0, couple: 'DC', probe: 1 },
  ];
  D.trig = D.trig || { src: 0, edge: 'rise', level: 0, hyst: 0.05, mode: 'auto' };

  /** 原始序列（未变换）——Autoset 用它估幅度/偏移。 */
  function dispSeries() {
    return applyScope(waveSeries());
  }

  function applyScope(series) {
    if (D.device !== 'm2k' || !series.length) return series;
    const out = series.map((s, i) => {
      const c = D.chDisp[i] || D.chDisp[0];
      let data = s.data.map((v) => (Number.isFinite(v) ? v * (Number(c.probe) === 10 ? 10 : 1) + Number(c.off || 0) * 1000 : v));
      if (c.couple === 'AC') {
        const fin = data.filter(Number.isFinite);
        const mean = fin.reduce((a, b) => a + b, 0) / (fin.length || 1);
        data = data.map((v) => (Number.isFinite(v) ? v - mean : v));
      }
      return Object.assign({}, s, { data });
    });
    const t = D.trig;
    const src = t.src >= 0 ? out[t.src] : null;
    if (src && src.data.length > 2) {
      const lvl = Number(t.level) * 1000;
      const hyst = Math.max(1, Math.abs(Number(t.hyst) || 0) * 1000);
      const d = src.data;
      // 施密特触发（Scopy 迟滞语义）：先走到「电平-迟滞」以下武装，再向上过电平才触发；
      // 直接比较相邻两点会被采样步长卡死（最大斜率恰等于迟滞时永不满足）。
      let idx = -1;
      let armed = t.edge !== 'rise';
      for (let i = 1; i < d.length; i++) {
        const a = d[i - 1], b = d[i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        if (t.edge === 'rise') {
          if (!armed) { if (b < lvl - hyst) armed = true; continue; }
          if (a < lvl && b >= lvl) { idx = i; break; }
        } else {
          if (!armed) { if (b > lvl + hyst) armed = true; continue; }
          if (a > lvl && b <= lvl) { idx = i; break; }
        }
      }
      if (idx > 0) {
        D.trigHit = true;
        const sliced = out.map((s) => Object.assign({}, s, { data: s.data.slice(idx) }));
        D.trigHold = sliced;
        return sliced;
      }
      D.trigHit = false;
      if (t.mode === 'normal' && D.trigHold) return D.trigHold;
    }
    return out;
  }

  /** 画布上的两类拖线手柄（Scopy 式）：偏移（左、通道色）/ 触发电平（右端蓝）。 */
  function drawScopeOverlays(ctx, g) {
    if (D.device !== 'm2k') return;
    const toY = g.toY;
    D.scopePx = { x0: g.x0, y0: g.y0, plotW: g.plotW, plotH: g.plotH, offY: [null, null], trigY: null };
    [0, 1].forEach((i) => {
      const shown = i === 0 ? $('#dbg-ch1')?.checked : $('#dbg-ch2')?.checked;
      if (!shown) return;
      const y = toY(Number(D.chDisp[i].off || 0) * 1000);
      const x = g.x0 - 24;
      ctx.fillStyle = i === 0 ? '#4ec9b0' : '#c586c0';
      ctx.fillRect(x, y - 7, 15, 14);
      ctx.fillStyle = '#111';
      ctx.fillRect(x + 3, y - 1, 9, 2);
      D.scopePx.offY[i] = y;
    });
    const t = D.trig;
    if (t.src >= 0) {
      const y = toY(Number(t.level) * 1000);
      ctx.strokeStyle = '#4d9fff';
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(g.x0, y);
      ctx.lineTo(g.x0 + g.plotW, y);
      ctx.stroke();
      ctx.setLineDash([]);
      // 右端手柄：方块（2026-11-26 用户「变成方块，而不是三角形」）
      const hx = g.x0 + g.plotW;
      ctx.fillStyle = '#4d9fff';
      ctx.fillRect(hx - 12, y - 7, 14, 14);
      D.scopePx.trigY = y;
    }
    // 偏移拖动引导虚线（2026-11-26 用户：拖动时显示虚线；松手后第 2 秒起、5 秒内渐隐）
    [0, 1].forEach((i) => {
      const g0 = D.offGuide ? D.offGuide[i] : null;
      if (!g0) return;
      const e = g0 === 'drag' ? 0 : Date.now() - g0;
      if (e > 5000) { D.offGuide[i] = null; return; }
      const alpha = e < 2000 ? 1 : 1 - (e - 2000) / 3000;
      const y = toY(Number(D.chDisp[i].off || 0) * 1000);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = i === 0 ? '#4ec9b0' : '#c586c0';
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(g.x0, y);
      ctx.lineTo(g.x0 + g.plotW, y);
      ctx.stroke();
      ctx.restore();
    });
  }

  /** 拖线交互：命中 18px 内的手柄就进入拖动（电平/偏移），拖动即改参数并同步输入框。 */
  let scopeDrag = null;
  /** 松手后引导虚线渐隐：第 2 秒起 3 秒内淡出（拖动中是 'drag' 全显）。
   *  定时重画驱动渐隐动画；新一轮拖动会顶掉旧计时。 */
  let offFadeTimer = null;
  function startOffFade(i) {
    D.offGuide = D.offGuide || [null, null];
    D.offGuide[i] = Date.now();
    if (offFadeTimer) clearInterval(offFadeTimer);
    const t0 = Date.now();
    offFadeTimer = setInterval(() => {
      drawWave();
      if (Date.now() - t0 > 5500) { clearInterval(offFadeTimer); offFadeTimer = null; }
    }, 150);
  }
  function bindPlotHandles(cv) {
    if (!cv || cv.dataset.scopeDrag === '1') return;
    cv.dataset.scopeDrag = '1';
    cv.addEventListener('mousedown', (ev) => {
      if (D.device !== 'm2k' || !D.scopePx) return;
      const r = cv.getBoundingClientRect();
      const px = ev.clientX - r.left, py = ev.clientY - r.top;
      const p = D.scopePx;
      const cands = [];
      if (p.trigY != null) cands.push({ k: 'trig', d: Math.hypot(px - (p.x0 + p.plotW), py - p.trigY) });
      (p.offY || []).forEach((y, i) => { if (y != null) cands.push({ k: 'off' + i, d: Math.hypot(px - (p.x0 - 16), py - y) }); });
      cands.sort((a, b) => a.d - b.d);
      if (!cands.length || cands[0].d > 18) return;
      scopeDrag = cands[0].k;
      ev.preventDefault();
    });
    window.addEventListener('mousemove', (ev) => {
      if (!scopeDrag || !D.scopePx) return;
      const r = cv.getBoundingClientRect();
      const px = ev.clientX - r.left, py = ev.clientY - r.top;
      const p = D.scopePx;
      const half = Number(D.cursorHalf) || 1000;
      const toV = () => ((p.y0 + p.plotH / 2 - py) / (p.plotH / 2)) * half / 1000;
      if (scopeDrag === 'trig') {
        D.trig.level = Number(toV().toFixed(3));
        const inp = $('#dbg-trig-lvl'); if (inp) inp.value = D.trig.level;
      } else if (scopeDrag[0] === 'o') {
        const i = Number(scopeDrag.slice(3));
        D.chDisp[i].off = Number(toV().toFixed(3));
        const inp = $(i === 0 ? '#dbg-off1' : '#dbg-off2'); if (inp) inp.value = D.chDisp[i].off;
        D.offGuide = D.offGuide || [null, null];
        D.offGuide[i] = 'drag'; // 拖动中：引导虚线全显
      }
      drawWave();
      renderReadout();
    });
    window.addEventListener('mouseup', () => {
      if (scopeDrag && scopeDrag[0] === 'o') startOffFade(Number(scopeDrag.slice(3)));
      scopeDrag = null;
    });
  }

  /** Autoset（Scopy：自动调 offset/range/trigger）：偏移居中、档位按半幅选、触发源取大幅通道、电平 0。 */
  function scopeAutoset() {
    const raw = waveSeries();
    if (D.device !== 'm2k' || !raw.length) { toastOf(T('请先采集波形'), 'err'); return; }
    fillM2kWaveSelects(); // 档位下拉没选项时先补（空下拉写不进 value）
    const VD = ['50mV', '100mV', '200mV', '500mV', '1V', '2V', '5V', '10V'];
    let bestHalf = 0, bestCh = 0;
    raw.forEach((s, i) => {
      const fin = s.data.filter(Number.isFinite);
      if (!fin.length || i > 1) return;
      const mn = Math.min.apply(null, fin), mx = Math.max.apply(null, fin);
      const midV = (mx + mn) / 2 / 1000;
      D.chDisp[i].off = Number((-midV).toFixed(3));
      D.chDisp[i].couple = 'DC';
      const inp = $(i === 0 ? '#dbg-off1' : '#dbg-off2'); if (inp) inp.value = D.chDisp[i].off;
      const cpl = $(i === 0 ? '#dbg-cpl1' : '#dbg-cpl2'); if (cpl) cpl.value = 'DC';
      const halfV = (mx - mn) / 2 / 1000;
      if (halfV > bestHalf) { bestHalf = halfV; bestCh = i; }
    });
    const need = Math.max(0.05, bestHalf * 1.2);
    const pick = VD.filter((v) => parseUnit(v) * 4 >= need)[0] || '10V';
    const vd = $('#dbg-m2k-vd'); if (vd) vd.value = pick;
    D.trig.src = bestCh;
    D.trig.edge = 'rise';
    D.trig.level = 0;
    D.trig.mode = 'auto';
    const ts = $('#dbg-trig-src'); if (ts) ts.value = String(bestCh);
    const te = $('#dbg-trig-edge'); if (te) te.value = 'rise';
    const tl = $('#dbg-trig-lvl'); if (tl) tl.value = '0';
    const tm = $('#dbg-trig-mode'); if (tm) tm.value = 'auto';
    toastOf(T('Autoset 完成'));
    drawWave();
    renderReadout();
  }

  /* 画布清晰度（用户 2026-09-28「优化显示清晰度」）：
     画布宽度写在 HTML 属性上（1040×560）但 CSS 是 width:100%，窗口一宽就被拉伸放大 → 糊；
     而且 backing store 没乘 devicePixelRatio，在 2 倍屏上等于又放大一遍。现在每次画之前按
     「实际显示尺寸 × dpr」重设 backing store，再把 context 按 dpr 缩放，后续全部按 CSS px 画。 */
  function fitCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const r = cv.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(r.width || 1040));
    const cssH = Math.max(1, Math.round(r.height || (cssW * 560) / 1040));
    const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, W: cssW, H: cssH, dpr };
  }
  /** 给 ResizeObserver 用：backing store 和「显示尺寸 × dpr」对不上才需要重画（否则会自激）。 */
  function canvasNeedsRefit(cv) {
    const dpr = window.devicePixelRatio || 1;
    const r = cv.getBoundingClientRect();
    return cv.width !== Math.round(r.width * dpr) || cv.height !== Math.round(r.height * dpr);
  }

  function drawWave() {
    const cv = $('#dbg-canvas');
    if (!cv) return;
    const { ctx, W, H } = fitCanvas(cv);
    const bg = css('--bg-editor', '#1e1e1e');
    const grid = css('--border', '#3c3c3c');
    const dim = css('--text-dim', '#858585');
    const text = css('--text', '#cccccc');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const padL = 54, padR = 12, padT = 16, padB = 26;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const x0 = padL, y0 = padT;

    // 网格：10 列 / 8 行（和真实示波器一致：10 格宽、8 格高）
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= 10; i++) {
      const x = x0 + (plotW * i) / 10;
      ctx.moveTo(Math.round(x) + 0.5, y0);
      ctx.lineTo(Math.round(x) + 0.5, y0 + plotH);
    }
    for (let j = 0; j <= 8; j++) {
      const y = y0 + (plotH * j) / 8;
      ctx.moveTo(x0, Math.round(y) + 0.5);
      ctx.lineTo(x0 + plotW, Math.round(y) + 0.5);
    }
    ctx.stroke();
    // 中线
    ctx.strokeStyle = dim;
    ctx.beginPath();
    ctx.moveTo(x0, Math.round(y0 + plotH / 2) + 0.5);
    ctx.lineTo(x0 + plotW, Math.round(y0 + plotH / 2) + 0.5);
    ctx.stroke();

    const series = dispSeries();
    const tbIdx = Number($('#dbg-tb')?.value ?? 9);
    const tbLabels = D.tables.timebase || [];
    const tbSec = parseUnit(tbLabels[tbIdx] || '1ms');

    // 纵向：Zookee 用电压档（±4 格固定）；M2K 用「电压档位」下拉 —— 自动＝跟随波形，
    // 选档＝按档位固定（2026-11-11 用户把档位挪到底部参数设置区）
    let half;
    const m2kVd = D.device === 'm2k' ? String($('#dbg-m2k-vd')?.value || '自动') : '';
    if (D.device === 'zookee') {
      const vdivLabels = D.tables.vdiv || [];
      half = parseUnit(vdivLabels[Number($('#dbg-vd')?.value ?? 4)] || '1V') * 1000 * 4;
    } else if (m2kVd !== '自动') {
      half = parseUnit(m2kVd) * 1000 * 4;
    } else {
      let max = 0;
      series.forEach((s) => s.data.forEach((v) => { if (Number.isFinite(v)) max = Math.max(max, Math.abs(v)); }));
      half = max * 1.15 || 1000;
    }
    D.cursorHalf = half;
    const toY = (v) => y0 + plotH / 2 - (v / half) * (plotH / 2);

    // 刻度：左侧电压
    ctx.fillStyle = dim;
    ctx.font = '12px Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let j = 0; j <= 4; j++) {
      const v = half - (half / 2) * j;
      const y = y0 + (plotH * j) / 4;
      ctx.fillText(fmtMv(v), padL - 8, y);
    }
    // 底部时间
    ctx.textBaseline = 'top';
    // 横轴时间窗：Zookee = 时基×10 格；M2K = 点数÷采样率（2026-11-11 按真实 fs 显示时间）
    const m2kN = (series[0]?.data.length) || 0;
    const totalSec = D.device === 'zookee' ? tbSec * 10 : (Number(D.m2kFs) > 0 ? m2kN / Number(D.m2kFs) : null);
    for (let i = 0; i <= 5; i++) {
      const x = x0 + (plotW * i) / 5;
      const label = totalSec ? fmtTime((totalSec * i) / 5) : String(Math.round(((series[0]?.data.length || 0) * i) / 5));
      // 末一个刻度原来居中画在右边界上，标签会被裁掉（截图里只剩「10.00」）→ 靠右对齐，正好贴住右边界
      const last = i === 5;
      ctx.textAlign = last ? 'right' : 'center';
      ctx.fillText(label, x, y0 + plotH + 6);
    }

    // 波形
    series.forEach((s) => {
      const n = s.data.length;
      if (!n) return;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = x0 + (plotW * i) / (n - 1 || 1);
        const y = toY(s.data[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });

    // 用户 2026-09-28：没数据时不写任何提示文案，空网格自己说话。

    ctx.fillStyle = text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = '12px "Segoe UI", "Microsoft YaHei", sans-serif';
    const legend = series.map((s, i) => `${extraLabel(s, i)}`).join('   ');
    if (legend) ctx.fillText(legend, x0 + 6, y0 + 4);
    if (D.cursor && D.cursor.on) drawCursors(ctx, { x0, y0, plotW, plotH });
    drawScopeOverlays(ctx, { x0, y0, plotW, plotH, toY });
  }

  function extraLabel(s, i) {
    const o = D.osc;
    if (D.device === 'zookee' && o) {
      const f = i === 0 ? o.freqCh1 : o.freqCh2;
      return `${s.name} ${f ? fmt(f, 1) + ' Hz' : ''}`;
    }
    const m = D.m2k;
    return m && m.ok ? `${s.name}` : s.name;
  }

  function fmtMv(mv) {
    const a = Math.abs(mv);
    if (a >= 1000) return (mv / 1000).toFixed(2) + ' V';
    return mv.toFixed(0) + ' mV';
  }

  function fmtTime(sec) {
    const a = Math.abs(sec);
    if (a >= 1) return sec.toFixed(2) + ' s';
    if (a >= 1e-3) return (sec * 1e3).toFixed(2) + ' ms';
    if (a >= 1e-6) return (sec * 1e6).toFixed(1) + ' µs';
    return (sec * 1e9).toFixed(0) + ' ns';
  }

  function parseUnit(label) {
    const m = String(label || '').match(/^([\d.]+)\s*(mV|V|us|µs|ms|s|kHz|Hz)?$/);
    if (!m) return 1;
    const n = Number(m[1]);
    switch (m[2]) {
      case 'mV': return n / 1000;
      case 'us': case 'µs': return n * 1e-6;
      case 'ms': return n * 1e-3;
      case 'kHz': return n * 1e3;
      default: return n;
    }
  }

  function drawSpec() {
    const cv = $('#dbg-spec-canvas');
    if (!cv) return;
    const { ctx, W, H } = fitCanvas(cv);
    ctx.fillStyle = css('--bg-editor', '#1e1e1e');
    ctx.fillRect(0, 0, W, H);
    const padL = 54, padR = 12, padT = 16, padB = 26;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const grid = css('--border', '#3c3c3c');
    const dim = css('--text-dim', '#858585');
    ctx.strokeStyle = grid;
    ctx.beginPath();
    for (let i = 0; i <= 8; i++) {
      const x = padL + (plotW * i) / 8;
      ctx.moveTo(Math.round(x) + 0.5, padT); ctx.lineTo(Math.round(x) + 0.5, padT + plotH);
    }
    for (let j = 0; j <= 8; j++) {
      const y = padT + (plotH * j) / 8;
      ctx.moveTo(padL, Math.round(y) + 0.5); ctx.lineTo(padL + plotW, Math.round(y) + 0.5);
    }
    ctx.stroke();

    if (D.device !== 'zookee') {
      ctx.fillStyle = dim;
      ctx.font = '13px "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(T('M2K 频谱请用 Scopy 的 Spectrum 工具；这里显示通道读数'), W / 2, H / 2);
      return;
    }
    const s = D.spec;
    const ch1 = (s && s.ch1) || [];
    const ch2 = (s && s.ch2) || [];
    if (!ch1.length) return;   // 用户 2026-09-28：没数据就不写提示，只留网格
    const all = ch1.concat(ch2).filter((v) => Number.isFinite(v));
    const hi = Math.ceil(Math.max(...all) / 10) * 10;
    const lo = Math.floor(Math.min(...all) / 10) * 10;
    const toY = (v) => padT + plotH - ((v - lo) / ((hi - lo) || 1)) * plotH;
    ctx.fillStyle = dim;
    ctx.font = '12px Consolas, monospace';
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (let j = 0; j <= 4; j++) {
      const v = hi - ((hi - lo) / 4) * j;
      ctx.fillText(v.toFixed(0) + ' dB', padL - 8, padT + (plotH * j) / 4);
    }
    const draw = (arr, color) => {
      ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.beginPath();
      arr.forEach((v, i) => {
        const x = padL + (plotW * i) / ((arr.length - 1) || 1);
        const y = toY(v);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    };
    if ($('#dbg-ch1')?.checked) draw(ch1, '#4ec9b0');
    if ($('#dbg-ch2')?.checked) draw(ch2, '#c586c0');
    const ro = $('#dbg-spec-readout');
    if (ro) {
      const peak = (arr) => {
        let bi = 0;
        arr.forEach((v, i) => { if (v > arr[bi]) bi = i; });
        return { i: bi, v: arr[bi] };
      };
      const p1 = ch1.length ? peak(ch1) : null;
      const p2 = ch2.length ? peak(ch2) : null;
      ro.textContent = `CH1 ${p1 ? p1.v.toFixed(1) + ' dB @ bin ' + p1.i : '—'}    CH2 ${p2 ? p2.v.toFixed(1) + ' dB @ bin ' + p2.i : '—'}    ${T('频点')} ${D.tables.specFreq?.[D.specIndex] || ''}`;
    }
  }

  function stats(arr) {
    const a = (arr || []).filter((v) => Number.isFinite(v));
    if (!a.length) return null;
    let min = a[0], max = a[0], sum = 0;
    a.forEach((v) => { if (v < min) min = v; if (v > max) max = v; sum += v; });
    return { min, max, avg: sum / a.length, vpp: max - min, n: a.length };
  }

  /* ------------------------------------------------------------- 游标（2026-11-11 用户） */
  // 位置存归一化坐标（0..1 相对绘图区），窗口缩放不丢；y 同理
  D.cursor = D.cursor || { on: false, x1: 0.25, x2: 0.75, y1: 0.35, y2: 0.65 };

  function drawCursors(ctx, g) {
    const c = D.cursor;
    const accent = css('--accent', '#4ec9b0');
    const x1 = g.x0 + g.plotW * c.x1, x2 = g.x0 + g.plotW * c.x2;
    const y1 = g.y0 + g.plotH * c.y1, y2 = g.y0 + g.plotH * c.y2;
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1.2;
    ctx.font = '11px Consolas, monospace';
    ctx.fillStyle = accent;
    ctx.textBaseline = 'top';
    for (const [x, label] of [[x1, 'X1'], [x2, 'X2']]) {
      ctx.beginPath(); ctx.moveTo(x, g.y0); ctx.lineTo(x, g.y0 + g.plotH); ctx.stroke();
      ctx.setLineDash([]);
      ctx.textAlign = 'left';
      ctx.fillText(label, x + 3, g.y0 + 2);
      ctx.setLineDash([5, 4]);
    }
    for (const [y, label] of [[y1, 'Y1'], [y2, 'Y2']]) {
      ctx.beginPath(); ctx.moveTo(g.x0, y); ctx.lineTo(g.x0 + g.plotW, y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillText(label, g.x0 + 4, y + 2);
      ctx.setLineDash([5, 4]);
    }
    ctx.restore();
    D.cursorPx = { x1, x2, y1, y2, x0: g.x0, y0: g.y0, plotW: g.plotW, plotH: g.plotH };
  }

  let cursorDrag = null;
  function bindCursors(cv) {
    cv.addEventListener('mousedown', (ev) => {
      if (!(D.cursor && D.cursor.on && D.cursorPx)) return;
      const r = cv.getBoundingClientRect();
      const px = ev.clientX - r.left, py = ev.clientY - r.top;
      const p = D.cursorPx;
      const cands = [
        { k: 'x1', d: Math.abs(px - p.x1) }, { k: 'x2', d: Math.abs(px - p.x2) },
        { k: 'y1', d: Math.abs(py - p.y1) }, { k: 'y2', d: Math.abs(py - p.y2) },
      ].sort((a, b) => a.d - b.d);
      if (cands[0].d > 12) return;
      cursorDrag = cands[0].k;
      ev.preventDefault();
    });
    window.addEventListener('mousemove', (ev) => {
      if (!cursorDrag || !D.cursorPx) return;
      const r = cv.getBoundingClientRect();
      const px = ev.clientX - r.left, py = ev.clientY - r.top;
      const p = D.cursorPx;
      const clamp01 = (v) => Math.max(0, Math.min(1, v));
      if (cursorDrag[0] === 'x') D.cursor[cursorDrag] = clamp01((px - p.x0) / p.plotW);
      else D.cursor[cursorDrag] = clamp01((py - p.y0) / p.plotH);
      drawWave();
      renderReadout();
    });
    window.addEventListener('mouseup', () => { cursorDrag = null; });
  }

  function renderReadout() {
    const el = $('#dbg-readout');
    if (!el) return;
    const title = $('#dbg-meas-title');
    // 游标态：左面板显示游标参数（2026-11-11 用户：「左边显示测量参数或游标参数」）
    const c = D.cursor;
    if (c && c.on) {
      if (title) title.textContent = T('游标参数');
      const series = dispSeries();
      const n = series[0]?.data.length || 0;
      const fs = D.device === 'm2k' ? Number(D.m2kFs || 0) : 0;
      const totalSec = D.device === 'zookee'
        ? parseUnit((D.tables.timebase || [])[Number($('#dbg-tb')?.value ?? 9)] || '1ms') * 10
        : (fs > 0 ? n / fs : 0);
      const fmtX = (u) => (totalSec ? fmtTime(u * totalSec) : `${fmt(u * Math.max(0, n - 1), 1)} 点`);
      const dx = Math.abs(c.x2 - c.x1);
      const half = Number(D.cursorHalf) || 1000;
      const y1 = (0.5 - c.y1) * 2 * half;
      const y2 = (0.5 - c.y2) * 2 * half;
      const lines = [];
      lines.push(`X1 ${fmtX(c.x1)}   X2 ${fmtX(c.x2)}   ΔX ${fmtX(dx)}   1/ΔX ${dx > 0 && totalSec ? fmt(1 / (dx * totalSec), 2) + ' Hz' : '—'}`);
      lines.push(`Y1 ${fmtMv(y1)}   Y2 ${fmtMv(y2)}   ΔV ${fmtMv(Math.abs(y2 - y1))}`);
      el.textContent = lines.join('\n');
      return;
    }
    if (title) title.textContent = T('测量参数');
    const parts = [];
    if (D.device === 'zookee' && D.osc) {
      const s1 = stats(D.osc.ch1Mv), s2 = stats(D.osc.ch2Mv);
      parts.push(`CH1 ${s1 ? `${fmtMv(s1.avg)} 均值 · ${fmtMv(s1.vpp)} 峰峰 · ${s1.n} 点` : '—'}` + (D.osc.freqCh1 ? ` · ${fmt(D.osc.freqCh1, 1)} Hz` : ''));
      parts.push(`CH2 ${s2 ? `${fmtMv(s2.avg)} 均值 · ${fmtMv(s2.vpp)} 峰峰 · ${s2.n} 点` : '—'}` + (D.osc.freqCh2 ? ` · ${fmt(D.osc.freqCh2, 1)} Hz` : ''));
      parts.push(`时基 ${D.tables.timebase?.[Number($('#dbg-tb')?.value)] || ''} · 档位 ${D.tables.vdiv?.[Number($('#dbg-vd')?.value)] || ''}`);
    } else if (D.device === 'm2k' && D.m2k && D.m2k.ok) {
      // 测量统计走显示链（偏移/耦合/探头/触发后）
      const ss = dispSeries();
      ss.forEach((ch, i) => {
        const s = stats(ch.data);
        parts.push(`CH${i + 1} ${s ? `均值 ${fmt(s.avg / 1000, 3)} V · 峰峰 ${fmt(s.vpp / 1000, 3)} V · ${s.n} 点` : '—'}`);
      });
      if (Number(D.m2kFs) > 0) parts.push(`采样率 ${fmt(Number(D.m2kFs), 0)} S/s`);
    }
    // 用户 2026-09-28：没数据时留空（原『还没取到数据』文案已删）。
    el.textContent = parts.join('\n');
  }

  function renderSignalKv() {
    const el = $('#dbg-sig-kv');
    if (!el) return;
    const rows = [];
    if (D.wave) rows.push([T('波形'), D.wave.waveName], [T('幅度 Vpp'), fmt(D.wave.vpp, 2)], [T('频率 Hz'), fmt(D.wave.freq, 0)], [T('偏置 V'), fmt(D.wave.offset, 2)], [T('占空比 %'), fmt(D.wave.duty, 1)]);
    if (D.pwm) rows.push([T('PWM 频率 Hz'), fmt(D.pwm.freq, 0)], [T('PWM 占空比 %'), fmt(D.pwm.duty, 1)]);
    el.innerHTML = rows.length
      ? rows.map(([k, v]) => `<div class="dbg-kv-row"><span class="dim">${k}</span><span class="mono">${v}</span></div>`).join('')
      : `<span class="dim">${T('还没有读到参数')}</span>`;
  }

  function renderVoltage(v, label) {
    const big = $('#dbg-volt-big');
    if (big) big.textContent = v == null ? '—' : `${Number(v).toFixed(3)} V`;
    const sub = $('#dbg-volt-sub');
    if (sub) sub.textContent = label || '';
    D.lastVolt = { v, label: label || '' };
  }

  /**
   * 电压表取值：**和示波器读同一组输入引脚**（用户 2026-09-28）。
   * Zookee = 示波器的 CH1/CH2 采样（mV → V）；M2K = 所选 input 通道（adc）那一路波形。
   * 不再读电源模块（0x50）的读数 —— 那是「电源」页的事。
   */
  function voltSourceValue() {
    if (D.device === 'm2k') {
      const chs = (D.m2k && D.m2k.channels) || [];
      const want = $('#dbg-m2k-vch')?.value;
      const c = chs.find((x) => String(x.id) === String(want)) || chs[0];
      if (!c) return null;
      const arr = (c.volts && c.volts.length ? c.volts : c.raw || []).filter(Number.isFinite);
      if (!arr.length) return null;
      const st = stats(arr);
      return { v: Number(c.volts ? st.avg : st.avg * (c.scale || 1)), label: `${T('示波器输入')} ${c.id}`, extra: '' };
    }
    const o = D.osc;
    if (!o) return null;
    const idx = Number(D.voltCh) === 1 ? 1 : 0;
    const arr = (idx === 1 ? o.ch2Mv : o.ch1Mv) || [];
    const vals = arr.filter(Number.isFinite);
    if (!vals.length) return null;
    const st = stats(vals);
    return { v: st.avg / 1000, label: `${T('示波器探头')} CH${idx + 1}`, extra: `${T('峰峰')} ${(st.vpp / 1000).toFixed(3)} V` };
  }

  function renderVoltFromOsc() {
    const r = voltSourceValue();
    if (!r) return null;
    renderVoltage(r.v, r.extra ? `${r.label} · ${r.extra}` : r.label);
    return r;
  }

  function renderPsu(v, label) {
    const big = $('#dbg-psu-big');
    if (big) big.textContent = v == null ? '—' : `${Number(v).toFixed(3)} V`;
    const sub = $('#dbg-psu-sub');
    if (sub) sub.textContent = label || '';
    D.lastPsu = { v, label: label || '', device: D.device };
  }

  function renderComm() {
    const box = $('#dbg-comm-log');
    if (!box) return;
    const near = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    box.innerHTML = D.comm.map((l) => {
      const cls = l.dir === 'tx' ? 'tx' : l.dir === 'sys' ? 'sys' : 'rx';
      const tag = l.dir === 'tx' ? T('发') : l.dir === 'sys' ? '·' : T('收');
      const body = escapeHtml(l.text);
      return `<div class="dbg-comm-line ${cls}"><span class="dbg-comm-t mono dim">${l.t}</span><span class="dbg-comm-dir">${tag}</span><span class="dbg-comm-text mono">${body}</span></div>`;
    }).join('');
    if (near) box.scrollTop = box.scrollHeight;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function hexToText(hex) {
    const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
    let out = '';
    for (let i = 0; i + 1 < clean.length; i += 2) out += String.fromCharCode(parseInt(clean.substr(i, 2), 16));
    return out.replace(/[^\x20-\x7e\r\n\u4e00-\u9fff]/g, '.');
  }

  /* ---------------------------------------------------------------- 采集落盘 */

  async function captureShot() {
    const a = api();
    if (!a) return;
    if (!D.hwRoot) { toastOf(T('未关联硬件工程'), 'err'); return; }
    const cv = D.pane === 'spec' ? $('#dbg-spec-canvas') : $('#dbg-canvas');
    if (!cv) return;
    let dataUrl = '';
    try { dataUrl = cv.toDataURL('image/png'); } catch (e) { toastOf(T('画布导出失败'), 'err'); return; }
    const s1 = D.osc ? stats(D.osc.ch1Mv) : null;
    const s2 = D.osc ? stats(D.osc.ch2Mv) : null;
    const meta = {
      device: D.device === 'm2k' ? 'M2K / Scopy' : 'Zookee',
      demo: D.demo || false,
      pane: D.pane,
      timebase: D.tables.timebase?.[Number($('#dbg-tb')?.value)] || '',
      vdiv: D.tables.vdiv?.[Number($('#dbg-vd')?.value)] || '',
      freq1: D.osc ? D.osc.freqCh1 : null,
      freq2: D.osc ? D.osc.freqCh2 : null,
      samples: D.osc ? D.osc.samples : null,
      ch1AvgMv: s1 ? Number(s1.avg.toFixed(2)) : null,
      ch1VppMv: s1 ? Number(s1.vpp.toFixed(2)) : null,
      ch2AvgMv: s2 ? Number(s2.avg.toFixed(2)) : null,
      ch2VppMv: s2 ? Number(s2.vpp.toFixed(2)) : null,
      m2k: D.m2k ? { device: D.m2k.device, channels: D.m2k.channels.map((c) => c.id), samples: D.m2k.samples } : null,
      hwRoot: D.hwRoot,
    };
    const r = await a.saveWave({ hwRoot: D.hwRoot, name: D.device === 'm2k' ? 'M2K' : 'Zookee', dataUrl, meta });
    if (r && r.ok) { toastOf(T('波形已采集'), '', { title: r.file }); refreshRecords(); }
    else toastOf(String((r && r.error) || T('保存失败')), 'err');
  }

  async function readVoltage() {
    const a = api();
    if (!a) return null;
    if (D.device === 'm2k') {
      if (!D.tree) { toastOf(T('请先扫描 M2K 设备'), 'err'); return null; }
      const dev = $('#dbg-m2k-vdev')?.value;
      const ch = $('#dbg-m2k-vch')?.value;
      const r = await a.m2kRead({ uri: D.uri, device: dev, channel: ch });
      if (!r || !r.ok) { toastOf(String((r && r.error) || T('读取失败')), 'err'); return null; }
      renderVoltage(r.volts, `${dev} · ${ch}${r.scale != null ? ' · scale ' + r.scale : ''}`);
      D.lastVolt = { v: r.volts, label: `${dev} · ${ch}`, raw: r.raw, device: 'm2k' };
      return r;
    }
    if (!D.connected) { toastOf(T('请先连接设备'), 'err'); return null; }
    const r = await readOsc();                       // ← 走示波器那条读取路径（同一组引脚）
    if (!r || !r.ok) { toastOf(String((r && r.error) || T('读取失败')), 'err'); return null; }
    const m = renderVoltFromOsc();
    if (D.pane === 'wave') { drawWave(); renderReadout(); }
    if (!m) { toastOf(T('这一路还没采到点'), 'err'); return null; }
    return { ok: true, voltage: m.v, volts: m.v, source: 'osc' };
  }

  /** 电源页：读回设备当前实际输出（Zookee 0x50；M2K 读输出通道的 raw×scale）。 */
  async function readPsu() {
    const a = api();
    if (!a) return null;
    if (D.device === 'm2k') {
      if (!D.tree) { toastOf(T('请先扫描 M2K 设备'), 'err'); return null; }
      const dev = $('#dbg-m2k-ddev')?.value;
      const ch = $('#dbg-m2k-dch')?.value;
      if (!dev || !ch) { toastOf(T('请先选输出通道'), 'err'); return null; }
      const r = await a.m2kRead({ uri: D.uri, device: dev, channel: ch });
      if (!r || !r.ok) { toastOf(String((r && r.error) || T('读取失败')), 'err'); return null; }
      renderPsu(r.volts, `${dev} · ${ch}${r.scale != null ? ' · scale ' + r.scale + ' · raw ' + r.raw : ''}`);
      return { ok: true, volts: r.volts, voltage: r.volts };
    }
    if (!D.connected) { toastOf(T('请先连接设备'), 'err'); return null; }
    const r = await a.zookeeRead({ what: 'power' });
    if (!r || !r.ok) { toastOf(String((r && r.error) || T('读取失败')), 'err'); return null; }
    renderPsu(r.voltage, T('Zookee 电源输出'));
    return { ok: true, voltage: r.voltage, volts: r.voltage };
  }

  async function recordVoltage() {
    const a = api();
    if (!a) return;
    if (!D.hwRoot) { toastOf(T('未关联硬件工程'), 'err'); return; }
    const isPsu = D.pane === 'psu';
    const r = isPsu ? await readPsu() : await readVoltage();
    if (!r) return;
    const t = new Date().toLocaleTimeString('zh-CN');
    const label = isPsu ? T('电源输出') : ((D.lastVolt && D.lastVolt.label) || '');
    const rows = [[t, label, Number(r.voltage ?? r.volts).toFixed(4)]];
    D.volts.push({ t, ch: label, v: Number(r.voltage ?? r.volts) });
    renderVoltTable();
    const saved = await a.saveVoltage({
      hwRoot: D.hwRoot,
      name: D.device === 'm2k' ? 'M2K' : 'Zookee',
      rows,
      meta: { device: D.device, label, demo: !!D.demo, volt: Number(r.voltage ?? r.volts) },
    });
    if (saved && saved.ok) { toastOf(T('电压已记录') + ` → ${saved.file}`); refreshRecords(); }
    else toastOf(String((saved && saved.error) || T('保存失败')), 'err');
  }

  function renderVoltTable() {
    const tb = $('#dbg-volt-table tbody');
    if (!tb) return;
    tb.innerHTML = D.volts.slice(-60).reverse().map((r) => `<tr><td class="mono dim">${escapeHtml(r.t)}</td><td>${escapeHtml(r.ch)}</td><td class="mono">${Number(r.v).toFixed(4)}</td></tr>`).join('');
  }

  async function commSend() {
    const a = api();
    if (!a) return;
    const input = $('#dbg-comm-send');
    const text = String(input?.value || '').trim();
    if (!text) return;
    const isHex = !!$('#dbg-comm-hex')?.checked;
    const hex = isHex ? text.replace(/\s+/g, '') : Array.from(new TextEncoder().encode(text)).map((b) => b.toString(16).padStart(2, '0')).join('');
    if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2) { toastOf(T('十六进制格式不对（应为偶数个 0-9A-F）'), 'err'); return; }
    if (!D.connected) { toastOf(T('请先连接设备'), 'err'); return; }
    addComm('tx', isHex ? hex : text, hex);
    const r = await a.zookeeSend(hex);
    if (!r || !r.ok) { toastOf(String((r && r.error) || T('发送失败')), 'err'); addComm('sys', String((r && r.error) || T('发送失败'))); return; }
    if (input) input.value = '';
  }

  async function commRead() {
    const a = api();
    if (!a) return;
    if (!D.connected) { toastOf(T('请先连接设备'), 'err'); return; }
    const r = await a.zookeeReadRaw({ count: 128, timeoutMs: 400 });
    if (!r || !r.ok) { addComm('sys', String((r && r.error) || T('读取失败'))); return; }
    const showHex = !!$('#dbg-comm-hex')?.checked;
    addComm('rx', showHex ? (r.hex || '') : (r.text || ''), r.hex || '');
  }

  async function setMonitor(on) {
    const a = api();
    if (!a) return;
    const r = await a.zookeeMonitor(on);
    if (!r || !r.ok) toastOf(String((r && r.error) || T('监视开关失败')), 'err');
    else addComm('sys', on ? T('已开启接收监视') : T('已关闭接收监视'));
  }

  async function saveCommLog() {
    const a = api();
    if (!a) return;
    if (!D.hwRoot) { toastOf(T('未关联硬件工程'), 'err'); return; }
    if (!D.comm.length) { toastOf(T('还没有通讯记录'), 'err'); return; }
    const lines = D.comm.map((l) => `${l.t}  ${l.dir === 'tx' ? '→' : l.dir === 'rx' ? '←' : '·'}  ${l.raw && $('#dbg-comm-hex')?.checked ? l.raw : l.text}`);
    const r = await a.saveComm({
      hwRoot: D.hwRoot,
      name: D.device === 'm2k' ? 'M2K' : 'Zookee',
      lines,
      meta: { device: D.device, port: $('#dbg-port')?.value || '', baud: 9600, demo: !!D.demo },
    });
    if (r && r.ok) { toastOf(T('通讯记录已保存') + ` → ${r.file}`); refreshRecords(); }
    else toastOf(String((r && r.error) || T('保存失败')), 'err');
  }

  async function refreshRecords() {
    const a = api();
    if (!a) return;
    if (!D.hwRoot) { D.hwRoot = hwRoot(); }
    if (!D.hwRoot) return;
    const r = await a.listRecords({ hwRoot: D.hwRoot });
    if (!r || !r.ok) return;
    const ul = $('#dbg-records');
    if (!ul) return;
    // 调试页不列串口页保存的记录（2026-11-25「调试的文件归调试，串口归串口」）
    const recs = (r.records || []).filter((x) => !/serial_terminal|串口终端/i.test(x.file));
    ul.innerHTML = recs.length
      ? recs.slice(0, 20).map((x) => `<li data-rec="${escapeHtml(x.file)}" data-kind="${x.kind}" title="${escapeHtml(x.dir)}"><span class="dbg-rec-kind">${x.kind}</span><span class="dbg-rec-name">${escapeHtml(x.file)}</span></li>`).join('')
      : `<li class="dim">${T('暂无记录')}</li>`;
  }

  async function openRecord(file, kind) {
    const a = api();
    if (!a) return;
    const r = await a.readRecord({ hwRoot: D.hwRoot, kind, file });
    if (!r || !r.ok) { toastOf(String((r && r.error) || T('读取失败')), 'err'); return; }
    if (r.dataUrl) { showOverlay(r); return; }
    if (kind === '电压') {
      const rows = String(r.text || '').split(/\r?\n/).slice(1).filter(Boolean).map((l) => {
        const [t, ch, v] = l.split(',');
        return { t, ch, v: Number(v) };
      });
      D.volts = rows;
      renderVoltTable();
      setPane('volt');
      toastOf(T('已读入电压记录') + ` ${rows.length}`);
    } else {
      const lines = String(r.text || '').split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
      D.comm = lines.map((l) => {
        const m = l.match(/^(\S+)\s+([→←·])\s+([\s\S]*)$/);
        return m ? { t: m[1], dir: m[2] === '→' ? 'tx' : m[2] === '←' ? 'rx' : 'sys', text: m[3], raw: '' } : { t: '', dir: 'sys', text: l, raw: '' };
      });
      renderComm();
      setPane('comm');
      toastOf(T('已读入通讯记录') + ` ${D.comm.length}`);
    }
  }

  function showOverlay(rec) {
    let box = $('#dbg-overlay');
    if (!box) {
      box = document.createElement('div');
      box.id = 'dbg-overlay';
      box.className = 'dbg-overlay';
      box.innerHTML = '<div class="dbg-overlay-card"><div class="dbg-overlay-head"><span id="dbg-overlay-title"></span><button class="icon-btn" id="dbg-overlay-close" title="关闭">✕</button></div><div class="dbg-overlay-body"><img id="dbg-overlay-img" alt="波形记录" /><pre class="mono" id="dbg-overlay-meta"></pre></div></div>';
      document.body.appendChild(box);
      box.addEventListener('click', (e) => { if (e.target === box || e.target.id === 'dbg-overlay-close') box.classList.add('hidden'); });
    }
    $('#dbg-overlay-title').textContent = rec.file;
    $('#dbg-overlay-img').src = rec.dataUrl;
    $('#dbg-overlay-meta').textContent = JSON.stringify(rec.meta || {}, null, 2);
    box.classList.remove('hidden');
  }

  async function openDataDir(sub) {
    const a = api();
    if (!a) return;
    if (!D.hwRoot) { toastOf(T('未关联硬件工程'), 'err'); return; }
    const r = await a.openDataDir({ hwRoot: D.hwRoot, sub: sub || 'debug' });
    if (!r || !r.ok) toastOf(String((r && r.error) || T('打开失败')), 'err');
  }

  function clearAll() {
    D.osc = null; D.spec = null; D.m2k = null; D.volts = []; D.comm = [];
    renderVoltTable(); renderComm(); renderReadout(); drawWave(); drawSpec();
  }

  /* ---------------------------------------------------------------- 对外钩子 */

  /* 供调试探针读取内部状态做断言 */
  window.__dbgDebug = D;

  window.debugOnEnter = function debugOnEnter() {
    init();
    D.hwRoot = hwRoot();
    refreshStatus();
    refreshRecords();
    applyDeviceVisibility();
    setPane(D.pane || 'wave');
    renderReadout();
    renderSignalKv();
    renderVoltTable();
    renderComm();
  };

  /**
   * 验证脚本 / 自动化用的入口。UI 上没有任何演示模式开关（用户 2026-09-28：「不要演示模式，
   * 你要测试可以单独写脚本」），脚本在 CDP 里直接调：
   *   window.debugApi.connect({ mode: 'demo' })   // 演示传输，不需要真串口
   *   window.debugApi.state()                     // 当前设备/连接/数据目录
   */
  window.debugApi = {
    connect: (opts) => connectZookee(opts),
    disconnect: () => disconnectZookee(),
    state: () => ({ device: D.device, connected: D.connected, demo: D.demo, hwRoot: D.hwRoot, dataDir: D.dataDir }),
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
