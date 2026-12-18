'use strict';
/*
 * EProject V5.3 — Zookee 上位机协议（主进程侧）
 *
 * 视觉/协议来源：仓库主目录 上位机/MEIL_Work/（PyQt5 版 Zookee 上位机）
 *   serial_comm.py  → 帧格式、命令字、时基/档位表、ADC 换算常量（本文件逐项照抄）
 *   oscilloscope/spectrum/signal_gen/pwm/power_widget.py → 各功能的读写命令与单位
 *
 * 串口本身由 resources/debug/zookee-bridge.ps1 常驻进程负责（.NET SerialPort），
 * 本模块只做：① spawn/守护桥进程 ② NDJSON 请求响应 ③ 原始码 → 物理单位换算。
 *
 * 两种后端：
 *   real —— PowerShell 串口桥（真硬件）
 *   demo —— 进程内合成波形（没有硬件时也能把界面走通；界面上必须标注「演示」）
 *
 * 关键常量与换算（照抄 serial_comm.py）：
 *   ADC_VREF = 2.9V，ADC_MAX = 4096，ADC_OFFSET = 1.493（两通道相同），ADC_RATIO = 0.193
 *   mV = -(((raw * VREF * 1000) / ADC_MAX) - OFFSET * 1000) / RATIO
 */

const path = require('path');
const { spawn } = require('child_process');

const HEADER = [0xff, 0xff];
const CMD = {
  OSC_ENTER: 0x10, OSC_READ: 0x11, OSC_TIMEBASE: 0x14, OSC_VDIV: 0x15,
  SPEC_ENTER: 0x20, SPEC_READ: 0x21, SPEC_FREQ: 0x24,
  WAVE_READ: 0x30, WAVE_SINE: 0x31, WAVE_SQUARE: 0x32, WAVE_SAWTOOTH: 0x33,
  WAVE_VPP: 0x34, WAVE_FREQ: 0x35, WAVE_OFFSET: 0x36, WAVE_DUTY: 0x37,
  PWM_READ: 0x40, PWM_FREQ: 0x41, PWM_DUTY: 0x42,
  POWER_READ: 0x50, POWER_SET: 0x51,
};

const TIMEBASE_TABLE = [
  1e-6, 2e-6, 5e-6, 10e-6, 20e-6, 50e-6, 100e-6, 200e-6, 500e-6,
  1e-3, 2e-3, 5e-3, 10e-3, 20e-3, 50e-3, 100e-3, 200e-3, 500e-3,
  1.0, 2.0, 5.0, 10.0,
];
const TIMEBASE_LABELS = [
  '1us', '2us', '5us', '10us', '20us', '50us', '100us', '200us', '500us',
  '1ms', '2ms', '5ms', '10ms', '20ms', '50ms', '100ms', '200ms', '500ms',
  '1s', '2s', '5s', '10s',
];
const VDIV_LABELS = ['50mV', '100mV', '200mV', '500mV', '1V', '2V', '5V', '10V'];
const SPEC_FREQ_LABELS = ['500Hz', '1kHz', '5kHz', '10kHz', '50kHz', '100kHz', '250kHz', '500kHz', '1MHz', '2.5MHz'];
/** 信号发生器波形：id 与 serial_comm.py 的 wave_names 一致（0 锯齿 / 1 方波 / 2 正弦）。 */
const WAVE_TYPE_NAMES = { 0: '锯齿波', 1: '方波', 2: '正弦波' };
const WAVE_TYPE_LABELS = [0, 1, 2].map((i) => WAVE_TYPE_NAMES[i]);

const ADC_VREF = 2.9;
const ADC_OFFSET = [1.493, 1.493];   // ch1 / ch2
const ADC_RATIO = 0.193;
const ADC_MAX = 4096.0;
const OSC_SAMPLES = 230;
const SPEC_BINS = 128;

/** 原始码 → mV（与 serial_comm.py 的 _adc_to_mv_batch 逐字一致）。 */
function adcToMv(raw, ch = 0) {
  const offset = ADC_OFFSET[ch === 1 ? 1 : 0];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((v) => -(((v * ADC_VREF * 1000.0) / ADC_MAX) - offset * 1000.0) / ADC_RATIO);
}

