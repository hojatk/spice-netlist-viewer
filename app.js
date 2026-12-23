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
      localStorage.setItem('netviz.view', JSON.stringify({ symbols: state.symbols, waveH: state.waveH, edW: state.edW, edH: state.edH, waveW: state.waveW, layout: state.layout, dragSelect: state.dragSelect, colors: state.colors, simUse: state.simUse, measureOn: state.measureOn, measures: state.measures }));
    } catch (e) { /* storage may be unavailable */ }
  }

  // library files the netlist includes (name -> text), kept in localStorage when small enough
  const LIB_MAX = 4e6;
  function loadLibs() {
    try { return new Map(JSON.parse(localStorage.getItem('netviz.libs') || '[]')); } catch (e) { return new Map(); }
  }
  function loadEdited() {
    try { return new Set(JSON.parse(localStorage.getItem('netviz.libsEdited') || '[]')); } catch (e) { return new Set(); }
  }
  function saveLibs() {
    try { localStorage.setItem('netviz.libsEdited', JSON.stringify([...state.libsEdited])); } catch (e) { /* ignore */ }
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
    waveH: loadPref('waveH', 0), waveMax: false, edW: loadPref('edW', 0), edH: loadPref('edH', 0), waveW: loadPref('waveW', 0), layout: loadPref('layout', 'below'), dragSelect: loadPref('dragSelect', false), colors: loadPref('colors', true), // netlist pane width in px (0: default) // waveform panel height in px (0: default), whole window
    ideal: null, idealZoom: null, idealAB: null, // {circuit, key}: a source's ideal waveform shown in the waveform panel
    cursorsOn: false, measureOn: loadPref('measureOn', false), measures: loadPref('measures', null), // waveform cursors and measurements
    simUse: loadPref('simUse', 'auto'), simRun: null, simBusy: null, // simulating through the local helper (D53)
    srcDir: (() => { try { return localStorage.getItem('netviz.srcDir') || ''; } catch (e) { return ''; } })(), // folder of the netlist, for relative .include paths (D55)
    srcPath: '', fileName: '', savedHash: '', // the file Save writes to, its name, and the text as last saved (hash) (D58)
    srcStamp: '', diskStamps: new Map(), // which version of the netlist file and of each included file is shown (D69)
    docTabs: [], docTab: '', doc: '', // tabs over the netlist: 'c:<subcircuit>' or 'f:<file>', '' is the netlist; doc: the included file in view, '' the netlist (D76)
    incSaved: new Map(), // lower-case name -> the text of an included file as it is on disk: another text in diskLibs is an unsaved change (D77)
    libsEdited: loadEdited(), // added library files changed here: the simulator then uses them instead of the files on disk
    lost: null, // the subcircuit that was shown until its .subckt line became unreadable while typing
    diskLibs: new Map(), diskPaths: new Map(), incMissing: [], // included files the helper read from disk (D59), not kept between visits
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
  // where a device, subcircuit, model or parameter is written: [first line, last line, included file ('' = the netlist)]
  const rangeOf = x => {
    const file = x.file || x.lib || '';
    return file && x.fileLine ? [x.fileLine, x.fileEnd || x.fileLine, file] : [x.line, x.endLine || x.line, ''];
  };
  function rangesFor(c, s) {
    if (!s) return [];
    if (s.type === 'dev') return c.devices.filter(d => d.key === s.key).map(rangeOf);
    const n = c.nets[s.key];
    if (!n) return [];
    const r = n.conns.map(x => c.devices[x.dev]).filter(Boolean).map(rangeOf);
    if (n.port && !c.isTop) { const h0 = rangeOf(c); r.unshift([h0[0], h0[0], h0[2]]); }
    return r;
  }

  /* ---------------- parse + lint ---------------- */

  // library files: the ones added on the page, plus the ones the helper read from disk (D59); added ones win
  function allLibs() {
    if (!state.diskLibs.size) return state.libs;
    const m = new Map(state.diskLibs);
    for (const [k, v] of state.libs) m.set(k, v);
    return m;
  }
  function run() {
    try {
      state.ir = P.parse(src.value, { firstLineTitle: titleChk.checked, dialect: dialectSel.value, libs: allLibs() });
      state.diags = Lint.lint(state.ir);
    } catch (e) {
      console.error(e);
      state.ir = P.parse('', {});
      state.diags = [{ severity: 'error', rule: 'crash', message: 'The parser stopped with an error: ' + e.message, line: 0, circuit: TOP }];
    }
    // typing in a .subckt line can make the subcircuit unknown for a moment: show it again when it is back
    if (state.lost && state.circuit === TOP && circuitOf(state.lost.circuit)) {
      const { circuit, tab, auto } = state.lost;
      state.circuit = circuit;
      state.docTab = tab;
      if (auto) state.docTabs = state.docTabs.filter(t => t !== auto);
      state.lost = null;
    } else if (!circuitOf(state.circuit)) { state.lost = { circuit: state.circuit, tab: state.docTab }; state.circuit = TOP; }
    const tabsBefore = state.docTabs.slice();
    syncDoc();
    if (state.lost && !state.lost.auto && state.docTab && !tabsBefore.includes(state.docTab)) state.lost.auto = state.docTab;
    state.bands = [];
    if (!selExists(current())) state.selected = null;
    refreshSyntax(); // before the rest: the box's own text is invisible
    render();
    renderFileName(); // unsaved changes marker
    save();
    loadIncludes();
  }

  // .include / .lib files not added on the page: the helper reads them from the netlist's folder (D59)
  const incTried = new Set();
  let incBusy = false;
  function loadIncludes() {
    if (incBusy || !state.srcDir || !simStatus || !state.ir) return;
    const want = [...new Set(state.ir.includes.filter(e => !e.file && e.path).map(e => e.path))]
      .filter(p => !incTried.has(state.srcDir + '|' + p));
    if (!want.length) return;
    want.forEach(p => incTried.add(state.srcDir + '|' + p));
    incBusy = true;
    Sim.api('includes', { dir: state.srcDir, paths: want }).then(r => {
      let added = 0;
      for (const [name, f] of Object.entries((r && r.files) || {})) {
        if (!state.diskLibs.has(name)) { state.diskLibs.set(name, diskText(f.text)); state.incSaved.set(name.toLowerCase(), state.diskLibs.get(name)); state.diskPaths.set(name.toLowerCase(), f.path); state.diskStamps.set(f.path, f.stamp || ''); added++; }
      }
      state.incMissing = (r && r.missing) || [];
      if (added) run();
    }).catch(() => {}).finally(() => { incBusy = false; });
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
    renderDocTabs();
    renderSimBar();
    renderCircuitSel();
    renderCounts();
    renderGutter();
    renderBands();
    renderView();
    renderWave();
    renderSimBtn(); // "Follow the netlist" picks the simulator from the dialect
  }

  function renderSummary() {
    const ir = state.ir, c = ir.top;
    const fact = (n, word) => h('span', null, h('b', null, n), ' ', word + (n === 1 ? '' : 's'));
    const hint = ir.dialectHints.length ? 'Detected from: ' + ir.dialectHints.join(', ') : 'No dialect-specific syntax found';
    // one line at the bottom of the window (D66)
    $('#summary').replaceChildren(
      h('span', { class: 'title', title: ir.title || '' }, ir.title || h('span', { class: 'muted' }, 'No title')),
      h('span', { class: 'pill', title: (ir.dialectSource === 'auto' ? hint : 'Chosen in View ▸ Dialect') + '\nView ▸ Dialect changes it' },
        (ir.dialect === 'ltspice' ? 'LTspice' : 'ngspice') + (ir.dialectSource === 'auto' ? ' (detected)' : '')),
      h('span', { class: 'facts', title: 'Counted at the top level' },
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
    const sr = state.simRun, co = $('#cOut');
    const ne = sr ? sr.problems.filter(p => p.severity === 'error').length : 0, nw = sr ? sr.problems.filter(p => p.severity === 'warning').length : 0;
    co.textContent = sr ? (ne + nw || (sr.failed ? '!' : '')) : '';
    co.className = 'count' + (ne || (sr && sr.failed) ? ' c-error' : nw ? ' c-warning' : '');
    $('#outTab').hidden = !sr && !state.simBusy;
    for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === state.tab));
    fitTabs();
  }

  // tabs that do not fit go into a "»" menu at the end of the row (D66); the open tab always stays visible
  const tabsEl = $('.tabs');
  const tabMore = h('button', { type: 'button', class: 'tab-more', hidden: true, title: 'More tabs', 'aria-label': 'More tabs', 'aria-haspopup': 'menu' }, '»');
  tabsEl.after(tabMore);
  const tabLabel = b => b.childNodes[0].textContent + (b.querySelector('.count') && b.querySelector('.count').textContent ? ` (${b.querySelector('.count').textContent})` : '');
  tabMore.addEventListener('click', () => NVMenu.dropdown(tabMore,
    [...tabsEl.querySelectorAll('button.over')].filter(b => !b.hidden).map(b => ({ label: tabLabel(b), action: () => b.click() }))));
  function fitTabs() {
    const tabs = [...tabsEl.querySelectorAll('button[data-tab]')];
    for (const b of tabs) b.classList.remove('over');
    tabMore.hidden = true;
    if (tabsEl.scrollWidth <= tabsEl.clientWidth + 1) return;
    tabMore.hidden = false;
    for (let i = tabs.length - 1; i >= 0 && tabsEl.scrollWidth > tabsEl.clientWidth + 1; i--) {
      if (tabs[i].hidden || tabs[i].dataset.tab === state.tab) continue;
      tabs[i].classList.add('over');
    }
  }
  new ResizeObserver(() => fitTabs()).observe($('.toolbar'));
  $('#filter').addEventListener('transitionend', fitTabs); // the search box widens while in use

  function renderGutter() {
    const text = ed().value;
    let lines = 1;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
    const worst = new Map(), msgs = new Map();
    for (const d of state.diags) {
      const line = state.doc ? (d.file === state.doc ? d.fileLine : 0) : d.line;
      if (!line) continue;
      const w = worst.get(line);
      if (!w || SEV_RANK[d.severity] < SEV_RANK[w]) worst.set(line, d.severity);
      if (!msgs.has(line)) msgs.set(line, []);
      msgs.get(line).push(SEV_LABEL[d.severity] + ': ' + d.message);
    }
    const c = current(), b = c && !c.isTop ? rangeOf(c) : null, own = b && b[2] === state.doc ? b : [0, -1]; // the subcircuit in the drawing
    Object.assign(gut, { lines, worst, msgs, own, a: 0, b: 0 });
    syncScroll();
  }
  // only the line numbers on screen, and some around them: a library file may have 60,000 lines
  const gut = { lines: 0, worst: null, msgs: null, own: null, a: 0, b: 0 }, gutRows = h('div', { class: 'rows' });
  gutter.append(gutRows);
  function drawGutter() {
    if (!gut.own) return;
    const box = ed(), first = Math.max(0, Math.floor((box.scrollTop - PAD) / LH)), last = Math.min(gut.lines, first + Math.ceil(gutter.clientHeight / LH) + 2);
    if (first < gut.a || last > gut.b) {
      const { worst, msgs, own } = gut, rows = [];
      gut.a = Math.max(0, first - SYN_MORE);
      gut.b = Math.min(gut.lines, last + SYN_MORE);
      for (let i = gut.a + 1; i <= gut.b; i++) {
        const s = worst.get(i), inSub = i >= own[0] && i <= own[1];
        rows.push(h('div', s ? { class: 'g-' + s + (inSub ? ' in-sub' : ''), title: msgs.get(i).join('\n'), dataset: { line: i } } : inSub ? { class: 'in-sub' } : null, i));
      }
      gutRows.replaceChildren(...rows);
    }
    gutRows.style.transform = `translateY(${gut.a * LH - box.scrollTop}px)`;
  }

  function renderBands() {
    hl.replaceChildren(...state.bands.map(([a, b]) =>
      h('div', { class: 'band', style: `top:${PAD + (a - 1) * LH}px;height:${(b - a + 1) * LH}px` })));
  }

  function syncScroll() {
    const top = ed().scrollTop;
    drawGutter();
    hl.style.transform = `translateY(${-top}px)`;
    drawSyntax();
  }

  /* ----- syntax colors (D74): the lines on screen, and some around them, drawn in color right behind the text box ----- */
  const hlSyn = $('#hlSyn'), syn = { ix: null, a: 0, b: 0, types: null, title: 0 };
  const SYN_MORE = 30; // lines drawn above and below the visible ones
  function drawSyntax() {
    if (!state.colors || !syn.ix) return;
    const box = ed();
    const first = Math.max(0, Math.floor((box.scrollTop - PAD) / LH)), last = Math.min(syn.ix.count, first + Math.ceil(box.clientHeight / LH) + 2);
    if (first < syn.a || last > syn.b) {
      syn.a = Math.max(0, first - SYN_MORE);
      syn.b = Math.min(syn.ix.count, last + SYN_MORE);
      hlSyn.replaceChildren(...NetVizSyntax.lines(syn.ix, syn.a, syn.b, { titleLine: syn.title, types: syn.types })
        .map(t => h('div', null, ...t.map(([c, s]) => (c ? h('span', { class: 'sx-' + c }, s) : s)))));
    }
    hlSyn.style.transform = `translate(${-box.scrollLeft}px,${PAD + syn.a * LH - box.scrollTop}px)`;
  }
  // after the text changed (at once, before it is read again) and after it was read (names of models and subcircuits)
  function refreshSyntax() {
    editor.classList.toggle('syn', !!state.colors);
    if (!state.colors) { hlSyn.replaceChildren(); syn.ix = null; return; }
    syn.ix = NetVizSyntax.index(ed().value);
    syn.a = syn.b = 0;
    syn.title = titleChk.checked && !state.doc ? (state.ir ? state.ir.titleLine : 1) : 0;
    if (state.ir) {
      syn.types = new Set(Object.keys(state.ir.subckts));
      for (const c of [state.ir.top, ...Object.values(state.ir.subckts), state.ir]) for (const k of Object.keys(c.models)) syn.types.add(k);
    }
    drawSyntax();
  }
  function setColors(on) { state.colors = !!on; savePrefs(); refreshSyntax(); }

  // ranges: [first, last, file]; the lines in the text now shown come first, else the tab of the first one's file opens
  function goLines(ranges) {
    let list = ranges.filter(r => r && r[0] > 0);
    if (list.length) {
      if (!list.some(r => (r[2] || '') === state.doc)) showDoc(list[0][2] || '');
      list = list.filter(r => (r[2] || '') === state.doc);
    }
    state.bands = list;
    renderBands();
    if (!list.length) return;
    const box = ed(), top = (list[0][0] - 1) * LH;
    if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 3 * LH) {
      box.scrollTop = Math.max(0, top - box.clientHeight / 3);
    }
    syncScroll();
  }

  /* ----- tabs over the netlist (D76): the netlist, every subcircuit that was opened, and included files. Opening a
     subcircuit shows its code; what is written in an included file is shown from that file, in a second text
     box: the netlist's own box always holds the netlist (Save, Undo and the simulators use it). ----- */
  const libSrc = $('#libSrc'), docTabsEl = $('#docTabs'), docMain = $('#docMain'), docNote = $('#docNote');
  const ed = () => (state.doc ? libSrc : src); // the text box in view
  const tabPos = new Map(); // tab -> where it was scrolled to
  let libShown = null; // the text libSrc holds
  const baseKey = (map, name) => { const k = String(name).toLowerCase(); return [...map.keys()].filter(n => n.split(/[\\/]/).pop().toLowerCase() === k).pop(); };
  const libText = name => { const m = allLibs(), k = baseKey(m, name); return k === undefined ? null : m.get(k); };
  const tabSub = id => (id.startsWith('c:') ? circuitOf(id.slice(2)) : null);
  const tabDoc = id => (id.startsWith('f:') ? id.slice(2) : (tabSub(id) || {}).lib || '');
  const tabOk = id => !id || (id.startsWith('f:') ? libText(id.slice(2)) != null : !!tabSub(id));
  const circuitTab = key => (key === TOP ? '' : 'c:' + key);
  // the text of the open tab into view (after switching tabs, or after the files were read again)
  function syncDoc() {
    if (!tabOk(state.docTab)) state.docTab = state.doc && libText(state.doc) != null ? 'f:' + state.doc : circuitTab(state.circuit); // the same text stays in view
    if (state.docTab && !state.docTabs.includes(state.docTab)) state.docTabs.push(state.docTab);
    const doc = tabDoc(state.docTab), text = doc ? libText(doc) : null;
    state.doc = text == null ? '' : doc;
    if (state.doc && libShown !== text) {
      const top = libSrc.scrollTop, a = libSrc.selectionStart, b = libSrc.selectionEnd;
      libSrc.value = libShown = text;
      libSrc.setSelectionRange(a, b);
      libSrc.scrollTop = top;
    }
    libSrc.readOnly = !!state.doc && !canEdit(text);
    editor.classList.toggle('lib', !!state.doc);
    const unseen = state.doc ? src : libSrc;
    if (document.activeElement === unseen) unseen.blur(); // typing must not go into the hidden box
  }
  function showTab(id, later) {
    state.lost = null;
    if (!state.docTab || state.docTabs.includes(state.docTab)) tabPos.set(state.docTab, { top: ed().scrollTop, left: ed().scrollLeft, a: ed().selectionStart, b: ed().selectionEnd });
    state.docTab = id;
    syncDoc();
    const p = tabPos.get(id), box = ed();
    if (p) box.setSelectionRange(p.a, p.b); else if (state.doc) box.setSelectionRange(0, 0);
    if (p || state.doc) { box.scrollTop = p ? p.top : 0; box.scrollLeft = p ? p.left : 0; }
    state.bands = [];
    if (later) return; // render() follows
    refreshSyntax();
    renderGutter();
    renderBands();
    renderDocTabs();
    if (!findBar.hidden) findAll(box.selectionStart);
  }
  // the tab that shows a file ('' = the netlist): the one of the subcircuit in the drawing when it is written there
  function showDoc(file) {
    const id = circuitTab(state.circuit);
    showTab(tabDoc(id) === file ? id : file ? 'f:' + file : '');
  }
  function openTab(id) {
    if (id.startsWith('f:')) showTab(id);
    else if (state.circuit === (id.slice(2) || TOP)) showTab(id);
    else setCircuit(id.slice(2) || TOP);
  }
  function closeTab(id) {
    const i = state.docTabs.indexOf(id);
    if (i < 0) return;
    const left = state.docTabs.slice(0, i).reverse().find(t => t.startsWith('c:') && tabOk(t)) || '';
    state.docTabs.splice(i, 1);
    if (state.docTab !== id) { tabPos.delete(id); renderDocTabs(); return; }
    const file = tabDoc(id);
    openTab(id.startsWith('f:') ? circuitTab(state.circuit) : left);
    tabPos.delete(id);
    if (file && state.doc !== file && isLibDirty(file)) edMsg(`${file} still has unsaved changes: File ▸ Save all`);
  }
  function closeAllTabs() {
    state.docTabs = [];
    tabPos.clear();
    state.docTab = state.doc = '';
    libSrc.blur();
    state.lost = null;
    libHist.clear();
    editor.classList.remove('lib');
  }
  function renderDocTabs() {
    const ids = state.docTabs.filter(tabOk);
    docTabsEl.classList.toggle('many', ids.length > 0);
    docMain.classList.toggle('on', !state.docTab);
    docTabsEl.querySelectorAll('.dtab').forEach(x => x.remove());
    docTabsEl.append(...ids.map(id => {
      const s = tabSub(id), file = tabDoc(id), name = s ? s.name : file, r = s ? rangeOf(s) : null;
      const title = s ? `Subcircuit ${s.name}: its drawing and its code (${file ? file + ', ' : ''}line ${r[0]}${r[1] > r[0] ? ' to ' + r[1] : ''})`
        : `Included file ${state.diskPaths.get(file.toLowerCase()) || file}`;
      return h('span', { class: 'dtab' + (s ? '' : ' file') + (id === state.docTab ? ' on' : ''),
        onmousedown: e => { if (e.button === 1) e.preventDefault(); }, onauxclick: e => { if (e.button === 1) closeTab(id); } },
      h('button', { type: 'button', class: 'dtab-go' + (file && isLibDirty(file) ? ' dirty' : ''), title: (file && isLibDirty(file) ? file + ' has changes that are not saved yet (Ctrl+S)\n' : '') + title + '\nMiddle-click closes the tab', 'aria-current': id === state.docTab ? 'true' : null, onclick: () => openTab(id) }, name),
      h('button', { type: 'button', class: 'dtab-x', title: 'Close this tab', 'aria-label': 'Close ' + name, onclick: () => closeTab(id) }, '×'));
    }));
    const added = state.doc && isAdded(state.doc);
    docNote.hidden = !state.doc || (state.docTab.startsWith('f:') && !added && !libSrc.readOnly);
    docNote.textContent = state.doc ? state.doc + (libSrc.readOnly ? ' · read only' : added ? ' · copy in NetViz' : '') : '';
    docNote.title = !state.doc ? '' : libSrc.readOnly ? readOnlyHint() : added ? `${state.doc} was added with Add libraries…: changes stay in NetViz (drawing and simulation use them), your file is not touched. Save writes a copy.`
      : `${state.diskPaths.get(state.doc.toLowerCase()) || state.doc}\nCtrl+S saves this file`;
    const on = docTabsEl.querySelector('.dtab.on'); // into view, beside the netlist's tab that always stays there
    if (on) {
      const x0 = docMain.offsetWidth + 4, a = on.offsetLeft - x0, b = on.offsetLeft + on.offsetWidth - docTabsEl.clientWidth;
      if (docTabsEl.scrollLeft > a) docTabsEl.scrollLeft = a; else if (docTabsEl.scrollLeft < b) docTabsEl.scrollLeft = b;
    }
  }
  const readOnlyHint = () => `${state.doc} has characters NetViz cannot write back as they are (an encrypted model?), so it can only be looked at here.`;

  /* ----- changing included files in their tab (D77). A file read from disk is changed in diskLibs and saved to its own
     file; a library added on the page is a copy in the browser, changed there. Each file has its own Undo. ----- */
  const libHist = new Map(); // lower-case name -> its Undo steps
  const histOf = name => { const k = name.toLowerCase(); if (!libHist.has(k)) libHist.set(k, newHist()); return libHist.get(k); };
  const canEdit = text => !/[\0\ufffd]/.test(text || ''); // unreadable characters would be lost when saving
  const isAdded = name => baseKey(state.libs, name) !== undefined; // added on the page; these win over files on disk
  const isLibDirty = name => {
    const k = baseKey(state.diskLibs, name);
    return k !== undefined && !isAdded(name) && state.incSaved.has(name.toLowerCase()) && state.diskLibs.get(k) !== state.incSaved.get(name.toLowerCase());
  };
  const dirtyIncs = () => [...state.diskLibs.keys()].filter(isLibDirty);
  // the text in the box becomes the text of the file in view (the drawing follows with the next run())
  function libTake() {
    libShown = libSrc.value;
    const a = baseKey(state.libs, state.doc);
    if (a === undefined) { state.diskLibs.set(baseKey(state.diskLibs, state.doc), libShown); return; }
    state.libs.set(a, libShown);
    state.libsEdited.add(a);
    clearTimeout(libSaveTimer);
    libSaveTimer = setTimeout(saveLibs, 600);
  }
  let libSaveTimer = 0;
  const libState = () => ({ text: libSrc.value, a: libSrc.selectionStart, b: libSrc.selectionEnd });
  function setLib(text, a, b) { // one Undo step
    const H = histOf(state.doc), top = libSrc.scrollTop, left = libSrc.scrollLeft;
    if (!H.states.length) histAdd(H, libState(), 'start');
    libSrc.value = text;
    libSrc.setSelectionRange(a, b == null ? a : b);
    libSrc.scrollTop = top;
    libSrc.scrollLeft = left;
    histAdd(H, libState(), 'edit');
    libTake();
  }
  // another netlist is about to be opened: unsaved changes of included files would be lost
  function leaveOk() {
    const d = dirtyIncs();
    if (!d.length) return true;
    if (!confirm(`${d.join(', ')} ${d.length > 1 ? 'have' : 'has'} unsaved changes.\n\nOpen the other netlist and lose them?`)) return false;
    for (const n of d) state.diskLibs.set(n, state.incSaved.get(n.toLowerCase()));
    return true;
  }
  // Save in the tab of an included file; true when the file itself was written
  async function saveLib(name, as) {
    if (!simChecked) await refreshSimStatus();
    const text = libText(name), k = name.toLowerCase(), path = isAdded(name) ? '' : state.diskPaths.get(k) || '';
    if (text == null) return false;
    if (!canEdit(text)) { edMsg(readOnlyHint(), true); return false; }
    if (!simStatus) { download(name, text); edMsg(`Downloaded a copy of ${name}. To save into files, start NetViz with NetViz.bat.`); return false; }
    const fail = e => ({ error: `The helper did not answer (${e.message}). Start NetViz again with NetViz.bat.` });
    let r = null;
    if (!path) as = true;
    if (!as) {
      const req = { path, text, via: state.srcPath };
      r = await Sim.api('save', Object.assign({ base: state.diskStamps.get(path) || '' }, req)).catch(fail);
      if (r.conflict) {
        if (!confirm(`${name} was changed on disk after NetViz read it (by another program?).\n\nOverwrite it with the text in NetViz?`)) { edMsg('Not saved.'); return false; }
        r = await Sim.api('save', Object.assign({ force: true }, req)).catch(fail);
      }
      if (r.needSaveAs) as = true; // the helper did not open the netlist itself (NetViz was restarted): ask where
    }
    if (as) r = await Sim.api('saveas', { dir: path ? path.replace(/[\\/][^\\/]*$/, '') : state.srcDir, name, from: path, text, included: true }).catch(fail);
    if (r.error) { edMsg(`${name}: ${r.error}`, true); return false; }
    if (!r.path) return false; // cancelled
    if (!path || r.path.toLowerCase() !== path.toLowerCase()) { edMsg(`Saved a copy: ${r.path}. The netlist still uses ${path || 'the one in NetViz'}.`); return false; }
    state.incSaved.set(k, text);
    state.diskStamps.set(path, r.stamp || '');
    if (disk.barInc && disk.barInc.path === path) hideDiskBar();
    renderDocTabs();
    edMsg('Saved ' + r.path);
    return true;
  }
  async function saveAll() {
    const incs = dirtyIncs(), main = isDirty();
    if (main) { await saveNetlist(false); if (isDirty()) return; }
    for (const n of incs) if (!(await saveLib(n))) return;
    if (incs.length + main > 1) edMsg(`Saved ${incs.length + main} files.`);
  }
  docMain.addEventListener('click', () => openTab(''));
  docTabsEl.addEventListener('wheel', e => { if (docTabsEl.scrollWidth > docTabsEl.clientWidth) { e.preventDefault(); docTabsEl.scrollLeft += e.deltaY || e.deltaX; } }, { passive: false });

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
    else if (state.tab === 'output') node = viewOutput();
    else node = viewLibrary();
    view.replaceChildren(node);
  }

  /* ----- Graph ----- */
  function viewGraph(c) {
    const box = h('div', { class: 'graph-box' });
    // a few small buttons over the drawing; the rest is in the View menu (D66)
    const bar = h('div', { class: 'graph-bar', title: 'Drag to move · scroll to zoom · double-click a subcircuit to open it' },
      c.isTop ? null : h('button', { type: 'button', title: 'Back to the top level', onclick: () => setCircuit(TOP) }, '↑ Top'),
      c.isTop ? null : h('span', { class: 'crumb' }, 'Inside ', h('b', null, c.name)),
      h('button', { type: 'button', title: 'Zoom to show everything', onclick: () => state.graph && state.graph.fit() }, 'Fit'),
      h('button', { type: 'button', title: 'Throw away the current positions and lay out again', onclick: relayoutGraph }, 'Re-layout'));
    return { node: h('div', { class: 'graph-wrap' }, bar, box), box };
  }
  function relayoutGraph() { state.positions.delete(state.circuit); state.views.delete(state.circuit); state.relayout = true; renderView(); }
  function exportName() {
    const c = current();
    return (state.ir.title || 'schematic').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 40) + (c.isTop ? '' : '_' + c.name);
  }
  function setDragSelect(on) { state.dragSelect = !!on; savePrefs(); renderView(); }
  function setSplitGround(on) { state.splitGround = on; renderView(); }
  function setSymbols(on) { state.symbols = on; savePrefs(); renderView(); }
  function hasEdits() { const ed = circuitEdits(false); return !!(ed && Object.keys(ed).length); }

  /* ----- Schematic ----- */
  function viewSchematic(c) {
    const box = h('div', { class: 'graph-box' });
    // a few small buttons over the drawing; Symbol… only while parts are selected, Re-layout only after moving parts.
    // Everything else is in the menus (D66); Help ▸ Mouse and keys lists what the mouse and keys do
    const bar = h('div', { class: 'graph-bar', title: 'Drag a part to move it · Ctrl+drag a box to pick several · R rotate · X/Y flip · arrows move · right-click a part for more · wheel-button drag, right-drag or Space+drag moves the view · scroll to zoom · Help ▸ Mouse and keys' },
      c.isTop ? null : h('button', { type: 'button', title: 'Back to the top level', onclick: () => setCircuit(TOP) }, '↑ Top'),
      c.isTop ? null : h('span', { class: 'crumb' }, 'Inside ', h('b', null, c.name)),
      h('button', { type: 'button', title: 'Zoom to show everything', onclick: () => state.graph && state.graph.fit() }, 'Fit'),
      h('button', { type: 'button', id: 'symBtn', hidden: true, title: 'Choose the symbol of the selected device(s). Ctrl+click selects several.', onclick: openSymbolDialog }, 'Symbol…'),
      hasEdits() ? h('button', { type: 'button', title: 'Put every moved, turned or flipped part back where the automatic layout places it', onclick: relayoutAll }, 'Re-layout') : null);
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
    if (d.file) parts.push(h('div', { class: 'muted' }, 'From ', h('a', { href: '#', class: 'dc-link', title: 'Show this line in the file', onclick: e => { e.preventDefault(); goLines([rangeOf(d)]); } }, `${d.file}, line ${d.fileLine}`)));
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
  // where a subcircuit, model or parameter is defined. line: in the netlist (of the .include line for an included one);
  // at, file: the line in the file that holds it
  function findDef(word) {
    const k = String(word || '').toLowerCase(), c = current(), ir = state.ir;
    if (!k || !ir) return null;
    const sub = ir.subckts[k];
    const found = (x, what) => { const r = rangeOf(x); return { line: x.line, lib: x.lib, at: r[0], file: r[2], what }; };
    if (sub) return found(sub, 'subcircuit');
    const m = (c && c.models[k]) || ir.models[k] || Object.values(ir.subckts).map(s => s.models[k]).find(Boolean);
    if (m) return found(m, 'model');
    const p = (c && c.params[k]) || ir.top.params[k] || (ir.params && ir.params[k]);
    if (p) return found(p, 'parameter');
    return null;
  }
  function linePos(text, line) { // where a line starts
    let pos = 0;
    for (let i = 1; i < line; i++) { const k = text.indexOf('\n', pos); if (k < 0) break; pos = k + 1; }
    return pos;
  }
  function jumpToLine(line, file) {
    if (!line) return false;
    if ((file || '') !== state.doc) showDoc(file || '');
    const box = ed(), pos = linePos(box.value, line);
    box.focus({ preventScroll: true });
    box.setSelectionRange(pos, pos);
    goLines([[line, line, file]]);
    return true;
  }
  function wordAtCaret() {
    const t = ed().value, i = ed().selectionStart, re = /[\w.$#]/;
    let a = i, b = i;
    while (a > 0 && re.test(t[a - 1])) a--;
    while (b < t.length && re.test(t[b])) b++;
    return t.slice(a, b);
  }
  function goToDefinition() {
    const def = findDef(wordAtCaret());
    const here = ed().value.slice(0, ed().selectionStart).split('\n').length;
    if (!def || !def.at || (def.at === here && def.file === state.doc)) return false;
    return jumpToLine(def.at, def.file);
  }
  // a model or subcircuit name in the card, linked to its definition when the netlist has one
  function defLink(name) {
    const def = findDef(name);
    if (!def || !def.at) return h('code', null, name);
    return h('a', { href: '#', class: 'dc-link dc-code', title: `Go to the ${def.what} definition (${def.file ? def.file + ', ' : ''}line ${def.at})`,
      onclick: e => { e.preventDefault(); jumpToLine(def.at, def.file); } }, name);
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
        for (const i of list) out.push({ type: 'pin', key: d.key, net: d.pins[i].key, label: `${d.name}.${d.pins[i].name}`, sub: 'net ' + d.pins[i].net, range: rangeOf(d) });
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
          out.push({ type: 'dev', key: d.key, label: d.name, sub: [d.valueText, d.model].filter(Boolean).join(' ') || d.label, range: rangeOf(d), exact: sameValue });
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
    if (r.range) goLines([r.range]);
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
    b.hidden = !n;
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
    let map = {}, joined = {}; // joined (D64): further pins on a terminal, e.g. a MOSFET's second drain pin
    let allSub = sameSub;
    const startMap = () => {
      map = {}; joined = {};
      if (symName === 'auto' || symName === 'box') return;
      if (cur && cur.sym === symName) {
        cur.terms.forEach((t, k) => { map[t] = cur.order[k]; });
        for (const [t, l] of Object.entries(cur.joined || {})) joined[t] = l.slice();
        return;
      }
      const sym = P.SYMBOLS[symName];
      const skip = pinNames.map((p, i) => i).filter(i => devs.every(d => P.unusedPin(d, i)));
      let g = P.guessMap(symName, pinNames, skip);
      if (sym.need.some(t => g.map[t] == null)) g = P.positionalMap(symName, n);
      map = Object.assign({}, g.map);
      for (const [t, l] of Object.entries(g.joined || {})) joined[t] = l.slice();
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
      const pairs = terms().filter(t => map[t] != null).map(t => `${t}=${[map[t], ...(joined[t] || [])].map(pinRef).join(',')}`);
      return `* netviz: ${target} symbol=${symName}${pairs.length ? ' ' + pairs.join(' ') : ''}`;
    };
    function draw() {
      const sym = P.SYMBOLS[symName];
      const rows = terms().map(t => {
        const sel = h('select', { 'aria-label': `Pin for ${t}` }, h('option', { value: '' }, '—'), pinNames.map((p, i) => h('option', { value: i }, p)));
        sel.value = map[t] != null ? String(map[t]) : '';
        sel.addEventListener('change', () => { if (sel.value === '') { delete map[t]; delete joined[t]; } else map[t] = +sel.value; draw(); });
        // more pins on this terminal (D64): a MOSFET's second drain, a diode's second anode...
        const more = (joined[t] || []).map(i => h('span', { class: 'sym-more' }, pinNames[i],
          h('button', { type: 'button', title: `Take ${pinNames[i]} off ${t.toUpperCase()}`, 'aria-label': `Remove ${pinNames[i]}`, onclick: () => { joined[t] = joined[t].filter(x => x !== i); if (!joined[t].length) delete joined[t]; draw(); } }, '×')));
        const taken = new Set([...Object.values(map), ...Object.values(joined).flat()]);
        const add = map[t] != null ? h('select', { class: 'sym-add', 'aria-label': `Add another pin to ${t}`, title: 'This terminal has more than one pin (e.g. two drain pins)' },
          h('option', { value: '' }, '+ add pin'), pinNames.map((p, i) => (taken.has(i) ? null : h('option', { value: i }, p)))) : null;
        if (add) add.addEventListener('change', () => { if (add.value !== '') { (joined[t] = joined[t] || []).push(+add.value); draw(); } });
        return h('tr', null, h('td', null, h('b', null, t.toUpperCase()), sym.need.includes(t) ? '' : h('span', { class: 'muted' }, ' (optional)')),
          h('td', null, sel, ' ', ...more, add));
      });
      const used = [...Object.values(map), ...Object.entries(joined).filter(([t]) => map[t] != null).flatMap(([, l]) => l)];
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
    setSrc(out.join('\n'), 0, 0); // one Undo step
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
    // the user's moves, turns and flips on top of the automatic layout (D63)
    const ed = circuitEdits(false);
    if (ed && Object.keys(ed).length && Schem.applyEdits) {
      const ek = JSON.stringify(ed);
      if (!editedCache || editedCache.base !== layout || editedCache.ek !== ek) editedCache = { base: layout, ek, shown: Schem.applyEdits(layout, ed) };
      layout = editedCache.shown;
    }
    state.graph = Schem.mount(box, {
      circuit: c, ir: state.ir, diags: state.diags, layout, splitRails: state.splitGround, symbols: state.symbols,
      view: state.sviews.get(key) || null, selected: selObj(), filter: canvasFilter(),
      title: (state.ir.title || '') + (c.isTop ? '' : ' — ' + c.name),
      overlay: overlayMap(), badges: regionMap(), picks: state.picks,
      onSelect: graphSelect,
      onOpen: k => setCircuit(k),
      onView: v => state.sviews.set(key, Object.assign({}, v)),
      onEdit: schemEdit,
      onPartMenu: partMenu,
      onPickBox: pickBox, dragSelect: state.dragSelect,
    });
  }
  // a selection box (Ctrl/Shift+drag), or Ctrl+click on a subcircuit pin: added to the picked parts (D67)
  function pickBox(keys, toggle, add = true) {
    const cur = selObj();
    if (!add) state.picks.clear(); // a plain box (View ▸ Left-drag on empty space: select) starts afresh
    else if (cur && cur.type === 'dev') state.picks.add(cur.key);
    for (const k of keys) { if (toggle && state.picks.has(k)) state.picks.delete(k); else state.picks.add(k); }
    state.selected = null;
    if (state.graph) { state.graph.setPicks(state.picks); state.graph.setSelection(null, false); }
    renderSymBtn();
    renderCard();
  }
  // the parts R, X, Y, the arrow keys and the part menu act on: every picked part, else the selected one
  function editTargets(key) {
    if (state.picks.size && (key == null || state.picks.has(key))) return [...state.picks];
    const s = selObj();
    return key != null ? [key] : s && s.type === 'dev' ? [s.key] : [];
  }

  /* ----- moving, turning and flipping parts (D63): kept in this browser, per netlist and drawing ----- */
  const EDITS_KEY = 'netviz.layoutEdits';
  let allEdits = (() => { try { return JSON.parse(localStorage.getItem(EDITS_KEY) || '{}') || {}; } catch (e) { return {}; } })();
  // places saved before D75 do not say which automatic layout they were made in: only turns, flips and sizes are kept
  for (const d of Object.values(allEdits)) {
    for (const [c, m] of Object.entries((d && d.c) || {})) {
      for (const [k, e] of Object.entries(m)) { if (!e.a) { delete e.x; delete e.y; } if (!Object.keys(e).length) delete m[k]; }
      if (!Object.keys(m).length) delete d.c[c];
    }
  }
  let editedCache = null;
  // which netlist the edits belong to: its file, else (a sample, pasted or typed text) its name and title line
  const docKey = () => state.srcPath || ((state.fileName || 'unsaved') + ' | ' + ((state.ir && state.ir.title) || ''));
  function circuitEdits(create) {
    const d = docKey(), c = state.circuit;
    if (!allEdits[d] || !allEdits[d].c) { if (!create) return null; allEdits[d] = { t: Date.now(), c: {} }; }
    if (!allEdits[d].c[c]) { if (!create) return null; allEdits[d].c[c] = {}; }
    return allEdits[d].c[c];
  }
  function saveEdits() {
    const d = docKey();
    if (allEdits[d]) {
      allEdits[d].t = Date.now();
      for (const [c, m] of Object.entries(allEdits[d].c)) if (!Object.keys(m).length) delete allEdits[d].c[c];
      if (!Object.keys(allEdits[d].c).length) delete allEdits[d];
    }
    const docs = Object.keys(allEdits).sort((a, b) => allEdits[b].t - allEdits[a].t);
    for (const k of docs.slice(40)) delete allEdits[k]; // the 40 netlists last edited
    try { localStorage.setItem(EDITS_KEY, JSON.stringify(allEdits)); } catch (e) { /* storage full or off */ }
  }
  function editParts(fn) {
    fn(circuitEdits(true));
    saveEdits();
    renderView();
  }
  // where a part is shown now (to turn it in place)
  const shownPart = key => {
    const u = state.graph && state.graph.layout && state.graph.layout.units.find(x => (x.d ? x.d.key : x.id) === key);
    return u ? { x: u.x, y: u.y, rot: u.rot || 0, flip: !!u.flip } : null;
  };
  // where the automatic layout has a part: saved with a move, so that it still fits when that layout changes (D75)
  const autoPlace = key => {
    const L = state.layoutCache.get(layoutKey(current())), u = L && L.units.find(x => (x.d ? x.d.key : x.id) === key);
    return u ? { a: [u.x, u.y] } : {};
  };
  function schemEdit(ev) {
    editParts(ed => {
      if (ev.type === 'move') for (const p of ev.parts) Object.assign(ed[p.key] || (ed[p.key] = {}), { x: p.x, y: p.y }, autoPlace(p.key));
      if (ev.type === 'size') Object.assign(ed[ev.key] || (ed[ev.key] = {}), { w: ev.w, h: ev.h, x: ev.x, y: ev.y }, autoPlace(ev.key));
    });
  }
  // rot: quarter turns clockwise after an optional left-right flip; turning or mirroring an already turned part
  // keys: one part or several (each turns or flips in its own place)
  function partOp(keys, op) {
    keys = [].concat(keys).filter(k => op === 'reset' || shownPart(k));
    if (!keys.length) return;
    editParts(ed => {
      for (const key of keys) {
        if (op === 'reset') { delete ed[key]; continue; }
        const now = shownPart(key);
        const e = ed[key] || (ed[key] = {});
        const r = e.rot || 0, f = !!e.flip;
        if (op === 'rot') e.rot = (r + 1) % 4;
        else if (op === 'rotback') e.rot = (r + 3) % 4;
        else if (op === 'flipx') { e.rot = (4 - r) % 4; e.flip = !f; }
        else if (op === 'flipy') { e.rot = (6 - r) % 4; e.flip = !f; }
        Object.assign(e, { x: now.x, y: now.y }, autoPlace(key)); // turned where it is (the box's top left stays)
        if (!e.rot) delete e.rot;
        if (!e.flip) delete e.flip;
      }
    });
  }
  // the arrow keys: one grid step (Shift: five)
  function nudge(keys, dx, dy) {
    const parts = keys.map(k => { const s = shownPart(k); return s && { key: k, x: s.x + dx, y: s.y + dy }; }).filter(Boolean);
    if (parts.length) schemEdit({ type: 'move', parts });
  }
  function relayoutAll() {
    const ed = circuitEdits(false);
    if (!ed || !Object.keys(ed).length) return;
    if (!confirm('Put every part of this drawing back where the automatic layout places it?')) return;
    editParts(e => { for (const k of Object.keys(e)) delete e[k]; });
  }
  function partMenu(key, x, y) {
    document.querySelectorAll('.part-menu').forEach(m => m.remove());
    const close = () => { menu.remove(); document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', esc, true); };
    const away = e => { if (!menu.contains(e.target)) close(); };
    const esc = e => { if (e.key === 'Escape') close(); };
    const item = (label, k, fn) => h('button', { type: 'button', onclick: () => { close(); fn(); } }, h('span', null, label), k ? h('kbd', null, k) : null);
    const ed = circuitEdits(false);
    const keys = editTargets(key), n = keys.length > 1 ? ` (${keys.length} parts)` : '';
    const moved = ed && keys.some(k => ed[k]);
    const menu = h('div', { class: 'part-menu', role: 'menu' },
      item('Rotate 90°' + n, 'R', () => partOp(keys, 'rot')),
      item('Rotate back 90°' + n, 'Shift+R', () => partOp(keys, 'rotback')),
      item('Flip left–right' + n, 'X', () => partOp(keys, 'flipx')),
      item('Flip up–down' + n, 'Y', () => partOp(keys, 'flipy')),
      h('hr'),
      moved ? item(keys.length > 1 ? 'Back to their automatic places' : 'Back to its automatic place', '', () => partOp(keys, 'reset')) : null,
      ed && Object.keys(ed).length ? item('Re-layout the whole drawing', '', relayoutAll) : null);
    document.body.append(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
    setTimeout(() => { document.addEventListener('pointerdown', away, true); document.addEventListener('keydown', esc, true); });
  }
  // R, Shift+R, X, Y, arrow keys on the picked parts or the selected one; Esc lets go of the picked ones (not while typing)
  document.addEventListener('keydown', e => {
    if (state.tab !== 'schematic' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    if (document.querySelector('.modal-back, .mn-pop, .part-menu')) return;
    const t = document.activeElement;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (t && t !== document.body && !view.contains(t)) return; // arrows on a focused divider or tab are theirs
    if (e.key === 'Escape' && state.picks.size) { e.preventDefault(); graphSelect(null); return; }
    const keys = editTargets();
    if (!keys.length) return;
    const k = e.key.toLowerCase(), step = e.shiftKey ? 5 : 1;
    const arrow = { arrowleft: [-step, 0], arrowright: [step, 0], arrowup: [0, -step], arrowdown: [0, step] }[k];
    if (arrow) { e.preventDefault(); nudge(keys, arrow[0], arrow[1]); return; }
    const op = k === 'r' ? (e.shiftKey ? 'rotback' : 'rot') : k === 'x' ? 'flipx' : k === 'y' ? 'flipy' : null;
    if (!op) return;
    e.preventDefault();
    partOp(keys, op);
  });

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
    if (sel && !sel.add) plotOnClick(sel); // like LTspice's probe: a click adds the wave to the selected pane
    renderWave();
  }
  // a net's voltage or a device's current goes into the selected pane, next to what is there (D60)
  function plotOnClick(sel) {
    const sim = state.sim, plot = simPlot();
    if (!sim || !sim.plots || !plot || !plot.hasScale || plot.points < 2) return;
    const info = simInfo(current());
    if (!info || !(sel.type === 'net' ? info.map.nets.has(sel.key) : info.map.devices.has(sel.key))) return;
    pinKey(sel.type + ':' + sel.key, true);
  }

  function toggleWide() {
    document.body.classList.toggle('wide');
    renderView();
    requestAnimationFrame(() => state.graph && state.graph.fit());
  }

  // Moving the cursor in the netlist selects the device on that line.
  // click: a part of another circuit opens that circuit in the drawing (D78); arrow keys stay in the circuit shown
  function caretSync(click) {
    if (!state.ir) return;
    const box = ed(), line = box.value.slice(0, box.selectionStart).split('\n').length;
    const here = x => { const r = rangeOf(x); return r[2] === state.doc && line >= r[0] && line <= r[1]; };
    const c = current();
    let d = c.devices.find(here);
    if (!d && click) {
      const o = allCircuits().find(x => x !== c && x.devices.some(here));
      if (!o) { notDrawn(box.value, line); return; }
      const keep = { top: box.scrollTop, left: box.scrollLeft, a: box.selectionStart, b: box.selectionEnd };
      setCircuit(o.key);
      if (ed() === box) { box.setSelectionRange(keep.a, keep.b); box.scrollTop = keep.top; box.scrollLeft = keep.left; syncScroll(); }
      d = o.devices.find(here);
      if (!d) return;
    }
    if (!d || state.selected === 'dev:' + d.key) return;
    state.selected = 'dev:' + d.key;
    state.bands = [rangeOf(d)];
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
  // a part line inside a subcircuit the netlist does not use: say why nothing is selected
  function notDrawn(text, line) {
    const lines = text.split('\n'), s = lines[line - 1] || '';
    if (!/^\s*[a-z]/i.test(s)) return;
    for (let i = line - 2; i >= 0; i--) {
      const m = /^\s*\.(subckt|ends)\b\s*(\S*)/i.exec(lines[i]);
      if (!m) continue;
      if (m[1].toLowerCase() === 'subckt' && m[2] && !state.ir.subckts[m[2].toLowerCase()]) edMsg(`${m[2]} is not used by the netlist (no X line calls it), so it is not drawn.`);
      return;
    }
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
      return h('li', { class: 'diag sev-' + d.severity, dataset: { line: d.line || '', at: d.file ? d.file + ':' + d.fileLine : null }, onclick: () => goLines([rangeOf(d)]) },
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

  // the line a thing is written on; in an included file, the line there
  const lineCell = x => { const r = rangeOf(x); return h('td', { class: 'num', title: r[2] ? `Line ${r[0]} of ${r[2]}` : null }, r[0] || ''); };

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
        lineCell(d));
      });
    return table(['Name', 'Type', 'Pins', 'Model / value', 'Line'], rows, 'No devices.');
  }

  function selectDevice(d) {
    state.selected = 'dev:' + d.key;
    markSelected('dev', d.key);
    goLines([rangeOf(d)]);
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
    goLines([rangeOf(d)]);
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
    const id = circuitTab(key), seen = tabPos.has(id);
    state.circuit = key;
    state.selected = null;
    showTab(id, true); // its code (D76)
    refreshSyntax();
    circuitSel.value = key;
    state.filter = '';
    filterBox.value = '';
    if (state.tab === 'checks' || state.tab === 'library' || state.tab === 'output') state.tab = 'schematic';
    render();
    const c = current();
    if (c.isTop) return;
    // its first line at the top, unless the tab was open before and still shows some of it
    const [a, b, file] = rangeOf(c), box = ed(), first = (box.scrollTop - PAD) / LH + 1, last = first + box.clientHeight / LH;
    if (!seen || file !== state.doc || a > last - 1 || b < first + 1) {
      const at = linePos(box.value, a);
      box.setSelectionRange(at, at);
      box.scrollTop = Math.max(0, (a - 2) * LH);
      box.scrollLeft = 0;
    }
    goLines([[a, a, file]]);
    if (!findBar.hidden) findAll(box.selectionStart);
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
    const rowAt = (x, ...cells) => h('tr', { onclick: () => goLines([rangeOf(x)]) }, ...cells);
    const sections = [];

    const subs = Object.values(ir.subckts).filter(s => matches(s.name, s.ports)).map(s => {
      const u = users.get(s.key) || [];
      return h('tr', { onclick: () => goLines([rangeOf(s)]) },
        h('td', { class: 'name' }, h('code', null, s.name)),
        h('td', null, s.ports.map(p => h('span', { class: 'chip' }, p))),
        h('td', { class: 'num' }, s.encrypted ? h('span', { class: 'muted', title: 'The vendor encrypted this model; its inside cannot be shown' }, 'encrypted') : s.devices.length),
        h('td', null, u.length ? u.join(', ') : h('span', { class: 'muted' }, 'not used'),
          s.lib ? h('div', { class: 'muted' }, 'from ' + s.lib) : null,
          s.likeDevice ? h('div', { class: 'muted' }, 'drawn as ' + (s.likeDevice.polarity || s.likeDevice.kind)) : null),
        h('td', null, h('button', { type: 'button', class: 'linkbtn', onclick: e => { e.stopPropagation(); setCircuit(s.key); } }, 'Show inside')),
        lineCell(s));
    });
    sections.push(h('h3', null, 'Subcircuits'), table(['Name', 'Pins', 'Devices', 'Used by', '', 'Line'], subs, 'No subcircuits.'));

    const models = ownCircuits().flatMap(c => Object.values(c.models).map(m => [c, m]))
      .filter(([, m]) => matches(m.name, m.type)).map(([c, m]) => {
        const u = modelUsers.get(m.key) || [];
        return rowAt(m,
          h('td', { class: 'name' }, h('code', null, m.name)),
          h('td', null, m.type + (m.polarity ? ` · ${m.polarity}` : '')),
          h('td', null, u.length ? u.join(', ') : h('span', { class: 'muted' }, 'not used')),
          h('td', null, (c.isTop ? 'top level' : c.name) + (m.lib ? ` · ${m.lib}` : '')),
          lineCell(m));
      });
    sections.push(h('h3', null, 'Models'), table(['Name', 'Type', 'Used by', 'Defined in', 'Line'], models, 'No models.'));

    const params = ownParams()
      .filter(([, p]) => matches(p.name, p.expr)).map(([c, p]) => {
        const lit = P.parseNumber(p.expr);
        const v = lit ? null : P.evalExpr(String(p.expr).replace(/^\{|\}$/g, ''), name => {
          const q = c.params[name] || ir.params[name];
          return q ? P.parseNumber(q.expr) && P.parseNumber(q.expr).value : null;
        });
        return rowAt(p,
          h('td', { class: 'name' }, h('code', null, p.name)),
          h('td', null, h('code', null, p.expr), v != null ? h('span', { class: 'muted' }, ` = ${P.fmtEng(v)}`) : null),
          h('td', null, p.lib ? `${p.lib}` : c.isTop ? 'top level' : `${c.name} (default)`),
          lineCell(p));
      });
    sections.push(h('h3', null, 'Parameters'), table(['Name', 'Value', 'Scope', 'Line'], params, 'No parameters.'));

    const inc = ir.includes.filter(i => matches(i.path, i.file)).map(i => rowAt({ line: i.line },
      h('td', null, h('code', null, (i.kind === 'lib' ? '.lib' : '.include') + (i.section ? ' … ' + i.section : ''))),
      h('td', null, i.file ? h('button', { type: 'button', class: 'linkbtn', title: 'Show this file in a tab over the netlist', onclick: e => { e.stopPropagation(); showTab('f:' + i.file); } }, i.path) : h('code', null, i.path), i.from ? h('span', { class: 'muted' }, ` (from ${i.from})`) : null),
      h('td', null, i.file
        ? h('span', { class: 'lib-ok', title: state.diskPaths.get(i.file.toLowerCase()) || 'Added on the page' },
          `Loaded${state.diskPaths.has(i.file.toLowerCase()) && !state.libs.has(i.file) ? ' from disk' : ''}: ${i.subckts} subcircuit${i.subckts === 1 ? '' : 's'}, ${i.models} model${i.models === 1 ? '' : 's'} used`)
        : h('span', { class: 'lib-miss' }, simStatus && state.srcDir ? 'Not found next to the netlist. ' : 'Not loaded. ',
          h('button', { type: 'button', class: 'linkbtn', onclick: e => { e.stopPropagation(); libInput.click(); } }, 'Add the file…'),
          !(simStatus && state.srcDir) ? h('span', { class: 'muted' }, ' (or open the netlist with Open file… in the NetViz.bat window: included files are then read from disk)') : null)),
      lineCell({ line: i.line })));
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

    const dirs = ir.directives.filter(d => matches(d.text)).map(d => rowAt({ line: d.line },
      h('td', null, h('code', null, d.text)),
      lineCell({ line: d.line })));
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

  function loadResults(buf, name, quiet) {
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
    if (!quiet) render();
  }
  // New results of the same circuit (a re-run, a live update, the overview after a run): keep the analysis shown,
  // the picked traces, the expressions and the zoom. opts: {remote: {id, plots}} results kept by the helper, {live}
  function applyResults(buf, name, opts = {}) {
    const old = state.sim && state.sim.plots ? state.sim : null;
    const oldType = old ? simPlot().type : null;
    loadResults(buf, name, true);
    const sim = state.sim;
    if (!sim.error) {
      sim.remote = opts.remote || null;
      sim.live = !!opts.live;
      if (old) {
        const pi = sim.plots.findIndex(p => p.type === oldType);
        if (pi >= 0 && pi !== sim.pi) { sim.pi = pi; sim.point = firstRunEnd(sim.plots[pi]); }
        sim.pinned = old.pinned;
        sim.paneCount = old.paneCount;
        sim.activePane = old.activePane;
        if (old.exprs) { sim.exprs = old.exprs; sim.exprSeq = old.exprSeq; sim.exprCache = new Map(); }
        if (!opts.live && !old.live) { sim.zoom = old.zoom; sim.ab = old.ab; }
        sim.allRuns = old.allRuns;
      }
    }
    render();
    return !sim.error;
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
    const stOld = $('#summary').querySelector('.st-results');
    if (stOld && (!sim || sim.error)) stOld.remove();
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
        ? h('span', { class: 'sim-legend', title: `Net color: magnitude, ${info.lo.toFixed(0)} dB to ${info.hi.toFixed(0)} dB` }, h('span', null, info.lo.toFixed(0) + ' dB'),
          h('span', { class: 'sim-ramp', style: `background:linear-gradient(90deg, ${cssv('--seq-lo')}, ${cssv('--seq-hi')})` }), h('span', null, info.hi.toFixed(0) + ' dB'))
        : h('span', { class: 'sim-legend', title: `Net color: voltage, blue −${P.fmtEng(info.maxAbs)}V, gray 0 V, red +${P.fmtEng(info.maxAbs)}V` },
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
    const plotBox = plot.hasScale && plot.points > 1 ? signalBox(plot) : null;
    // the bar is redrawn often (live results): keep what is being typed in the Plot box
    const was = document.activeElement && document.activeElement.id === 'simExpr'
      ? { v: document.activeElement.value, a: document.activeElement.selectionStart, b: document.activeElement.selectionEnd } : null;
    // the results file is named in the status line (D66)
    const st = $('#summary');
    let sn = st.querySelector('.st-results');
    if (!sn) { sn = h('span', { class: 'st-results' }); st.append(sn); }
    sn.textContent = 'Results: ' + sim.name;
    sn.title = sim.name;
    simbar.replaceChildren(...[
      plotSel, runSel, slider,
      h('span', { class: 'sim-at', id: 'simAt' }, pointText()), legend, plotBox, none,
      h('button', { type: 'button', class: 'sim-clear', title: 'Remove the results (Simulate ▸ Clear results)', 'aria-label': 'Remove the results', onclick: clearResults }, '×')].filter(Boolean));
    if (was && plotBox) { const i = $('#simExpr'); i.value = was.v; i.focus(); i.setSelectionRange(was.a, was.b); }
  }

  // Plot box (D59): type part of a signal name to find it (the list filters as you type), or an expression;
  // Enter plots the highlighted signal, or the text as an expression when no signal name matches
  function signalBox(plot) {
    const vars = plot.vars.map((v, i) => ({ i, name: v.name, low: v.name.toLowerCase(), type: v.type })).slice(1);
    const input = h('input', {
      type: 'text', class: 'sim-expr', id: 'simExpr', spellcheck: 'false', autocomplete: 'off', role: 'combobox', 'aria-expanded': 'false',
      'aria-label': 'Plot a signal or an expression', placeholder: `Plot… (${vars.length} signals)`,
      title: 'Type part of a name to find a signal (↑ ↓ and Enter to plot it), or an expression such as V(out)-V(in).\n\n' + EXPR_HELP,
    });
    const list = h('div', { class: 'sig-list', role: 'listbox', hidden: true });
    let items = [], act = -1;
    const typeOf = v => (/current/.test(v.type) ? 'current' : /voltage/.test(v.type) ? 'voltage' : v.type);
    const show = () => {
      const raw = input.value.trim(), q = raw.toLowerCase();
      const words = q.split(/\s+/).filter(Boolean);
      const hit = words.length ? vars.filter(v => words.every(w => v.low.includes(w))) : vars;
      // names that start with what was typed (or with V(/I( and it) first; then every other match: scroll for all
      const starts = v => (v.low.startsWith(q) || v.low.replace(/^[vi]\w?\(/, '').startsWith(q) ? 0 : 1);
      items = hit.slice().sort((a, b) => starts(a) - starts(b) || a.low.length - b.low.length || (a.low < b.low ? -1 : 1));
      // the text itself as an expression, on top, unless it is exactly a signal's name
      if (raw && !vars.some(v => v.low === q)) items.unshift({ expr: raw });
      // highlighted (what Enter plots): the first matching signal, else the expression
      act = !raw ? -1 : hit.length ? (items[0].expr ? 1 : 0) : 0;
      const draw = () => list.replaceChildren(
        !raw ? h('div', { class: 'sig-hint muted' }, 'Type to find a signal, or an expression such as V(out)-V(in), V(out)*I(R1), db(V(out)/V(in)). All signals:') : null,
        ...items.map((v, k) => h('div', {
          class: 'sig-item' + (v.expr ? ' sig-expr' : '') + (k === act ? ' act' : ''), role: 'option',
          onmousedown: e => { e.preventDefault(); pick(v); },
        }, v.expr ? [h('span', null, 'ƒ  ', h('b', null, v.expr)), h('span', { class: 'muted' }, 'plot as expression')]
          : [h('span', null, v.name), h('span', { class: 'muted' }, typeOf(v))])),
        !hit.length && raw ? h('div', { class: 'sig-none muted' }, 'No signal has that in its name.') : null);
      draw();
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      show.draw = draw;
    };
    const pick = v => {
      if (v.expr) { if (addExpr(v.expr)) { input.value = ''; list.hidden = true; } return; }
      pinVar(v.i); input.value = ''; list.hidden = true;
    };
    const commit = () => {
      const q = input.value.trim();
      if (!q) return;
      const exact = vars.find(v => v.low === q.toLowerCase());
      if (exact) return pick(exact);
      if (act >= 0 && items[act]) return pick(items[act]);
      if (addExpr(q)) { input.value = ''; list.hidden = true; }
    };
    input.addEventListener('input', () => { input.classList.remove('bad'); const er = $('#simExprErr'); if (er) er.textContent = ''; show(); });
    input.addEventListener('focus', show);
    input.addEventListener('blur', () => setTimeout(() => { list.hidden = true; }, 150));
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (list.hidden) show();
        if (!items.length) return;
        e.preventDefault();
        act = (act + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        show.draw();
        const el = list.querySelectorAll('.sig-item')[act];
        if (el) el.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { list.hidden = true; }
    });
    // Enter plots; Add traces… is on the waveform panel and in the Simulate menu (D66)
    return h('span', { class: 'sig-wrap' }, input, list,
      h('span', { class: 'sim-err', id: 'simExprErr', role: 'status' }));
  }

  // The netlist file named in the results (LTspice writes its path as the title), e.g. "regulator.net".
  function sourceName(plot) {
    const t = String((plot && plot.title) || '').trim();
    const m = /([^\\/]+\.(?:net|cir|sp|spi|spice|asc))$/i.exec(t);
    return m ? m[1] : null;
  }

  const SERIES = () => [1, 2, 3, 4, 5, 6, 7, 8].map(i => cssv('--series-' + i));
  function pinKey(key, quiet) {
    const sim = state.sim, pane = Math.min(sim.activePane || 0, Math.max(1, sim.paneCount || 1) - 1);
    const inPane = sim.pinned.filter(p => (p.pane || 0) === pane);
    if (sim.pinned.some(p => p.key === key && (p.pane || 0) === pane)) return; // already in this pane
    if (inPane.length >= 8) { // eight colors per pane
      const er = $('#simExprErr');
      if (er) er.textContent = 'This pane has 8 traces: remove one, or add a pane (+ Pane).';
      return;
    }
    const colors = SERIES();
    sim.pinned.push({ key, pane, color: colors.find(x => !inPane.some(p => p.color === x)) || colors[0] });
    if (!quiet) renderWave();
  }
  // A signal picked from the results list: use the net/device key when the netlist has it.
  function pinVar(vi) { pinKey(keyForVar(vi)); }
  // the trace key of a result variable: the net/device key when the netlist has it
  function keyForVar(vi) {
    const info = simInfo(current());
    let key = 'var:' + vi;
    if (info) {
      for (const [k, i] of info.map.nets) if (i === vi) key = 'net:' + k;
      for (const [k, i] of info.map.devices) if (i === vi) key = 'dev:' + k;
    }
    return key;
  }
  // text -> trace key: a signal's name (as in the results) or an expression; throws with the reason (D61)
  function keyForText(text) {
    const sim = state.sim, plot = simPlot(), t = String(text).trim();
    if (!t) throw new Error('Nothing to plot.');
    const vi = plot.vars.findIndex((v, i) => i > 0 && v.name.toLowerCase() === t.toLowerCase());
    if (vi > 0) return keyForVar(vi);
    const ast = NetVizExpr.compile(t);
    NetVizExpr.evaluate(ast, { n: plot.points, x: plot.data[0], runs: plot.runs, complex: plot.complex, signal: (k, a, s) => exprSignal(plot, k, a, s) });
    if (!sim.exprs) { sim.exprs = new Map(); sim.exprCache = new Map(); sim.exprSeq = 0; }
    const id = ++sim.exprSeq;
    sim.exprs.set(id, { text: t, ast });
    return 'expr:' + id;
  }
  // what the expression box shows for a trace
  function textForKey(key) {
    const sim = state.sim, plot = simPlot(), info = simInfo(current());
    const i = key.indexOf(':'), type = key.slice(0, i), k = key.slice(i + 1);
    if (type === 'expr') { const d = sim.exprs && sim.exprs.get(+k); return d ? d.text : ''; }
    const vi = type === 'var' ? +k : !info ? null : type === 'net' ? info.map.nets.get(k) : info.map.devices.get(k);
    return vi != null && plot.vars[vi] ? plot.vars[vi].name : k;
  }
  // "V(out) V(in) V(out)-V(in)": several signals or expressions, split at spaces outside brackets; a space next to an
  // operator belongs to one expression ("V(out) - V(in)")
  function splitExprs(s) {
    const parts = [];
    let depth = 0, cur = '';
    for (const ch of String(s)) {
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
      if (/\s/.test(ch) && depth === 0) { if (cur) parts.push(cur); cur = ''; } else cur += ch;
    }
    if (cur) parts.push(cur);
    const out = [];
    for (const p of parts) {
      const prev = out[out.length - 1];
      if (prev != null && (/[-+*/^,]$/.test(prev) || /^[-+*/^,]/.test(p))) out[out.length - 1] = prev + ' ' + p;
      else out.push(p);
    }
    return out;
  }
  /* ----- expression traces (D50): math on the results, kept only until the results are cleared ----- */
  const EXPR_HELP = 'Math on the traces, plotted as a new trace. Signals: V(net), V(a,b), I(R1), Ic(Q1), Id(M1), or a trace name from the file (v1#branch); time.\n' +
    'Operators: + − * / ^ and brackets. Functions: abs, sqrt, exp, ln, log10, sin, cos, tan, atan, sgn, min(a,b), max(a,b), ' +
    'db, mag, re, im, ph (phase), ddt (derivative), idt (integral).\nExamples: V(out)-V(in) · V(out)*I(R1) · db(V(out)/V(in)) · idt(I(C1)).\nNot saved: it lasts until the results are cleared.';
  // the arrays an expression's V(...) / I(...) / name stands for
  let exprRec = null; // while set: collects the result variables an expression reads (for zoom detail)
  function exprSignal(plot, kind, args, text) {
    const c = current(), info = simInfo(c);
    const grab = vi => {
      if (exprRec) exprRec.add(vi);
      return { re: plot.complex ? plot.re[vi] : plot.data[vi], im: plot.complex ? plot.im[vi] : null };
    };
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
  function exprTrace(id, plot = simPlot()) {
    const sim = state.sim, def = sim && sim.exprs && sim.exprs.get(id);
    if (!def || !plot) return null;
    const ck = id + '|' + sim.pi + '|' + state.circuit + '|' + (plot.uid || 0);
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
    const pane = Math.min(sim.activePane || 0, Math.max(1, sim.paneCount || 1) - 1);
    if (sim.pinned.filter(p => (p.pane || 0) === pane).length >= 8) return fail('This pane has 8 traces: remove one, or add a pane (+ Pane).');
    let key;
    try { key = keyForText(text); } catch (e) { return fail(e.message); }
    if (er) er.textContent = '';
    pinKey(key);
    return true;
  }

  /* ----- trace editor (D61): like LTspice's Expression Editor: right-click or double-click a trace's name ----- */
  function modal(title, label) {
    const back = h('div', { class: 'modal-back' });
    const box = h('div', { class: 'modal', role: 'dialog', 'aria-label': label || title });
    back.append(box);
    document.body.append(back);
    const close = () => { back.remove(); };
    back.addEventListener('pointerdown', e => { if (e.target === back) close(); });
    back.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    box.append(h('h3', null, title));
    return { box, close };
  }
  function openTraceEditor(key, pane) {
    const sim = state.sim;
    const entry = sim.pinned.find(p => p.key === key && Math.min(p.pane || 0, Math.max(1, sim.paneCount || 1) - 1) === pane);
    if (!entry) return;
    const { box, close } = modal('Edit trace');
    const ta = h('textarea', { class: 'tr-expr', rows: 3, spellcheck: 'false', 'aria-label': 'Expression to plot' });
    ta.value = textForKey(key);
    let color = entry.color;
    const custom = h('input', { type: 'color', title: 'Any color', 'aria-label': 'Trace color', value: toHex(color) });
    const swatches = h('span', { class: 'tr-colors' });
    const drawSw = () => swatches.replaceChildren(...SERIES().map(c => h('button', {
      type: 'button', class: 'tr-sw' + (c === color ? ' on' : ''), style: `background:${c}`, title: c, 'aria-label': 'Color ' + c,
      onclick: () => { color = c; custom.value = toHex(c); drawSw(); },
    })), custom);
    custom.addEventListener('input', () => { color = custom.value; drawSw(); });
    drawSw();
    const err = h('div', { class: 'err', role: 'status' });
    const ok = () => {
      const text = ta.value.trim();
      let newKey = key;
      if (text !== textForKey(key)) {
        try { newKey = keyForText(text); } catch (e) { err.textContent = e.message; return; }
      }
      if (newKey !== key && sim.pinned.some(p => p !== entry && p.key === newKey && (p.pane || 0) === (entry.pane || 0))) {
        sim.pinned = sim.pinned.filter(p => p !== entry); // that trace is already in this pane
      } else { entry.key = newKey; entry.color = color; }
      close();
      renderWave();
    };
    const del = () => { sim.pinned = sim.pinned.filter(p => p !== entry); close(); renderWave(); };
    ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ok(); } });
    box.append(
      h('div', { class: 'row' }, 'Color', swatches),
      h('label', { class: 'tr-lab' }, 'Signal name or expression to plot (', h('code', null, 'V(out)'), ', ', h('code', null, 'I(R1)*2'), ', ', h('code', null, 'V(a)-V(b)'), '):'),
      ta, err,
      h('p', { class: 'muted tr-help' }, EXPR_HELP.split('\n').slice(0, 2).join(' ')),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'tr-del', onclick: del }, 'Delete this trace'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', onclick: close }, 'Cancel'),
        h('button', { type: 'button', class: 'primary', onclick: ok }, 'OK')));
    ta.focus();
    ta.select();
  }
  // a CSS color (hex or rgb()) as #rrggbb for <input type=color>
  function toHex(c) {
    const s = String(c || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s;
    if (/^#[0-9a-f]{3}$/i.test(s)) return '#' + s.slice(1).split('').map(x => x + x).join('');
    const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(s);
    return m ? '#' + [m[1], m[2], m[3]].map(v => (+v).toString(16).padStart(2, '0')).join('') : '#3b82f6';
  }

  /* ----- Add Traces (D61): like LTspice's window: filter, every signal, expressions to add ----- */
  function openAddTraces(pane) {
    const sim = state.sim, plot = simPlot();
    if (!sim || !plot || !plot.hasScale) return;
    if (pane != null) sim.activePane = pane;
    const { box, close } = modal('Add traces to plot' + ((sim.paneCount || 1) > 1 ? ` (pane ${(sim.activePane || 0) + 1})` : ''));
    box.classList.add('add-traces');
    const vars = plot.vars.slice(1).map(v => v.name);
    const filter = h('input', { type: 'text', spellcheck: 'false', 'aria-label': 'Only list traces matching', placeholder: 'e.g. n00  or  V(*out*)  or  I(R*' });
    const list = h('div', { class: 'at-list', role: 'listbox', 'aria-label': 'Available data' });
    const exprs = h('input', { type: 'text', class: 'at-exprs', spellcheck: 'false', 'aria-label': 'Expressions to add' });
    const err = h('div', { class: 'err', role: 'status' });
    const count = h('span', { class: 'muted' });
    const matcher = q => {
      if (!q) return () => true;
      if (q.includes('*') || q.includes('?')) {
        const re = new RegExp(q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'), 'i');
        return n => re.test(n);
      }
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      return n => words.every(w => n.toLowerCase().includes(w));
    };
    const draw = () => {
      const m = matcher(filter.value.trim()), shown = vars.filter(m);
      count.textContent = `${shown.length} of ${vars.length}`;
      list.replaceChildren(...shown.map(n => h('div', {
        class: 'at-item', role: 'option', title: 'Click: add to the expressions below · double-click: plot it now',
        onclick: () => { const v = exprs.value; exprs.value = v + (v && !/\s$/.test(v) ? ' ' : '') + n; exprs.focus(); },
        ondblclick: () => { plotList([n]); },
      }, n)));
    };
    const plotList = parts => {
      const bad = [];
      for (const p of parts) {
        try { pinKey(keyForText(p), true); } catch (e) { bad.push([p, e.message]); }
      }
      renderWave();
      if (bad.length) { exprs.value = bad.map(b => b[0]).join(' '); err.textContent = bad.map(b => `${b[0]}: ${b[1]}`).join(' · '); return false; }
      close();
      return true;
    };
    const ok = () => { const parts = splitExprs(exprs.value); if (!parts.length) { close(); return; } plotList(parts); };
    filter.addEventListener('input', draw);
    exprs.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
    filter.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
    box.append(
      h('div', { class: 'row' }, h('label', null, 'Only list traces matching ', filter), count),
      h('div', { class: 'at-head muted' }, 'Available data (click to add below, double-click to plot):'), list,
      h('label', { class: 'tr-lab' }, 'Expression(s) to add (space between them, e.g. ', h('code', null, 'V(out) V(in) V(out)-V(in)'), '):'), exprs, err,
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: close }, 'Cancel'), h('button', { type: 'button', class: 'primary', onclick: ok }, 'OK')));
    draw();
    filter.focus();
  }

  function traceFor(w, plot, info, c) {
    const i = w.key.indexOf(':'), type = w.key.slice(0, i), key = w.key.slice(i + 1);
    if (type === 'expr') {
      const r = exprTrace(+key, plot);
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
  function waveEmpty(text, extra) {
    waveBox.replaceChildren(h('div', { class: 'wv-empty' }, text, extra || null,
      state.waveMax ? h('button', { type: 'button', class: 'wv-btn wv-max', onclick: () => setWaveMax(false) }, 'Restore') : null));
  }

  function renderWave() {
    if (state.wave) { state.wave.destroy(); state.wave = null; }
    const sim = state.sim, plot = simPlot(), ideal = idealSource();
    if (!Wave || ((!sim || !plot) && !ideal)) {
      waveBox.hidden = true; waveHandle.hidden = true; waveBox.replaceChildren();
      document.body.classList.remove('has-wave');
      if (state.waveMax) { state.waveMax = false; document.body.classList.remove('wave-max'); }
      return;
    }
    waveBox.hidden = false; waveHandle.hidden = false;
    // the arrangements give the waveforms their place only when there are some (D65); beside the drawing they take
    // half its width, so the drawing is fitted again
    if (!document.body.classList.contains('has-wave')) {
      document.body.classList.add('has-wave');
      if (state.layout === 'beside') requestAnimationFrame(() => requestAnimationFrame(() => state.graph && state.graph.fit && state.graph.fit()));
    }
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
    const nPanes = Math.max(1, sim.paneCount || 1), active = Math.min(sim.activePane || 0, nPanes - 1);
    // what is plotted: what was added (by a click on the drawing, the Plot box or an expression); no preview (D60)
    const wanted = sim.pinned.slice();
    const sel = state.selected;
    // results kept by the helper and reduced to an overview: zoomed in, the plotted signals in full detail (D56)
    const P2 = zoomDetail(plot, wanted, info) || plot;
    const traces = [];
    for (const w of wanted) { const t = traceFor(w, P2, info, c); if (t) { t.pane = Math.min(w.pane || 0, nPanes - 1); traces.push(t); } }
    if (ideal) { // next to the simulated traces, on their time points
      traces.push({ key: 'ideal:' + ideal.d.key, label: ideal.d.name + ' (ideal)', y: Float64Array.from(P2.data[0], t => ideal.s.at(t)),
        unit: ideal.unit, color: colors.find(x => !traces.some(t => t.color === x)) || colors[0], pinned: true, pane: active });
    }
    if (!traces.length && nPanes === 1) {
      const what = sel ? (sel.startsWith('net:') ? `net ${sel.slice(4)}` : `device ${sel.slice(4)}`) : null;
      waveEmpty(what && !(sel.startsWith('net:') && c.nets[sel.slice(4)] && c.nets[sel.slice(4)].ground)
        ? `These results have no waveform for ${what}.`
        : state.waveMax ? 'Find a signal in the "Plot" box of the results bar, or go back to click a net or a device.' : 'Click a net or a device, or type a signal name in the "Plot" box above, to see its waveform here.',
      h('button', { type: 'button', class: 'wv-btn', title: 'A window listing every signal, with a filter and a line for expressions', onclick: () => openAddTraces(0) }, 'Add traces…'));
      return;
    }
    const s = scaleInfo(plot);
    const mounts = [];
    // panes share the x axis: zoom and cursor follow from one to the others (D59)
    const paneTools = k => () => [
      h('button', { type: 'button', class: 'wv-btn', title: 'Add a plot pane below (new signals go to the selected pane)', onclick: () => addPane(k) }, '+ Pane'),
      nPanes > 1 ? h('button', { type: 'button', class: 'wv-btn', title: 'Remove this pane and its traces', onclick: () => removePane(k) }, '− Pane') : null,
    ].filter(Boolean);
    const mountPane = (box, k, list) => Wave.mount(box, {
      x: P2.data[0], xUnit: s.unit, xName: s.name, logX: plot.type === 'ac', traces: list, cursor: mapIndex(plot, P2, sim.point),
      runs: runList(P2).runs, run: sim.run || 0, allRuns: sim.allRuns !== false, runColors: colors,
      csvName: (sim.name || 'results').replace(/\.raw$/i, '').replace(/[^\w.\- ]+/g, '_').slice(0, 60) + (nPanes > 1 ? '_pane' + (k + 1) : ''),
      xRange: sim.zoom || null,
      onZoom: r => { // the zoom stays while selecting other nets; reduced results get their detail once it settles
        sim.zoom = r;
        for (const m of mounts) if (m.k !== k && m.w) m.w.setRange(r);
        if (needsDetail(plot)) { clearTimeout(zoomTimer); zoomTimer = setTimeout(() => { if (state.sim === sim) renderWave(); }, 350); }
      },
      maximized: state.waveMax, onMaximize: on => setWaveMax(on, true),
      ...waveTools(sim),
      onCursor: i => setPoint(mapIndex(P2, plot, i)),
      onPin: pinKey,
      onRemove: key => {
        if (key.startsWith('ideal:')) { state.ideal = null; renderCard(); } else sim.pinned = sim.pinned.filter(p => !(p.key === key && Math.min(p.pane || 0, nPanes - 1) === k));
        renderWave();
      },
      dragTraces: nPanes > 1,
      extraTools: paneTools(k),
      moreItems: () => [
        { label: 'Add a plot pane below', title: 'New signals go to the selected pane', action: () => addPane(k) },
        { label: 'Remove this pane', title: 'Removes its traces too', disabled: nPanes < 2, action: () => removePane(k) },
      ],
      onEditTrace: key => openTraceEditor(key, k),
      onPlotMenu: () => openAddTraces(k),
    });
    if (nPanes === 1) {
      mounts.push({ k: 0, w: mountPane(waveBox, 0, traces) });
    } else {
      if (!state.waveH) waveBox.style.height = Math.round(Math.min(window.innerHeight * 0.62, 120 + 150 * nPanes)) + 'px';
      const col = h('div', { class: 'wv-panes' });
      waveBox.replaceChildren(col);
      for (let k = 0; k < nPanes; k++) {
        const box = h('div', { class: 'wv-pane' + (k === active ? ' active' : ''), dataset: { pane: k } });
        box.addEventListener('pointerdown', () => {
          if (sim.activePane === k) return;
          sim.activePane = k;
          for (const b of col.children) b.classList.toggle('active', +b.dataset.pane === k);
        }, true);
        box.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('text/x-netviz-trace')) { e.preventDefault(); box.classList.add('drop'); } });
        box.addEventListener('dragleave', () => box.classList.remove('drop'));
        box.addEventListener('drop', e => {
          const key = e.dataTransfer.getData('text/x-netviz-trace');
          box.classList.remove('drop');
          if (!key) return;
          e.preventDefault();
          moveTrace(key, k);
        });
        col.append(box);
        const list = traces.filter(t => t.pane === k);
        if (list.length) mounts.push({ k, w: mountPane(box, k, list) });
        else {
          box.append(h('div', { class: 'wv-empty wv-pane-empty' },
            `Pane ${k + 1} is empty. ${k === active ? 'New signals go here: click a net or type a name in the "Plot" box.' : 'Click it to plot new signals here,'} or drag a trace name into it.`,
            h('span', { class: 'wv-tools' },
              h('button', { type: 'button', class: 'wv-btn', title: 'Add signals or expressions to this pane', onclick: () => openAddTraces(k) }, 'Add traces…'),
              ...paneTools(k)())));
          box.addEventListener('contextmenu', e => { e.preventDefault(); openAddTraces(k); });
        }
      }
    }
    state.wave = {
      setCursor: i => { for (const m of mounts) m.w.setCursor(mapIndex(plot, P2, i)); },
      destroy: () => { for (const m of mounts) m.w.destroy(); },
    };
  }
  /* ----- plot panes (D59) ----- */
  function addPane(after) {
    const sim = state.sim;
    const n = Math.max(1, sim.paneCount || 1);
    for (const p of sim.pinned) if ((p.pane || 0) > after) p.pane++; // the new pane goes right below
    sim.paneCount = n + 1;
    sim.activePane = after + 1;
    renderWave();
  }
  function removePane(k) {
    const sim = state.sim;
    sim.pinned = sim.pinned.filter(p => (p.pane || 0) !== k);
    for (const p of sim.pinned) if ((p.pane || 0) > k) p.pane--;
    sim.paneCount = Math.max(1, (sim.paneCount || 1) - 1);
    sim.activePane = Math.min(sim.activePane || 0, sim.paneCount - 1);
    if (sim.paneCount === 1 && !state.waveH) waveBox.style.height = '';
    renderWave();
  }
  function moveTrace(key, k) {
    const sim = state.sim, p = sim.pinned.find(x => x.key === key && (x.pane || 0) !== k);
    if (!p) return;
    if (sim.pinned.some(x => x.key === key && (x.pane || 0) === k)) { // already there: just take it out of the other pane
      sim.pinned = sim.pinned.filter(x => x !== p);
      sim.activePane = k;
      renderWave();
      return;
    }
    const used = new Set(sim.pinned.filter(x => (x.pane || 0) === k).map(x => x.color));
    p.pane = k;
    if (used.has(p.color)) p.color = SERIES().find(x => !used.has(x)) || p.color;
    sim.activePane = k;
    renderWave();
  }
  /* ----- zoom detail of reduced results (D56) ----- */
  let detailCache = null, detailWant = null, detailSeq = 0, zoomTimer = 0;
  function needsDetail(plot) {
    const sim = state.sim, m = sim && sim.remote && sim.remote.plots && sim.remote.plots[sim.pi];
    return !!(m && m.reduced && plot && !plot.complex && plot.hasScale);
  }
  // signals the traces need (an expression: the ones it reads)
  function detailVars(wanted, info) {
    const vis = new Set();
    for (const w of wanted) {
      const i = w.key.indexOf(':'), type = w.key.slice(0, i), key = w.key.slice(i + 1);
      if (type === 'expr') {
        const sim = state.sim, plot = simPlot(), def = sim.exprs && sim.exprs.get(+key);
        if (!def) continue;
        exprRec = vis;
        try { NetVizExpr.evaluate(def.ast, { n: plot.points, x: plot.data[0], runs: plot.runs, complex: plot.complex, signal: (k, a, t) => exprSignal(plot, k, a, t) }); } catch (e) { /* what it read so far */ }
        exprRec = null;
      } else {
        const vi = type === 'var' ? +key : !info ? null : type === 'net' ? info.map.nets.get(key) : info.map.devices.get(key);
        if (vi != null) vis.add(vi);
      }
    }
    vis.delete(0);
    return [...vis].sort((a, b) => a - b);
  }
  // the plot to draw while zoomed: overview outside the window, the helper's detail inside; null: use the overview
  function zoomDetail(plot, wanted, info) {
    const sim = state.sim;
    if (!sim.zoom || !needsDetail(plot)) return null;
    const list = detailVars(wanted, info);
    if (!list.length) return null;
    const [a, b] = sim.zoom, base = [sim.remote.id, sim.pi, list.join(',')].join('|'), key = base + '|' + a + '|' + b;
    if (detailCache && detailCache.key === key) return detailCache.plot;
    if (detailWant !== key) {
      detailWant = key;
      Sim.bytes('detail', { id: sim.remote.id, plot: sim.pi, names: list.map(v => plot.vars[v].name), a, b, n: 2000 }).then(r => {
        if (detailWant !== key || state.sim !== sim) return;
        let merged = null;
        try { merged = r ? mergeDetail(plot, Raw.parse(r.buf).plots[0], list) : null; } catch (e) { console.warn(e); }
        detailCache = { key, base, plot: merged };
        if (merged) renderWave();
      }).catch(e => console.warn(e));
    }
    // while the new detail comes, the previous one (same signals) is better than the overview
    return detailCache && detailCache.base === base ? detailCache.plot : null;
  }
  const runsOfX = x => {
    const r = [];
    let s = 0;
    for (let i = 1; i < x.length; i++) if (x[i] < x[i - 1]) { r.push({ start: s, end: i - 1 }); s = i; }
    if (x.length) r.push({ start: s, end: x.length - 1 });
    return r;
  };
  function mergeDetail(plot, det, list) {
    if (!det || !det.data) return null;
    const X = plot.data[0], DX = det.data[0], pr = plot.runs, dr = runsOfX(DX);
    if (!pr || pr.length !== dr.length) return null;
    const col = list.map(v => det.vars.findIndex(dv => dv.name.toLowerCase() === plot.vars[v].name.toLowerCase()));
    if (col.some(k => k < 1)) return null;
    const xs = [], ys = list.map(() => []);
    const fromOverview = i => { xs.push(X[i]); list.forEach((v, k) => ys[k].push(plot.data[v][i])); };
    for (let r = 0; r < pr.length; r++) {
      const { start: s, end: e } = pr[r], { start: ds, end: de } = dr[r], a = DX[ds], b = DX[de];
      let i = s;
      for (; i <= e && X[i] < a; i++) fromOverview(i);
      for (let j = ds; j <= de; j++) { xs.push(DX[j]); col.forEach((c, k) => ys[k].push(det.data[c][j])); }
      while (i <= e && X[i] <= b) i++;
      for (; i <= e; i++) fromOverview(i);
    }
    const data = new Array(plot.vars.length);
    data[0] = Float64Array.from(xs);
    list.forEach((v, k) => { data[v] = Float64Array.from(ys[k]); });
    const m = Object.assign({}, plot, { data, re: null, im: null, points: xs.length, uid: ++detailSeq });
    m.runs = runsOfX(data[0]);
    return m;
  }
  // the same moment (x, run) in another plot of the same results
  function mapIndex(from, to, i) {
    if (from === to || i == null) return i;
    let r = from.runs.findIndex(x => i >= x.start && i <= x.end);
    if (r < 0) r = 0;
    const run = to.runs[Math.min(r, to.runs.length - 1)];
    if (!run) return 0;
    const xv = from.data[0][i], X = to.data[0];
    let lo = run.start, hi = run.end;
    while (lo < hi) { const m = (lo + hi) >> 1; if (X[m] < xv) lo = m + 1; else hi = m; }
    if (lo > run.start && Math.abs(X[lo - 1] - xv) <= Math.abs(X[lo] - xv)) lo--;
    return lo;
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
  // waveforms beside the drawing (D65): the same handle sets their width instead
  const reportPane = document.querySelector('.report-pane');
  const besideNow = () => document.body.classList.contains('lay-beside') && !waveBox.hidden && !state.waveMax;
  function setWaveWidth(px, save) {
    const w = Math.round(Math.max(240, Math.min(px, reportPane.clientWidth - 220)));
    reportPane.style.setProperty('--wave-w', w + 'px');
    if (save) { state.waveW = w; savePrefs(); }
  }
  if (state.waveW) reportPane.style.setProperty('--wave-w', state.waveW + 'px');
  function resetWave() {
    if (besideNow()) { reportPane.style.removeProperty('--wave-w'); state.waveW = 0; savePrefs(); } else resetWaveHeight();
  }
  waveHandle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    const side = besideNow();
    const x0 = e.clientX, y0 = e.clientY, h0 = waveBox.offsetHeight, w0 = waveBox.offsetWidth;
    waveHandle.setPointerCapture(e.pointerId);
    waveHandle.classList.add('dragging');
    const move = ev => (side ? setWaveWidth(w0 + (x0 - ev.clientX), false) : setWaveHeight(h0 + (y0 - ev.clientY), false));
    const up = () => {
      waveHandle.removeEventListener('pointermove', move);
      waveHandle.removeEventListener('pointerup', up);
      waveHandle.removeEventListener('pointercancel', up);
      waveHandle.classList.remove('dragging');
      if (side) setWaveWidth(waveBox.offsetWidth, true); else setWaveHeight(waveBox.offsetHeight, true);
    };
    waveHandle.addEventListener('pointermove', move);
    waveHandle.addEventListener('pointerup', up);
    waveHandle.addEventListener('pointercancel', up);
  });
  waveHandle.addEventListener('dblclick', resetWave);
  waveHandle.addEventListener('keydown', e => {
    const step = e.shiftKey ? 60 : 20, side = besideNow();
    const grow = side ? e.key === 'ArrowLeft' : e.key === 'ArrowUp', shrink = side ? e.key === 'ArrowRight' : e.key === 'ArrowDown';
    if (grow || shrink) {
      const d = grow ? step : -step;
      if (side) setWaveWidth(waveBox.offsetWidth + d, true); else setWaveHeight(waveBox.offsetHeight + d, true);
    } else if (e.key === 'Enter') resetWave();
    else return;
    e.preventDefault();
  });
  /* ----- netlist / drawing split: drag the handle between them (width remembered) (D52) ----- */
  const ED_MIN = 200, REPORT_MIN = 320, mainEl = document.querySelector('main'), colHandle = $('#colHandle');
  const edPane = document.querySelector('.editor-pane');
  function setEdWidth(px, save) {
    const total = mainEl.clientWidth;
    const w = Math.round(Math.max(ED_MIN, Math.min(px, total - REPORT_MIN)));
    mainEl.style.setProperty('--ed-w', w + 'px');
    if (save) { state.edW = w; savePrefs(); }
  }
  function resetEdWidth() { mainEl.style.removeProperty('--ed-w'); state.edW = 0; savePrefs(); }
  if (state.edW) setEdWidth(state.edW, false);
  // netlist on top (D65): the same handle sets the netlist's height
  const topNow = () => document.body.classList.contains('lay-top');
  function setEdHeight(px, save) {
    const h = Math.round(Math.max(90, Math.min(px, mainEl.clientHeight - 200)));
    mainEl.style.setProperty('--ed-h', h + 'px');
    if (save) { state.edH = h; savePrefs(); }
  }
  if (state.edH) mainEl.style.setProperty('--ed-h', state.edH + 'px');
  const resetEd = () => { if (topNow()) { mainEl.style.removeProperty('--ed-h'); state.edH = 0; savePrefs(); } else resetEdWidth(); };
  colHandle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    const top = topNow(), x0 = e.clientX, y0 = e.clientY, w0 = edPane.offsetWidth, h0 = edPane.offsetHeight;
    colHandle.setPointerCapture(e.pointerId);
    colHandle.classList.add('dragging'); document.body.classList.add('col-dragging');
    const move = ev => (top ? setEdHeight(h0 + (ev.clientY - y0), false) : setEdWidth(w0 + (ev.clientX - x0), false));
    const up = () => {
      colHandle.removeEventListener('pointermove', move);
      colHandle.removeEventListener('pointerup', up);
      colHandle.removeEventListener('pointercancel', up);
      colHandle.classList.remove('dragging'); document.body.classList.remove('col-dragging');
      if (top) setEdHeight(edPane.offsetHeight, true); else setEdWidth(edPane.offsetWidth, true);
    };
    colHandle.addEventListener('pointermove', move);
    colHandle.addEventListener('pointerup', up);
    colHandle.addEventListener('pointercancel', up);
  });
  colHandle.addEventListener('dblclick', resetEd);
  colHandle.addEventListener('keydown', e => {
    const step = e.shiftKey ? 80 : 24, top = topNow();
    const less = top ? e.key === 'ArrowUp' : e.key === 'ArrowLeft', more = top ? e.key === 'ArrowDown' : e.key === 'ArrowRight';
    if (less || more) {
      const d = more ? step : -step;
      if (top) setEdHeight(edPane.offsetHeight + d, true); else setEdWidth(edPane.offsetWidth + d, true);
    } else if (e.key === 'Enter') resetEd();
    else return;
    e.preventDefault();
  });
  // a narrower window must not squeeze the drawing below its minimum
  window.addEventListener('resize', () => { if (state.edW) setEdWidth(state.edW, false); });

  /* ----- arrangement of the panes (D65): waveforms below or beside the drawing, netlist on top, or no drawing ----- */
  const LAYOUTS = ['below', 'beside', 'top', 'nodraw'];
  const layoutSel = $('#layoutSel');
  function setLayout(name, save) {
    const l = LAYOUTS.includes(name) ? name : 'below';
    for (const x of LAYOUTS) document.body.classList.toggle('lay-' + x, x === l);
    layoutSel.value = l;
    colHandle.setAttribute('aria-orientation', l === 'top' ? 'horizontal' : 'vertical');
    waveHandle.setAttribute('aria-orientation', l === 'beside' ? 'vertical' : 'horizontal');
    if (save) {
      state.layout = l; savePrefs();
      // the drawing gets a new shape: show all of it again once the new arrangement has its size
      requestAnimationFrame(() => requestAnimationFrame(() => state.graph && state.graph.fit && state.graph.fit()));
    }
  }
  layoutSel.addEventListener('change', () => setLayout(layoutSel.value, true));
  setLayout(state.layout, false);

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
    closeAllTabs(); // another netlist
    state.circuit = TOP;
    setSrc(text, 0, 0);
    src.scrollTop = 0;
    src.scrollLeft = 0;
    run();
  }

  /* ----- undo / redo (D58): the netlist box's own history. The browser's is lost or wrong after NetViz changes the
     text itself (a whole-text replace came back wrong on Redo), so every change is recorded here instead:
     typing in steps of about a second, NetViz's own edits (open, sample, Symbol…, replace) one step each. ----- */
  function newHist() { return { states: [], i: -1, last: 0, kind: '', bytes: 0 }; }
  const hist = newHist(); // the netlist's; included files have their own (histOf)
  const HIST_MAX = 300, HIST_BYTES = 60e6;
  const histPush = (kind, merge) => histAdd(hist, { text: src.value, a: src.selectionStart, b: src.selectionEnd }, kind, merge);
  function histAdd(hist, s, kind, merge) {
    if (merge && hist.i >= 0 && hist.i === hist.states.length - 1 && hist.kind === kind && Date.now() - hist.last < 1000) {
      hist.bytes += s.text.length - hist.states[hist.i].text.length;
      hist.states[hist.i] = s; // same burst of typing: one step
    } else {
      for (const d of hist.states.splice(hist.i + 1)) hist.bytes -= d.text.length; // a new change drops what Redo had
      hist.states.push(s);
      hist.i = hist.states.length - 1;
      hist.bytes += s.text.length;
      while (hist.states.length > 2 && (hist.states.length > HIST_MAX || hist.bytes > HIST_BYTES)) { hist.bytes -= hist.states.shift().text.length; hist.i--; }
    }
    hist.kind = kind;
    hist.last = Date.now();
  }
  // replace the whole text (one undo step); selection a..b afterwards
  function setSrc(text, a, b) {
    if (!hist.states.length) histPush('start');
    const top = src.scrollTop, left = src.scrollLeft;
    src.value = text;
    src.setSelectionRange(a == null ? 0 : a, b == null ? (a == null ? 0 : a) : b);
    src.scrollTop = top;
    src.scrollLeft = left;
    histPush('edit');
  }
  function histGo(step) { // in the text in view
    const doc = state.doc, hist = doc ? histOf(doc) : mainHist, src = ed();
    const j = hist.i + step;
    if (j < 0 || j >= hist.states.length) return false;
    hist.i = j;
    hist.kind = '';
    const s = hist.states[j], top = src.scrollTop;
    src.value = s.text;
    src.setSelectionRange(s.a, s.b);
    src.scrollTop = top;
    if (doc) libTake();
    clearTimeout(timer);
    run();
    src.dispatchEvent(new CustomEvent('histchange'));
    return true;
  }
  const mainHist = hist;
  const undo = () => histGo(-1), redo = () => histGo(1);
  src.addEventListener('beforeinput', () => { if (!hist.states.length) histPush('start'); });
  const histKind = t => [/^delete/.test(t) ? 'del' : /^insert(Text|LineBreak)?$/.test(t) && !/paste|drop/i.test(t) ? 'type' : 'other', !/paste|drop|history/i.test(t)];
  src.addEventListener('input', e => histPush(...histKind(e.inputType || '')));
  libSrc.addEventListener('beforeinput', () => { const H = histOf(state.doc); if (!H.states.length) histAdd(H, libState(), 'start'); });
  libSrc.addEventListener('input', e => { histAdd(histOf(state.doc), libState(), ...histKind(e.inputType || '')); libTake(); });
  for (const b of [src, libSrc]) b.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (!mod || e.altKey) return;
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); } else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
  });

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
      state.libsEdited.delete(f.name);
      libHist.delete(f.name.toLowerCase());
      n++;
    }
    if (!n) return;
    saveLibs();
    renderLibCount();
    run();
  }
  function removeLib(name) {
    state.libs.delete(name);
    state.libsEdited.delete(name);
    libHist.delete(name.toLowerCase());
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
    if (!leaveOk()) return;
    setFileName(file.name, '', ''); // the browser does not say which folder it came from
    sampleSel.value = '';
    setText(text);
    markSaved();
  }
  // name shown above the netlist; dir: its folder when known (opened through the helper), '' when not;
  // path: the file Save writes to (opened or saved through the helper), '' when there is none (D58)
  // stamp: the version of that file on disk (D69)
  function setFileName(name, dir, path, stamp) {
    if ((dir || '') !== state.srcDir) { // another project: its own includes (after Save as, changed ones stay until they are saved)
      const keep = new Set(dirtyIncs().map(n => n.toLowerCase())), paths = new Set([...keep].map(n => state.diskPaths.get(n)));
      for (const n of [...state.diskLibs.keys()]) if (!keep.has(n.toLowerCase())) { state.diskLibs.delete(n); state.incSaved.delete(n.toLowerCase()); state.diskPaths.delete(n.toLowerCase()); }
      for (const p of [...state.diskStamps.keys()]) if (!paths.has(p)) state.diskStamps.delete(p);
      incTried.clear();
    }
    state.srcStamp = stamp || '';
    disk.kept = '';
    hideDiskBar();
    state.srcDir = dir || '';
    state.srcPath = path || '';
    state.fileName = name || '';
    renderFileName();
  }
  const hashText = t => {
    let x = 0x811c9dc5;
    for (let i = 0; i < t.length; i++) { x ^= t.charCodeAt(i); x = Math.imul(x, 0x01000193); }
    return (x >>> 0).toString(36) + ':' + t.length;
  };
  const isDirty = () => !!state.fileName && !/^sample: /.test(state.fileName) && hashText(src.value) !== state.savedHash;
  function renderFileName() {
    const el = $('#fileName'), dirty = isDirty();
    el.textContent = state.fileName || 'Netlist';
    document.title = (state.fileName ? state.fileName.replace(/^sample: /, '') + ' – ' : '') + 'NetViz';
    el.classList.toggle('dirty', dirty);
    $('#reloadBtn').hidden = !canReload();
    el.title = (state.srcPath || (state.srcDir ? state.srcDir + '\\' + state.fileName : '')) + (dirty ? '\nChanged since it was last saved (Ctrl+S saves)' : '');
  }
  /* ----- files changed by other programs (D69): the page asks the helper every few seconds whether the netlist or a
     file it includes is another version now. Changed files are taken over by themselves; the netlist only when there are
     no unsaved changes here, else a bar asks. ----- */
  const disk = { busy: false, seen: '', kept: '', bar: '', off: false, barInc: null, incKept: new Map() }; // barInc: the included file the bar asks about
  const diskBar = $('#diskBar');
  const canReload = () => !!(simStatus && (state.srcPath || state.srcDir));
  function hideDiskBar() { disk.bar = ''; disk.barInc = null; diskBar.hidden = true; }
  const diskText = s => String(s).replace(/\r\n?/g, '\n'); // as the text box holds it
  // the netlist file as it is now, into the text box (one undo step). force: also over unsaved changes.
  // Returns 'new', 'same', 'ask' (the bar was shown) or 'error'
  async function takeFile(force) {
    const path = state.srcPath;
    const r = await Sim.api('reload', { path });
    if (path !== state.srcPath) return 'same'; // another file was opened meanwhile
    if (r.error) { edMsg(r.error, true); return 'error'; }
    const text = diskText(r.text), hash = hashText(text);
    if (text !== src.value && !force && isDirty()) {
      if (hash !== state.savedHash) { disk.bar = r.stamp; disk.barInc = null; diskBar.hidden = false; $('#diskBarText').textContent = `${state.fileName} was changed by another program, and you have unsaved changes here.`; return 'ask'; }
      state.srcStamp = r.stamp; // only its time changed
      save();
      return 'same';
    }
    state.srcStamp = r.stamp;
    state.savedHash = hash;
    disk.kept = '';
    hideDiskBar();
    if (text === src.value) { renderFileName(); save(); return 'same'; }
    clearTimeout(timer);
    setSrc(text, Math.min(src.selectionStart, text.length), Math.min(src.selectionEnd, text.length));
    run();
    src.dispatchEvent(new CustomEvent('histchange')); // the matches of an open Find bar
    return 'new';
  }
  // the included files as they are now; returns the names of those that changed
  // force: lower-case names of files to take although they have unsaved changes here (true: all)
  async function takeIncludes(force) {
    if (!state.srcDir || !state.ir) return [];
    const top = state.ir.includes.filter(e => !e.from && e.path && !(e.file && state.libs.has(e.file))).map(e => e.path);
    const paths = [...new Set([...state.diskStamps.keys(), ...top])], dir = state.srcDir;
    if (!paths.length) return [];
    const r = await Sim.api('includes', { dir, paths });
    if (dir !== state.srcDir) return [];
    const changed = [];
    for (const [name, f] of Object.entries((r && r.files) || {})) {
      const k = name.toLowerCase(), old = state.diskPaths.get(k), text = diskText(f.text);
      if (isLibDirty(name) && !(force && (force === true || force.has(k)))) {
        if (text === state.incSaved.get(k)) state.diskStamps.set(f.path, f.stamp || ''); // only its time changed
        else if (diskBar.hidden) {
          disk.barInc = { name, path: f.path, stamp: f.stamp || '' };
          $('#diskBarText').textContent = `${name} was changed by another program, and you have unsaved changes to it here.`;
          diskBar.hidden = false;
        }
        continue;
      }
      if (old && old !== f.path) state.diskStamps.delete(old);
      if (state.diskLibs.get(name) !== text) {
        changed.push(name);
        const H = libHist.get(k); // one Undo step
        if (H && H.states.length) histAdd(H, { text, a: 0, b: 0 }, 'edit');
      }
      state.diskLibs.set(name, text);
      state.incSaved.set(k, text);
      state.diskPaths.set(k, f.path);
      state.diskStamps.set(f.path, f.stamp || '');
    }
    state.incMissing = (r && r.missing) || [];
    if (changed.length) run();
    return changed;
  }
  const diskNote = (main, incs) => {
    const names = [main === 'new' ? state.fileName : null, ...incs].filter(Boolean);
    return names.length > 3 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more files` : names.join(', ');
  };
  // File ▸ Reload from disk, F5, the ⟳ button
  async function reloadFiles() {
    if (!simChecked) await refreshSimStatus();
    if (!canReload()) { edMsg('Reloading needs NetViz started with NetViz.bat and the netlist opened with File ▸ Open netlist…', true); return; }
    if (state.srcPath && isDirty() && !confirm(`${state.fileName} has unsaved changes here.\n\nReplace them with the file on disk? (Ctrl+Z brings them back.)`)) return;
    const inc = dirtyIncs();
    if (inc.length && !confirm(`${inc.join(', ')} ${inc.length > 1 ? 'have' : 'has'} unsaved changes here.\n\nReplace them with the text on disk? (Ctrl+Z in the tab of the file brings them back.)`)) return;
    try {
      const main = state.srcPath ? await takeFile(true) : 'same';
      const incs = await takeIncludes(true);
      if (main === 'error') return;
      const what = diskNote(main, incs);
      edMsg(what ? `Reloaded ${what}` : 'Reloaded: nothing has changed on disk.');
    } catch (e) { edMsg(`The helper did not answer (${e.message}). Start NetViz again with NetViz.bat.`, true); }
  }
  async function checkDisk() {
    if (disk.busy || disk.off || document.hidden || !canReload()) return;
    // not under an open window or menu, or while something is being dragged
    if (document.querySelector('.modal-back, .mn-pop, .part-menu, .dragging, .s-boxsel, svg.schem.moving, svg.schem.panning')) return;
    disk.busy = true;
    try {
      const path = state.srcPath, incs = [...state.diskStamps.keys()];
      if (!path && !incs.length) return;
      const r = await Sim.api('check', { paths: [path, ...incs].filter(Boolean) });
      if (!r || !r.ok || path !== state.srcPath) return;
      const now = p => r.stamps[p]; // empty: not there (perhaps just being replaced)
      const mainNew = !!path && !!now(path) && now(path) !== state.srcStamp && !(isDirty() && (now(path) === disk.kept || now(path) === disk.bar));
      const asked = p => [disk.incKept.get(p), disk.barInc && disk.barInc.path === p ? disk.barInc.stamp : ''].includes(now(p)) && dirtyIncs().some(n => state.diskPaths.get(n.toLowerCase()) === p);
      const incNew = incs.filter(p => now(p) && now(p) !== state.diskStamps.get(p) && !asked(p));
      if (!mainNew && !incNew.length) { disk.seen = ''; return; }
      // a file may still be being written: act when two checks in a row agree
      const key = JSON.stringify([mainNew && now(path), incNew.map(p => [p, now(p)])]);
      if (key !== disk.seen) { disk.seen = key; setTimeout(checkDisk, 700); return; }
      disk.seen = '';
      const main = mainNew ? await takeFile(false) : 'same';
      const what = diskNote(main, incNew.length ? await takeIncludes() : []);
      if (what) edMsg(`Changed on disk, reloaded: ${what}`);
    } catch (e) { disk.off = true; // the helper is gone: ask again when the window is used again
    } finally { disk.busy = false; }
  }
  setInterval(checkDisk, 2500);
  const diskWake = () => { disk.off = false; checkDisk(); };
  window.addEventListener('focus', diskWake);
  document.addEventListener('visibilitychange', diskWake);
  $('#diskReload').addEventListener('click', async () => {
    const b = disk.barInc;
    if (b) {
      hideDiskBar();
      if ((await takeIncludes(new Set([b.name.toLowerCase()])).catch(() => [])).length) edMsg(`Reloaded ${b.name}. Ctrl+Z in its tab brings your changes back.`);
      return;
    }
    if (await takeFile(true).catch(() => 'error') === 'new') edMsg('Reloaded. Ctrl+Z brings your changes back.');
  });
  $('#diskKeep').addEventListener('click', () => { if (disk.barInc) disk.incKept.set(disk.barInc.path, disk.barInc.stamp); else disk.kept = disk.bar; hideDiskBar(); });
  $('#reloadBtn').addEventListener('click', reloadFiles);
  document.addEventListener('keydown', e => { // F5: the files, not the page (which would bring back the old text)
    if (e.key !== 'F5' || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || !canReload()) return;
    e.preventDefault();
    if (!e.repeat && !document.querySelector('.modal-back')) reloadFiles();
  });

  function markSaved() { state.savedHash = hashText(src.value); renderFileName(); save(); }
  // Open file…: through the helper's own file window when NetViz was started with NetViz.bat (then the folder is known)
  async function openDialog() {
    if (!simChecked) await refreshSimStatus();
    if (!simStatus) { fileInput.click(); return; }
    const r = await Sim.api('open', { dir: state.srcDir }).catch(() => null);
    if (!r || r.error) { fileInput.click(); return; }
    if (!r.path || !leaveOk()) return; // cancelled
    setFileName(r.name, r.dir, r.path, r.stamp);
    sampleSel.value = '';
    setText(r.text);
    markSaved();
  }

  /* ----- saving (D58): to the file itself through the helper; without it, as a download ----- */
  let edMsgTimer = 0;
  function edMsg(text, bad) {
    const el = $('#edMsg');
    el.textContent = text;
    el.classList.toggle('bad', !!bad);
    el.title = text;
    clearTimeout(edMsgTimer);
    edMsgTimer = setTimeout(() => { el.textContent = ''; }, bad ? 12000 : 6000);
  }
  const plainName = () => (state.fileName && !/^sample: /.test(state.fileName) ? state.fileName : 'netlist.cir');
  const saveFile = as => (state.doc ? saveLib(state.doc, as) : saveNetlist(as)); // the text in view
  async function saveNetlist(as) {
    if (!simChecked) await refreshSimStatus();
    const text = src.value;
    if (!simStatus) { downloadNetlist(text); return; }
    const fail = e => ({ error: `The helper did not answer (${e.message}). Start NetViz again with NetViz.bat.` });
    let r = null;
    if (!as && state.srcPath) {
      r = await Sim.api('save', { path: state.srcPath, text, base: state.srcStamp }).catch(fail);
      if (r.conflict) {
        if (!confirm(`${state.fileName} was changed on disk after NetViz opened it (by another program?).\n\nOverwrite it with the text in NetViz?`)) { edMsg('Not saved.'); return; }
        r = await Sim.api('save', { path: state.srcPath, text, force: true }).catch(fail);
      }
      if (r.needSaveAs) as = true; // a file this helper did not open (e.g. from before a restart): ask where
    } else as = true;
    if (as) r = await Sim.api('saveas', { dir: state.srcDir, name: plainName(), from: state.srcPath, text }).catch(fail);
    if (r.error) { edMsg(r.error, true); return; }
    if (!r.path) return; // cancelled
    setFileName(r.name, r.dir, r.path, r.stamp);
    sampleSel.value = '';
    markSaved();
    edMsg('Saved ' + r.path);
  }
  function download(file, text) {
    const name = file.replace(/[^\w.\- ]+/g, '_');
    const a = h('a', { href: URL.createObjectURL(new Blob([text.replace(/\n/g, '\r\n')], { type: 'text/plain' })), download: name });
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    return name;
  }
  function downloadNetlist(text) {
    const name = download(plainName(), text);
    markSaved();
    edMsg(`Downloaded ${name}. To save into the file itself, start NetViz with NetViz.bat.`);
  }
  $('#saveBtn').addEventListener('click', () => saveFile(false));
  $('#saveAsBtn').addEventListener('click', () => saveFile(true));
  $('#undoBtn').addEventListener('click', () => { undo(); ed().focus(); });
  $('#redoBtn').addEventListener('click', () => { redo(); ed().focus(); });
  window.addEventListener('beforeunload', e => { if ((isDirty() && state.srcPath) || dirtyIncs().length) { e.preventDefault(); e.returnValue = ''; } });

  /* ----- find and replace (D58) ----- */
  const findBar = $('#findBar'), findIn = $('#findIn'), replIn = $('#replIn'), findCount = $('#findCount'), hlFind = $('#hlFind');
  const findCase = $('#findCase'), findWord = $('#findWord'), findRe = $('#findRe');
  const fnd = { list: [], cur: -1, starts: [0] };
  const PADX = 12; // the text box's left padding (style.css)
  let charW = 0;
  function measureChar() {
    const cs = getComputedStyle(src), cx = document.createElement('canvas').getContext('2d');
    cx.font = `${cs.fontSize} ${cs.fontFamily}`;
    charW = cx.measureText('M'.repeat(20)).width / 20;
  }
  function findRegex() {
    const q = findIn.value;
    if (!q) return null;
    let pat = findRe.checked ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (findWord.checked) pat = '\\b(?:' + pat + ')\\b';
    try { return new RegExp(pat, 'gm' + (findCase.checked ? '' : 'i')); } catch (e) { return 'bad'; }
  }
  const lineOf = pos => { let lo = 0, hi = fnd.starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (fnd.starts[m] <= pos) lo = m; else hi = m - 1; } return lo; };
  const visCol = (t, from, to) => { let c = 0; for (let i = from; i < to; i++) c = t[i] === '\t' ? c + 8 - (c % 8) : c + 1; return c; };
  function findAll(near) {
    const re = findRegex(), t = ed().value;
    findIn.classList.toggle('bad', re === 'bad');
    fnd.list = [];
    fnd.starts = [0];
    for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) fnd.starts.push(i + 1);
    if (re && re !== 'bad') {
      let m;
      while ((m = re.exec(t)) && fnd.list.length < 5000) {
        if (!m[0].length) { re.lastIndex++; continue; }
        fnd.list.push({ a: m.index, b: m.index + m[0].length });
      }
    }
    const at = near != null ? near : ed().selectionStart;
    const k = fnd.list.findIndex(x => x.a >= at);
    fnd.cur = fnd.list.length ? (k < 0 ? 0 : k) : -1;
    drawFind();
  }
  function drawFind() {
    const n = fnd.list.length;
    findCount.textContent = !findIn.value ? '' : n ? `${fnd.cur + 1} of ${n >= 5000 ? '5000+' : n}` : 'No matches';
    if (findBar.hidden || !n) { hlFind.replaceChildren(); return; }
    if (!charW) measureChar();
    const box = ed(), t = box.value, first = Math.floor((box.scrollTop - PAD) / LH) - 2, last = first + Math.ceil(box.clientHeight / LH) + 4;
    const frag = document.createDocumentFragment();
    fnd.list.forEach((m, i) => {
      const ln = lineOf(m.a);
      if (ln < first || ln > last) return;
      const ls = fnd.starts[ln], le = ln + 1 < fnd.starts.length ? fnd.starts[ln + 1] - 1 : t.length;
      const c0 = visCol(t, ls, m.a), c1 = visCol(t, ls, Math.min(m.b, le));
      frag.append(h('div', { class: 'm' + (i === fnd.cur ? ' cur' : ''), style: `left:${PADX + c0 * charW}px;top:${PAD + ln * LH}px;width:${Math.max(3, (c1 - c0) * charW)}px` }));
    });
    hlFind.replaceChildren(frag);
    hlFind.style.transform = `translate(${-box.scrollLeft}px,${-box.scrollTop}px)`;
  }
  function gotoMatch(i, focusText) {
    const n = fnd.list.length;
    if (!n) { drawFind(); return; }
    fnd.cur = ((i % n) + n) % n;
    const m = fnd.list[fnd.cur], ln = lineOf(m.a);
    if (!charW) measureChar();
    const box = ed(), top = PAD + ln * LH;
    if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 2 * LH) box.scrollTop = Math.max(0, top - box.clientHeight / 3);
    const x = PADX + visCol(box.value, fnd.starts[ln], m.a) * charW;
    if (x < box.scrollLeft + PADX || x > box.scrollLeft + box.clientWidth - 60) box.scrollLeft = Math.max(0, x - box.clientWidth / 3);
    box.setSelectionRange(m.a, m.b);
    if (focusText) box.focus();
    syncScroll();
    drawFind();
  }
  // an edit Undo can take back (one step)
  function editRange(a, b, text) {
    const t = ed().value;
    (state.doc ? setLib : setSrc)(t.slice(0, a) + text + t.slice(b), a + text.length);
    run();
  }
  function replaceOne() {
    if (state.doc && libSrc.readOnly) { edMsg(readOnlyHint(), true); return; }
    const re = findRegex();
    if (!re || re === 'bad' || !fnd.list.length) return;
    const m = fnd.list[fnd.cur], found = ed().value.slice(m.a, m.b);
    const rep = findRe.checked ? found.replace(new RegExp(re.source, re.flags.replace('g', '')), replIn.value) : replIn.value;
    editRange(m.a, m.b, rep);
    findAll(m.a + rep.length);
    gotoMatch(fnd.cur);
    replIn.focus();
  }
  function replaceAll() {
    if (state.doc && libSrc.readOnly) { edMsg(readOnlyHint(), true); return; }
    const re = findRegex();
    if (!re || re === 'bad') return;
    const t = ed().value;
    let n = 0;
    const nt = t.replace(re, (...args) => {
      n++;
      if (!findRe.checked) return replIn.value;
      const m0 = args[0];
      return m0.replace(new RegExp(re.source, re.flags.replace('g', '')), replIn.value);
    });
    if (nt === t) { edMsg('Nothing to replace.'); return; }
    editRange(0, t.length, nt); // one step for Undo
    findAll(0);
    edMsg(`Replaced ${n} match${n === 1 ? '' : 'es'} (Ctrl+Z takes it back).`);
    replIn.focus();
  }
  function openFind(focusReplace) {
    const wasHidden = findBar.hidden;
    findBar.hidden = false;
    const box = ed(), sel = box.value.slice(box.selectionStart, box.selectionEnd);
    if (sel && !sel.includes('\n') && sel.length < 200 && document.activeElement === box) findIn.value = sel;
    findAll(box.selectionStart);
    if (focusReplace && findIn.value) replIn.focus(); else { findIn.focus(); findIn.select(); }
    if (wasHidden && fnd.list.length) gotoMatch(fnd.cur);
  }
  function closeFind() { findBar.hidden = true; hlFind.replaceChildren(); ed().focus(); }
  $('#findBtn').addEventListener('click', () => (findBar.hidden ? openFind(false) : closeFind()));
  $('#findClose').addEventListener('click', closeFind);
  $('#findNext').addEventListener('click', () => gotoMatch(fnd.cur + 1));
  $('#findPrev').addEventListener('click', () => gotoMatch(fnd.cur - 1));
  $('#replOne').addEventListener('click', replaceOne);
  $('#replAll').addEventListener('click', replaceAll);
  findIn.addEventListener('input', () => { findAll(ed().selectionStart); if (fnd.list.length) gotoMatch(fnd.cur); });
  for (const c of [findCase, findWord, findRe]) c.addEventListener('change', () => { findAll(ed().selectionStart); if (fnd.list.length) gotoMatch(fnd.cur); });
  findIn.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); gotoMatch(fnd.cur + (e.shiftKey ? -1 : 1)); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  replIn.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); replaceOne(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  for (const b of [src, libSrc]) b.addEventListener('scroll', () => { if (!findBar.hidden) drawFind(); });
  for (const b of [src, libSrc]) b.addEventListener('histchange', () => { if (!findBar.hidden) findAll(ed().selectionStart); });
  let findTimer = 0;
  for (const b of [src, libSrc]) b.addEventListener('input', () => {
    if (findBar.hidden) return;
    clearTimeout(findTimer);
    findTimer = setTimeout(() => findAll(ed().selectionStart), 150);
  });
  document.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (mod && k === 's') { e.preventDefault(); saveFile(e.shiftKey); return; }
    const inEditor = document.querySelector('.editor-pane').contains(document.activeElement);
    if (mod && !e.shiftKey && !e.altKey && (k === 'f' || k === 'h') && inEditor) { e.preventDefault(); openFind(k === 'h'); return; }
    if (e.key === 'F3' && !findBar.hidden) { e.preventDefault(); gotoMatch(fnd.cur + (e.shiftKey ? -1 : 1)); }
  });

  let timer = 0;
  for (const b of [src, libSrc]) b.addEventListener('input', refreshSyntax);
  new ResizeObserver(() => { drawGutter(); drawSyntax(); }).observe(src);
  for (const b of [src, libSrc]) b.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 200); });
  for (const b of [src, libSrc]) b.addEventListener('scroll', syncScroll);
  gutter.addEventListener('click', e => {
    const line = +(e.target.dataset && e.target.dataset.line);
    if (!line) return;
    state.tab = 'checks';
    renderCounts();
    renderView();
    goLines([[line, line, state.doc]]);
    const li = view.querySelector(state.doc ? `li[data-at="${CSS.escape(state.doc + ':' + line)}"]` : `li[data-line="${line}"]`);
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
  for (const b of [src, libSrc]) {
    b.addEventListener('click', e => { if ((e.ctrlKey || e.metaKey) && goToDefinition()) return; caretSync(true); });
    b.addEventListener('keydown', e => { if (e.key === 'F12' && goToDefinition()) e.preventDefault(); });
    b.addEventListener('keyup', e => {
      if (/^(Arrow|Page|Home|End)/.test(e.key)) caretSync();
    });
  }
  libSrc.addEventListener('keydown', e => {
    if (libSrc.readOnly && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key.length === 1 || /^(Enter|Backspace|Delete)$/.test(e.key))) edMsg(readOnlyHint(), true);
  });
  titleChk.addEventListener('change', run);
  dialectSel.addEventListener('change', run);
  $('#openBtn').addEventListener('click', openDialog);
  fileInput.addEventListener('change', () => { openFile(fileInput.files[0]); fileInput.value = ''; });
  sampleSel.append(...SAMPLES.map(s => h('option', { value: s.id }, s.name)));
  sampleSel.addEventListener('change', () => {
    const s = SAMPLES.find(x => x.id === sampleSel.value);
    if (!s) return;
    if (!leaveOk()) { sampleSel.value = ''; return; }
    setFileName('sample: ' + s.name, '', '');
    setText(s.text);
    markSaved();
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
  $('#rawBtn').addEventListener('click', () => openResultsDialog());
  $('#rawInput').addEventListener('change', e => { openFiles(e.target.files); e.target.value = ''; });

  /* ---------------- simulate through the local helper, serve.py started by NetViz.bat (D53, D54) ---------------- */
  const Sim = window.NetVizSim;
  const SIM_LABEL = { ngspice: 'ngspice', ltspice: 'LTspice' };
  const simBtn = $('#simBtn');
  let simStatus = null, simChecked = false; // the helper's answer (paths, whether they work); null: no helper

  async function refreshSimStatus() {
    simStatus = await Sim.helper();
    simChecked = true;
    renderSimBtn();
    loadIncludes(); // the netlist was drawn before the helper answered
    renderFileName();
    checkDisk(); // changed while NetViz was closed?
    return simStatus;
  }
  // the chosen simulator, or (auto) the netlist's dialect, falling back to whichever one is set up
  function simChoice() {
    if (state.simUse === 'ngspice' || state.simUse === 'ltspice') return state.simUse;
    const okFor = s => !!(simStatus && simStatus[s] && simStatus[s].ok);
    const want = state.ir && state.ir.dialect === 'ltspice' ? 'ltspice' : 'ngspice', other = want === 'ltspice' ? 'ngspice' : 'ltspice';
    return okFor(want) || !okFor(other) ? want : other;
  }
  const fmtBytes = n => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(0) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' kB');
  function renderSimBtn() {
    const b = state.simBusy;
    simBtn.classList.toggle('busy', !!b);
    if (!b) { simBtn.textContent = simStatus ? `▶ Simulate · ${SIM_LABEL[simChoice()]}` : '▶ Simulate'; return; }
    const secs = Math.floor((Date.now() - b.t0) / 1000);
    if (b.phase === 'reading') {
      simBtn.textContent = `Reading results ${Math.round((b.read || 0) * 100)}%`;
    } else {
      const pct = b.tNow != null && b.tStop ? ` · ${Math.min(100, Math.round(100 * b.tNow / b.tStop))}%` : '';
      simBtn.textContent = `■ Stop · ${SIM_LABEL[b.sim] || 'results'} ${secs} s${pct}`;
    }
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function simulate() {
    if (state.simBusy) { if (state.simBusy.phase !== 'reading') Sim.api('stop', {}).catch(() => {}); return; }
    if (!simStatus) await refreshSimStatus();
    if (!simStatus) { openSimSettings(); return; }
    const sim = simChoice();
    if (!simStatus[sim].ok) { openSimSettings(sim); return; }
    // the simulator reads included files from disk: unsaved changes to them would not count
    const unsaved = dirtyIncs().filter(n => state.ir.includes.some(i => i.file && i.file.toLowerCase() === n.split(/[\\/]/).pop().toLowerCase()));
    if (unsaved.length) {
      if (!confirm(`${unsaved.join(', ')} ${unsaved.length > 1 ? 'have' : 'has'} unsaved changes, and the simulator reads included files from disk.\n\nSave and simulate?`)) return;
      for (const n of unsaved) if (!(await saveLib(n))) return;
    }
    // the simulator always reads the first line as the title: add one when the text starts with a circuit line
    let text = src.value, shift = 0;
    if (!titleChk.checked) { text = '* NetViz run\n' + text; shift = 1; }
    let start;
    try { start = await Sim.api('run', { sim, netlist: text, libs: Object.fromEntries(state.libs), edited: [...state.libsEdited], folder: state.srcDir, saveTo: state.srcPath }); } catch (e) {
      start = { error: `The helper stopped answering (${e.message}). Start NetViz again with NetViz.bat.` };
    }
    if (!start.ok) { await finishRun(start, sim, shift); return; }
    const p = await followRun({ sim, id: start.id, tStop: P.tranStop(state.ir.directives) });
    await finishRun(p.error ? p : Object.assign({}, p.result, { overviewOf: p.plots }), sim, shift);
  }

  // Wait for a run (or a results file the helper reads), showing its results while they are written (D56)
  async function followRun(b) {
    state.simBusy = Object.assign({ t0: Date.now(), phase: 'running' }, b);
    renderSimBtn();
    renderCounts();
    if (state.tab === 'output') renderView();
    let lastLive = 0, liveBusy = false, lastBytes = 0, out;
    for (;;) {
      await sleep(600);
      let p;
      try { p = await Sim.api('poll?id=' + encodeURIComponent(b.id)); } catch (e) {
        out = { error: `The helper stopped answering (${e.message}). Start NetViz again with NetViz.bat.` };
        break;
      }
      if (!p.ok) { out = { error: p.error || 'The helper lost this run.' }; break; }
      const busy = state.simBusy;
      busy.phase = p.state;
      busy.read = p.progress;
      if (p.state === 'running' && p.liveBytes > lastBytes && !liveBusy && Date.now() - lastLive > 1500) {
        liveBusy = true;
        lastBytes = p.liveBytes;
        lastLive = Date.now();
        Sim.bytes('live?id=' + encodeURIComponent(b.id)).then(r => {
          if (!r || !state.simBusy || state.simBusy.id !== b.id || state.simBusy.phase !== 'running') return;
          const last = r.info && r.info.length ? r.info[r.info.length - 1] : null;
          if (last && last.type === 'tran') busy.tNow = last.last;
          applyResults(r.buf, `live: ${SIM_LABEL[b.sim] || ''} running${last ? `, ${last.points.toLocaleString()} points so far` : ''}`, { live: true });
        }).catch(() => {}).finally(() => { liveBusy = false; });
      }
      renderSimBtn();
      if (p.state === 'done') { out = p; break; }
    }
    state.simBusy = null;
    renderSimBtn();
    return out;
  }

  // the results after a run: the helper's overview of them (all signals, a few thousand points; detail on zoom)
  async function loadOverview(res, label) {
    const r = await Sim.bytes('overview?id=' + encodeURIComponent(res.id));
    if (!r) throw new Error('The helper has no results for this run.');
    const info = r.info || [];
    const main = info.find(x => x.type === 'tran') || info[0];
    const note = main && main.reduced ? `, ${main.points.toLocaleString()} points: overview, zoom in for detail` : '';
    if (!applyResults(r.buf, `${res.raw} (${label}${note})`, { remote: { id: res.id, plots: info } })) throw new Error(state.sim.error);
  }

  async function finishRun(res, sim, shift) {
    const sr = { sim, at: new Date(), res, problems: [], failed: false, loaded: '' };
    const add = (severity, text, first) => sr.problems[first ? 'unshift' : 'push']({ severity, text, line: 0, context: '' });
    if (res.error) {
      sr.failed = true;
      add('error', res.error);
      if (res.settings) refreshSimStatus();
      if (state.sim && state.sim.live) clearResults(); // what was shown while it ran is not a result
    } else {
      sr.problems = Sim.problems((res.log || '') + '\n' + (res.output || ''), shift);
      if (res.timedOut) add('error', `Stopped at the time limit (${res.timeout} s). Raise it in the simulator settings (⚙) if the run needs longer.`, true);
      if (res.stopped) add('warning', 'Stopped by you.', true);
      if (res.saveError) add('warning', res.saveError);
      if (res.raw && !res.readError) {
        try {
          await loadOverview(res, `${SIM_LABEL[sim]} run`);
          if (sim === 'ltspice') { const names = Raw.logStepLabels(res.log || ''); state.stepLog = names.length ? names : null; }
          sr.loaded = (res.rawFile || res.raw).split(/[\\/]/).pop() + (res.rawBytes ? ` (${fmtBytes(res.rawBytes)})` : '');
        } catch (e) { sr.failed = true; add('error', e.message); }
      } else if (res.readError) {
        sr.failed = true;
        add('error', res.readError);
      } else {
        if (state.sim && state.sim.live) clearResults();
        sr.failed = true;
        if (!res.timedOut && !res.stopped && !sr.problems.some(p => p.severity === 'error')) {
          add('error', `${SIM_LABEL[sim]} wrote no results (exit code ${res.code}). ` + (sim === 'ngspice' && /^\s*\.control\b/im.test(src.value)
            ? 'The netlist has a .control block: in batch mode ngspice saves what that block says. Add "write circuit.raw" to it, or remove the block.'
            : 'Does the netlist have an analysis line (.tran, .ac, .dc, .op)?'));
        }
      }
    }
    const wasFailed = state.simRun && state.simRun.failed;
    state.simRun = sr;
    if (sr.failed) state.tab = 'output';
    else if (wasFailed && state.tab === 'output') state.tab = 'schematic'; // fixed: show the circuit with its results
    render();
  }

  // Load results…: with the helper, the file is read where it is on disk (any size); without it, in the browser
  async function openResultsDialog() {
    if (!simChecked) await refreshSimStatus();
    if (state.simBusy) return;
    if (!simStatus) { $('#rawInput').click(); return; }
    const r = await Sim.api('results', { dir: state.srcDir }).catch(() => null);
    if (!r || r.error) { $('#rawInput').click(); return; }
    if (!r.path) return; // cancelled
    const p = await followRun({ sim: 'file', id: r.id, phase: 'reading' });
    const fail = msg => { state.sim = { name: r.name, error: msg }; render(); };
    if (p.error) return fail(p.error);
    const res = p.result || {};
    if (res.readError) return fail(res.readError);
    try {
      await loadOverview(Object.assign({}, res, { raw: r.name }), fmtBytes(r.bytes));
      const names = Raw.logStepLabels(res.log || ''); // LTspice's .log next to the .raw names the .step runs
      state.stepLog = names.length ? names : null;
      render();
    } catch (e) { fail(e.message); }
  }

  // the netlist line a message is about: the line the simulator named, else a device or definition it mentions
  function problemLine(p) {
    if (p.line) return p.line;
    const devs = ownCircuits().flatMap(c => c.devices);
    for (const n of Sim.namesIn(p.text + ' ' + p.context)) { const d = devs.find(x => x.key === n); if (d) return d.line; }
    for (const n of Sim.namesIn(p.text)) { const f = findDef(n); if (f && f.line) return f.line; }
    // a file name in the message (include not found): the line that names it
    const files = (p.text.match(/[\w.\-\\/:]+\.(lib|inc|mod|sub|cir|net|sp|txt|bjt|mos|dio|lb|mdl)\b/gi) || []).map(f => f.toLowerCase().replace(/\\/g, '/'));
    if (files.length) {
      const lines = src.value.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].toLowerCase().replace(/\\/g, '/');
        if (/^\s*\.(include|inc|lib)\b/.test(l) && files.some(f => l.includes(f) || l.includes(f.split('/').pop()))) return i + 1;
      }
    }
    return 0;
  }

  function viewOutput() {
    if (state.simBusy) {
      return h('div', { class: 'empty' }, h('strong', null, `Running ${SIM_LABEL[state.simBusy.sim]}…`), 'The results open when it finishes. The ■ Stop button ends it.');
    }
    const sr = state.simRun;
    if (!sr) return h('div', { class: 'empty' }, h('strong', null, 'No simulation yet'), 'Click ▶ Simulate.');
    const r = sr.res, ne = sr.problems.filter(p => p.severity === 'error').length;
    const facts = [SIM_LABEL[sr.sim], r.seconds != null ? `${r.seconds} s` : null, r.code != null ? `exit code ${r.code}` : null,
      sr.loaded || null, sr.at.toLocaleTimeString()].filter(Boolean).join(' · ');
    const head = h('div', { class: 'run-head ' + (sr.failed ? 'bad' : ne ? 'warn' : 'good') },
      h('b', null, sr.failed ? 'No results' : r.stopped || r.timedOut ? 'Partial results (stopped early)' : 'Results loaded'), h('span', { class: 'muted' }, facts), h('span', { class: 'spacer' }),
      h('button', { type: 'button', onclick: simulate }, 'Run again'));
    const items = sr.problems.map(p => {
      const line = problemLine(p);
      return h('li', { class: 'diag sev-' + p.severity, dataset: { line: line || '' }, title: line ? 'Show this line in the netlist' : null, onclick: line ? () => jumpToLine(line) : null },
        h('span', { class: 'badge' }, SEV_LABEL[p.severity]),
        h('div', null, h('div', null, p.text), p.context ? h('pre', { class: 'run-ctx' }, p.context) : null,
          line ? h('div', { class: 'meta' }, `Line ${line}`) : null));
    });
    const list = items.length ? h('ul', { class: 'diags' }, items)
      : h('div', { class: 'empty', style: 'padding:12px 0 16px' }, h('strong', null, 'No errors or warnings'), 'The simulator reported no problems.');
    // relative .include/.lib files not found: they are looked up in the netlist's folder (D55)
    const inc = r.includes || {};
    const incTrouble = (inc.missing && inc.missing.length) || sr.problems.some(p => /include|\.lib\b|library/i.test(p.text) && /find|open|not found|exist/i.test(p.text));
    const chooseBtn = h('button', { type: 'button', onclick: chooseFolder }, state.srcDir ? 'Change folder…' : 'Choose folder…');
    const folderNote = incTrouble ? h('div', { class: 'run-hint' },
      h('div', null, h('b', null, 'Include files not found. '),
        'The simulator runs a copy of the netlist, so relative paths such as ', h('code', null, (inc.missing && inc.missing[0]) || 'lib/models.lib'),
        ' are looked up in the netlist\'s folder.'),
      h('div', null, state.srcDir ? ['Folder: ', h('code', null, state.srcDir), ' '] : 'NetViz does not know the netlist\'s folder (it was dropped, pasted or opened before). ',
        chooseBtn, ' ', h('span', { class: 'muted' }, 'Opening the netlist with Open file… also sets it. Or add the files with Add libraries….')))
      : state.srcDir ? h('div', { class: 'meta run-where' }, 'Relative include paths from: ', h('code', null, state.srcDir), ' ', chooseBtn) : null;
    const logs = [];
    if (r.log) logs.push(h('details', { class: 'run-log', open: sr.failed }, h('summary', null, 'Log file'), h('pre', null, r.log)));
    if (r.output && r.output.trim()) logs.push(h('details', { class: 'run-log', open: sr.failed && !r.log }, h('summary', null, 'Console output'), h('pre', null, r.output)));
    const kept = Object.values(r.saved || {});
    if (kept.length) logs.unshift(h('div', { class: 'meta run-where' }, 'Results saved next to the netlist: ', ...kept.flatMap((p, i) => [i ? ', ' : '', h('code', null, p)])));
    else if (r.raw && simStatus && simStatus.resultsNext && !r.saveError) logs.unshift(h('div', { class: 'meta run-where' }, 'Results kept only in the run folder: NetViz knows no netlist file to put them beside. Open the netlist with File ▸ Open netlist…, or save it.'));
    if (r.command) logs.push(h('div', { class: 'meta run-where' }, 'Command: ', h('code', null, r.command), h('br'), 'Run folder: ', h('code', null, r.dir)));
    return h('div', null, head, folderNote && incTrouble ? folderNote : null, list, folderNote && !incTrouble ? folderNote : null, logs);
  }
  async function chooseFolder() {
    const r = await Sim.api('folder', { dir: state.srcDir }).catch(e => ({ error: e.message }));
    if (r.error) { alert(r.error); return; }
    if (!r.path) return;
    state.srcDir = r.path;
    save();
    simulate(); // run again with the includes found
  }

  async function openSimSettings(focus) {
    const close = () => { back.remove(); renderSimBtn(); simBtn.focus(); };
    const back = h('div', { class: 'modal-back', onclick: e => { if (e.target === back) close(); } });
    const box = h('div', { class: 'modal sim-dlg', role: 'dialog', 'aria-label': 'Simulator settings' });
    back.append(box);
    document.body.append(back);
    back.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    box.append(h('h3', null, 'Simulators'), h('p', { class: 'muted' }, 'Looking for the NetViz helper…'));
    const st = await refreshSimStatus();
    box.replaceChildren(h('h3', null, 'Simulators'));
    if (!st) {
      box.append(
        h('p', null, 'This window was opened directly (index.html or a web link). A page opened that way is not allowed to start programs, so it cannot run ngspice or LTspice.'),
        h('p', null, h('b', null, 'To simulate: close this and double-click ', h('code', null, 'NetViz.bat'), ' in the NetViz folder.'),
          ' It opens NetViz in its own window with ▶ Simulate working; closing that window stops everything. (Needs Python 3 from python.org.)'),
        h('p', { class: 'muted' }, 'Here you can still run the netlist in ngspice or LTspice yourself and open the .raw file with Load results….'),
        h('div', { class: 'actions' }, h('button', { type: 'button', onclick: close }, 'Close')));
      box.querySelector('.actions button').focus();
      return;
    }
    const msg = h('div', { class: 'sim-msg muted', role: 'status' });
    const statusText = s => (s.ok ? '✓ found' + (s.version ? ' · ' + s.version : '') : s.path ? '✗ ' + s.problem : 'not set');
    const rows = {};
    const HINT = {
      ngspice: 'ngspice_con.exe in the bin folder of ngspice (ngspice.exe works too)',
      ltspice: 'LTspice.exe (older versions: XVIIx64.exe)',
    };
    const fields = ['ngspice', 'ltspice'].map(sim => {
      const inp = h('input', {
        type: 'text', value: st[sim].path, spellcheck: 'false', 'aria-label': `${SIM_LABEL[sim]} program`,
        placeholder: sim === 'ngspice' ? 'C:\\Spice64\\bin\\ngspice_con.exe' : 'C:\\Program Files\\ADI\\LTspice\\LTspice.exe',
      });
      const stat = h('span', { class: 'sim-stat ' + (st[sim].ok ? 'ok' : 'bad') }, statusText(st[sim]));
      const browseBtn = h('button', {
        type: 'button', title: 'Pick the program in a file window (it may open behind the browser)',
        onclick: async () => {
          browseBtn.disabled = true;
          msg.textContent = 'A file window is open (look behind the browser if you do not see it).';
          const r = await Sim.api('browse', { sim }).catch(e => ({ ok: false, error: e.message }));
          browseBtn.disabled = false;
          msg.textContent = r.error || '';
          if (r.path) inp.value = r.path;
        },
      }, 'Browse…');
      rows[sim] = { inp, stat };
      return h('div', { class: 'sim-row' },
        h('label', null, h('b', null, SIM_LABEL[sim]), h('span', { class: 'muted' }, HINT[sim]), inp),
        h('div', { class: 'sim-btns' }, browseBtn, stat));
    });
    const useSel = h('select', { 'aria-label': 'Which simulator ▶ Simulate uses' },
      h('option', { value: 'auto' }, 'Follow the netlist: LTspice syntax → LTspice, else ngspice'),
      h('option', { value: 'ngspice' }, 'Always ngspice'),
      h('option', { value: 'ltspice' }, 'Always LTspice'));
    useSel.value = state.simUse;
    const tmo = h('input', { type: 'number', min: 5, max: 3600, step: 5, value: st.timeout, style: 'width:6em', 'aria-label': 'Time limit in seconds' });
    const nextChk = h('input', { type: 'checkbox', checked: st.resultsNext !== false });
    const detectBtn = h('button', {
      type: 'button', title: 'Look in the usual install folders and on the PATH',
      onclick: async () => {
        const r = await Sim.api('detect', {}).catch(e => ({ error: e.message }));
        if (r.error) { msg.textContent = r.error; return; }
        const found = [];
        for (const sim of ['ngspice', 'ltspice']) {
          const list = r[sim] || [];
          if (list.length && !rows[sim].inp.value.trim()) rows[sim].inp.value = list[0];
          if (list.length) found.push(`${SIM_LABEL[sim]}: ${list.join(', ')}`);
        }
        msg.textContent = found.length ? 'Found ' + found.join(' · ') + '. Click Save to keep it.' : 'Nothing found in the usual places. Use Browse… or paste the path.';
      },
    }, 'Find automatically');
    const saveBtn = h('button', {
      type: 'button', class: 'primary',
      onclick: async () => {
        const r = await Sim.api('settings', { ngspice: rows.ngspice.inp.value, ltspice: rows.ltspice.inp.value, timeout: +tmo.value || 120, resultsNext: nextChk.checked })
          .catch(e => ({ ok: false, error: e.message }));
        if (!r.ok) { msg.textContent = r.error || 'Could not save.'; return; }
        state.simUse = useSel.value;
        savePrefs();
        simStatus = r;
        const bad = r.problems || {};
        for (const sim of ['ngspice', 'ltspice']) {
          rows[sim].stat.textContent = bad[sim] ? '✗ ' + bad[sim] : statusText(r[sim]);
          rows[sim].stat.className = 'sim-stat ' + (!bad[sim] && r[sim].ok ? 'ok' : 'bad');
        }
        renderSimBtn();
        msg.textContent = Object.keys(bad).length ? 'Fix the path marked ✗ (the other settings are saved).' : `Saved (${r.config}).`;
      },
    }, 'Save');
    box.append(
      h('p', { class: 'muted' }, 'Where the simulators are installed. ▶ Simulate (or Ctrl+Enter) runs the netlist and shows the results; messages go to the Output tab.'),
      ...fields,
      h('div', { class: 'row' }, detectBtn),
      h('div', { class: 'row' }, h('label', null, 'Simulate with ', useSel)),
      h('div', { class: 'row' }, h('label', null, 'Stop a run after ', tmo, ' s')),
      h('div', { class: 'row' }, h('label', { title: 'As LTspice does: name.raw and name.log beside name.cir, replaced by the next run. Off: only in a temporary run folder (the newest 8 runs, about 8 GB at most, are kept).' },
        nextChk, ' Save results next to the netlist (name.raw, name.log)')),
      msg,
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: close }, 'Close'), saveBtn));
    (rows[focus] ? rows[focus].inp : rows.ngspice.inp.value || !rows.ltspice.inp.value ? rows.ngspice.inp : rows.ltspice.inp).focus();
  }

  simBtn.addEventListener('click', simulate);
  $('#simCfgBtn').addEventListener('click', () => openSimSettings());
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !document.querySelector('.modal-back')) { e.preventDefault(); simulate(); }
  });
  refreshSimStatus();

  /* ---------------- menu bar (D66): every option, out of the way until wanted ---------------- */
  const pick = (sel, v) => { sel.value = v; sel.dispatchEvent(new Event('change')); };
  const drawingTab = () => state.tab === 'schematic' || state.tab === 'graph';
  const results = () => !!(state.sim && state.sim.plots && !state.sim.error);
  function showMouseKeys() {
    const { box, close } = modal('Mouse and keys');
    const rows = [
      ['Drawing', ''],
      ['Click a net or part', 'select it; with results, plot its waveform'],
      ['Ctrl+click (or Shift+click)', 'pick several parts'],
      ['Ctrl+drag (or Shift+drag)', 'selection box: to the right, parts wholly inside; to the left, parts it touches (adds to the picked parts)'],
      ['Wheel-button drag, right-drag, Space+drag', 'move the view'],
      ['Left-drag on empty space', 'moves the view, or draws a selection box: View ▸ Left-drag on empty space'],
      ['Drag a part', 'move it, or all picked parts together (kept in this browser)'],
      ['Drag the corner of a selected IC', 'make it larger or smaller'],
      ['Arrow keys (Shift: 5 steps)', 'move the selected or picked parts'],
      ['R, Shift+R', 'rotate the selected or picked parts'],
      ['X, Y', 'flip the selected or picked parts'],
      ['Esc', 'let go of the picked parts'],
      ['Right-click a part', 'rotate, flip, back to the automatic place'],
      ['Scroll', 'zoom'],
      ['Double-click a subcircuit', 'open it: its drawing, and its code in a tab'],
      ['Netlist', ''],
      ['Tabs over the netlist', 'the netlist and every subcircuit you opened: a click shows its code and its drawing, a middle-click closes it'],
      ['Ctrl+click a name, F12', 'go to its definition, also in an included file'],
      ['Ctrl+S, Ctrl+Shift+S', 'save, save as (the file in the open tab)'],
      ['Ctrl+Z, Ctrl+Y', 'undo, redo'],
      ['Ctrl+F, Ctrl+H', 'find, replace'],
      ['Waveforms', ''],
      ['Scroll, drag across', 'zoom'],
      ['F, double-click', 'fit (whole range)'],
      ['Shift+scroll', 'move when zoomed'],
      ['Right-click the chart', 'add traces'],
      ['Esc', 'leave maximized'],
      ['Anywhere', ''],
      ['Ctrl+Enter', 'simulate'],
      ['Ctrl+O', 'open a netlist'],
      ['F5', 'reload the netlist and its included files from disk'],
    ];
    box.append(h('table', { class: 'keys' }, ...rows.map(([a, b]) => (b ? h('tr', null, h('td', null, h('kbd', null, a)), h('td', null, b)) : h('tr', null, h('th', { colspan: 2 }, a))))),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: close }, 'Close')));
    box.querySelector('.primary').focus();
  }
  function showAbout() {
    const { box, close } = modal('About NetViz');
    box.append(h('p', null, 'A viewer for ngspice and LTspice netlists: schematic, checks, waveforms. Runs offline in the browser; started with NetViz.bat it can also open and save files, run the simulators and read large results.'),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: close }, 'Close')));
    box.querySelector('.primary').focus();
  }
  NVMenu.bar($('#menubar'), [
    { label: 'File', items: [
      { label: 'Open netlist…', key: 'Ctrl+O', action: openDialog },
      { label: 'Reload from disk', key: 'F5', title: 'Read the netlist and the files it includes again. Files changed by another program are also taken over by themselves.', disabled: () => !canReload(), action: reloadFiles },
      { label: () => (state.doc ? `Save ${state.doc}` : 'Save'), key: 'Ctrl+S', action: () => saveFile(false) },
      { label: 'Save as…', key: 'Ctrl+Shift+S', action: () => saveFile(true) },
      { label: 'Save all', title: 'The netlist and every included file with unsaved changes', disabled: () => !isDirty() && !dirtyIncs().length, action: saveAll },
      'sep',
      { label: 'Add libraries…', title: 'Model and subcircuit files (.lib, .inc, .mod, .sub…) that the netlist includes', action: () => $('#libInput').click() },
      { label: 'Load results…', title: '.raw from LTspice or ngspice', action: () => openResultsDialog() },
      'sep',
      { label: 'Samples', sub: () => SAMPLES.map(s => ({ label: s.name, action: () => pick(sampleSel, s.id) })) },
      { label: 'More examples (ngspice, online)', title: "ngspice's own example netlists on SourceForge", action: () => window.open($('.more-ex').href, '_blank', 'noopener') },
      'sep',
      { label: 'Export drawing as SVG…', disabled: () => state.tab !== 'schematic' || !state.graph, action: () => state.graph.exportSVG(exportName()) },
      { label: 'Export drawing as PNG…', disabled: () => state.tab !== 'schematic' || !state.graph, action: () => state.graph.exportPNG(exportName()) },
    ] },
    { label: 'Edit', items: [
      { label: 'Undo', key: 'Ctrl+Z', action: () => { undo(); ed().focus(); } },
      { label: 'Redo', key: 'Ctrl+Y', action: () => { redo(); ed().focus(); } },
      'sep',
      { label: 'Find…', key: 'Ctrl+F', action: () => openFind(false) },
      { label: 'Replace…', key: 'Ctrl+H', action: () => openFind(true) },
      'sep',
      { label: () => (pickedDevices().length > 1 ? `Symbol of ${pickedDevices().length} parts…` : 'Symbol of the selected part…'), disabled: () => !pickedDevices().length, action: openSymbolDialog },
      { label: 'Select all parts', title: 'Pick every part of the drawing, to move or turn them together', disabled: () => state.tab !== 'schematic' || !state.graph || !state.graph.layout,
        action: () => pickBox(state.graph.layout.units.map(u => (u.d ? u.d.key : u.id))) },
      { label: 'Put moved parts back', title: 'Every moved, turned or flipped part back where the automatic layout places it', disabled: () => state.tab !== 'schematic' || !hasEdits(), action: relayoutAll },
    ] },
    { label: 'View', items: [
      ...[['below', 'Waveforms below the drawing'], ['beside', 'Waveforms beside the drawing'], ['top', 'Netlist on top'], ['nodraw', 'Netlist and waveforms only']]
        .map(([v, label]) => ({ label, radio: true, checked: () => (state.layout || 'below') === v, action: () => pick(layoutSel, v) })),
      'sep',
      { label: 'Netlist', checked: () => !document.body.classList.contains('wide'), action: toggleWide },
      { label: 'Colors in the netlist', title: 'Comments, device names, values, directives… each in its own color', checked: () => !!state.colors, action: () => setColors(!state.colors) },
      { label: 'Waveforms maximized', checked: () => !!state.waveMax, disabled: () => waveBox.hidden, action: () => setWaveMax(!state.waveMax, true) },
      'sep',
      { label: 'Left-drag on empty space', sub: () => [
        { label: 'Moves the view (like LTspice)', radio: true, checked: !state.dragSelect, action: () => setDragSelect(false) },
        { label: 'Draws a selection box (like KiCad)', radio: true, checked: !!state.dragSelect, action: () => setDragSelect(true) }] },
      { label: 'Fit the drawing', disabled: () => !drawingTab() || !state.graph, action: () => state.graph.fit() },
      { label: 'Device symbols', title: 'Off: every device as a box with pin names', checked: () => !!state.symbols, action: () => setSymbols(!state.symbols) },
      { label: 'Ground and supplies as symbols', title: 'Ground, .global and supply nets (vdd, vss…) as a small symbol at each device', checked: () => !!state.splitGround, action: () => setSplitGround(!state.splitGround) },
      { label: 'Lay out the graph again', disabled: () => state.tab !== 'graph', action: relayoutGraph },
      'sep',
      { label: 'First line is the title', title: 'SPICE reads the first line of a netlist as its title', checked: () => titleChk.checked, action: () => { titleChk.checked = !titleChk.checked; titleChk.dispatchEvent(new Event('change')); } },
      { label: 'Dialect', sub: () => [['auto', 'Detect'], ['ngspice', 'ngspice'], ['ltspice', 'LTspice']]
        .map(([v, label]) => ({ label, radio: true, checked: dialectSel.value === v, action: () => pick(dialectSel, v) })) },
    ] },
    { label: 'Simulate', items: [
      { label: () => (state.simBusy ? 'Stop' : 'Run'), key: 'Ctrl+Enter', action: simulate },
      { label: 'Simulator settings…', action: () => openSimSettings() },
      'sep',
      { label: 'Add traces…', disabled: () => !results(), action: () => openAddTraces() },
      { label: 'Clear results', disabled: () => !state.sim, action: clearResults },
    ] },
    { label: 'Help', items: [
      { label: 'User guide', title: 'How to use NetViz (guide.html, opens in a new window)', action: () => window.open('guide.html', '_blank', 'noopener') },
      { label: 'Mouse and keys', action: showMouseKeys },
      { label: 'About NetViz', action: showAbout },
    ] },
  ]);
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o' && !document.querySelector('.modal-back')) { e.preventDefault(); openDialog(); }
  });

  /* ---------------- persistence ---------------- */

  function save() {
    try {
      localStorage.setItem('netviz.src', src.value);
      localStorage.setItem('netviz.srcDir', state.srcDir || '');
      localStorage.setItem('netviz.file', JSON.stringify({ name: state.fileName || '', path: state.srcPath || '', saved: state.savedHash || '', stamp: state.srcStamp || '' }));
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
    if (first) state.fileName = 'sample: ' + first.name;
    return first ? first.text : '';
  }

  src.value = restore();
  try { // which file the text belongs to, and whether it was saved
    const f = JSON.parse(localStorage.getItem('netviz.file') || 'null');
    if (f && f.name) { state.fileName = f.name; state.srcPath = f.path || ''; state.savedHash = f.saved || ''; state.srcStamp = f.stamp || ''; }
  } catch (e) { /* none */ }
  if (!state.savedHash) state.savedHash = hashText(src.value);
  run();
  window.NetVizApp = { state, run, goLines, setCircuit }; // for debugging
})();
