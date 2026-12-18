'use strict';
/*
 * EProject V5.3 — M2K（Scopy / libiio）上位机支持（主进程侧）
 *
 * Scopy 是 ADALM-2000（M2K）官方上位机，便携包里自带一整套 libiio 命令行工具
 * （上位机/Scopy-<版本>/scopy-x86_64/iio_info.exe、iio_attr.exe、iio_readdev.exe、
 *   iio_writedev.exe、iio_reg.exe、iio_genxml.exe，以及 libiio.dll / libm2k.dll）。
 * 本模块把它们当「后端」用：
 *   ① 发现设备：iio_info -s（USB 后端扫描）/ -u <uri>
 *   ② 读设备树：iio_genxml -u <uri>（真 XML，本模块自己解析，零依赖）
 *   ③ 单项属性：iio_attr -u <uri> · 读写通道 raw / scale / offset（电压表、电源、信号发生器都走它）
 *   ④ 批量采集：iio_readdev -u <uri> -b N -s N <device> <channel…>（示波器波形，stdout 二进制）
 *   ⑤ 寄存器 / 任意命令：iio_reg / 任意 iio_* 子命令（高级页「通讯与命令」）
 *
 * M2K 在 Windows 上走 USB 后端（libusb + WinUSB 驱动），Scopy 安装时会装驱动；
 * 没有硬件时 ①②③④ 都会回一条可读的错误——界面照常打开，只是提示先插设备/装驱动。
 *
 * demo/XML 后端：libiio 支持 `-x <xml>` 本地 XML 上下文（不用硬件），本模块的 selfcheck
 * 用它验证「设备树解析」这条链路（iio 0.26 的 XML 后端只给结构、属性值返回
 * Function not implemented，所以值读写在有硬件时才算真机验证）。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// 应用根（从上级仓库迁出到独立仓库后，旧写法 '../../..' 已不再指向应用根，
// 会找不到 上位机/Scopy-*，M2K 整条链路「没有数据」，实测于 2026-11-11）
const REPO = path.join(__dirname, '..', '..');
const APP_ROOT = path.join(__dirname, '..', '..');

/** 找 Scopy 便携包目录（含 iio_info.exe 的那一层）。 */
function findScopyDir() {
  const cands = [];
  const push = (dir) => { if (dir) cands.push(dir); };
  // 按顺序找几个「上位机/」根：新主线里那份是规范位置；迁出前的旧树也认（相对路径、不写盘符）
  const bases = [
    path.join(REPO, '上位机'),
    path.join(REPO, '..', 'EProject', '上位机'),
  ];
  for (const base of bases) {
    try {
      for (const name of fs.readdirSync(base)) {
        if (!/^Scopy-/.test(name)) continue;
        const inner = path.join(base, name);
        let subs = [];
        try { subs = fs.readdirSync(inner); } catch { subs = []; }
        for (const s of subs) push(path.join(inner, s));
        push(inner);
      }
    } catch { /* 没这个目录就换下一个 */ }
  }
  // 也接受用户自己把 Scopy 解到别处：环境变量
  if (process.env.EPROJECT_SCOPY_DIR) push(process.env.EPROJECT_SCOPY_DIR);
  for (const dir of cands) {
    try {
      if (fs.existsSync(path.join(dir, 'iio_info.exe'))) return dir;
    } catch { /* 忽略 */ }
  }
  return '';
}

function exe(name) {
  const dir = findScopyDir();
  return dir ? path.join(dir, name) : '';
}

/**
 * 跑一个 iio_* 命令（cwd 设成 Scopy 目录，DLL 才找得到）。
 *
 * ⚠️ **必须是异步的（返回 Promise，调用处一律 await）**：没插设备时这些工具会一直跑到 timeout
 * （实测 `iio_info.exe -s` 最坏 12s）。原来用 spawnSync，会把**主进程整段冻住** —— 界面上的表现
 * 就是「切设备卡顿」：实测切换后一次空 IPC 往返等了 13.9s（基线 1.9ms），3 秒里 14 帧超过 100ms。
 */
