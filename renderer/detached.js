/* EProject V5.3 — 独立窗口里的「硬件区 / 软件区」（用户 2026-09-29）
 *
 * 这一页不是在跑整份 app.js（那 6000 行绑定的是主窗口的 DOM），而是只承担两件事：
 *   1. 显示主窗口推过来的内容（硬件 = 左栏快照 + 板子/图纸的 SVG；软件 = code-server 的 URL）；
 *   2. 把这一栏里的操作**转发回主窗口**执行 —— 用户：「把硬件区域发送到第二屏幕需要保持现在
 *      在 eproject 中的全部功能」；状态（活动文档、图层开关、导出）都在主窗口那侧，
 *      这里只显示与转发，所以发出去之后功能一个不少。
 * 缩放/平移按「预览列」各存一份：页内开着「原理图 ｜ PCB」双栏时，这里也铺两列，各缩放各的。
 * 算法与主窗口一致（手势期间临时提合成层、只做 transform；停手 260ms 撤层让 Chromium
 * 按最终倍率自动重栅格化，不再改 SVG width/height sharpen 重光栅；2026-12-15），刻意不共用
 * app.js，免得把主窗口的状态机拖进这个窗口。
 */
const t = (key, params) => (window.EPI18N ? window.EPI18N.t(key, params) : key);
const $ = (sel, root = document) => root.querySelector(sel);

const kindParam = new URLSearchParams(location.search).get('kind') === 'sw' ? 'sw' : 'hw';
const state = { kind: kindParam, name: '', docFiles: [], railSnapshot: '' };

const stage = () => $('#dp-stage');

function setTitle(title, hint) {
  $('#dp-title').textContent = title || 'EProject';
  $('#dp-hint').textContent = hint || '';
}

/* ---------------- 预览列（每列一份独立缩放/平移状态） ---------------- */

const views = [];

