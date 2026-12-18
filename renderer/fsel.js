/* ============================================================================
 * 自绘下拉：把原生 <select> 换成 AI 栏那套 .ai-sel 外观（renderer/app.js 里对话/模型两条下拉同款）。
 *
 * 起因（用户 2026-09-28，调试页）：原生 <select> 的弹层由系统画 —— 白底 + 系统自带圆角，
 * 和这套深色、直角（2px）的 UI 贴不到一起；用户指着 AI 会话那条自绘下拉说「学习一下图二的如何处理的」。
 *
 * 做法：原生 select 留在 DOM 里当"值仓"——调试页现有的 fillSelect() 填选项、读 .value、
 * 监听 change 全部一字不改；外面套 div.ai-sel > button.ai-sel-btn + div.ai-sel-menu。
 * 关键点：**每次展开时重新读一遍 options**，所以随时 fillSelect() 都不会和自绘那份脱节；
 * 原生 change（含代码里 dispatchEvent 的）也会把标题同步回来。
 * ==========================================================================*/
(function (global) {
  'use strict';

  const NATIVE_CLS = 'fsel-native';
  const OPEN_CLS = 'open';

  function labelOf(sel) {
    // selectedIndex 可能是 -1：选项一条都没有（还没扫描/没连设备），或者代码把 value 设成了
    // 不存在的值 —— 原生 select 此时显示空框，自绘那份也要有兜底，否则按钮里一片空白像坏了
    const o = sel.options[sel.selectedIndex] || sel.options[0];
    return o ? String(o.textContent || '') : '';
  }

  /** 把原生选项画成菜单行（展开时调用，永远和原生同步） */
  function buildMenu(sel, menu) {
    menu.textContent = '';
    for (let i = 0; i < sel.options.length; i++) {
      const o = sel.options[i];
      const row = document.createElement('div');
      row.className = 'ai-sel-opt' + (i === sel.selectedIndex ? ' active' : '');
      row.dataset.idx = String(i);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', i === sel.selectedIndex ? 'true' : 'false');
      const txt = document.createElement('span');
      txt.className = 'ai-sel-opt-label';
      txt.textContent = String(o.textContent || '');
      row.appendChild(txt);
      if (o.disabled) row.classList.add('disabled');
      row.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (o.disabled) return;
        sel.selectedIndex = i;
        // 走原生路径：调试页的 change 监听（切设备、写字形参数…）照旧触发
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        setOpen(sel.__fsel, false);
        sync(sel);
      });
      menu.appendChild(row);
    }
  }

  function setOpen(f, open) {
    if (!f) return;
    f.wrap.classList.toggle(OPEN_CLS, !!open);
    f.menu.classList.toggle('hidden', !open);
    f.btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      buildMenu(f.sel, f.menu);
      // 展开时把当前这条滚到可见处（选项多的时候别让用户自己找）
      const act = f.menu.querySelector('.ai-sel-opt.active');
      if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest' });
    }
  }

  /** 关闭页面上所有自绘下拉（点空白处 / 开另一个时用） */
  function closeAll(except) {
    document.querySelectorAll('.ai-sel.fsel.open').forEach((w) => {
      if (w !== except) setOpen(w.__fsel, false);
    });
  }

  function sync(sel) {
    const f = sel && sel.__fsel;
    if (!f) return;
    const empty = !sel.options.length;
    f.wrap.classList.toggle('empty', empty);
    f.btn.querySelector('.ai-sel-label').textContent = empty ? '—' : labelOf(sel);
    f.wrap.classList.toggle('disabled', !!sel.disabled);
    f.btn.disabled = !!sel.disabled;
  }

  function attach(sel) {
    if (!sel || sel.__fsel) return sel && sel.__fsel;
    const wrap = document.createElement('div');
    wrap.className = 'ai-sel fsel';
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel.classList.add(NATIVE_CLS);
    sel.setAttribute('tabindex', '-1');
    sel.setAttribute('aria-hidden', 'true');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-sel-btn';
    btn.title = sel.title || '';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span');
    label.className = 'ai-sel-label';
    label.textContent = sel.options.length ? labelOf(sel) : '—';
    wrap.classList.toggle('empty', !sel.options.length);
    const caret = document.createElement('span');
    caret.className = 'ai-sel-caret';
    caret.setAttribute('aria-hidden', 'true');
    btn.append(label, caret);

    const menu = document.createElement('div');
    menu.className = 'ai-sel-menu hidden';
    menu.setAttribute('role', 'listbox');

    const f = { sel, wrap, btn, menu };
    sel.__fsel = f;
    wrap.__fsel = f;      // closeAll() 是从 wrapper（.ai-sel.fsel.open）上取 f 的，
                          // 只挂 sel 的话「点空白处收起」会静默失效（探针 F1 抓到的就是这个）

    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();               // 不冒泡到 document 的「点空白处收起」
      if (sel.disabled) return;
      const open = wrap.classList.contains(OPEN_CLS);
      closeAll(wrap);
      setOpen(f, !open);
    });
    btn.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { setOpen(f, false); return; }
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'ArrowDown') {
        ev.preventDefault();
        closeAll(wrap);
        setOpen(f, true);
        const act = menu.querySelector('.ai-sel-opt.active') || menu.querySelector('.ai-sel-opt');
        if (act) act.classList.add('active');
      }
    });
    menu.addEventListener('click', (ev) => ev.stopPropagation());
    menu.addEventListener('keydown', (ev) => {
      const rows = Array.from(menu.querySelectorAll('.ai-sel-opt'));
      const at = rows.findIndex((r) => r.classList.contains('active'));
      if (ev.key === 'Escape') { setOpen(f, false); btn.focus(); }
      else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        const next = rows[Math.max(0, Math.min(rows.length - 1, at + (ev.key === 'ArrowDown' ? 1 : -1)))];
        rows.forEach((r) => r.classList.remove('active'));
        if (next) { next.classList.add('active'); next.scrollIntoView({ block: 'nearest' }); }
      } else if (ev.key === 'Enter') {
        const cur = rows[at];
        if (cur) cur.click();
      }
    });

    // 原生 select 被程序改值（fillSelect / 自动选第一个串口…）时把标题同步回来
    sel.addEventListener('change', () => sync(sel));

    // 原生控件上的附件（title / disabled / aria）跟着走
    new MutationObserver(() => {
      if (f.btn.title !== (sel.title || '')) f.btn.title = sel.title || '';
      sync(sel);
    }).observe(sel, { attributes: true, attributeFilter: ['title', 'disabled', 'class'] });

    wrap.append(btn, menu);
    return f;
  }

  function attachAll(root) {
    const scope = root || document;
    const list = Array.from(scope.querySelectorAll('select')).filter((s) => !s.__fsel && !s.multiple);
    list.forEach(attach);
    return list.length;
  }

  function syncAll(root) {
    const scope = root || document;
    scope.querySelectorAll('select').forEach((s) => sync(s));
  }

  // 点空白处 / Esc 收起：一个全局监听就够。
  // 注意**不要用捕获阶段**：捕获会在按钮自己的 handler 之前先跑，把刚展开的这份关掉，
  // 于是"再点一次收起"永远不生效（按钮 handler 里读到的 open 已经是 false，又给展开了）。
  // 冒泡阶段 + 按钮/菜单里的 stopPropagation，语义正好。
  document.addEventListener('click', () => closeAll(null));
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeAll(null); });

  global.FSel = { attach, attachAll, sync, syncAll, closeAll };

  /* 顶部栏的两个工程下拉（#hw-select / #sw-select）也一起自绘。
     原生 <select> 的弹层是系统画的：Windows 11 自带圆角外框 + 圆角蓝色高亮，跟这一排直角控件贴不到一起
     （用户 2026-10-25：「修改上方下拉框，不需要圆角。参考别的下拉框」）。
     别的页面是各自调 attachAll，这两个写在静态 index.html 里、本脚本又排在最后，这里直接挂。 */
  const tb = document.getElementById('ws-toolbar');
  if (tb) attachAll(tb);
})(window);