function runTool(tool, args, { timeoutMs = 15000, binary = false } = {}) {
  return new Promise((resolve) => {
    const empty = () => (binary ? Buffer.alloc(0) : '');
    const dir = findScopyDir();
    if (!dir) return resolve({ ok: false, error: '没找到 Scopy 便携包（上位机/Scopy-*）', stdout: empty(), stderr: '', code: -1 });
    const bin = path.join(dir, tool);
    if (!fs.existsSync(bin)) return resolve({ ok: false, error: `缺少 ${tool}`, stdout: empty(), stderr: '', code: -1 });
    let child = null;
    try {
      child = spawn(bin, args, { cwd: dir, windowsHide: true });
    } catch (err) {
      return resolve({ ok: false, error: String((err && err.message) || err), stdout: empty(), stderr: '', code: -1 });
    }
    const outs = [];
    const errs = [];
    const val = () => (binary ? Buffer.concat(outs) : Buffer.concat(outs).toString('utf8'));
    const errText = () => Buffer.concat(errs).toString('utf8');
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) { /* 已经自己退了 */ }
      finish({ ok: false, code: -1, error: `超时（${timeoutMs}ms）`, stdout: val(), stderr: errText() });
    }, timeoutMs);
    child.stdout.on('data', (b) => outs.push(b));
    child.stderr.on('data', (b) => errs.push(b));
    child.on('error', (err) => finish({ ok: false, code: -1, error: String((err && err.message) || err), stdout: val(), stderr: errText() }));
    child.on('close', (code) => finish({ ok: code === 0, code, stdout: val(), stderr: errText(), error: '' }));
  });
}

/** 极简 XML → 上下文对象（只认 libiio 自己那套元素/属性）。 */
function parseContextXml(xml) {
  const text = String(xml || '');
  const attrOf = (chunk, name) => {
    const m = chunk.match(new RegExp(`${name}="([^"]*)"`));
    return m ? decodeXml(m[1]) : '';
  };
  const decodeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const ctxTag = (text.match(/<context\b[^>]*>/) || [''])[0];
  const ctx = {
    name: attrOf(ctxTag, 'name'),
    description: attrOf(ctxTag, 'description'),
    attributes: [],
    devices: [],
  };
  for (const m of text.matchAll(/<context-attribute\s+name="([^"]*)"\s+value="([^"]*)"\s*\/>/g)) {
    ctx.attributes.push({ name: decodeXml(m[1]), value: decodeXml(m[2]) });
  }
  for (const m of text.matchAll(/<device\b([^>]*)>([\s\S]*?)<\/device>/g)) {
    const head = m[1];
    const body = m[2];
    const dev = { id: attrOf(head, 'id'), name: attrOf(head, 'name'), attributes: [], debugAttributes: [], bufferAttributes: [], channels: [] };
    for (const a of body.matchAll(/<attribute\s+name="([^"]*)"([^>]*)/g)) {
      dev.attributes.push({ name: decodeXml(a[1]), value: decodeXml(attrOf(a[2], 'value')), filename: attrOf(a[2], 'filename') });
    }
    for (const a of body.matchAll(/<debug-attribute\s+name="([^"]*)"([^>]*)/g)) {
      dev.debugAttributes.push({ name: decodeXml(a[1]), value: decodeXml(attrOf(a[2], 'value')) });
    }
    for (const a of body.matchAll(/<buffer-attribute\s+name="([^"]*)"([^>]*)/g)) {
      dev.bufferAttributes.push({ name: decodeXml(a[1]), value: decodeXml(attrOf(a[2], 'value')) });
    }
    for (const c of body.matchAll(/<channel\b([^>]*)>([\s\S]*?)<\/channel>/g)) {
      const chead = c[1];
      const cbody = c[2];
      const ch = { id: attrOf(chead, 'id'), name: attrOf(chead, 'name'), type: attrOf(chead, 'type'), attributes: [], scan: null };
      const sc = (cbody.match(/<scan-element\b([^>]*)\/>/) || [])[1];
      if (sc) ch.scan = { index: Number(attrOf(sc, 'index')), format: decodeXml(attrOf(sc, 'format')), scale: attrOf(sc, 'scale') };
      for (const a of cbody.matchAll(/<attribute\s+name="([^"]*)"([^>]*)/g)) {
        ch.attributes.push({ name: decodeXml(a[1]), value: decodeXml(attrOf(a[2], 'value')), filename: attrOf(a[2], 'filename') });
      }
      dev.channels.push(ch);
    }
    ctx.devices.push(dev);
  }
  return ctx;
}