function makeView(host) {
  const v = {
    host, baseX: 0, baseY: 0, baseW: 0, baseH: 0,
    scale: 1, rasterScale: 0, x: 0, y: 0, touched: false, layerTimer: null,
  };
  const innerOf = () => host.querySelector('.zoom-inner');
  const svgOf = () => host.querySelector('.zoom-inner > svg');
  let dragging = false;
  let pid = null;
  let lx = 0;
  let ly = 0;
  let wheelGeom = null;

  v.applyZoom = (sharpen = false) => {
    const inner = innerOf();
    const svg = svgOf();
    if (!inner) return;
    if (svg && (sharpen || !v.rasterScale)) {
      svg.setAttribute('width', String(Math.max(1, Math.round(v.baseW * v.scale))));
      svg.setAttribute('height', String(Math.max(1, Math.round(v.baseH * v.scale))));
      v.rasterScale = v.scale;
    }
    const k = v.rasterScale ? v.scale / v.rasterScale : 1;
    inner.style.transformOrigin = '0 0';
    inner.style.transform = k === 1
      ? `translate(${Math.round(v.x)}px, ${Math.round(v.y)}px)`
      : `translate(${Math.round(v.x)}px, ${Math.round(v.y)}px) scale(${k.toFixed(5)})`;
  };

  const setLayer = (on) => {
    const inner = innerOf();
    if (!inner) return;
    const wc = on ? 'transform' : '';
    if (inner.style.willChange !== wc) {
      inner.style.willChange = wc;
      inner.style.backfaceVisibility = on ? 'hidden' : '';
    }
  };
  const beginGesture = () => {
    if (v.layerTimer) { clearTimeout(v.layerTimer); v.layerTimer = null; }
    setLayer(true);
  };
  const endGestureSoon = (delay = 260) => {
    if (v.layerTimer) clearTimeout(v.layerTimer);
    v.layerTimer = setTimeout(() => {
      v.layerTimer = null;
      if (!dragging) setLayer(false);
    }, delay);
  };
  const endGestureNow = () => {
    if (v.layerTimer) { clearTimeout(v.layerTimer); v.layerTimer = null; }
    setLayer(false);
  };
  v.endGestureNow = endGestureNow;

  v.box = () => {
    const rect = host.getBoundingClientRect();
    return { cw: Math.max(1, rect.width - 24), ch: Math.max(1, rect.height - 24) };
  };

  /** 按内容外框定 viewBox（留 2% 余量），并把基准尺寸记在列自己的状态里。 */
  v.frameToContent = () => {
    const svg = svgOf();
    if (!svg) return false;
    let bx = 0;
    let by = 0;
    let bw = 0;
    let bh = 0;
    try {
      const bb = svg.getBBox();
      if (bb && bb.width > 0 && bb.height > 0) {
        bx = bb.x;
        by = bb.y;
        bw = bb.width;
        bh = bb.height;
      }
    } catch {
      /* 还没渲染时 getBBox 会抛 */
    }
    if (!bw || !bh) {
      const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
        bx = vb[0];
        by = vb[1];
        bw = vb[2];
        bh = vb[3];
      }
    }
    if (!bw || !bh) return false;
    const pad = Math.max(bw, bh) * 0.02;
    v.baseX = bx - pad;
    v.baseY = by - pad;
    v.baseW = bw + pad * 2;
    v.baseH = bh + pad * 2;
    svg.setAttribute('viewBox', `${v.baseX} ${v.baseY} ${v.baseW} ${v.baseH}`);
    return true;
  };

  v.fit = () => {
    if (!svgOf() || !v.baseW) return;
    endGestureNow();
    wheelGeom = null;
    const { cw, ch } = v.box();
    v.scale = Math.min(cw / v.baseW, ch / v.baseH);
    v.x = (cw - v.baseW * v.scale) / 2;
    v.y = (ch - v.baseH * v.scale) / 2;
    v.rasterScale = 0;
    v.touched = false;
    v.applyZoom(true);
  };

  /** 装一份新图（重置视图）。 */
  v.mount = (svgHtml) => {
    endGestureNow();
    wheelGeom = null;
    host.innerHTML = `<div class="zoom-inner">${svgHtml}</div>`;
    const svg = svgOf();
    if (!svg) return;
    svg.style.maxWidth = 'none';
    svg.style.shapeRendering = 'geometricPrecision';
    v.frameToContent();
    v.rasterScale = 0;
    v.touched = false;
    requestAnimationFrame(() => v.fit());
  };

  /** 换图但保留当前视图（同一块板子改图层、或双栏重推同一份时走这里）。 */
  v.swap = (svgHtml) => {
    const inner = innerOf();
    if (!inner || !v.baseW) return v.mount(svgHtml);
    endGestureNow();
    const { cw, ch } = v.box();
    const keep = v.touched;
    const scale = v.scale || 1;
    const cx = v.baseX + (cw / 2 - v.x) / scale;
    const cy = v.baseY + (ch / 2 - v.y) / scale;
    inner.innerHTML = svgHtml;
    const svg = svgOf();
    if (!svg) return;
    svg.style.maxWidth = 'none';
    svg.style.shapeRendering = 'geometricPrecision';
    if (!v.frameToContent()) return;
    v.rasterScale = 0;
    if (!keep) return v.fit();
    v.scale = scale;
    v.x = cw / 2 - (cx - v.baseX) * scale;
    v.y = ch / 2 - (cy - v.baseY) * scale;
    v.applyZoom(true);
  };

  // 滚轮缩放（锚点保持在鼠标下）；一次连续手势只量一次宿主矩形，避免每帧 getBoundingClientRect 强制布局
  host.onwheel = (e) => {
    e.preventDefault();
    const now = performance.now();
    if (!wheelGeom || now - wheelGeom.t > 600) {
      const rect = host.getBoundingClientRect();
      wheelGeom = { left: rect.left, top: rect.top, t: now };
    } else {
      wheelGeom.t = now;
    }
    const mx = e.clientX - wheelGeom.left - 12;
    const my = e.clientY - wheelGeom.top - 12;
    const prev = v.scale;
    const factor = e.deltaY > 0 ? 0.9 : 1.1;
    const next = Math.min(24, Math.max(0.15, prev * factor));
    v.x = mx - ((mx - v.x) / prev) * next;
    v.y = my - ((my - v.y) / prev) * next;
    v.scale = next;
    v.touched = true;
    beginGesture();
    v.applyZoom(false);
    endGestureSoon(260);
  };
  // 指针拖拽平移（指针捕获：拖到窗口外也不会卡住）
  host.onpointerdown = (e) => {
    dragging = true;
    beginGesture();
    pid = e.pointerId;
    lx = e.clientX;
    ly = e.clientY;
    try { host.setPointerCapture(e.pointerId); } catch { /* noop */ }
    e.preventDefault();
  };
  host.onpointermove = (e) => {
    if (!dragging || e.pointerId !== pid) return;
    v.x += e.clientX - lx;
    v.y += e.clientY - ly;
    lx = e.clientX;
    ly = e.clientY;
    v.touched = true;
    v.applyZoom(false);
  };
  const end = (e) => {
    if (!dragging || e.pointerId !== pid) return;
    dragging = false;
    endGestureNow();
    try { if (host.hasPointerCapture(e.pointerId)) host.releasePointerCapture(e.pointerId); } catch { /* noop */ }
  };
  host.onpointerup = end;
  host.onpointercancel = end;
  host.ondblclick = () => v.fit();
  new ResizeObserver(() => { wheelGeom = null; if (!v.touched) v.fit(); }).observe(host);
  return v;
}

