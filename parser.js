/*
 * NetViz parser: SPICE netlist text (ngspice or LTspice) -> intermediate representation (IR).
 * Plain JavaScript, no dependencies. Exposes window.NetVizParser.
 *
 * Names are matched case-insensitively; `key` is always the lower-case form.
 *   IR:      { title, dialect, dialectHints, top, subckts{key:Circuit}, models{key:Model}, params{key:Param},
 *              stepParams[], funcs[], globals[], includes[], directives[], diagnostics[] }
 *   Circuit: { name, key, isTop, ports[], params{}, models{}, devices[], nets{key:Net}, line, endLine }
 *   Device:  { name, key, letter, kind, label, pins[{name, net, key}], model, valueText, valueNum, spec,
 *              params{}, polarity, control[], couples[], refs{params, nets, devices}, line, endLine, text }
 *   Net:     { name, key, conns[{device, pin, index}], ground, global, port, portIndex }
 */
(function (root) {
  'use strict';

  const dict = () => Object.create(null);

  /* ---------------- numbers ---------------- */

  const SUFFIX = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, mil: 25.4e-6, m: 1e-3, u: 1e-6, 'µ': 1e-6, 'μ': 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 };
  const NUM_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|mil|[tgkmunpfµμ])?([a-zµμΩ_%]*)$/i;

  // "10k" -> {value: 10000, suffix: 'k', unit: ''}. SPICE rules: M = milli, MEG = mega, F = femto.
  function parseNumber(tok) {
    if (tok == null) return null;
    const m = NUM_RE.exec(String(tok).trim());
    if (!m) return null;
    const base = parseFloat(m[1]);
    if (!isFinite(base)) return null;
    const suffix = m[2] || '';
    return { value: suffix ? base * SUFFIX[suffix.toLowerCase()] : base, suffix, unit: m[3] || '' };
  }

  function fmtEng(v) {
    if (v == null || !isFinite(v)) return '';
    if (v === 0) return '0';
    const a = Math.abs(v);
    const steps = [[1e12, 'T'], [1e9, 'G'], [1e6, 'Meg'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'u'], [1e-9, 'n'], [1e-12, 'p'], [1e-15, 'f']];
    for (const [mult, s] of steps) if (a >= mult * 0.99999) return String(parseFloat((v / mult).toPrecision(4))) + s;
    return v.toExponential(3);
  }

  /* ---------------- text and tokens ---------------- */

  function normalizeText(t) {
    return String(t == null ? '' : t)
      .replace(/^﻿/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/Âµ/g, 'µ'); // "Âµ" (micro sign read with the wrong encoding)
  }

  // Inline comments: ";" (both), " $" and " //" (ngspice).
  function stripInlineComment(s) {
    let quote = null;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === '"') { quote = ch; continue; }
      if (ch === ';') return s.slice(0, i);
      const spaceBefore = i === 0 || /\s/.test(s[i - 1]);
      if (ch === '$' && spaceBefore) return s.slice(0, i);
      if (ch === '/' && s[i + 1] === '/' && spaceBefore) return s.slice(0, i);
    }
    return s;
  }

  // Split on spaces/commas outside (), {} and quotes. Joins "a = b" -> "a=b" and "SIN (..)" -> "SIN(..)".
  // On device lines a "{" right after a name starts a new word, and so does a name= right after "}", as in LTspice:
  // "R1 a b{1k}tc=0" is node b, value {1k}, tc=0. Values such as x={..}, -{..} or 2*{..} stay whole (D73).
  function tokenizeLine(line) {
    const raw = [], glue = !/^\s*\./.test(line);
    let cur = '', dp = 0, db = 0, quote = null, last = ''; // last: cur's last character (asking cur itself copies it: slow on long lines)
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) { cur += ch; last = ch; if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'") { quote = ch; cur += ch; last = ch; continue; }
      if (glue && cur && dp === 0 && db === 0 && ((ch === '{' && /\w/.test(cur) && !/^[-+]|[=*^('"{}]|\/$/.test(cur)) ||
        (last === '}' && cur[0] === '{' && /^[a-z_]\w*\s*=(?!=)/i.test(line.slice(i, i + 80))))) { raw.push(cur); cur = ''; last = ''; }
      if (ch === '(') dp++;
      else if (ch === ')') dp = Math.max(0, dp - 1);
      else if (ch === '{') db++;
      else if (ch === '}') db = Math.max(0, db - 1);
      if (dp === 0 && db === 0 && (ch === ' ' || ch === '\t' || ch === ',')) {
        if (cur) raw.push(cur);
        cur = ''; last = '';
        continue;
      }
      cur += ch; last = ch;
    }
    if (cur) raw.push(cur);

    const eq = [];
    for (const t of raw) {
      const prev = eq.length ? eq[eq.length - 1] : null;
      if (prev !== null && ((t.startsWith('=') && !t.startsWith('==')) || (prev.endsWith('=') && !prev.endsWith('==')))) {
        eq[eq.length - 1] = prev + t;
        continue;
      }
      eq.push(t);
    }
    const out = [];
    for (const t of eq) {
      const prev = out.length ? out[out.length - 1] : null;
      if (prev !== null && t.startsWith('(') && /^[a-z_]\w*$/i.test(prev)) { out[out.length - 1] = prev + t; continue; }
      out.push(t);
    }
    return out;
  }

  const KV_RE = /^([a-z_][\w.]*)=([\s\S]*)$/i;

  function splitArgs(toks) {
    const pos = [], kv = dict();
    for (const t of toks) {
      const m = KV_RE.exec(t);
      if (m) kv[m[1].toLowerCase()] = m[2];
      else pos.push(t);
    }
    return { pos, kv };
  }

  const isBraced = t => /^\{[\s\S]*\}$/.test(t) || /^'[\s\S]*'$/.test(t);
  const stripBraces = t => (isBraced(t) ? t.slice(1, -1) : t);
  const stripAllBraces = s => String(s).replace(/[{}']/g, ' ');
  const unquote = s => String(s).trim().replace(/^"([\s\S]*)"$/, '$1').replace(/^'([\s\S]*)'$/, '$1');

  /* ---------------- expressions ---------------- */

  const LEX_RE = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?[a-zµμ]*)|([a-z_][\w.$]*)|(\*\*|<=|>=|==|!=|&&|\|\||[-+*/^(),?:<>!=]))/iy;

  function lexExpr(s, lenient) {
    const toks = [];
    let i = 0;
    while (i < s.length) {
      LEX_RE.lastIndex = i;
      const m = LEX_RE.exec(s);
      if (!m || LEX_RE.lastIndex === i) {
        if (/^\s*$/.test(s.slice(i))) break;
        if (lenient) { i++; continue; }
        return null;
      }
      i = LEX_RE.lastIndex;
      if (m[1] !== undefined) toks.push({ t: 'num', v: m[1] });
      else if (m[2] !== undefined) toks.push({ t: 'id', v: m[2] });
      else toks.push({ t: 'op', v: m[3] });
    }
    return toks;
  }

  const FUNCS = {
    sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp, ln: Math.log, log: Math.log, log10: Math.log10,
    sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, atan2: Math.atan2,
    sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, floor: Math.floor, ceil: Math.ceil, round: Math.round,
    int: Math.trunc, min: Math.min, max: Math.max, pow: Math.pow, sgn: Math.sign, sign: Math.sign,
    pwr: (a, b) => Math.sign(a) * Math.pow(Math.abs(a), b),
  };

  // Evaluate a numeric expression. lookup(name, depth) returns a parameter value or null. Returns null if unknown.
  function evalExpr(src, lookup, depth) {
    const toks = lexExpr(String(src), false);
    if (!toks || !toks.length) return null;
    let p = 0;
    const isOp = v => toks[p] && toks[p].t === 'op' && toks[p].v === v;
    const next = () => toks[p++];
    const FAIL = {};
    function ternary() {
      const c = orE();
      if (isOp('?')) { next(); const a = ternary(); if (!isOp(':')) throw FAIL; next(); const b = ternary(); return c ? a : b; }
      return c;
    }
    function orE() { let v = andE(); while (isOp('||')) { next(); const r = andE(); v = v || r ? 1 : 0; } return v; }
    function andE() { let v = cmp(); while (isOp('&&')) { next(); const r = cmp(); v = v && r ? 1 : 0; } return v; }
    function cmp() {
      let v = add();
      while (toks[p] && toks[p].t === 'op' && ['<', '>', '<=', '>=', '==', '!='].includes(toks[p].v)) {
        const o = next().v, r = add();
        v = o === '<' ? +(v < r) : o === '>' ? +(v > r) : o === '<=' ? +(v <= r) : o === '>=' ? +(v >= r) : o === '==' ? +(v === r) : +(v !== r);
      }
      return v;
    }
    function add() { let v = mul(); while (isOp('+') || isOp('-')) { const o = next().v, r = mul(); v = o === '+' ? v + r : v - r; } return v; }
    function mul() { let v = unary(); while (isOp('*') || isOp('/')) { const o = next().v, r = unary(); v = o === '*' ? v * r : v / r; } return v; }
    function unary() {
      if (isOp('-')) { next(); return -unary(); }
      if (isOp('+')) { next(); return unary(); }
      if (isOp('!')) { next(); return unary() ? 0 : 1; }
      return power();
    }
    function power() { const b = primary(); if (isOp('**') || isOp('^')) { next(); return Math.pow(b, unary()); } return b; }
    function primary() {
      const t = next();
      if (!t) throw FAIL;
      if (t.t === 'num') { const n = parseNumber(t.v); if (!n) throw FAIL; return n.value; }
      if (t.t === 'id') {
        if (isOp('(')) {
          next();
          const args = [];
          if (!isOp(')')) { args.push(ternary()); while (isOp(',')) { next(); args.push(ternary()); } }
          if (!isOp(')')) throw FAIL;
          next();
          const f = FUNCS[t.v.toLowerCase()];
          if (!f) throw FAIL;
          return f(...args);
        }
        const lc = t.v.toLowerCase();
        if (lc === 'pi') return Math.PI;
        const v = lookup ? lookup(lc, depth || 0) : null;
        if (v == null) throw FAIL;
        return v;
      }
      if (t.v === '(') { const v = ternary(); if (!isOp(')')) throw FAIL; next(); return v; }
      throw FAIL;
    }
    try {
      const v = ternary();
      if (p !== toks.length) return null;
      return typeof v === 'number' && isFinite(v) ? v : null;
    } catch (e) {
      return null;
    }
  }

  const BUILTIN_IDS = new Set(['time', 'temper', 'temp', 'hertz', 'pi', 'true', 'false', 'x', 's', 'e', 'gmin', 'boltz', 'echarge', 'planck', 'kelvin']);
  const newRefs = () => ({ params: [], nets: [], devices: [] });

  // Collect parameter names, V(net) nets and I(device) devices used in an expression.
  function scanExpr(src, refs) {
    refs = refs || newRefs();
    const toks = lexExpr(String(src), true);
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (t.t !== 'id') continue;
      const lc = t.v.toLowerCase();
      const call = toks[i + 1] && toks[i + 1].t === 'op' && toks[i + 1].v === '(';
      if (call) {
        if (lc === 'v' || lc === 'i') {
          let j = i + 2;
          while (j < toks.length && !(toks[j].t === 'op' && toks[j].v === ')')) {
            if (toks[j].t !== 'op') (lc === 'v' ? refs.nets : refs.devices).push(toks[j].v);
            j++;
          }
          i = j;
        }
        continue;
      }
      if (!BUILTIN_IDS.has(lc)) refs.params.push(lc);
    }
    return refs;
  }

  function collectBraced(tok, refs) {
    const re = /\{([^{}]*)\}|'([^']*)'/g;
    let m;
    while ((m = re.exec(tok))) scanExpr(m[1] !== undefined ? m[1] : m[2], refs);
  }

  function uniqCI(arr) {
    const seen = new Set(), out = [];
    for (const x of arr) { const k = String(x).toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(x); } }
    return out;
  }

  /* ---------------- parameter scopes ---------------- */

  function makeScope(defs, parent) { return { defs, parent, cache: new Map() }; }

  function lookupIn(scope, name, depth) {
    for (let s = scope; s; s = s.parent) {
      if (!s.defs[name]) continue;
      if (s.cache.has(name)) return s.cache.get(name);
      if (depth > 40) return null;
      s.cache.set(name, null); // guards against a = b, b = a
      const expr = s.defs[name].expr;
      const v = expr == null ? null : evalExpr(stripBraces(String(expr)), (n, d) => lookupIn(s, n, d), depth + 1);
      s.cache.set(name, v);
      return v;
    }
    return null;
  }

  function resolveValue(tok, scope) {
    if (tok == null) return null;
    const lit = parseNumber(tok);
    if (lit) return lit.value;
    return evalExpr(stripBraces(String(tok)), (n, d) => lookupIn(scope, n, d), 0);
  }

  /* ---------------- devices ---------------- */

  const SPECS = {
    r: { kind: 'resistor', label: 'Resistor', pins: ['1', '2'] },
    c: { kind: 'capacitor', label: 'Capacitor', pins: ['1', '2'] },
    l: { kind: 'inductor', label: 'Inductor', pins: ['1', '2'] },
    d: { kind: 'diode', label: 'Diode', pins: ['A', 'K'] },
    q: { kind: 'bjt', label: 'BJT', pins: ['C', 'B', 'E', 'S'] },
    m: { kind: 'mosfet', label: 'MOSFET', pins: ['D', 'G', 'S', 'B'] },
    j: { kind: 'jfet', label: 'JFET', pins: ['D', 'G', 'S'] },
    z: { kind: 'mesfet', label: 'MESFET', pins: ['D', 'G', 'S'] },
    v: { kind: 'vsource', label: 'Voltage source', pins: ['+', '-'] },
    i: { kind: 'isource', label: 'Current source', pins: ['+', '-'] },
    e: { kind: 'vcvs', label: 'Voltage-controlled voltage source', pins: ['+', '-', 'c+', 'c-'] },
    g: { kind: 'vccs', label: 'Voltage-controlled current source', pins: ['+', '-', 'c+', 'c-'] },
    f: { kind: 'cccs', label: 'Current-controlled current source', pins: ['+', '-'] },
    h: { kind: 'ccvs', label: 'Current-controlled voltage source', pins: ['+', '-'] },
    b: { kind: 'behavioral', label: 'Behavioral source', pins: ['+', '-'] },
    s: { kind: 'vswitch', label: 'Voltage-controlled switch', pins: ['+', '-', 'c+', 'c-'] },
    w: { kind: 'cswitch', label: 'Current-controlled switch', pins: ['+', '-'] },
    t: { kind: 'tline', label: 'Transmission line', pins: ['p1+', 'p1-', 'p2+', 'p2-'] },
    o: { kind: 'ltline', label: 'Lossy transmission line', pins: ['p1+', 'p1-', 'p2+', 'p2-'] },
    u: { kind: 'urc', label: 'Distributed RC line', pins: ['1', '2', 'c'] },
    k: { kind: 'coupling', label: 'Inductor coupling', pins: [] },
    x: { kind: 'subckt', label: 'Subcircuit instance', pins: [] },
    a: { kind: 'special', label: 'Digital / special device', pins: [] },
  };

  const LT_GATES = /^(and|nand|or|nor|xor|xnor|buf|inv|schmitt|schmtbuf|schmtinv|diffschmitt|diffschmtbuf|diffschmtinv)$/i;

  function findModel(name, circ, ir) {
    if (!name) return null;
    const k = String(name).toLowerCase();
    return circ.models[k] || ir.models[k] || null;
  }

  function guessPolarity(kind, model) {
    const s = String(model).toLowerCase();
    if (kind === 'mosfet') {
      if (/nmos|nch|nfet|nchan/.test(s)) return 'NMOS';
      if (/pmos|pch|pfet|pchan/.test(s)) return 'PMOS';
      if (/^n/.test(s)) return 'NMOS';
      if (/^p/.test(s)) return 'PMOS';
    } else if (kind === 'bjt') {
      if (/pnp/.test(s)) return 'PNP';
      if (/npn/.test(s)) return 'NPN';
    } else if (kind === 'jfet') {
      if (/pjf/.test(s)) return 'P-channel';
      if (/njf/.test(s)) return 'N-channel';
    }
    return null;
  }

  function parseDevice(ln, circ, ir, scope) {
    const toks = tokenizeLine(ln.text);
    const name = toks[0];
    const letter = name[0].toLowerCase();
    const spec = SPECS[letter];
    const dev = {
      name, key: name.toLowerCase(), letter, circuit: circ.name,
      kind: spec ? spec.kind : 'unknown', label: spec ? spec.label : 'Unknown device',
      pins: [], model: null, subckt: null, valueText: null, valueNum: null, spec: '', params: dict(),
      polarity: null, polarityGuessed: false, control: [], couples: [], form: null, bkind: null,
      refs: newRefs(), line: ln.line, endLine: ln.endLine, text: ln.text,
    };
    const problem = (sev, msg) => ir.diagnostics.push(ln.file
      ? { severity: 'info', rule: 'parse', message: `${ln.file} (line ${ln.fileLine}): ${msg}`, line: ln.line, file: ln.file, fileLine: ln.fileLine, circuit: circ.name, device: name }
      : { severity: sev, rule: 'parse', message: msg, line: ln.line, circuit: circ.name, device: name });
    const rest = toks.slice(1);
    const { pos, kv } = splitArgs(rest);
    dev.params = kv;
    const setPins = (nodes, names) => { dev.pins = nodes.map((n, i) => ({ name: (names && names[i]) || String(i + 1), net: n })); };
    const need = (n, what) => {
      if (pos.length >= n) return true;
      problem('error', `${name} needs ${what}, but the line has only ${pos.length} item(s).`);
      dev.broken = true;
      return false;
    };
    for (const t of rest) collectBraced(t, dev.refs);

    switch (letter) {
      case 'r': case 'c': case 'l': {
        if (!need(2, 'two nodes')) break;
        setPins(pos.slice(0, 2), spec.pins);
        let i = 2;
        if (pos[2] !== undefined && !parseNumber(pos[2]) && findModel(pos[2], circ, ir)) { dev.model = pos[2]; i = 3; }
        let v = pos[i];
        if (v === undefined) {
          const keys = { r: ['r', 'resistance', 'value'], c: ['c', 'capacitance', 'value'], l: ['l', 'inductance', 'value'] }[letter];
          const k = keys.find(x => kv[x] !== undefined);
          if (k) v = kv[k];
        }
        dev.valueText = v === undefined ? null : v;
        break;
      }
      case 'd':
        if (!need(3, 'two nodes and a model')) break;
        setPins(pos.slice(0, 2), spec.pins);
        dev.model = pos[2];
        break;
      case 'q': {
        if (!need(4, 'three nodes (C B E) and a model')) break;
        let n = 3;
        if (pos.length >= 5 && !findModel(pos[3], circ, ir)) {
          if (findModel(pos[4], circ, ir)) n = 4;
          else if (parseNumber(pos[4]) || isBraced(pos[4])) n = 3; // 5th item is the area
          else n = 4;
        }
        setPins(pos.slice(0, n), spec.pins);
        dev.model = pos[n];
        break;
      }
      case 'm': {
        if (!need(4, 'nodes (D G S B) and a model')) break;
        let n = 4;
        if (findModel(pos[3], circ, ir)) n = 3;
        else if (pos.length === 4) n = 3; // LTspice VDMOS: D G S model
        setPins(pos.slice(0, n), spec.pins);
        dev.model = pos[n];
        break;
      }
      case 'j': case 'z':
        if (!need(4, 'three nodes (D G S) and a model')) break;
        setPins(pos.slice(0, 3), spec.pins);
        dev.model = pos[3];
        break;
      case 'v': case 'i': {
        if (!need(2, 'two nodes')) break;
        setPins(pos.slice(0, 2), spec.pins);
        const sp = toks.slice(3);
        dev.spec = sp.join(' ');
        let dc = null;
        if (sp.length) {
          if (/^dc$/i.test(sp[0])) dc = sp[1] === undefined ? null : sp[1];
          else if (parseNumber(sp[0]) || isBraced(sp[0])) dc = sp[0];
        }
        dev.valueText = dc;
        const wf = sp.find(t => /^(sin|sine|pulse|pwl|exp|sffm|am|trnoise|trrandom|pat)\(/i.test(t));
        dev.waveform = wf ? wf.split('(')[0].toUpperCase() : null;
        dev.hasAC = sp.some(t => /^ac$/i.test(t));
        break;
      }
      case 'e': case 'g': {
        if (!need(2, 'two output nodes')) break;
        const third = (pos[2] || '').toLowerCase();
        const poly = /^poly\((\d+)\)$/i.exec(pos[2] || '');
        const words = ['table', 'laplace', 'freq', 'value', 'vol', 'cur'];
        if (poly) {
          const n = +poly[1];
          const names = ['+', '-'];
          for (let i = 1; i <= n; i++) names.push(`c${i}+`, `c${i}-`);
          if (pos.length < 3 + 2 * n) problem('error', `${name} POLY(${n}) needs ${2 * n} control nodes.`);
          setPins(pos.slice(0, 2).concat(pos.slice(3, 3 + 2 * n)), names);
          dev.spec = pos.slice(3 + 2 * n).join(' ');
          dev.form = 'poly';
        } else if (pos.length === 2 || words.includes(third) || isBraced(pos[2] || '')) {
          setPins(pos.slice(0, 2), ['+', '-']);
          dev.form = 'behavioral';
          const parts = toks.slice(3);
          dev.spec = parts.join(' ');
          for (const part of parts) {
            const m = KV_RE.exec(part);
            if (m) scanExpr(stripAllBraces(m[2]), dev.refs);
            else if (!words.includes(part.toLowerCase())) scanExpr(stripAllBraces(part), dev.refs);
          }
        } else {
          if (!need(4, 'four nodes (+ - c+ c-) and a gain')) break;
          setPins(pos.slice(0, 4), spec.pins);
          dev.valueText = pos[4] === undefined ? null : pos[4];
          dev.form = 'linear';
          if (kv.laplace) scanExpr(stripAllBraces(kv.laplace), dev.refs);
        }
        break;
      }
      case 'f': case 'h': {
        if (!need(3, 'two nodes and a controlling voltage source')) break;
        setPins(pos.slice(0, 2), spec.pins);
        const poly = /^poly\((\d+)\)$/i.exec(pos[2]);
        if (poly) {
          const n = +poly[1];
          dev.control = pos.slice(3, 3 + n);
          dev.spec = pos.slice(3 + n).join(' ');
          dev.form = 'poly';
        } else {
          dev.control = [pos[2]];
          dev.valueText = pos[3] === undefined ? null : pos[3];
          dev.form = 'linear';
        }
        break;
      }
      case 'b': {
        if (!need(2, 'two nodes')) break;
        setPins(pos.slice(0, 2), spec.pins);
        const m = /^\s*\S+\s+\S+\s+\S+\s+([\s\S]*)$/.exec(ln.text);
        const em = m && /^([vir])\s*=\s*([\s\S]*)$/i.exec(m[1]);
        if (!em) { problem('error', `${name} needs V=..., I=... or R=... after its two nodes.`); break; }
        dev.bkind = em[1].toLowerCase();
        dev.spec = em[2].trim();
        dev.label = dev.bkind === 'v' ? 'Behavioral voltage source' : dev.bkind === 'i' ? 'Behavioral current source' : 'Behavioral resistor';
        scanExpr(stripAllBraces(dev.spec), dev.refs);
        break;
      }
      case 's':
        if (!need(5, 'four nodes and a model')) break;
        setPins(pos.slice(0, 4), spec.pins);
        dev.model = pos[4];
        break;
      case 'w':
        if (!need(4, 'two nodes, a controlling voltage source and a model')) break;
        setPins(pos.slice(0, 2), spec.pins);
        dev.control = [pos[2]];
        dev.model = pos[3];
        break;
      case 't':
        if (!need(4, 'four nodes')) break;
        setPins(pos.slice(0, 4), spec.pins);
        break;
      case 'o':
        if (!need(5, 'four nodes and a model')) break;
        setPins(pos.slice(0, 4), spec.pins);
        dev.model = pos[4];
        break;
      case 'u':
        if (!need(4, 'three nodes and a model')) break;
        setPins(pos.slice(0, 3), spec.pins);
        dev.model = pos[3];
        break;
      case 'k':
        if (!need(3, 'two inductor names and a coupling factor')) break;
        dev.couples = pos.slice(0, -1);
        dev.valueText = pos[pos.length - 1];
        break;
      case 'x': {
        const p = [], kvx = dict();
        let inParams = false;
        for (let t of rest) {
          if (/^params:/i.test(t)) { inParams = true; t = t.slice(7); if (!t) continue; }
          const m = KV_RE.exec(t);
          if (m) { kvx[m[1].toLowerCase()] = m[2]; continue; }
          if (!inParams) p.push(t);
        }
        dev.params = kvx;
        if (!p.length) { problem('error', `${name} has no subcircuit name.`); dev.broken = true; break; }
        let idx = -1;
        for (let i = p.length - 1; i >= 0; i--) if (ir.subckts[p[i].toLowerCase()]) { idx = i; break; }
        if (idx < 0) idx = p.length - 1;
        dev.subckt = dev.model = p[idx];
        if (p.length - 1 > idx) problem('warning', `${name}: extra items after the subcircuit name were ignored: ${p.slice(idx + 1).join(' ')}`);
        const sub = ir.subckts[dev.subckt.toLowerCase()];
        setPins(p.slice(0, idx), sub ? sub.ports : null);
        break;
      }
      case 'a': {
        if (/[\[\]%~]/.test(ln.text)) { // ngspice XSPICE: A1 [in1 in2] out model
          const body = ln.text.slice(name.length).replace(/%[a-z_]+/gi, ' ').replace(/[\[\]()~]/g, ' ');
          const s2 = splitArgs(tokenizeLine(body));
          dev.params = s2.kv;
          const p3 = s2.pos.filter(t => t.toLowerCase() !== 'null');
          dev.nullAt = s2.pos.slice(0, -1).map((t, i) => (t.toLowerCase() === 'null' ? i : -1)).filter(i => i >= 0); // for pin roles by position
          if (p3.length < 2) { problem('error', `${name} needs nodes and a model.`); dev.broken = true; break; }
          dev.model = p3[p3.length - 1];
          setPins(p3.slice(0, -1));
          dev.form = 'xspice';
        } else if (pos.length >= 9) { // LTspice: 8 pins, then the model
          dev.model = pos[8];
          dev.form = 'ltspice';
          setPins(pos.slice(0, 8), LT_GATES.test(dev.model) ? ['In1', 'In2', 'In3', 'In4', 'In5', 'OutB', 'Out', 'Com'] : null);
        } else {
          if (!need(2, 'nodes and a model')) break;
          dev.model = pos[pos.length - 1];
          // XSPICE without brackets: NULL means "not connected"
          const nodes = pos.slice(0, -1);
          dev.nullAt = nodes.map((t, i) => (t.toLowerCase() === 'null' ? i : -1)).filter(i => i >= 0);
          setPins(nodes.filter(t => t.toLowerCase() !== 'null'));
        }
        break;
      }
      default: {
        problem('warning', `Unknown device letter "${name[0]}" (${name}). It is shown as a plain box.`);
        const nodes = pos.length <= 2 ? pos : pos.slice(0, -1);
        if (pos.length > 2) dev.model = pos[pos.length - 1];
        setPins(nodes);
      }
    }

    if (dev.valueText != null) {
      const lit = parseNumber(dev.valueText);
      dev.valueNum = lit ? lit.value : resolveValue(dev.valueText, scope);
      dev.valueSuffix = lit ? lit.suffix : '';
    }
    if (dev.kind === 'mosfet' || dev.kind === 'bjt' || dev.kind === 'jfet') {
      const m = findModel(dev.model, circ, ir);
      if (m && m.polarity) dev.polarity = m.polarity;
      else if (dev.model) {
        const g = guessPolarity(dev.kind, dev.model);
        if (g) { dev.polarity = g; dev.polarityGuessed = true; }
      }
    }
    dev.refs.params = uniqCI(dev.refs.params);
    dev.refs.nets = uniqCI(dev.refs.nets);
    dev.refs.devices = uniqCI(dev.refs.devices);
    return dev;
  }

  /* ---------------- dot commands ---------------- */

  function parseModel(toks, ln) {
    const name = toks[1];
    const type = (toks[2] || '').split('(')[0].toLowerCase();
    const text = toks.slice(2).join(' ');
    let polarity = null;
    switch (type) {
      case 'nmos': polarity = 'NMOS'; break;
      case 'pmos': polarity = 'PMOS'; break;
      case 'vdmos': polarity = /\bpchan\b/i.test(text) ? 'PMOS' : 'NMOS'; break;
      case 'npn': polarity = 'NPN'; break;
      case 'pnp': polarity = 'PNP'; break;
      case 'njf': polarity = 'N-channel'; break;
      case 'pjf': polarity = 'P-channel'; break;
    }
    const refs = newRefs();
    collectBraced(text, refs);
    return { name, key: name.toLowerCase(), type, polarity, text, line: ln.line, refs };
  }

  function mkParam(name, expr, line, scopeName) {
    return { name, key: name.toLowerCase(), expr, line, scope: scopeName, refs: scanExpr(stripAllBraces(expr)) };
  }

  function newCircuit(name, isTop) {
    return { name, key: name.toLowerCase(), isTop, ports: [], params: dict(), models: dict(), devices: [], nets: dict(), line: 0, endLine: 0 };
  }

  function looksLikeDevice(line) {
    const t = tokenizeLine(line.trim());
    return t.length >= 4 && /^[rclvidqmjxegfhbswtkoaz]/i.test(t[0]) && (parseNumber(t[3]) !== null || isBraced(t[3]) || /=/.test(line));
  }

  function detectDialect(text, ir, forced) {
    const lt = [], ng = [];
    if (/^\s*\*.*\.asc\s*$/im.test(text)) lt.push('.asc path in first comment');
    if (/^\s*\.backanno\b/im.test(text)) lt.push('.backanno');
    if (/\b(rser|rpar|cpar|lser)\s*=/i.test(text)) lt.push('Rser/Rpar');
    if (/[µμ]/.test(text)) lt.push('µ character');
    if (/standard\.(mos|bjt|dio|jft|cap|ind|res|bead)|\bLTC\.lib\b/i.test(text)) lt.push('LTspice library');
    if (/\bsine\s*\(/i.test(text)) lt.push('SINE source');
    if (/^\s*\.control\b/im.test(text)) ng.push('.control block');
    if (/^\s*a\S*\s[^\n]*\[/im.test(text)) ng.push('XSPICE device');
    const auto = lt.length > ng.length ? 'ltspice' : 'ngspice';
    const chosen = forced && forced !== 'auto';
    ir.dialect = chosen ? forced : auto;
    ir.dialectSource = chosen ? 'chosen' : 'auto';
    ir.dialectHints = auto === 'ltspice' ? lt : ng;
  }

  function buildNets(c, ir) {
    const ground = ir.dialect === 'ltspice' ? ['0'] : ['0', 'gnd'];
    const nets = dict();
    const get = name => {
      const key = name.toLowerCase();
      return nets[key] || (nets[key] = {
        name, key, conns: [], ground: ground.includes(key),
        global: ground.includes(key) || ir.globals.includes(key), port: false, portIndex: -1,
      });
    };
    c.ports.forEach((p, i) => { const n = get(p); n.port = true; n.portIndex = i; });
    c.devices.forEach((d, di) => {
      d.pins.forEach((p, i) => {
        p.key = p.net.toLowerCase();
        get(p.net).conns.push({ device: d.name, pin: p.name, index: i, dev: di });
      });
    });
    c.nets = nets;
  }

  /* ---------------- main ---------------- */

  /* ---------------- library files (.include / .lib) ---------------- */

  // "C:\a\b\Foo.LIB" -> "foo.lib"
  const baseName = p => String(p || '').replace(/^["']|["']$/g, '').split(/[\\/]/).pop().trim().toLowerCase();

  // libs: Map or object of file name -> text. Matched by file name, ignoring folders and case.
  function libLookup(libs) {
    const m = new Map();
    if (!libs) return m;
    const entries = libs instanceof Map ? [...libs.entries()] : Object.entries(libs);
    for (const [name, text] of entries) if (typeof text === 'string') m.set(baseName(name), { name: String(name).split(/[\\/]/).pop(), text });
    return m;
  }

  // Logical lines of a library file, or of one ".lib <section>" ... ".endl" part of it (cached).
  const libCache = new Map();
  function libLines(file, section) {
    const ck = file.name.toLowerCase() + '|' + (section || '').toLowerCase();
    const hit = libCache.get(ck);
    if (hit && hit.text === file.text) return hit.lines;
    const all = logicalLines(normalizeText(file.text), { firstLineTitle: false }, () => {}).lines;
    let lines = all;
    if (section) {
      lines = [];
      let inSec = false;
      for (const ln of all) {
        const t = ln.text.split(/\s+/);
        if (/^\.lib$/i.test(t[0]) && t.length === 2) { inSec = t[1].toLowerCase() === section.toLowerCase(); continue; }
        if (/^\.endl\b/i.test(t[0])) { inSec = false; continue; }
        if (inSec) lines.push(ln);
      }
    }
    if (libCache.size > 60) libCache.clear();
    libCache.set(ck, { text: file.text, lines });
    return lines;
  }

  // 1. Logical lines: drop comments, join "+" continuation lines, stop at .end, skip .control blocks.
  function logicalLines(text, opts, diag) {
    const rawLines = text.split('\n');
    const logical = [], notes = [];
    let title = '', titleLine = 0;
    let inControl = false, ended = false;
    for (let i = 0; i < rawLines.length; i++) {
      const lineNo = i + 1;
      const s = rawLines[i];
      if (i === 0 && opts.firstLineTitle && !/^\s*\./.test(s)) {
        title = s.replace(/^\s*\*\s?/, '').trim();
        titleLine = 1;
        if (s.trim() && !/^\s*\*/.test(s) && looksLikeDevice(s)) {
          diag('info', `Line 1 is read as the title, but it looks like a device: "${s.trim().slice(0, 60)}". Untick "First line is title" if it is a device.`, 1, { rule: 'title' });
        }
        continue;
      }
      if (ended) continue;
      const t = s.trim();
      if (!t) continue;
      if (inControl) { if (/^\.endc\b/i.test(t)) inControl = false; continue; }
      if (t[0] === '*') {
        const nm = /^\*\s*netviz:\s*(.*)$/i.exec(t);
        if (nm) notes.push({ text: nm[1].trim(), line: lineNo });
        // "* PinRole: OUT = VOUT" inside a .subckt, also with a tool's prefix ("* ABC:PinRole: ..."): which side of the box each pin goes on
        const pr = /^\*\s*(?:\w+:)?PinRole:\s*([A-Za-z_]+)\s*=\s*(.+)$/i.exec(t);
        if (pr) logical.push({ text: `.__pinrole ${pr[1]} ${pr[2].replace(/,/g, ' ')}`, line: lineNo, endLine: lineNo });
        continue;
      }
      if (t[0] === '+') {
        const body = stripInlineComment(t.slice(1)).trim();
        const last = logical[logical.length - 1];
        if (last) { if (body) last.text += ' ' + body; last.endLine = lineNo; }
        else diag('warning', 'A continuation line (+) has no line before it.', lineNo);
        continue;
      }
      const body = stripInlineComment(t).trim();
      if (!body) continue;
      if (/^\.control\b/i.test(body)) { inControl = true; continue; }
      if (/^\.end$/i.test(body)) { ended = true; continue; }
      logical.push({ text: body, line: lineNo, endLine: lineNo });
    }
    return { lines: logical, title, titleLine, count: rawLines.length, notes };
  }

  function parse(text, opts) {
    opts = Object.assign({ firstLineTitle: true, dialect: 'auto' }, opts);
    text = normalizeText(text);
    const ir = {
      title: '', titleLine: 0, dialect: 'ngspice', dialectSource: 'auto', dialectHints: [],
      top: null, subckts: dict(), models: null, params: null, stepParams: [], funcs: [], globals: ['0'],
      includes: [], directives: [], diagnostics: [], lineCount: 0,
    };
    // inside a library file: point at the .include line, name the file, and keep it quiet (it is not the user's text)
    let libCtx = null;
    const diag = (severity, message, line, extra) => {
      if (libCtx) { severity = 'info'; message = `${libCtx.file} (line ${libCtx.fileLine}): ${message}`; line = libCtx.line; }
      ir.diagnostics.push(Object.assign({ severity, rule: 'parse', message, line, circuit: '(top)' }, libCtx ? { file: libCtx.file, fileLine: libCtx.fileLine } : null, extra));
    };

    const lg = logicalLines(text, opts, diag);
    const logical = lg.lines;
    ir.title = lg.title;
    ir.titleLine = lg.titleLine;
    ir.lineCount = lg.count;
    ir.notes = lg.notes;

    // 2. Dialect.
    detectDialect(text, ir, opts.dialect);

    // 3. Structure and dot commands.
    const top = newCircuit('(top)', true);
    ir.top = top;
    ir.models = top.models;
    ir.params = top.params;
    const linesOf = new Map([[top, []]]);
    const stack = [top];
    const hasEndl = logical.some(l => /^\.endl\b/i.test(l.text));
    const mkDirective = (cmd, ln) => ({ cmd, text: ln.text, line: ln.line });
    const libs = libLookup(opts.libs);
    const loading = new Set(); // files being read, to stop include loops
    let skipping = false;      // inside an encrypted block

    // .include / .lib: read the file in place when it was added to the page
    function include(kind, toks, ln) {
      let path = unquote(toks.slice(1).join(' ')), section = null;
      if (kind === 'lib' && toks.length >= 3) { section = toks[toks.length - 1]; path = unquote(toks.slice(1, -1).join(' ')); }
      const entry = { kind, path, section, line: ln.line, from: libCtx ? libCtx.file : null, file: null, subckts: 0, models: 0 };
      ir.includes.push(entry);
      let f = libs.get(baseName(path));
      if (!f && section) { f = libs.get(baseName(toks.slice(1).join(' '))); if (f) section = null; } // a path with a space in it
      if (!f) return;
      entry.file = f.name;
      const key = f.name.toLowerCase() + '|' + (section || '');
      if (loading.has(key) || loading.size > 12) return;
      loading.add(key);
      const saved = libCtx;
      const outer = libCtx ? libCtx.line : ln.line;
      for (const l of libLines(f, section)) {
        libCtx = { file: f.name, fileLine: l.line, line: outer, kind: saved ? saved.kind : kind };
        handle({ text: l.text, line: outer, endLine: outer, file: f.name, fileLine: l.line, fileEnd: l.endLine });
      }
      libCtx = saved;
      loading.delete(key);
    }

    const dummy = newCircuit('(skipped)', false); // collects a library .subckt that is already defined

    function handle(ln) {
      const toks = tokenizeLine(ln.text);
      if (!toks.length) return;
      const cur = stack[stack.length - 1];
      const t0 = toks[0].toLowerCase();
      // encrypted vendor models: skip the body, mark the subcircuit
      if (t0 === '.protect' || t0 === '$cdnencstart') { skipping = true; cur.encrypted = true; return; }
      if (t0 === '.unprotect' || t0 === '$cdnencfinish') { skipping = false; return; }
      if (skipping && t0 !== '.ends') return;
      if (toks[0][0] !== '.') {
        if (libCtx) {
          if (!/^[a-z]/i.test(toks[0])) { cur.encrypted = true; return; } // lines of numbers: an encrypted body
          if (cur === top && libCtx.kind === 'lib') return; // a library adds definitions, not devices
        }
        if (cur !== dummy) linesOf.get(cur).push(ln);
        return;
      }
      const cmd = t0;
      const where = { circuit: cur.name };
      if (libCtx && !['.subckt', '.ends', '.model', '.param', '.params', '.func', '.include', '.inc', '.lib', '.endl', '.global', '.__pinrole'].includes(cmd)) return;
      switch (cmd) {
        case '.__pinrole': {
          if (cur === top || cur === dummy) break;
          cur.pinRoles = cur.pinRoles || {};
          for (const p of toks.slice(2)) cur.pinRoles[p.toLowerCase()] = toks[1].toUpperCase();
          break;
        }
        case '.subckt': {
          if (toks.length < 2) { diag('error', '.subckt needs a name.', ln.line, where); break; }
          const prev = ir.subckts[toks[1].toLowerCase()];
          if (libCtx && prev) { stack.push(dummy); break; } // first definition wins; the netlist's own wins over a library
          if (!libCtx && prev && prev.lib) { linesOf.delete(prev); delete ir.subckts[prev.key]; }
          const c = newCircuit(toks[1], false);
          c.line = ln.line;
          if (libCtx) { c.lib = libCtx.file; c.fileLine = ln.fileLine; }
          let inParams = false;
          for (let t of toks.slice(2)) {
            if (/^params:/i.test(t)) { inParams = true; t = t.slice(7); if (!t) continue; }
            const kv = KV_RE.exec(t);
            if (kv) c.params[kv[1].toLowerCase()] = mkParam(kv[1], kv[2], ln.line, c.name);
            else if (inParams) diag('warning', `Parameter "${t}" of .subckt ${c.name} has no value.`, ln.line);
            else c.ports.push(t);
          }
          if (ir.subckts[c.key]) diag('error', `Subcircuit ${c.name} is defined twice (lines ${ir.subckts[c.key].line} and ${ln.line}).`, ln.line);
          ir.subckts[c.key] = c;
          linesOf.set(c, []);
          stack.push(c);
          break;
        }
        case '.ends': {
          if (stack.length === 1) { diag('error', '.ends has no matching .subckt.', ln.line); break; }
          const c = stack.pop();
          skipping = false;
          if (c === dummy) break;
          c.endLine = ln.line;
          if (c.lib && ln.file === c.lib) c.fileEnd = ln.fileLine;
          if (toks[1] && toks[1].toLowerCase() !== c.key) diag('warning', `".ends ${toks[1]}" closes .subckt ${c.name}.`, ln.line);
          break;
        }
        case '.model': {
          if (cur === dummy) break;
          if (toks.length < 3) { diag('error', '.model needs a name and a type.', ln.line, where); break; }
          const m = parseModel(toks, ln);
          m.circuit = cur.name;
          const prev = cur.models[m.key];
          if (libCtx) {
            if (prev) break; // the netlist's own (or an earlier) definition wins
            m.lib = libCtx.file; m.fileLine = ln.fileLine; m.fileEnd = ln.fileEnd;
          } else if (prev && !prev.lib) diag('warning', `Model ${m.name} is defined twice (lines ${prev.line} and ${ln.line}).`, ln.line, where);
          cur.models[m.key] = m;
          break;
        }
        case '.param': case '.params':
          if (cur === dummy) break;
          for (const t of toks.slice(1)) {
            const kv = KV_RE.exec(t);
            if (!kv) { diag('warning', `Can't read "${t}" in .param (expected name=value).`, ln.line, where); continue; }
            const k = kv[1].toLowerCase();
            if (libCtx && cur.params[k]) continue;
            const p = mkParam(kv[1], kv[2], ln.line, cur.name);
            if (libCtx) { p.lib = libCtx.file; p.fileLine = ln.fileLine; p.fileEnd = ln.fileEnd; }
            cur.params[k] = p;
          }
          break;
        case '.global':
          for (const t of toks.slice(1)) if (!ir.globals.includes(t.toLowerCase())) ir.globals.push(t.toLowerCase());
          break;
        case '.include': case '.inc':
          include('include', toks, ln);
          break;
        case '.lib':
          if (!libCtx && hasEndl && toks.length === 2) break; // start of a library section inside this file
          if (libCtx && toks.length === 2 && !/\./.test(toks[1])) break; // a section marker in a library file
          include('lib', toks, ln);
          break;
        case '.endl':
          break;
        case '.func': {
          const nm = (toks[1] || '').split('(')[0].toLowerCase();
          if (nm && !ir.funcs.includes(nm)) ir.funcs.push(nm);
          if (!libCtx) ir.directives.push(mkDirective(cmd, ln));
          break;
        }
        case '.step': {
          const i = toks.findIndex(t => t.toLowerCase() === 'param');
          if (i >= 0 && toks[i + 1]) ir.stepParams.push(toks[i + 1].toLowerCase());
          ir.directives.push(mkDirective(cmd, ln));
          break;
        }
        default:
          ir.directives.push(mkDirective(cmd, ln));
      }
    }
    for (const ln of logical) handle(ln);
    while (stack.length > 1) {
      const c = stack.pop();
      if (c === dummy) continue;
      diag(c.lib ? 'info' : 'error', `.subckt ${c.name} has no matching .ends${c.lib ? ' in ' + c.lib : ''}.`, c.line);
    }

    // 4. Devices (all subcircuit names and models are known by now).
    const topDefs = dict();
    Object.assign(topDefs, top.params);
    for (const s of ir.stepParams) if (!topDefs[s]) topDefs[s] = { name: s, key: s, expr: null };
    const topScope = makeScope(topDefs, null);
    // Library subcircuits only matter when something uses them: parse those (and what they use) only.
    const needed = new Set([top]);
    const queue = [top];
    const parseIn = c => {
      const scope = c.isTop ? topScope : makeScope(c.params, topScope);
      for (const ln of linesOf.get(c)) {
        libCtx = ln.file ? { file: ln.file, fileLine: ln.fileLine, line: ln.line } : null;
        const d = parseDevice(ln, c, ir, scope);
        d.text = ln.text; // the whole line, continuation lines joined (for the details card)
        if (ln.file) { d.file = ln.file; d.fileLine = ln.fileLine; d.fileEnd = ln.fileEnd; }
        c.devices.push(d);
      }
      libCtx = null;
    };
    for (const c of linesOf.keys()) if (!c.lib && !needed.has(c)) { needed.add(c); queue.push(c); }
    while (queue.length) {
      const c = queue.shift();
      parseIn(c);
      for (const d of c.devices) {
        const sub = d.kind === 'subckt' && d.subckt ? ir.subckts[d.subckt.toLowerCase()] : null;
        if (sub && !needed.has(sub)) { needed.add(sub); queue.push(sub); }
      }
    }
    for (const c of [...linesOf.keys()]) if (!needed.has(c)) { delete ir.subckts[c.key]; linesOf.delete(c); }
    // ...and the same for library models
    const usedModels = new Set();
    for (const c of linesOf.keys()) for (const d of c.devices) if (d.model) usedModels.add(String(d.model).toLowerCase());
    for (const c of linesOf.keys()) for (const m of Object.values(c.models)) if (m.lib && !usedModels.has(m.key)) delete c.models[m.key];
    for (const inc of ir.includes) {
      if (!inc.file) continue;
      inc.subckts = Object.values(ir.subckts).filter(s => s.lib === inc.file).length;
      inc.models = [...linesOf.keys()].reduce((a, c) => a + Object.values(c.models).filter(m => m.lib === inc.file).length, 0);
    }

    // 5. Nets.
    for (const c of linesOf.keys()) buildNets(c, ir);

    // 6. Symbols: subcircuits that are one transistor or diode (vendor models), op-amps, comparators, gates.
    for (const c of Object.values(ir.subckts)) c.likeDevice = likeDevice(c, ir);
    for (const c of linesOf.keys()) {
      for (const d of c.devices) {
        const a = autoSymbol(d, c, ir);
        if (a) d.asDevice = a;
        const sub = d.kind === 'subckt' && d.subckt ? ir.subckts[d.subckt.toLowerCase()] : null;
        if (sub && sub.pinRoles && sub.ports.length === d.pins.length) d.pinRoles = sub.ports.map(p => sub.pinRoles[p.toLowerCase()] || null);
      }
    }
    // what an instance of each subcircuit will look like (for files that only define subcircuits)
    for (const c of Object.values(ir.subckts)) {
      c.symbolGuess = autoSymbol({ kind: 'subckt', subckt: c.name, pins: c.ports.map(p => ({ name: p, net: p, key: p.toLowerCase() })) }, top, ir);
    }
    // 7. "* netviz:" lines: symbols chosen by the user win over automatic matching (D34).
    applyNotes(ir, [...linesOf.keys()]);
    return ir;
  }

  /* ---------------- symbols (D31, D34, D35) ---------------- */

  // What each symbol needs. terms: terminal names in drawing order; need: terminals that must be connected.
  const GATE_INS = ['in1', 'in2', 'in3', 'in4', 'in5', 'in6', 'in7', 'in8'];
  const SYMBOLS = {
    opamp: { label: 'Op-amp', kind: 'opamp', terms: ['in-', 'in+', 'out', 'v+', 'v-'], need: ['in-', 'in+', 'out'], extras: true },
    comparator: { label: 'Comparator', kind: 'comparator', terms: ['in-', 'in+', 'out', 'v+', 'v-'], need: ['in-', 'in+', 'out'], extras: true },
    and: { label: 'AND gate', kind: 'gate', gate: 'and' }, nand: { label: 'NAND gate', kind: 'gate', gate: 'nand' },
    or: { label: 'OR gate', kind: 'gate', gate: 'or' }, nor: { label: 'NOR gate', kind: 'gate', gate: 'nor' },
    xor: { label: 'XOR gate', kind: 'gate', gate: 'xor' }, xnor: { label: 'XNOR gate', kind: 'gate', gate: 'xnor' },
    buf: { label: 'Buffer', kind: 'gate', gate: 'buf' }, inv: { label: 'Inverter', kind: 'gate', gate: 'inv' },
    schmitt: { label: 'Schmitt buffer', kind: 'gate', gate: 'schmitt' }, schmtinv: { label: 'Schmitt inverter', kind: 'gate', gate: 'schmtinv' },
    nmos: { label: 'NMOS', kind: 'mosfet', polarity: 'NMOS', terms: ['d', 'g', 's', 'b'], need: ['d', 'g', 's'] },
    pmos: { label: 'PMOS', kind: 'mosfet', polarity: 'PMOS', terms: ['d', 'g', 's', 'b'], need: ['d', 'g', 's'] },
    npn: { label: 'NPN', kind: 'bjt', polarity: 'NPN', terms: ['c', 'b', 'e', 's'], need: ['c', 'b', 'e'] },
    pnp: { label: 'PNP', kind: 'bjt', polarity: 'PNP', terms: ['c', 'b', 'e', 's'], need: ['c', 'b', 'e'] },
    njf: { label: 'N-JFET', kind: 'jfet', polarity: 'N-channel', terms: ['d', 'g', 's'], need: ['d', 'g', 's'] },
    pjf: { label: 'P-JFET', kind: 'jfet', polarity: 'P-channel', terms: ['d', 'g', 's'], need: ['d', 'g', 's'] },
    diode: { label: 'Diode', kind: 'diode', terms: ['a', 'k'], need: ['a', 'k'] },
    zener: { label: 'Zener diode', kind: 'diode', variant: 'zener', terms: ['a', 'k'], need: ['a', 'k'] },
    schottky: { label: 'Schottky diode', kind: 'diode', variant: 'schottky', terms: ['a', 'k'], need: ['a', 'k'] },
    led: { label: 'LED', kind: 'diode', variant: 'led', terms: ['a', 'k'], need: ['a', 'k'] },
    photodiode: { label: 'Photodiode', kind: 'diode', variant: 'photo', terms: ['a', 'k'], need: ['a', 'k'] },
    tvs: { label: 'TVS (two-way)', kind: 'diode', variant: 'tvs', terms: ['a', 'k'], need: ['a', 'k'] },
    nmos_k: { label: 'NMOS, Kelvin source', kind: 'mosfet', polarity: 'NMOS', terms: ['d', 'g', 's', 'ks'], need: ['d', 'g', 's', 'ks'] },
    pmos_k: { label: 'PMOS, Kelvin source', kind: 'mosfet', polarity: 'PMOS', terms: ['d', 'g', 's', 'ks'], need: ['d', 'g', 's', 'ks'] },
    igbt: { label: 'IGBT', kind: 'igbt', terms: ['c', 'g', 'e'], need: ['c', 'g', 'e'] },
    scr: { label: 'Thyristor (SCR)', kind: 'scr', terms: ['a', 'g', 'k'], need: ['a', 'g', 'k'] },
    triac: { label: 'TRIAC', kind: 'triac', terms: ['mt2', 'g', 'mt1'], need: ['mt2', 'g', 'mt1'] },
    diac: { label: 'DIAC', kind: 'diac', terms: ['1', '2'], need: ['1', '2'] },
    shunt: { label: 'Shunt reference (TL431)', kind: 'shunt', terms: ['k', 'ref', 'a'], need: ['k', 'ref', 'a'] },
    fuse: { label: 'Fuse', kind: 'fuse', terms: ['1', '2'], need: ['1', '2'] },
    bead: { label: 'Ferrite bead', kind: 'bead', terms: ['1', '2'], need: ['1', '2'] },
    varistor: { label: 'Varistor (MOV)', kind: 'varistor', terms: ['1', '2'], need: ['1', '2'] },
    thermistor: { label: 'Thermistor (NTC/PTC)', kind: 'thermistor', terms: ['1', '2'], need: ['1', '2'] },
    crystal: { label: 'Crystal', kind: 'crystal', terms: ['1', '2'], need: ['1', '2'] },
    battery: { label: 'Battery', kind: 'battery', terms: ['+', '-'], need: ['+', '-'] },
    lamp: { label: 'Lamp', kind: 'lamp', terms: ['1', '2'], need: ['1', '2'] },
    sparkgap: { label: 'Spark gap / GDT', kind: 'sparkgap', terms: ['1', '2'], need: ['1', '2'] },
    pot: { label: 'Potentiometer', kind: 'pot', terms: ['1', 'w', '2'], need: ['1', 'w', '2'] },
    opto: { label: 'Optocoupler', kind: 'opto', terms: ['a', 'k', 'c', 'e', 'b'], need: ['a', 'k', 'c', 'e'] },
    relay: { label: 'Relay', kind: 'relay', terms: ['c1', 'c2', 'com', 'no', 'nc'], need: ['c1', 'c2', 'com'] },
    dff: { label: 'D flip-flop', kind: 'ff', variant: 'dff', terms: ['d', 'clk', 'set', 'rst', 'q', 'qb'], need: ['d', 'clk'] },
    jkff: { label: 'JK flip-flop', kind: 'ff', variant: 'jkff', terms: ['j', 'k', 'clk', 'set', 'rst', 'q', 'qb'], need: ['j', 'k', 'clk'] },
    tff: { label: 'T flip-flop', kind: 'ff', variant: 'tff', terms: ['t', 'clk', 'set', 'rst', 'q', 'qb'], need: ['t', 'clk'] },
    srff: { label: 'SR flip-flop', kind: 'ff', variant: 'srff', terms: ['s', 'r', 'clk', 'set', 'rst', 'q', 'qb'], need: ['s', 'r'] },
    dlatch: { label: 'D latch', kind: 'ff', variant: 'dlatch', terms: ['d', 'en', 'set', 'rst', 'q', 'qb'], need: ['d', 'en'] },
    srlatch: { label: 'SR latch', kind: 'ff', variant: 'srlatch', terms: ['s', 'r', 'en', 'set', 'rst', 'q', 'qb'], need: ['s', 'r'] },
    tribuf: { label: 'Three-state buffer', kind: 'gate', gate: 'buf', terms: ['in1', 'out', 'en'], need: ['in1', 'out', 'en'] },
    triinv: { label: 'Three-state inverter', kind: 'gate', gate: 'inv', terms: ['in1', 'out', 'en'], need: ['in1', 'out', 'en'] },
    levelshift: { label: 'Level shifter', kind: 'gate', gate: 'lvl', terms: ['in1', 'out', 'vcca', 'vccb', 'en'], need: ['in1', 'out'] },
    box: { label: 'Box with pin names', kind: null },
  };
  for (const s of Object.values(SYMBOLS)) {
    if (s.kind === 'gate' && !s.terms) { s.terms = [...GATE_INS, 'out', 'outb']; s.need = ['out']; }
    if (s.kind === 'gate' || s.kind === 'ff') s.extras = true; // other pins become small named pins
  }

  // Pin names that say which terminal a pin is.
  const TERM_RE = {
    'in+': /^(in\+|\+in|inp|in_?p|vinp|vin\+|non_?inv|ninv|plus|\+|inplus|ip|pos_?in|in_?plus)$/i,
    'in-': /^(in-|-in|inn|in_?n|vinn|vin-|inv|minus|-|inminus|im|neg_?in|in_?minus)$/i,
    out: /^(out|o|vout|output|vo|y|q|z)$/i,
    outb: /^(outb|out_?n|nout|qb|qn|q_?bar|yb|y_?n)$/i,
    'v+': /^(v\+|vcc|vdd|vpos|vs\+|v_?pos|avdd|dvdd|pwr|vsupply|\+v|vs|vp|vplus|supply_?p|vccp)$/i,
    'v-': /^(v-|vee|vss|vneg|vs-|v_?neg|gnd|-v|com|vm|vminus|avss|agnd|dgnd)$/i,
    d: /^(d|dd|drain|d\d)$/i, g: /^(g|gg|gate|g\d)$/i, s: /^(s|ss|source|s\d|sub|substrate)$/i,
    b: /^(b|bulk|body|base|b\d)$/i, c: /^(c|col|collector|c\d)$/i, e: /^(e|emit|emitter|e\d)$/i,
    a: /^(a|an|anode|a\d)$/i, k: /^(k|cat|cathode|k\d)$/i,
    ks: /^(ks|kelvin|ss|s2|sk|kelvin_?s|sense|src_?k)$/i,
    ref: /^(ref|r|vref|adj)$/i, mt1: /^(mt1|t1|a1)$/i, mt2: /^(mt2|t2|a2)$/i,
    w: /^(w|wiper|wip|slider)$/i, 1: /^(1|a|end1|cw|e1)$/i, 2: /^(2|b|end2|ccw|e2)$/i,
    '+': /^(\+|p|pos|plus|vp|bat\+)$/i, '-': /^(-|n|neg|minus|vn|bat-)$/i,
    c1: /^(coil\+|coil1|c1|a1|l1|coil_?p|coil_?a)$/i, c2: /^(coil-|coil2|c2|a2|l2|coil_?n|coil_?b)$/i,
    com: /^(com|common|cm|c)$/i, no: /^(no|n_?o|normally_?open|no1)$/i, nc: /^(nc|n_?c|normally_?closed|nc1)$/i,
    clk: /^(clk|ck|cp|clock|c|clk_?in)$/i, en: /^(en|e|ena|enable|g|oe|oen|oe_?n|en_?n|enb|oeb|ce|gate|dir)$/i,
    set: /^(set|pre|preset|prn|pr|sd|setb|set_?n|prb|pre_?n)$/i, rst: /^(rst|reset|clr|clear|clrn|clrb|rd|rn|rstb|reset_?n|clr_?n|mr)$/i,
    q: /^(q|out|q0)$/i, qb: /^(qb|qn|q_?bar|nq|nout|qnot|q_?n|outb)$/i,
    j: /^j$/i, t: /^(t|toggle)$/i, r: /^r$/i,
    vcca: /^(vcca|vcc_?a|vdda|vl|vccl|vdd1|vcc1|vdd_?a|vio)$/i, vccb: /^(vccb|vcc_?b|vddb|vh|vcch|vdd2|vcc2|vdd_?b)$/i,
  };
  // data input of a flip-flop or latch is called D or DATA, not "drain"
  const FF_D = /^(d|data|din|d0|in)$/i;
  const GATE_IN_RE = /^(in\d*|i\d*|[a-h]|[a-h]\d|d\d*|input\d*)$/i;

  // Best guess of terminal -> pin index from pin names. Returns {map: {term: index}, extras: [index], joined: {term: [index]}}.
  // joined (D64): a terminal with several pins (a MOSFET's D1, D2; a diode's A1, A2): the first is in map, the rest here.
  function guessMap(symName, pinNames, skip) {
    const sym = SYMBOLS[symName];
    const map = {}, joined = {}, used = new Set(skip || []);
    const take = (term, re, many) => {
      const hits = pinNames.map((n, i) => (re.test(n) && !used.has(i) ? i : -1)).filter(i => i >= 0);
      if (hits.length === 1 || (many && hits.length > 1)) {
        map[term] = hits[0];
        if (hits.length > 1) joined[term] = hits.slice(1);
        hits.forEach(i => used.add(i));
      }
    };
    if (sym.kind === 'gate') {
      for (const t of ['en', 'vcca', 'vccb']) if (sym.terms.includes(t)) take(t, TERM_RE[t]);
      if (sym.terms.includes('outb')) take('outb', TERM_RE.outb);
      take('out', TERM_RE.out);
      let k = 0;
      const maxIn = sym.terms.filter(t => /^in\d/.test(t)).length;
      pinNames.forEach((n, i) => { if (!used.has(i) && GATE_IN_RE.test(n) && k < maxIn) { map[GATE_INS[k++]] = i; used.add(i); } });
    } else if (sym.kind === 'ff') {
      for (const t of ['clk', 'en', 'set', 'rst', 'qb', 'q', 'j', 'k', 't', 's', 'r']) if (sym.terms.includes(t)) take(t, TERM_RE[t]);
      if (sym.terms.includes('d')) take('d', FF_D);
    } else {
      // twice: a pin taken by one terminal (e.g. KS) can make another one unique (S); then several pins of one
      // terminal (D1, D2) go together
      for (let pass = 0; pass < 3; pass++) for (const t of sym.terms) if (TERM_RE[t] && map[t] == null) take(t, TERM_RE[t], pass === 2);
    }
    const extras = pinNames.map((n, i) => i).filter(i => !used.has(i));
    return { map, extras, joined };
  }
  const skipOf = d => d.pins.map((p, i) => i).filter(i => unusedPin(d, i));

  // The order LTspice and most vendors use when pin names are unknown.
  const DEFAULT_ORDER = {
    opamp: ['in+', 'in-', 'v+', 'v-', 'out'], comparator: ['in+', 'in-', 'v+', 'v-', 'out'],
    mosfet: ['d', 'g', 's', 'b'], bjt: ['c', 'b', 'e', 's'], jfet: ['d', 'g', 's'], diode: ['a', 'k'],
    igbt: ['c', 'g', 'e'], scr: ['a', 'k', 'g'], triac: ['mt2', 'mt1', 'g'], shunt: ['k', 'a', 'ref'],
    pot: ['1', 'w', '2'], opto: ['a', 'k', 'e', 'c', 'b'], relay: ['c1', 'c2', 'com', 'no', 'nc'],
    // XSPICE argument order (NULL arguments are skipped by the caller)
    dff: ['d', 'clk', 'set', 'rst', 'q', 'qb'], jkff: ['j', 'k', 'clk', 'set', 'rst', 'q', 'qb'], tff: ['t', 'clk', 'set', 'rst', 'q', 'qb'],
    srff: ['s', 'r', 'clk', 'set', 'rst', 'q', 'qb'], dlatch: ['d', 'en', 'set', 'rst', 'q', 'qb'], srlatch: ['s', 'r', 'en', 'set', 'rst', 'q', 'qb'],
    tribuf: ['in1', 'en', 'out'], triinv: ['in1', 'en', 'out'], levelshift: ['in1', 'out', 'vcca', 'vccb', 'en'],
  };
  // terminal order by position; `skip`: positions that are not pins (XSPICE NULL)
  function positionalMap(symName, n, skip) {
    const sym = SYMBOLS[symName];
    const map = {};
    const order = DEFAULT_ORDER[symName] || DEFAULT_ORDER[sym.kind];
    if (order) {
      let pin = 0;
      order.forEach((t, pos) => {
        if (skip && skip.includes(pos)) return; // that argument is NULL: no pin
        if (pin < n) map[t] = pin++;
      });
    } else if (sym.kind === 'gate') { // plain gates: inputs first, output last
      for (let i = 0; i < n - 1 && i < 8; i++) map[GATE_INS[i]] = i;
      map.out = n - 1;
    } else {
      sym.terms.forEach((t, i) => { if (i < n) map[t] = i; });
    }
    const used = new Set(Object.values(map));
    return { map, extras: [...Array(n).keys()].filter(i => !used.has(i)) };
  }

  // {map, extras} -> the device's drawing info (asDevice)
  function makeView(symName, map, extras, more) {
    const sym = SYMBOLS[symName];
    const terms = sym.terms.filter(t => map[t] != null);
    // more pins on a terminal (D64): only for terminals that are drawn, never the main pin again
    const joined = {};
    for (const [t, list] of Object.entries((more && more.joined) || {})) {
      if (map[t] == null) continue;
      const l = [...new Set(list)].filter(i => i !== map[t] && !Object.values(map).includes(i));
      if (l.length) joined[t] = l;
    }
    return Object.assign({
      sym: symName, kind: sym.kind, gate: sym.gate || null, polarity: sym.polarity || null, variant: sym.variant || null,
      terms, order: terms.map(t => map[t]), names: terms.map(t => t.toUpperCase()), extras: extras || [],
    }, more, { joined });
  }

  const OPAMP_NAME = /opamp|op-?amp|universalopamp|^lt1\d{3}|^lt6\d{3}|^ltc6\d{3}|^ad8\d{2}|^ada4|^opa\d|^tl0[78]\d|^lm(358|324|741|833|6\d{3})|^ua741|^mcp6\d{3}|^tlv\d{3,4}|^ne5532/i;
  const COMP_NAME = /comp|^lm(393|339|311|319|397)|^lt1(011|016|116|394|671|711|715|719|720)|^ltc1(440|540|696)|^tlv(35|70|18)|^adcmp|^max9(0|1|4|6|8)\d|^tl331/i;
  const XSPICE_GATES = { d_and: 'and', d_nand: 'nand', d_or: 'or', d_nor: 'nor', d_xor: 'xor', d_xnor: 'xnor', d_buffer: 'buf', d_inverter: 'inv' };
  const LT_GATE_SYM = { and: 'and', nand: 'nand', or: 'or', nor: 'nor', xor: 'xor', xnor: 'xnor', buf: 'buf', inv: 'inv', schmitt: 'schmitt', schmtbuf: 'schmitt', schmtinv: 'schmtinv', diffschmitt: 'schmitt', diffschmtbuf: 'schmitt', diffschmtinv: 'schmtinv' };

  // Part names that say what a vendor model is (first match wins)
  const NAME_RULES_2 = [
    [/zener|^bzx|^bzt|^bzv|^1n47\d\d|^1n52\d\d|^mmsz|^dz\d|^tzm/i, 'zener'],
    [/schottky|^bat\d|^bas[0-9]{2}|^mbr|^ss\d{1,2}[a-z]?$|^1n58\d\d|^rb\d|^stps|^sb\d{3}|^pmeg/i, 'schottky'],
    [/(^|[_\-\s])led|led($|[_\-\s])|^led/i, 'led'],
    [/photo|^bpw\d|^sfh2/i, 'photodiode'],
    [/tvs|^smbj|^smaj|^smcj|^p6ke|^1\.5ke|^esd|^pesd|^tpd\d/i, 'tvs'],
    [/diac|^db3|^db4/i, 'diac'],
    [/fuse/i, 'fuse'],
    [/bead|ferrite|^blm\d|^mpz\d|^bk\d{4}/i, 'bead'],
    [/varistor|^mov|_mov|^v\d+z[a-z]|^s\d{2}k\d|^b72\d/i, 'varistor'],
    [/ntc|ptc|thermistor|^ncp\d|^b57\d/i, 'thermistor'],
    [/xtal|crystal|quartz|^abm\d|^hc-?49/i, 'crystal'],
    [/batt|battery|li-?ion|lipo|nimh/i, 'battery'],
    [/lamp|bulb/i, 'lamp'],
    [/spark|gdt|gas_?discharge|arrester/i, 'sparkgap'],
  ];
  const NAME_RULES_3 = [
    [/igbt|^ikw|^ikp|^ika|^ikd|^irg[a-z]|^fgh|^fga|^stgw|^stgp|^ixg|^hgtg|^rgt/i, 'igbt'],
    [/scr|thyristor|^2n50(6\d)|^bt1(4|5)\d|^c10[36]|^tyn|^tic1\d\d|^mcr\d/i, 'scr'],
    [/triac|^bt13\d|^bta\d|^btb\d|^z0[1-9]|^mac\d/i, 'triac'],
    [/tl431|tlv431|lm431|az431|atl431|tl432|lmv431|ka431|ncp431/i, 'shunt'],
    [/pot|trimmer|rheostat/i, 'pot'],
  ];
  const nameRule = (name, rules) => { const r = rules.find(([re]) => re.test(String(name || ''))); return r ? r[1] : null; };
  const OPTO_NAME = /opto|^pc8\d\d|^4n\d\d|^tlp\d|^h11|^el8\d\d|^ltv|^sfh6|^vo6\d|^fod\d|^cny\d|^moc\d/i;
  const RELAY_NAME = /relay|^g5[a-z]|^g6[a-z]|^hf\d|^jqc|^srd|^tq2/i;
  const LEVEL_NAME = /level|translat|shifter|^txs0|^txb0|^sn74lvc1t|^74lvc1t|^sn74avc|^nlsx|^tca9406|^fxl/i;
  const XSPICE_MORE = { d_dff: 'dff', d_jkff: 'jkff', d_tff: 'tff', d_srff: 'srff', d_dlatch: 'dlatch', d_srlatch: 'srlatch', d_tristate: 'tribuf' };
  const DIODE_TYPE = { zener: 'zener', schottky: 'schottky', led: 'led', tvs: 'tvs', photo: 'photodiode' };

  // Zener, Schottky, LED...: from the model (LTspice's libraries write type=zener) or from the part name
  function diodeVariant(name, model) {
    const t = model && /\btype\s*=\s*"?([a-z]+)/i.exec(model.text || '');
    if (t) {
      const v = t[1].toLowerCase();
      for (const k of Object.keys(DIODE_TYPE)) if (v.startsWith(k)) return DIODE_TYPE[k];
      return null; // silicon, ...
    }
    const s = nameRule(name, NAME_RULES_2);
    return ['zener', 'schottky', 'led', 'photodiode', 'tvs'].includes(s) ? s : null;
  }

  // A symbol for a subcircuit instance from its pin names (when loaded) or its LTspice-style pin order (marked guessed)
  function viewFromPins(symName, d, sub, opts) {
    const sym = SYMBOLS[symName];
    if (sub) {
      const g = guessMap(symName, sub.ports);
      const complete = sym.need.every(t => g.map[t] != null) && (sym.extras || !g.extras.length);
      if (complete) return makeView(symName, g.map, g.extras, { source: 'auto', joined: g.joined });
      if (opts && opts.strict) return null;
    }
    const p = positionalMap(symName, d.pins.length);
    if (!sym.need.every(t => p.map[t] != null) || (!sym.extras && p.extras.length)) return null;
    return makeView(symName, p.map, p.extras, { source: 'auto', guessed: true });
  }

  function autoSymbol(d, c, ir) {
    if (d.kind === 'diode' && d.pins.length === 2) {
      const v = diodeVariant(d.model, findModel(d.model, c, ir));
      return v ? makeView(v, { a: 0, k: 1 }, [], { source: 'auto' }) : null;
    }
    if (d.kind === 'subckt' && d.subckt) {
      const sub = ir.subckts[d.subckt.toLowerCase()];
      if (sub && sub.likeDevice && sub.ports.length === d.pins.length) {
        const L = sub.likeDevice;
        const sym = L.kind === 'diode' ? (diodeVariant(d.subckt, null) || 'diode') : L.kind === 'mosfet' ? (/^P/i.test(L.polarity || '') ? 'pmos' : 'nmos')
          : L.kind === 'bjt' ? (/^P/i.test(L.polarity || '') ? 'pnp' : 'npn') : (/^P/i.test(L.polarity || '') ? 'pjf' : 'njf');
        const map = {};
        L.names.forEach((t, i) => { map[t.toLowerCase()] = L.order[i]; });
        return makeView(sym, map, [], { polarity: L.polarity, guessed: !!L.guessed, source: 'auto', joined: L.joined || {} });
      }
      const n = d.pins.length, ports = sub ? sub.ports : null;
      // parts recognized by their name
      let byName = n === 2 ? nameRule(d.subckt, NAME_RULES_2) : n === 3 ? nameRule(d.subckt, NAME_RULES_3) : null;
      if (!byName && n >= 4 && OPTO_NAME.test(d.subckt)) byName = 'opto';
      if (!byName && n >= 4 && RELAY_NAME.test(d.subckt)) byName = 'relay';
      if (!byName && LEVEL_NAME.test(d.subckt)) byName = 'levelshift';
      if (byName) { const v = viewFromPins(byName, d, sub); if (v) return v; }
      // parts recognized by their pin names alone
      if (ports) {
        for (const s of n === 3 ? ['igbt', 'scr', 'triac', 'shunt'] : n === 4 ? ['nmos_k'] : []) {
          const v = viewFromPins(s, d, sub, { strict: true });
          if (v && !v.extras.length) {
            if (s === 'nmos_k' && /pmos|pch|p-?chan/i.test(d.subckt)) return makeView('pmos_k', Object.fromEntries(v.terms.map((t, i) => [t, v.order[i]])), [], { source: 'auto' });
            return v;
          }
        }
        const tri = guessMap('tribuf', ports);
        if (tri.map.en != null && tri.map.in1 != null && tri.map.out != null && tri.extras.every(i => /^(v|gnd|vss|vcc|vdd)/i.test(ports[i]))) {
          return makeView(/inv/i.test(d.subckt) ? 'triinv' : 'tribuf', tri.map, tri.extras, { source: 'auto' });
        }
      }
      const isComp = COMP_NAME.test(d.subckt);
      const symName = isComp ? 'comparator' : 'opamp';
      if (sub) {
        const g = guessMap(symName, sub.ports);
        const supplyOnly = g.extras.length <= (isComp ? 3 : 2);
        if (g.map['in+'] != null && g.map['in-'] != null && g.map.out != null && supplyOnly) {
          return makeView(symName, g.map, g.extras, { source: 'auto' });
        }
        return null;
      }
      if ((isComp || OPAMP_NAME.test(d.subckt)) && d.pins.length === 5) { // not loaded: LTspice pin order
        const p = positionalMap(symName, 5);
        return makeView(symName, p.map, p.extras, { guessed: true, source: 'auto' });
      }
      return null;
    }
    if (d.kind === 'special' && d.model) {
      const lm = String(d.model).toLowerCase();
      if (d.form === 'ltspice' && (lm === 'dflop' || lm === 'srflop')) {
        // LTspice: In1..In5, OutB, Out, Com. DFLOP: D, CLK, PRE, CLR; SRFLOP: S, R, CLK (pin order guessed)
        const on = i => d.pins[i] && d.pins[i].key !== '0';
        const ins = lm === 'dflop' ? ['d', 'clk', 'set', 'rst'] : ['s', 'r', 'clk', 'set', 'rst'];
        const map = {};
        ins.forEach((t, i) => { if (on(i)) map[t] = i; });
        if (on(6)) map.q = 6;
        if (on(5)) map.qb = 5;
        const sym = lm === 'dflop' ? 'dff' : 'srff';
        if (!SYMBOLS[sym].need.every(t => map[t] != null)) return null;
        return makeView(sym, map, on(7) ? [7] : [], { source: 'auto', guessed: true });
      }
      if (d.form === 'ltspice' && LT_GATE_SYM[lm]) {
        // In1..In5, OutB, Out, Com: pins left on 0 are not connected
        const sym = LT_GATE_SYM[String(d.model).toLowerCase()];
        const on = i => d.pins[i] && d.pins[i].key !== '0';
        const map = {}, extras = [];
        let k = 0;
        for (let i = 0; i < 5; i++) if (on(i)) map[GATE_INS[k++]] = i;
        if (on(6) || !on(5)) map.out = 6;
        if (on(5)) map.outb = 5;
        if (on(7)) extras.push(7);
        if (!k) return null;
        return makeView(sym, map, extras, { source: 'auto' });
      }
      const m = findModel(d.model, c, ir);
      const mt = m ? String(m.type).toLowerCase() : '';
      const sym = XSPICE_GATES[mt] || XSPICE_MORE[mt];
      if (sym && d.pins.length >= 2) {
        const p = positionalMap(sym, d.pins.length, XSPICE_MORE[mt] ? d.nullAt : null);
        if (SYMBOLS[sym].need.every(t => p.map[t] != null)) return makeView(sym, p.map, p.extras, { source: 'auto' });
      }
    }
    return null;
  }

  /* ---------------- source waveforms (details card) ---------------- */

  const WAVE_ARGS = {
    PULSE: [['Initial value', 'v'], ['Pulsed value', 'v'], ['Delay', 's'], ['Rise time', 's'], ['Fall time', 's'], ['On time (width)', 's'], ['Period', 's'], ['Cycles', '']],
    SIN: [['Offset', 'v'], ['Amplitude', 'v'], ['Frequency', 'Hz'], ['Delay', 's'], ['Damping', '1/s'], ['Phase', '°'], ['Cycles', '']],
    EXP: [['Initial value', 'v'], ['Pulsed value', 'v'], ['Rise delay', 's'], ['Rise time constant', 's'], ['Fall delay', 's'], ['Fall time constant', 's']],
    SFFM: [['Offset', 'v'], ['Amplitude', 'v'], ['Carrier frequency', 'Hz'], ['Modulation index', ''], ['Signal frequency', 'Hz']],
    AM: [['Amplitude', 'v'], ['Offset', 'v'], ['Modulating frequency', 'Hz'], ['Carrier frequency', 'Hz'], ['Delay', 's']],
  };
  WAVE_ARGS.SINE = WAVE_ARGS.SIN;

  // A number, a parameter or a {expression}, using the circuit's and the top level's .param values
  function valueIn(text, circ, ir) {
    const lit = parseNumber(text);
    if (lit) return lit.value;
    const seen = new Set();
    const look = name => {
      const k = String(name).toLowerCase();
      if (seen.has(k) || seen.size > 50) return null;
      seen.add(k);
      const p = (circ && circ.params[k]) || ir.params[k];
      if (!p || p.expr == null) return null;
      const l = parseNumber(p.expr);
      return l ? l.value : evalExpr(stripAllBraces(p.expr), look);
    };
    const v = evalExpr(stripAllBraces(String(text)), look);
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  // V/I source -> { dc, ac, fn, args: [{name, unit, text, value}], points: [[t, v]], tEnd, at(t) }
  function describeSource(d, circ, ir) {
    const out = { dc: d.valueText, ac: null, fn: null, args: [], points: null, raw: null };
    const toks = String(d.spec || '').split(/\s+/);
    const ai = toks.findIndex(t => /^ac$/i.test(t));
    if (ai >= 0 && toks[ai + 1] !== undefined) out.ac = toks.slice(ai + 1, ai + 3).filter(t => !/\(/.test(t)).join(' ');
    const m = /\b(pulse|sine?|exp|pwl|sffm|am|trnoise|trrandom|pat)\s*\(([^)]*)\)/i.exec(d.spec || '');
    if (!m) return out;
    out.fn = m[1].toUpperCase() === 'SINE' ? 'SIN' : m[1].toUpperCase();
    out.raw = m[2].trim();
    const parts = out.raw.split(/[\s,]+/).filter(Boolean);
    const vUnit = d.kind === 'isource' ? 'A' : 'V';
    if (out.fn === 'PWL') {
      if (parts.some(p => /=|^r$|^file/i.test(p))) return out; // PWL file=..., repeat: shown as written
      const pts = [];
      for (let i = 0; i + 1 < parts.length; i += 2) pts.push([valueIn(parts[i], circ, ir), valueIn(parts[i + 1], circ, ir)]);
      if (pts.length && pts.every(p => p[0] != null && p[1] != null)) out.points = pts;
      out.args = (out.points || []).map((p, i) => ({ name: `Point ${i + 1}`, unit: '', text: `${fmtEng(p[0])}s → ${fmtEng(p[1])}${vUnit}`, value: null }));
    } else if (WAVE_ARGS[out.fn]) {
      out.args = parts.map((t, i) => {
        const spec = WAVE_ARGS[out.fn][i] || [`Argument ${i + 1}`, ''];
        return { name: spec[0], unit: spec[1] === 'v' ? vUnit : spec[1], text: t, value: valueIn(t, circ, ir) };
      });
    }
    // the waveform itself, for the preview
    const a = k => (out.args[k] && out.args[k].value != null ? out.args[k].value : null);
    if (out.fn === 'PULSE' && a(0) != null && a(1) != null) {
      const v1 = a(0), v2 = a(1), td = a(2) || 0, tr = a(3) || 1e-9, tf = a(4) || 1e-9, pw = a(5), per = a(6);
      const width = pw != null ? pw : Infinity, period = per != null && per > 0 ? per : Infinity, cycles = a(7);
      out.at = t => {
        if (t < td) return v1;
        let k = Math.floor((t - td) / period);
        if (cycles != null && cycles > 0 && k >= cycles) return v1;
        const tt = isFinite(period) ? (t - td) - k * period : t - td;
        if (tt < tr) return v1 + (v2 - v1) * tt / tr;
        if (tt < tr + width) return v2;
        if (tt < tr + width + tf) return v2 + (v1 - v2) * (tt - tr - width) / tf;
        return v1;
      };
      out.tEnd = isFinite(period) ? td + 2.2 * period : td + (isFinite(width) ? (tr + width + tf) * 1.6 : tr * 20 || 1e-3);
      // timing worked out from the arguments (idea 2): off time, frequency, duty cycle, peak-to-peak
      const per2 = isFinite(period) ? period : null, pw2 = isFinite(width) ? width : null;
      out.timing = {
        kind: 'PULSE', v1, v2, td, tr, tf, pw: pw2, per: per2, cycles: cycles != null && cycles > 0 ? cycles : null,
        trGiven: a(3) != null, tfGiven: a(4) != null,
        off: per2 != null && pw2 != null ? per2 - tr - pw2 - tf : null,
        freq: per2 ? 1 / per2 : null, duty: per2 && pw2 != null ? pw2 / per2 : null, vpp: Math.abs(v2 - v1),
      };
      // which part of the pulse a moment falls in
      out.timing.phase = t => {
        if (t < td) return 'delay';
        const k = Math.floor((t - td) / period);
        if (out.timing.cycles != null && k >= out.timing.cycles) return 'after the last cycle';
        const tt = isFinite(period) ? (t - td) - k * period : t - td;
        return tt < tr ? 'rise' : tt < tr + width ? 'on' : tt < tr + width + tf ? 'fall' : 'off';
      };
      // the corners of the waveform up to t1 (for an exact ideal trace), at most max of them
      out.corners = (t1, max) => {
        const cs = [td];
        for (let k = 0; cs.length < max; k++) {
          if (out.timing.cycles != null && k >= out.timing.cycles) break;
          const b = td + (isFinite(period) ? k * period : 0);
          if (b > t1) break;
          cs.push(b, b + tr, b + tr + width, b + tr + width + tf);
          if (!isFinite(period)) break;
        }
        return cs.filter(t => isFinite(t) && t <= t1);
      };
    } else if (out.fn === 'SIN' && a(1) != null && a(2)) {
      const vo = a(0) || 0, va = a(1), f = a(2), td = a(3) || 0, th = a(4) || 0, ph = (a(5) || 0) * Math.PI / 180;
      out.at = t => (t < td ? vo + va * Math.sin(ph) : vo + va * Math.exp(-(t - td) * th) * Math.sin(2 * Math.PI * f * (t - td) + ph));
      out.tEnd = td + 3 / f;
      out.timing = { kind: 'SIN', vo, va, f, per: 1 / f, td, damping: th, vpp: 2 * Math.abs(va), vmax: vo + Math.abs(va), vmin: vo - Math.abs(va) };
    } else if (out.fn === 'EXP' && a(0) != null && a(1) != null) {
      const v1 = a(0), v2 = a(1), td1 = a(2) || 0, t1 = a(3) || 1e-9, td2 = a(4) != null ? a(4) : td1 + 5 * t1, t2 = a(5) || t1;
      out.at = t => {
        let v = v1;
        if (t >= td1) v += (v2 - v1) * (1 - Math.exp(-(t - td1) / t1));
        if (t >= td2) v += (v1 - v2) * (1 - Math.exp(-(t - td2) / t2));
        return v;
      };
      out.tEnd = td2 + 5 * t2;
    } else if (out.fn === 'PWL' && out.points && out.points.length) {
      const pts = out.points;
      out.at = t => {
        if (t <= pts[0][0]) return pts[0][1];
        for (let i = 1; i < pts.length; i++) {
          if (t <= pts[i][0]) { const [t0, v0] = pts[i - 1], [t1, v1] = pts[i]; return t1 > t0 ? v0 + (v1 - v0) * (t - t0) / (t1 - t0) : v1; }
        }
        return pts[pts.length - 1][1];
      };
      out.tEnd = pts[pts.length - 1][0] * 1.08 || 1;
      const vs = pts.map(p => p[1]);
      out.timing = { kind: 'PWL', vmin: Math.min(...vs), vmax: Math.max(...vs), vpp: Math.max(...vs) - Math.min(...vs) };
      out.corners = (t1, max) => pts.map(p => p[0]).filter(t => t <= t1).slice(0, max);
    }
    return out;
  }

  // stop time of the first .tran line: ".tran tstep tstop [tstart [tmax]]", or LTspice's ".tran tstop"
  function tranStop(directives) {
    const d = (directives || []).find(x => String(x.cmd).toLowerCase() === '.tran');
    if (!d) return null;
    const nums = String(d.text).split(/\s+/).slice(1).map(t => parseNumber(t)).filter(Boolean).map(n => n.value);
    const v = nums.length === 1 ? nums[0] : nums[1];
    return v > 0 ? v : null;
  }

  // LTspice digital devices tie pins they do not use to 0: those are not drawn
  const unusedPin = (d, i) => d.kind === 'special' && d.form === 'ltspice' && d.pins[i] && d.pins[i].key === '0';

  // "* netviz: X1,X2 symbol=opamp in+=inp out=3" or "* netviz: subckt=LT1001 symbol=box"
  function applyNotes(ir, circuits) {
    const note = (sev, msg, line) => ir.diagnostics.push({ severity: sev, rule: 'netviz-note', message: msg, line, circuit: '(top)' });
    for (const n of ir.notes || []) {
      const toks = n.text.split(/\s+/).filter(Boolean);
      const kv = {}, names = [];
      for (const t of toks) {
        const m = /^([^=]+)=(.*)$/.exec(t);
        if (m) kv[m[1].toLowerCase()] = m[2]; else names.push(...t.split(',').filter(Boolean));
      }
      const symName = String(kv.symbol || '').toLowerCase();
      if (!SYMBOLS[symName]) { note('warning', `netviz note: unknown symbol "${kv.symbol || ''}". Use one of: ${Object.keys(SYMBOLS).join(', ')}.`, n.line); continue; }
      let targets = [];
      if (kv.subckt) {
        const k = kv.subckt.toLowerCase();
        for (const c of circuits) for (const d of c.devices) if (d.kind === 'subckt' && String(d.subckt).toLowerCase() === k) targets.push(d);
        if (!targets.length) note('info', `netviz note: no instance of subcircuit ${kv.subckt}.`, n.line);
      }
      for (const nm of names) {
        const d = ir.top.devices.find(x => x.key === nm.toLowerCase());
        if (d) targets.push(d); else note('warning', `netviz note: no device "${nm}" at top level.`, n.line);
      }
      const sym = SYMBOLS[symName];
      for (const d of targets) {
        d.noteLine = n.line;
        if (!sym.kind) { d.asDevice = null; d.forcedBox = true; continue; }
        const pinNames = d.pins.map(p => p.name);
        const given = Object.keys(kv).filter(k => k !== 'symbol' && k !== 'subckt');
        let base = given.length ? { map: {}, extras: [], joined: {} } : guessMap(symName, pinNames, skipOf(d));
        if (!given.length && sym.need.some(t => base.map[t] == null)) base = positionalMap(symName, d.pins.length);
        const map = Object.assign({}, base.map), joined = Object.assign({}, base.joined || {});
        let bad = false;
        for (const t of given) {
          if (!sym.terms.includes(t)) { note('warning', `netviz note: ${sym.label} has no terminal "${t}" (it has ${sym.terms.filter(x => !/^in[3-8]$/.test(x)).join(', ')}).`, n.line); bad = true; continue; }
          // "d=D1,D2": several pins on one terminal (D64); the first is drawn as the terminal, the others next to it
          const idx = [];
          for (const v of kv[t].split(',').filter(Boolean)) {
            let i = pinNames.findIndex(p => p.toLowerCase() === v.toLowerCase());
            if (i < 0 && /^\d+$/.test(v)) i = +v - 1;
            if (i < 0 || i >= d.pins.length) { note('warning', `netviz note: ${d.name} has no pin "${v}".`, n.line); bad = true; continue; }
            idx.push(i);
          }
          if (!idx.length) continue;
          map[t] = idx[0];
          if (idx.length > 1) joined[t] = idx.slice(1);
        }
        for (const t of Object.keys(map)) if (unusedPin(d, map[t]) && !sym.need.includes(t)) delete map[t]; // tied to 0 on this one
        const missing = sym.need.filter(t => map[t] == null);
        const usedIdx = new Set([...Object.values(map), ...Object.entries(joined).filter(([t]) => map[t] != null).flatMap(([, l]) => l)]);
        const extras = [...d.pins.keys()].filter(i => !usedIdx.has(i) && !unusedPin(d, i));
        if (missing.length || (sym.kind === 'gate' && !GATE_INS.some(t => map[t] != null))) {
          note('warning', `netviz note: ${d.name} as ${sym.label} needs ${missing.length ? missing.join(', ') : 'an input'}.`, n.line);
          continue;
        }
        if (extras.length && !sym.extras) {
          note('warning', `netviz note: ${d.name} has pins with no place on a ${sym.label}: ${extras.map(i => pinNames[i]).join(', ')}. Shown as a box.`, n.line);
          d.asDevice = null;
          continue;
        }
        if (extras.length > 4) { note('warning', `netviz note: ${d.name} has too many extra pins for a ${sym.label} symbol.`, n.line); continue; }
        if (!bad || Object.keys(map).length) d.asDevice = makeView(symName, map, extras, { source: 'note', joined });
      }
    }
  }

  /*
   * A subcircuit whose job is one transistor or diode: exactly one MOSFET, BJT or JFET (or only diodes between
   * the same two pins), and every subcircuit pin reaches one of its terminals directly or through series R/L
   * (package parasitics, gate resistor) or 0 V sources. Returns {kind, polarity, order: port index per terminal}.
   */
  // Pin names that say "this subcircuit is a transistor or diode" (vendor models built from behavioral sources).
  const NAME_SETS = [
    { kind: 'mosfet', terms: ['D', 'G', 'S'], re: [/^(d|dd|drain|d\d)$/i, /^(g|gg|gate|g\d)$/i, /^(s|ss|source|s\d)$/i] },
    { kind: 'bjt', terms: ['C', 'B', 'E'], re: [/^(c|col|collector|c\d)$/i, /^(b|base|b\d)$/i, /^(e|emit|emitter|e\d)$/i] },
    { kind: 'diode', terms: ['A', 'K'], re: [/^(a|an|anode|a\d)$/i, /^(k|c|cat|cathode|k\d)$/i] },
  ];
  function likeByNames(c, ir) {
    for (const set of NAME_SETS) {
      if (c.ports.length !== set.terms.length) continue;
      const order = set.re.map(re => { const hits = c.ports.map((p, i) => (re.test(p) ? i : -1)).filter(i => i >= 0); return hits.length === 1 ? hits[0] : -1; });
      if (order.some(i => i < 0) || new Set(order).size !== order.length) continue;
      // polarity: from a transistor somewhere inside, else from the name (marked as a guess)
      let polarity = null, guessed = false;
      if (set.kind !== 'diode') {
        const seen = new Set();
        const look = cc => {
          if (!cc || seen.has(cc)) return null;
          seen.add(cc);
          for (const d of cc.devices) {
            if (d.kind === set.kind && d.polarity) return d.polarity;
            if (d.kind === 'subckt' && d.subckt) { const p = look(ir.subckts[d.subckt.toLowerCase()]); if (p) return p; }
          }
          return null;
        };
        polarity = look(c);
        if (!polarity) {
          guessed = true;
          polarity = set.kind === 'mosfet' ? (/pmos|pfet|pchan|p-?ch/i.test(c.name) ? 'PMOS' : 'NMOS') : (/pnp/i.test(c.name) ? 'PNP' : 'NPN');
        }
      }
      return { kind: set.kind, polarity, order, names: set.terms, guessed, byNames: true };
    }
    // more pins than terminals, named so they group (D64): D1 D2 G S1 S2, A K1 K2...
    for (const [kind, sym] of [['mosfet', 'nmos'], ['bjt', 'npn'], ['diode', 'diode']]) {
      const g = guessMap(sym, c.ports);
      if (!Object.keys(g.joined).length || g.extras.length || !SYMBOLS[sym].need.every(t => g.map[t] != null)) continue;
      const terms = SYMBOLS[sym].terms.filter(t => g.map[t] != null);
      let polarity = null, guessed = false;
      if (kind !== 'diode') {
        const inner = c.devices.find(d => d.kind === kind && d.polarity);
        polarity = inner ? inner.polarity : kind === 'mosfet' ? (/pmos|pfet|pchan|p-?ch/i.test(c.name) ? 'PMOS' : 'NMOS') : (/pnp/i.test(c.name) ? 'PNP' : 'NPN');
        guessed = !inner;
      }
      return { kind, polarity, order: terms.map(t => g.map[t]), names: terms.map(t => t.toUpperCase()), joined: g.joined, guessed, byNames: true };
    }
    return null;
  }

  function likeDevice(c, ir) {
    if (!c.devices.length && !c.encrypted) return null;
    const structural = c.encrypted ? null : likeStructure(c);
    // pin names alone are trusted only for vendor models from library files, not for the user's own subcircuits
    return structural || (c.lib ? likeByNames(c, ir) : null);
  }

  function likeStructure(c) {
    const act = c.devices.filter(d => ['mosfet', 'bjt', 'jfet'].includes(d.kind));
    const diodes = c.devices.filter(d => d.kind === 'diode');
    let main, terms;
    if (act.length === 1) {
      main = act[0];
      terms = main.kind === 'mosfet' ? ['D', 'G', 'S'] : main.kind === 'bjt' ? ['C', 'B', 'E'] : ['D', 'G', 'S'];
    } else if (!act.length && diodes.length >= 1) {
      main = diodes[0];
      terms = ['A', 'K'];
    } else return null;
    if (c.devices.some(d => d.kind === 'subckt' || d.kind === 'special')) return null;
    const portIdx = new Map(c.ports.map((p, i) => [p.toLowerCase(), i]));
    // walk from a net to a subcircuit pin through series parts only
    const series = d => (d.kind === 'resistor' || d.kind === 'inductor' || (d.kind === 'vsource' && !d.valueNum)) && d.pins.length === 2;
    const reach = start => {
      const seen = new Set([start]), q = [start];
      while (q.length) {
        const n = q.shift();
        if (portIdx.has(n)) return portIdx.get(n);
        const net = c.nets[n];
        if (!net) continue;
        for (const cn of net.conns) {
          const d = c.devices[cn.dev];
          if (!series(d)) continue;
          const other = d.pins[1 - cn.index].key;
          if (!seen.has(other)) { seen.add(other); q.push(other); }
        }
      }
      return -1;
    };
    let order = terms.map((t, i) => reach(main.pins[i].key));
    if (order.some(i => i < 0) || new Set(order).size !== order.length) return null;
    let joined = null;
    if (order.length !== c.ports.length) {
      // several pins on one terminal (D64): every pin a terminal reaches through series parts (D1 and D2 joined by a
      // package resistor); each pin may belong to one terminal only, and every pin must belong to one
      // past a pin, only package parasitics lead on (a few ohms, a few nH, 0 V sources): a gate-source resistor of
      // megaohms must not join the gate to the source pins
      const tiny = d => (d.kind === 'resistor' ? d.valueNum != null && Math.abs(d.valueNum) <= 10 : d.kind === 'inductor' ? d.valueNum != null && Math.abs(d.valueNum) <= 100e-9 : true);
      const reachAll = start => {
        const seen = new Set([start]), q = [[start, false]], found = [];
        while (q.length) {
          const [n, past] = q.shift();
          const atPort = portIdx.has(n);
          if (atPort && !found.includes(portIdx.get(n))) found.push(portIdx.get(n));
          const net = c.nets[n];
          if (!net) continue;
          for (const cn of net.conns) {
            const d = c.devices[cn.dev];
            if (!series(d) || ((past || atPort) && !tiny(d))) continue;
            const other = d.pins[1 - cn.index].key;
            if (!seen.has(other)) { seen.add(other); q.push([other, past || atPort]); }
          }
        }
        return found;
      };
      const sets = terms.map((t, i) => reachAll(main.pins[i].key));
      const all = sets.flat();
      if (new Set(all).size !== all.length || all.length !== c.ports.length) return null; // extra pins (thermal, sense) would have nowhere to go
      order = sets.map(s => s[0]);
      joined = {};
      terms.forEach((t, i) => { if (sets[i].length > 1) joined[t.toLowerCase()] = sets[i].slice(1); });
    }
    if (main.kind === 'diode' && diodes.some(d => {
      const o = [reach(d.pins[0].key), reach(d.pins[1].key)];
      return !(o[0] === order[0] && o[1] === order[1]);
    })) return null;
    const kind = main.kind;
    return { kind, polarity: main.polarity || null, order, names: terms, joined };
  }

  root.NetVizParser = {
    parse, parseNumber, fmtEng, tokenizeLine, stripInlineComment, evalExpr, scanExpr,
    stripAllBraces, isBraced, SPECS, SYMBOLS, guessMap, positionalMap, unusedPin, describeSource, valueIn,
    tranStop, findModel,
  };
})(typeof window !== 'undefined' ? window : globalThis);
