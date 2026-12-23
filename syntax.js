/*
 * NetViz syntax colors for the netlist box (D74). Plain JavaScript, no dependencies. Exposes window.NetVizSyntax.
 *
 *   tokens(line, ctx) -> [[class, text], ...]; the texts joined give the line back exactly.
 *   ctx: { head: the first line of a "+" continuation (or null), control: inside .control, title: the title line,
 *          types: Set of lower-case subcircuit and model names }
 *   Classes: com comment, dir .directive, dev device name, sub X device name, num number, gnd ground node, kw keyword,
 *            fn function, prop name=, type model or subcircuit name, str text in "" or a file name, op brackets and
 *            operators, '' everything else (nodes, parameters in expressions).
 */
(function (root) {
  'use strict';

  const NUM = '(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?[a-zµμΩ%]*';
  const NUM_ALL = new RegExp(`^[+-]?${NUM}$`, 'i'), NUM_AT = new RegExp(`${NUM}(?![\\w.$#])`, 'iy');
  const words = s => new Set(s.split(' '));
  const DEV_KW = words('dc ac sin sine pulse pwl exp sffm am trnoise trrandom external wavefile file repeat endrepeat for forever poly table value vol cur freq laplace chebyshev params: on off noiseless uic temp tc');
  const DOT_KW = words('param list dec oct lin data find when trig targ at from to rise fall cross last avg max min pp rms integ deriv uic startup steady op dc ac tran noise voltage current params: func ako: temp all');
  const MODEL_KW = words('r c l sw csw urc ltra d npn pnp nmos pmos njf pjf nmf pmf vdmos nigbt pigbt res cap ind vswitch iswitch');
  const PATH_DOTS = words('.include .inc .lib .incl .loadbias .savebias .wave');
  // how many words after the name can be nodes: a 0 there is ground, later it is a number
  const NODES = { x: Infinity, m: 4, e: 4, g: 4, s: 4, t: 4, o: 4, q: 4, j: 3, z: 3, u: 3 };
  const MAX = 4000; // characters colored in one line; the rest of a longer one (a huge PWL) stays plain

  // where an inline comment starts: ";", " $", " //" outside "" (the same rule as in parser.js)
  function commentAt(s) {
    let quote = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '"') quote = !quote;
      if (quote) continue;
      if (ch === ';') return i;
      if ((ch === '$' || (ch === '/' && s[i + 1] === '/')) && (i === 0 || /\s/.test(s[i - 1]))) return i;
    }
    return s.length;
  }

  function tokens(line, ctx) {
    ctx = ctx || {};
    const out = [];
    const put = (cls, text) => {
      if (!text) return;
      const last = out[out.length - 1];
      if (last && last[0] === cls) last[1] += text; else out.push([cls, text]);
    };
    if (ctx.title || /^\s*\*/.test(line)) { put('com', line); return out; }
    if (ctx.control && /^\s*#/.test(line)) { put('com', line); return out; }
    const cut = Math.min(commentAt(line), MAX), s = line.slice(0, cut), tail = line.slice(cut);

    let i = 0, n = 0; // n: words so far (the name is word 0)
    const lead = /^\s*/.exec(s)[0];
    put('', lead);
    i = lead.length;
    const cont = s[i] === '+';
    let first = s.slice(i);
    if (cont) { put('op', '+'); i++; n = 5; first = String(ctx.head || '').trim(); }
    const dot = first[0] === '.' ? (/^\.\w*/.exec(first)[0]).toLowerCase() : '';
    const letter = dot || ctx.control ? '' : (first[0] || '').toLowerCase();
    const nodes = cont && letter !== 'x' ? 0 : NODES[letter] || 2;
    const typeFrom = letter === 'x' ? 2 : 3;
    const isType = w => ctx.types && ctx.types.has(w.toLowerCase());
    const after = k => { while (s[k] === ' ' || s[k] === '\t') k++; return k; };
    const isProp = k => { k = after(k); return s[k] === '=' && s[k + 1] !== '='; };

    if (PATH_DOTS.has(dot) && !cont) {
      put('dir', s.slice(i, i + dot.length));
      put('str', s.slice(i + dot.length));
      put(cut < MAX ? 'com' : '', tail);
      return out;
    }
    let depth = 0, quoted = false, glued = false; // glued: right after "=", an expression up to the next space
    while (i < s.length) {
      const ch = s[i];
      if (/\s/.test(ch)) { put('', ch); if (!depth && !quoted) glued = glued && s[i - 1] === '='; i++; continue; }
      if (ch === '"') { const e = s.indexOf('"', i + 1), j = e < 0 ? s.length : e + 1; put('str', s.slice(i, j)); i = j; n++; continue; }
      if (ch === "'") { quoted = !quoted; put('op', ch); i++; continue; }
      if ('({'.includes(ch)) { depth++; put('op', ch); i++; continue; }
      if (')}'.includes(ch)) { depth = Math.max(0, depth - 1); put('op', ch); i++; continue; }
      if (ch === '=' || ch === ',') { put('op', ch); i++; if (ch === '=') glued = true; continue; }

      if (depth || quoted || glued) { // inside an expression or a list of values
        NUM_AT.lastIndex = i;
        const m = NUM_AT.exec(s);
        if (m) { put('num', m[0]); i += m[0].length; continue; }
        const w = /^[^\s(){}=,"'*/+\-<>&|!?:^~]+/.exec(s.slice(i, i + 200));
        if (!w) { put('op', ch); i++; continue; }
        const j = i + w[0].length;
        put(isProp(j) ? 'prop' : s[j] === '(' ? 'fn' : '', w[0]);
        i = j;
        continue;
      }
      const w = /^[^\s(){}=,"']+/.exec(s.slice(i))[0], j = i + w.length, lc = w.toLowerCase();
      let cls = '';
      if (n === 0) cls = dot ? 'dir' : ctx.control ? 'kw' : letter === 'x' ? 'sub' : /[a-z]/.test(letter) ? 'dev' : '';
      else if (!dot && !ctx.control && lc === '0' && n <= nodes) cls = 'gnd';
      else if (!dot && !ctx.control && n <= Math.min(nodes, 2) && letter !== 'k') cls = '';
      else if (isProp(j)) cls = 'prop';
      else if (n === 1 && /^\.(subckt|ends|model|macro|eom)$/.test(dot)) cls = 'type';
      else if (NUM_ALL.test(w)) cls = !dot && !ctx.control && n <= nodes ? '' : 'num'; // a node may be named 5
      else if (dot === '.model' && n === 2 && MODEL_KW.has(lc)) cls = 'kw';
      else if (s[j] === '(') cls = DEV_KW.has(lc) ? 'kw' : 'fn';
      else if (dot === '.subckt') cls = lc === 'params:' ? 'kw' : '';
      else if (dot ? DOT_KW.has(lc) : !ctx.control && letter !== 'x' && DEV_KW.has(lc)) cls = 'kw';
      else if (lc === 'params:') cls = 'kw';
      else if (!dot && (cont || n >= typeFrom) && isType(w)) cls = 'type';
      else if (/^[-+*/<>&|!?:^~]+$/.test(w)) cls = 'op';
      put(cls, w);
      i = j;
      n++;
    }
    put(cut < MAX || line[cut] === ';' ? 'com' : '', tail);
    return out;
  }

  // the lines of a text: where each starts, and which are inside .control ... .endc
  function index(text) {
    const starts = [0], control = [];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    const lineAt = pos => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= pos) lo = m; else hi = m - 1; } return lo; };
    const re = /^[ \t]*\.(control|endc)\b/gim;
    let m, from = -1;
    while ((m = re.exec(text))) {
      const ln = lineAt(m.index);
      if (m[1].toLowerCase() === 'control') { if (from < 0) from = ln; } else if (from >= 0) { control.push([from, ln]); from = -1; }
    }
    if (from >= 0) control.push([from, starts.length]);
    const line = k => text.slice(starts[k], k + 1 < starts.length ? starts[k + 1] - 1 : text.length);
    return { text, starts, control, line, count: starts.length };
  }

  // tokens of the lines a..b (0-based, b not included); opts: { titleLine (1-based, 0 for none), types }
  function lines(ix, a, b, opts) {
    const o = opts || {}, out = [];
    let head = null;
    const isHead = t => /\S/.test(t) && !/^\s*[+*]/.test(t);
    for (let k = a - 1; k >= 0 && k > a - 500; k--) { const t = ix.line(k); if (isHead(t)) { head = t; break; } }
    for (let k = a; k < b; k++) {
      const t = ix.line(k);
      if (isHead(t)) head = t;
      out.push(tokens(t, { head, control: ix.control.some(([x, y]) => k > x && k < y), title: k + 1 === o.titleLine, types: o.types }));
    }
    return out;
  }

  root.NetVizSyntax = { tokens, index, lines };
})(typeof window !== 'undefined' ? window : globalThis);
