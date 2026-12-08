/* NetViz page: editor on the left, reports on the right. Uses NetVizParser, NetVizLint and NETVIZ_SAMPLES. */
(function () {
  'use strict';
  const P = window.NetVizParser, Lint = window.NetVizLint, Graph = window.NetVizGraph, Schem = window.NetVizSchematic, SAMPLES = window.NETVIZ_SAMPLES || [];
  const LH = 20, PAD = 8; // must match the editor line-height and padding in style.css
  const SEV_RANK = { error: 0, warning: 1, info: 2 };
  const SEV_LABEL = { error: 'Error', warning: 'Warning', info: 'Info' };
  const UNIT = { resistor: 'Ω', capacitor: 'F', inductor: 'H' };
  const TOP = '(top)';

  const $ = s => document.querySelector(s);
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else if (k === 'class') e.className = v;
        else if (k === 'dataset') Object.assign(e.dataset, v);
        else e.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const k of kids.flat(Infinity)) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
    return e;
  }

  const src = $('#src'), gutter = $('#gutter'), hl = $('#hl'), view = $('#view'), editor = $('#editor');
  const titleChk = $('#titleChk'), dialectSel = $('#dialectSel'), circuitSel = $('#circuitSel');
  const filterBox = $('#filter'), sampleSel = $('#sample'), fileInput = $('#fileInput');

  // small view preferences kept between visits
  function loadPref(name, dflt) {
    try { const v = JSON.parse(localStorage.getItem('netviz.view') || '{}')[name]; return v === undefined ? dflt : v; } catch (e) { return dflt; }
  }
  function savePrefs() {
    try {
      localStorage.setItem('netviz.view', JSON.stringify({ symbols: state.symbols, waveH: state.waveH, measureOn: state.measureOn, measures: state.measures }));
    } catch (e) { /* storage may be unavailable */ }
  }

  // library files the netlist includes (name -> text), kept in localStorage when small enough
  const LIB_MAX = 4e6;
  function loadLibs() {
    try { return new Map(JSON.parse(localStorage.getItem('netviz.libs') || '[]')); } catch (e) { return new Map(); }
  }
  function saveLibs() {
    const size = [...state.libs.values()].reduce((a, t) => a + t.length, 0);
    state.libsSaved = size <= LIB_MAX;
    try {
      if (state.libsSaved) localStorage.setItem('netviz.libs', JSON.stringify([...state.libs]));
      else localStorage.removeItem('netviz.libs');
    } catch (e) { state.libsSaved = false; try { localStorage.removeItem('netviz.libs'); } catch (e2) { /* ignore */ } }
  }

  const state = {
    libs: loadLibs(), libsSaved: true,
    ir: null, diags: [], circuit: TOP, tab: 'schematic',
    sev: { error: true, warning: true, info: true }, filter: '', bands: [], selected: null,
    graph: null, positions: new Map(), views: new Map(), splitGround: true, relayout: false, symbols: loadPref('symbols', true),
    sviews: new Map(), layoutCache: new Map(), devSig: new Map(),
    sim: null, wave: null, picks: new Set(), search: { results: [], index: -1 },
    waveH: loadPref('waveH', 0), waveMax: false, // waveform panel height in px (0: default), whole window
    ideal: null, idealZoom: null, idealAB: null, // {circuit, key}: a source's ideal waveform shown in the waveform panel
    cursorsOn: false, measureOn: loadPref('measureOn', false), measures: loadPref('measures', null), // waveform cursors and measurements
  };
  const isCanvasTab = () => state.tab === 'graph' || state.tab === 'schematic';

  // state.selected is 'dev:<key>' or 'net:<key>'
  const selObj = () => {
    if (!state.selected) return null;
    const i = state.selected.indexOf(':');
    return { type: state.selected.slice(0, i), key: state.selected.slice(i + 1) };
  };
  function selExists(c) {
    const s = selObj();
    if (!s || !c) return false;
    return s.type === 'dev' ? c.devices.some(d => d.key === s.key) : !!c.nets[s.key];
  }
  function rangesFor(c, s) {
    if (!s) return [];
    if (s.type === 'dev') return c.devices.filter(d => d.key === s.key).map(d => [d.line, d.endLine]);
    const n = c.nets[s.key];
    if (!n) return [];
    const r = n.conns.map(x => c.devices[x.dev]).filter(Boolean).map(d => [d.line, d.endLine]);
    if (n.port && !c.isTop) r.unshift([c.line, c.line]);
    return r;
  }

  /* ---------------- parse + lint ---------------- */

  function run() {
    try {
      state.ir = P.parse(src.value, { firstLineTitle: titleChk.checked, dialect: dialectSel.value, libs: state.libs });
      state.diags = Lint.lint(state.ir);
    } catch (e) {
      console.error(e);
      state.ir = P.parse('', {});
      state.diags = [{ severity: 'error', rule: 'crash', message: 'The parser stopped with an error: ' + e.message, line: 0, circuit: TOP }];
    }
    if (!circuitOf(state.circuit)) state.circuit = TOP;
    state.bands = [];
    if (!selExists(current())) state.selected = null;
    render();
    save();
  }

  function circuitOf(key) {
    if (!state.ir) return null;
    return key === TOP ? state.ir.top : state.ir.subckts[key] || null;
  }
  const current = () => circuitOf(state.circuit);
  const allCircuits = () => [state.ir.top].concat(Object.values(state.ir.subckts));
  // the netlist's own circuits; vendor models from library files keep their internals to themselves
  const ownCircuits = () => allCircuits().filter(c => !c.lib);
  const ownParams = () => ownCircuits().flatMap(c => Object.values(c.params).filter(p => !p.lib).map(p => [c, p]));
  const devIn = (c, name) => c.devices.find(d => d.key === String(name).toLowerCase());

  /* ---------------- render ---------------- */

  function render() {
    renderSummary();
    renderSimBar();
    renderCircuitSel();
    renderCounts();
    renderGutter();
    renderBands();
    renderView();
    renderWave();
  }

  function renderSummary() {
    const ir = state.ir, c = ir.top;
    const fact = (n, word) => h('span', null, h('b', null, n), ' ', word + (n === 1 ? '' : 's'));
    const hint = ir.dialectHints.length ? 'Detected from: ' + ir.dialectHints.join(', ') : 'No dialect-specific syntax found';
    $('#summary').replaceChildren(
      h('div', { class: 'title' }, ir.title || h('span', { class: 'muted' }, 'No title')),
      h('div', { class: 'facts' },
        h('span', { class: 'pill', title: ir.dialectSource === 'auto' ? hint : 'Chosen in the Dialect menu' },
          (ir.dialect === 'ltspice' ? 'LTspice' : 'ngspice') + (ir.dialectSource === 'auto' ? ' (detected)' : '')),
        h('span', null, 'Top level:'),
        fact(c.devices.length, 'device'),
        fact(Object.keys(c.nets).length, 'net'),
        fact(Object.keys(ir.subckts).length, 'subcircuit'),
        fact(ownCircuits().reduce((n, x) => n + Object.keys(x.models).length, 0), 'model'),
        fact(ownParams().length, 'parameter')));
  }

  function renderCircuitSel() {
    const opts = [h('option', { value: TOP }, 'Top level')];
    for (const s of Object.values(state.ir.subckts).sort((a, b) => a.name.localeCompare(b.name))) {
      opts.push(h('option', { value: s.key }, 'Inside ' + s.name));
    }
    circuitSel.replaceChildren(...opts);
    circuitSel.value = state.circuit;
    circuitSel.disabled = opts.length === 1;
  }

  function renderCounts() {
    const c = current();
    const n = { error: 0, warning: 0, info: 0 };
    for (const d of state.diags) n[d.severity]++;
    const cc = $('#cChecks');
    cc.textContent = n.error + n.warning || '';
    cc.className = 'count' + (n.error ? ' c-error' : n.warning ? ' c-warning' : '');
    $('#cNets').textContent = Object.keys(c.nets).length;
    $('#cDevices').textContent = c.devices.length;
    $('#cLib').textContent = Object.keys(state.ir.subckts).length + ownCircuits().reduce((s, x) => s + Object.keys(x.models).length, 0) + ownParams().length || '';
    for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === state.tab));
  }

  function renderGutter() {
    const lines = src.value.split('\n').length;
    const worst = new Map(), msgs = new Map();
    for (const d of state.diags) {
      if (!d.line) continue;
      const w = worst.get(d.line);
      if (!w || SEV_RANK[d.severity] < SEV_RANK[w]) worst.set(d.line, d.severity);
      if (!msgs.has(d.line)) msgs.set(d.line, []);
      msgs.get(d.line).push(SEV_LABEL[d.severity] + ': ' + d.message);
    }
    const frag = document.createDocumentFragment();
    for (let i = 1; i <= lines; i++) {
      const s = worst.get(i);
      frag.append(h('div', s ? { class: 'g-' + s, title: msgs.get(i).join('\n'), dataset: { line: i } } : null, i));
    }
    gutter.replaceChildren(frag);
    syncScroll();
  }

  function renderBands() {
    hl.replaceChildren(...state.bands.map(([a, b]) =>
      h('div', { class: 'band', style: `top:${PAD + (a - 1) * LH}px;height:${(b - a + 1) * LH}px` })));
  }

  function syncScroll() {
    gutter.scrollTop = src.scrollTop;
    hl.style.transform = `translateY(${-src.scrollTop}px)`;
  }

  function goLines(ranges) {
    state.bands = ranges.filter(r => r && r[0] > 0);
    renderBands();
    if (!state.bands.length) return;
    const top = (state.bands[0][0] - 1) * LH;
    if (top < src.scrollTop || top > src.scrollTop + src.clientHeight - 3 * LH) {
      src.scrollTop = Math.max(0, top - src.clientHeight / 3);
    }
    syncScroll();
  }

  const tableQuery = () => String(state.filter || '').replace(/^(net|dev|pin):\s*/, '');
  const matches = (...vals) => !tableQuery() || vals.flat().some(v => v != null && String(v).toLowerCase().includes(tableQuery()));

  function renderView() {
    const c = current();
    state.graph = null;
    view.classList.toggle('graph-mode', isCanvasTab());
    renderSearch(false);
    if (state.tab === 'schematic') {
      const s = viewSchematic(c);
      view.replaceChildren(s.node);
      mountSchematic(s.box, c);
      renderCard();
      return;
    }
    if (state.tab === 'graph') {
      const g = viewGraph(c);
      view.replaceChildren(g.node);
      mountGraph(g.box, c);
      renderCard();
      return;
    }
    let node;
    if (state.tab === 'checks') node = viewChecks();
    else if (state.tab === 'nets') node = viewNets(c);
    else if (state.tab === 'devices') node = viewDevices(c);
    else node = viewLibrary();
    view.replaceChildren(node);
  }

  /* ----- Graph ----- */
  function viewGraph(c) {
    const box = h('div', { class: 'graph-box' });
    const wide = document.body.classList.contains('wide');
    const bar = h('div', { class: 'graph-bar' },
      c.isTop ? null : h('button', { type: 'button', title: 'Back to the top level', onclick: () => setCircuit(TOP) }, '↑ Top level'),
      c.isTop ? null : h('span', { class: 'crumb' }, 'Inside ', h('b', null, c.name)),
      h('button', { type: 'button', title: 'Zoom to show everything', onclick: () => state.graph && state.graph.fit() }, 'Fit'),
      h('button', {
        type: 'button', title: 'Throw away the current positions and lay out again',
        onclick: () => { state.positions.delete(state.circuit); state.views.delete(state.circuit); state.relayout = true; renderView(); },
      }, 'Re-layout'),
      h('label', { title: 'Draw ground, .global nets and supply nets (vdd, vss, vcc, vee...) as a small symbol at each device' },
        h('input', { type: 'checkbox', checked: state.splitGround, onchange: e => { state.splitGround = e.target.checked; renderView(); } }),
        'Ground and supplies as symbols'),
      h('button', { type: 'button', onclick: toggleWide }, wide ? 'Show netlist' : 'Hide netlist'),
      h('span', { class: 'hint' }, 'Drag to move · scroll to zoom · double-click a subcircuit to open it'));
    return { node: h('div', { class: 'graph-wrap' }, bar, box), box };
  }

  /* ----- Schematic ----- */
  function viewSchematic(c) {
    const box = h('div', { class: 'graph-box' });
    const wide = document.body.classList.contains('wide');
    const fileBase = () => (state.ir.title || 'schematic').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 40) + (c.isTop ? '' : '_' + c.name);
    const bar = h('div', { class: 'graph-bar' },
      c.isTop ? null : h('button', { type: 'button', title: 'Back to the top level', onclick: () => setCircuit(TOP) }, '↑ Top level'),
      c.isTop ? null : h('span', { class: 'crumb' }, 'Inside ', h('b', null, c.name)),
      h('button', { type: 'button', title: 'Zoom to show everything', onclick: () => state.graph && state.graph.fit() }, 'Fit'),
      h('label', { title: 'Draw ground, .global nets and supply nets (vdd, vss, vcc, vee...) as symbols instead of wires' },
        h('input', { type: 'checkbox', checked: state.splitGround, onchange: e => { state.splitGround = e.target.checked; renderView(); } }),
        'Ground and supplies as symbols'),
      h('label', { title: 'Draw resistors, capacitors, diodes, transistors and sources as schematic symbols; off shows every device as a box with pin names' },
        h('input', { type: 'checkbox', checked: state.symbols, onchange: e => { state.symbols = e.target.checked; savePrefs(); renderView(); } }),
        'Device symbols'),
      h('button', { type: 'button', id: 'symBtn', title: 'Choose the symbol of the selected device(s). Ctrl+click selects several.', onclick: openSymbolDialog }, 'Symbol…'),
      h('button', { type: 'button', onclick: toggleWide }, wide ? 'Show netlist' : 'Hide netlist'),
      h('button', { type: 'button', title: 'Save the schematic as an SVG file', onclick: () => state.graph && state.graph.exportSVG(fileBase()) }, 'Export SVG'),
      h('button', { type: 'button', title: 'Save the schematic as a PNG image', onclick: () => state.graph && state.graph.exportPNG(fileBase()) }, 'Export PNG'),
      h('span', { class: 'hint' }, 'Drag to pan · scroll to zoom · Ctrl+click to pick several · double-click a subcircuit to open it'));
    requestAnimationFrame(renderSymBtn);
    return { node: h('div', { class: 'graph-wrap' }, bar, box), box };
  }

  // Cache layouts by what they show, so switching tabs or circuits does not lay out again.
  function layoutKey(c) {
    return JSON.stringify([state.circuit, state.splitGround, state.symbols, state.ir.dialect, c.ports,
      c.devices.map(d => [d.name, d.kind, d.polarity, d.subckt, d.model, d.valueText, d.spec, d.pins.map(p => p.name + '=' + p.net), d.couples, d.asDevice])]);
  }

  // A different set of devices (new file, new sample) gets a fresh zoom-to-fit; value edits keep the view.
  function dropStaleViews(c) {
    const sig = state.circuit + '|' + c.devices.map(d => d.key).join(',');
    if (state.devSig.get(state.circuit) === sig) return;
    state.devSig.set(state.circuit, sig);
    state.sviews.delete(state.circuit);
    state.views.delete(state.circuit);
  }

  /* ----- details card: what the selected device or net is (source waveforms, expressions, the netlist line) ----- */
  let cardClosedFor = null;
  function renderCard() {
    const box = view.querySelector('.graph-box');
    if (!box) return;
    let card = box.querySelector('.dcard');
    const sel = selObj(), c = current();
    const node = sel && c && state.selected !== cardClosedFor
      ? (sel.type === 'dev' ? deviceCard(devIn(c, sel.key), c) : netCard(c.nets[sel.key], c)) : null;
    if (!node) { if (card) card.remove(); return; }
    if (!card) { card = h('div', { class: 'dcard', role: 'region', 'aria-label': 'Details of the selection' }); box.append(card); }
    card.replaceChildren(node);
  }
  const closeCard = () => { cardClosedFor = state.selected; renderCard(); };
  const cardHead = (title, sub) => h('div', { class: 'dc-head' }, h('b', null, title), h('span', { class: 'muted' }, sub || ''),
    h('button', { type: 'button', class: 'dc-close', title: 'Close (it opens again for the next selection)', 'aria-label': 'Close details', onclick: closeCard }, '×'));
  const dcRow = (k, ...v) => h('tr', null, h('th', null, k), h('td', null, ...v));
  const netLink = (c, key, name) => h('a', { href: '#', class: 'dc-link', onclick: e => { e.preventDefault(); graphSelect({ type: 'net', key }); if (state.graph) state.graph.setSelection({ type: 'net', key }, true); } }, name);
  const devLink = (c, key, name) => h('a', { href: '#', class: 'dc-link', onclick: e => { e.preventDefault(); graphSelect({ type: 'dev', key }); if (state.graph) state.graph.setSelection({ type: 'dev', key }, true); } }, name);
  // a plain number is shown with its unit (1u -> 1µs); a parameter or expression as written, then its value
  const withValue = (text, value, unit) => {
    if (value == null) return h('code', null, text);
    const shown = P.fmtEng(value) + (unit || '');
    return P.parseNumber(text) ? h('code', null, shown)
      : h('span', null, h('code', null, text), h('span', { class: 'muted' }, ' = ' + shown));
  };

  function deviceCard(d, c) {
    if (!d) return null;
    const ir = state.ir, parts = [];
    const sym = d.asDevice && P.SYMBOLS[d.asDevice.sym];
    parts.push(cardHead(d.name, ' ' + d.label + (d.polarity ? ` (${d.polarity})` : '') + (sym ? ` · drawn as ${sym.label}` : '')));
    parts.push(h('pre', { class: 'dc-line', title: d.file ? `${d.file}, line ${d.fileLine}` : `Netlist line ${d.line}` }, d.text || ''));
    if (d.file) parts.push(h('div', { class: 'muted' }, `From ${d.file}, line ${d.fileLine}`));
    const rows = [];
    // what kind of device decides what matters
    if (d.kind === 'vsource' || d.kind === 'isource') {
      const unit = d.kind === 'isource' ? 'A' : 'V';
      const s = P.describeSource(d, c, ir);
      if (s.dc != null) rows.push(dcRow('DC', withValue(s.dc, P.valueIn(s.dc, c, ir), unit)));
      if (s.ac) rows.push(dcRow('AC', h('code', null, s.ac)));
      if (s.fn) {
        parts.push(h('table', { class: 'dc-tbl' }, h('tbody', null, rows.splice(0))));
        parts.push(h('div', { class: 'dc-sub' }, `${s.fn} waveform`));
        if (s.args.length) parts.push(h('table', { class: 'dc-tbl' }, h('tbody', null, s.args.map(a => dcRow(a.name, a.value != null ? withValue(a.text, a.value, a.unit) : h('code', null, a.text))))));
        else parts.push(h('pre', { class: 'dc-line' }, `${s.fn}(${s.raw})`));
        const derived = timingRows(s, unit);
        if (derived.length) parts.push(h('div', { class: 'dc-sub' }, 'Worked out'), h('table', { class: 'dc-tbl' }, h('tbody', null, derived)));
        if (s.at) {
          parts.push(wavePreview(s, unit));
          const shown = isIdeal(d.key), tran = simPlot() && simPlot().type === 'tran';
          parts.push(h('div', { class: 'dc-actions' }, h('button', {
            type: 'button', class: 'wv-btn',
            title: 'Draw the waveform this line describes in the waveform panel, over the .tran time range' + (tran ? ', next to the simulated traces' : '; no results needed'),
            onclick: () => toggleIdeal(d),
          }, shown ? 'Hide from waveform panel' : 'Show in waveform panel')));
        }
      }
    } else if (d.kind === 'behavioral') {
      rows.push(dcRow((d.bkind || '').toUpperCase() + ' =', h('pre', { class: 'dc-expr' }, d.spec || '')));
    } else if (d.kind === 'vcvs' || d.kind === 'vccs') {
      const what = d.kind === 'vcvs' ? 'Voltage gain' : 'Transconductance';
      if (d.form === 'linear') {
        rows.push(dcRow(what, withValue(d.valueText || '?', P.valueIn(d.valueText || '', c, ir), d.kind === 'vccs' ? 'S' : '')));
        rows.push(dcRow('Controlled by', h('code', null, `V(${d.pins[2] ? d.pins[2].net : '?'}, ${d.pins[3] ? d.pins[3].net : '?'})`)));
      } else rows.push(dcRow(d.form === 'poly' ? 'POLY coefficients' : 'Expression', h('pre', { class: 'dc-expr' }, d.spec || '')));
    } else if (d.kind === 'cccs' || d.kind === 'ccvs') {
      rows.push(dcRow('Controlled by', ...d.control.map((n, i) => [i ? ', ' : '', 'I(', devLink(c, String(n).toLowerCase(), n), ')'])));
      if (d.form === 'linear') rows.push(dcRow(d.kind === 'cccs' ? 'Current gain' : 'Transresistance', withValue(d.valueText || '?', P.valueIn(d.valueText || '', c, ir), d.kind === 'ccvs' ? 'Ω' : '')));
      else rows.push(dcRow('POLY coefficients', h('pre', { class: 'dc-expr' }, d.spec || '')));
    } else if (d.valueText != null) {
      rows.push(dcRow('Value', withValue(d.valueText, d.valueNum, UNIT[d.kind] || '')));
    }
    if (d.kind === 'mosfet' || d.kind === 'bjt') {
      const rm = regionMap(), r = rm && rm.get(d.key);
      if (r) rows.push(dcRow('Region', h('b', null, r.name), h('span', { class: 'muted' }, ' ' + r.title.slice(r.title.indexOf('·')) + ' · at ' + pointText())));
    }
    if (d.kind === 'subckt') {
      rows.push(dcRow('Subcircuit', defLink(d.subckt || '?')));
      const sub = ir.subckts[String(d.subckt).toLowerCase()];
      if (sub && sub.lib) rows.push(dcRow('From', sub.lib));
    } else if (d.model) {
      const m = c.models[String(d.model).toLowerCase()] || ir.models[String(d.model).toLowerCase()];
      rows.push(dcRow('Model', defLink(d.model), m ? h('span', { class: 'muted' }, ` ${m.type}${m.lib ? ' · ' + m.lib : ''}`) : h('span', { class: 'muted' }, ' (not defined here)')));
      if (m && m.text) rows.push(dcRow('', h('pre', { class: 'dc-expr' }, m.text.length > 400 ? m.text.slice(0, 400) + '…' : m.text)));
    }
    // options not already shown (a B source's I={...} is its expression, not an option)
    const shownText = String(d.spec || '').toLowerCase();
    const kv = Object.entries(d.params || {}).filter(([k, v]) => !(shownText && shownText.includes(String(v).toLowerCase()) && /^(v|i|r|value|vol|cur)$/i.test(k)));
    if (kv.length) rows.push(dcRow(d.kind === 'subckt' ? 'Parameters' : 'Options', h('code', null, kv.map(([k, v]) => `${k}=${v}`).join('  '))));
    // what an expression reads
    const reads = [...d.refs.nets.map(n => h('span', null, 'V(', netLink(c, String(n).toLowerCase(), n), ') ')),
      ...d.refs.devices.map(n => h('span', null, 'I(', devLink(c, String(n).toLowerCase(), n), ') '))];
    if (reads.length) rows.push(dcRow('Reads', ...reads));
    if (d.refs.params.length) {
      rows.push(dcRow('Parameters used', ...d.refs.params.map((p, i) => {
        const v = P.valueIn(p, c, ir);
        return h('span', null, i ? ', ' : '', h('code', null, p), v != null ? h('span', { class: 'muted' }, ' = ' + P.fmtEng(v)) : h('span', { class: 'muted' }, ' (not defined)'));
      })));
    }
    rows.push(dcRow('Pins', ...d.pins.map((p, i) => h('span', { class: 'dc-pin' }, i ? ' · ' : '', `${p.name} → `, netLink(c, p.key, p.net)))));
    parts.push(h('table', { class: 'dc-tbl' }, h('tbody', null, rows)));
    return h('div', null, parts);
  }

  /* ----- hover a wire in the schematic to read its value (idea 5) ----- */
  const hoverTip = h('div', { class: 'hv-tip', role: 'status' });
  let hoverEl = null;
  function hideHover() {
    if (hoverEl) { // give back the native tooltip held while ours showed
      const t = hoverEl.querySelector(':scope > title');
      if (t && hoverEl.dataset.title != null) { t.textContent = hoverEl.dataset.title; delete hoverEl.dataset.title; }
    }
    hoverEl = null;
    hoverTip.remove();
  }
  view.addEventListener('mousemove', e => {
    const box = view.querySelector('.graph-box');
    const el = state.tab === 'schematic' && state.sim && !e.buttons && e.target.closest ? e.target.closest('.s-wiregrp, .s-rail, .s-port') : null;
    if (!el || !box) { if (hoverEl) hideHover(); return; }
    if (el !== hoverEl) {
      hideHover();
      const key = el.getAttribute('data-net'), ov = overlayMap(), v = ov && ov.get(key), n = current().nets[key];
      if (!v) return;
      hoverEl = el;
      const t = el.querySelector(':scope > title');
      if (t) { el.dataset.title = t.textContent; t.textContent = ''; }
      hoverTip.replaceChildren(h('b', null, n ? n.name : key), ' ', h('span', { class: 'hv-val' }, v.text), h('div', { class: 'muted' }, pointText()));
      box.append(hoverTip);
    }
    const r = box.getBoundingClientRect();
    let x = e.clientX - r.left + 14, y = e.clientY - r.top + 16;
    if (x + hoverTip.offsetWidth > r.width - 4) x = e.clientX - r.left - 14 - hoverTip.offsetWidth;
    if (y + hoverTip.offsetHeight > r.height - 4) y = e.clientY - r.top - 12 - hoverTip.offsetHeight;
    hoverTip.style.left = x + 'px';
    hoverTip.style.top = y + 'px';
  });
  view.addEventListener('mouseleave', hideHover);

  /* ----- go to a definition (idea 5): Ctrl+click or F12 on a name in the netlist, or a link in the card ----- */
  // where a subcircuit, model or parameter is defined (a library item points at its .include line)
  function findDef(word) {
    const k = String(word || '').toLowerCase(), c = current(), ir = state.ir;
    if (!k || !ir) return null;
    const sub = ir.subckts[k];
    if (sub) return { line: sub.line, lib: sub.lib, what: 'subcircuit' };
    const m = (c && c.models[k]) || ir.models[k] || Object.values(ir.subckts).map(s => s.models[k]).find(Boolean);
    if (m) return { line: m.line, lib: m.lib, what: 'model' };
    const p = (c && c.params[k]) || ir.top.params[k] || (ir.params && ir.params[k]);
    if (p) return { line: p.line, lib: p.lib, what: 'parameter' };
    return null;
  }
  function jumpToLine(line) {
    if (!line) return false;
    const lines = src.value.split('\n');
    let pos = 0;
    for (let i = 0; i < line - 1 && i < lines.length; i++) pos += lines[i].length + 1;
    src.focus({ preventScroll: true });
    src.setSelectionRange(pos, pos);
    goLines([[line, line]]);
    return true;
  }
  function wordAtCaret() {
    const t = src.value, i = src.selectionStart, re = /[\w.$#]/;
    let a = i, b = i;
    while (a > 0 && re.test(t[a - 1])) a--;
    while (b < t.length && re.test(t[b])) b++;
    return t.slice(a, b);
  }
  function goToDefinition() {
    const def = findDef(wordAtCaret());
    const here = src.value.slice(0, src.selectionStart).split('\n').length;
    if (!def || !def.line || def.line === here) return false;
    return jumpToLine(def.line);
  }
  // a model or subcircuit name in the card, linked to its definition when the netlist has one
  function defLink(name) {
    const def = findDef(name);
    if (!def || !def.line) return h('code', null, name);
    return h('a', { href: '#', class: 'dc-link dc-code', title: def.lib ? `Defined in ${def.lib}: go to its .include line` : `Go to the ${def.what} definition (line ${def.line})`,
      onclick: e => { e.preventDefault(); jumpToLine(def.line); } }, name);
  }

  // numbers worked out from a source's arguments (idea 2): off time, frequency, duty cycle, peak-to-peak...
  function timingRows(s, unit) {
    const tm = s.timing, rows = [];
    if (!tm) return rows;
    const t = v => P.fmtEng(v) + 's', u = v => P.fmtEng(v) + unit;
    const pct = v => parseFloat((v * 100).toFixed(2)) + '%';
    if (tm.kind === 'PULSE') {
      if (tm.off != null) {
        rows.push(dcRow('Off time', h('span', { title: 'period − rise − on time − fall' }, h('code', null, t(tm.off)), h('span', { class: 'muted' }, ' = period − rise − on − fall')),
          tm.off < 0 ? h('div', { class: 'dc-warn' }, 'Negative: the period is shorter than rise + on time + fall, so the pulse never reaches its off level as written.') : null));
      }
      if (tm.freq != null) rows.push(dcRow('Frequency', h('code', null, P.fmtEng(tm.freq) + 'Hz')));
      if (tm.duty != null) {
        const edges = tm.per ? (tm.pw + (tm.tr + tm.tf) / 2) / tm.per : null;
        rows.push(dcRow('Duty cycle', h('code', null, pct(tm.duty)), h('span', { class: 'muted' }, ' = on time ÷ period' + (edges != null && Math.abs(edges - tm.duty) > 1e-4 ? ` (${pct(edges)} with half of each edge)` : ''))));
      }
      if (tm.per == null) rows.push(dcRow('Period', h('span', { class: 'muted' }, 'not given: one pulse')));
      rows.push(dcRow('Peak-to-peak', h('code', null, u(tm.vpp)), h('span', { class: 'muted' }, ` (${u(Math.min(tm.v1, tm.v2))} to ${u(Math.max(tm.v1, tm.v2))})`)));
      const missing = [!tm.trGiven && 'rise', !tm.tfGiven && 'fall', tm.pw == null && 'on time'].filter(Boolean);
      if (missing.length) rows.push(dcRow('Note', h('span', { class: 'muted' }, `${missing.join(', ')} not given: the simulator uses its own default (often the time step or the stop time). The picture uses 1 ns.`)));
    } else if (tm.kind === 'SIN') {
      rows.push(dcRow('Period', h('code', null, t(tm.per))));
      rows.push(dcRow('Peak-to-peak', h('code', null, u(tm.vpp)), h('span', { class: 'muted' }, ` (${u(tm.vmin)} to ${u(tm.vmax)})`)));
      if (tm.damping) rows.push(dcRow('Damping', h('span', { class: 'muted' }, `amplitude halves every ${t(Math.LN2 / tm.damping)}`)));
    } else if (tm.kind === 'PWL') {
      rows.push(dcRow('Peak-to-peak', h('code', null, u(tm.vpp)), h('span', { class: 'muted' }, ` (${u(tm.vmin)} to ${u(tm.vmax)})`)));
    }
    return rows;
  }

  // small picture of a source's waveform over about two periods, with its timing marked; hover to read values
  function wavePreview(s, unit) {
    const tm = s.timing, pulse = tm && tm.kind === 'PULSE', sine = tm && tm.kind === 'SIN';
    const W = 300, L = 44, R = 6, T = pulse ? 16 : 6, PB = pulse || sine ? 70 : 60, H = PB + (pulse || sine ? 30 : 14), N = 260;
    const ts = [], vs = [];
    for (let i = 0; i <= N; i++) { const t = s.tEnd * i / N; ts.push(t); vs.push(s.at(t)); }
    if (s.corners) for (const t of s.corners(s.tEnd, 200)) { ts.push(t); vs.push(s.at(t)); } // corners exactly
    const order = ts.map((t, i) => i).sort((a, b) => ts[a] - ts[b]);
    let lo = Math.min(...vs), hi = Math.max(...vs);
    if (hi - lo < 1e-15) { lo -= 1; hi += 1; }
    const pw = W - L - R;
    const sx = t => L + (t / s.tEnd) * pw, sy = v => T + (1 - (v - lo) / (hi - lo)) * (PB - T);
    const d = order.map((i, k) => `${k ? 'L' : 'M'}${sx(ts[i]).toFixed(1)},${sy(vs[i]).toFixed(1)}`).join('');
    const fmtT = t => P.fmtEng(t) + 's';
    const esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    let marks = '';
    const label = (x0, x1, y, text, full) => { // centered when it fits, else the short form, else nothing
      const room = sx(x1) - sx(x0);
      const t = room >= full.length * 5.6 + 4 ? full : room >= text.length * 5.6 + 2 ? text : null;
      if (t) marks += `<text class="dc-seg" x="${((sx(x0) + sx(x1)) / 2).toFixed(1)}" y="${y}" text-anchor="middle">${esc(t)}</text>`;
    };
    const bracket = (a, b, text) => {
      const x0 = sx(a), x1 = sx(Math.min(b, s.tEnd)), y = PB + 8;
      marks += `<path class="dc-bracket" d="M${x0.toFixed(1)},${y - 3}V${y + 3}M${x0.toFixed(1)},${y}H${x1.toFixed(1)}M${x1.toFixed(1)},${y - 3}V${y + 3}"/>`;
      label(a, Math.min(b, s.tEnd), PB + 19, 'T', text);
    };
    if (pulse) {
      // the first cycle: delay, rise, on, fall, off; dashed lines at each corner
      const on = tm.pw != null ? tm.pw : 0, b = tm.td;
      const e = [b, b + tm.tr, b + tm.tr + on, b + tm.tr + on + tm.tf, tm.per != null ? b + tm.per : null];
      const segs = [[0, e[0], 'td', 'delay'], [e[0], e[1], 'tr', 'rise'], [e[1], e[2], 'on', 'on ' + fmtT(on)], [e[2], e[3], 'tf', 'fall'], [e[3], e[4], 'off', 'off ' + (tm.off != null ? fmtT(tm.off) : '')]];
      for (const x of e) if (x != null && x > 0 && x < s.tEnd) marks += `<line class="dc-mark" x1="${sx(x).toFixed(1)}" x2="${sx(x).toFixed(1)}" y1="${T - 2}" y2="${PB}"/>`;
      for (const [a, z, short, full] of segs) if (z != null && z > a && a < s.tEnd) label(a, Math.min(z, s.tEnd), 11, short, full);
      if (tm.per != null) bracket(b, b + tm.per, 'period ' + fmtT(tm.per));
    } else if (sine) {
      marks += `<line class="dc-mark" x1="${L}" x2="${W - R}" y1="${sy(tm.vo).toFixed(1)}" y2="${sy(tm.vo).toFixed(1)}"/>` +
        `<text class="dc-seg" x="${W - R}" y="${(sy(tm.vo) - 3).toFixed(1)}" text-anchor="end">offset ${esc(P.fmtEng(tm.vo) + unit)}</text>`;
      bracket(tm.td, tm.td + tm.per, 'period ' + fmtT(tm.per));
    } else if (s.points) {
      for (const [t, v] of s.points) if (t <= s.tEnd) marks += `<circle class="dc-pt" cx="${sx(t).toFixed(1)}" cy="${sy(v).toFixed(1)}" r="2.2"/>`;
    }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'dc-wave');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `${s.fn} waveform from ${P.fmtEng(lo)}${unit} to ${P.fmtEng(hi)}${unit}`);
    svg.innerHTML = `<line class="dc-axis" x1="${L}" x2="${W - R}" y1="${PB}" y2="${PB}"/>` +
      `<text class="dc-tick" x="${L - 4}" y="${sy(hi) + 4}" text-anchor="end">${esc(P.fmtEng(hi) + unit)}</text>` +
      `<text class="dc-tick" x="${L - 4}" y="${sy(lo) + 4}" text-anchor="end">${esc(P.fmtEng(lo) + unit)}</text>` +
      `<text class="dc-tick" x="${L}" y="${H - 2}">0</text><text class="dc-tick" x="${W - R}" y="${H - 2}" text-anchor="end">${esc(fmtT(s.tEnd))}</text>` +
      marks + `<path class="dc-trace" d="${d}"/>` +
      `<g class="dc-hover" style="display:none"><line y1="${T - 2}" y2="${PB}"/><circle r="3"/></g>`;
    const hint = 'Hover the picture to read values';
    const readout = h('div', { class: 'dc-readout' }, hint);
    const hov = svg.querySelector('.dc-hover'), hl = hov.querySelector('line'), hc = hov.querySelector('circle');
    svg.addEventListener('mousemove', e => {
      const r = svg.getBoundingClientRect();
      const vx = (e.clientX - r.left) * (W / r.width);
      const t = Math.min(Math.max((vx - L) / pw, 0), 1) * s.tEnd, v = s.at(t);
      hov.style.display = '';
      hl.setAttribute('x1', sx(t)); hl.setAttribute('x2', sx(t));
      hc.setAttribute('cx', sx(t)); hc.setAttribute('cy', sy(v));
      const ph = tm && tm.phase ? tm.phase(t) : null;
      readout.textContent = `t = ${fmtT(t)} · ${P.fmtEng(v)}${unit}${ph ? ' · ' + ph : ''}`;
    });
    svg.addEventListener('mouseleave', () => { hov.style.display = 'none'; readout.textContent = hint; });
    return h('div', { class: 'dc-preview' }, svg, readout);
  }

  // "Show in waveform panel": the ideal waveform of one source, drawn from its netlist line
  const isIdeal = key => !!state.ideal && state.ideal.circuit === state.circuit && state.ideal.key === key;
  function toggleIdeal(d) {
    state.ideal = isIdeal(d.key) ? null : { circuit: state.circuit, key: d.key };
    state.idealZoom = null;
    state.idealAB = null;
    renderWave();
    renderCard();
  }
  function idealSource() {
    const id = state.ideal, c = current();
    if (!id || id.circuit !== state.circuit || !c) return null;
    const d = devIn(c, id.key);
    if (!d || (d.kind !== 'vsource' && d.kind !== 'isource')) return null;
    const s = P.describeSource(d, c, state.ir);
    return s.at ? { d, s, unit: d.kind === 'isource' ? 'A' : 'V' } : null;
  }
  // sample times for an ideal trace: evenly spread plus every corner, so edges are exact
  function idealTimes(s, t1) {
    let n = 4000;
    if (s.timing && s.timing.kind === 'SIN') n = Math.min(200000, Math.max(n, Math.ceil(t1 * s.timing.f * 60)));
    const ts = [];
    for (let i = 0; i <= n; i++) ts.push(t1 * i / n);
    if (s.corners) for (const t of s.corners(t1, 100000)) ts.push(t);
    const a = Float64Array.from(ts).sort(), out = [];
    for (const v of a) if (!out.length || v > out[out.length - 1]) out.push(v);
    return Float64Array.from(out);
  }

  function netCard(n, c) {
    if (!n) return null;
    const parts = [cardHead(n.name, ' net' + (n.ground ? ' · ground' : n.global ? ' · global' : '') + (n.port ? ` · pin ${n.portIndex + 1} of ${c.name}` : ''))];
    const rows = [];
    const ov = overlayMap();
    const v = ov && ov.get(n.key);
    if (v) rows.push(dcRow('Value', h('b', null, v.text), h('span', { class: 'muted' }, ' at ' + pointText())));
    rows.push(dcRow(`Pins (${n.conns.length})`, ...n.conns.map((x, i) => h('span', null, i ? ', ' : '', devLink(c, String(x.device).toLowerCase(), x.device), '.' + x.pin))));
    const readers = c.devices.filter(d => d.refs.nets.some(r => String(r).toLowerCase() === n.key));
    if (readers.length) rows.push(dcRow('Read by', ...readers.map((d, i) => h('span', null, i ? ', ' : '', devLink(c, d.key, d.name)))));
    parts.push(h('table', { class: 'dc-tbl' }, h('tbody', null, rows)));
    return h('div', null, parts);
  }

  /* ----- search: devices, nets, pins (R1.2, XU1.OUT), values (10k = 10000); prefixes net: dev: pin: ----- */
  const searchNav = $('#searchNav'), searchList = $('#searchList');
  function parseQuery(text) {
    let q = String(text || '').trim().toLowerCase(), only = null;
    const m = /^(net|dev|pin):\s*(.*)$/.exec(q);
    if (m) { only = m[1]; q = m[2].trim(); }
    return { q, only };
  }
  function searchResults(text) {
    const c = current();
    const { q, only } = parseQuery(text);
    if (!c || !q) return [];
    const out = [];
    // a pin: device name, a dot, pin name or number
    const pm = /^([^.\s]+)\.([^\s]+)$/.exec(q);
    if (pm && only !== 'net' && only !== 'dev') {
      const d = devIn(c, pm[1]);
      if (d) {
        const exact = d.pins.map((p, i) => i).filter(i => String(d.pins[i].name).toLowerCase() === pm[2] || String(i + 1) === pm[2]);
        const list = exact.length ? exact : d.pins.map((p, i) => i).filter(i => String(d.pins[i].name).toLowerCase().startsWith(pm[2]));
        for (const i of list) out.push({ type: 'pin', key: d.key, net: d.pins[i].key, label: `${d.name}.${d.pins[i].name}`, sub: 'net ' + d.pins[i].net, line: d.line });
      }
    }
    if (only === 'pin') return out;
    const num = P.parseNumber(q);
    if (only !== 'net') {
      for (const d of c.devices) {
        const hay = [d.name, d.valueText, d.model, d.subckt, d.label, d.polarity, d.asDevice && P.SYMBOLS[d.asDevice.sym] && P.SYMBOLS[d.asDevice.sym].label]
          .filter(Boolean).map(s => String(s).toLowerCase());
        const sameValue = num && d.valueNum != null && Math.abs(d.valueNum - num.value) <= Math.abs(num.value) * 1e-9;
        if (hay.some(s => s.includes(q)) || sameValue) {
          out.push({ type: 'dev', key: d.key, label: d.name, sub: [d.valueText, d.model].filter(Boolean).join(' ') || d.label, line: d.line, exact: sameValue });
        }
      }
    }
    if (only !== 'dev') {
      for (const n of Object.values(c.nets)) {
        if (n.name.toLowerCase().includes(q)) out.push({ type: 'net', key: n.key, label: n.name, sub: `${n.conns.length} pin${n.conns.length === 1 ? '' : 's'}` });
      }
    }
    // exact names first, then shorter names
    const rank = r => (r.label.toLowerCase() === q || r.exact ? 0 : r.label.toLowerCase().startsWith(q) ? 1 : 2);
    return out.sort((a, b) => rank(a) - rank(b) || a.label.length - b.label.length);
  }
  // what the drawing dims: for a pin search, its device
  function canvasFilter() {
    const { q } = parseQuery(state.filter);
    const pm = /^([^.\s]+)\.([^\s]+)$/.exec(q);
    return pm && devIn(current() || { devices: [] }, pm[1]) ? pm[1] : q;
  }
  function renderSearch(showList) {
    const res = isCanvasTab() && state.filter ? searchResults(state.filter) : [];
    state.search.results = res;
    if (!isCanvasTab() || !state.filter) { searchNav.hidden = true; searchList.hidden = true; return; }
    searchNav.hidden = false;
    const i = state.search.index;
    searchNav.replaceChildren(
      h('span', { class: 'sn-count' }, res.length ? (i >= 0 ? `${i + 1} of ${res.length}` : `${res.length} found`) : 'none found'),
      h('button', { type: 'button', title: 'Previous match (Shift+Enter)', disabled: !res.length, onclick: () => stepResult(-1) }, '▲'),
      h('button', { type: 'button', title: 'Next match (Enter)', disabled: !res.length, onclick: () => stepResult(1) }, '▼'),
      h('button', { type: 'button', title: 'Zoom to show all matches', disabled: !res.length, onclick: () => state.graph && state.graph.zoomToMatches() }, 'All'));
    if (!res.length) { searchList.hidden = true; return; }
    if (!showList || document.activeElement !== filterBox) return; // the list only drops down while typing
    const TYPE = { dev: 'device', net: 'net', pin: 'pin' };
    searchList.replaceChildren(...res.slice(0, 60).map((r, k) => h('div', {
      class: 'sl-item' + (k === i ? ' on' : ''), role: 'option',
      onmousedown: e => { e.preventDefault(); focusResult(k); },
    }, h('span', { class: 'sl-type t-' + r.type }, TYPE[r.type]), h('b', null, r.label), h('span', { class: 'muted' }, ' ' + (r.sub || '')))),
    ...(res.length > 60 ? [h('div', { class: 'sl-more muted' }, `${res.length - 60} more: type more letters`)] : []));
    searchList.hidden = false;
  }
  function stepResult(dir) {
    const res = state.search.results.length ? state.search.results : searchResults(state.filter);
    if (!res.length) return;
    const i = state.search.index < 0 ? (dir > 0 ? 0 : res.length - 1) : (state.search.index + dir + res.length) % res.length;
    focusResult(i);
  }
  function focusResult(i) {
    const r = state.search.results[i];
    if (!r) return;
    state.search.index = i;
    const sel = r.type === 'dev' ? { type: 'dev', key: r.key } : { type: 'net', key: r.type === 'pin' ? r.net : r.key };
    graphSelect(sel);
    if (r.line) goLines([[r.line, r.line]]);
    if (state.graph) {
      if (state.graph.zoomToSelection) state.graph.zoomToSelection(r.type === 'pin' ? { dev: r.key, net: r.net } : null);
      else state.graph.setSelection(sel, true);
    }
    renderSearch(document.activeElement === filterBox);
    const on = searchList.querySelector('.sl-item.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  /* ----- choosing a symbol by hand (D34): written as a "* netviz:" comment line in the netlist ----- */
  function pickedDevices() {
    const c = current();
    if (!c) return [];
    const keys = state.picks.size ? [...state.picks] : (selObj() && selObj().type === 'dev' ? [selObj().key] : []);
    return keys.map(k => devIn(c, k)).filter(Boolean);
  }
  function renderSymBtn() {
    const b = $('#symBtn');
    if (!b) return;
    const n = pickedDevices().length;
    b.disabled = !n;
    b.textContent = n > 1 ? `Symbol… (${n})` : 'Symbol…';
  }

  const SYM_GROUPS = [
    ['Amplifiers', ['opamp', 'comparator']],
    ['Logic gates', ['and', 'nand', 'or', 'nor', 'xor', 'xnor', 'buf', 'inv', 'schmitt', 'schmtinv']],
    ['Flip-flops and buffers', ['dff', 'jkff', 'tff', 'srff', 'dlatch', 'srlatch', 'tribuf', 'triinv', 'levelshift']],
    ['Transistors', ['nmos', 'pmos', 'nmos_k', 'pmos_k', 'npn', 'pnp', 'njf', 'pjf', 'igbt']],
    ['Diodes and thyristors', ['diode', 'zener', 'schottky', 'led', 'photodiode', 'tvs', 'shunt', 'scr', 'triac', 'diac']],
    ['Passives and protection', ['fuse', 'bead', 'varistor', 'thermistor', 'pot', 'crystal', 'battery', 'lamp', 'sparkgap']],
    ['Isolation and switching', ['opto', 'relay']],
    ['Other', ['box']],
  ];

  function openSymbolDialog() {
    const devs = pickedDevices();
    if (!devs.length) return;
    const c = current();
    const close = () => back.remove();
    const back = h('div', { class: 'modal-back', onclick: e => { if (e.target === back) close(); } });
    const box = h('div', { class: 'modal', role: 'dialog', 'aria-label': 'Choose a symbol' });
    back.append(box);
    document.body.append(back);
    back.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });

    const n = devs[0].pins.length;
    const sameSub = devs.every(d => d.kind === 'subckt' && d.subckt && String(d.subckt).toLowerCase() === String(devs[0].subckt).toLowerCase());
    const instances = sameSub ? allCircuits().flatMap(x => x.devices).filter(d => d.kind === 'subckt' && String(d.subckt).toLowerCase() === String(devs[0].subckt).toLowerCase()).length : 0;
    const title = h('h3', null, `Symbol for ${devs.map(d => d.name).join(', ')}`);
    if (devs.some(d => d.pins.length !== n)) {
      box.append(title, h('p', { class: 'err' }, 'These devices have different numbers of pins. Pick devices of the same kind.'),
        h('div', { class: 'actions' }, h('button', { type: 'button', onclick: close }, 'Close')));
      return;
    }
    if (!c.isTop && !sameSub) {
      box.append(title, h('p', { class: 'err' }, 'Inside a subcircuit, symbols can be set for subcircuit instances only (they then apply to every instance). For other devices, set the symbol at the top level.'),
        h('div', { class: 'actions' }, h('button', { type: 'button', onclick: close }, 'Close')));
      return;
    }
    // pins are named the same on all picked devices? then use names in the note, else positions
    const pinNames = devs[0].pins.map(p => p.name);
    const byName = devs.every(d => d.pins.every((p, i) => String(p.name).toLowerCase() === String(pinNames[i]).toLowerCase())) &&
      new Set(pinNames.map(s => String(s).toLowerCase())).size === pinNames.length;
    const pinRef = i => (byName && !/\s/.test(pinNames[i]) ? pinNames[i] : String(i + 1));

    const cur = devs[0].asDevice;
    let symName = devs[0].forcedBox ? 'box' : cur ? cur.sym : 'auto';
    let map = {};
    let allSub = sameSub;
    const startMap = () => {
      map = {};
      if (symName === 'auto' || symName === 'box') return;
      if (cur && cur.sym === symName) { cur.terms.forEach((t, k) => { map[t] = cur.order[k]; }); return; }
      const sym = P.SYMBOLS[symName];
      const skip = pinNames.map((p, i) => i).filter(i => devs.every(d => P.unusedPin(d, i)));
      let g = P.guessMap(symName, pinNames, skip);
      if (sym.need.some(t => g.map[t] == null)) g = P.positionalMap(symName, n);
      map = Object.assign({}, g.map);
    };
    startMap();

    const symSel = h('select', { 'aria-label': 'Symbol' },
      h('option', { value: 'auto' }, 'Automatic (no note)'),
      SYM_GROUPS.map(([label, list]) => h('optgroup', { label }, list.map(k => h('option', { value: k }, P.SYMBOLS[k].label)))));
    symSel.value = symName;
    symSel.addEventListener('change', () => { symName = symSel.value; startMap(); draw(); });
    const subChk = sameSub ? h('label', null, h('input', { type: 'checkbox', checked: allSub, onchange: e => { allSub = e.target.checked; draw(); } }),
      ` Every instance of ${devs[0].subckt} (${instances})`) : null;
    const body = h('div');
    const applyBtn = h('button', { type: 'button', class: 'primary' }, 'Apply');
    box.append(...[title, h('div', { class: 'row' }, 'Symbol', symSel), subChk ? h('div', { class: 'row' }, subChk) : null, body,
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: close }, 'Cancel'), applyBtn)].filter(Boolean));

    const terms = () => {
      const sym = P.SYMBOLS[symName];
      if (!sym || !sym.kind) return [];
      if (sym.kind !== 'gate' || sym.terms.some(t => /^(en|vcca)$/.test(t))) return sym.terms;
      const ins = sym.terms.filter(t => /^in\d/.test(t)).slice(0, Math.max(1, n - 1));
      return [...ins, 'out', 'outb'];
    };
    const noteLine = () => {
      const target = allSub ? `subckt=${devs[0].subckt}` : devs.map(d => d.name).join(',');
      if (symName === 'auto') return null;
      const pairs = terms().filter(t => map[t] != null).map(t => `${t}=${pinRef(map[t])}`);
      return `* netviz: ${target} symbol=${symName}${pairs.length ? ' ' + pairs.join(' ') : ''}`;
    };
    function draw() {
      const sym = P.SYMBOLS[symName];
      const rows = terms().map(t => {
        const sel = h('select', { 'aria-label': `Pin for ${t}` }, h('option', { value: '' }, '—'), pinNames.map((p, i) => h('option', { value: i }, p)));
        sel.value = map[t] != null ? String(map[t]) : '';
        sel.addEventListener('change', () => { if (sel.value === '') delete map[t]; else map[t] = +sel.value; draw(); });
        return h('tr', null, h('td', null, h('b', null, t.toUpperCase()), sym.need.includes(t) ? '' : h('span', { class: 'muted' }, ' (optional)')), h('td', null, sel));
      });
      const used = Object.values(map);
      const dup = used.filter((v, i) => used.indexOf(v) !== i);
      const missing = sym && sym.kind ? sym.need.filter(t => map[t] == null) : [];
      const noIn = sym && sym.kind === 'gate' && !Object.keys(map).some(t => /^in\d/.test(t));
      const rest = pinNames.filter((p, i) => !used.includes(i) && !devs.every(d => P.unusedPin(d, i)));
      const problems = [];
      if (dup.length) problems.push('A pin is used twice.');
      if (missing.length) problems.push(`Choose a pin for ${missing.map(t => t.toUpperCase()).join(', ')}.`);
      if (noIn) problems.push('Choose at least one input.');
      if (sym && sym.kind && rest.length && !sym.extras) problems.push(`A ${sym.label} has no place for ${rest.join(', ')}.`);
      if (sym && sym.kind && rest.length > 4) problems.push('More than 4 pins left over.');
      const line = noteLine();
      body.replaceChildren(...[
        symName === 'auto' ? h('p', { class: 'muted' }, 'The tool decides (removes the note line if there is one).') : null,
        symName === 'box' ? h('p', { class: 'muted' }, 'Always a box with pin names.') : null,
        rows.length ? h('table', null, h('tbody', null, rows)) : null,
        sym && sym.kind && rest.length && sym.extras ? h('p', { class: 'muted' }, `Also shown, as small extra pins: ${rest.join(', ')}`) : null,
        problems.length ? h('p', { class: 'err' }, problems.join(' ')) : null,
        h('p', { class: 'muted' }, line ? 'This line will be added to the netlist (SPICE ignores it):' : 'Any note line for these devices will be removed.'),
        line ? h('div', { class: 'note' }, line) : null].filter(Boolean));
      applyBtn.disabled = problems.length > 0;
      applyBtn.onclick = () => { writeNote(devs, allSub, line); close(); };
    }
    draw();
    symSel.focus();
  }

  // Put the note line in the netlist text, replacing older notes for the same devices.
  function writeNote(devs, useSub, line) {
    const names = new Set(devs.map(d => d.key));
    const sub = useSub ? String(devs[0].subckt).toLowerCase() : null;
    const out = [];
    let insertAt = -1;
    for (const l of src.value.split('\n')) {
      const m = /^(\s*\*\s*netviz:\s*)(.*)$/i.exec(l);
      if (!m) { out.push(l); continue; }
      const toks = m[2].trim().split(/\s+/).filter(Boolean);
      const kv = toks.filter(t => t.includes('='));
      const subKv = kv.find(t => /^subckt=/i.test(t));
      if (subKv) {
        if (sub && subKv.slice(7).toLowerCase() === sub) { if (insertAt < 0) insertAt = out.length; continue; }
        out.push(l);
        continue;
      }
      const tgt = toks.filter(t => !t.includes('=')).join(',').split(',').filter(Boolean);
      const keep = tgt.filter(x => !names.has(x.toLowerCase()));
      if (keep.length === tgt.length) { out.push(l); continue; }
      if (insertAt < 0) insertAt = out.length;
      if (keep.length) out.push(m[1] + [keep.join(','), ...kv].join(' '));
    }
    if (line) {
      if (insertAt < 0) {
        let last = -1;
        out.forEach((l, i) => { if (/^\s*\*\s*netviz:/i.test(l)) last = i; });
        insertAt = last >= 0 ? last + 1 : (state.ir.titleLine ? 1 : 0);
      }
      out.splice(insertAt, 0, line);
    }
    const top = src.scrollTop;
    src.focus();
    src.select();
    const text = out.join('\n');
    if (!document.execCommand || !document.execCommand('insertText', false, text)) src.value = text; // keeps Ctrl+Z
    src.setSelectionRange(0, 0);
    src.scrollTop = top;
    run();
  }

  // A file with only .subckt definitions (a model file): say so, and show what each one will look like.
  function subcktOnlyPanel(box) {
    const subs = Object.values(state.ir.subckts).filter(s => !s.lib);
    const sym = s => {
      const g = s.symbolGuess;
      if (!g) return 'a box with its pin names';
      const label = (P.SYMBOLS[g.sym] || {}).label || g.sym;
      return `${label} (${g.terms.map((t, i) => `${t.toUpperCase()} = ${s.ports[g.order[i]]}`).join(', ')})${g.guessed ? ', guessed' : ''}`;
    };
    box.append(h('div', { class: 'empty subonly' },
      h('strong', null, 'This text only defines subcircuits'),
      h('p', null, 'There is no device at the top level, so there is nothing to draw here. Each subcircuit can be opened, and an instance of it (an X line) will be drawn as:'),
      h('table', { class: 'tbl' }, h('tbody', null, subs.map(s => h('tr', null,
        h('td', { class: 'name' }, h('code', null, s.name)),
        h('td', null, sym(s)),
        h('td', null, h('button', { type: 'button', class: 'linkbtn', onclick: () => setCircuit(s.key) }, 'Show inside')))))),
      h('p', { class: 'muted' }, 'To use it in a circuit: add this file with "Add libraries…", then open the netlist that uses it.')));
  }

  function mountSchematic(box, c) {
    if (!Schem) { box.append(h('div', { class: 'empty' }, 'schematic.js did not load.')); return; }
    if (c.isTop && !c.devices.length && Object.values(state.ir.subckts).some(s => !s.lib)) { state.graph = null; subcktOnlyPanel(box); return; }
    const key = state.circuit;
    dropStaleViews(c);
    const lk = layoutKey(c);
    let layout = state.layoutCache.get(lk);
    if (!layout) {
      layout = Schem.layoutSchematic(c, state.ir, { splitRails: state.splitGround, symbols: state.symbols });
      if (state.layoutCache.size > 30) state.layoutCache.clear();
      state.layoutCache.set(lk, layout);
    }
    state.graph = Schem.mount(box, {
      circuit: c, ir: state.ir, diags: state.diags, layout, splitRails: state.splitGround, symbols: state.symbols,
      view: state.sviews.get(key) || null, selected: selObj(), filter: canvasFilter(),
      title: (state.ir.title || '') + (c.isTop ? '' : ' — ' + c.name),
      overlay: overlayMap(), badges: regionMap(), picks: state.picks,
      onSelect: graphSelect,
      onOpen: k => setCircuit(k),
      onView: v => state.sviews.set(key, Object.assign({}, v)),
    });
  }

  function mountGraph(box, c) {
    if (!Graph) { box.append(h('div', { class: 'empty' }, 'graph.js did not load.')); return; }
    const key = state.circuit;
    dropStaleViews(c);
    state.graph = Graph.mount(box, {
      circuit: c, ir: state.ir, diags: state.diags,
      positions: state.positions.get(key) || null,
      view: state.views.get(key) || null,
      relayout: state.relayout, splitGround: state.splitGround,
      selected: selObj(), filter: canvasFilter(), overlay: overlayMap(),
      onSelect: graphSelect,
      onOpen: k => setCircuit(k),
      onPositions: m => state.positions.set(key, m),
      onView: v => state.views.set(key, Object.assign({}, v)),
    });
    state.relayout = false;
  }

  function graphSelect(sel) {
    // Ctrl/Shift+click adds devices to a group that can get a symbol together
    if (sel && sel.type === 'dev' && sel.add) {
      const cur = selObj();
      if (cur && cur.type === 'dev') state.picks.add(cur.key);
      if (state.picks.has(sel.key) && state.picks.size > 1) state.picks.delete(sel.key);
      else state.picks.add(sel.key);
    } else state.picks.clear();
    if (state.graph && state.graph.setPicks) state.graph.setPicks(state.picks);
    state.selected = sel ? sel.type + ':' + sel.key : null;
    renderSymBtn();
    renderCard();
    if (state.graph) state.graph.setSelection(sel, false);
    if (sel) goLines(rangesFor(current(), sel));
    else { state.bands = []; renderBands(); }
    renderWave();
  }

  function toggleWide() {
    document.body.classList.toggle('wide');
    renderView();
    requestAnimationFrame(() => state.graph && state.graph.fit());
  }

  // Moving the cursor in the netlist selects the device on that line.
  function caretSync() {
    if (!state.ir) return;
    const line = src.value.slice(0, src.selectionStart).split('\n').length;
    const c = current();
    const d = c.devices.find(x => line >= x.line && line <= x.endLine);
    if (!d || state.selected === 'dev:' + d.key) return;
    state.selected = 'dev:' + d.key;
    state.bands = [[d.line, d.endLine]];
    renderBands();
    if (state.picks.size) { state.picks.clear(); if (state.graph && state.graph.setPicks) state.graph.setPicks(state.picks); }
    renderSymBtn();
    renderCard();
    if (isCanvasTab() && state.graph) state.graph.setSelection({ type: 'dev', key: d.key }, true);
    else if (state.tab === 'devices') {
      markSelected('dev', d.key);
      const tr = view.querySelector(`tr[data-dev="${CSS.escape(d.key)}"]`);
      if (tr) tr.scrollIntoView({ block: 'nearest' });
    }
    renderWave();
  }

  function table(heads, rows, emptyText) {
    if (!rows.length) return h('div', { class: 'empty' }, state.filter ? 'Nothing matches the filter.' : emptyText);
    return h('table', null, h('thead', null, h('tr', null, heads.map(t => h('th', null, t)))), h('tbody', null, rows));
  }

  /* ----- Checks ----- */
  function viewChecks() {
    const n = { error: 0, warning: 0, info: 0 };
    for (const d of state.diags) n[d.severity]++;
    const filters = h('div', { class: 'sev-filter' }, ['error', 'warning', 'info'].map(s =>
      h('button', {
        type: 'button', class: 'f-' + s, 'aria-pressed': String(state.sev[s]),
        onclick: () => { state.sev[s] = !state.sev[s]; renderView(); },
      }, `${SEV_LABEL[s]}${n[s] === 1 ? '' : 's'} ${n[s]}`)));
    if (!state.diags.length) {
      return h('div', null, h('div', { class: 'empty' }, h('strong', null, 'No problems found'), 'Every check passed.'));
    }
    const list = state.diags.filter(d => state.sev[d.severity] && matches(d.message, d.rule, d.circuit));
    const items = list.map(d => {
      const where = [d.line ? `Line ${d.line}` : null, d.circuit && d.circuit !== TOP ? `inside ${d.circuit}` : null, d.rule].filter(Boolean).join(' · ');
      return h('li', { class: 'diag sev-' + d.severity, dataset: { line: d.line || '' }, onclick: () => goLines([[d.line, d.line]]) },
        h('span', { class: 'badge' }, SEV_LABEL[d.severity]),
        h('div', null, h('div', null, d.message), h('div', { class: 'meta' }, where)));
    });
    const serious = n.error + n.warning;
    const head = serious ? null : h('div', { class: 'empty', style: 'padding:16px 0 20px' }, h('strong', null, 'No errors or warnings'), 'Only notes are listed below.');
    return h('div', null, filters, head, items.length ? h('ul', { class: 'diags' }, items) : h('div', { class: 'empty' }, 'Nothing to show with these filters.'));
  }

  /* ----- Nets ----- */
  function netFlags(c) {
    const m = new Map();
    for (const d of state.diags) {
      if (!d.net || d.circuit !== c.name) continue;
      const k = d.net.toLowerCase(), w = m.get(k);
      if (!w || SEV_RANK[d.severity] < SEV_RANK[w]) m.set(k, d.severity);
    }
    return m;
  }

  function netOrder(a, b) {
    const r = x => (x.ground ? 0 : x.port ? 1 : 2);
    return r(a) - r(b) || (a.port && b.port ? a.portIndex - b.portIndex : 0) ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  }

  function viewNets(c) {
    const flags = netFlags(c);
    const ov = overlayMap();
    const rows = Object.values(c.nets).sort(netOrder)
      .filter(n => matches(n.name, n.conns.map(x => `${x.device}.${x.pin}`)))
      .map(n => {
        const f = flags.get(n.key);
        const tags = [];
        if (n.ground) tags.push(h('span', { class: 'tag t-ground' }, 'ground'));
        else if (n.global) tags.push(h('span', { class: 'tag' }, 'global'));
        if (n.port && !c.isTop) tags.push(h('span', { class: 'tag' }, 'pin ' + (n.portIndex + 1)));
        return h('tr', {
          class: [f && f !== 'info' ? 'row-' + f : '', state.selected === 'net:' + n.key ? 'selected' : ''].join(' ').trim() || null,
          dataset: { net: n.key }, onclick: () => selectNet(c, n),
        },
        h('td', { class: 'name' }, h('code', null, n.name), tags),
        ov ? h('td', { class: 'num' }, ov.has(n.key) ? h('span', null, h('span', { class: 'ov-swatch', style: `background:${ov.get(n.key).color}` }), ov.get(n.key).text) : '—') : null,
        h('td', { class: 'num' }, n.conns.length),
        h('td', null, n.conns.length
          ? n.conns.map(x => h('button', {
            type: 'button', class: 'chip', title: `Show ${x.device}`,
            onclick: e => { e.stopPropagation(); goDevice(x.device); },
          }, h('b', null, x.device), '.' + x.pin))
          : h('span', { class: 'muted' }, 'nothing connected')));
      });
    return table(ov ? ['Net', 'Value', 'Pins', 'Connected to'] : ['Net', 'Pins', 'Connected to'], rows, 'No nets.');
  }

  function selectNet(c, n) {
    state.selected = 'net:' + n.key;
    markSelected('net', n.key);
    goLines(rangesFor(c, { type: 'net', key: n.key }));
    renderWave();
  }

  /* ----- Devices ----- */
  function typeCell(d) {
    const out = [d.label];
    if (d.polarity) {
      out.push(' · ', d.polarity);
      if (d.polarityGuessed) out.push(h('span', { class: 'tag t-guess', title: 'Guessed from the model name; the model is not defined in this netlist' }, 'guess'));
    }
    return out;
  }

  function kvText(params, skip) {
    const parts = Object.entries(params).filter(([k]) => !(skip || []).includes(k)).map(([k, v]) => `${k}=${v}`);
    return parts.length ? h('span', { class: 'kv' }, ' ' + parts.slice(0, 5).join(' ') + (parts.length > 5 ? ' …' : '')) : null;
  }

  function valueCell(d) {
    const resolved = () => {
      if (d.valueText == null) return null;
      const lit = P.parseNumber(d.valueText);
      if (lit || d.valueNum == null) return null;
      return h('span', { class: 'muted' }, ` = ${P.fmtEng(d.valueNum)}${UNIT[d.kind] || ''}`);
    };
    switch (d.kind) {
      case 'subckt': {
        const sub = d.subckt && state.ir.subckts[d.subckt.toLowerCase()];
        if (!d.subckt) return null;
        if (!sub) return [h('code', null, d.subckt), h('span', { class: 'muted' }, ' (not defined here)'), kvText(d.params)];
        return [h('button', {
          type: 'button', class: 'linkbtn', title: `Show what is inside ${sub.name}`,
          onclick: e => { e.stopPropagation(); setCircuit(sub.key); },
        }, `${sub.name} — show inside`), kvText(d.params)];
      }
      case 'resistor': case 'capacitor': case 'inductor':
        return [d.model ? h('code', null, d.model + ' ') : null, h('code', null, d.valueText == null ? '' : d.valueText), resolved(), kvText(d.params, ['r', 'c', 'l', 'value'])];
      case 'vsource': case 'isource':
        return [h('code', null, d.spec || ''), resolved()];
      case 'vcvs': case 'vccs':
        return d.form === 'linear' ? [`gain `, h('code', null, d.valueText || ''), resolved(), kvText(d.params)] : h('code', null, d.spec);
      case 'cccs': case 'ccvs':
        return d.form === 'linear' ? [h('code', null, `I(${d.control[0]}) × ${d.valueText || ''}`)] : h('code', null, `POLY ${d.control.join(', ')} ${d.spec}`);
      case 'behavioral':
        return h('code', null, `${(d.bkind || '').toUpperCase()} = ${d.spec}`);
      case 'coupling':
        return [h('code', null, d.couples.join(', ')), ` · k = `, h('code', null, d.valueText || '')];
      case 'cswitch':
        return [h('code', null, d.model || ''), h('span', { class: 'muted' }, ` controlled by I(${d.control[0]})`)];
      default:
        return [d.model ? h('code', null, d.model) : null, kvText(d.params)];
    }
  }

  function viewDevices(c) {
    const flags = new Map();
    for (const x of state.diags) {
      if (!x.device || x.circuit !== c.name) continue;
      const k = x.device.toLowerCase(), w = flags.get(k);
      if (!w || SEV_RANK[x.severity] < SEV_RANK[w]) flags.set(k, x.severity);
    }
    const rows = c.devices
      .filter(d => matches(d.name, d.label, d.polarity, d.model, d.valueText, d.spec, d.pins.map(p => p.net)))
      .map(d => {
        const f = flags.get(d.key);
        return h('tr', {
          class: [f && f !== 'info' ? 'row-' + f : '', state.selected === 'dev:' + d.key ? 'selected' : ''].join(' ').trim() || null,
          dataset: { dev: d.key }, onclick: () => selectDevice(d),
        },
        h('td', { class: 'name' }, h('code', null, d.name)),
        h('td', null, typeCell(d)),
        h('td', null, d.pins.length
          ? d.pins.map(p => h('button', {
            type: 'button', class: 'chip', title: `Show net ${p.net}`,
            onclick: e => { e.stopPropagation(); goNet(p.net); },
          }, h('span', { class: 'pn' }, p.name), h('b', null, p.net)))
          : h('span', { class: 'muted' }, d.kind === 'coupling' ? 'no pins' : '—')),
        h('td', null, valueCell(d)),
        h('td', { class: 'num' }, d.line));
      });
    return table(['Name', 'Type', 'Pins', 'Model / value', 'Line'], rows, 'No devices.');
  }

  function selectDevice(d) {
    state.selected = 'dev:' + d.key;
    markSelected('dev', d.key);
    goLines([[d.line, d.endLine]]);
    renderWave();
  }

  function markSelected(kind, key) {
    for (const tr of view.querySelectorAll('tr.selected')) tr.classList.remove('selected');
    const tr = view.querySelector(`tr[data-${kind}="${CSS.escape(key)}"]`);
    if (tr) tr.classList.add('selected');
  }

  function flashRow(kind, key) {
    const tr = view.querySelector(`tr[data-${kind}="${CSS.escape(key)}"]`);
    if (!tr) return;
    tr.scrollIntoView({ block: 'nearest' });
    tr.classList.remove('flash');
    void tr.offsetWidth;
    tr.classList.add('flash');
  }

  function goDevice(name) {
    const c = current(), d = devIn(c, name);
    if (!d) return;
    state.tab = 'devices';
    state.filter = '';
    filterBox.value = '';
    state.selected = 'dev:' + d.key;
    renderCounts();
    renderView();
    flashRow('dev', d.key);
    goLines([[d.line, d.endLine]]);
  }

  function goNet(name) {
    const c = current(), n = c.nets[String(name).toLowerCase()];
    if (!n) return;
    state.tab = 'nets';
    state.filter = '';
    filterBox.value = '';
    renderCounts();
    renderView();
    selectNet(c, n);
    flashRow('net', n.key);
  }

  function setCircuit(key) {
    state.circuit = key;
    state.selected = null;
    circuitSel.value = key;
    state.filter = '';
    filterBox.value = '';
    if (state.tab === 'checks' || state.tab === 'library') state.tab = 'schematic';
    render();
    const c = current();
    if (!c.isTop) goLines([[c.line, c.endLine || c.line]]);
  }

  /* ----- Library ----- */
  function viewLibrary() {
    const ir = state.ir;
    const circuits = allCircuits();
    const users = new Map(), modelUsers = new Map();
    for (const c of circuits) {
      for (const d of c.devices) {
        if (d.kind === 'subckt' && d.subckt) {
          const k = d.subckt.toLowerCase();
          if (!users.has(k)) users.set(k, []);
          users.get(k).push(d.name);
        } else if (d.model) {
          const k = d.model.toLowerCase();
          if (!modelUsers.has(k)) modelUsers.set(k, []);
          modelUsers.get(k).push(d.name);
        }
      }
    }
    const lineCell = line => h('td', { class: 'num' }, line || '');
    const rowAt = (line, ...cells) => h('tr', { onclick: () => goLines([[line, line]]) }, ...cells);
    const sections = [];

    const subs = Object.values(ir.subckts).filter(s => matches(s.name, s.ports)).map(s => {
      const u = users.get(s.key) || [];
      return h('tr', { onclick: () => goLines([[s.line, s.endLine || s.line]]) },
        h('td', { class: 'name' }, h('code', null, s.name)),
        h('td', null, s.ports.map(p => h('span', { class: 'chip' }, p))),
        h('td', { class: 'num' }, s.encrypted ? h('span', { class: 'muted', title: 'The vendor encrypted this model; its inside cannot be shown' }, 'encrypted') : s.devices.length),
        h('td', null, u.length ? u.join(', ') : h('span', { class: 'muted' }, 'not used'),
          s.lib ? h('div', { class: 'muted' }, 'from ' + s.lib) : null,
          s.likeDevice ? h('div', { class: 'muted' }, 'drawn as ' + (s.likeDevice.polarity || s.likeDevice.kind)) : null),
        h('td', null, h('button', { type: 'button', class: 'linkbtn', onclick: e => { e.stopPropagation(); setCircuit(s.key); } }, 'Show inside')),
        lineCell(s.line));
    });
    sections.push(h('h3', null, 'Subcircuits'), table(['Name', 'Pins', 'Devices', 'Used by', '', 'Line'], subs, 'No subcircuits.'));

    const models = ownCircuits().flatMap(c => Object.values(c.models).map(m => [c, m]))
      .filter(([, m]) => matches(m.name, m.type)).map(([c, m]) => {
        const u = modelUsers.get(m.key) || [];
        return rowAt(m.line,
          h('td', { class: 'name' }, h('code', null, m.name)),
          h('td', null, m.type + (m.polarity ? ` · ${m.polarity}` : '')),
          h('td', null, u.length ? u.join(', ') : h('span', { class: 'muted' }, 'not used')),
          h('td', null, (c.isTop ? 'top level' : c.name) + (m.lib ? ` · ${m.lib}` : '')),
          lineCell(m.line));
      });
    sections.push(h('h3', null, 'Models'), table(['Name', 'Type', 'Used by', 'Defined in', 'Line'], models, 'No models.'));

    const params = ownParams()
      .filter(([, p]) => matches(p.name, p.expr)).map(([c, p]) => {
        const lit = P.parseNumber(p.expr);
        const v = lit ? null : P.evalExpr(String(p.expr).replace(/^\{|\}$/g, ''), name => {
          const q = c.params[name] || ir.params[name];
          return q ? P.parseNumber(q.expr) && P.parseNumber(q.expr).value : null;
        });
        return rowAt(p.line,
          h('td', { class: 'name' }, h('code', null, p.name)),
          h('td', null, h('code', null, p.expr), v != null ? h('span', { class: 'muted' }, ` = ${P.fmtEng(v)}`) : null),
          h('td', null, p.lib ? `${p.lib}` : c.isTop ? 'top level' : `${c.name} (default)`),
          lineCell(p.line));
      });
    sections.push(h('h3', null, 'Parameters'), table(['Name', 'Value', 'Scope', 'Line'], params, 'No parameters.'));

    const inc = ir.includes.filter(i => matches(i.path, i.file)).map(i => rowAt(i.line,
      h('td', null, h('code', null, (i.kind === 'lib' ? '.lib' : '.include') + (i.section ? ' … ' + i.section : ''))),
      h('td', null, h('code', null, i.path), i.from ? h('span', { class: 'muted' }, ` (from ${i.from})`) : null),
      h('td', null, i.file
        ? h('span', { class: 'lib-ok' }, `Loaded: ${i.subckts} subcircuit${i.subckts === 1 ? '' : 's'}, ${i.models} model${i.models === 1 ? '' : 's'} used`)
        : h('span', { class: 'lib-miss' }, 'Not loaded. ', h('button', { type: 'button', class: 'linkbtn', onclick: e => { e.stopPropagation(); libInput.click(); } }, 'Add the file…'))),
      lineCell(i.line)));
    sections.push(h('h3', null, 'Included files'), table(['Kind', 'Path', 'Status', 'Line'], inc, 'No included files.'));

    const libRows = [...state.libs.keys()].filter(n => matches(n)).map(n => h('tr', null,
      h('td', { class: 'name' }, h('code', null, n)),
      h('td', { class: 'num' }, Math.max(1, Math.round(state.libs.get(n).length / 1024)) + ' KB'),
      h('td', null, ir.includes.some(i => i.file === n) ? 'used by this netlist' : h('span', { class: 'muted' }, 'not included by this netlist')),
      h('td', null, h('button', { type: 'button', class: 'linkbtn', title: 'Remove this library file', onclick: () => removeLib(n) }, 'Remove'))));
    sections.push(h('h3', null, 'Library files added'),
      h('p', { class: 'muted lib-hint' }, 'Add the files your .include and .lib lines name; they are matched by file name. LTspice\'s own libraries (standard.bjt, standard.mos, standard.dio…) are in ',
        h('code', null, '%LOCALAPPDATA%\\LTspice\\lib\\cmp'), ' (older versions: ', h('code', null, 'Documents\\LTspiceXVII\\lib'), '). ',
        state.libsSaved ? 'Remembered in this browser.' : h('b', null, 'Too large to remember: add them again next time.')),
      table(['File', 'Size', '', ''], libRows, 'No library files added.'));

    const dirs = ir.directives.filter(d => matches(d.text)).map(d => rowAt(d.line,
      h('td', null, h('code', null, d.text)),
      lineCell(d.line)));
    sections.push(h('h3', null, 'Simulation commands'), table(['Command', 'Line'], dirs, 'No simulation commands.'));

    return h('div', { class: 'lib' }, sections);
  }

  /* ---------------- simulation results (M4) ---------------- */
  const Raw = window.NetVizRaw, Wave = window.NetVizWave, DEMO = window.NETVIZ_DEMO_RESULTS || {};
  const simbar = $('#simbar'), waveBox = $('#wave'), waveHandle = $('#waveHandle');
  const lastPoint = p => (p && p.points > 0 ? p.points - 1 : 0);
  // the moment shown first: the end of the first .step run (or of the whole result)
  const firstRunEnd = p => (p && p.runs && p.runs.length > 1 ? p.runs[0].end : lastPoint(p));

  // .step runs with names: from the LTspice .log if loaded, else from the netlist's .step lines, else "Run 1, 2, ..."
  function runList(plot) {
    const runs = (plot && plot.runs) || [];
    if (runs.length < 2) return { runs: runs.map(r => Object.assign({ label: '' }, r)), source: null };
    let names = state.stepLog && state.stepLog.length === runs.length ? state.stepLog : null, source = names ? 'log' : null;
    if (!names) { names = Raw.stepLabels(state.ir.directives, runs.length); source = names ? 'netlist' : null; }
    return { runs: runs.map((r, i) => Object.assign({ label: names ? names[i] : `Run ${i + 1}` }, r)), source };
  }
  function setRun(i) {
    const sim = state.sim, plot = simPlot();
    const rl = runList(plot).runs, r = rl[i];
    if (!r) return;
    let p = r.end;
    if (plot.hasScale) { // same moment in the other run
      const xv = plot.data[0][Math.min(sim.point, plot.points - 1)];
      let best = r.start;
      for (let k = r.start; k <= r.end; k++) if (Math.abs(plot.data[0][k] - xv) < Math.abs(plot.data[0][best] - xv)) best = k;
      p = best;
    } else p = r.start;
    sim.run = i;
    sim.point = p;
    render();
  }
  const simPlot = () => (state.sim && state.sim.plots ? state.sim.plots[state.sim.pi] : null);

  function loadResults(buf, name) {
    try {
      const res = Raw.parse(buf, name);
      let pi = res.plots.findIndex(p => p.type === 'tran');
      if (pi < 0) pi = 0;
      state.sim = { name, plots: res.plots, pi, point: firstRunEnd(res.plots[pi]), run: 0, allRuns: true, pinned: [], cache: new Map(), db: new Map() };
      state.stepLog = null; // names of .step runs come with this file's .log
    } catch (e) {
      console.error(e);
      state.sim = { name, error: `Could not read ${name}: ${e.message}` };
    }
    render();
  }
  function clearResults() { state.sim = null; render(); }

  // Which result variable belongs to which net/device of the shown circuit, plus the color scale (cached).
  function simInfo(c) {
    const plot = simPlot();
    if (!plot || !c) return null;
    const key = state.sim.pi + '|' + state.circuit + '|' + c.devices.length;
    let info = state.sim.cache.get(key);
    if (info) return info;
    const map = Raw.mapVariables(plot, c, state.ir);
    let lo = Infinity, hi = -Infinity;
    for (const vi of map.nets.values()) {
      for (let p = 0; p < plot.points; p++) {
        const v = plot.complex ? Raw.valueAt(plot, vi, p).db : plot.data[vi][p];
        if (isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      }
    }
    if (!isFinite(lo)) { lo = 0; hi = 0; }
    info = { map, lo, hi, maxAbs: Math.max(Math.abs(lo), Math.abs(hi)) || 1 };
    state.sim.cache.set(key, info);
    return info;
  }

  const cssv = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const rgbOf = hx => { const n = parseInt(String(hx).replace('#', ''), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
  const mixHex = (a, b, t) => { const A = rgbOf(a), B = rgbOf(b); return `rgb(${A.map((x, i) => Math.round(x + (B[i] - x) * t)).join(',')})`; };
  // Real results: diverging around 0 V (blue negative, gray zero, red positive). AC: one-hue ramp of dB.
  function colorFor(v, info, complex) {
    if (complex) {
      const t = info.hi > info.lo ? (v - info.lo) / (info.hi - info.lo) : 1;
      return mixHex(cssv('--seq-lo'), cssv('--seq-hi'), Math.min(1, Math.max(0, t)));
    }
    const t = Math.max(-1, Math.min(1, v / info.maxAbs));
    return t >= 0 ? mixHex(cssv('--ov-mid'), cssv('--ov-pos'), t) : mixHex(cssv('--ov-mid'), cssv('--ov-neg'), -t);
  }
  const valueText = (v, complex) => (complex ? v.toFixed(1) + ' dB' : P.fmtEng(v) + 'V');

  function overlayMap() {
    const c = current(), info = simInfo(c), plot = simPlot();
    if (!info) return null;
    const p = Math.min(state.sim.point, plot.points - 1);
    const m = new Map();
    for (const [key, vi] of info.map.nets) {
      const raw = Raw.valueAt(plot, vi, p);
      let v = plot.complex ? raw.db : raw;
      if (!plot.complex && Math.abs(v) < info.maxAbs * 1e-9) v = 0; // float noise around zero reads as 0
      // (a femtovolt next to a 10 V swing is just rounding)
      if (isFinite(v)) m.set(key, { v, color: colorFor(v, info, plot.complex), text: valueText(v, plot.complex) });
    }
    if (!plot.complex) for (const n of Object.values(c.nets)) if (n.ground && !m.has(n.key)) m.set(n.key, { v: 0, color: colorFor(0, info, false), text: '0V' });
    return m;
  }

  // MOSFET/BJT regions at the moment shown (idea 5): devKey -> region info with a title
  function modelVth(d, c) {
    const m = P.findModel(d.model, c, state.ir);
    const mm = m && /(?:^|[\s(,])(vto|vth0|vt0)\s*=\s*([^\s,)]+)/i.exec(m.text || '');
    return mm ? P.valueIn(mm[2], c, state.ir) : null;
  }
  function regionText(d, r) {
    const f = x => P.fmtEng(x) + 'V';
    if (d.kind === 'mosfet') {
      return `${d.name}: ${r.name} · ${r.pmos ? 'Vsg' : 'Vgs'} ${f(r.vgs)}, ${r.pmos ? 'Vsd' : 'Vds'} ${f(r.vds)}, Vth ${f(r.vth)}` +
        (r.assumed ? ' (assumed: no VTO in the model)' : '') + (r.swapped ? ' · drain and source swap roles here' : '');
    }
    return `${d.name}: ${r.name} · ${r.pnp ? 'Veb' : 'Vbe'} ${f(r.vbe)}, ${r.pnp ? 'Vec' : 'Vce'} ${f(r.vce)}`;
  }
  function regionMap() {
    const plot = simPlot(), c = current();
    if (!plot || plot.complex || !c || !Raw.region) return null;
    const ov = overlayMap();
    if (!ov) return null;
    const m = new Map();
    for (const d of c.devices) {
      if (d.kind !== 'mosfet' && d.kind !== 'bjt') continue;
      const v = {};
      for (const p of d.pins) { const o = ov.get(p.key); if (o) v[String(p.name).toUpperCase()] = o.v; }
      const r = Raw.region(d, v, d.kind === 'mosfet' ? modelVth(d, c) : null);
      if (r) m.set(d.key, Object.assign(r, { title: regionText(d, r) }));
    }
    return m;
  }

  function scaleInfo(plot) {
    if (!plot || !plot.hasScale) return { name: 'Operating point', unit: '' };
    if (plot.type === 'tran') return { name: 'Time', unit: 's' };
    if (plot.type === 'ac') return { name: 'Frequency', unit: 'Hz' };
    const v = plot.vars[0];
    return { name: v ? v.name : 'Sweep', unit: v && v.type === 'voltage' ? 'V' : v && v.type === 'current' ? 'A' : '' };
  }
  function pointText() {
    const plot = simPlot();
    if (!plot) return '';
    const s = scaleInfo(plot);
    if (!plot.hasScale) return s.name;
    return `${s.name} = ${P.fmtEng(plot.data[0][Math.min(state.sim.point, plot.points - 1)])}${s.unit}`;
  }
  function setPoint(i) {
    state.sim.point = i;
    const at = $('#simAt'), sl = $('#simSlider');
    if (at) at.textContent = pointText();
    if (sl && +sl.value !== i) sl.value = i;
    if (state.graph && state.graph.setOverlay) state.graph.setOverlay(overlayMap());
    if (state.graph && state.graph.setBadges) state.graph.setBadges(regionMap());
    if (state.tab === 'nets') renderView();
    if (state.wave) state.wave.setCursor(i);
    if (state.selected) renderCard(); // a net's value, a transistor's region at the new moment
  }

  function demoFor() {
    const s = SAMPLES.find(x => x.text === src.value);
    return s && DEMO[s.id] ? DEMO[s.id] : null;
  }

  function renderSimBar() {
    const sim = state.sim, demo = demoFor();
    if (!sim && !demo) { simbar.hidden = true; simbar.replaceChildren(); return; }
    simbar.hidden = false;
    if (!sim) {
      simbar.replaceChildren(h('span', { class: 'muted' }, 'This sample has demo simulation results.'),
        h('button', { type: 'button', onclick: () => loadResults(demo.make(), demo.name) }, 'Load demo results'));
      return;
    }
    if (sim.error) {
      simbar.replaceChildren(h('span', { class: 'sim-err' }, sim.error), h('button', { type: 'button', onclick: clearResults }, 'Dismiss'));
      return;
    }
    const plot = simPlot(), info = simInfo(current());
    const plotSel = sim.plots.length > 1
      ? h('select', {
        'aria-label': 'Which analysis to show',
        onchange: e => { sim.pi = +e.target.value; sim.run = 0; sim.zoom = null; sim.ab = null; sim.point = firstRunEnd(simPlot()); render(); },
      }, sim.plots.map((p, i) => h('option', { value: i, selected: i === sim.pi }, p.name || p.type)))
      : h('span', { class: 'muted' }, plot.name || plot.type);
    const RL = runList(plot), runs = RL.runs, cur = runs[Math.min(sim.run || 0, Math.max(0, runs.length - 1))];
    const runSel = runs.length > 1 ? h('label', {
      class: 'sim-run',
      title: RL.source === 'log' ? 'Run names from the .log file' : RL.source === 'netlist' ? 'Run names from the .step lines of the netlist'
        : 'Add the .log file LTspice wrote next to the .raw to name the runs',
    }, 'Run ', h('select', { 'aria-label': '.step run shown on the circuit', onchange: e => setRun(+e.target.value) },
      runs.map((r, i) => h('option', { value: i, selected: i === sim.run }, `${i + 1}: ${r.label}`))),
    h('input', { type: 'checkbox', checked: sim.allRuns, title: 'Draw every run in the waveforms', onchange: e => { sim.allRuns = e.target.checked; renderWave(); } }), ' all in chart') : null;
    const slider = plot.hasScale && plot.points > 1 && cur && cur.end > cur.start
      ? h('input', { type: 'range', id: 'simSlider', min: cur.start, max: cur.end, value: Math.min(Math.max(sim.point, cur.start), cur.end), 'aria-label': 'Moment shown on the circuit', oninput: e => setPoint(+e.target.value) })
      : null;
    let legend = null;
    if (info && info.map.nets.size) {
      legend = plot.complex
        ? h('span', { class: 'sim-legend', title: 'Net color: magnitude in dB' }, h('span', null, info.lo.toFixed(0) + ' dB'),
          h('span', { class: 'sim-ramp', style: `background:linear-gradient(90deg, ${cssv('--seq-lo')}, ${cssv('--seq-hi')})` }), h('span', null, info.hi.toFixed(0) + ' dB'))
        : h('span', { class: 'sim-legend', title: 'Net color: voltage (blue negative, gray 0 V, red positive)' },
          h('span', null, '−' + P.fmtEng(info.maxAbs) + 'V'),
          h('span', { class: 'sim-ramp', style: `background:linear-gradient(90deg, ${cssv('--ov-neg')}, ${cssv('--ov-mid')}, ${cssv('--ov-pos')})` }),
          h('span', null, '+' + P.fmtEng(info.maxAbs) + 'V'));
    }
    const from = sourceName(plot);
    const fromText = from ? ` These results are from ${from}; load that netlist.` : ' Load the netlist these results came from.';
    let none = null;
    if (info && !info.map.nets.size) {
      none = h('span', { class: 'sim-err' }, current().isTop ? 'No net in these results matches this netlist.' + fromText : 'No results for the inside of this subcircuit.');
    } else if (info && current().isTop && info.map.total >= 2 && info.map.nets.size < info.map.total / 2) {
      none = h('span', { class: 'sim-err' }, `Only ${info.map.nets.size} of ${info.map.total} nets in these results are in this netlist.` + fromText);
    }
    const varSel = plot.hasScale && plot.points > 1
      ? h('select', {
        'aria-label': 'Plot a signal from the results',
        onchange: e => { if (e.target.value !== '') pinVar(+e.target.value); e.target.value = ''; },
      }, [h('option', { value: '' }, 'Plot a signal…'), ...plot.vars.slice(1).map((v, k) => h('option', { value: k + 1 }, v.name))])
      : null;
    const exprBox = plot.hasScale && plot.points > 1 && window.NetVizExpr ? h('span', { class: 'sim-exprwrap' },
      h('input', {
        type: 'text', class: 'sim-expr', id: 'simExpr', spellcheck: 'false', 'aria-label': 'Add an expression trace',
        placeholder: 'Expression: V(out)-V(in)', title: EXPR_HELP,
        onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); if (addExpr(e.target.value)) e.target.value = ''; } },
        oninput: e => { e.target.classList.remove('bad'); const er = $('#simExprErr'); if (er) er.textContent = ''; },
      }),
      h('button', { type: 'button', title: 'Plot the expression as a trace (not saved: it lasts until the results are cleared)', onclick: () => { const i = $('#simExpr'); if (addExpr(i.value)) i.value = ''; } }, 'Add'),
      h('span', { class: 'sim-err', id: 'simExprErr', role: 'status' })) : null;
    simbar.replaceChildren(...[
      h('span', { class: 'sim-file', title: sim.name }, sim.name), plotSel, runSel, slider,
      h('span', { class: 'sim-at', id: 'simAt' }, pointText()), legend, varSel, exprBox, none,
      h('button', { type: 'button', title: 'Remove the results', onclick: clearResults }, 'Clear')].filter(Boolean));
  }

  // The netlist file named in the results (LTspice writes its path as the title), e.g. "regulator.net".
  function sourceName(plot) {
    const t = String((plot && plot.title) || '').trim();
    const m = /([^\\/]+\.(?:net|cir|sp|spi|spice|asc))$/i.exec(t);
    return m ? m[1] : null;
  }

  const SERIES = () => [1, 2, 3, 4, 5, 6, 7, 8].map(i => cssv('--series-' + i));
  function pinKey(key) {
    const sim = state.sim;
    if (sim.pinned.some(p => p.key === key) || sim.pinned.length >= 8) return; // eight colors at most
    const colors = SERIES();
    sim.pinned.push({ key, color: colors.find(x => !sim.pinned.some(p => p.color === x)) || colors[0] });
    renderWave();
  }
  // A signal picked from the results list: use the net/device key when the netlist has it.
  function pinVar(vi) {
    const info = simInfo(current());
    let key = 'var:' + vi;
    if (info) {
      for (const [k, i] of info.map.nets) if (i === vi) key = 'net:' + k;
      for (const [k, i] of info.map.devices) if (i === vi) key = 'dev:' + k;
    }
    pinKey(key);
  }
  /* ----- expression traces (D50): math on the results, kept only until the results are cleared ----- */
  const EXPR_HELP = 'Math on the traces, plotted as a new trace. Signals: V(net), V(a,b), I(R1), Ic(Q1), Id(M1), or a trace name from the file (v1#branch); time.\n' +
    'Operators: + − * / ^ and brackets. Functions: abs, sqrt, exp, ln, log10, sin, cos, tan, atan, sgn, min(a,b), max(a,b), ' +
    'db, mag, re, im, ph (phase), ddt (derivative), idt (integral).\nExamples: V(out)-V(in) · V(out)*I(R1) · db(V(out)/V(in)) · idt(I(C1)).\nNot saved: it lasts until the results are cleared.';
  // the arrays an expression's V(...) / I(...) / name stands for
  function exprSignal(plot, kind, args, text) {
    const c = current(), info = simInfo(c);
    const grab = vi => ({ re: plot.complex ? plot.re[vi] : plot.data[vi], im: plot.complex ? plot.im[vi] : null });
    const byName = name => plot.vars.findIndex((v, i) => i > 0 && v.name.toLowerCase() === String(name).toLowerCase());
    const zeros = () => ({ re: new Float64Array(plot.points), im: plot.complex ? new Float64Array(plot.points) : null });
    if (kind === 'v') {
      const one = name => {
        const k = name.toLowerCase(), net = c.nets[k];
        if ((net && net.ground) || k === '0') return zeros();
        let vi = info ? info.map.nets.get(k) : null;
        if (vi == null || vi < 0) vi = byName(`V(${name})`);
        if (vi < 0) vi = byName(name);
        if (vi < 0) throw new Error(`These results have no voltage for net ${name}`);
        return grab(vi);
      };
      const a = one(args[0]);
      if (args.length === 1) return Object.assign(a, { unit: 'V' });
      const b = one(args[1]), n = plot.points, re = new Float64Array(n), im = a.im ? new Float64Array(n) : null;
      for (let i = 0; i < n; i++) { re[i] = a.re[i] - b.re[i]; if (im) im[i] = a.im[i] - b.im[i]; }
      return { re, im, unit: 'V' };
    }
    let vi = -1;
    if (kind === 'i') {
      const k = args[0].toLowerCase(), m = info ? info.map.devices.get(k) : null;
      vi = m != null ? m : byName(`I(${args[0]})`);
      if (vi < 0) vi = byName(`${args[0]}#branch`);
      if (vi < 0) throw new Error(`These results have no current for ${args[0]}`);
      return Object.assign(grab(vi), { unit: 'A' });
    }
    vi = byName(text);
    if (vi < 0) throw new Error(kind === 'raw' ? `"${text}" is not a trace in these results (or an unknown name)` : `These results have no ${text}`);
    const t = String(plot.vars[vi].type || '').toLowerCase();
    return Object.assign(grab(vi), { unit: kind === 'ipin' || /current/.test(t) ? 'A' : /voltage/.test(t) ? 'V' : '' });
  }
  // value of an expression for the analysis shown (cached); AC results that stay complex are shown in dB
  function exprTrace(id) {
    const sim = state.sim, plot = simPlot(), def = sim && sim.exprs && sim.exprs.get(id);
    if (!def || !plot) return null;
    const ck = id + '|' + sim.pi + '|' + state.circuit;
    let r = sim.exprCache.get(ck);
    if (!r) {
      try {
        const v = NetVizExpr.evaluate(def.ast, { n: plot.points, x: plot.data[0], runs: plot.runs, complex: plot.complex, signal: (k, a, t) => exprSignal(plot, k, a, t) });
        r = v.im ? { y: v.re.map((re, i) => 20 * Math.log10(Math.max(Math.hypot(re, v.im[i]), 1e-30))), unit: 'dB' } : { y: v.re, unit: v.unit };
      } catch (e) { r = { error: e.message }; }
      sim.exprCache.set(ck, r);
    }
    return r.error ? null : Object.assign({ text: def.text }, r);
  }
  function addExpr(text) {
    const sim = state.sim, plot = simPlot(), er = $('#simExprErr'), box = $('#simExpr');
    const fail = msg => { if (er) er.textContent = msg; if (box) box.classList.add('bad'); return false; };
    if (!sim || !plot) return false;
    if (sim.pinned.length >= 8) return fail('At most 8 traces: remove one first.');
    let ast;
    try {
      ast = NetVizExpr.compile(text);
      NetVizExpr.evaluate(ast, { n: plot.points, x: plot.data[0], runs: plot.runs, complex: plot.complex, signal: (k, a, t) => exprSignal(plot, k, a, t) });
    } catch (e) { return fail(e.message); }
    if (!sim.exprs) { sim.exprs = new Map(); sim.exprCache = new Map(); sim.exprSeq = 0; }
    const id = ++sim.exprSeq;
    sim.exprs.set(id, { text: String(text).trim(), ast });
    if (er) er.textContent = '';
    pinKey('expr:' + id);
    return true;
  }

  function traceFor(w, plot, info, c) {
    const i = w.key.indexOf(':'), type = w.key.slice(0, i), key = w.key.slice(i + 1);
    if (type === 'expr') {
      const r = exprTrace(+key);
      return r ? { key: w.key, label: r.text, y: r.y, unit: r.unit, color: w.color, pinned: true } : null;
    }
    const vi = type === 'var' ? +key : !info ? null : type === 'net' ? info.map.nets.get(key) : info.map.devices.get(key);
    if (vi == null || !plot.vars[vi]) return null;
    let y = plot.data[vi];
    if (plot.complex) {
      y = state.sim.db.get(vi);
      if (!y) {
        y = new Float64Array(plot.points);
        for (let p = 0; p < plot.points; p++) y[p] = Raw.valueAt(plot, vi, p).db;
        state.sim.db.set(vi, y);
      }
    }
    const vname = plot.vars[vi].name, vtype = String(plot.vars[vi].type || '').toLowerCase();
    const label = type === 'net' ? (c.nets[key] ? c.nets[key].name : key) : vname;
    const unit = plot.complex ? 'dB' : type === 'net' ? 'V' : type === 'dev' ? 'A'
      : /voltage/.test(vtype) || /^v\(/i.test(vname) ? 'V' : /current/.test(vtype) || /^i\w?\(/i.test(vname) ? 'A' : '';
    return { key: w.key, label, y, unit, color: w.color, pinned: !w.temp };
  }

  // a message instead of a chart (with a way back when the panel fills the window)
  function waveEmpty(text) {
    waveBox.replaceChildren(h('div', { class: 'wv-empty' }, text,
      state.waveMax ? h('button', { type: 'button', class: 'wv-btn wv-max', onclick: () => setWaveMax(false) }, 'Restore') : null));
  }

  function renderWave() {
    if (state.wave) { state.wave.destroy(); state.wave = null; }
    const sim = state.sim, plot = simPlot(), ideal = idealSource();
    if (!Wave || ((!sim || !plot) && !ideal)) {
      waveBox.hidden = true; waveHandle.hidden = true; waveBox.replaceChildren();
      if (state.waveMax) { state.waveMax = false; document.body.classList.remove('wave-max'); }
      return;
    }
    waveBox.hidden = false; waveHandle.hidden = false;
    // an ideal source waveform without transient results: drawn alone over the .tran range
    if (ideal && (!plot || plot.type !== 'tran' || plot.points < 2)) { mountIdeal(ideal); return; }
    const c = current(), info = simInfo(c);
    if (!plot.hasScale || plot.points < 2) {
      waveEmpty(plot.points > 1
        ? 'This is an operating point for each .step run: one value per net, shown on the circuit. Pick the run in the results bar.'
        : 'This analysis has one value per net, shown on the circuit. Pick a transient, AC or DC sweep result to see waveforms.');
      return;
    }
    const colors = SERIES();
    const used = new Set(sim.pinned.map(p => p.color));
    const wanted = sim.pinned.slice();
    const sel = state.selected;
    if (sel && !wanted.some(w => w.key === sel)) wanted.push({ key: sel, temp: true, color: colors.find(x => !used.has(x)) || colors[0] });
    const traces = wanted.map(w => traceFor(w, plot, info, c)).filter(Boolean);
    if (ideal) { // next to the simulated traces, on their time points
      traces.push({ key: 'ideal:' + ideal.d.key, label: ideal.d.name + ' (ideal)', y: Float64Array.from(plot.data[0], t => ideal.s.at(t)),
        unit: ideal.unit, color: colors.find(x => !traces.some(t => t.color === x)) || colors[0], pinned: true });
    }
    if (!traces.length) {
      const what = sel ? (sel.startsWith('net:') ? `net ${sel.slice(4)}` : `device ${sel.slice(4)}`) : null;
      waveEmpty(what && !(sel.startsWith('net:') && c.nets[sel.slice(4)] && c.nets[sel.slice(4)].ground)
        ? `These results have no waveform for ${what}.`
        : state.waveMax ? 'Pick a signal with "Plot a signal…" in the results bar, or go back to click a net or a device.' : 'Click a net or a device to see its waveform here.');
      return;
    }
    const s = scaleInfo(plot);
    state.wave = Wave.mount(waveBox, {
      x: plot.data[0], xUnit: s.unit, xName: s.name, logX: plot.type === 'ac', traces, cursor: sim.point,
      runs: runList(plot).runs, run: sim.run || 0, allRuns: sim.allRuns !== false, runColors: colors,
      csvName: (sim.name || 'results').replace(/\.raw$/i, ''),
      xRange: sim.zoom || null, onZoom: r => { sim.zoom = r; }, // the zoom stays while selecting other nets
      maximized: state.waveMax, onMaximize: on => setWaveMax(on, true),
      ...waveTools(sim),
      onCursor: i => setPoint(i),
      onPin: pinKey,
      onRemove: key => {
        if (key.startsWith('ideal:')) { state.ideal = null; renderCard(); } else sim.pinned = sim.pinned.filter(p => p.key !== key);
        renderWave();
      },
    });
  }
  function mountIdeal(ideal) {
    const { d, s, unit } = ideal;
    const t1 = P.tranStop(state.ir.directives) || s.tEnd;
    const x = idealTimes(s, t1);
    state.wave = Wave.mount(waveBox, {
      x, xUnit: 's', xName: 'Time', cursor: null, csvName: d.name + '_ideal',
      traces: [{ key: 'ideal:' + d.key, label: d.name + ' (ideal)', y: Float64Array.from(x, t => s.at(t)), unit, color: SERIES()[0], pinned: true }],
      xRange: state.idealZoom || null, onZoom: r => { state.idealZoom = r; },
      maximized: state.waveMax, onMaximize: on => setWaveMax(on, true),
      ...waveTools(state, 'idealAB'),
      onRemove: () => { state.ideal = null; renderWave(); renderCard(); },
    });
  }
  // cursors A/B (positions kept in holder[field] while the panel is redrawn) and measurements (choice remembered)
  function waveTools(holder, field = 'ab') {
    const p = holder[field];
    return {
      cursors: { on: state.cursorsOn, a: p ? p.a : null, b: p ? p.b : null },
      onCursors: c => { state.cursorsOn = c.on; holder[field] = c.a != null ? { a: c.a, b: c.b } : null; },
      measureOn: state.measureOn, measures: state.measures,
      onMeasure: m => { state.measureOn = m.on; state.measures = m.list; savePrefs(); },
    };
  }

  /* ----- waveform panel size: drag the handle above it (height remembered), or fill the window ----- */
  const WAVE_MIN = 110, VIEW_MIN = 90;
  if (state.waveH) waveBox.style.height = state.waveH + 'px';
  function setWaveHeight(px, save) {
    const room = view.offsetHeight + waveBox.offsetHeight; // what the drawing and the waveforms share
    const hgt = Math.round(Math.max(WAVE_MIN, Math.min(px, room - VIEW_MIN)));
    waveBox.style.height = hgt + 'px';
    if (save) { state.waveH = hgt; savePrefs(); }
  }
  function resetWaveHeight() { waveBox.style.height = ''; state.waveH = 0; savePrefs(); }
  waveHandle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    const y0 = e.clientY, h0 = waveBox.offsetHeight;
    waveHandle.setPointerCapture(e.pointerId);
    waveHandle.classList.add('dragging');
    const move = ev => setWaveHeight(h0 + (y0 - ev.clientY), false);
    const up = () => {
      waveHandle.removeEventListener('pointermove', move);
      waveHandle.removeEventListener('pointerup', up);
      waveHandle.removeEventListener('pointercancel', up);
      waveHandle.classList.remove('dragging');
      setWaveHeight(waveBox.offsetHeight, true);
    };
    waveHandle.addEventListener('pointermove', move);
    waveHandle.addEventListener('pointerup', up);
    waveHandle.addEventListener('pointercancel', up);
  });
  waveHandle.addEventListener('dblclick', resetWaveHeight);
  waveHandle.addEventListener('keydown', e => {
    const step = e.shiftKey ? 60 : 20;
    if (e.key === 'ArrowUp') setWaveHeight(waveBox.offsetHeight + step, true);
    else if (e.key === 'ArrowDown') setWaveHeight(waveBox.offsetHeight - step, true);
    else if (e.key === 'Enter') resetWaveHeight();
    else return;
    e.preventDefault();
  });
  // Maximize: the waveforms take the whole window below the results bar (the schematic keeps its size, hidden)
  function setWaveMax(on, focus) {
    state.waveMax = !!on;
    document.body.classList.toggle('wave-max', state.waveMax);
    renderWave();
    if (focus) { const b = waveBox.querySelector('.wv-max'); if (b) b.focus(); }
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && state.waveMax && !e.defaultPrevented) { e.preventDefault(); setWaveMax(false); }
  });

  /* ---------------- input ---------------- */

  function setText(text) {
    src.focus();
    src.select();
    // insertText keeps Ctrl+Z working; fall back to a plain assignment.
    if (!document.execCommand || !document.execCommand('insertText', false, text)) src.value = text;
    src.setSelectionRange(0, 0);
    src.scrollTop = 0;
    run();
  }

  function decode(buf) {
    const b = new Uint8Array(buf);
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
    if (b.length > 3 && b[1] === 0 && b[3] === 0) return new TextDecoder('utf-16le').decode(b); // LTspice writes UTF-16 without a BOM
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (e) { return new TextDecoder('windows-1252').decode(b); }
  }

  const LIB_EXT = /\.(lib|inc|mod|sub|bjt|mos|dio|jft|cmp|ind|cap|res|bead|model|mdl|subckt)$/i;
  async function addLibs(files) {
    let n = 0;
    for (const f of files) {
      if (/\.raw$/i.test(f.name)) continue;
      state.libs.set(f.name, decode(await f.arrayBuffer()));
      n++;
    }
    if (!n) return;
    saveLibs();
    renderLibCount();
    run();
  }
  function removeLib(name) {
    state.libs.delete(name);
    saveLibs();
    renderLibCount();
    run();
  }
  function renderLibCount() {
    const el = $('#cLibs');
    if (el) el.textContent = state.libs.size ? String(state.libs.size) : '';
  }

  // Several files at once, or files that look like libraries, are added as libraries; one netlist replaces the text.
  async function openFiles(list) {
    const files = [...list];
    if (!files.length) return;
    const raws = files.filter(f => /\.raw$/i.test(f.name));
    // prefer the main results over LTspice's operating-point file (name.op.raw)
    raws.sort((a, b) => /\.op\.raw$/i.test(a.name) - /\.op\.raw$/i.test(b.name));
    if (raws.length) loadResults(await raws[0].arrayBuffer(), raws[0].name);
    // an LTspice .log names the .step runs
    const logs = files.filter(f => /\.log$/i.test(f.name));
    if (logs.length) {
      const names = Raw.logStepLabels(decode(await logs[0].arrayBuffer()));
      state.stepLog = names.length ? names : null;
      render();
    }
    const rest = files.filter(f => !/\.(raw|log)$/i.test(f.name));
    if (!rest.length) return;
    const nets = rest.filter(f => !LIB_EXT.test(f.name));
    if (nets.length === 1) await openFile(nets[0]);
    await addLibs(nets.length === 1 ? rest.filter(f => f !== nets[0]) : rest);
  }

  async function openFile(file) {
    if (!file) return;
    if (/\.raw$/i.test(file.name)) { loadResults(await file.arrayBuffer(), file.name); return; }
    const text = decode(await file.arrayBuffer());
    $('#fileName').textContent = file.name;
    sampleSel.value = '';
    setText(text);
  }

  let timer = 0;
  src.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 200); });
  src.addEventListener('scroll', syncScroll);
  gutter.addEventListener('click', e => {
    const line = +(e.target.dataset && e.target.dataset.line);
    if (!line) return;
    state.tab = 'checks';
    renderCounts();
    renderView();
    goLines([[line, line]]);
    const li = view.querySelector(`li[data-line="${line}"]`);
    if (li) { li.scrollIntoView({ block: 'nearest' }); li.classList.add('flash'); }
  });
  for (const b of document.querySelectorAll('.tabs button')) {
    b.addEventListener('click', () => { state.tab = b.dataset.tab; renderCounts(); renderView(); });
  }
  circuitSel.addEventListener('change', () => setCircuit(circuitSel.value));
  filterBox.addEventListener('input', () => {
    state.filter = filterBox.value.trim().toLowerCase();
    state.search.index = -1;
    if (isCanvasTab() && state.graph) state.graph.setFilter(canvasFilter());
    else renderView();
    renderSearch(true);
  });
  filterBox.addEventListener('keydown', e => {
    if (!isCanvasTab()) return;
    if (e.key === 'Enter') { e.preventDefault(); stepResult(e.shiftKey ? -1 : 1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); stepResult(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); stepResult(-1); }
    else if (e.key === 'Escape') { searchList.hidden = true; }
  });
  filterBox.addEventListener('focus', () => renderSearch(true));
  filterBox.addEventListener('blur', () => setTimeout(() => { searchList.hidden = true; }, 200));
  src.addEventListener('click', e => { if ((e.ctrlKey || e.metaKey) && goToDefinition()) return; caretSync(); });
  src.addEventListener('keydown', e => { if (e.key === 'F12' && goToDefinition()) e.preventDefault(); });
  src.addEventListener('keyup', e => {
    if (/^(Arrow|Page|Home|End)/.test(e.key)) caretSync();
  });
  titleChk.addEventListener('change', run);
  dialectSel.addEventListener('change', run);
  $('#openBtn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => { openFile(fileInput.files[0]); fileInput.value = ''; });
  sampleSel.append(...SAMPLES.map(s => h('option', { value: s.id }, s.name)));
  sampleSel.addEventListener('change', () => {
    const s = SAMPLES.find(x => x.id === sampleSel.value);
    if (!s) return;
    $('#fileName').textContent = 'sample: ' + s.name;
    setText(s.text);
  });
  editor.addEventListener('dragover', e => { e.preventDefault(); editor.classList.add('drag'); });
  editor.addEventListener('dragleave', () => editor.classList.remove('drag'));
  editor.addEventListener('drop', e => {
    e.preventDefault();
    e.stopPropagation();
    editor.classList.remove('drag');
    if (e.dataTransfer.files.length) openFiles(e.dataTransfer.files);
  });
  // a .raw, library files or a netlist dropped anywhere else on the page
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', e => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files.length) openFiles(e.dataTransfer.files);
  });
  const libInput = $('#libInput');
  $('#libBtn').addEventListener('click', () => libInput.click());
  libInput.addEventListener('change', () => { addLibs([...libInput.files]); libInput.value = ''; });
  renderLibCount();
  $('#rawBtn').addEventListener('click', () => $('#rawInput').click());
  $('#rawInput').addEventListener('change', e => { openFiles(e.target.files); e.target.value = ''; });

  /* ---------------- persistence ---------------- */

  function save() {
    try {
      localStorage.setItem('netviz.src', src.value);
      localStorage.setItem('netviz.opts', JSON.stringify({ title: titleChk.checked, dialect: dialectSel.value }));
    } catch (e) { /* storage may be unavailable */ }
  }

  function restore() {
    try {
      const opts = JSON.parse(localStorage.getItem('netviz.opts') || 'null');
      if (opts) { titleChk.checked = !!opts.title; dialectSel.value = opts.dialect || 'auto'; }
      const saved = localStorage.getItem('netviz.src');
      if (saved != null && saved.trim()) return saved;
    } catch (e) { /* ignore */ }
    const first = SAMPLES.find(s => s.id === 'opamp') || SAMPLES[0];
    if (first) $('#fileName').textContent = 'sample: ' + first.name;
    return first ? first.text : '';
  }

  src.value = restore();
  run();
  window.NetVizApp = { state, run, goLines, setCircuit }; // for debugging
})();
