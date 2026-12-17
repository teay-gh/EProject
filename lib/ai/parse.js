'use strict';
/*
 * EProject V5.3 — 硬件区「AI 自动解析原理图 + PCB」（主进程侧）
 *
 * 用户要求（2026-09-28）：
 *   「为硬件区域添加 AI 自动解析原理图+PCB 的按钮，点击后先弹出弹窗让用户介绍这个设备，
 *     解析所得到的内容在硬件工程文件夹下新建个文件夹存放（与调试共用一个主文件夹，但是与
 *     调试的内容相互隔开）。解析到由主控控制的元器件尝试去网络上寻找对应的技术手册，如果
 *     找不到手册需要备注，解析原理图和 PCB 是为了软件区域能够了解到主控的相关信息以及器件
 *     如何控制还有对应引脚，解析完成之后弹出一个弹窗让用户审阅解析结果。」
 *
 * 流水线（每一步都留下可核对的产物）：
 *   ① 本地抽取：lib/ai/kicadDigest.js 读 .kicad_sch / .kicad_pcb → 器件、引脚→网络、主控、
 *      与主控相连的器件（PCB 网表是权威来源，不靠猜）
 *   ② AI 归纳：把摘要 + 用户对设备的描述交给内置 agent（MimoCode 引擎），要求回严格 JSON：
 *      设备用途、主控信息、每个器件怎么控制 / 挂在哪个引脚 / 手册检索词
 *      —— 引擎没起来 / 没配 key 时降级为「纯本地解析」，并在报告里写明
 *   ③ 手册：先按 AI 给的 URL 真去 HTTP 拿（跟随跳转、认 Content-Type），再按检索词做一次
 *      真正的网络检索兜底；拿到 PDF 就存进 手册/，拿不到就**明确备注「未找到手册」**
 *   ④ 落盘：<硬件工程>/EProject数据/AI解析/（与 调试/ 平行、互不干扰），AI 工作区可直接读
 *
 * 目录：
 *   EProject数据/AI解析/解析结果.md      给人看、也给 AI 读的正文（含引脚表、控制方式、手册状态）
 *   EProject数据/AI解析/解析结果.json    结构化结果（软件区/后续工具用）
 *   EProject数据/AI解析/输入摘要.json    解析了哪些文件（含 sha1）、用户描述、时间
 *   EProject数据/AI解析/手册/*.pdf       真下到的手册
 *   EProject数据/AI解析/README.md        说明本目录（AI 工作区一眼能看懂）
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const digestMod = require('./kicadDigest');
/** 主控引脚在正文里的写法：优先原理图引脚名（GPIO18），退到焊盘号（见 kicadDigest.mcuPinLabel）。 */
const mcuPinLabel = (mcu, pad) => (digestMod.mcuPinLabel ? digestMod.mcuPinLabel(mcu, pad) : String(pad));
const records = require('../debug/records');   // 复用「EProject数据」主文件夹 + 目录约定

const AI_DIR = path.join(records.ROOT_NAME, 'AIAnalysis');
const MANUALS_DIR = 'Manuals';
const RESULT_MD = 'result.md';
const RESULT_JSON = 'result.json';
const INPUT_JSON = 'input.json';
const RAW_MD = 'ai-raw.md';
const MAX_PDF_BYTES = 30 * 1024 * 1024;

function aiDir(hwRoot) {
  try { records.migrateLegacyLayout(hwRoot); } catch (e) { /* ignore */ }
  return path.join(hwRoot, AI_DIR);
}

function ensure(hwRoot) {
  const dir = aiDir(hwRoot);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, MANUALS_DIR), { recursive: true });
  const readme = path.join(dir, 'README.md');
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(readme, [
      '# AI 解析结果目录',
      '',
      '本目录由 EProject「硬件区 → AI 解析原理图 / PCB」写入。**AI 工作区（软件区）可以直接读取这里**，',
      '用来了解主控型号、外设怎么控制、引脚怎么连。',
      '',
      '- `result.md`：人读的正文（设备用途 / 主控 / 器件与引脚 / 控制方式 / 手册状态）',
      '- `result.json`：结构化结果（`mcu`、`devices[]`、`datasheets[]`）',
      '- `input.json`：本次解析读了哪些原理图/PCB（含 sha1 与时间），便于判断结果是否过期',
      '- `Manuals/`：从网上真正取到的技术手册 PDF；没取到的手册在 `result.md` 里标注「未找到手册」',
      '',
    ].join('\n'), 'utf8');
  }
  return dir;
}

/* ------------------------------------------------------------------ HTTP 小工具 */

/**
 * 下载/探测一个 URL（跟随跳转），返回 {ok, status, type, bytes, url, text}。
 *
 * 坑（实测踩过，TI 的 PDF 直链把探针卡死 40s+）：超过 maxBytes 时不能只 res.destroy()，
 * 那样 'end' 永远不会来，Promise 永不 settle。所以这里用 settle() 保证「任何一条路」都只
 * 兑现一次：end / close / error / timeout / 超限 都能落地。
 */
function fetchUrl(url, { timeoutMs = 15000, maxBytes = 0, saveTo = '' } = {}) {
  return new Promise((resolve) => {
    let hops = 0;
    const go = (target) => {
      let u;
      try { u = new URL(target); } catch (e) { return resolve({ ok: false, error: 'URL 不合法：' + target }); }
      const mod = u.protocol === 'http:' ? http : https;
      let settled = false;
      const chunks = [];
      let total = 0;
      let status = 0;
      let type = '';
      const settle = (extra) => {
        if (settled) return;
        settled = true;
        const buf = Buffer.concat(chunks);
        let saved = '';
        if (saveTo && buf.length) {
          try { fs.mkdirSync(path.dirname(saveTo), { recursive: true }); fs.writeFileSync(saveTo, buf); saved = saveTo; } catch (e) { saved = ''; }
        }
        resolve(Object.assign({
          ok: status >= 200 && status < 400 && buf.length > 0,
          status, type, bytes: buf.length, url: target, saved,
          text: /json|text|html|xml/i.test(type) ? buf.toString('utf8') : '',
        }, extra || {}));
      };
      const req = mod.get(target, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
          Accept: 'application/pdf,text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      }, (res) => {
        status = res.statusCode || 0;
        type = String(res.headers['content-type'] || '');
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && hops < 4) {
          hops += 1;
          res.resume();
          settled = true;   // 这一跳不算结果
          return go(new URL(res.headers.location, target).toString());
        }
        res.on('data', (c) => {
          total += c.length;
          if (maxBytes && total > maxBytes) {
            res.destroy();
            settle({ truncated: true });   // 关键：超限直接落地，不等 'end'
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => settle());
        res.on('close', () => settle({ truncated: !!(maxBytes && total > maxBytes) }));
        res.on('aborted', () => settle({ aborted: true }));
      });
      req.setTimeout(timeoutMs, () => { req.destroy(); settle({ error: '请求超时：' + target }); });
      req.on('error', (err) => settle({ error: String((err && err.message) || err), ok: false }));
      // 兜底：万一上面全没触发（例如被中间设备静默挂起），也要给出结论
      const guard = setTimeout(() => { try { req.destroy(); } catch (e) { /* ignore */ } settle({ error: '等待响应超时：' + target }); }, timeoutMs + 5000);
      guard.unref && guard.unref();
    };
    go(url);
  });
}

/* 检索：不用任何 API key，按顺序试多个引擎，谁能给结果就用谁。
 * 实测（2026-09-28 本机）：html.duckduckgo.com / lite.duckduckgo.com 超时不可用，
 * cn.bing.com 正常返回，所以把它排第一。 */