/** mV → 原始码（换算的逆运算；演示模式与单测用它造数据）。 */
function mvToAdc(mv, ch = 0) {
  const offset = ADC_OFFSET[ch === 1 ? 1 : 0];
  const arr = Array.isArray(mv) ? mv : [mv];
  return arr.map((v) => {
    const code = ((offset * 1000.0) - v * ADC_RATIO) * ADC_MAX / (ADC_VREF * 1000.0);
    return Math.max(-32768, Math.min(32767, Math.round(code)));
  });
}

/** 一帧示波器采样（230 点 × 2 通道）+ 频率测量值。 */
function decodeOsc(msg) {
  return {
    freqCh1: Number(msg.freq_ch1) || 0,
    freqCh2: Number(msg.freq_ch2) || 0,
    ch1Mv: adcToMv(msg.ch1 || [], 0),
    ch2Mv: adcToMv(msg.ch2 || [], 1),
    rawCh1: msg.ch1 || [],
    rawCh2: msg.ch2 || [],
    samples: (msg.ch1 || []).length,
  };
}

/* ------------------------------------------------------------------ 传输层：真硬件（PowerShell 桥） */
class BridgeTransport {
  constructor(opts = {}) {
    this.script = opts.script || path.join(__dirname, '..', '..', 'resources', 'debug', 'zookee-bridge.ps1');
    this.child = null;
    this.buf = '';
    this.seq = 0;
    this.pending = new Map();
    this.onEvent = opts.onEvent || (() => {});
    this.log = opts.log || (() => {});
    this.startError = '';
  }

  ensure() {
    if (this.child && !this.child.killed) return true;
    try {
      this.child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.script], { windowsHide: true });
    } catch (err) {
      this.startError = String(err && err.message ? err.message : err);
      return false;
    }
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this._feed(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      const line = String(chunk).trim();
      if (line) this.log('[zookee-bridge] ' + line.split('\n')[0].slice(0, 200));
    });
    this.child.on('exit', (code) => {
      this.log(`[zookee-bridge] 退出 code=${code}`);
      for (const [, p] of this.pending) p.rej(new Error('串口桥已退出'));
      this.pending.clear();
      this.child = null;
    });
    return true;
  }

  _feed(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.evt) { this.onEvent(msg); continue; }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      if (msg.ok === false) p.rej(new Error(msg.error || '桥返回失败'));
      else p.res(msg);
    }
  }

  /** 发一条命令并等回包（同一条命令串行执行，避免串口读错帧）。 */
  request(cmd, params = {}, timeoutMs = 8000) {
    if (!this.ensure()) return Promise.reject(new Error(this.startError || '串口桥启动失败'));
    const id = ++this.seq;
    const payload = Object.assign({ id, cmd }, params);
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        if (this.pending.delete(id)) rej(new Error(`串口桥超时：${cmd}`));
      }, timeoutMs);
      this.pending.set(id, {
        res: (v) => { clearTimeout(t); res(v); },
        rej: (e) => { clearTimeout(t); rej(e); },
      });
      this.child.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  kill() {
    if (this.child) {
      try { this.child.stdin.write(JSON.stringify({ id: ++this.seq, cmd: 'quit' }) + '\n'); } catch { }
      try { this.child.kill(); } catch { }
      this.child = null;
    }
  }
}

/* ------------------------------------------------------------------ 传输层：演示（无硬件） */
class DemoTransport {
  constructor(opts = {}) {
    this.open = false;
    this.t = 0;
    this.onEvent = opts.onEvent || (() => {});
    this.state = { timebase: 9, vdiv: 4, specFreq: 1, wave: { wave_type: 2, vpp: 3.3, freq: 1000, offset: 1.65, duty: 50 }, pwm: { freq: 5000, duty: 25 }, power: 12.06 };
  }

  ensure() { return true; }