/** 铺 1 或 2 列；列数没变就沿用原来的列（各自保留缩放/平移）。 */
function ensureCols(n) {
  if (views.length === n) return views;
  stage().innerHTML = Array.from({ length: n }, (_, i) => `<div class="hw-preview zoomable bg-dark" data-col="${i}"></div>`).join('');
  views.length = 0;
  stage().querySelectorAll('.hw-preview').forEach((host) => views.push(makeView(host)));
  return views;
}

/* ---------------- 硬件区左栏：原样搬过来 + 点击转发回主窗口 ----------------
 * 用户 2026-09-29：「把硬件区域发送到第二屏幕需要保持现在在 eproject 中的全部功能」。
 * 做法：主窗口把 .hw-side 的 innerHTML 快照一起推过来（内容/选中态/图层勾选都在里面），
 * 这里只负责显示；里面的点击与勾选通过 pane.action 转回主窗口执行，执行完主窗口再推一份新的，
 * 于是「发出去」之后功能与界面上和留在 EProject 里完全一致。
 */
function sendAction(action) {
  try {
    eproject.pane.action({ kind: 'hw', action });
  } catch {
    /* 主窗口不在（正在关）→ 忽略 */
  }
}

function mountRail(html) {
  const rail = $('#dp-rail');
  if (!rail) return;
  rail.classList.toggle('hidden', state.kind !== 'hw');
  if (state.kind !== 'hw') return;
  if (!html || html === state.railSnapshot) return;
  // 图层浮窗的开合状态跨快照保持（每勾一次图层主窗口都会推新快照，别把浮窗弹没）（2026-11-29）
  const oldFloat = rail.querySelector('#hw-layers-float');
  const floatOpen = !!(oldFloat && !oldFloat.classList.contains('hidden'));
  const fltStyle = oldFloat ? oldFloat.getAttribute('style') : '';
  // 滚动容器换成了内层 .hw-side-scroll（导航栏渐隐改造，2026-11-29）
  const oldScroll = rail.querySelector('.hw-side-scroll');
  const keep = oldScroll ? oldScroll.scrollTop : rail.scrollTop;
  state.railSnapshot = html;
  rail.innerHTML = html;
  const sc = rail.querySelector('.hw-side-scroll');
  if (sc) sc.scrollTop = keep;
  else rail.scrollTop = keep;
  if (floatOpen) {
    const f = rail.querySelector('#hw-layers-float');
    if (f) {
      f.classList.remove('hidden');
      if (fltStyle) f.setAttribute('style', fltStyle);
    }
  }
}

function bindRail() {
  const rail = $('#dp-rail');
  if (!rail) return;
  // 图层开关（勾选框）
  rail.addEventListener('change', (e) => {
    const cb = e.target.closest && e.target.closest('input[data-layer]');
    if (!cb) return;
    sendAction({ a: 'layer', name: cb.getAttribute('data-layer'), on: !!cb.checked });
  });
  // 文档切换 + 各种按钮
  rail.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('button');
    if (btn && btn.id) {
      const mapped = {
        'btn-hw-split': 'split',
        'btn-hw-layers-all': 'layersAll',
        'btn-hw-layers-cu': 'layersCu',
        'btn-hw-layers-reset': 'layersReset',
        'btn-add-sheet': 'addSheet',
        'btn-add-pcb': 'addPcb',
        'btn-ai-parse': 'aiParse',
        'btn-ai-parse-result': 'aiParseResult',
        'btn-ai-parse-set': 'aiParseSet',
      }[btn.id];
      if (mapped) {
        e.preventDefault();
        sendAction({ a: mapped });
        return;
      }
    }
    const li = e.target.closest && e.target.closest('li');
    if (li && li.title) {
      const ul = li.closest('ul');
      if (ul && ul.id === 'ibom-list') {
        sendAction({ a: 'doc', type: 'ibom', file: li.dataset.pcbFile || li.title });
      } else {
        sendAction({ a: 'doc', type: ul && ul.id === 'pcb-list' ? 'pcb' : 'sheet', file: li.title });
      }
    }
  });
}