const ENGINES = [
  {
    name: 'cn.bing.com',
    url: (q) => `https://cn.bing.com/search?q=${q}&setlang=zh-CN`,
    // bing 的结果链接是 /ck/a?...&u=a1<base64url> 包一层，要解出来
    decode: (href) => {
      const m = href.match(/[?&]u=a1([^&]+)/);
      if (!m) return href;
      let t = m[1].replace(/-/g, '+').replace(/_/g, '/');
      while (t.length % 4) t += '=';
      try { return Buffer.from(t, 'base64').toString('utf8'); } catch (e) { return href; }
    },
    skip: (h) => /(^|\.)(bing\.com|microsoft\.com|msn\.com|live\.com|bingj\.com)$/i.test((() => { try { return new URL(h).host; } catch (e) { return ''; } })()),
  },
  { name: 'lite.duckduckgo.com', url: (q) => `https://lite.duckduckgo.com/lite/?q=${q}`, decode: (h) => h, skip: () => false },
  { name: 'html.duckduckgo.com', url: (q) => `https://html.duckduckgo.com/html/?q=${q}`, decode: (h) => { const m = h.match(/[?&]uddg=([^&]+)/); return m ? decodeURIComponent(m[1]) : h; }, skip: () => false },
  { name: 'baidu.com', url: (q) => `https://www.baidu.com/s?wd=${q}`, decode: (h) => h, skip: () => false },
];

function parseLinks(html, engine, limit) {
  const out = [];
  const seen = new Set();
  for (const m of String(html).matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>/gi)) {
    let href = engine.decode ? engine.decode(m[1]) : m[1];
    if (!/^https?:/i.test(href)) continue;
    if (engine.skip && engine.skip(href)) continue;
    const title = m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ url: href, title });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 真检索一次，返回 {ok, engine, results, attempts}。
 * opts.plausible(result) 传进来时：只有"有像样结果"的引擎才算数，否则继续试下一个 ——
 * 搜索引擎被限流/需要验证时会返回一堆无关页（实测：同一个查询先给官方 PDF，后来给视频站），
 * 那时候宁可换引擎，也别把垃圾当手册。
 */
async function webSearch(query, limit = 6, opts = {}) {
  const q = encodeURIComponent(String(query || '').slice(0, 200));
  const attempts = [];
  let firstOk = null;
  const deadline = Number(opts.deadline || 0);
  for (const e of ENGINES) {
    // 预算用完就别再换引擎：被限流的搜索引擎每换一个都要等满超时，
    // 六七个器件串下来能把"本地结果"拖到三分钟（实测 160s，而用户要的是先看见结果）
    if (deadline && Date.now() > deadline) {
      attempts.push({ engine: e.name, url: '', status: 0, bytes: 0, results: 0, error: '时间预算用完，未再换引擎' });
      break;
    }
    const url = e.url(q);
    const left = deadline ? Math.max(1500, deadline - Date.now()) : 12000;
    const r = await fetchUrl(url, { timeoutMs: Math.min(12000, left), maxBytes: 2 * 1024 * 1024 });
    const results = r.ok && r.text ? parseLinks(r.text, e, limit) : [];
    const plausible = opts.plausible ? results.filter(opts.plausible) : results;
    attempts.push({ engine: e.name, url, status: r.status || 0, bytes: r.bytes || 0, results: results.length, plausible: plausible.length, error: r.error || '' });
    if (plausible.length) return { ok: true, engine: e.name, results: plausible.length === results.length ? results : results, attempts };
    if (!firstOk && results.length) firstOk = { ok: true, engine: e.name, results, attempts };
  }
  if (firstOk) { firstOk.attempts = attempts; return firstOk; }   // 都不像样：还是把原样结果给调用方，由它自己判断
  return { ok: false, results: [], attempts, error: '所有引擎都没拿到结果（' + attempts.map((a) => `${a.engine}:${a.status || a.error || '空'}`).join('，') + '）' };
}

