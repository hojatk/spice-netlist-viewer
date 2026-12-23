/*
 * NetViz lint: electrical rule checks on the IR made by NetVizParser.
 * Exposes window.NetVizLint.lint(ir) -> [{severity, rule, message, line, circuit, device?, net?}]
 * severity is 'error', 'warning' or 'info'. Parser problems (ir.diagnostics) are included.
 */
(function (root) {
  'use strict';
  const P = root.NetVizParser;
  const SEV_RANK = { error: 0, warning: 1, info: 2 };
  const MODEL_KINDS = new Set(['diode', 'bjt', 'mosfet', 'jfet', 'mesfet', 'vswitch', 'cswitch', 'ltline', 'urc', 'special']);
  const UNIT = { resistor: 'Ω', capacitor: 'F', inductor: 'H' };

  class UF {
    constructor() { this.p = new Map(); }
    find(x) {
      if (!this.p.has(x)) { this.p.set(x, x); return x; }
      let r = x;
      while (this.p.get(r) !== r) r = this.p.get(r);
      let c = x;
      while (this.p.get(c) !== r) { const n = this.p.get(c); this.p.set(c, r); c = n; }
      return r;
    }
    union(a, b) { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.p.set(ra, rb); }
    same(a, b) { return this.find(a) === this.find(b); }
  }

  const listJoin = a => (a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]);
  const isZero = v => { const n = P.parseNumber(v); return !!n && n.value === 0; };

  function lint(ir) {
    const out = [];
    const lt = ir.dialect === 'ltspice';
    // circuits read from library files (vendor models) are not the user's to fix: they are not checked
    const circuits = [ir.top].concat(Object.values(ir.subckts).filter(s => !s.lib));
    const incNames = ir.includes.filter(i => !i.file).map(i => i.path).filter(Boolean); // not loaded
    const loaded = ir.includes.some(i => i.file);
    const missingSev = incNames.length || lt ? 'info' : 'warning';
    const missingWhere = (incNames.length ? ` It may be in ${incNames.join(', ')} (not loaded).` : lt ? ' LTspice may load it from its built-in libraries.' : '') +
      (loaded ? ' The loaded library files do not have it.' : '');
    const add = (severity, rule, message, extra) => out.push(Object.assign({ severity, rule, message, line: 0, circuit: '(top)' }, extra));
    const at = (d, c, more) => Object.assign({ line: d.line, circuit: c.name, device: d.name }, more);
    const nk = p => p.net.toLowerCase();
    const inName = c => (c.isTop ? '' : ` inside ${c.name}`);

    const devMaps = new Map();
    function devOf(c, name) {
      let m = devMaps.get(c);
      if (!m) {
        m = new Map();
        for (const d of c.devices) if (!m.has(d.key)) m.set(d.key, d);
        devMaps.set(c, m);
      }
      return m.get(String(name).toLowerCase());
    }

    /* ----- DC connectivity: which pins of a device conduct DC to each other ----- */
    const memo = new Map();
    function links(d, stack) {
      const n = d.pins.length;
      const all = [...Array(n).keys()];
      const none = { groups: [], grounded: [] }, two = { groups: [[0, 1]], grounded: [] };
      switch (d.kind) {
        case 'resistor': case 'inductor': case 'diode': case 'vsource': case 'vswitch': case 'cswitch':
        case 'urc': case 'vcvs': case 'ccvs':
          return two;
        case 'behavioral': return d.bkind === 'i' ? none : two;
        case 'capacitor': return d.params.rpar ? two : none;
        case 'isource': case 'vccs': case 'cccs': case 'coupling': return none;
        case 'tline': case 'ltline': return { groups: [[0, 2], [1, 3]], grounded: [] };
        case 'mosfet': return { groups: [n >= 4 ? [0, 2, 3] : [0, 2]], grounded: [] }; // gate is isolated
        case 'subckt': {
          const sub = ir.subckts[String(d.subckt || '').toLowerCase()];
          if (sub && sub.ports.length === n) { const info = portInfo(sub, stack); if (info) return info; }
          return { groups: [all], grounded: [] }; // unknown inside: assume connected
        }
        default: return { groups: [all], grounded: [] }; // BJT, JFET, digital, unknown
      }
    }
    function applyLinks(uf, d, anchor, stack) {
      const L = links(d, stack);
      for (const g of L.groups) {
        for (let i = 1; i < g.length; i++) if (d.pins[g[0]] && d.pins[g[i]]) uf.union(nk(d.pins[g[0]]), nk(d.pins[g[i]]));
      }
      for (const i of L.grounded) if (d.pins[i]) uf.union(nk(d.pins[i]), anchor);
      for (const p of d.pins) uf.find(nk(p));
    }
    // For a subcircuit: which of its pins conduct DC to each other, and which reach ground inside.
    function portInfo(sub, stack) {
      if (memo.has(sub.key)) return memo.get(sub.key);
      if (stack.has(sub.key)) return null;
      stack.add(sub.key);
      const uf = new UF(), G = '\u0000ground';
      uf.find(G);
      for (const d of sub.devices) applyLinks(uf, d, G, stack);
      for (const n of Object.values(sub.nets)) if (n.ground || n.global) uf.union(n.key, G);
      const groups = new Map(), grounded = [];
      sub.ports.forEach((p, i) => {
        const r = uf.find(p.toLowerCase());
        if (r === uf.find(G)) grounded.push(i);
        if (!groups.has(r)) groups.set(r, []);
        groups.get(r).push(i);
      });
      const res = { groups: [...groups.values()], grounded };
      stack.delete(sub.key);
      memo.set(sub.key, res);
      return res;
    }

    function describeConn(c, conn) {
      const d = devOf(c, conn.device);
      if (!d) return 'device';
      switch (d.kind) {
        case 'mosfet': return conn.pin === 'G' ? 'MOSFET gate' : 'MOSFET';
        case 'capacitor': return 'capacitor';
        case 'isource': return 'current source';
        case 'vccs': case 'cccs': return conn.index >= 2 ? 'controlled-source input' : 'current source';
        case 'vcvs': return conn.index >= 2 ? 'controlled-source input' : 'voltage source';
        case 'behavioral': return d.bkind === 'i' ? 'current source' : 'behavioral source';
        case 'subckt': return `pin of ${d.name} with no DC path inside`;
        default: return d.label.toLowerCase();
      }
    }

    /* ----- per-circuit checks ----- */
    for (const c of circuits) {
      const nets = Object.values(c.nets);

      // R, C and L with the value right behind the node: b{1k} (D73)
      const glued = c.devices.filter(d => /^[rcl]$/.test(d.letter) && /^\S+[\s,]+[^\s,]+[\s,]+[^\s,={}]*[^\s,={}*\/]\{/.test(d.text));
      if (glued.length) {
        const some = glued.slice(0, 5).map(d => d.name).join(', ') + (glued.length > 5 ? ` and ${glued.length - 5} more` : '');
        add(lt ? 'info' : 'warning', 'glued-value', `${some}${inName(c)}: there is no space between the node and the value in {}. LTspice reads this as two words, but ngspice stops with "Missing token". Put a space before the {.`, at(glued[0], c));
      }

      // The Greek letter mu (U+03BC) as micro: LTspice reads it, ngspice does not (it warns and drops the value). The
      // helper writes u instead when it runs ngspice, but only in the netlist itself, not in files it includes (D83)
      const greek = c.devices.filter(d => /\dμ/.test(d.text || ''));
      if (greek.length) {
        const some = greek.slice(0, 5).map(d => d.name).join(', ') + (greek.length > 5 ? ` and ${greek.length - 5} more` : '');
        const inFile = greek.some(d => d.file);
        add(lt || !inFile ? 'info' : 'warning', 'greek-mu', `${some}${inName(c)}: the value uses the Greek letter μ for micro. LTspice reads it, ngspice does not. ` +
          (inFile ? 'In an included file, write u (or the micro sign µ) instead.' : 'NetViz writes u instead when it runs ngspice; your file keeps μ.'), at(greek[0], c));
      }

      // Duplicate device names
      const seen = new Map();
      for (const d of c.devices) {
        const first = seen.get(d.key);
        if (first) add('error', 'duplicate-name', `Two devices are named ${d.name}${inName(c)} (lines ${first.line} and ${d.line}).`, at(d, c));
        else seen.set(d.key, d);
      }

      // Ground
      const hasGround = nets.some(n => n.ground);
      if (c.isTop && c.devices.length && !hasGround) {
        add('error', 'no-ground', `There is no ground node (0${lt ? '' : ' or gnd'}). Every circuit needs one.`, { line: c.devices[0].line });
      }

      // Nets with a single connection (a net read by V(...) in an expression is in use, not dangling)
      const sensed = new Set(c.devices.flatMap(d => d.refs.nets.map(x => String(x).toLowerCase())));
      const single = new Set();
      for (const n of nets) {
        if (n.conns.length !== 1 || n.ground || n.global || (n.port && !c.isTop) || sensed.has(n.key)) continue;
        if (lt && /^nc_\d+$/i.test(n.name)) continue; // LTspice marks unconnected pins NC_01, NC_02...
        single.add(n.key);
        const x = n.conns[0];
        const d = devOf(c, x.device);
        add('warning', 'single-connection', `Net "${n.name}"${inName(c)} connects to only one pin (${x.device}.${x.pin}). A wire may be missing.`, { line: d ? d.line : 0, circuit: c.name, net: n.name, device: x.device });
      }

      // DC path to ground (or to a pin, inside a subcircuit)
      if (!c.isTop || hasGround) {
        const uf = new UF(), A = '\u0000anchor';
        uf.find(A);
        for (const d of c.devices) applyLinks(uf, d, A, new Set([c.key]));
        for (const n of nets) if (n.ground || (!c.isTop && (n.port || n.global))) uf.union(n.key, A);
        const comps = new Map();
        for (const n of nets) {
          if (!n.conns.length || uf.same(n.key, A)) continue;
          const r = uf.find(n.key);
          if (!comps.has(r)) comps.set(r, []);
          comps.get(r).push(n);
        }
        for (const group of comps.values()) {
          if (group.every(n => single.has(n.key))) continue;
          const reasons = [...new Set(group.flatMap(n => n.conns.map(x => describeConn(c, x))))];
          const names = group.map(n => `"${n.name}"`);
          const shown = names.length > 5 ? names.slice(0, 5).join(', ') + ` and ${names.length - 5} more` : listJoin(names);
          const one = group.length === 1;
          const target = c.isTop ? 'ground' : `ground or to a pin of ${c.name}`;
          const gate = reasons.includes('MOSFET gate') ? 'Floating gate. ' : '';
          const firstConn = group[0].conns[0];
          const d = devOf(c, firstConn.device);
          add('warning', 'no-dc-path', `${gate}${one ? 'Net' : 'Nets'} ${shown}${inName(c)} ${one ? 'has' : 'have'} no DC path to ${target}. Connected only to: ${reasons.join(', ')}.`,
            { line: d ? d.line : 0, circuit: c.name, net: group[0].name });
        }
      }

      // Loops of voltage sources (and ideal inductors)
      {
        const uf = new UF(), adj = new Map();
        const edge = (a, b, name) => {
          if (!adj.has(a)) adj.set(a, []);
          if (!adj.has(b)) adj.set(b, []);
          adj.get(a).push([b, name]);
          adj.get(b).push([a, name]);
        };
        const pathBetween = (a, b) => {
          const prev = new Map([[a, null]]), q = [a];
          while (q.length) {
            const x = q.shift();
            if (x === b) break;
            for (const [y, name] of adj.get(x) || []) if (!prev.has(y)) { prev.set(y, [x, name]); q.push(y); }
          }
          const names = [];
          for (let x = b; prev.get(x); x = prev.get(x)[0]) names.unshift(prev.get(x)[1]);
          return names;
        };
        for (const d of c.devices) {
          if (d.pins.length < 2) continue;
          const isV = (d.kind === 'vsource' && !(lt && d.params.rser && !isZero(d.params.rser))) ||
            d.kind === 'vcvs' || d.kind === 'ccvs' || (d.kind === 'behavioral' && d.bkind === 'v');
          const isL = d.kind === 'inductor' && (!lt || isZero(d.params.rser)); // LTspice adds a small Rser by default
          if (!isV && !isL) continue;
          const a = nk(d.pins[0]), b = nk(d.pins[1]);
          if (a === b) {
            if (isV) add('error', 'shorted-source', `${d.name} is shorted: both pins are on net "${d.pins[0].net}".`, at(d, c));
            continue;
          }
          if (uf.same(a, b)) {
            const loop = pathBetween(a, b).concat(d.name);
            const hasL = loop.some(nm => { const x = devOf(c, nm); return x && x.kind === 'inductor'; });
            add(hasL ? 'warning' : 'error', 'source-loop',
              `${listJoin(loop)} form a loop of voltage sources${hasL ? ' and inductors' : ''}${inName(c)}. At DC this is a short circuit.`, at(d, c));
          } else {
            uf.union(a, b);
            edge(a, b, d.name);
          }
        }
      }

      for (const d of c.devices) {
        // Two-terminal parts with both pins on one net
        if (['resistor', 'capacitor', 'inductor', 'diode', 'isource'].includes(d.kind) && d.pins.length >= 2 && nk(d.pins[0]) === nk(d.pins[1])) {
          add('warning', 'shorted', `${d.name} has both pins on net "${d.pins[0].net}", so it does nothing.`, at(d, c));
        }

        // Values of R, C, L
        if (UNIT[d.kind] && !d.broken) {
          const raw = d.valueText;
          if (raw == null) {
            if (!d.model) add('error', 'no-value', `${d.name} has no value.`, at(d, c));
          } else {
            const bare = String(raw).replace(/^\{\s*([^{}]*?)\s*\}$/, '$1'); // {1M} is read like 1M
            const lit = P.parseNumber(bare);
            const unit = UNIT[d.kind];
            if (d.kind === 'resistor' && lit && lit.suffix === 'M') {
              const num = bare.replace(/M[\s\S]*$/, '');
              add('warning', 'milli-mega', `${d.name} = ${raw} is read as ${P.fmtEng(lit.value)}${unit} (M means milli). For megaohms write ${num}Meg.`, at(d, c));
            }
            if (d.kind === 'capacitor' && lit && lit.suffix === 'F') {
              add('info', 'femto', `${d.name} = ${raw}: F means femto, so this is ${P.fmtEng(lit.value)}F.`, at(d, c));
            }
            const v = d.valueNum;
            if (v == null) {
              if (!lit && !P.isBraced(raw) && !/[(]/.test(raw) && !/^[a-z_][\w.]*$/i.test(raw)) {
                add('warning', 'bad-value', `Can't read the value of ${d.name}: "${raw}".`, at(d, c));
              }
            } else {
              if (v === 0) add('warning', 'zero-value', `${d.name} has a value of 0.`, at(d, c));
              else if (v < 0) add('warning', 'negative-value', `${d.name} has a negative value (${raw}).`, at(d, c));
              if (d.kind === 'capacitor' && v > 1) {
                add('warning', 'large-value', `${d.name} = ${raw} is ${P.fmtEng(v)} farads. Is a unit missing (for example 100p, 100n or 100u)?`, at(d, c));
              }
              if (d.kind === 'inductor' && v > 100) {
                add('warning', 'large-value', `${d.name} = ${raw} is ${P.fmtEng(v)} henries. Is a unit missing (for example 10u or 10m)?`, at(d, c));
              }
            }
          }
        }

        // Controlling sources (F, H, W) and couplings (K)
        for (const v of d.control) {
          const src = devOf(c, v);
          if (!src) add('error', 'missing-ref', `${d.name} is controlled by the current in "${v}", but there is no voltage source with that name${inName(c)}.`, at(d, c));
          else if (src.kind !== 'vsource') add('warning', 'missing-ref', `${d.name} is controlled by "${v}", which is a ${src.label.toLowerCase()}, not a voltage source.`, at(d, c));
        }
        for (const l of d.couples) {
          const ind = devOf(c, l);
          if (!ind) add('error', 'missing-ref', `${d.name} couples "${l}", but there is no inductor with that name${inName(c)}.`, at(d, c));
          else if (ind.kind !== 'inductor') add('error', 'missing-ref', `${d.name} couples "${l}", which is not an inductor.`, at(d, c));
        }
        // V(net) and I(device) inside expressions
        for (const n of d.refs.nets) {
          const k = String(n).toLowerCase();
          if (/[.:]/.test(k) || c.nets[k] || k === '0' || ir.globals.includes(k)) continue;
          add('warning', 'missing-net', `${d.name} reads V(${n}), but there is no net "${n}"${inName(c)}.`, at(d, c));
        }
        for (const n of d.refs.devices) {
          if (/[.:]/.test(n) || devOf(c, n)) continue;
          add('warning', 'missing-ref', `${d.name} reads I(${n}), but there is no device "${n}"${inName(c)}.`, at(d, c));
        }

        // Models and subcircuits
        if (d.kind === 'subckt' && d.subckt) {
          const sub = ir.subckts[d.subckt.toLowerCase()];
          if (!sub) {
            add(missingSev, 'missing-subckt', `Subcircuit "${d.subckt}" (used by ${d.name}) is not defined in this netlist.${missingWhere}`, at(d, c));
          } else {
            if (sub.ports.length !== d.pins.length) {
              add('error', 'pin-count', `${d.name} has ${d.pins.length} pin(s), but subcircuit ${sub.name} has ${sub.ports.length} (${sub.ports.join(', ')}).`, at(d, c));
            }
            if (!c.isTop && sub.key === c.key) add('error', 'recursive', `${d.name} uses subcircuit ${sub.name} inside itself.`, at(d, c));
          }
        } else if (d.model && MODEL_KINDS.has(d.kind) && !(d.kind === 'special' && d.form === 'ltspice')) {
          const k = d.model.toLowerCase();
          if (!c.models[k] && !ir.models[k]) {
            add(missingSev, 'missing-model', `Model "${d.model}" (used by ${d.name}) is not defined in this netlist.${missingWhere}`, at(d, c));
          }
        }
      }

      // Subcircuit pins with nothing connected inside
      if (!c.isTop) {
        for (const n of nets) {
          if (n.port && !n.conns.length) add('info', 'unused-port', `Pin "${n.name}" of subcircuit ${c.name} is not connected to anything inside.`, { line: c.line, circuit: c.name, net: n.name });
        }
      }
    }

    /* ----- parameters ----- */
    const paramSev = incNames.length ? 'info' : 'warning';
    const globalDefined = new Set([...Object.keys(ir.params), ...ir.stepParams, ...ir.funcs]);
    const used = new Set();
    const use = arr => arr.forEach(x => used.add(String(x).toLowerCase()));
    for (const c of circuits) {
      const defined = new Set([...globalDefined, ...(c.isTop ? [] : Object.keys(c.params))]);
      for (const d of c.devices) {
        use(d.refs.params);
        for (const p of d.refs.params) {
          if (!defined.has(p)) add(paramSev, 'missing-param', `Parameter "${p}" (used by ${d.name}) is not defined${c.isTop ? '' : ` in ${c.name} or at top level`}.`, at(d, c));
        }
        if (d.kind === 'subckt') for (const v of Object.values(d.params)) use(P.scanExpr(P.stripAllBraces(v)).params);
      }
      for (const p of Object.values(c.params)) {
        use(p.refs.params);
        for (const r of p.refs.params) {
          if (!defined.has(r)) add(paramSev, 'missing-param', `Parameter "${r}" (used in the definition of ${p.name}) is not defined.`, { line: p.line, circuit: c.name });
        }
      }
      for (const m of Object.values(c.models)) use(m.refs.params);
    }
    for (const dir of ir.directives) use(P.scanExpr(dir.text.replace(/^\S+/, '')).params);
    for (const c of circuits) {
      for (const p of Object.values(c.params)) {
        if (!used.has(p.key) && !p.lib) add('info', 'unused-param', `Parameter ${p.name}${inName(c)} is defined but never used.`, { line: p.line, circuit: c.name });
      }
    }

    /* ----- unused subcircuits and models ----- */
    const usedSub = new Set(), usedModel = new Set();
    for (const c of circuits) {
      for (const d of c.devices) {
        if (d.kind === 'subckt' && d.subckt) usedSub.add(d.subckt.toLowerCase());
        else if (d.model) usedModel.add(d.model.toLowerCase());
      }
    }
    for (const sub of Object.values(ir.subckts)) {
      if (!usedSub.has(sub.key) && !sub.lib) add('info', 'unused-subckt', `Subcircuit ${sub.name} is defined but never used.`, { line: sub.line, circuit: sub.name });
    }
    for (const c of circuits) {
      for (const m of Object.values(c.models)) {
        if (usedModel.has(m.key) || m.lib) continue;
        if (lt && m.key === m.type) continue; // LTspice writes ".model D D", ".model NMOS NMOS" into every netlist
        add('info', 'unused-model', `Model ${m.name} is defined but never used.`, { line: m.line, circuit: c.name });
      }
    }

    const all = ir.diagnostics.concat(out);
    return all
      .map((d, i) => ({ d, i }))
      .sort((a, b) => (SEV_RANK[a.d.severity] - SEV_RANK[b.d.severity]) || ((a.d.line || 0) - (b.d.line || 0)) || (a.i - b.i))
      .map(x => x.d);
  }

  root.NetVizLint = { lint };
})(typeof window !== 'undefined' ? window : globalThis);
