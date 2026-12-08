/*
 * NetViz graph (milestone 2): an interactive picture of one circuit.
 *   - each device is a rectangle labeled with its name; pin names sit where wires leave it (D19)
 *   - a net between two devices is one labeled line; a net with 3+ pins gets a dot
 *   - ground (and .global nets) get a small symbol at every device instead of long wires (D12)
 *   - a subcircuit instance is one closed block; double-click opens it (D13)
 * Exposes window.NetVizGraph = { buildModel, layout, mount }.
 * buildModel and layout need no DOM, so the tests can call them directly.
 */
(function (root) {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const DEV_H = 40;

  /* ---------------- model ---------------- */

  const trunc = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const ABBR = { vcvs: 'VCVS', vccs: 'VCCS', cccs: 'CCCS', ccvs: 'CCVS' };

  function subLabel(d) {
    switch (d.kind) {
      case 'resistor': case 'capacitor': case 'inductor': return d.valueText != null ? d.valueText : d.model || '';
      case 'vsource': case 'isource': return d.waveform || (d.valueText != null ? 'DC ' + d.valueText : d.hasAC ? 'AC' : '');
      case 'mosfet': case 'bjt': {
        const t = d.polarity || (d.kind === 'bjt' ? 'BJT' : 'MOS');
        return d.model && String(d.model).toLowerCase() === t.toLowerCase() ? t : [t, d.model].filter(Boolean).join(' ');
      }
      case 'jfet': case 'mesfet': return [d.kind.toUpperCase(), d.model].filter(Boolean).join(' ');
      case 'subckt': return d.subckt || '';
      case 'vcvs': case 'vccs': return ABBR[d.kind] + (d.form === 'linear' ? ' ×' + (d.valueText || '') : d.form === 'poly' ? ' POLY' : ' expr');
      case 'cccs': case 'ccvs': return ABBR[d.kind] + ' ' + (d.control[0] || '');
      case 'behavioral': return (d.bkind || '').toUpperCase() + '=' + d.spec;
      case 'coupling': return 'k=' + (d.valueText || '');
      default: return d.model || d.label;
    }
  }

  function groupOf(d) {
    switch (d.kind) {
      case 'resistor': case 'capacitor': case 'inductor': case 'coupling': return 'passive';
      case 'vsource': case 'isource': case 'vcvs': case 'vccs': case 'cccs': case 'ccvs': case 'behavioral': return 'source';
      case 'diode': case 'bjt': case 'mosfet': case 'jfet': case 'mesfet': return 'semi';
      case 'subckt': return 'subckt';
      default: return 'other';
    }
  }

  const SUPPLY_RE = /^(vdd|vss|vcc|vee|avdd|dvdd|avss|dvss|vpos|vneg|agnd|dgnd|gnd)\w*$/i;
  const isSupply = n => SUPPLY_RE.test(n.name) && n.conns.length >= 3;

  // nodes: device | hub (net dot) | gnd (ground/global symbol) | port (subcircuit pin)
  // edges: pin (device to hub/gnd/port) | direct (net with exactly two devices) | couple (K to inductor)
  function buildModel(c, ir, opts) {
    opts = Object.assign({ splitGround: true }, opts);
    const nodes = [], edges = [], byId = new Map();
    const add = n => { nodes.push(n); byId.set(n.id, n); return n; };
    const edge = e => { e.id = 'e' + edges.length; edges.push(e); return e; };

    const seen = new Map();
    const devIds = c.devices.map(d => {
      const k = (seen.get(d.key) || 0) + 1;
      seen.set(d.key, k);
      return 'd:' + d.key + (k > 1 ? '#' + k : '');
    });
    c.devices.forEach((d, i) => {
      const sub = trunc(subLabel(d), 22);
      const w = Math.max(64, Math.ceil(Math.max(d.name.length * 7.6, sub.length * 6.7)) + 26);
      add({ id: devIds[i], type: 'device', dev: d, w, h: DEV_H, title: d.name, sub, group: groupOf(d) });
    });

    const nets = Object.values(c.nets);
    for (const n of nets) {
      const pinEdge = (x, to) => edge({ a: devIds[x.dev], b: to, kind: 'pin', net: n.key, netName: n.name, pinA: x.pin });
      if (opts.splitGround && !n.ground && !n.global && isSupply(n)) {
        // supply rail: a small label at each device instead of one crowded point (D12)
        for (const x of n.conns) {
          const id = `g:${n.key}:${devIds[x.dev]}:${x.index}`;
          add({ id, type: 'gnd', net: n, ground: false, supply: true, port: !c.isTop && n.port, w: Math.max(26, n.name.length * 6.7 + 12), h: 18 });
          pinEdge(x, id);
        }
        continue;
      }
      if (!c.isTop && n.port) {
        add({ id: 'p:' + n.key, type: 'port', net: n, w: Math.max(36, n.name.length * 7 + 22), h: 22 });
        for (const x of n.conns) pinEdge(x, 'p:' + n.key);
        continue;
      }
      if (opts.splitGround && (n.ground || n.global)) {
        for (const x of n.conns) {
          const id = `g:${n.key}:${devIds[x.dev]}:${x.index}`;
          add({ id, type: 'gnd', net: n, ground: n.ground, w: n.ground ? 18 : Math.max(26, n.name.length * 6.7 + 12), h: n.ground ? 16 : 18 });
          pinEdge(x, id);
        }
        continue;
      }
      const devsOn = new Set(n.conns.map(x => x.dev));
      if (n.conns.length === 2 && devsOn.size === 2) {
        const [x, y] = n.conns;
        edge({ a: devIds[x.dev], b: devIds[y.dev], kind: 'direct', net: n.key, netName: n.name, pinA: x.pin, pinB: y.pin });
      } else if (n.conns.length) {
        add({ id: 'n:' + n.key, type: 'hub', net: n, w: 10, h: 10 });
        for (const x of n.conns) pinEdge(x, 'n:' + n.key);
      }
    }
    c.devices.forEach((d, i) => {
      for (const l of d.couples) {
        const j = c.devices.findIndex(x => x.key === String(l).toLowerCase());
        if (j >= 0) edge({ a: devIds[i], b: devIds[j], kind: 'couple', net: null, netName: '', pinA: null, device: d.key });
      }
    });
    return { nodes, edges, byId, devIds };
  }

  /* ---------------- layout (force-directed, deterministic) ---------------- */

  function hashStr(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function rng32(seed) {
    let a = seed || 1;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // prev: Map id -> {x, y} from an earlier layout. Nodes found there keep their place; only new nodes are laid out.
  function layout(model, prev, force) {
    const { nodes, edges } = model;
    const N = nodes.length;
    if (!N) return;
    const idx = new Map(nodes.map((n, i) => [n.id, i]));
    const adj = nodes.map(() => []);
    for (const e of edges) { const a = idx.get(e.a), b = idx.get(e.b); adj[a].push(b); adj[b].push(a); }
    const rnd = rng32(hashStr(nodes.map(n => n.id).join('|')));

    const placed = new Array(N).fill(false);
    const kept = nodes.map(n => !!(!force && prev && prev.has(n.id)));
    let fresh = 0;
    nodes.forEach((n, i) => {
      const p = !force && prev && prev.get(n.id);
      if (p) { n.x = p.x; n.y = p.y; placed[i] = true; } else fresh++;
    });
    if (!fresh) return;

    // Place new nodes in breadth-first order, next to neighbors that already have a place.
    const order = [], seen = new Array(N).fill(false);
    const starts = [...nodes.keys()].sort((a, b) => adj[b].length - adj[a].length || (nodes[a].id < nodes[b].id ? -1 : 1));
    for (const s of starts) {
      if (seen[s]) continue;
      seen[s] = true;
      const q = [s];
      while (q.length) {
        const x = q.shift();
        order.push(x);
        for (const y of adj[x]) if (!seen[y]) { seen[y] = true; q.push(y); }
      }
    }
    let spiral = 0;
    for (const i of order) {
      if (placed[i]) continue;
      const n = nodes[i];
      const nb = adj[i].filter(j => placed[j]);
      if (nb.length) {
        n.x = nb.reduce((s, j) => s + nodes[j].x, 0) / nb.length + (rnd() - 0.5) * 90;
        n.y = nb.reduce((s, j) => s + nodes[j].y, 0) / nb.length + (rnd() - 0.5) * 90;
      } else {
        const a = spiral * 2.39996, r = 70 * Math.sqrt(spiral);
        n.x = Math.cos(a) * r * 1.4;
        n.y = Math.sin(a) * r;
        spiral++;
      }
      placed[i] = true;
    }

    const R = nodes.map(n => Math.sqrt(n.w * n.h) / 2 + 2);
    const stub = nodes.map(n => n.type === 'gnd');
    const all = fresh === N;
    const iters = all ? 500 : 220;
    const temp = all ? 60 : 24;
    const fx = new Float64Array(N), fy = new Float64Array(N);
    for (let it = 0; it < iters; it++) {
      fx.fill(0); fy.fill(0);
      for (let i = 0; i < N; i++) {
        for (let j = i + 1; j < N; j++) {
          let vx = nodes[i].x - nodes[j].x, vy = nodes[i].y - nodes[j].y;
          if (vx === 0 && vy === 0) { vx = rnd() - 0.5; vy = rnd() - 0.5; }
          const d = Math.hypot(vx, vy);
          const gap = Math.max(d - R[i] - R[j], 4);
          const f = Math.min(5200 / (gap * gap), 30) * (stub[i] || stub[j] ? 0.35 : 1);
          vx /= d; vy /= d;
          fx[i] += vx * f; fy[i] += vy * f;
          fx[j] -= vx * f; fy[j] -= vy * f;
        }
      }
      for (const e of edges) {
        const i = idx.get(e.a), j = idx.get(e.b);
        const vx = nodes[j].x - nodes[i].x, vy = nodes[j].y - nodes[i].y;
        const d = Math.hypot(vx, vy) || 0.01;
        const ideal = R[i] + R[j] + (stub[i] || stub[j] ? 12 : e.kind === 'direct' ? 64 : e.kind === 'couple' ? 30 : 36);
        const f = 0.08 * (d - ideal);
        fx[i] += (vx / d) * f; fy[i] += (vy / d) * f;
        fx[j] -= (vx / d) * f; fy[j] -= (vy / d) * f;
      }
      let cx = 0, cy = 0;
      for (const n of nodes) { cx += n.x; cy += n.y; }
      cx /= N; cy /= N;
      for (let i = 0; i < N; i++) {
        fx[i] += (cx - nodes[i].x) * 0.004;
        fy[i] += (cy - nodes[i].y) * 0.004;
        if (stub[i] && nodes[i].ground) fy[i] += 0.9; // ground hangs below its device
        else if (stub[i] && nodes[i].supply && /^(vss|vee|avss|dvss|vneg|agnd|dgnd|gnd)/i.test(nodes[i].net.name)) fy[i] += 0.9;
        else if (stub[i] && nodes[i].supply) fy[i] -= 0.9; // positive supplies sit above
      }
      const t = temp * (1 - it / iters) + 0.5;
      for (let i = 0; i < N; i++) {
        if (!all && kept[i] && it < iters * 0.7) continue; // nodes the user already saw move only a little, at the end
        const m = Math.hypot(fx[i], fy[i]);
        if (m > 0) { const s = Math.min(m, t) / m; nodes[i].x += fx[i] * s; nodes[i].y += fy[i] * s; }
      }
    }
    removeOverlaps(nodes);
  }

  function removeOverlaps(nodes) {
    const N = nodes.length;
    for (let pass = 0; pass < 80; pass++) {
      let moved = false;
      for (let i = 0; i < N; i++) {
        for (let j = i + 1; j < N; j++) {
          const a = nodes[i], b = nodes[j];
          const m = a.type === 'gnd' || b.type === 'gnd' || a.type === 'hub' || b.type === 'hub' ? 6 : 16;
          let dx = a.x - b.x, dy = a.y - b.y;
          const ox = (a.w + b.w) / 2 + m - Math.abs(dx), oy = (a.h + b.h) / 2 + m - Math.abs(dy);
          if (ox <= 0 || oy <= 0) continue;
          moved = true;
          if (ox < oy) { const s = (dx > 0 || (dx === 0 && i < j) ? 1 : -1) * ox / 2; a.x += s; b.x -= s; }
          else { const s = (dy > 0 || (dy === 0 && i < j) ? 1 : -1) * oy / 2; a.y += s; b.y -= s; }
        }
      }
      if (!moved) break;
    }
  }

  /* ---------------- rendering ---------------- */

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    if (attrs) for (const k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  const r1 = v => Math.round(v * 10) / 10;

  function clipRect(cx, cy, w, h, tx, ty) {
    const dx = tx - cx, dy = ty - cy;
    if (!dx && !dy) return [cx, cy];
    const s = Math.min(dx ? (w / 2) / Math.abs(dx) : Infinity, dy ? (h / 2) / Math.abs(dy) : Infinity);
    return [cx + dx * s, cy + dy * s];
  }
  function anchor(n, tx, ty) {
    if (n.type === 'hub') {
      const dx = tx - n.x, dy = ty - n.y, d = Math.hypot(dx, dy) || 1;
      return [n.x + (dx / d) * 4.5, n.y + (dy / d) * 4.5];
    }
    if (n.type === 'gnd' && n.ground) return [n.x, n.y - 8];
    return clipRect(n.x, n.y, n.w, n.h, tx, ty);
  }

  /*
   * o: { circuit, ir, diags, positions (Map|null), view ({x,y,k}|null), relayout, splitGround,
   *      selected ({type:'dev'|'net', key}|null), filter,
   *      onSelect(sel), onOpen(subcktKey), onPositions(Map), onView(view) }
   */
  function mount(container, o) {
    const c = o.circuit;
    const model = buildModel(c, o.ir, { splitGround: o.splitGround !== false });
    layout(model, o.positions, o.relayout);
    const savePositions = () => o.onPositions && o.onPositions(new Map(model.nodes.map(n => [n.id, { x: n.x, y: n.y }])));
    savePositions();

    const sevRank = { error: 0, warning: 1, info: 2 };
    const devSev = new Map(), netSev = new Map();
    for (const d of o.diags || []) {
      if (d.circuit !== c.name || d.severity === 'info') continue;
      for (const [map, key] of [[devSev, d.device], [netSev, d.net]]) {
        if (!key) continue;
        const k = key.toLowerCase(), w = map.get(k);
        if (!w || sevRank[d.severity] < sevRank[w]) map.set(k, d.severity);
      }
    }

    const svg = el('svg', { class: 'graph', role: 'img', 'aria-label': 'Graph of ' + (c.isTop ? 'the top level' : 'subcircuit ' + c.name) });
    container.appendChild(svg);
    el('rect', { class: 'g-bg', x: 0, y: 0, width: '100%', height: '100%' }, svg);
    const vp = el('g', null, svg);
    const gEdges = el('g', null, vp), gLabels = el('g', null, vp), gNodes = el('g', null, vp);

    // Parallel edges between the same two nodes bend apart.
    const pairs = new Map();
    for (const e of model.edges) {
      const k = e.a < e.b ? e.a + '|' + e.b : e.b + '|' + e.a;
      if (!pairs.has(k)) pairs.set(k, []);
      pairs.get(k).push(e);
    }
    for (const list of pairs.values()) {
      list.forEach((e, i) => { e.offset = (i - (list.length - 1) / 2) * 30 * (e.a < e.b ? 1 : -1); });
    }

    const touching = new Map(model.nodes.map(n => [n.id, []]));
    for (const e of model.edges) {
      touching.get(e.a).push(e);
      touching.get(e.b).push(e);
      const sev = e.net ? netSev.get(e.net) : null;
      const cls = `g-item g-edge k-${e.kind}` + (sev ? ' s-' + sev : '');
      e.hit = el('path', { class: 'g-edge-hit', 'data-edge': e.id }, gEdges);
      e.el = el('path', { class: cls }, gEdges);
      e.labels = [];
      if (e.pinA) e.labA = addText(gLabels, 'g-item g-pin', e.pinA, e);
      if (e.pinB) e.labB = addText(gLabels, 'g-item g-pin', e.pinB, e);
      if (e.kind === 'direct') e.labN = addText(gLabels, 'g-item g-net', e.netName, e);
      if (e.net || e.kind === 'couple') {
        const t = el('title', null, e.hit);
        t.textContent = e.kind === 'couple' ? 'Coupling' : 'Net ' + e.netName;
      }
    }
    function addText(parent, cls, text, e) {
      const t = el('text', { class: cls, 'text-anchor': 'middle' }, parent);
      t.textContent = text;
      e.labels.push(t);
      return t;
    }

    for (const n of model.nodes) {
      const g = el('g', { class: 'g-item g-node', 'data-id': n.id }, gNodes);
      n.el = g;
      const tip = el('title', null, g);
      if (n.type === 'device') {
        const d = n.dev, sev = devSev.get(d.key);
        g.classList.add('g-dev', 'k-' + n.group);
        if (sev) g.classList.add('s-' + sev);
        if (d.kind === 'subckt') el('rect', { class: 'stack', x: -n.w / 2 + 4, y: -n.h / 2 + 4, width: n.w, height: n.h, rx: 6 }, g);
        el('rect', { class: 'box', x: -n.w / 2, y: -n.h / 2, width: n.w, height: n.h, rx: 6 }, g);
        el('text', { class: 't1', x: 0, y: -3, 'text-anchor': 'middle' }, g).textContent = n.title;
        el('text', { class: 't2', x: 0, y: 12, 'text-anchor': 'middle' }, g).textContent = n.sub;
        tip.textContent = `${d.name}: ${d.label}${d.polarity ? ' (' + d.polarity + ')' : ''}\nLine ${d.line}` +
          (d.kind === 'subckt' ? (o.ir.subckts[String(d.subckt).toLowerCase()] ? '\nDouble-click to open it' : '\nNot defined in this netlist') : '');
      } else if (n.type === 'hub') {
        g.classList.add('g-hub');
        if (netSev.get(n.net.key)) g.classList.add('s-' + netSev.get(n.net.key));
        el('circle', { r: 4.5 }, g);
        n.labelEl = el('text', { class: 'g-net', x: 8, y: -7 }, g);
        n.labelEl.textContent = n.net.name;
        tip.textContent = `Net ${n.net.name}: ${n.net.conns.length} pin(s)`;
      } else if (n.type === 'gnd') {
        g.classList.add('g-gnd');
        if (n.port) g.classList.add('is-port');
        if (n.ground) {
          el('path', { d: 'M0,-8V0M-8,0H8M-5,3.5H5M-2,7H2' }, g);
        } else {
          el('rect', { x: -n.w / 2, y: -n.h / 2, width: n.w, height: n.h, rx: 9 }, g);
          el('text', { x: 0, y: 4, 'text-anchor': 'middle' }, g).textContent = n.net.name;
          n.labelEl = el('text', { class: 'g-net', x: n.w / 2 + 4, y: 4 }, g);
        }
        tip.textContent = (n.ground ? 'Ground ' : n.supply ? 'Supply net ' : 'Global net ') + n.net.name + (n.port ? ` (pin ${n.net.portIndex + 1} of ${c.name})` : '');
      } else if (n.type === 'port') {
        g.classList.add('g-port');
        const w = n.w / 2, h = n.h / 2;
        el('path', { d: `M${-w},${-h}H${w - 8}L${w},0L${w - 8},${h}H${-w}Z` }, g);
        el('text', { x: -4, y: 4, 'text-anchor': 'middle' }, g).textContent = n.net.name;
        tip.textContent = `Pin ${n.net.portIndex + 1} of ${c.name}: ${n.net.name}`;
      }
      place(n);
    }

    function place(n) { n.el.setAttribute('transform', `translate(${r1(n.x)},${r1(n.y)})`); }
    function updateEdge(e) {
      const A = model.byId.get(e.a), B = model.byId.get(e.b);
      const mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2;
      let qx = mx, qy = my;
      if (e.offset) {
        const dx = B.x - A.x, dy = B.y - A.y, d = Math.hypot(dx, dy) || 1;
        qx = mx - (dy / d) * e.offset * 2;
        qy = my + (dx / d) * e.offset * 2;
      }
      const p0 = anchor(A, qx, qy), p2 = anchor(B, qx, qy);
      const d = e.offset
        ? `M${r1(p0[0])},${r1(p0[1])}Q${r1(qx)},${r1(qy)} ${r1(p2[0])},${r1(p2[1])}`
        : `M${r1(p0[0])},${r1(p0[1])}L${r1(p2[0])},${r1(p2[1])}`;
      e.el.setAttribute('d', d);
      e.hit.setAttribute('d', d);
      const out = (p, tx, ty) => {
        const dx = tx - p[0], dy = ty - p[1], dd = Math.hypot(dx, dy) || 1;
        return [r1(p[0] + (dx / dd) * 12), r1(p[1] + (dy / dd) * 12 + 3.5)];
      };
      if (e.labA) { const [x, y] = out(p0, qx, qy); e.labA.setAttribute('x', x); e.labA.setAttribute('y', y); }
      if (e.labB) { const [x, y] = out(p2, qx, qy); e.labB.setAttribute('x', x); e.labB.setAttribute('y', y); }
      if (e.labN) {
        e.labN.setAttribute('x', r1(0.25 * p0[0] + 0.5 * qx + 0.25 * p2[0]));
        e.labN.setAttribute('y', r1(0.25 * p0[1] + 0.5 * qy + 0.25 * p2[1] - 4));
      }
    }
    model.edges.forEach(updateEdge);

    /* ----- view: pan, zoom, fit ----- */
    let view = o.view ? Object.assign({}, o.view) : null;
    const applyView = () => vp.setAttribute('transform', `translate(${r1(view.x)},${r1(view.y)}) scale(${view.k})`);
    function bounds(list) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of list) {
        x0 = Math.min(x0, n.x - n.w / 2); x1 = Math.max(x1, n.x + n.w / 2);
        y0 = Math.min(y0, n.y - n.h / 2 - 12); y1 = Math.max(y1, n.y + n.h / 2 + 4);
      }
      return { x0, y0, x1, y1 };
    }
    function fitTo(list, maxK) {
      const W = svg.clientWidth || 600, H = svg.clientHeight || 400;
      if (!list.length) { view = { x: W / 2, y: H / 2, k: 1 }; applyView(); return; }
      const b = bounds(list), pad = 36;
      const k = Math.min((W - 2 * pad) / Math.max(b.x1 - b.x0, 1), (H - 2 * pad) / Math.max(b.y1 - b.y0, 1), maxK || 1.4);
      view = { k, x: W / 2 - ((b.x0 + b.x1) / 2) * k, y: H / 2 - ((b.y0 + b.y1) / 2) * k };
      applyView();
      if (o.onView) o.onView(view);
    }
    const fit = () => fitTo(model.nodes);
    if (view) applyView();
    else { view = { x: 0, y: 0, k: 1 }; applyView(); requestAnimationFrame(fit); }

    svg.addEventListener('wheel', e => {
      e.preventDefault();
      const r = svg.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
      const k2 = Math.min(4, Math.max(0.15, view.k * Math.exp(-e.deltaY * 0.0015)));
      view.x = sx - (sx - view.x) * (k2 / view.k);
      view.y = sy - (sy - view.y) * (k2 / view.k);
      view.k = k2;
      applyView();
      if (o.onView) o.onView(view);
    }, { passive: false });

    let drag = null, lastClick = { id: null, t: 0 };
    const local = e => { const r = svg.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    svg.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const nodeEl = e.target.closest('.g-node');
      const hit = !nodeEl && e.target.closest('.g-edge-hit');
      const [sx, sy] = local(e);
      const node = nodeEl ? model.byId.get(nodeEl.dataset.id) : null;
      drag = { sx, sy, moved: false, node, edge: hit ? model.edges.find(x => x.id === hit.dataset.edge) : null, vx: view.x, vy: view.y };
      if (node) { drag.nx = node.x; drag.ny = node.y; }
      svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', e => {
      if (!drag) return;
      const [sx, sy] = local(e);
      const dx = sx - drag.sx, dy = sy - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      if (drag.node) {
        drag.node.x = drag.nx + dx / view.k;
        drag.node.y = drag.ny + dy / view.k;
        place(drag.node);
        touching.get(drag.node.id).forEach(updateEdge);
      } else {
        view.x = drag.vx + dx;
        view.y = drag.vy + dy;
        applyView();
        svg.classList.add('panning');
      }
    });
    const endDrag = e => {
      if (!drag) return;
      const d = drag;
      drag = null;
      svg.classList.remove('panning');
      try { svg.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }
      if (d.moved) { if (d.node) savePositions(); else if (o.onView) o.onView(view); return; }
      if (d.node) {
        const now = Date.now();
        const dbl = lastClick.id === d.node.id && now - lastClick.t < 400;
        lastClick = { id: d.node.id, t: now };
        if (dbl && d.node.type === 'device' && d.node.dev.kind === 'subckt' && o.onOpen) {
          const key = String(d.node.dev.subckt || '').toLowerCase();
          if (o.ir.subckts[key]) { o.onOpen(key); return; }
        }
        if (o.onSelect) o.onSelect(d.node.type === 'device' ? { type: 'dev', key: d.node.dev.key } : { type: 'net', key: d.node.net.key });
      } else if (d.edge) {
        if (o.onSelect) o.onSelect(d.edge.kind === 'couple' ? { type: 'dev', key: d.edge.device } : { type: 'net', key: d.edge.net });
      } else if (o.onSelect) o.onSelect(null);
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);

    /* ----- selection and filter ----- */
    function related(sel) {
      const nodes = new Set(), edges = new Set(), primary = new Set();
      if (!sel) return { nodes, edges, primary };
      if (sel.type === 'dev') {
        for (const n of model.nodes) if (n.type === 'device' && n.dev.key === sel.key) { primary.add(n.id); nodes.add(n.id); }
        for (const e of model.edges) if (primary.has(e.a) || primary.has(e.b)) { edges.add(e); nodes.add(e.a); nodes.add(e.b); }
      } else {
        for (const e of model.edges) if (e.net === sel.key) { edges.add(e); nodes.add(e.a); nodes.add(e.b); }
        for (const n of model.nodes) if (n.net && n.net.key === sel.key) { primary.add(n.id); nodes.add(n.id); }
      }
      return { nodes, edges, primary };
    }
    function setSelection(sel, reveal) {
      const r = related(sel);
      svg.classList.toggle('has-sel', !!sel && (r.nodes.size > 0 || r.edges.size > 0));
      for (const n of model.nodes) {
        n.el.classList.toggle('on', r.nodes.has(n.id));
        n.el.classList.toggle('sel', r.primary.has(n.id));
      }
      for (const e of model.edges) {
        const on = r.edges.has(e);
        e.el.classList.toggle('on', on);
        for (const t of e.labels) t.classList.toggle('on', on);
      }
      if (reveal && r.nodes.size) {
        const list = [...r.nodes].map(id => model.byId.get(id));
        const b = bounds(list), W = svg.clientWidth, H = svg.clientHeight;
        const sx0 = b.x0 * view.k + view.x, sx1 = b.x1 * view.k + view.x, sy0 = b.y0 * view.k + view.y, sy1 = b.y1 * view.k + view.y;
        if (sx0 < 0 || sy0 < 0 || sx1 > W || sy1 > H) {
          view.x += W / 2 - (sx0 + sx1) / 2;
          view.y += H / 2 - (sy0 + sy1) / 2;
          applyView();
          if (o.onView) o.onView(view);
        }
      }
    }
    let matched = [];
    function setFilter(text) {
      const q = String(text || '').trim().toLowerCase();
      matched = [];
      const hit = s => q && String(s || '').toLowerCase().includes(q);
      for (const n of model.nodes) {
        const m = n.type === 'device' ? hit(n.title) || hit(n.sub) : hit(n.net.name);
        n.el.classList.toggle('match', !!m);
        if (m) matched.push(n);
      }
      for (const e of model.edges) {
        const m = e.kind === 'direct' && hit(e.netName);
        e.el.classList.toggle('match', !!m);
        for (const t of e.labels) t.classList.toggle('match', !!m);
        if (m) matched.push(model.byId.get(e.a), model.byId.get(e.b));
      }
      svg.classList.toggle('has-filter', !!q);
      return matched.length;
    }
    const zoomToMatches = () => { if (matched.length) fitTo(matched, 1.6); };

    /* ----- simulation overlay: map netKey -> {color, text} or null ----- */
    function setOverlay(map) {
      for (const e of model.edges) {
        const v = e.net && map && map.get(e.net);
        e.el.classList.toggle('ov', !!v);
        if (v) e.el.style.setProperty('--ov', v.color); else e.el.style.removeProperty('--ov');
        if (e.labN) e.labN.textContent = v ? `${e.netName} ${v.text}` : e.netName;
      }
      for (const n of model.nodes) {
        if (!n.labelEl) continue;
        const v = map && map.get(n.net.key);
        if (n.type === 'hub') n.labelEl.textContent = v ? `${n.net.name} ${v.text}` : n.net.name;
        else n.labelEl.textContent = v ? v.text : '';
      }
    }

    setSelection(o.selected || null, false);
    if (o.filter) setFilter(o.filter);
    if (o.overlay) setOverlay(o.overlay);
    return { setSelection, setFilter, setOverlay, zoomToMatches, fit, model };
  }

  root.NetVizGraph = { buildModel, layout, mount, subLabel };
})(typeof window !== 'undefined' ? window : globalThis);