/** 解析 iio_info -s 的输出（扫描到的上下文）。 */
function parseScan(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  const contexts = [];
  for (const line of lines) {
    // Scopy 2.x 实际格式（2026-11-11 实测）：`0: 0456:b672 (Analog Devices Inc. M2k (ADALM-2000)),
    // serial=… [usb:2.12.5]` —— 编号开头、uri 在行尾方括号里；旧解析只认「[uri] 描述」导致漏掉全部设备
    let m = line.match(/^\s*\d+:\s*(.*?)\s*\[(.*?)\]\s*$/);
    if (m) {
      contexts.push({ uri: m[2].trim(), description: m[1].trim() });
      continue;
    }
    m = line.match(/^\s*\[(.*?)\]\s*(.*)$/);
    if (m) {
      contexts.push({ uri: m[1].trim(), description: m[2].trim() });
      continue;
    }
    if (/^\s*(usb|ip|serial|local|xml):/i.test(line)) contexts.push({ uri: line.trim(), description: "" });
  }
  const none = /No IIO context found/i.test(String(stdout || ""));
  return { contexts, none };
}

/** 扫描可用 IIO 上下文（USB 的 M2K 就在这里出现）。 */
async function scan() {
  const dir = findScopyDir();
  if (!dir) return { ok: false, dir: '', contexts: [], error: '没找到 Scopy 便携包（上位机/Scopy-*）' };
  const r = await runTool('iio_info.exe', ['-s'], { timeoutMs: 12000 });
  const parsed = parseScan(r.stdout + '\n' + r.stderr);
  return {
    ok: true,
    dir,
    exe: path.join(dir, 'Scopy.exe'),
    contexts: parsed.contexts,
    note: parsed.none || !parsed.contexts.length
      ? '没扫描到 IIO 上下文：确认 M2K 已插上 USB、已装 Scopy 的 WinUSB 驱动（Scopy 首次运行会装）'
      : '',
    raw: String(r.stdout || '').trim().slice(0, 2000),
  };
}

/** 读上下文 XML（设备树）：优先 -u <uri>，也支持 -x <xml>（离线 XML 后端）。 */
async function contextTree({ uri = '', xmlFile = '' } = {}) {
  const args = xmlFile ? ['-x', xmlFile] : ['-u', uri || 'usb:'];
  const r = await runTool('iio_genxml.exe', args, { timeoutMs: 20000 });
  if (!r.ok && !r.stdout) return { ok: false, error: r.error || r.stderr || 'iio_genxml 读取失败', devices: [] };
  const ctx = parseContextXml(r.stdout);
  if (!ctx.devices.length) {
    return { ok: false, error: (r.stderr || '').trim() || '上下文里没有设备（设备没插好？）', devices: [], context: ctx };
  }
  return { ok: true, context: ctx, devices: ctx.devices, uri: uri || 'xml:' + xmlFile };
}

/** 读一个属性（channel 为空 = 设备级属性）。 */
async function readAttr({ uri, device, channel = '', attr }) {
  const args = ['-u', uri];
  if (channel) args.push('-c', device, channel, attr);
  else args.push('-d', device, attr);
  args.push('-q');
  const r = await runTool('iio_attr.exe', args, { timeoutMs: 10000 });
  const text = String(r.stdout || '').trim();
  if (!r.ok && !text) {
    const msg = (r.stderr || r.error || '').split('\n')[0].trim();
    return { ok: false, error: msg || '读属性失败', attr, device, channel };
  }
  const num = Number(text.replace(/^value\s*/i, '').split(/\s+/)[0]);
  return { ok: true, attr, device, channel, text, value: Number.isFinite(num) ? num : null };
}