/* ---------------- 软件区：code-server iframe ---------------- */

function mountSw(url) {
  const el = stage();
  if (!url) {
    el.innerHTML = `<div class="placeholder">${t('code-server 还没启动')}</div>`;
    return;
  }
  let frame = el.querySelector('iframe');
  if (!frame) {
    el.innerHTML = '<iframe title="EProject VSCodium"></iframe>';
    frame = el.querySelector('iframe');
  }
  if (frame.getAttribute('src') !== url) frame.setAttribute('src', url);
}

/* ---------------- 内容接收 ---------------- */

/** 顶栏上的「并排」图标（用户 2026-09-29 从左栏文字按钮挪上来）：只有硬件区有，
 *  开着的状态与可用性都由主窗口推过来的 payload 决定；点了转发回主窗口切。 */
function syncSplitBtn(payload = {}) {
  const btn = $('#dp-split');
  if (!btn) return;
  if (state.kind !== 'hw') { btn.classList.remove('show'); return; }
  btn.classList.add('show');
  const on = !!payload.split;
  const allowed = payload.allowSplit !== false;
  btn.classList.toggle('active', on);
  btn.disabled = !allowed;
  btn.title = !allowed ? t('仅「硬件」布局可用') : (on ? t('取消并排，回到单栏') : t('并排显示原理图与 PCB'));
  btn.setAttribute('aria-label', btn.title);
}

/** 图层设置按钮（2026-11-29）：可用态跟主窗口的图层面板走（没 PCB 就灰掉）。 */
function syncLayersBtn(payload = {}) {
  const btn = $('#dp-layers');
  if (!btn) return;
  if (state.kind !== 'hw') { btn.classList.remove('show'); return; }
  btn.classList.add('show');
  const on = payload.layersOn !== false;
  btn.disabled = !on;
  btn.title = on ? t('图层设置') : t('当前没有 PCB 图层');
  btn.setAttribute('aria-label', btn.title);
  if (!on) {
    const flt = $('#dp-rail #hw-layers-float');
    if (flt) flt.classList.add('hidden');
    btn.classList.remove('active');
  }
}

function render(payload = {}) {
  const isSw = state.kind === 'sw';
  if (isSw) {
    if (payload.name || payload.docFile) state.name = payload.name || state.name;
    /* 用户 2026-10-26：无边框标题栏「左侧显示 EProject·VScodium」——
       原来的「软件 · <工作区名>」和「未检测到第二屏幕…」提示都不再占这一栏
       （工作区名在 VScodium 自己的标题栏里有；没第二屏时主窗口有 toast 提示） */
    setTitle('EProject · VScodium');
    mountSw(payload.url || '');
    return;
  }

  // 左栏（列表 / 图层 / AI 解析）跟着一起刷新
  if (payload.rail) mountRail(payload.rail);
  syncSplitBtn(payload);
  syncLayersBtn(payload);

  const names = [payload.name, payload.name2].filter(Boolean);
  const docs = [payload.docFile, payload.docFile2].filter(Boolean);
  if (names.length) state.name = names[0];
  // 2026-12-12 用户：「不要有硬件点，只用显示工程名称就行。不要未检测...的小字」
  setTitle(payload.projectName || names.join(' ｜ '), '');

  const htmls = [payload.svg, payload.svg2].filter(Boolean);
  if (!htmls.length) {
    if (!views.length) stage().innerHTML = `<div class="placeholder">${t('还没有可显示的图纸')}</div>`;
    return;
  }
  const sameDocs = docs.length === state.docFiles.length && docs.every((f, i) => f === state.docFiles[i]);
  state.docFiles = docs;
  const vs = ensureCols(htmls.length);
  vs.forEach((v, i) => {
    // 同一份文档（改图层/重推）→ 保留视图；换了文档或列数变了 → 重新适配
    if (sameDocs && v.baseW) v.swap(htmls[i]);
    else v.mount(htmls[i]);
  });
}

