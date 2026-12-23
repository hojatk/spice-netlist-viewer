/* NetViz menus (D66): a menu bar (File, Edit, View...) and drop-down menus, so options take no room until wanted.
 *
 * An item: { label, key (shortcut text shown on the right), action(), checked (bool or function: a tick),
 *            radio (true: a dot instead of a tick), disabled (bool or function), sub (items or function: a submenu),
 *            title (tooltip) }, or 'sep' for a line. Functions are asked each time the menu opens.
 */
(function (root) {
  'use strict';
  const val = (v) => (typeof v === 'function' ? v() : v);
  let openPop = null; // the open top-level popup: { el, close }

  function closeAll() { if (openPop) openPop.close(); }

  // a popup with the items, at (x, y) in the window; returns { el, close }
  function popup(items, x, y, opts = {}) {
    if (!opts.child) closeAll();
    const el = document.createElement('div');
    el.className = 'mn-pop';
    el.setAttribute('role', 'menu');
    let sub = null, act = -1;
    const rows = [];
    const list = val(items) || [];
    for (const it of list) {
      if (it === 'sep' || it == null) { if (it === 'sep') el.append(Object.assign(document.createElement('div'), { className: 'mn-sep' })); continue; }
      if (it.hidden && val(it.hidden)) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mn-item';
      b.setAttribute('role', it.radio ? 'menuitemradio' : it.checked != null ? 'menuitemcheckbox' : 'menuitem');
      const on = it.checked != null ? !!val(it.checked) : null;
      if (on != null) b.setAttribute('aria-checked', String(on));
      const dis = !!val(it.disabled);
      b.disabled = dis;
      if (it.title) b.title = it.title;
      const mark = document.createElement('span');
      mark.className = 'mn-mark';
      mark.textContent = on ? (it.radio ? '●' : '✓') : '';
      const lab = document.createElement('span');
      lab.className = 'mn-label';
      lab.textContent = val(it.label);
      const key = document.createElement('span');
      key.className = 'mn-key';
      key.textContent = it.sub ? '▸' : it.key || '';
      b.append(mark, lab, key);
      const openSub = () => {
        if (sub && sub.owner === b) return;
        if (sub) { sub.close(); sub = null; }
        if (!it.sub || dis) return;
        const r = b.getBoundingClientRect();
        sub = popup(it.sub, r.right - 2, r.top - 5, { child: true, childW: r.width, backTo: b, parentClose: () => api.close() });
        sub.owner = b;
      };
      b.addEventListener('mouseenter', () => { act = rows.indexOf(b); b.focus({ preventScroll: true }); if (it.sub) openSub(); else if (sub) { sub.close(); sub = null; } });
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (it.sub) { openSub(); if (sub) sub.focusFirst(); return; }
        if (dis) return;
        (opts.parentClose || api.close)();
        api.close();
        if (it.action) it.action();
      });
      b.openSub = openSub;
      rows.push(b);
      el.append(b);
    }
    document.body.append(el);
    // keep it inside the window
    const r = el.getBoundingClientRect();
    let left = x, top = y;
    if (left + r.width > innerWidth - 4) left = opts.child ? Math.max(4, x - r.width - (opts.childW || 200) + 4) : Math.max(4, innerWidth - r.width - 4);
    if (top + r.height > innerHeight - 4) top = Math.max(4, innerHeight - r.height - 4);
    el.style.left = left + 'px';
    el.style.top = top + 'px';

    const move = (d) => {
      const live = rows.filter((b) => !b.disabled);
      if (!live.length) return;
      let i = live.indexOf(document.activeElement);
      i = i < 0 ? (d > 0 ? 0 : live.length - 1) : (i + d + live.length) % live.length;
      live[i].focus();
    };
    el.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') move(1);
      else if (e.key === 'ArrowUp') move(-1);
      else if (e.key === 'ArrowRight' && document.activeElement && document.activeElement.openSub) { document.activeElement.openSub(); if (sub) sub.focusFirst(); }
      else if (e.key === 'ArrowLeft' && opts.child) { api.close(); if (opts.backTo) opts.backTo.focus(); }
      else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && opts.onSide) opts.onSide(e.key === 'ArrowLeft' ? -1 : 1);
      else if (e.key === 'Escape') { api.close(); if (opts.onEscape) opts.onEscape(); }
      else if (e.key === 'Tab') api.close();
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    const outside = (e) => { if (!el.contains(e.target) && !(sub && sub.contains(e.target)) && !(opts.keepFor && opts.keepFor.contains(e.target))) api.close(); };
    if (!opts.child) setTimeout(() => document.addEventListener('pointerdown', outside, true), 0);
    const onBlurWin = () => api.close();
    if (!opts.child) window.addEventListener('blur', onBlurWin);
    const api = {
      el,
      closed: false,
      contains: (n) => el.contains(n) || !!(sub && sub.contains(n)),
      focusFirst: () => { const b = rows.find((x) => !x.disabled); if (b) b.focus(); },
      close: () => {
        if (api.closed) return;
        api.closed = true;
        if (sub) sub.close();
        el.remove();
        document.removeEventListener('pointerdown', outside, true);
        window.removeEventListener('blur', onBlurWin);
        if (openPop === api) openPop = null;
        if (opts.onClose) opts.onClose();
      },
    };
    if (!opts.child) openPop = api;
    return api;
  }

  // a drop-down under a button
  function dropdown(button, items, opts = {}) {
    const r = button.getBoundingClientRect();
    button.setAttribute('aria-expanded', 'true');
    return popup(items, r.left, r.bottom + 2, Object.assign({ keepFor: button, onClose: () => button.setAttribute('aria-expanded', 'false'), onEscape: () => button.focus() }, opts));
  }

  // a menu bar: [{ label, items }]; click opens, moving over the others while one is open switches
  function bar(container, menus) {
    container.classList.add('mn-bar');
    container.setAttribute('role', 'menubar');
    const tops = [];
    let cur = null; // { i, pop }
    const open = (i, focus) => {
      if (cur) { const p = cur.pop; cur = null; p.close(); }
      const b = tops[i];
      b.classList.add('open');
      const pop = dropdown(b, menus[i].items, {
        onClose: () => { b.classList.remove('open'); b.setAttribute('aria-expanded', 'false'); if (cur && cur.pop === pop) cur = null; },
        onSide: (d) => open((i + d + tops.length) % tops.length, true),
        onEscape: () => b.focus(),
      });
      cur = { i, pop };
      if (focus) pop.focusFirst();
    };
    menus.forEach((m, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mn-top';
      b.textContent = m.label;
      b.setAttribute('aria-haspopup', 'menu');
      b.setAttribute('aria-expanded', 'false');
      b.addEventListener('click', () => { if (cur && cur.i === i) cur.pop.close(); else open(i, false); });
      b.addEventListener('mouseenter', () => { if (cur && cur.i !== i) open(i, false); });
      b.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(i, true); }
        else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); tops[(i + (e.key === 'ArrowLeft' ? -1 : 1) + tops.length) % tops.length].focus(); }
      });
      tops.push(b);
      container.append(b);
    });
    return { open: (i) => open(i, true) };
  }

  root.NVMenu = { popup, dropdown, bar, closeAll };
})(typeof window !== 'undefined' ? window : globalThis);