/** 写一个属性。 */
async function writeAttr({ uri, device, channel = '', attr, value }) {
  const args = ['-u', uri];
  if (channel) args.push('-c', device, channel, attr, String(value));
  else args.push('-d', device, attr, String(value));
  const r = await runTool('iio_attr.exe', args, { timeoutMs: 10000 });
  if (!r.ok) {
    const msg = (r.stderr || r.stdout || r.error || '').split('\n').filter(Boolean)[0] || '写属性失败';
    return { ok: false, error: String(msg).trim(), device, channel, attr, value };
  }
  return { ok: true, device, channel, attr, value, out: String(r.stdout || '').trim() };
}

/** 解析 libiio 的 scan 格式，例如 `le:S16/16>>0`、`le:U12/16>>4`。 */
function parseScanFormat(fmt) {
  const m = String(fmt || 'le:S16/16>>0').match(/^(\w+):([SU])(\d+)\/(\d+)(?:>>(\d+))?/);
  if (!m) return { endian: 'le', signed: true, bits: 16, storage: 16, shift: 0, bytes: 2 };
  return {
    endian: m[1] === 'be' ? 'be' : 'le',
    signed: m[2] === 'S',
    bits: Number(m[3]),
    storage: Number(m[4]),
    shift: m[5] == null ? 0 : Number(m[5]),
    bytes: Math.round(Number(m[4]) / 8),
  };
}

/** 单次读 raw（电压表用）：返回码值 + 由 scale/offset 算出的电压。 */
async function readChannelVolts({ uri, device, channel, scale, offset }) {
  const raw = await readAttr({ uri, device, channel, attr: 'raw' });
  if (!raw.ok) return raw;
  let sc = scale, of = offset;
  if (sc == null || sc === '') {
    const s = await readAttr({ uri, device, channel, attr: 'scale' });
    sc = s.ok ? s.value : null;
  }
  if (of == null || of === '') {
    const o = await readAttr({ uri, device, channel, attr: 'offset' });
    of = o.ok ? o.value : 0;
  }
  const code = raw.value == null ? NaN : raw.value;
  const volts = Number.isFinite(code) && sc != null ? (code + (of || 0)) * sc : null;
  return { ok: true, raw: code, scale: sc, offset: of || 0, volts, text: raw.text, device, channel };
}

/**
 * 批量采集（示波器）：iio_readdev 把二进制写 stdout，本函数按各通道 scan 格式拆列。
 * 返回 { ok, channels:[{id,name,raw:[…],volts:[…]}], samples, format }
 */
async function capture({ uri, device, channels = [], samples = 1024, bufferSize = 0, timeoutMs = 15000, scale = null, offset = null }) {
  const n = Math.max(1, Math.min(1 << 20, Number(samples) || 1024));
  const args = ['-u', uri, '-b', String(bufferSize || n), '-s', String(n), '-T', String(timeoutMs)];
  args.push(device, ...channels);
  const r = await runTool('iio_readdev.exe', args, { timeoutMs: timeoutMs + 8000, binary: true });
  const buf = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout || ''), 'binary');
  const chCount = channels.length || 1;
  const bytesPer = 2; // le:S16/16>>0 —— M2K 的 adc/dac 都是 16 位存储
  const perSample = bytesPer * chCount;
  const got = Math.floor(buf.length / perSample);
  if (!got) {
    const msg = (String(r.stderr || '') || r.error || '').split('\n').filter(Boolean)[0] || '没有采到数据（设备没插好 / 通道名不对）';
    return { ok: false, error: String(msg).trim(), device, channels, bytes: buf.length };
  }
  const out = channels.map((id) => ({ id, name: id, raw: [], volts: [] }));
  for (let i = 0; i < got; i++) {
    for (let c = 0; c < chCount; c++) {
      const v = buf.readInt16LE(i * perSample + c * bytesPer);
      out[c].raw.push(v);
      if (scale != null) out[c].volts.push((v + (offset || 0)) * scale);
    }
  }
  return { ok: true, device, channels: out, samples: got, format: 'le:S16/16>>0', bytes: buf.length, stderr: String(r.stderr || '').trim().slice(0, 300) };
}