/* ---------------- 交互 ---------------- */

/* 用户 2026-10-26：标题栏按钮 —— 最小化 / 最大化 / 关闭（2026-12-12 起「收回」按钮已删，关窗即收回） */
$('#dp-min').onclick = () => eproject.win.minimize();
$('#dp-max').onclick = async () => {
  const maxed = await eproject.win.maximize();
  $('#dp-max').classList.toggle('maximized', !!maxed);
};
$('#dp-winclose').onclick = () => eproject.win.close();
eproject.win.onState((s) => {
  const big = !!(s && (s.maximized || s.fullscreen));
  $('#dp-max').classList.toggle('maximized', big);
  // 最大化/全屏 → 直角（和普通窗口一致）；普通态保持 8px 圆角（2026-10-26）
  document.body.classList.toggle('squared', big);
});
// 双击标题栏空白处 = 最大化 / 还原（和普通标题栏一致）
$('.dp-bar').addEventListener('dblclick', (e) => {
  if (e.target.closest && e.target.closest('button')) return;
  $('#dp-max').click();
});
// 用户 2026-09-29：页内那个「原理图 ｜ PCB」开关挪到了硬件区顶栏、改成图标；
// 这一栏搬到独立窗口后图标也在这里，点了照旧转回主窗口执行（功能不缩水）。
$('#dp-split').onclick = () => sendAction({ a: 'split' });

/* 图层设置浮窗（2026-11-29 用户 ②③）：浮窗本体在左栏快照里（#dp-rail #hw-layers-float），
 *  这里的按钮只管弹/收与定位；里面勾选/按钮的事件仍走 bindRail 转发回主窗口执行（功能不缩水）。 */
function toggleDpLayers() {
  const flt = $('#dp-rail #hw-layers-float');
  const btn = $('#dp-layers');
  if (!flt || !btn || btn.disabled) return;
  if (!flt.classList.contains('hidden')) {
    flt.classList.add('hidden');
    btn.classList.remove('active');
    return;
  }
  flt.classList.remove('hidden');
  btn.classList.add('active');
  // 挂在按钮正下方、右缘对齐；贴边就往里收，四周留白 ≥10px
  const r = btn.getBoundingClientRect();
  const w = flt.offsetWidth;
  const h = flt.offsetHeight;
  const left = Math.min(Math.max(10, r.right - w), Math.max(10, window.innerWidth - w - 10));
  let top = r.bottom + 8;
  if (top + h > window.innerHeight - 10) top = Math.max(10, window.innerHeight - h - 10);
  flt.style.left = `${Math.round(left)}px`;
  flt.style.top = `${Math.round(top)}px`;
}
$('#dp-layers').onclick = () => toggleDpLayers();
// 浮层三规矩：点框外关闭、Esc 关闭，但监听下一拍再挂（打开的那一波点击不会当场关掉它）
setTimeout(() => {
  const hide = () => {
    const flt = $('#dp-rail #hw-layers-float');
    if (flt) flt.classList.add('hidden');
    const b = $('#dp-layers');
    if (b) b.classList.remove('active');
  };
  document.addEventListener('mousedown', (e) => {
    const flt = $('#dp-rail #hw-layers-float');
    if (!flt || flt.classList.contains('hidden')) return;
    if (flt.contains(e.target)) return;
    if (e.target && e.target.closest && e.target.closest('#dp-layers')) return;
    hide();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide();
  }, true);
}, 0);

window.addEventListener('resize', () => {
  if (state.kind === 'hw') for (const v of views) if (!v.touched) v.fit();
});

(async () => {
  bindRail();
  const ctx = await eproject.pane.context(state.kind);
  /* 圆角形态（2026-10-26）：铺满第二屏 = padding 0 四角照圆；同屏独立窗口四周留
     透明边给阴影（窗口外框在 lib/paneWindows.js 里已把这圈边算进去）。 */
  document.body.classList.toggle('fill', !!(ctx && ctx.secondScreen));
  if (ctx && ctx.fullscreen) document.body.classList.add('squared');
  // 标题由 render 按 kind 定（sw = EProject · VScodium），这里不再先塞一次旧标题
  if (ctx) render(ctx);
  $('#dp-max').classList.toggle('maximized', !!(await eproject.win.isMaximized()));
  eproject.pane.onContent((payload) => render(payload));
})();