/** 找手册：先试 AI 给的 URL，再按检索词搜一遍（只认能真取到内容的）。 */
async function findDatasheet({ ref, part, url, query, dir, deadline = 0 }) {
  const tried = [];
  const hostOf = (u) => { try { return new URL(u).host; } catch (e) { return ''; } };
  // 只有「PDF 直链 / 厂商域名 / 手册聚合站」才算候选：早先写成只要 URL 里含 .com/ 就放行，
  // 结果百度知道、体育网站都能当"手册页面"（探针里当场看到 checklistinsider.com）。
  const AGG_RE = /alldatasheet|datasheet4u|datasheetspdf|datasheetcatalog|pdf1\.alldatasheet|lcsc|szlcsc|mouser|digikey/i;
  const good = (u) => /\.pdf($|\?)/i.test(u) || VENDOR_RE.test(hostOf(u)) || AGG_RE.test(u);
  const candidates = [];
  if (url) candidates.push({ url, from: 'ai' });
  // 官方域名白名单：检索结果里优先挑厂商站/官方文档站，第三方转载页只作兜底并标注
  const VENDOR_RE = /(^|\.)(ti\.com|st\.com|nxp\.com|microchip\.com|analog\.com|maximintegrated\.com|wch\.cn|espressif\.com|espressif\.cn|raspberrypi\.com|diodes\.com|onsemi\.com|vishay\.com|infineon\.com|toshiba\.com|renesas\.com|silabs\.com|gd32mcu\.com|gigadevice\.com|quark\.cn|ingenic\.com|rock-chips\.com|allwinnertech\.com|sgmicro\.com|nanosic\.com|sdk\.espressif\.(com|cn)|docs\.espressif\.com|datasheet|alldatasheet\.com|mouser|digikey|lcsc|szlcsc)$/i;
  const q = query || `${part} datasheet pdf`;
  const s = await webSearch(q, 15, {
    deadline,
    // 「像样」= PDF 直链 / 厂商域名 / 手册聚合站，或者标题/URL 里真的出现型号
    plausible: (r) => good(r.url) || (() => {
      const key = String(part).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
      return key.length >= 4 && (String(r.title || '').toUpperCase().includes(key) || r.url.toUpperCase().includes(key));
    })(),
  });
  // 每条检索路径都留痕：用户能看出「换了几个引擎、各自给了几条结果」
  tried.push({ url: '检索：' + q, from: 'search', status: s.ok ? 200 : 0, engine: s.engine || '', error: s.error || '', results: s.results.length, engines: (s.attempts || []).map((a) => `${a.engine}:${a.results}${a.plausible !== undefined ? '/' + a.plausible : ''}`) });
  const loose = [];
  for (const r of s.results) {
    if (candidates.length >= 6) break;
    if (!good(r.url)) continue;
    // 直觉上像手册（厂商站/PDF/半导体站）的排前面
    const host = hostOf(r.url);
    const official = VENDOR_RE.test(host);
    const pdfish = /\.pdf($|\?)/i.test(r.url);
    // 型号出现在标题里（或 PDF 文件名里）说明这条真是这个器件的手册，不是泛泛的首页
    const key = String(part).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    const mentions = key.length >= 4 && (String(r.title || '').toUpperCase().includes(key) || r.url.toUpperCase().includes(key));
    const rank = official && mentions ? 0 : official ? 1 : pdfish && mentions ? 2 : pdfish ? 3 : 4;
    candidates.push({ url: r.url, from: 'search', title: r.title, host, official, mentions, rank });
  }
  candidates.sort((a, b) => (a.rank || 0) - (b.rank || 0));
  // 兜底：标题/URL 里确实命中型号的其它页面（可能不是厂商官方）——严格候选全军覆没时再看它们
  for (const r of s.results) {
    if (loose.length >= 4) break;
    const host = hostOf(r.url);
    const key = String(part).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (key.length < 4) break;
    if (!(String(r.title || '').toUpperCase().includes(key) || r.url.toUpperCase().includes(key))) continue;
    if (candidates.some((c) => c.url === r.url)) continue;
    loose.push({ url: r.url, from: 'search-loose', title: r.title, host, official: VENDOR_RE.test(host), rank: 9 });
  }
  let firstHtml = null;
  let probeDone = false;
  for (const c of candidates) {
    const probe = await fetchUrl(c.url, { timeoutMs: 12000, maxBytes: 512 * 1024 });
    tried.push({ url: c.url, from: c.from, status: probe.status || 0, type: probe.type || '', ok: !!probe.ok });
    if (!probe.ok) continue;
    const isPdf = /pdf/i.test(probe.type || '') || /\.pdf($|\?)/i.test(c.url);
    if (isPdf) {
      const file = path.join(dir, MANUALS_DIR, `${String(ref || part).replace(/[\\/:*?"<>|\s]+/g, '_')}_${String(part).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40)}.pdf`);
      const full = await fetchUrl(c.url, { timeoutMs: 60000, maxBytes: MAX_PDF_BYTES, saveTo: file });
      if (full.ok && full.saved && full.bytes > 20000) {
        return { ref, part, status: 'downloaded', url: c.url, file: path.basename(full.saved), bytes: full.bytes, from: c.from, query: q, tried };
      }
      return { ref, part, status: 'not_found', url: c.url, note: `链接是 PDF 但下载失败或太小（${full.bytes || 0} B）`, query: q, tried };
    }
    if (!firstHtml && /html/i.test(probe.type || '')) { let h = ''; try { h = new URL(c.url).host; } catch (e) { h = ''; } firstHtml = { url: c.url, title: c.title || '', host: h }; }
  }
  if (!firstHtml && loose.length) {
    for (const c of loose) {
      const probe = await fetchUrl(c.url, { timeoutMs: 12000, maxBytes: 512 * 1024 });
      tried.push({ url: c.url, from: c.from, status: probe.status || 0, type: probe.type || '', ok: !!probe.ok });
      if (probe.ok && /html/i.test(probe.type || '')) {
        firstHtml = { url: c.url, title: c.title || '', host: c.host };
        break;
      }
    }
  }
  if (firstHtml) {
    // 只是网页也别急着收工：厂商产品页/资料页里通常挂着 PDF 直链，抓一把试试
    const page = await fetchUrl(firstHtml.url, { timeoutMs: 15000, maxBytes: 1024 * 1024 });
    const rel = [];
    if (page.ok && page.text) {
      for (const m of page.text.matchAll(/href=["']([^"']+\.pdf[^"']*)["']/gi)) {
        try { rel.push(new URL(m[1], firstHtml.url).toString()); } catch (e) { /* 忽略畸形链接 */ }
        if (rel.length >= 3) break;
      }
    }
    for (const pdfUrl of rel) {
      const file = path.join(dir, MANUALS_DIR, `${String(ref || part).replace(/[\\/:*?"<>|\s]+/g, '_')}_${String(part).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40)}.pdf`);
      const full = await fetchUrl(pdfUrl, { timeoutMs: 60000, maxBytes: MAX_PDF_BYTES, saveTo: file });
      tried.push({ url: pdfUrl, from: 'page-link', status: full.status || 0, type: full.type || '', ok: !!full.ok, bytes: full.bytes || 0 });
      const isPdf = /pdf/i.test(full.type || '') || /\.pdf($|\?)/i.test(pdfUrl);
      if (full.ok && full.saved && full.bytes > 20000 && isPdf) {
        return { ref, part, status: 'downloaded', url: pdfUrl, file: path.basename(full.saved), bytes: full.bytes, from: 'page-link', query: q, tried };
      }
    }
    const thirdParty = !VENDOR_RE.test(firstHtml.host || '');
    return {
      ref, part, status: 'page', url: firstHtml.url, official: !thirdParty,
      note: thirdParty
        ? '只找到第三方页面（非厂商官方），需人工确认后使用'
        : (rel.length ? '厂商在线手册页面（页面里的 PDF 直链没取到，已记录链接）' : '厂商在线手册页面（不是 PDF），已记录链接'),
      query: q, tried,
    };
  }
  return { ref, part, status: 'not_found', note: '未找到手册（网络检索无可用结果，需人工补充）', query: q, tried };
}

/* ------------------------------------------------------------ 立创通道 + 双通道竞速 */

/**
 * 立创(szlcsc)手册通道（2026-11-25 用户：「立创 + 厂商，立创和厂商同时进行，谁先找到对的用谁的」）：
 * 外部搜索引擎搜 site:www.szlcsc.com 型号（立创站内搜索 URL 是 robots.txt 禁区，绝不碰）
 * → 产品详情页（robots 放行）→ 隐藏 Chromium 渲染过 JS 挑战 → 页面里出现完整型号才算「对的」
 * → 提取页内 PDF 直链（wmsc/atta 静态 CDN）走现有下载管道。
 * 用户明确不用 C 编号（原理图是 KiCad 画的，不是立创 EDA）——一律按型号检索。
 */
async function findDatasheetLcsc({ ref, part, dir, deadline = 0 }) {
  const tried = [];
  const key = String(part || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  const q = `site:www.szlcsc.com ${part}`;
  if (key.length < 4) {
    return { ref, part, status: 'not_found', note: '型号太短，立创通道跳过', query: q, tried };
  }
  const pages = [];
  const pushPage = (raw, base) => {
    if (pages.length >= 3 || !raw) return;
    let u;
    try {
      u = new URL(String(raw).replace(/&amp;/g, '&'), base || 'https://www.szlcsc.com/');
    } catch {
      return;
    }
    const host = u.hostname.replace(/^(item|so|www|list)\./, '');
    if (!/(szlcsc|lcsc)\.com$/i.test(host)) return;
    const clean = u.origin + u.pathname;   // 去掉 ?fromZone / ?s_z 之类的跟踪参数
    // 产品页形态（2026-11-25 实测）：
    //   item.szlcsc.com/<编号>.html、item.szlcsc.com/details/…（国内站）
    //   www.lcsc.com/product-detail/C<编号>.html（国际站，编号是搜出来的、不需要用户提供）
    //   旧版 www.szlcsc.com/product/…
    if (!/(^\/\d+\.html$|\/details\/|\/product-detail\/|\/product\/)/i.test(u.pathname)) return;
    if (!pages.includes(clean)) pages.push(clean);
  };
  const grabLinks = (html, base) => {
    // 两种形态都要吃：① 相对 href（国际站是 /product-detail/C….html）——按 base 解析；
    // ② JSON 转义斜杠（页面数据里 https:\/\/…）——先把 \/ 还原成 / 再抓裸链接
    const flat = String(html).split('\\/').join('/');
    for (const m of flat.matchAll(/href="([^"]+)"/g)) pushPage(m[1], base);
    for (const m of flat.matchAll(/https?:\/\/(?:item|www|so|list)\.(?:szlcsc|lcsc)\.com\/[^"'\s<]+/g)) pushPage(m[0], base);
    // 相对路径 / JSON 内嵌（国际站数据里常见 "/product-detail/C….html"，不带 host、不带 href）
    for (const m of flat.matchAll(/["'(\s](\/(?:product-detail|details|product)\/[^"'\s<\\)]+)/g)) pushPage(m[1], base);
    for (const m of flat.matchAll(/["'(\s](\/\d+\.html)["')\s]/g)) pushPage(m[1], base);
  };

  const fx = require('../lcscFetch');
  // ① 立创国内站搜索页（so.szlcsc.com 子域 robots 只禁 /member/ —— 搜索页合规；
  //    JS 壳 + 指纹挑战，隐藏 Chromium 渲染过关后取产品链接。expect 用「产品链接出现」——
  //    型号会被搜索框回显，拿型号当判据会命中太早、结果列表还没渲染就收网）。
  //    匿名连查会被重定向登录中心（实测风控）→ reject 判据早停，别干等 30s。
  const searchDoc = await fx.fetchRendered(
    `https://so.szlcsc.com/global.html?k=${encodeURIComponent(part)}`,
    { timeoutMs: 30000, expect: 'item.szlcsc.com', reject: '登录中心' }
  );
  tried.push({ url: '立创搜索页 global.html?k=' + part, from: 'lcsc-search-page', status: searchDoc.ok ? 200 : 0, bytes: (searchDoc.html || '').length, waitedMs: searchDoc.waitedMs || 0, error: searchDoc.error || '' });
  if (searchDoc.ok) grabLinks(searchDoc.html, 'https://so.szlcsc.com/');

  // ② 立创国际站搜索页（www.lcsc.com，robots 只禁购物车/订单类；2026-11-25 实测无登录墙、可渲染）
  if (!pages.length) {
    const intlDoc = await fx.fetchRendered(
      `https://www.lcsc.com/search?q=${encodeURIComponent(part)}`,
      { timeoutMs: 30000, expect: 'lcsc.com/product' }   // 国际站暂无稳定登录墙标题，不设 reject（宁可等满也别误杀）
    );
    tried.push({ url: 'LCSC 国际站 search?q=' + part, from: 'lcsc-intl-search', status: intlDoc.ok ? 200 : 0, bytes: (intlDoc.html || '').length, waitedMs: intlDoc.waitedMs || 0, error: intlDoc.error || '' });
    if (intlDoc.ok) grabLinks(intlDoc.html, 'https://www.lcsc.com/');
  }

  // ③ 外部搜索引擎兜底（bing 的 site: 查询被 SEO 垃圾污染，只当补充源）
  if (!pages.length) {
    const s = await webSearch(q, 8, {
      deadline,
      plausible: (r) => /szlcsc\.com|lcsc\.com/i.test(r.url),
    });
    tried.push({ url: '检索：' + q, from: 'lcsc-search', status: s.ok ? 200 : 0, engine: s.engine || '', results: s.results.length, error: s.error || '' });
    for (const r of s.results) pushPage(r.url);
  }
  for (const pageUrl of pages) {
    const doc = await require('../lcscFetch').fetchRendered(pageUrl, { timeoutMs: 25000, expect: key });
    tried.push({ url: pageUrl, from: 'lcsc-page', status: doc.ok ? 200 : 0, bytes: (doc.html || '').length, waitedMs: doc.waitedMs || 0, error: doc.error || '' });
    if (!doc.ok) continue;
    // 「对的」= 渲染后的页面里出现完整型号（产品标题/型号行）
    const up = String(doc.html || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!up.includes(key)) continue;
    // PDF 提取（2026-11-25 实测修）：产品数据 JSON 里的 "pdfUrl" 是权威数据手册链接
    //   （形态 https://datasheet.lcsc.com/datasheet/pdf/<哈希>.pdf?productCode=C…）；
    //   页脚的 ISO/ROHS 证书（assets.lcsc.com/…/iso-certificate.pdf、/certification/rohs/…）
    //   曾被误抓成「手册」——一律进黑名单排除。
    const flat2 = String(doc.html).split('\\/').join('/');
    const pdfs = [];
    const addPdf = (raw) => {
      const u = String(raw).replace(/&amp;/g, '&');
      if (!/\.pdf($|\?)/i.test(u)) return;
      if (/certification|iso-certificate|rohs|认证/i.test(u)) return;
      if (!/lcsc|wmsc|atta/i.test(u)) return;
      if (!pdfs.includes(u)) pdfs.push(u);
    };
    for (const m of flat2.matchAll(/"pdfUrl"\s*:\s*"([^"]+)"/g)) addPdf(m[1]);
    if (!pdfs.length) {
      for (const m of flat2.matchAll(/href="([^"]+\.pdf[^"]*)"/gi)) addPdf(m[1]);
    }
    for (const pdfUrl of pdfs.slice(0, 3)) {
      const file = path.join(dir, MANUALS_DIR, `${String(ref || part).replace(/[\\/:*?"<>|\s]+/g, '_')}_${String(part).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40)}.pdf`);
      const full = await fetchUrl(pdfUrl, { timeoutMs: 60000, maxBytes: MAX_PDF_BYTES, saveTo: file });
      tried.push({ url: pdfUrl, from: 'lcsc-pdf', status: full.status || 0, type: full.type || '', ok: !!full.ok, bytes: full.bytes || 0 });
      const isPdf = /pdf/i.test(full.type || '') || /\.pdf($|\?)/i.test(pdfUrl);
      if (full.ok && full.saved && full.bytes > 20000 && isPdf) {
        return { ref, part, status: 'downloaded', url: pdfUrl, page: pageUrl, file: path.basename(full.saved), bytes: full.bytes, from: 'lcsc', query: q, tried };
      }
    }
  }
  return { ref, part, status: 'not_found', note: '立创通道未取到（无产品页 / 型号不匹配 / PDF 未下载成功）', query: q, tried };
}

/**
 * 双通道竞速（2026-11-25 用户原话：「立创和厂商同时进行，谁先找到对的用谁的」）：
 * 厂商/聚合通道与立创通道同时开跑，谁先给出 downloaded 用谁；都失败则合并两路留痕。
 * 输家如果也下了 PDF，删掉它那份 —— 同一器件手册目录里只留赢的那份。
 */
async function findDatasheetRace(opts) {
  // 本机缓存（2026-11-25）：同一器件手册下过就直接复用 —— 重新解析不重复打网站，也躲开风控
  const cachedName = `${String(opts.ref || opts.part).replace(/[\\/:*?"<>|\s]+/g, '_')}_${String(opts.part).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40)}.pdf`;
  try {
    const st = fs.statSync(path.join(opts.dir, MANUALS_DIR, cachedName));
    if (st && st.size > 20000) {
      return {
        ref: opts.ref, part: opts.part, status: 'downloaded', file: cachedName, bytes: st.size,
        from: 'cache', note: '本机已有手册（此前解析时下载过），直接复用', query: '', tried: [], race: ['缓存:命中'],
      };
    }
  } catch { /* 没有缓存照常检索 */ }
  const wrap = (i, name, p) => p.then((r) => ({ i, name, r })).catch((err) => ({
    i,
    name,
    r: {
      ref: opts.ref,
      part: opts.part,
      status: 'not_found',
      note: `${name}通道出错：${String((err && err.message) || err)}`,
      tried: [],
    },
  }));
  const jobs = [
    wrap(0, '厂商/聚合', findDatasheet(opts)),
    wrap(1, '立创', findDatasheetLcsc(opts)),
  ];
  const pending = new Set(jobs);
  const settled = [];
  let winner = null;
  while (pending.size) {
    const v = await Promise.race(pending);
    pending.delete(v);
    settled.push(v);
    if (v.r && v.r.status === 'downloaded') {
      winner = v;
      break;
    }
  }
  // 输家：静默收尾；它随后若也下了 PDF，删掉它那份，免得手册/里一个器件两份
  for (const j of pending) {
    j.then((v) => {
      if (winner && v.r && v.r.status === 'downloaded' && v.r.file) {
        try {
          fs.unlinkSync(path.join(opts.dir, MANUALS_DIR, v.r.file));
        } catch { /* ignore */ }
      }
    }).catch(() => {});
  }
  const race = settled.map((x) => `${x.name}:${x.r.status}`).concat(pending.size ? ['另一通道:已弃'] : []);
  if (winner) {
    return { ...winner.r, from: winner.r.from || winner.name, race };
  }
  // 双路都没下到：合并 tried 留痕，取信息更全的那条做主体（page 状态也算半成品）
  const pageHit = settled.map((x) => x.r).find((r) => r.status === 'page');
  const best = pageHit || settled[settled.length - 1].r;
  return {
    ...best,
    note: `${best.note || '未找到手册'}（竞速双通道：${race.join('，')}）`,
    tried: settled.flatMap((x) => (x.r && x.r.tried) || []),
    race,
  };
}

/* ------------------------------------------------------------------ 引擎调用 */

function extractText(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  const parts = res.parts || (res.info && res.info.parts) || (res.result && res.result.parts) || [];
  if (Array.isArray(parts)) {
    // 只认 type === 'text'：工具调用段也可能带 text 字段，混进来会把 JSON 弄脏（单测 C5 抓到过）
    return parts.filter((p) => p && p.type === 'text' && p.text).map((p) => p.text).join('\n');
  }
  if (typeof res.text === 'string') return res.text;
  return '';
}

/**
 * 从回答里抠出 JSON（模型常包在 ```json 里，前后还会啰嗦几句）。
 *
 * 修复链（实测踩到的瑕疵，逐条都是真出现过的）：
 *   ① 尾随逗号            {"a":[1,2,],}
 *   ② 全角标点把字符串切断  "role": "USB D-" ，接 USB_A 连接器 J4" }   ← 模型偶尔在值中间插「，」
 *      合法 JSON 里**不可能**出现 `"` 紧跟全角标点（`,` 必须是半角），所以把 `"<全角标点>` 收成
 *      单个全角标点一定是安全的合并；合并后引号配平就能解析。
 */
const FULLWIDTH = '，。；：、！？）】》”';
/**
 * ③ 字符串之外、紧跟在 `:` 后面的杂散 `|`：模型偶尔写成 `"pins": |\n[`（值前多打一个竖线）。
 * 合法 JSON 里 `:` 后面只可能是值（引号/数字/对象/数组/真假/空），不可能出现 `|`，
 * 所以"字符串外、紧跟在冒号后"的 `|` 一律删掉是安全的 —— 必须按字符串状态扫，别用全局正则
 * （否则会把字符串内容里的 `: |` 也改坏）。
 */
function fixStrayPipes(src) {
  let out = '';
  let inStr = false;
  let esc = false;
  let lastMeaning = '';   // 最近一个"非空白"字符（用来判断这个 | 是不是跟在冒号后）
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; lastMeaning = c; continue; }
    if (c === '|' && lastMeaning === ':') continue;   // 丢掉这个杂散竖线
    out += c;
    if (!/\s/.test(c)) lastMeaning = c;
  }
  return out;
}

function repairJson(src) {
  let t = src.replace(/,\s*([}\]])/g, '$1');                       // ① 尾随逗号
  t = t.replace(new RegExp('"\\s*([' + FULLWIDTH + '])', 'g'), '$1'); // ② 全角标点前的多余引号（允许中间有空格）
  t = fixStrayPipes(t);                                              // ③ 冒号后杂散竖线
  return t;
}

function extractJson(text) {
  if (!text) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const slice = body.slice(start, end + 1);
  try { return JSON.parse(slice); } catch (e) { /* 走修复链 */ }
  try { return JSON.parse(repairJson(slice)); } catch (e2) { return null; }
}

function buildPrompt({ deviceName, description, extra, digest, digestText }) {
  return [
    '你是硬件工程助手，服务对象是同一台设备上的软件工程（写固件的人）。',
    '下面给你一份从 KiCad 原理图 + PCB 自动抽出来的硬件摘要（引脚→网络来自 PCB 网表，可信）。',
    '',
    '【用户对这个设备的描述】',
    description || '（用户没写描述）',
    extra ? `\n【附加要求/描述词】\n${extra}` : '',
    '',
    '【硬件摘要】',
    digestText,
    '',
    '请输出**严格 JSON**（不要多余文字，不要 markdown 代码块之外的解释），结构：',
    '{',
    '  "device": { "name": "设备/工程名", "purpose": "这个设备是干什么的（2-4 句）", "power": "供电方式概述" },',
    '  "mcu": { "ref": "主控位号", "part": "型号", "notes": "主控要点（内核/主频/关键外设/启动方式）",',
    '           "flash": "外部Flash/PSRAM 型号与接口", "pins": [ { "pin": "MCU 引脚号", "role": "这个脚干什么用（一句话）" } ] },',
    '  "devices": [ { "ref": "位号", "part": "型号", "kind": "ic|module|connector",',
    '                 "function": "这个器件是什么（一句话）",',
    '                 "control": "软件怎么控制它（总线/寄存器/时序要点，2-3 句）",',
    '                 "datasheetQuery": "用于检索官方手册的检索词", "datasheetUrl": "确定知道官方手册直链才写，否则空字符串" } ]',
    '}',
    `要求：devices 里**只列由主控控制/连接的器件**（无源件可略过）；`,
    '**引脚对应关系不用你输出**（报告会用 PCB 网表自动生成引脚表），所以别在 JSON 里重复引脚，控制方式说清楚就行；',
    '字符串值里不要出现换行，也不要出现半角双引号；不确定的地方写「不确定」而不是猜。',
    '主控有多个（例如同时有 ESP32-P4 与 ESP32-C6）时，mcu 选主控，另一个写进 devices。',
  ].filter(Boolean).join('\n');
}

/** 叫内置 agent 分析一次。引擎不可用返回 {ok:false, error}，由调用方降级。 */
async function askEngine({ prompt, hwRoot, title, log, budgetMs }) {
  let mimo;
  try { mimo = require('../mimo'); } catch (e) { return { ok: false, error: '缺少 AI 引擎模块：' + String(e.message || e) }; }
  const st = mimo.status();
  if (!st || !st.running) {
    // 引擎没跑：先尝试拉起来（与 AI 窗口共用同一套隔离目录）
    try {
      if (log) log('内置 agent 未运行，正在启动…');
      await mimo.start({});
    } catch (e) { /* 下面统一报错 */ }
  }
  // 注意：mimo.ping() 返回**布尔**，不是对象 —— 早先按对象判断，明明引擎在跑也当「没响应」，
  // 结果每次都退回本地结果（实测踩过，探针里 AI 用量一直显示「未使用」）。
  const alive = await mimo.ping(8000).catch(() => false);
  if (!alive) return { ok: false, error: 'AI 引擎没响应（状态：' + JSON.stringify({ running: !!(st && st.running), port: st && st.port, error: (st && st.error) || '' }) + '）' };
  const home = (mimo.status() && mimo.status().home) || (mimo.mimoHome ? mimo.mimoHome() : '');
  const authRaw = safeRead(path.join(home, 'data', 'auth.json'));
  if (authRaw && !/"key"\s*:/.test(authRaw)) return { ok: false, error: 'AI 凭据里没看到 key（设置 → AI 里配置）' };
  if (!authRaw) return { ok: false, error: '没找到 AI 凭据文件 ' + path.join(home, 'data', 'auth.json') + '（设置 → AI 里配置）' };
  try {
    const s = await mimo.newSession({ directory: hwRoot, title: title || '硬件解析' });
    const sessionId = s && s.session && (s.session.id || s.session.sessionID);
    if (!sessionId) return { ok: false, error: '创建 AI 会话失败' };
    if (log) log('已创建 AI 会话，正在分析…');
    // 分两档：同步这一档不能让界面干等（实测这个模型写一份完整 JSON 可能要 4-8 分钟），
    // 超了就先给本地结果，剩下的交给后台那一档（见 analyze 的 aiPending）。
    const budget = Number(budgetMs || process.env.EP_AI_TIMEOUT_MS || process.env.EP_AI_SYNC_MS || 60000);
    let timedOut = false;
    const timer = new Promise((r) => setTimeout(() => { timedOut = true; r({ ok: false, error: `AI 归纳超过 ${Math.round(budget / 1000)}s 未返回` }); }, budget));
    const res = await Promise.race([mimo.send({ sessionId, text: prompt, directory: hwRoot }), timer]);
    if (timedOut) return { ok: false, error: 'AI 归纳超时（已改用本地解析结果）' };
    if (!res || res.ok === false) return { ok: false, error: (res && res.error) || '引擎返回错误' };
    const text = extractText(res.result || res);
    if (!text) return { ok: false, error: '引擎没有返回文本' };
    let json = extractJson(text);
    let text2 = text;
    if (!json) {
      // 模型答了但 JSON 有语法错（实测：全角标点把字符串引号切断）→ 让它在同一会话里只吐修正版
      if (log) log('AI 回答的 JSON 有语法错，让它重发一版…');
      const fixPrompt = '你上面那段 JSON 有语法错误。请**只输出修正后的完整 JSON**（结构与之前完全一致，'
        + '不要解释、不要多余文字、不要在字符串值里出现未转义的换行）。';
      const budget2 = Math.max(60000, Math.min(180000, budget));
      let t2 = false;
      const timer2 = new Promise((r) => setTimeout(() => { t2 = true; r({ ok: false, error: '二次修正超时' }); }, budget2));
      const res2 = await Promise.race([mimo.send({ sessionId, text: fixPrompt, directory: hwRoot }), timer2]);
      if (!t2 && res2 && res2.ok !== false) {
        const txt = extractText(res2.result || res2);
        if (txt) { json = extractJson(txt); text2 = text + '\n\n---\n\n（修正版）\n' + txt; }
      }
    }
    return { ok: true, json, text: text2, sessionId };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

function safeRead(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } }

/* ------------------------------------------------------------------ 报告生成 */

function reportMarkdown({ deviceName, description, extra, digest, ai, datasheets, aiNote, aiUsage }) {
  const L = [];
  const now = new Date().toLocaleString('zh-CN');
  L.push(`# AI 解析：${deviceName}`);
  L.push('');
  L.push(`- 解析时间：${now}`);
  L.push(`- 硬件工程：\`${digest.root}\``);
  L.push(`- 解析输入：原理图 ${digest.files.schematics.join('、') || '（无）'}；PCB ${digest.files.pcbs.join('、') || '（无）'}`);
  L.push(`- 器件 ${digest.stats.components} 个 · 网络 ${digest.stats.nets} 条 · 与主控相连的器件 ${digest.stats.mcuControlledDevices} 个`);
  L.push(`- AI 归纳：${aiUsage}`);
  L.push('');
  L.push('## 1. 设备是什么');
  L.push('');
  L.push(`**用户描述**：${description || '（未填写）'}`);
  if (extra) L.push('', `**附加描述词**：${extra}`);
  if (ai && ai.device) {
    if (ai.device.name) L.push('', `**AI 判定名称**：${ai.device.name}`);
    if (ai.device.purpose) L.push('', ai.device.purpose);
    if (ai.device.power) L.push('', `**供电**：${ai.device.power}`);
  }
  L.push('');
  L.push('## 2. 主控（软件区最需要的一段）');
  L.push('');
  const m = (ai && ai.mcu) || (digest.mcu ? { ref: digest.mcu.ref, part: digest.mcu.value, notes: digest.mcu.lib } : null);
  if (m) {
    L.push(`- 位号/型号：**${m.ref || digest.mcu?.ref || '—'} / ${m.part || digest.mcu?.value || '—'}**`);
    if (m.notes) L.push(`- 要点：${m.notes}`);
    if (m.flash) L.push(`- 外部存储：${m.flash}`);
  } else {
    L.push('（没识别出主控，请看下面的引脚表自行判断）');
  }
  if (digest.mcu && digest.mcu.others.length) {
    L.push(`- 板上另有疑似主控：${digest.mcu.others.map((o) => `\`${o.ref}\` ${o.value}（${o.pins} 脚）`).join('、')}`);
  }
  L.push('');
  L.push('### 主控引脚 → 网络（引脚名取自原理图符号；网络来自 PCB 网表，可直接核对）');
  L.push('');
  // 就三列：引脚写原理图里的 GPIO 名（焊盘号留在 解析结果.json 的 mcu.pinNames/pinNets 里，
  // 需要对着 PCB 查时再去看，不往这张表上堆 —— 用户明确说"不要外侧的编号"）
  L.push('| 主控引脚 | 网络 | AI 说明 |');
  L.push('| --- | --- | --- |');
  // 模型可能不再逐条给引脚（报告本来就以 PCB 网表为准），有就用、没有就留空
  const aiPins = new Map(((ai && ai.mcu && ai.mcu.pins) || []).map((p) => [String(p.pin), p]));
  const pinEntries = digest.mcu ? Object.entries(digest.mcu.pinNets) : [];
  for (const [pin, net] of pinEntries) {
    // 用户要的是原理图里的 GPIO 号（不是 QFN 外侧那个编号）；焊盘号单独一列留着对 PCB
    const label = mcuPinLabel(digest.mcu, pin);
    const a = aiPins.get(String(pin)) || {};
    L.push(`| \`${label.replace(/\|/g, '/')}\` | \`${String(net).replace(/\|/g, '/')}\` | ${(a.role || a.note || '').replace(/\|/g, '/')} |`);
  }
  if (!pinEntries.length) L.push('| — | — | — |');
  L.push('');
  L.push('## 3. 由主控控制的器件（怎么控制 / 挂在哪几个脚）');
  L.push('');
  const byRef = new Map(((ai && ai.devices) || []).map((d) => [String(d.ref).toUpperCase(), d]));
  let idx = 0;
  for (const c of digest.controlled.filter((x) => x.kind !== 'passive')) {
    idx += 1;
    const a = byRef.get(String(c.ref).toUpperCase()) || {};
    L.push(`### ${idx}. ${c.ref} · ${a.part || c.value || '（无型号）'}${c.kind === 'module' ? '（模组）' : ''}`);
    L.push('');
    if (a.function) L.push(`- 是什么：${a.function}`);
    if (a.control) L.push(`- 怎么控制：${a.control}`);
    const links = c.links.map((l) => {
      const ai2 = (a.pins || []).find((p) => String(p.pin) === String(l.pin)) || {};
      return `\`${l.pin}\` ↔ 主控 ${l.mcuPins.map((p) => '`' + mcuPinLabel(digest.mcu, p) + '`').join('/')} （网络 \`${l.net}\`）${ai2.note ? ' — ' + ai2.note : ''}`;
    });
    L.push('- 引脚对应：');
    for (const l of links) L.push(`  - ${l}`);
    const ds = datasheets.find((d) => String(d.ref).toUpperCase() === String(c.ref).toUpperCase());
    if (ds) {
      if (ds.status === 'downloaded') L.push(`- 技术手册：**已下载** → \`${MANUALS_DIR}/${ds.file}\`（${(ds.bytes / 1024 / 1024).toFixed(1)} MB）`);
      else if (ds.status === 'page') L.push(`- 技术手册：未找到 PDF，${ds.official === false ? '只找到**第三方页面**（非厂商官方，需人工确认）' : '找到厂商在线手册页面'} → ${ds.url}`);
      else L.push(`- 技术手册：**未找到手册**（已尝试检索「${ds.query}」，需人工补充）${ds.note ? ' · ' + ds.note : ''}`);
    } else {
      L.push('- 技术手册：未尝试（该器件不是主控控制的核心器件）');
    }
    L.push('');
  }
  if (!idx) L.push('（没有识别出由主控控制的器件）');
  L.push('## 4. 手册清单');
  L.push('');
  L.push('| 位号 | 器件 | 状态 | 位置/链接 |');
  L.push('| --- | --- | --- | --- |');
  for (const d of datasheets) {
    const st = d.status === 'downloaded' ? '已下载' : d.status === 'page' ? (d.official === false ? '第三方页面（非官方）' : '厂商在线页面') : '未找到手册';
    const where = d.status === 'downloaded' ? `\`${MANUALS_DIR}/${d.file}\`` : (d.url || '—');
    L.push(`| ${d.ref} | ${d.part} | ${st} | ${where} |`);
  }
  if (!datasheets.length) L.push('| — | — | 未尝试 | — |');
  L.push('');
  L.push('## 5. 给软件区的要点提示');
  L.push('');
  L.push(`- 本文件与 \`${RESULT_JSON}\` 可直接被 AI 工作区读取；引脚以 PCB 网表为准，改动硬件后请重新解析。`);
  L.push('- 总线类器件（I2C/SPI/I2S/UART）建议按上面列出的引脚组合初始化，注意 `DIR/EN` 这类控制脚的默认电平。');
  if (aiNote) {
    L.push('');
    L.push(`> 备注：${aiNote}`);
  }
  L.push('');
  return L.join('\n');
}

/* ------------------------------------------------------------------ 主流程 */

/**
 * 跑一次解析。
 * @param {{hwRoot:string, deviceName?:string, description?:string, promptExtra?:string,
 *          downloadDatasheets?:boolean, log?:(s:string)=>void}} opts
 */
/* 正在跑 AI 后台归纳的硬件工程（进程内）。用它把「上次没跑完就退出」留下的 aiPending 认出来：
   否则磁盘上那份会永远显示「后台归纳中…」（本会话就踩到了：一个短命 node 进程退出后文件被留在 pending）。 */
const AI_RUNNING = new Set();

async function analyze(opts = {}) {
  const hwRoot = opts.hwRoot;
  if (!hwRoot || !fs.existsSync(hwRoot)) return { ok: false, error: '硬件工程目录不存在' };
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const dir = ensure(hwRoot);
  const deviceName = opts.deviceName || path.basename(hwRoot);

  log('读取原理图与 PCB…');
  const d = digestMod.digest(hwRoot);
  if (!d.ok) return { ok: false, error: d.error || '解析失败' };
  if (!d.files.schematics.length && !d.files.pcbs.length) {
    return { ok: false, error: '这个工程里没有找到 .kicad_sch / .kicad_pcb 文件' };
  }
  const digestText = digestMod.digestToPrompt(d);
  log(`已抽取：器件 ${d.stats.components} 个、网络 ${d.stats.nets} 条、与主控相连的器件 ${d.stats.mcuControlledDevices} 个`);

  log('交给 AI 归纳…');
  const prompt = buildPrompt({ deviceName, description: opts.description, extra: opts.promptExtra, digest: d, digestText });
  const bgBudget = Number(process.env.EP_AI_BG_MS || 1500000);

  /**
   * 跑一次 AI 归纳。成功返回 {ok:true, json, usage, raw}；失败给出原因。
   * 之所以做成"可重复调用"：默认走后台（模型实测要 4-8 分钟，界面不能干等），
   * 探针想要确定性就把 waitForAi 打开，在这里同步等。
   */
  async function runAiOnce(budgetMs, tag) {
    const ai = await askEngine({ prompt, hwRoot, title: `硬件解析 ${deviceName}${tag || ''}`, log, budgetMs });
    if (ai.ok && ai.json) {
      return {
        ok: true,
        json: ai.json,
        usage: '已用内置 agent 归纳' + (tag ? '（后台补齐' : '（') + (ai.sessionId ? '，会话 ' + String(ai.sessionId).slice(0, 12) : '') + '）',
        raw: String(ai.text || ''),
      };
    }
    if (ai.ok && !ai.json) {
      // 引擎答了但结构化没过：原始回答仍然有价值 → 单独留一份给人看/修正
      try {
        fs.writeFileSync(path.join(dir, RAW_MD),
          '# AI 原始回答\n\n> 自动解析结构化失败，原文如下（供人工参考/修正）\n\n' + String(ai.text || ''), 'utf8');
      } catch (e) { /* 写不了就算了 */ }
      log(`AI 有回答但 JSON 没解析成功，已把原文存到 ${RAW_MD}`);
      return { ok: false, error: `AI 有回答但没能解析成结构化结果（原文见 ${RAW_MD}）` };
    }
    return { ok: false, error: ai.error || '未知原因' };
  }

  let aiJson = null;
  let aiUsage = '';
  let aiNote = '';
  let aiPending = false;
  let aiRawText = '';

  if (opts.waitForAi) {
    const r = await runAiOnce(Number(opts.aiBudgetMs || process.env.EP_AI_TIMEOUT_MS || 900000), '');
    if (r.ok) { aiJson = r.json; aiUsage = r.usage; aiRawText = r.raw; }
    else {
      aiUsage = '未使用（AI 没给出可用结构化结果，以下为本地解析结果）';
      aiNote = `AI 归纳未完成：${r.error}。可以先看本地抽取结果（引脚→网络直接来自 PCB 网表，仍然可信）。`;
      log('AI 归纳没成功：' + r.error);
    }
  } else {
    // 默认路径：先把本地结果给用户，AI 在后台补齐（完成后覆盖文件并通知界面）
    aiPending = true;
    aiUsage = '未使用（AI 归纳正在后台进行，完成后会自动更新结果）';
    aiNote = 'AI 归纳正在后台进行：模型写一份完整结果要几分钟，先给你本地抽取结果（引脚→网络取自 PCB 网表，可信）。'
      + 'AI 完成后本文件与弹窗里的内容会自动更新。';
  }

  const datasheets = [];
  if (opts.downloadDatasheets !== false) {
    const targets = [];
    const aiDevices = new Map(((aiJson && aiJson.devices) || []).map((x) => [String(x.ref).toUpperCase(), x]));
    for (const c of d.controlled.filter((x) => x.kind !== 'passive')) {
      const a = aiDevices.get(String(c.ref).toUpperCase()) || {};
      const part = String(a.part || c.value || '').trim();
      if (!part || part === '~' || /^net-|^dnp$/i.test(part)) continue;
      targets.push({ ref: c.ref, part, url: a.datasheetUrl || '', query: a.datasheetQuery || `${part} datasheet pdf` });
    }
    const uniq = [];
    const seen = new Set();
    for (const t of targets) {
      const key = String(t.part).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      uniq.push(t);
      if (uniq.length >= Number(process.env.EP_DATASHEET_MAX || 6)) break;
    }
    const dsBudget = Number(process.env.EP_DATASHEET_BUDGET_MS || 90000);
    const dsDeadline = Date.now() + dsBudget;
    for (let i = 0; i < uniq.length; i++) {
      const t = uniq[i];
      if (Date.now() > dsDeadline) {
        // 预算用完：剩下的如实记成"没查到（预算用完）"，别让界面继续干等
        log(`手册检索时间预算（${Math.round(dsBudget / 1000)}s）用完，剩下 ${uniq.length - i} 个器件不再逐一检索`);
        for (const rest of uniq.slice(i)) {
          datasheets.push({
            ref: rest.ref, part: rest.part, status: 'not_found',
            query: `${rest.part} datasheet pdf`,
            note: `检索时间预算（${Math.round(dsBudget / 1000)}s）用完，未逐一检索；点「重新解析」可再试`,
            tried: [],
          });
        }
        break;
      }
      log(`找手册 ${i + 1}/${uniq.length}：${t.ref} ${t.part}`);
      // 每个器件之间歇一下：短时间内连续打同一个搜索引擎，它会开始返回垃圾页/同意页（实测）
      if (i > 0) await new Promise((r) => setTimeout(r, Number(process.env.EP_DATASHEET_GAP_MS || 1200)));
      try {
        // 2026-11-25 用户：「立创和厂商同时进行，谁先找到对的用谁的」
        const r = await findDatasheetRace({ ref: t.ref, part: t.part, url: t.url, query: t.query, dir, deadline: dsDeadline });
        datasheets.push(r);
      } catch (err) {
        datasheets.push({ ref: t.ref, part: t.part, status: 'not_found', note: '检索出错：' + String((err && err.message) || err), query: t.query, tried: [] });
      }
    }
  } else {
    log('按设置跳过了手册下载');
  }

  const md = reportMarkdown({ deviceName, description: opts.description || '', extra: opts.promptExtra || '', digest: d, ai: aiJson, datasheets, aiNote, aiUsage });
  const result = {
    ok: true,
    version: 1,
    hwRoot,
    deviceName,
    parsedAt: new Date().toISOString(),
    description: opts.description || '',
    promptExtra: opts.promptExtra || '',
    aiUsage,
    aiNote,
    ai: aiJson,
    aiRaw: String(aiRawText || '').slice(0, 60000),
    digest: {
      files: d.files,
      inputs: d.inputs,
      stats: d.stats,
      mcu: d.mcu,
      controlled: d.controlled.filter((x) => x.kind !== 'passive'),
      nets: d.nets,
      labels: d.labels.slice(0, 200),
      components: d.components.map((c) => ({ ref: c.ref, value: c.value, kind: c.kind, pins: c.pins })),
    },
    datasheets,
    files: {},
  };
  const mdPath = path.join(dir, RESULT_MD);
  const jsonPath = path.join(dir, RESULT_JSON);
  const inputPath = path.join(dir, INPUT_JSON);
  // 先补全 result 再写盘：否则盘上的 JSON 里没有 files / aiPending（探针 D11 抓到过）
  result.files = { markdown: mdPath, json: jsonPath, inputs: inputPath, dir };
  result.aiPending = aiPending;
  fs.writeFileSync(mdPath, md, 'utf8');
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2), 'utf8');
  fs.writeFileSync(inputPath, JSON.stringify({
    hwRoot,
    deviceName,
    parsedAt: result.parsedAt,
    description: opts.description || '',
    promptExtra: opts.promptExtra || '',
    inputs: d.inputs,
    files: d.files,
  }, null, 2), 'utf8');

  // 后台把 AI 那一档补齐：模型慢也没关系，完成后自动覆盖 解析结果.md/json 并通知界面
  if (aiPending) {
    const notify = typeof opts.notify === 'function' ? opts.notify : () => {};
    AI_RUNNING.add(hwRoot);
    Promise.resolve()
      .then(() => runAiOnce(bgBudget, '（后台）'))
      .then((bg) => {
        AI_RUNNING.delete(hwRoot);
        if (!bg || !bg.ok || !bg.json) {
          log('AI 后台归纳未完成：' + ((bg && bg.error) || '没有结果'));
          notify({ hwRoot, message: 'AI 后台归纳未完成：' + ((bg && bg.error) || ''), kind: 'ai-failed' });
          return null;
        }
        const j2 = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        j2.ai = bg.json;
        j2.aiUsage = bg.usage || '已用内置 agent 归纳（后台补齐）';
        j2.aiNote = '';
        j2.aiRaw = String(bg.raw || '').slice(0, 60000);
        j2.aiPending = false;
        fs.writeFileSync(jsonPath, JSON.stringify(j2, null, 2), 'utf8');
        fs.writeFileSync(mdPath, reportMarkdown({
          deviceName,
          description: opts.description || '',
          extra: opts.promptExtra || '',
          digest: d,
          ai: bg.json,
          datasheets,
          aiNote: '',
          aiUsage: j2.aiUsage,
        }), 'utf8');
        log('✓ AI 归纳已在后台补齐，解析结果已更新');
        notify({ hwRoot, message: 'AI 归纳已在后台补齐，解析结果已更新', kind: 'ai-done' });
        return null;
      })
      .catch((e) => { AI_RUNNING.delete(hwRoot); log('AI 后台归纳异常：' + String((e && e.message) || e)); });
  }
  return result;
}

function loadResult(hwRoot) {
  if (!hwRoot) return { ok: false, error: '缺少硬件工程目录' };
  const dir = aiDir(hwRoot);
  const jsonPath = path.join(dir, RESULT_JSON);
  const mdPath = path.join(dir, RESULT_MD);
  if (!fs.existsSync(jsonPath)) return { ok: false, error: '暂无结果', dir };
  let json = null;
  try { json = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch (e) { return { ok: false, error: '结果文件损坏：' + String(e.message || e), dir }; }
  // 上次的 AI 后台任务如果已经不在本进程里跑（应用重启/进程退出打断了），
  // 磁盘上的 aiPending=true 就成了永远挂着的一句「后台归纳中…」—— 这里就地改判为"没跑完"。
  if (json && json.aiPending === true && !AI_RUNNING.has(hwRoot)) {
    json.aiPending = false;
    json.aiUsage = '未使用（上次 AI 归纳没跑完：应用关闭/重启把它打断了）';
    json.aiNote = '上次的 AI 归纳被退出打断了。点「重新解析」会重跑一遍（本地抽取 + 联网找手册照旧很快出结果）。';
    try { fs.writeFileSync(jsonPath, JSON.stringify(json, null, 2), 'utf8'); } catch (e) { /* 写不动就只在这次显示里改判 */ }
  }
  const md = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : '';
  const manuals = (() => { try { return fs.readdirSync(path.join(dir, MANUALS_DIR)); } catch (e) { return []; } })();
  // 结果是否已过期（硬件文件比结果新）
  let stale = false;
  try {
    const st = fs.statSync(jsonPath).mtimeMs;
    for (const p of [...(json.digest?.files?.schematics || []), ...(json.digest?.files?.pcbs || [])]) {
      const f = path.join(hwRoot, p);
      if (fs.existsSync(f) && fs.statSync(f).mtimeMs > st) stale = true;
    }
  } catch (e) { /* 判断不了就当不过期 */ }
  return { ok: true, json, markdown: md, manuals, dir, stale };
}

/** 未解析 / 已解析 的摘要（按钮上的「解析结果」小字用）。 */
function statusOf(hwRoot) {
  if (!hwRoot) return { ok: false, error: '缺少硬件工程目录' };
  const dir = aiDir(hwRoot);
  const jsonPath = path.join(dir, RESULT_JSON);
  if (!fs.existsSync(jsonPath)) return { ok: true, hasResult: false, dir };
  try {
    const j = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const st = fs.statSync(jsonPath);
    return {
      ok: true,
      hasResult: true,
      dir,
      parsedAt: j.parsedAt || st.mtime.toISOString(),
      deviceName: j.deviceName || '',
      mcu: j.digest && j.digest.mcu ? `${j.digest.mcu.ref} ${j.digest.mcu.value}` : '',
      devices: j.digest && j.digest.controlled ? j.digest.controlled.length : 0,
      // aiPending 只在"本进程真的还在跑"时为真，否则算上次没跑完（见 loadResult 里的说明）
      aiPending: j.aiPending === true && AI_RUNNING.has(hwRoot),
      manuals: (j.datasheets || []).filter((d) => d.status === 'downloaded').length,
      missing: (j.datasheets || []).filter((d) => d.status === 'not_found').length,
      aiUsage: j.aiUsage || '',
    };
  } catch (e) {
    return { ok: true, hasResult: true, dir, error: '结果文件读不出来' };
  }
}

module.exports = {
  analyze, loadResult, statusOf, ensure, aiDir, webSearch, findDatasheet, findDatasheetLcsc, findDatasheetRace,
  extractJson, extractText, reportMarkdown, buildPrompt, askEngine, fetchUrl,
};