/** 任意 iio_* 命令（高级 / 通讯信息页）。只允许 iio_ 开头、参数数组形式。 */
async function runCommand(tool, args = []) {
  if (!/^iio_[a-z]+\.exe$/i.test(String(tool))) return { ok: false, error: '只允许 iio_* 工具' };
  const list = (Array.isArray(args) ? args : []).map((a) => String(a)).slice(0, 40);
  const r = await runTool(tool, list, { timeoutMs: 20000 });
  return { ok: r.ok, code: r.code, stdout: String(r.stdout || '').slice(0, 20000), stderr: String(r.stderr || '').slice(0, 4000), error: r.error || '' };
}

/** 打开 Scopy 上位机本体（用户在 EProject 里点「打开 Scopy」时用）。 */
function launchScopy() {
  const dir = findScopyDir();
  if (!dir) return { ok: false, error: '没找到 Scopy 便携包（上位机/Scopy-*）' };
  const bin = path.join(dir, 'Scopy.exe');
  if (!fs.existsSync(bin)) return { ok: false, error: '缺少 Scopy.exe' };
  try {
    const child = spawn(bin, [], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    return { ok: true, exe: bin };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

/** M2K 预设：从设备树里认出 M2K 的几类设备（有硬件时才有意义）。 */
function m2kPresets(devices = []) {
  const pick = (re) => devices.filter((d) => re.test(d.name || '') || re.test(d.id || ''));
  const adc = pick(/m2k-adc/i);
  const dac = pick(/m2k-dac/i);
  const psu = pick(/m2k-power-supply|power-supply/i);
  const dig = pick(/m2k-dig|m2k-logic/i);
  const fabric = pick(/m2k-fabric/i);
  const ins = (d) => (d.channels || []).filter((c) => c.type === 'input').map((c) => c.id);
  const outs = (d) => (d.channels || []).filter((c) => c.type === 'output').map((c) => c.id);
  return {
    oscilloscope: adc.length ? { device: adc[0].name || adc[0].id, channels: ins(adc[0]).slice(0, 2) } : null,
    signalGenerator: dac.length ? { device: dac[0].name || dac[0].id, channels: outs(dac[0]).slice(0, 2) } : null,
    powerSupply: psu.length ? { device: psu[0].name || psu[0].id, channels: outs(psu[0]) } : null,
    logic: dig.length ? { device: dig[0].name || dig[0].id, channels: (dig[0].channels || []).map((c) => c.id).slice(0, 16) } : null,
    fabricDevice: fabric.length ? (fabric[0].name || fabric[0].id) : '',
    voltmeter: adc.length ? { device: adc[0].name || adc[0].id, channels: ins(adc[0]).slice(0, 4) } : null,
  };
}

/** 自检：拿仓库里的 XML 后端验证「设备树解析」链路（不需要硬件）。 */
async function selfcheck() {
  const dir = findScopyDir();
  const fixture = path.join(APP_ROOT, 'resources', 'debug', 'm2k-fixture.xml');
  if (!dir) return { ok: false, error: '没找到 Scopy 便携包' };
  if (!fs.existsSync(fixture)) return { ok: false, error: '缺少 resources/debug/m2k-fixture.xml' };
  const tree = await contextTree({ xmlFile: fixture });
  if (!tree.ok) return { ok: false, error: tree.error, dir };
  const names = tree.devices.map((d) => d.name);
  const adc = tree.devices.find((d) => d.name === 'm2k-adc');
  const okStruct = names.includes('m2k-adc') && names.includes('m2k-dac-a') && names.includes('m2k-power-supply')
    && adc && adc.channels.length === 2 && adc.channels[0].scan && /S16\/16/.test(adc.channels[0].scan.format)
    && adc.channels[0].attributes.some((a) => a.name === 'scale');
  const pre = m2kPresets(tree.devices);
  return {
    ok: !!okStruct,
    dir,
    devices: names,
    oscilloscope: pre.oscilloscope,
    signalGenerator: pre.signalGenerator,
    powerSupply: pre.powerSupply,
    checker: `le:S16/16>>0 → ${JSON.stringify(parseScanFormat('le:S16/16>>0'))}`,
    contextAttributes: tree.context.attributes.map((a) => a.name),
  };
}

module.exports = {
  findScopyDir, parseContextXml, parseScan, parseScanFormat,
  scan, contextTree, readAttr, writeAttr, readChannelVolts, capture, runCommand, launchScopy,
  m2kPresets, selfcheck,
};