  async request(cmd, params = {}) {
    this.t += 1;
    switch (cmd) {
      case 'ping': return { ok: true, demo: true };
      case 'selftest': return { ok: true, demo: true };
      case 'ports': return { ok: true, ports: [{ name: 'DEMO', desc: '演示设备（无硬件）' }] };
      case 'open': this.open = true; return { ok: true, port: params.port || 'DEMO', baud: params.baud || 9600 };
      case 'close': this.open = false; return { ok: true, closed: true };
      case 'status': return { ok: true, open: this.open, port: this.open ? (params.port || 'DEMO') : '', baud: 9600, monitor: false, demo: true };
      case 'monitor': return { ok: true, monitor: !!params.on };
      case 'flush': return { ok: true, flushed: true };
      case 'osc_set': {
        if (params.timebase != null) this.state.timebase = params.timebase;
        if (params.vdiv != null) this.state.vdiv = params.vdiv;
        return { ok: true, timebase: this.state.timebase, vdiv: this.state.vdiv };
      }
      case 'osc_enter': return { ok: true, entered: true, len: 230 };
      case 'osc': return Object.assign({ ok: true, len: 230 }, this._osc());
      case 'spec_enter': return { ok: true, entered: true, len: 128 };
      case 'spec': return Object.assign({ ok: true, len: 128 }, this._spec());
      case 'spec_set': this.state.specFreq = params.freq; return { ok: true, freq: params.freq };
      case 'wave': return Object.assign({ ok: true }, this.state.wave);
      case 'wave_set': {
        const w = this.state.wave;
        const wt = params.wave_type != null ? params.wave_type : params.type;
        if (wt != null) w.wave_type = Number(wt);
        if (params.vpp != null) w.vpp = params.vpp;
        if (params.freq != null) w.freq = params.freq;
        if (params.offset != null) w.offset = params.offset;
        if (params.duty != null) w.duty = params.duty;
        return { ok: true, applied: true };
      }
      case 'pwm': return Object.assign({ ok: true }, this.state.pwm);
      case 'pwm_set': {
        if (params.freq != null) this.state.pwm.freq = params.freq;
        if (params.duty != null) this.state.pwm.duty = params.duty;
        return { ok: true, applied: true };
      }
      case 'power': {
        // 电压缓慢漂移：记录 CSV 时能看到真实变化
        this.state.power = 12.0 + Math.sin(this.t / 6) * 0.35 + (Math.random() - 0.5) * 0.04;
        return { ok: true, voltage: this.state.power };
      }
      case 'power_set': this.state.power = params.value; return { ok: true, applied: true };
      case 'send': {
        const hex = String(params.hex || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
        if (hex.length % 2) throw new Error('hex 长度必须是偶数');
        this.onEvent({ evt: 'rx', bytes: hex.length / 2, hex, t: new Date().toLocaleTimeString('zh-CN'), demo: true });
        return { ok: true, sent: hex.length / 2, hex };
      }
      case 'read': {
        // 演示：回一串可读的 ASCII 通讯数据（模拟设备心跳）
        const text = `OK ${Math.round(this.state.power * 100) / 100}V\r\n`;
        const hex = Buffer.from(text, 'utf8').toString('hex');
        this.onEvent({ evt: 'rx', bytes: text.length, hex, t: new Date().toLocaleTimeString('zh-CN'), demo: true });
        return { ok: true, bytes: text.length, hex };
      }
      case 'quit': return { ok: true, bye: true };
      default: throw new Error('演示模式不支持：' + cmd);
    }
  }

  /** 合成两通道正弦（ch1 1kHz / ch2 500Hz），幅度随机抖一点，raw 与真机同形（int16 码）。 */
  _osc() {
    const tbase = TIMEBASE_TABLE[this.state.timebase] || 1e-3;
    // 示波器整屏 10 格宽：窗口 = 10 × 时基，230 点均分。这样 1ms/格 时 1kHz 正弦
    // 在屏上是 10 个周期，与界面的时间轴刻度对得上（之前按 1 格算，画出来只有 1/10 个周期）。
    const dt = (tbase * 10) / OSC_SAMPLES;
    const amp1 = 500 + Math.sin(this.t / 5) * 60;   // mV
    const amp2 = 1200;
    const f1 = 1000, f2 = 500;
    const ch1 = [], ch2 = [];
    for (let i = 0; i < OSC_SAMPLES; i++) {
      const t = i * dt;
      ch1.push(amp1 * Math.sin(2 * Math.PI * f1 * t) + (Math.random() - 0.5) * 12);
      ch2.push(amp2 * Math.sin(2 * Math.PI * f2 * t + 0.6) + (Math.random() - 0.5) * 20);
    }
    return {
      freq_ch1: f1 + (Math.random() - 0.5) * 3,
      freq_ch2: f2 + (Math.random() - 0.5) * 2,
      ch1: mvToAdc(ch1, 0),
      ch2: mvToAdc(ch2, 1),
    };
  }

  /** 合成频谱：底噪 -85dB + 在 1kHz/500Hz 对应 bin 上两个峰。 */
  _spec() {
    const bins = SPEC_BINS;
    const span = [500, 1000, 5000, 10000, 50000, 100000, 250000, 500000, 1e6, 2.5e6][this.state.specFreq] || 1000;
    const c1 = [], c2 = [];
    const peakBin = (f) => Math.max(1, Math.min(bins - 2, Math.round((f / (span / 2)) * bins)));
    const p1 = peakBin(1000), p2 = peakBin(500);
    for (let i = 0; i < bins; i++) {
      const bump = (p) => Math.exp(-Math.pow((i - p) / 1.6, 2));
      c1.push(-85 + Math.random() * 3 + 58 * bump(p1) + 20 * bump(p1 / 2));
      c2.push(-86 + Math.random() * 3 + 44 * bump(p2) + 14 * bump(p2 * 2));
    }
    return { ch1: c1, ch2: c2 };
  }

  kill() { }
}

/* ------------------------------------------------------------------ 会话：把传输层包成「上位机接口」 */
class ZookeeSession {
  constructor(opts = {}) {
    this.mode = opts.mode === 'demo' ? 'demo' : 'real';
    this.transport = this.mode === 'demo'
      ? new DemoTransport(opts)
      : new BridgeTransport(opts);
    this.port = opts.port || '';
    this.baud = opts.baud || 9600;
    this.connected = false;
  }

