'use strict';

/**
 * 隐藏 Chromium 渲染抓取（2026-11-25 用户：「立创 + 厂商，谁先找到对的用谁的」）。
 *
 * 立创（www.szlcsc.com）全站挂 JS 指纹挑战（curl 只能拿到混淆挑战页，HTTP 203、cookie 种植），
 * 纯 HTTP 抓不动 —— 但 EProject 自己就是 Electron/Chromium：用隐藏窗口渲染页面、让挑战脚本
 * 自然跑过，再取 DOM。只用于 robots 放行的页面（产品详情页）；立创的站内搜索 URL 是
 * robots.txt `Disallow: /*?*` 的明令禁区，绝不去碰（拿产品页链接一律走外部搜索引擎）。
 */

let electronMod = null;
function getElectron() {
  if (!electronMod) electronMod = require('electron');
  return electronMod;
}

/** 挑战页指纹：还长这样就是没过挑战，继续等 */
function looksChallenged(html) {
  return /_xvasu|_xvtsc|a3_0x[0-9a-f]/i.test(html || '');
}

/**
 * 渲染抓取一个页面，返回 { ok, html, title, url, waitedMs, error }。
 * expect：期待在页面里出现的字符串（去非字母数字后比较）—— 挑战脚本过关后才出现真实内容，
 * 用它来判定「可以收网了」；不给 expect 就按固定等待取一次。
 */
async function fetchRendered(url, { timeoutMs = 25000, expect = '', reject = '' } = {}) {
  let win = null;
  const t0 = Date.now();
  try {
    const { BrowserWindow } = getElectron();
    win = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const want = norm(expect);
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      win.webContents.on('did-finish-load', finish);
      win.webContents.on('did-fail-load', finish);   // 挑战页 reload 造成的失败不算数，继续轮询
      setTimeout(finish, timeoutMs);
      win.loadURL(url).catch(() => finish());
    });
    // 轮询取 DOM：挑战页刷新几次才放真页；命中 expect（或超时后取最后一次）就收
    for (;;) {
      let html = '';
      try {
        html = await win.webContents.executeJavaScript('document.documentElement ? document.documentElement.outerHTML : ""');
      } catch { /* 窗口没了就用上次的 */ }
      const title = await win.webContents.executeJavaScript('document.title || ""').catch(() => '');
      const waited = Date.now() - t0;
      // 登录墙/风控页早停（2026-11-25 实测：匿名连查会被重定向到「嘉立创集团用户登录中心」）。
      // reject 只对**标题**判 —— 页面正文/导航条里常有 "Log in" 之类的正常链接，拿全文匹配会误杀真页面。
      if (reject && norm(title).includes(norm(reject))) {
        return { ok: false, html, title, url, waitedMs: waited, error: '被登录墙/风控拦截（' + reject + '）' };
      }
      if (want) {
        if (norm(html).includes(want)) {
          // 命中≠渲染完：SSR/JSON 里就有关键词，DOM 锚点可能还没水合 —— 稳 0.9s 再取最终 DOM
          await new Promise((r) => setTimeout(r, 900));
          let finalHtml = html;
          try {
            finalHtml = await win.webContents.executeJavaScript('document.documentElement ? document.documentElement.outerHTML : ""');
          } catch { /* 用上次的 */ }
          return { ok: true, html: finalHtml, title, url, waitedMs: Date.now() - t0 };
        }
        if (waited > timeoutMs) return { ok: false, html, title, url, waitedMs: waited, error: looksChallenged(html) ? 'JS 挑战未通过（超时）' : '页面里没有该型号' };
      } else {
        if (!looksChallenged(html) && html.length > 500) return { ok: true, html, title, url, waitedMs: waited };
        if (waited > timeoutMs) return { ok: !!html, html, title, url, waitedMs: waited, error: '超时' };
      }
      await new Promise((r) => setTimeout(r, 600));
    }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err), url };
  } finally {
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch { /* ignore */ }
  }
}

module.exports = { fetchRendered };
