/*
 * NetViz raw reader (milestone 4): reads SPICE result files (.raw).
 *   - ngspice: ASCII ("Values:") or binary ("Binary:", all doubles), one or more plots per file
 *   - LTspice: UTF-16 header, binary data; time as double and traces as float32 unless "double";
 *     complex (AC) plots as pairs of doubles; "fastaccess" (column order) supported
 * Exposes window.NetVizRaw = { parse, mapVariables, valueAt }.
 */
(function (root) {
  'use strict';

  function bytesOf(str, utf16) {
    const out = [];
    for (const ch of str) { out.push(ch.charCodeAt(0)); if (utf16) out.push(0); }
    return out;
  }
  function indexOf(b, pat, from) {
    outer: for (let i = from; i <= b.length - pat.length; i++) {
      for (let j = 0; j < pat.length; j++) if (b[i + j] !== pat[j]) continue outer;
      return i;
    }
    return -1;
  }
  const decoder = utf16 => new TextDecoder(utf16 ? 'utf-16le' : 'latin1');

  function parseHeader(text) {
    const h = { title: '', date: '', plotname: '', flags: [], nvars: 0, npoints: 0, vars: [], command: '' };
    const lines = text.split(/\r?\n/);
    let inVars = false;
    for (const line of lines) {
      if (inVars) {
        const m = /^\s*(\d+)\s+(\S+)\s+(\S+)/.exec(line);
        if (m) { h.vars.push({ index: +m[1], name: m[2], type: m[3].toLowerCase() }); continue; }
        if (line.trim()) inVars = false; else continue;
      }
      const m = /^([A-Za-z. ]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1].trim().toLowerCase(), val = m[2].trim();
      if (key === 'title') h.title = val;
      else if (key === 'date') h.date = val;
      else if (key === 'plotname') h.plotname = val;
      else if (key === 'flags') h.flags = val.toLowerCase().split(/\s+/).filter(Boolean);
      else if (key === 'no. variables') h.nvars = parseInt(val, 10);
      else if (key === 'no. points') h.npoints = parseInt(val, 10);
      else if (key === 'command') h.command = val;
      else if (key === 'variables') { inVars = true; const vm = /^\s*(\d+)\s+(\S+)\s+(\S+)/.exec(val); if (vm) h.vars.push({ index: +vm[1], name: vm[2], type: vm[3].toLowerCase() }); }
    }
    return h;
  }

  function plotType(name) {
    const s = String(name).toLowerCase();
    if (/transient/.test(s)) return 'tran';
    if (/\bac\b|ac analysis/.test(s)) return 'ac';
    if (/operating point/.test(s)) return 'op';
    if (/\bdc\b|dc transfer/.test(s)) return 'dc';
    if (/noise/.test(s)) return 'noise';
    return 'other';
  }

  // Returns { plots: [{ title, name, type, flags, complex, points, vars, data, re, im, hasScale }] }
  function parse(buf, fileName) {
    const b = new Uint8Array(buf);
    const utf16 = b.length > 3 && b[1] === 0 && b[3] === 0;
    const markers = [{ kind: 'binary', pat: bytesOf('Binary:', utf16) }, { kind: 'values', pat: bytesOf('Values:', utf16) }];
    const titlePat = bytesOf('Title:', utf16);
    const plots = [];
    let pos = 0;
    while (pos < b.length) {
      let best = null;
      for (const m of markers) {
        const i = indexOf(b, m.pat, pos);
        if (i >= 0 && (!best || i < best.i)) best = { i, kind: m.kind, len: m.pat.length };
      }
      if (!best) break;
      const header = parseHeader(decoder(utf16).decode(b.subarray(pos, best.i)));
      // data starts after the end of the "Binary:" / "Values:" line
      const nlAt = b.indexOf(10, best.i + best.len);
      let dataStart = nlAt < 0 ? b.length : nlAt + 1;
      if (utf16 && b[dataStart] === 0) dataStart++;
      const nv = header.nvars || header.vars.length, np = header.npoints;
      if (!nv || !header.vars.length) throw new Error('This does not look like a SPICE .raw file (no variables found).');
      const complex = header.flags.includes('complex');
      const plot = {
        title: header.title, date: header.date, name: header.plotname, type: plotType(header.plotname),
        flags: header.flags, complex, points: np, vars: header.vars.slice(0, nv), command: header.command,
        source: utf16 || /ltspice|linear technology/i.test(header.command) ? 'ltspice' : 'ngspice',
      };
      let end;
      if (best.kind === 'values') end = readAscii(b, dataStart, plot, titlePat);
      else end = readBinary(b, dataStart, plot, titlePat, utf16);
      const scaleType = plot.vars[0] && plot.vars[0].type;
      plot.hasScale = plot.type === 'op' ? false
        : plot.type === 'other' ? /time|frequency/.test(scaleType || '') : true;
      if (plot.type === 'tran' && plot.hasScale) for (let i = 0; i < plot.points; i++) plot.data[0][i] = Math.abs(plot.data[0][i]);
      plot.runs = findRuns(plot);
      plots.push(plot);
      pos = end;
      while (pos < b.length && (b[pos] === 10 || b[pos] === 13 || b[pos] === 0 || b[pos] === 32)) pos++;
    }
    if (!plots.length) throw new Error('No "Binary:" or "Values:" section found. Is this a SPICE .raw file?');
    return { fileName: fileName || '', plots };
  }

  function alloc(plot) {
    const n = plot.vars.length, np = plot.points;
    if (plot.complex) {
      plot.re = Array.from({ length: n }, () => new Float64Array(np));
      plot.im = Array.from({ length: n }, () => new Float64Array(np));
      plot.data = plot.re;
    } else {
      plot.data = Array.from({ length: n }, () => new Float64Array(np));
    }
  }

  function readAscii(b, start, plot, titlePat) {
    // ASCII is only written by ngspice, one byte per character
    let end = indexOf(b, titlePat, start);
    if (end < 0) end = b.length;
    const toks = new TextDecoder('latin1').decode(b.subarray(start, end)).trim().split(/\s+/);
    alloc(plot);
    const n = plot.vars.length;
    let t = 0;
    for (let p = 0; p < plot.points; p++) {
      t++; // point index
      for (let v = 0; v < n; v++) {
        const tok = toks[t++] || '0';
        if (plot.complex) {
          const [re, im] = tok.split(',');
          plot.re[v][p] = parseFloat(re);
          plot.im[v][p] = parseFloat(im || '0');
        } else plot.data[v][p] = parseFloat(tok);
      }
    }
    return end;
  }

  function readBinary(b, start, plot, titlePat, utf16) {
    const n = plot.vars.length, np = plot.points;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const remaining = b.length - start;
    const followsOk = size => {
      const e = start + size;
      if (e > b.length) return false;
      let k = e;
      while (k < b.length && (b[k] === 10 || b[k] === 13 || b[k] === 0 || b[k] === 32)) k++;
      return k >= b.length || indexOf(b, titlePat, k) === k;
    };
    // candidate layouts: bytes per value of [scale, others]
    let layouts;
    if (plot.complex) layouts = [[16, 16]];
    else if (plot.flags.includes('double')) layouts = [[8, 8]];
    else layouts = utf16 ? [[8, 4], [8, 8], [4, 4]] : [[8, 8], [8, 4], [4, 4]];
    let chosen = layouts.find(l => followsOk(np * (l[0] + l[1] * (n - 1))));
    if (!chosen) chosen = layouts.find(l => np * (l[0] + l[1] * (n - 1)) <= remaining);
    if (!chosen) throw new Error('The .raw file is shorter than its header says.');
    const [s0, s1] = chosen;
    alloc(plot);
    const read = (off, size, v, p) => {
      if (size === 16) { plot.re[v][p] = dv.getFloat64(off, true); plot.im[v][p] = dv.getFloat64(off + 8, true); }
      else plot.data[v][p] = size === 8 ? dv.getFloat64(off, true) : dv.getFloat32(off, true);
    };
    let off = start;
    if (plot.flags.includes('fastaccess')) {
      for (let v = 0; v < n; v++) {
        const size = v === 0 ? s0 : s1;
        for (let p = 0; p < np; p++) { read(off, size, v, p); off += size; }
      }
    } else {
      for (let p = 0; p < np; p++) {
        for (let v = 0; v < n; v++) { const size = v === 0 ? s0 : s1; read(off, size, v, p); off += size; }
      }
    }
    return off;
  }

  /*
   * Match result variables to nets and devices of one circuit.
   * Top level: V(out), out (ngspice), I(R1), v1#branch. Inside a subcircuit used by exactly one
   * instance (say X1), names like V(x1:n1) or x1.n1 belong to it.
   */
  function mapVariables(plot, circuit, ir) {
    const nets = new Map(), devices = new Map();
    let prefix = null;
    if (!circuit.isTop) {
      const inst = [ir.top, ...Object.values(ir.subckts)].flatMap(c => c.devices).filter(d => d.kind === 'subckt' && String(d.subckt).toLowerCase() === circuit.key);
      if (inst.length === 1) prefix = inst[0].key;
    }
    const local = name => {
      const s = String(name).toLowerCase();
      const parts = s.split(/[.:]/);
      if (parts.length === 1) return circuit.isTop ? s : null;
      if (!prefix || parts.length !== 2 || parts[0] !== prefix) return null;
      return parts[1];
    };
    const start = plot.hasScale ? 1 : 0;
    plot.vars.forEach((v, i) => {
      if (i < start) return;
      const name = v.name;
      let m;
      if ((m = /^v\(([^,()]+)\)$/i.exec(name))) { const k = local(m[1]); if (k != null && !nets.has(k)) nets.set(k, i); return; }
      if (/^v\(.*,.*\)$/i.test(name)) return;
      if ((m = /^i\(([^()]+)\)$/i.exec(name))) { const k = local(m[1]); if (k != null) devices.set(k, i); return; }
      // LTspice pin currents: Ic(Q1), Ib(Q1), Id(M1)... The collector/drain current stands for the device.
      if ((m = /^i([a-z])\(([^()]+)\)$/i.exec(name))) {
        const k = local(m[2]);
        if (k != null && (!devices.has(k) || /^[cd]$/i.test(m[1]))) devices.set(k, i);
        return;
      }
      if ((m = /^(.+)#branch$/i.exec(name))) { const k = local(m[1]); if (k != null) devices.set(k, i); return; }
      if (v.type === 'voltage' && !/^ix?\(/i.test(name)) { const k = local(name); if (k != null && !nets.has(k)) nets.set(k, i); }
    });
    // Keep only names this circuit really has.
    const devKeys = new Set(circuit.devices.map(d => d.key));
    for (const k of [...nets.keys()]) if (!circuit.nets[k]) nets.delete(k);
    for (const k of [...devices.keys()]) if (!devKeys.has(k)) devices.delete(k);
    // How many node voltages the file has for this level (LTspice NC_xx nodes left out), to spot a wrong netlist.
    let total = 0;
    plot.vars.forEach((v, i) => {
      if (i < start) return;
      const m = /^v\(([^,()]+)\)$/i.exec(v.name);
      const n = m ? m[1] : (v.type === 'voltage' && !/[()]/.test(v.name) ? v.name : null);
      if (n && !/^nc_\d+$/i.test(n) && local(n) != null) total++;
    });
    return { nets, devices, total };
  }

  // Value of variable vi at point p: number for real plots, {mag, db, phase} for complex ones.
  function valueAt(plot, vi, p) {
    if (!plot.complex) return plot.data[vi][p];
    const re = plot.re[vi][p], im = plot.im[vi][p];
    const mag = Math.hypot(re, im);
    return { mag, db: 20 * Math.log10(Math.max(mag, 1e-30)), phase: Math.atan2(im, re) * 180 / Math.PI };
  }

  /* ---------------- .step runs ---------------- */

  // LTspice writes the runs of a .step one after another in one plot; each run starts again at time 0 (or the first
  // frequency). A stepped operating point has one point per run. Returns [{start, end}] (end included).
  function findRuns(plot) {
    const n = plot.points, runs = [];
    if (!n) return runs;
    if (!plot.hasScale) {
      for (let i = 0; i < n; i++) runs.push({ start: i, end: i });
      return runs;
    }
    const x = plot.data && plot.data[0] ? plot.data[0] : plot.re[0];
    let s = 0;
    for (let i = 1; i < n; i++) if (x[i] < x[i - 1]) { runs.push({ start: s, end: i - 1 }); s = i; }
    runs.push({ start: s, end: n - 1 });
    return runs;
  }

  // One .step line -> {name, vals}. Forms: [lin|dec|oct] param X a b step | X list v1 v2 ... | V1 a b step | temp ... |
  // NPN 2N2222(BF) a b step. Returns null when it cannot be read.
  function stepSweep(text) {
    const P = root.NetVizParser;
    const t = String(text).trim().split(/\s+/).slice(1);
    let mode = 'lin';
    if (/^(lin|dec|oct)$/i.test(t[0] || '')) mode = t.shift().toLowerCase();
    let name;
    if (/^param$/i.test(t[0] || '')) { t.shift(); name = t.shift(); }
    else if (t[1] && /\(/.test(t[1])) { name = t[1]; t.splice(0, 2); } // model parameter: NPN 2N2222(BF)
    else name = t.shift();
    if (!name) return null;
    const num = s => { const r = P && P.parseNumber(String(s).replace(/^\{|\}$/g, '')); return r ? r.value : NaN; };
    let vals = [];
    if (t[0] && /^list$/i.test(t[0])) vals = t.slice(1).map(num);
    else {
      const [a, b, c] = t.slice(0, 3).map(num);
      if (![a, b, c].every(isFinite) || c === 0) return null;
      if (mode === 'lin') {
        const steps = Math.floor((b - a) / c + 1e-9);
        for (let k = 0; k <= steps && k < 10000; k++) vals.push(a + k * c);
      } else {
        const ratio = Math.pow(mode === 'dec' ? 10 : 2, 1 / c); // c = points per decade / octave
        for (let v = a; v <= b * (1 + 1e-9) && vals.length < 10000; v *= ratio) vals.push(v);
      }
    }
    if (!vals.length || vals.some(v => !isFinite(v))) return null;
    return { name, vals };
  }

  // Run names from the netlist's .step lines (LTspice: the first .step changes fastest). null if they do not fit nRuns.
  function stepLabels(directives, nRuns) {
    const lines = (directives || []).filter(d => d.cmd === '.step');
    if (!lines.length) return null;
    const sweeps = lines.map(d => stepSweep(d.text));
    if (sweeps.some(s => !s)) return null;
    const total = sweeps.reduce((a, s) => a * s.vals.length, 1);
    if (total !== nRuns) return null;
    const fmt = v => (root.NetVizParser ? root.NetVizParser.fmtEng(v) : String(v));
    const out = [];
    for (let k = 0; k < total; k++) {
      let rest = k;
      out.push(sweeps.map(s => { const i = rest % s.vals.length; rest = Math.floor(rest / s.vals.length); return `${s.name}=${fmt(s.vals[i])}`; }).join(' '));
    }
    return out;
  }

  // Run names from an LTspice .log ("Step Information" lines look like ".step rload=1k c1=1n")
  function logStepLabels(text) {
    const out = [];
    for (const m of String(text).matchAll(/^\s*\.step\s+(.+?)\s*$/gim)) out.push(m[1]);
    return out;
  }

  /*
   * Region of a MOSFET or BJT from its pin voltages (idea 5): v = {D, G, S} or {C, B, E} in volts.
   * MOSFET: vth from the model (null: 0.5 V assumed); drain and source swap roles when Vds is reversed.
   * BJT: a junction counts as on from 0.5 V. Values are for the polarity (PMOS/PNP: Vsg, Vsd, Veb...).
   */
  const REGION_NAMES = { off: 'cutoff', sat: 'saturation', lin: 'linear (triode)', act: 'forward active', bsat: 'saturation', rev: 'reverse active' };
  function region(d, v, vth) {
    const pol = /^(pmos|pnp)$/i.test(d.polarity || '') ? -1 : 1;
    if (d.kind === 'mosfet') {
      if (v.D == null || v.G == null || v.S == null) return null;
      let s = v.S, dr = v.D, swapped = false;
      if (pol * (dr - s) < 0) { [s, dr] = [dr, s]; swapped = true; }
      // VTO is signed: negative for PMOS enhancement, negative for NMOS depletion
      const vgs = pol * (v.G - s), vds = pol * (dr - s), th = vth != null ? pol * vth : 0.5, vov = vgs - th;
      const r = vov <= 0 ? 'off' : vds >= vov ? 'sat' : 'lin';
      return { region: r, badge: r, name: REGION_NAMES[r], vgs, vds, vth: th, assumed: vth == null, swapped, pmos: pol < 0 };
    }
    if (d.kind === 'bjt') {
      if (v.C == null || v.B == null || v.E == null) return null;
      const on = 0.5, vbe = pol * (v.B - v.E), vbc = pol * (v.B - v.C);
      const r = vbe >= on ? (vbc >= on ? 'bsat' : 'act') : (vbc >= on ? 'rev' : 'off');
      return { region: r, badge: r === 'bsat' ? 'sat' : r, name: REGION_NAMES[r], vbe, vce: pol * (v.C - v.E), pnp: pol < 0 };
    }
    return null;
  }

  root.NetVizRaw = { parse, mapVariables, valueAt, plotType, findRuns, stepSweep, stepLabels, logStepLabels, region };
})(typeof window !== 'undefined' ? window : globalThis);