  get demo() { return this.mode === 'demo'; }

  async ports() {
    const r = await this.transport.request('ports');
    return r.ports || [];
  }

  async selftest() {
    const r = await this.transport.request('selftest', {}, 20000);
    return { ok: !!r.ok, detail: r };
  }

  async connect({ port, baud, mode } = {}) {
    const wantDemo = mode ? mode === 'demo' : this.mode === 'demo';
    const isDemo = this.transport instanceof DemoTransport;
    if (wantDemo !== isDemo) {
      // 换后端时保留事件回调（否则界面收不到 comm 的 rx 事件）
      const onEvent = this.transport.onEvent;
      const log = this.transport.log;
      this.transport = wantDemo ? new DemoTransport({ onEvent, log }) : new BridgeTransport({ onEvent, log });
      this.mode = wantDemo ? 'demo' : 'real';
    }
    const r = await this.transport.request('open', { port: port || 'DEMO', baud: baud || 9600 });
    this.port = r.port || port || '';
    this.baud = r.baud || baud || 9600;
    this.connected = true;
    return { ok: true, port: this.port, baud: this.baud, demo: this.mode === 'demo' };
  }

  async disconnect() {
    try { await this.transport.request('close'); } catch { /* 桥没起来也无所谓 */ }
    this.connected = false;
    return { ok: true };
  }

  async status() {
    try {
      const r = await this.transport.request('status');
      this.connected = !!r.open;
      return { ok: true, open: !!r.open, port: r.port || this.port, baud: r.baud || this.baud, demo: this.mode === 'demo' };
    } catch (err) {
      return { ok: false, open: false, port: this.port, demo: this.mode === 'demo', error: String(err.message || err) };
    }
  }

