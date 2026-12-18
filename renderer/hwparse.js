/* EProject V5.3 — 硬件区「AI 解析原理图 + PCB」界面逻辑（渲染层）
 *
 * 用户要求（2026-09-28 原话）：
 *   「为硬件区域添加 AI 自动解析原理图+PCB 的按钮，点击后先弹出弹窗让用户介绍这个设备，解析
 *     所得到的内容在硬件工程文件夹下新建个文件夹存放…解析到由主控控制的元器件尝试去网络上
 *     寻找对应的技术手册，如果找不到手册需要备注…解析完成之后弹出一个弹窗让用户审阅解析结果。
 *     这个功能按钮位于硬件区域左侧栏的最下方。包含开始解析（重新解析）、解析结果（暂无结果）、
 *     设置图标（用户描述词设置）。AI 工作区允许直接访问相关信息。」
 *
 * 本文件只管界面与流程，重活在主进程：lib/ai/kicadDigest.js（抽取）+ lib/ai/parse.js（AI 归纳、
 * 手册检索、落盘到 <硬件工程>/EProject数据/AI解析/）。
 */
/* global eproject, getActiveHw, t */
(function () {
  'use strict';

  const api = () => eproject.aiParse;
  const $ = (s) => document.querySelector(s);
  const D = {
    justFinished: false,           // 本次会话刚跑完（左栏主按钮显示「解析完成」）
    hwRoot: '',
    status: null,
    busy: false,
    mode: 'intro',
    unsub: null,
  };

  /* ---------------------------------------------------------- 小工具 */
  function toast(msg, kind) {
    try {
      if (typeof window.toast === 'function') return window.toast(msg, kind === 'error' ? 'err' : '');
    } catch (e) { /* 没有就用自绘的 */ }
    let host = document.getElementById('toast-host');
    if (!host) { host = document.createElement('div'); host.id = 'toast-host'; document.body.appendChild(host); }
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => el.classList.remove('show'), 2600);
    setTimeout(() => el.remove(), 3200);
    requestAnimationFrame(() => el.classList.add('show'));
  }

  function hwRoot() {
    try {
      const h = typeof getActiveHw === 'function' ? getActiveHw() : null;
      return (h && (h.rootDir || h.root)) || '';
    } catch (e) { return ''; }
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /** 极简 markdown → HTML（标题/表格/列表/粗体/行内码/引用/分隔线）。够看解析报告就行。 */
  function mdToHtml(md) {
    const lines = String(md || '').split(/\r?\n/);
    const out = [];
    let inList = false;
    let inTable = false;
    const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
    const closeTable = () => { if (inTable) { out.push('</tbody></table>'); inTable = false; } };
    const inline = (s) => esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[\s(])\*([^*]+)\*/g, '$1<i>$2</i>');
    lines.forEach((raw) => {
      const line = raw.replace(/\s+$/, '');
      if (/^\s*$/.test(line)) { closeList(); closeTable(); return; }
      const h = line.match(/^(#{1,4})\s+(.*)$/);
      if (h) { closeList(); closeTable(); const lv = h[1].length; out.push(`<h${lv}>${inline(h[2])}</h${lv}>`); return; }
      if (/^---+$/.test(line.trim())) { closeList(); closeTable(); out.push('<hr/>'); return; }
      if (/^\s*>\s?/.test(line)) { closeList(); closeTable(); out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ''))}</blockquote>`); return; }
      const cell = line.trim().match(/^\|(.*)\|$/);
      if (cell) {
        const cols = cell[1].split('|').map((c) => c.trim());
        if (/^[\s:|-]+$/.test(cell[1]) && inTable) return;   // 分隔行
        if (!inTable) { out.push('<table><tbody>'); inTable = true; }
        out.push('<tr>' + cols.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>');
        return;
      }
      closeTable();
      const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/);
      if (li) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push(`<li>${inline(li[1])}</li>`);
        return;
      }
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    });
    closeList();
    closeTable();
    return out.join('\n');
  }

  /* ---------------------------------------------------------- 界面状态 */
  function setMode(mode) {
    D.mode = mode;
    const secs = { intro: '#ai-parse-sec-intro', run: '#ai-parse-sec-run', result: '#ai-parse-sec-result', set: '#ai-parse-sec-set' };
    Object.keys(secs).forEach((k) => {
      const el = $(secs[k]);
      if (el) el.classList.toggle('hidden', k !== mode);
    });
    const title = $('#ai-parse-title');
    if (title) {
      title.textContent = { intro: 'AI 解析原理图 + PCB', run: '正在解析…', result: 'AI 解析结果', set: '用户描述词设置' }[mode] || 'AI 解析';
    }
    const go = $('#btn-ai-parse-go');
    const cancel = $('#btn-ai-parse-cancel');
    const reveal = $('#btn-ai-parse-reveal');
    if (go) {
      go.classList.toggle('hidden', mode === 'run' || mode === 'result' || mode === 'set');
      go.textContent = goLabel(!!(D.status && D.status.hasResult));
      go.disabled = !!D.busy;
    }
    if (cancel) cancel.textContent = mode === 'result' ? '关闭' : '取消';
    if (reveal) reveal.classList.toggle('hidden', !(D.status && D.status.hasResult));
  }

  function open(mode) {
    const m = $('#ai-parse-modal');
    if (!m) return;
    m.classList.remove('hidden');
    setMode(mode || 'intro');
  }

  function close() {
    const m = $('#ai-parse-modal');
    if (m) m.classList.add('hidden');
  }

  /**
   * 有没有结果不再用「已解析/暂无结果」小角标表达（用户 2026-09-28：
   * 「解析结果不需要添加后缀就是解析结果」），改成把「解析结果」按钮点亮。
   */
  function setResultReady(on) {
    const b = $('#btn-ai-parse-result');
    if (b) b.classList.toggle('has-result', !!on);
    if (b) b.title = on ? '有解析结果，点开审阅' : '还没有解析结果';
  }

  /** 主按钮文字：开始解析 → 正在解析（跑的时候）→ 解析完成（本次跑完）／重新解析（已有结果再进来）。 */
  function goLabel(hasResult) {
    if (D.busy) return '正在解析';
    if (D.justFinished) return '解析完成';
    return hasResult ? '重新解析' : '开始解析';
  }

  /** 刷新左栏按钮/状态文字（进入硬件区、切换工程、解析完成后都调）。 */
  async function refresh() {
    const root = hwRoot();
    D.hwRoot = root;
    const go = $('#btn-ai-parse');
    if (!root) {
      setResultReady(false);
      const st = $('#ai-parse-state');
      if (st) st.textContent = '未选择硬件工程';
      if (go) { go.disabled = true; go.textContent = goLabel(false); }
      D.status = null;
      return;
    }
    let s = null;
    try { s = await api().status(root); } catch (e) { s = { ok: false, error: String((e && e.message) || e) }; }
    D.status = s || null;
    const st = $('#ai-parse-state');
    const has = !!(s && s.ok && s.hasResult);
    if (go) { go.disabled = !!D.busy; go.textContent = goLabel(has); }
    setResultReady(has);
    if (!s || !s.ok) { if (st) st.textContent = (s && s.error) || '未解析'; return; }
    // 用户 2026-09-28：「最下方的信息只需要最新的解析时间」——主控/受控器件/手册那些都不铺了
    // 用户 2026-09-29：这里的状态词从「未解析过」改成「未解析」（截图指这行字）。
    if (!has) { if (st) st.textContent = '未解析'; return; }
    if (st) st.textContent = fmtTime(s.parsedAt) || '已生成结果';
  }

  /* ---------------------------------------------------------- 解析流程 */
  function logLine(text) {
    const ul = $('#ai-parse-log');
    if (!ul) return;
    const li = document.createElement('li');
    li.textContent = text;
    ul.appendChild(li);
    ul.scrollTop = ul.scrollHeight;
    while (ul.children.length > 200) ul.removeChild(ul.firstChild);
  }

  async function saveSettings(patch) {
    try {
      const cur = (await eproject.store.getSettings()).aiParse || {};
      await eproject.store.setSettings({ aiParse: Object.assign({}, cur, patch) });
      return true;
    } catch (e) { return false; }
  }

  async function loadSettings() {
    let cfg = {};
    try { cfg = ((await eproject.store.getSettings()).aiParse) || {}; } catch (e) { cfg = {}; }
    const extra = $('#ai-parse-extra');
    const dl = $('#ai-parse-download');
    if (extra) extra.value = cfg.prompt || '';
    if (dl) dl.checked = cfg.downloadDatasheets !== false;
    return cfg;
  }

  async function fillFiles() {
    const el = $('#ai-parse-files');
    if (!el || !D.hwRoot) return;
    try {
      const f = await api().files(D.hwRoot);
      if (!f || !f.ok) { el.textContent = (f && f.error) || '读不到工程文件'; return; }
      // 只报文件名，不铺绝对路径（弹窗里一长串路径会挤成好几行）
      const base = (x) => String(typeof x === 'string' ? x : x.file || '').split(/[\\/]/).pop();
      const names = [...(f.schematics || []), ...(f.pcbs || [])].map(base).filter(Boolean);
      el.textContent = names.length
        ? `即将解析：原理图 ${(f.schematics || []).length} 个、PCB ${(f.pcbs || []).length} 个（${names.slice(0, 5).join('、')}${names.length > 5 ? ' 等' : ''}）`
        : '这个硬件工程里没找到 .kicad_sch / .kicad_pcb 文件';
    } catch (e) { el.textContent = '读不到工程文件：' + String((e && e.message) || e); }
  }

  async function run() {
    if (D.busy) return;
    const root = D.hwRoot || hwRoot();
    if (!root) { toast('没有硬件工程', 'warn'); return; }
    const desc = ($('#ai-parse-desc') || {}).value || '';
    D.busy = true;
    D.justFinished = false;
    // 点下去就变「正在解析」（左栏主按钮 + 弹窗里那个都跟着变）
    const goBtn = $('#btn-ai-parse');
    if (goBtn) { goBtn.textContent = '正在解析'; goBtn.disabled = true; }
    const goModal = $('#btn-ai-parse-go');
    if (goModal) goModal.textContent = '正在解析';
    $('#ai-parse-log') && ($('#ai-parse-log').innerHTML = '');
    setMode('run');
    logLine('硬件工程：' + root);
    if (D.unsub) D.unsub();
    D.unsub = api().onProgress((p) => {
      if (!p || p.hwRoot !== root) return;
      if (p.message) logLine(p.message);
      // AI 后台补齐完成：文件已被主进程改写 → 若正在看结果就刷新，否则更新状态行
      if (p.kind === 'ai-done') {
        toast('AI 归纳已补齐，解析结果已更新', 'ok');
        if (!$('#ai-parse-modal').classList.contains('hidden') && !$('#ai-parse-sec-result').classList.contains('hidden')) {
          setTimeout(showResult, 200);
        } else {
          setTimeout(refresh, 200);
        }
      }
    });
    // AI 归纳可能要几分钟：每 30s 说一句，别让人以为卡死了
    const t0 = Date.now();
    let hb = null;
    const heartbeat = () => {
      hb = setTimeout(() => {
        logLine(`AI 仍在分析…（已 ${Math.round((Date.now() - t0) / 1000)}s）`);
        heartbeat();
      }, 30000);
    };
    heartbeat();
    let res = null;
    try {
      res = await api().analyze({ hwRoot: root, deviceName: '', description: desc });
    } catch (e) {
      res = { ok: false, error: String((e && e.message) || e) };
    }
    D.busy = false;
    if (hb) clearTimeout(hb);
    if (!res || !res.ok) {
      logLine('✗ 解析失败：' + ((res && res.error) || '未知原因'));
      toast('解析失败：' + ((res && res.error) || ''), 'error');
      await refresh();   // 按钮文字回到「开始解析 / 重新解析」
      setMode('intro');
      return;
    }
    const pending = res && res.aiPending;
    D.justFinished = true;   // 本次跑完 → 左栏主按钮显示「解析完成」
    logLine(`✓ 完成（${Math.round((Date.now() - t0) / 1000)}s），结果已写入 EProjectData/AIAnalysis/`);
    if (pending) logLine('AI 归纳仍在后台进行：完成后结果会自动更新（可以先看本地抽取结果）');
    await saveSettings({ lastDescription: desc });
    await refresh();
    renderResult(res);
    setMode('result');
  }

  /* ---------------------------------------------------------- 结果渲染 */
  function renderResult(res) {
    const sum = $('#ai-parse-sum');
    const md = $('#ai-parse-md');
    const ul = $('#ai-parse-manuals');
    const j = (res && res.json) || res || {};
    const d = j.digest || {};
    if (sum) {
      const rows = [];
      rows.push(`<div class="ai-parse-kv"><span>解析时间</span><b>${esc(fmtTime(j.parsedAt))}</b></div>`);
      if (d.mcu) rows.push(`<div class="ai-parse-kv"><span>主控</span><b>${esc(d.mcu.ref + ' ' + d.mcu.value)}</b></div>`);
      if (d.stats) rows.push(`<div class="ai-parse-kv"><span>器件/网络</span><b>${esc(d.stats.components + ' / ' + d.stats.nets)}</b></div>`);
      if (d.controlled) rows.push(`<div class="ai-parse-kv"><span>受控器件</span><b>${esc(d.controlled.length)}</b></div>`);
      const aiState = res.aiPending || j.aiPending
        ? '后台归纳中…'
        : (/已用内置 agent|后台补齐/.test(j.aiUsage || '') ? '已参与' : '未参与（本地结果）');
      rows.push(`<div class="ai-parse-kv"><span>AI 归纳</span><b>${esc(aiState)}</b></div>`);
      sum.innerHTML = rows.join('');
    }
    if (ul) {
      const ds = j.datasheets || [];
      ul.innerHTML = ds.length ? ds.map((x) => {
        const cls = x.status === 'downloaded' ? 'ok' : x.status === 'page' ? 'warn' : 'bad';
        const txt = x.status === 'downloaded' ? `已下载 手册/${esc(x.file)}` : x.status === 'page' ? esc(x.url) : '未找到手册';
        return `<li><span class="ai-ds-ref">${esc(x.ref)}</span> ${esc(x.part)} <span class="ai-ds-${cls}">${txt}</span></li>`;
      }).join('') : '<li class="dim">没有需要查手册的器件</li>';
    }
    if (md) {
      const render = (markdown) => { md.innerHTML = mdToHtml(markdown); md.scrollTop = 0; };
      if (res.markdown) render(res.markdown);
      else if (res.dir || (D.status && D.status.dir)) {
        api().result(j.hwRoot || D.hwRoot).then((r) => render(r && r.markdown ? r.markdown : '（结果正文读取失败）')).catch(() => render('（结果正文读取失败）'));
      } else render('（没有正文）');
    }
  }

  async function showResult() {
    const root = D.hwRoot || hwRoot();
    if (!root) { toast('没有硬件工程', 'warn'); return; }
    open('result');
    const sum = $('#ai-parse-sum');
    const md = $('#ai-parse-md');
    const ul = $('#ai-parse-manuals');
    if (sum) sum.innerHTML = '<div class="dim">读取中…</div>';
    if (md) md.innerHTML = '';
    let r = null;
    try { r = await api().result(root); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (!r || !r.ok) {
      if (sum) sum.innerHTML = `<div class="dim">暂无结果</div><div class="ai-parse-hint">点「开始解析」：先简单介绍这个设备，AI 会结合原理图/PCB 一起解析，完成后这里就是审阅结果。</div>`;
      if (ul) ul.innerHTML = '';
      if (md) md.innerHTML = '';
      return;
    }
    renderResult(Object.assign({}, r.json, { markdown: r.markdown, json: r.json }));
    if (r.stale && sum) {
      sum.innerHTML += '<div class="ai-parse-stale">原理图/PCB 在解析之后有改动，建议重新解析</div>';
    }
  }

  /* ---------------------------------------------------------- 事件接线 */
  function wire() {
    const go = $('#btn-ai-parse');
    if (go) go.addEventListener('click', async () => { await loadSettings(); await fillFiles(); open('intro'); });
    const resBtn = $('#btn-ai-parse-result');
    if (resBtn) resBtn.addEventListener('click', () => { showResult(); });
    const setBtn = $('#btn-ai-parse-set');
    if (setBtn) setBtn.addEventListener('click', async () => { await loadSettings(); open('set'); });
    const goInModal = $('#btn-ai-parse-go');
    if (goInModal) goInModal.addEventListener('click', () => run());
    const cancel = $('#btn-ai-parse-cancel');
    if (cancel) cancel.addEventListener('click', () => close());
    const x = $('#btn-ai-parse-close');
    if (x) x.addEventListener('click', () => close());
    const reveal = $('#btn-ai-parse-reveal');
    if (reveal) reveal.addEventListener('click', async () => {
      const dir = (D.status && D.status.dir) || '';
      if (!dir) { toast('还没有解析结果目录', 'warn'); return; }
      try { await api().reveal(dir); } catch (e) { toast('打不开目录', 'error'); }
    });
    const m = $('#ai-parse-modal');
    if (m) {
      m.addEventListener('click', (e) => { if (e.target === m) close(); });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !m.classList.contains('hidden')) close();
      });
    }
    // 设置面板：改了就存（关窗口即生效），不弹提示
    const extra = $('#ai-parse-extra');
    if (extra) extra.addEventListener('change', async () => {
      const ok = await saveSettings({ prompt: extra.value });
      const st = $('#ai-parse-set-state');
      if (st) st.textContent = ok ? '已保存 · 下次解析生效' : '保存失败';
    });
    const dl = $('#ai-parse-download');
    if (dl) dl.addEventListener('change', async () => {
      const ok = await saveSettings({ downloadDatasheets: dl.checked });
      const st = $('#ai-parse-set-state');
      if (st) st.textContent = ok ? '已保存 · 下次解析生效' : '保存失败';
    });
    // 切换硬件工程 / 打开硬件区时刷新状态
    const sel = $('#hw-select');
    if (sel) sel.addEventListener('change', () => setTimeout(refresh, 60));
    const hwViewBtn = document.querySelector('.activity-btn[data-view="hw"]');
    if (hwViewBtn) hwViewBtn.addEventListener('click', () => setTimeout(refresh, 60));
  }

  window.hwParseRefresh = refresh;
  window.__hwParse = D;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { wire(); refresh(); });
  else { wire(); refresh(); }
  // 项目数据可能晚于脚本加载（app.js 先跑），再补一次
  setTimeout(refresh, 1200);
})();
