/*
 * NetViz expressions for the waveform panel (D50): math traces such as V(out)-V(in), V(out)*I(R1), db(V(out)/V(in)).
 *   compile(text) -> AST (throws Error with a readable message)
 *   evaluate(ast, ctx) -> { re: Float64Array, im: Float64Array|null, unit }
 *     ctx: { n, x: Float64Array (time or frequency), runs: [{start, end}], complex,
 *            signal(kind, args, text) -> { re, im|null, unit } }  kind: 'v' (1 or 2 nets), 'i', 'ipin' (Ic, Id...), 'raw'
 * Works on whole arrays. AC results are complex: + - * / and abs/mag/db/re/im/ph work on them; a complex result is
 * shown in dB like the other AC traces. Expressions are not saved: they last until the results are cleared.
 * Exposes window.NetVizExpr = { compile, evaluate, FUNCS }.
 */
(function (root) {
  'use strict';
  const num = t => (root.NetVizParser ? root.NetVizParser.parseNumber(t) : (isFinite(+t) ? { value: +t } : null));

  // name -> [arguments, real only, description]
  const FUNCS = {
    abs: [1, false, 'absolute value (magnitude for AC)'], mag: [1, false, 'magnitude'], db: [1, false, '20·log10 of the magnitude'],
    re: [1, false, 'real part'], im: [1, false, 'imaginary part'], ph: [1, false, 'phase in degrees'],
    sqrt: [1, true, 'square root'], exp: [1, true, 'e to the power'], ln: [1, true, 'natural log'], log: [1, true, 'natural log'],
    log10: [1, true, 'log base 10'], sin: [1, true, 'sine'], cos: [1, true, 'cosine'], tan: [1, true, 'tangent'], atan: [1, true, 'arctangent'],
    sgn: [1, true, 'sign'], min: [2, true, 'smaller of two'], max: [2, true, 'larger of two'],
    ddt: [1, true, 'derivative over time'], d: [1, true, 'derivative over time'], idt: [1, true, 'integral over time from the start'],
    integ: [1, true, 'integral over time from the start'],
  };
  const SIGNAL = /^(v|i|i[a-z])$/i; // V(a), V(a,b), I(R1), Ic(Q1), Id(M1)...

  function lex(text) {
    const toks = [];
    let i = 0;
    const s = String(text);
    while (i < s.length) {
      const c = s[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '*' && s[i + 1] === '*') { toks.push({ t: 'op', v: '^', at: i }); i += 2; continue; }
      if ('+-*/^(),'.includes(c)) { toks.push({ t: 'op', v: c, at: i }); i++; continue; }
      let m;
      if ((m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?[a-zµ]*/i.exec(s.slice(i)))) {
        const n = num(m[0]);
        if (!n) throw new Error(`"${m[0]}" is not a number`);
        toks.push({ t: 'num', v: n.value, at: i });
        i += m[0].length;
        continue;
      }
      if ((m = /^[A-Za-z_][\w#.$:]*/.exec(s.slice(i)))) {
        const name = m[0];
        i += name.length;
        // V( ... ): take the text up to the closing bracket as net or device names
        let j = i;
        while (j < s.length && /\s/.test(s[j])) j++;
        if (SIGNAL.test(name) && !FUNCS[name.toLowerCase()] && s[j] === '(') {
          const close = s.indexOf(')', j);
          if (close < 0) throw new Error(`${name}( has no closing bracket`);
          const args = s.slice(j + 1, close).split(',').map(a => a.trim());
          if (args.some(a => !a)) throw new Error(`${name}(${s.slice(j + 1, close)}) needs a name inside the brackets`);
          toks.push({ t: 'sig', name, args, text: `${name}(${args.join(',')})`, at: i - name.length });
          i = close + 1;
          continue;
        }
        toks.push({ t: 'id', v: name, at: i - name.length });
        continue;
      }
      throw new Error(`Unexpected "${c}"`);
    }
    return toks;
  }

  function compile(text) {
    if (!String(text || '').trim()) throw new Error('Type an expression, for example V(out)-V(in)');
    const toks = lex(text);
    let p = 0;
    const peek = v => toks[p] && toks[p].t === 'op' && toks[p].v === v;
    const expect = v => { if (!peek(v)) throw new Error(toks[p] ? `Expected "${v}" before "${toks[p].v || toks[p].text}"` : `Expected "${v}" at the end`); p++; };
    function expr() {
      let a = term();
      while (peek('+') || peek('-')) { const op = toks[p++].v; a = { t: 'bin', op, a, b: term() }; }
      return a;
    }
    function term() {
      let a = unary();
      while (peek('*') || peek('/')) { const op = toks[p++].v; a = { t: 'bin', op, a, b: unary() }; }
      return a;
    }
    function unary() {
      if (peek('-')) { p++; return { t: 'neg', a: unary() }; }
      if (peek('+')) { p++; return unary(); }
      return power();
    }
    function power() {
      const a = primary();
      if (peek('^')) { p++; return { t: 'bin', op: '^', a, b: unary() }; }
      return a;
    }
    function primary() {
      const k = toks[p];
      if (!k) throw new Error('The expression ends too early');
      if (k.t === 'num') { p++; return { t: 'num', v: k.v }; }
      if (k.t === 'sig') {
        p++;
        const kind = /^v$/i.test(k.name) ? 'v' : /^i$/i.test(k.name) ? 'i' : 'ipin';
        if (kind === 'v' && k.args.length > 2) throw new Error(`${k.text}: V() takes one or two nets`);
        if (kind !== 'v' && k.args.length !== 1) throw new Error(`${k.text}: ${k.name}() takes one device`);
        return { t: 'sig', kind, name: k.name, args: k.args, text: k.text };
      }
      if (peek('(')) { p++; const e = expr(); expect(')'); return e; }
      if (k.t === 'id') {
        p++;
        const low = k.v.toLowerCase();
        if (peek('(')) {
          const fn = FUNCS[low];
          if (!fn) throw new Error(`Unknown function ${k.v}(). Known: ${Object.keys(FUNCS).join(', ')}`);
          p++;
          const args = [expr()];
          while (peek(',')) { p++; args.push(expr()); }
          expect(')');
          if (args.length !== fn[0]) throw new Error(`${k.v}() takes ${fn[0]} argument${fn[0] > 1 ? 's' : ''}`);
          return { t: 'fn', name: low, args };
        }
        if (low === 'pi') return { t: 'num', v: Math.PI };
        if (low === 'time' || low === 'freq' || low === 'frequency') return { t: 'x' };
        return { t: 'sig', kind: 'raw', args: [k.v], text: k.v }; // a trace name from the file, e.g. v1#branch
      }
      throw new Error(`Unexpected "${k.v}"`);
    }
    const ast = expr();
    if (p < toks.length) throw new Error(`Unexpected "${toks[p].v || toks[p].text}"`);
    return ast;
  }

  // units through the arithmetic: V*A = W, V/A = Ω, A/V = S; mixed sums or unknown products give no unit
  function mulUnit(a, b, op) {
    if (op === '*') {
      if (a.konst || !a.unit) return b.unit;
      if (b.konst || !b.unit) return a.unit;
      if ((a.unit === 'V' && b.unit === 'A') || (a.unit === 'A' && b.unit === 'V')) return 'W';
      return '';
    }
    if (b.konst || !b.unit) return a.unit;
    if (a.unit === b.unit) return '';
    if (a.unit === 'V' && b.unit === 'A') return 'Ω';
    if (a.unit === 'A' && b.unit === 'V') return 'S';
    return '';
  }

  function evaluate(ast, ctx) {
    const n = ctx.n;
    const fill = v => new Float64Array(n).fill(v);
    const val = (re, im, unit, konst) => ({ re, im: im || null, unit: unit || '', konst: !!konst });
    const realOnly = (what, v) => { if (v.im) throw new Error(`${what} works only on real values (not on AC results)`); };
    const map1 = (a, fn) => { const o = new Float64Array(n); for (let i = 0; i < n; i++) o[i] = fn(a[i]); return o; };
    const runs = ctx.runs && ctx.runs.length ? ctx.runs : [{ start: 0, end: n - 1 }];
    function ev(node) {
      switch (node.t) {
        case 'num': return val(fill(node.v), null, '', true);
        case 'x': return val(Float64Array.from(ctx.x), null, ctx.complex ? 'Hz' : 's');
        case 'sig': {
          const s = ctx.signal(node.kind, node.args, node.text);
          return val(s.re, s.im, s.unit);
        }
        case 'neg': { const a = ev(node.a); return val(map1(a.re, v => -v), a.im && map1(a.im, v => -v), a.unit, a.konst); }
        case 'bin': {
          const a = ev(node.a), b = ev(node.b), op = node.op;
          if (op === '^') {
            realOnly('^', a); realOnly('^', b);
            const o = new Float64Array(n);
            for (let i = 0; i < n; i++) o[i] = Math.pow(a.re[i], b.re[i]);
            return val(o, null, '', a.konst && b.konst);
          }
          const re = new Float64Array(n), cx = a.im || b.im, im = cx ? new Float64Array(n) : null;
          const ai = a.im || null, bi = b.im || null;
          for (let i = 0; i < n; i++) {
            const ar = a.re[i], br = b.re[i], aj = ai ? ai[i] : 0, bj = bi ? bi[i] : 0;
            if (op === '+') { re[i] = ar + br; if (im) im[i] = aj + bj; }
            else if (op === '-') { re[i] = ar - br; if (im) im[i] = aj - bj; }
            else if (op === '*') { re[i] = ar * br - aj * bj; if (im) im[i] = ar * bj + aj * br; }
            else { const d = br * br + bj * bj; re[i] = (ar * br + aj * bj) / d; if (im) im[i] = (aj * br - ar * bj) / d; }
          }
          let unit;
          if (op === '+' || op === '-') unit = a.unit === b.unit ? a.unit : a.konst ? b.unit : b.konst ? a.unit : '';
          else unit = mulUnit(a, b, op);
          return val(re, im, unit, a.konst && b.konst);
        }
        case 'fn': {
          const args = node.args.map(ev), a = args[0], name = node.name, spec = FUNCS[name];
          if (spec[1]) for (const v of args) realOnly(name + '()', v);
          const mag = () => (a.im ? a.re.map((r, i) => Math.hypot(r, a.im[i])) : map1(a.re, Math.abs));
          switch (name) {
            case 'abs': case 'mag': return val(mag(), null, a.unit);
            case 'db': return val(map1(mag(), v => 20 * Math.log10(Math.max(v, 1e-30))), null, 'dB');
            case 're': return val(Float64Array.from(a.re), null, a.unit);
            case 'im': return val(a.im ? Float64Array.from(a.im) : fill(0), null, a.unit);
            case 'ph': return val(a.im ? a.re.map((r, i) => (Math.atan2(a.im[i], r) * 180) / Math.PI) : map1(a.re, v => (v < 0 ? 180 : 0)), null, '°');
            case 'sqrt': return val(map1(a.re, Math.sqrt), null, '');
            case 'exp': return val(map1(a.re, Math.exp), null, '');
            case 'ln': case 'log': return val(map1(a.re, Math.log), null, '');
            case 'log10': return val(map1(a.re, Math.log10), null, '');
            case 'sin': return val(map1(a.re, Math.sin), null, '');
            case 'cos': return val(map1(a.re, Math.cos), null, '');
            case 'tan': return val(map1(a.re, Math.tan), null, '');
            case 'atan': return val(map1(a.re, Math.atan), null, '');
            case 'sgn': return val(map1(a.re, Math.sign), null, '');
            case 'min': case 'max': {
              const b = args[1], o = new Float64Array(n), f = name === 'min' ? Math.min : Math.max;
              for (let i = 0; i < n; i++) o[i] = f(a.re[i], b.re[i]);
              return val(o, null, a.unit === b.unit || b.konst ? a.unit : a.konst ? b.unit : '');
            }
            case 'ddt': case 'd': {
              if (ctx.complex) throw new Error('ddt() works on transient results only');
              const o = new Float64Array(n), x = ctx.x;
              for (const r of runs) { // each .step run on its own
                for (let i = r.start; i <= r.end; i++) {
                  const i0 = Math.max(r.start, i - 1), i1 = Math.min(r.end, i + 1), dx = x[i1] - x[i0];
                  o[i] = dx ? (a.re[i1] - a.re[i0]) / dx : (i > r.start ? o[i - 1] : 0);
                }
              }
              return val(o, null, a.unit ? a.unit + '/s' : '1/s');
            }
            case 'idt': case 'integ': {
              if (ctx.complex) throw new Error('idt() works on transient results only');
              const o = new Float64Array(n), x = ctx.x;
              for (const r of runs) {
                o[r.start] = 0;
                for (let i = r.start + 1; i <= r.end; i++) o[i] = o[i - 1] + ((a.re[i] + a.re[i - 1]) / 2) * (x[i] - x[i - 1]);
              }
              return val(o, null, a.unit === 'A' ? 'C' : a.unit === 'W' ? 'J' : a.unit ? a.unit + '·s' : 's');
            }
          }
        }
      }
      throw new Error('Cannot work out this expression');
    }
    const out = ev(ast);
    return { re: out.re, im: out.im, unit: out.unit };
  }

  root.NetVizExpr = { compile, evaluate, FUNCS };
})(typeof window !== 'undefined' ? window : globalThis);