  /** 读一次：what ∈ osc | spec | wave | pwm | power（返回物理单位）。 */
  async read(what, params = {}) {
    switch (what) {
      case 'osc': {
        const r = await this.transport.request('osc', {}, 10000);
        return Object.assign({ ok: true }, decodeOsc(r));
      }
      case 'spec': {
        const r = await this.transport.request('spec', {}, 10000);
        return { ok: true, ch1: r.ch1 || [], ch2: r.ch2 || [], bins: (r.ch1 || []).length };
      }
      case 'wave': {
        const r = await this.transport.request('wave');
        return { ok: true, waveType: r.wave_type, waveName: WAVE_TYPE_NAMES[r.wave_type] || '未知', vpp: r.vpp, freq: r.freq, offset: r.offset, duty: r.duty };
      }
      case 'pwm': {
        const r = await this.transport.request('pwm');
        return { ok: true, freq: r.freq, duty: r.duty };
      }
      case 'power': {
        const r = await this.transport.request('power');
        return { ok: true, voltage: r.voltage, t: Date.now() };
      }
      default: throw new Error('未知的读取项：' + what);
    }
  }

  /** 写一次：what ∈ wave | pwm | power | osc（含档位）。 */
  async write(what, params = {}) {
    switch (what) {
      case 'osc':
        await this.transport.request('osc_set', { timebase: params.timebase, vdiv: params.vdiv });
        await this.transport.request('osc_enter', {}, 3000).catch(() => {});
        return { ok: true };
      case 'wave':
        await this.transport.request('wave_set', params);
        return { ok: true };
      case 'pwm':
        await this.transport.request('pwm_set', params);
        return { ok: true };
      case 'power':
        await this.transport.request('power_set', { value: params.value });
        return { ok: true };
      case 'spec':
        await this.transport.request('spec_set', { freq: params.freq });
        await this.transport.request('spec_enter', {}, 3000).catch(() => {});
        return { ok: true };
      default: throw new Error('未知的写入项：' + what);
    }
  }

  /** 通讯：往串口写一段 hex；读回一段（通讯信息采集）。 */
  async send(hex) {
    return this.transport.request('send', { hex }, 5000);
  }

  async readRaw({ count = 64, timeoutMs = 300 } = {}) {
    const r = await this.transport.request('read', { count, timeoutMs }, timeoutMs + 3000);
    return { ok: true, bytes: r.bytes || 0, hex: r.hex || '', text: hexToText(r.hex || '') };
  }

  async monitor(on) {
    return this.transport.request('monitor', { on: !!on });
  }
}

function hexToText(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  const bytes = [];
  for (let i = 0; i + 1 < clean.length; i += 2) bytes.push(parseInt(clean.substr(i, 2), 16));
  return Buffer.from(bytes).toString('utf8').replace(/[^\x20-\x7e\r\n\u4e00-\u9fff]/g, '.');
}

/** 主进程常驻会话（IPC 用）。 */
let session = null;
/** 主进程常驻会话：opts.onEvent 每次调用都会重新挂上（IPC 事件回调）。 */
function getSession(opts = {}) {
  if (!session) {
    session = new ZookeeSession({
      onEvent: (evt) => { if (session && session.onEvent) session.onEvent(evt); },
    });
  }
  if (typeof opts.onEvent === 'function') session.onEvent = opts.onEvent;
  return session;
}
function closeSession() {
  if (session) {
    session.transport.kill();
    session = null;
  }
}

module.exports = {
  CMD, HEADER, TIMEBASE_TABLE, TIMEBASE_LABELS, VDIV_LABELS, SPEC_FREQ_LABELS, WAVE_TYPE_LABELS, WAVE_TYPE_NAMES,
  ADC_VREF, ADC_OFFSET, ADC_RATIO, ADC_MAX, OSC_SAMPLES, SPEC_BINS,
  adcToMv, mvToAdc, decodeOsc, hexToText,
  BridgeTransport, DemoTransport, ZookeeSession,
  getSession, closeSession,
};
