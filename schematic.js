/*
 * NetViz schematic (milestone 3): places devices on a grid and routes right-angle wires.
 *   - devices are rectangles with pin names (D19); a subcircuit instance is one closed box (D13)
 *   - signal flows left to right: sources first, then devices by distance from a source
 *   - devices joined top-to-bottom (PMOS over NMOS, resistor over transistor) are stacked in one column
 *   - ground, .global and supply nets are symbols at each pin, not wires (D12)
 *   - several layouts are tried; the one with the shortest wires, fewest bends and crossings wins
 * Exposes window.NetVizSchematic = { layoutSchematic, mount }. layoutSchematic needs no DOM.
 * All layout coordinates are in grid units; the renderer multiplies by G pixels.
 */
(function (root) {
  'use strict';
  const G = 10;
  const NS = 'http://www.w3.org/2000/svg';
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];   // 0 right, 1 down, 2 left, 3 up
  const DIR_INDEX = { r: 0, d: 1, l: 2, u: 3 };
  const TWO_PIN = new Set(['resistor', 'capacitor', 'inductor', 'diode', 'vsource', 'isource', 'behavioral', 'cccs', 'ccvs', 'cswitch', 'vcvs', 'vccs',
    'diac', 'fuse', 'bead', 'varistor', 'thermistor', 'crystal', 'battery', 'lamp', 'sparkgap']);
  // three terminals, drawn like a transistor: top, side (gate/base/ref), bottom
  const TRI = new Set(['mosfet', 'bjt', 'jfet', 'mesfet', 'igbt', 'scr', 'triac', 'shunt']);
  const MIRRORABLE = new Set(['opamp', 'comparator', 'gate', 'ff', 'opto', 'relay', 'pot', 'xfmr']);
  const CTRL4 = new Set(['vcvs', 'vccs', 'vswitch']); // output pins on one side, control pins on the other
  const SUPPLY_RE = /^(vdd|vss|vcc|vee|avdd|dvdd|avss|dvss|vpos|vneg|agnd|dgnd|gnd)\w*$/i;
  const NEG_RE = /^(vss|vee|avss|dvss|vneg|agnd|dgnd|gnd)/i;
  const RAIL_ID = 0x3fffffff;

  const pkey = p => p.key || String(p.net).toLowerCase();
  const subLabel = d => (root.NetVizGraph && root.NetVizGraph.subLabel ? root.NetVizGraph.subLabel(d) : (d.valueText || d.model || ''));
  const trunc = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const even = n => n + (n % 2);

  /* ---------------- rails ---------------- */

  function classifyRails(c, splitSupplies) {
    const rails = new Map();
    if (splitSupplies === false) return rails;
    for (const n of Object.values(c.nets)) {
      if (n.ground) { rails.set(n.key, 'gnd'); continue; }
      if (n.global || (SUPPLY_RE.test(n.name) && (n.conns.length >= 2 || n.port))) rails.set(n.key, NEG_RE.test(n.name) ? 'neg' : 'pos');
    }
    // A net that a plain DC source (other side on ground) feeds into an IC's supply pin is a supply too, whatever its name
    const supplyPinNets = new Set();
    for (const d of c.devices) {
      const a = d.asDevice;
      if (a && a.terms) a.terms.forEach((t, k) => { if (/^(v\+|v-|vcca|vccb)$/.test(t)) supplyPinNets.add(pkey(d.pins[a.order[k]])); });
      else if (d.kind === 'subckt') d.pins.forEach(p => { if (/^(vcc|vdd|vee|vss|v\+|v-|vs\+|vs-|vpos|vneg)/i.test(p.name)) supplyPinNets.add(pkey(p)); });
    }
    // big circuits: a name ending in VCC, VDD... with many parts on it (pull-ups) is a supply too, as in AUX_VCC (D75)
    if (c.devices.length > 40) {
      const ics = c.devices.some(d => d.kind === 'subckt' && !d.asDevice && d.pins.length >= HUB_PINS);
      for (const n of Object.values(c.nets)) {
        const m = /[_.](v(?:cc|dd|ss|ee))\d*$/i.exec(n.name);
        if (m && !rails.has(n.key) && n.conns.length >= 8) rails.set(n.key, NEG_RE.test(m[1]) ? 'neg' : 'pos');
        else if (!rails.has(n.key) && n.conns.length >= 8 && /(^|[_.])[a-z]{0,2}(gnd|rtn)\d*$/i.test(n.name)) rails.set(n.key, 'gnd'); // AUX_RTN: a ground of its own, drawn with its name
        else if (!rails.has(n.key) && ics && n.conns.length >= 20) rails.set(n.key, 'pos'); // feeds half the sheet, whatever its name
      }
    }
    const gnd = k => c.nets[k] && c.nets[k].ground;
    for (const d of c.devices) {
      if (d.kind !== 'vsource' || d.waveform || d.hasAC || d.pins.length !== 2) continue;
      const [p, n] = d.pins.map(pkey), v = d.valueNum || 0;
      if (gnd(n) && supplyPinNets.has(p) && !rails.has(p)) rails.set(p, v >= 0 ? 'pos' : 'neg');
      if (gnd(p) && supplyPinNets.has(n) && !rails.has(n)) rails.set(n, v >= 0 ? 'neg' : 'pos');
    }
    return rails;
  }

  /* ---------------- symbols (rectangles with pins on a 1-unit grid) ---------------- */

  // Smart IC box: which side a pin goes on. 1) "* PinRole:" lines in the model, 2) the pin's name, 3) its position.
  const ROLE_SIDE = { OUT: 'r', OUTPUT: 'r', IN: 'l', INPUT: 'l', SUP: 'u', SUPPLY: 'u', PWR: 'u', VCC: 'u', GND: 'd', GROUND: 'd', VSS: 'd',
    EN: 'l', CTRL: 'l', CONTROL: 'l', REF: 'l', FB: 'l', SENSE: 'l', CLK: 'l', BIAS: 'l', STATUS: 'r', FLAG: 'r', IO: 'r' };
  function guessSide(d, name, i, n) {
    const s = String(name).toLowerCase();
    if (['vcvs', 'vccs', 'vswitch'].includes(d.kind)) return /^c/.test(s) ? 'l' : 'r';
    if (d.kind === 'tline' || d.kind === 'ltline') return /^p1/.test(s) ? 'l' : 'r';
    if (d.kind === 'urc') return s === 'c' ? 'd' : i === 0 ? 'l' : 'r';
    const role = d.pinRoles && d.pinRoles[i];
    if (role && ROLE_SIDE[role]) return ROLE_SIDE[role];
    // supplies on top, grounds below
    if (/^(vdd|vcc|vpos|v\+|avdd|dvdd|vsup|pwr|vbat|vbus|vdrv|vreg|vs$|vs\+|bst|boot|vin_?bias|vcc\d|vdd\d|vio|vl$|vh$)/.test(s)) return 'u';
    if (/^(vss|vee|vneg|v-|gnd|agnd|dgnd|pgnd|sgnd|avss|dvss|com$|ep$|pad$|thermal|0$)/.test(s)) return 'd';
    // outputs and status flags on the right
    if (/out|^(y|q|qb|qn|z|o|sw|lx|ph|phase|drv|gate|ho|lo|hg|lg|pg|pgood|flt|fault|flag|rdy|ready|int|irq|alert|tx|txd|so|sdo|miso|do|dout|vo|vreg_?out|cs_?out)$/.test(s)) return 'r';
    // inputs, enables and control on the left
    if (/^in|^(\+|-|a|b|clk|en|ena|enable|shdn|sd|on|off|uvlo|ss|tr|trk|soft|fb|adj|sense|isns|cs|rt|ct|sync|mode|ref|sel|rx|rxd|si|sdi|mosi|sck|scl|sda|di|din|vin|hv|ctrl|pwm|dir|rst|reset|ilim)$/.test(s)) return 'l';
    return i < Math.ceil(n / 2) ? 'l' : 'r';
  }

  function centerGlyph(d) {
    switch (d.kind) {
      case 'resistor': return 'R';
      case 'capacitor': return 'C';
      case 'inductor': return 'L';
      case 'diode': return 'D';
      case 'vsource': return 'V';
      case 'isource': return 'I';
      case 'mosfet': return d.polarity || 'MOS';
      case 'bjt': return d.polarity || 'BJT';
      case 'jfet': return 'JFET';
      case 'mesfet': return 'MESFET';
      case 'subckt': return trunc(d.subckt || 'X', 12);
      case 'vcvs': return 'E'; case 'vccs': return 'G'; case 'cccs': return 'F'; case 'ccvs': return 'H';
      case 'behavioral': return 'B' + (d.bkind ? ' ' + d.bkind.toUpperCase() : '');
      case 'vswitch': case 'cswitch': return 'SW';
      case 'tline': case 'ltline': return 'TLINE';
      case 'special': return trunc(d.model || 'A', 10);
      default: return '?';
    }
  }

  // the symbol, plus any further pins of a terminal (D64) on the same edge right next to its pin, one grid step apart
  // (both ways, nearest first); the drawing joins them with a short bar
  function symbolFor(d, orient, mirror) {
    const s = symbolBase(d, orient, mirror);
    if (!d.joinedPins || !d.joinedPins.length) return s;
    const out = s.pins.slice(), taken = new Set(out.map(p => p.x + ',' + p.y));
    d.joinedPins.forEach((jp, k) => {
      const main = s.pins.find(p => p.term === jp.term && !p.joined);
      if (!main) return;
      const along = main.dir === 'u' || main.dir === 'd'; // the pin's edge runs along x
      const size = along ? s.w : s.h, at = along ? main.x : main.y;
      let pos = null;
      for (let off = 1; off <= size && pos == null; off++) {
        for (const c of [at + off, at - off]) if (c >= 0 && c <= size && !taken.has(along ? c + ',' + main.y : main.x + ',' + c)) { pos = c; break; }
      }
      if (pos == null) return; // no room on that edge: left out (rare: more pins than grid steps)
      const x = along ? pos : main.x, y = along ? main.y : pos;
      taken.add(x + ',' + y);
      out.push({ i: d.pins.length + k, name: jp.orig, net: jp.net, key: pkey(jp), x, y, dir: main.dir, term: jp.term, joined: true, mainX: main.x, mainY: main.y });
    });
    return Object.assign({}, s, { pins: out });
  }
  function symbolBase(d, orient, mirror) {
    const pins = d.pins;
    const P = (i, x, y, dir) => ({ i, name: pins[i].name, net: pins[i].net, key: pkey(pins[i]), x, y, dir, term: pins[i].term, extra: !!pins[i].extra });
    const flipDir = dir => (mirror ? { l: 'r', r: 'l' }[dir] || dir : dir);
    if (d.kind === 'opamp' || d.kind === 'comparator') {
      // 8 x 6 triangle: IN- above IN+ on the left, OUT on the right, V+ on top, V- below; extra pins on top/bottom
      const out = [], by = t => pins.findIndex(p => p.term === t);
      const add = (i, x, y, dir) => { if (i >= 0) out.push(P(i, mirror ? 8 - x : x, y, flipDir(dir))); };
      add(by('in-'), 0, 2, 'l'); add(by('in+'), 0, 4, 'l'); add(by('out'), 8, 3, 'r'); add(by('v+'), 4, 0, 'u'); add(by('v-'), 4, 6, 'd');
      const slots = [[6, 6, 'd'], [2, 6, 'd'], [6, 0, 'u'], [2, 0, 'u']];
      pins.forEach((p, i) => { if (p.extra && slots.length) { const [x, y, dir] = slots.shift(); add(i, x, y, dir); } });
      return { w: 8, h: 6, pins: out };
    }
    if (d.kind === 'gate') {
      const ins = [], outs = [], extras = [], fixed = [];
      pins.forEach((p, i) => (p.extra ? extras : /^(en|vcca|vccb)$/.test(p.term) ? fixed : /^out/.test(p.term) ? outs : ins).push(i));
      const h = Math.max(4, 2 * Math.max(ins.length, outs.length));
      const at = (cnt, k) => h / 2 - (cnt - 1) + 2 * k;
      const out = [];
      ins.forEach((i, k) => out.push(P(i, mirror ? 6 : 0, at(ins.length, k), flipDir('l'))));
      outs.forEach((i, k) => out.push(P(i, mirror ? 0 : 6, at(outs.length, k), flipDir('r'))));
      // enable below the middle; level shifter supplies on top, A side and B side
      const place = { en: [3, h, 'd'], vcca: [2, 0, 'u'], vccb: [4, 0, 'u'] };
      const taken = new Set();
      for (const i of fixed) { const [x, y, dir] = place[pins[i].term]; taken.add(x + ',' + y); out.push(P(i, mirror ? 6 - x : x, y, dir)); }
      const slots = [[2, h, 'd'], [4, h, 'd'], [2, 0, 'u'], [4, 0, 'u']].filter(([x, y]) => !taken.has(x + ',' + y));
      extras.forEach(i => { if (slots.length) { const [x, y, dir] = slots.shift(); out.push(P(i, mirror ? 6 - x : x, y, dir)); } });
      return { w: 6, h, pins: out };
    }
    if (d.kind === 'ff') {
      // box 8 wide: data and clock on the left, Q and Q-bar on the right, SET on top, RESET below
      const by = t => pins.findIndex(p => p.term === t);
      const left = ['d', 'j', 't', 's', 'clk', 'en', 'k', 'r'].map(by).filter(i => i >= 0);
      const right = ['q', 'qb'].map(by).filter(i => i >= 0);
      const h = Math.max(6, 2 * Math.max(left.length, right.length) + 2);
      const at = (cnt, k) => h / 2 - (cnt - 1) + 2 * k;
      const out = [];
      left.forEach((i, k) => out.push(P(i, mirror ? 8 : 0, at(left.length, k), flipDir('l'))));
      right.forEach((i, k) => out.push(P(i, mirror ? 0 : 8, at(right.length, k), flipDir('r'))));
      if (by('set') >= 0) out.push(P(by('set'), 4, 0, 'u'));
      if (by('rst') >= 0) out.push(P(by('rst'), 4, h, 'd'));
      const slots = [[2, h, 'd'], [6, h, 'd'], [2, 0, 'u'], [6, 0, 'u']];
      pins.forEach((p, i) => { if (p.extra && slots.length) { const [x, y, dir] = slots.shift(); out.push(P(i, mirror ? 8 - x : x, y, dir)); } });
      return { w: 8, h, pins: out };
    }
    if (d.kind === 'opto' || d.kind === 'relay') {
      // 8 x 6: input side (LED / coil) on the left, output side on the right
      const by = t => pins.findIndex(p => p.term === t);
      const spots = d.kind === 'opto'
        ? { a: [0, 1, 'l'], k: [0, 5, 'l'], c: [8, 1, 'r'], e: [8, 5, 'r'], b: [8, 3, 'r'] }
        : { c1: [0, 1, 'l'], c2: [0, 5, 'l'], no: [8, 1, 'r'], com: [8, 5, 'r'], nc: [8, 3, 'r'] };
      const out = [];
      for (const [t, [x, y, dir]] of Object.entries(spots)) { const i = by(t); if (i >= 0) out.push(P(i, mirror ? 8 - x : x, y, flipDir(dir))); }
      return { w: 8, h: 6, pins: out };
    }
    if (d.kind === 'pot' && pins.length === 3) {
      return { w: 4, h: 6, pins: [P(0, 2, 0, 'u'), P(1, mirror ? 0 : 4, 3, flipDir('r')), P(2, 2, 6, 'd')] };
    }
    if (d.kind === 'xfmr') {
      // first winding on the left, the others stacked on the right; dots mark pin 1 of each winding
      const nw = pins.length / 2, h = 6 * Math.max(1, nw - 1), out = [];
      const off0 = (h - 6) / 2;
      out.push(P(0, mirror ? 6 : 0, off0 + 1, flipDir('l')), P(1, mirror ? 6 : 0, off0 + 5, flipDir('l')));
      for (let wdg = 1; wdg < nw; wdg++) {
        const off = 6 * (wdg - 1);
        out.push(P(2 * wdg, mirror ? 0 : 6, off + 1, flipDir('r')), P(2 * wdg + 1, mirror ? 0 : 6, off + 5, flipDir('r')));
      }
      return { w: 6, h, pins: out };
    }
    if (TWO_PIN.has(d.kind) && pins.length === 2) {
      // lying down: pin 1 on the left, or on the right when mirrored (each end faces what it connects to)
      if (orient === 'h') return { w: 6, h: 4, pins: mirror ? [P(0, 6, 2, 'r'), P(1, 0, 2, 'l')] : [P(0, 0, 2, 'l'), P(1, 6, 2, 'r')] };
      return { w: 4, h: 6, pins: mirror ? [P(0, 2, 6, 'd'), P(1, 2, 0, 'u')] : [P(0, 2, 0, 'u'), P(1, 2, 6, 'd')] }; // mirrored: upside down
    }
    if (TRI.has(d.kind) && pins.length >= 3) {
      const p = /^P/.test(d.polarity || ''); // PMOS, PNP, P-channel: source/emitter on top
      const top = p ? 2 : 0, bot = p ? 0 : 2;
      const out = [P(top, 3, 0, 'u'), P(bot, 3, 6, 'd'), P(1, mirror ? 6 : 0, 3, mirror ? 'r' : 'l')];
      if (pins.length >= 4) out.push(P(3, mirror ? 0 : 6, 3, mirror ? 'l' : 'r'));
      return { w: 6, h: 6, pins: out };
    }
    const sides = { l: [], r: [], u: [], d: [] };
    pins.forEach((p, i) => {
      let s = guessSide(d, p.name, i, pins.length);
      if (mirror && (s === 'l' || s === 'r')) s = s === 'l' ? 'r' : 'l';
      sides[s].push(i);
    });
    const len = list => Math.max(0, ...list.map(i => String(pins[i].name).length));
    const glyphW = Math.ceil((centerGlyph(d).length * 6.6 + 12) / G);
    if (d.kind === 'subckt' && pins.length >= 3) return icBox(d, pins, sides, len, glyphW, P, mirror);
    const nameW = Math.ceil(((len(sides.l) + len(sides.r)) * 6.2 + 22) / G);
    const w = even(Math.max(6, 2 * Math.max(sides.u.length, sides.d.length) + 2, nameW, glyphW));
    const h = Math.max(4, 2 * Math.max(sides.l.length, sides.r.length) + 2);
    const at = (cnt, size, k) => size / 2 - (cnt - 1) + 2 * k;
    const out = [];
    sides.l.forEach((i, k) => out.push(P(i, 0, at(sides.l.length, h, k), 'l')));
    sides.r.forEach((i, k) => out.push(P(i, w, at(sides.r.length, h, k), 'r')));
    sides.u.forEach((i, k) => out.push(P(i, at(sides.u.length, w, k), 0, 'u')));
    sides.d.forEach((i, k) => out.push(P(i, at(sides.d.length, w, k), h, 'd')));
    return { w, h, pins: out };
  }

  // An IC drawn like a datasheet symbol (D62): pins only on the left and right, names inside, pin numbers outside.
  // Left: supplies on top, then inputs, then grounds at the bottom; right: outputs. A gap between the groups. When the
  // left side would be much longer, the supplies go to the top of the right side.
  function icBox(d, pins, sides, len, glyphW, P, mirror) {
    const [L, R] = mirror ? ['r', 'l'] : ['l', 'r'];
    const sup = sides.u, ins = sides[L], gnd = sides.d, outs = sides[R];
    let left = [sup, ins, gnd], right = [outs];
    const count = groups => groups.reduce((a, g) => a + g.length, 0);
    if (sup.length && count(left) - count(right) > Math.max(4, 0.3 * pins.length)) { left = [ins, gnd]; right = [sup, outs]; }
    // slots: a pin each, one empty slot between groups
    const slots = groups => {
      const out = [];
      for (const g of groups.filter(x => x.length)) { if (out.length) out.push(null); out.push(...g); }
      return out;
    };
    const ls = slots(left), rs = slots(right);
    const nameOf = list => Math.max(0, ...list.filter(i => i != null).map(i => String(pins[i].name).length));
    const w = even(Math.max(8, Math.ceil(((nameOf(ls) + nameOf(rs)) * 6.2 + 26) / G), glyphW));
    const h = 2 * Math.max(ls.length, rs.length, 1) + 2;
    const out = [];
    ls.forEach((i, k) => { if (i != null) out.push(P(i, mirror ? w : 0, 2 + 2 * k, mirror ? 'r' : 'l')); });
    rs.forEach((i, k) => { if (i != null) out.push(P(i, mirror ? 0 : w, 2 + 2 * k, mirror ? 'l' : 'r')); });
    return { w, h, pins: out, ic: true };
  }
  // An IC box in another size (D79). a: its automatic {w, h, pins}. Wider and taller: the pins stay on the edges, from
  // the top. Lower: the empty slots between the pin groups close, then the margins; the pins never come closer than in
  // the automatic box. Narrower: as long as the pin names fit. Returns the nearest size that works, with its pins.
  function icFit(a, w, h) {
    const side = dir => a.pins.filter(p => p.dir === dir).sort((p, q) => p.y - q.y);
    const L = side('l'), R = side('r');
    h = Math.max(4, 2 * Math.max(L.length, R.length), Math.round(h || a.h));
    const at = new Map();
    for (const list of [L, R]) {
      const ys = list.map(p => p.y), n = ys.length;
      let over = n ? ys[n - 1] - (h - 1) : 0;
      for (let k = n - 1; k > 0 && over > 0; k--) { // the gap above pin k
        const cut = Math.min(over, ys[k] - ys[k - 1] - 2);
        if (cut > 0) { for (let j = k; j < n; j++) ys[j] -= cut; over -= cut; }
      }
      if (over > 0) for (let j = 0; j < n; j++) ys[j] -= over;
      list.forEach((p, k) => at.set(p, ys[k]));
    }
    const long = p => String(p.name).length * 5.5; // px
    let need = 0;
    for (const p of L) need = Math.max(need, long(p) + 8, ...R.filter(q => Math.abs(at.get(q) - at.get(p)) < 1).map(q => long(p) + long(q) + 14));
    for (const q of R) need = Math.max(need, long(q) + 8);
    w = even(Math.max(4, Math.ceil(need / G), Math.round(w || a.w)));
    return { w, h, pins: a.pins.map(p => Object.assign({}, p, { x: p.dir === 'r' ? w : p.x, y: at.has(p) ? at.get(p) : p.y })) };
  }
  // where the model name goes in an IC box: the line nearest to the middle where it covers no pin name, shortened to
  // the box; null when there is none
  function glyphSpot(text, w, h, pins) {
    const s = trunc(text, Math.floor((w * G - 6) / 6.1)), half = s.length * 6.1 / 2;
    if (s.length < 4 && s !== text) return null;
    const free = y => pins.every(p => {
      if (Math.abs(p.y - y) >= 1) return true;
      const len = String(p.name).length * 5.5 + 6;
      return p.dir === 'l' ? len < w * G / 2 - half : p.dir === 'r' ? w * G - len > w * G / 2 + half : true;
    });
    for (let d = 0; d <= h / 2 - 1; d += 0.5) for (const y of [h / 2 + d, h / 2 - d]) if (free(y)) return { s, y };
    return null;
  }
  // the number shown outside an IC pin: from names like p_9 / pin12 / P3, else the pin's place in the .subckt line
  function pinNumber(p) {
    const m = /^(?:p|pin)_?(\d+)$/i.exec(String(p.name || ''));
    return m ? m[1] : String(p.i + 1);
  }

  /* ---------------- real symbols (D14) ----------------
   * Drawn inside the same box the rectangle uses, with the pins at the same points, so placement,
   * wiring and scoring do not change. Paths are in a fixed frame:
   *   2-pin parts: 40 x 60 px, pin 1 at the top (20,0), pin 2 at the bottom (20,60); rotated when horizontal.
   *   transistors: 60 x 60 px, top pin (30,0), bottom pin (30,60), gate/base on the left (0,30),
   *   body/substrate on the right (60,30); mirrored when the gate faces right.
   * Each entry: { d, fill?, bold? }.
   */
  const BLOCKS = new Set(['opamp', 'comparator', 'gate', 'ff', 'xfmr']); // drawn by blockPaths from the pins' positions
  const SYM_KINDS = new Set([...TWO_PIN, ...CTRL4, ...BLOCKS, ...TRI, 'pot', 'opto', 'relay', 'xfmr']);
  function hasSymbol(d) {
    if (!d || !SYM_KINDS.has(d.kind)) return false;
    if (BLOCKS.has(d.kind)) return true;
    if (CTRL4.has(d.kind) && d.pins.length === 4) return true;
    return TWO_PIN.has(d.kind) ? d.pins.length === 2 : d.pins.length >= 3;
  }
  // E, G, S with 4 pins, in a W x 60 frame: output pins on the right (W,20) (W,40), control pins on the left (0,20) (0,40).
  function ctrlPaths(d, W) {
    const cx = W - 16;
    const ctrl = { d: 'M0,20H8M0,40H8M10.5,20H15.5M13,17.5V22.5M10.5,40H15.5' }; // control leads with + and -
    if (d.kind === 'vswitch') {
      return [ctrl,
        { d: `M${W},20H${cx}V23M${W},40H${cx}V39M${cx},27L${cx + 8},35` +
          `M${cx + 2},25a2,2 0 1 1 -4,0a2,2 0 1 1 4,0M${cx + 2},37a2,2 0 1 1 -4,0a2,2 0 1 1 4,0` },
        { d: `M17,30H${cx + 3}`, dash: true }]; // the control works the switch
    }
    const out = { d: `M${W},20H${cx}M${W},40H${cx}M${cx},20L${cx + 9},30L${cx},40L${cx - 9},30Z` };
    if (cx - 9 > 19) ctrl.link = { d: `M17,30H${cx - 9}`, dash: true };
    if (ctrl.link) return [ctrl, ctrl.link, out, ...(d.kind === 'vccs'
      ? [{ d: `M${cx},23V34` }, { d: `M${cx - 3},31.5L${cx},37L${cx + 3},31.5Z`, fill: true }]
      : [{ d: `M${cx - 2.5},25.5H${cx + 2.5}M${cx},23V28M${cx - 2.5},35H${cx + 2.5}` }])];
    if (d.kind === 'vccs') return [ctrl, out, { d: `M${cx},23V34` }, { d: `M${cx - 3},31.5L${cx},37L${cx + 3},31.5Z`, fill: true }];
    return [ctrl, out, { d: `M${cx - 2.5},25.5H${cx + 2.5}M${cx},23V28M${cx - 2.5},35H${cx + 2.5}` }];
  }
  const PLUS = y => `M16.5,${y}H23.5M20,${y - 3.5}V${y + 3.5}`, MINUS = y => `M16.5,${y}H23.5`;
  const ARROW_DOWN = 'M20,21V38', ARROW_HEAD = 'M15.5,33L20,39.5L24.5,33Z';
  const CIRCLE = 'M20,0V17M20,43V60M33,30A13,13 0 1 1 7,30A13,13 0 1 1 33,30';
  const DIAMOND = 'M20,0V16M20,44V60M20,16L34,30L20,44L6,30Z';
  function symbolPaths(d) {
    const lead = (a, b) => `M20,0V${a}M20,${b}V60`;
    const isP = /^P/i.test(d.polarity || '');
    switch (d.kind) {
      case 'resistor': return [{ d: 'M20,0V12L27,15L13,21L27,27L13,33L27,39L13,45L20,48V60' }];
      case 'capacitor': return [{ d: lead(26, 34) + 'M8,26H32M8,34H32' }];
      case 'inductor': return [{ d: 'M20,0V12a6,4.5 0 0 1 0,9a6,4.5 0 0 1 0,9a6,4.5 0 0 1 0,9a6,4.5 0 0 1 0,9V60' }];
      case 'diode': {
        const tri = { d: 'M10,22H30L20,38Z', fill: true };
        const arrow = (x1, y1, x2, y2) => { // line with a small head at (x2,y2)
          const a = Math.atan2(y2 - y1, x2 - x1), hx = (s) => x2 - 5 * Math.cos(a + s), hy = (s) => y2 - 5 * Math.sin(a + s);
          return [{ d: `M${x1},${y1}L${x2},${y2}` }, { d: `M${x2},${y2}L${hx(0.5).toFixed(1)},${hy(0.5).toFixed(1)}L${hx(-0.5).toFixed(1)},${hy(-0.5).toFixed(1)}Z`, fill: true }];
        };
        switch (d.variant) {
          case 'zener': return [{ d: lead(22, 38) + 'M7,41L10,38H30L33,35' }, tri];
          case 'schottky': return [{ d: lead(22, 38) + 'M13,42H10V38H30V34H27' }, tri];
          case 'led': return [{ d: lead(22, 38) + 'M9,38H31' }, tri, ...arrow(30, 27, 38, 19), ...arrow(33, 33, 41, 25)];
          case 'photo': return [{ d: lead(22, 38) + 'M9,38H31' }, tri, ...arrow(39, 18, 31, 26), ...arrow(42, 24, 34, 32)];
          case 'tvs': return [{ d: 'M20,0V16M20,44V60M7,33L10,30H30L33,27' }, { d: 'M10,16H30L20,30Z', fill: true }, { d: 'M10,44H30L20,30Z', fill: true }];
          default: return [{ d: lead(22, 38) + 'M9,38H31' }, tri];
        }
      }
      case 'diac': return [{ d: 'M20,0V22M20,38V60M7,22H33M7,38H33' }, { d: 'M8,22H20L14,38Z', fill: true }, { d: 'M20,38H32L26,22Z', fill: true }];
      case 'fuse': return [{ d: 'M20,0V60M14,15H26V45H14Z' }];
      case 'bead': return [{ d: 'M20,0V18M20,42V60' }, { d: 'M13,18H27V42H13Z', fill: true }];
      case 'varistor': return [{ d: 'M20,0V14M20,46V60M14,14H26V46H14Z' }, { d: 'M8,52H13L32,10' }];
      case 'thermistor': return [{ d: 'M20,0V14M20,46V60M14,14H26V46H14Z' }, { d: 'M8,48L32,12M8,48H14' }];
      case 'crystal': return [{ d: 'M20,0V20M20,40V60M8,20H32M8,40H32M12,24H28V36H12Z' }];
      case 'battery': return [{ d: 'M20,0V25M20,35V60M7,25H33M27,15H33M30,12V18' }, { d: 'M13,35H27', bold: true }];
      case 'lamp': return [{ d: CIRCLE + 'M11,21L29,39M29,21L11,39' }];
      case 'sparkgap': return [{ d: 'M20,0V22M20,38V60' }, { d: 'M14,20H26L20,28Z', fill: true }, { d: 'M14,40H26L20,32Z', fill: true }];
      case 'pot': return [{ d: 'M20,0V12L27,15L13,21L27,27L13,33L27,39L13,45L20,48V60M40,30H31' }, { d: 'M32,26L26,30L32,34Z', fill: true }];
      case 'igbt': // gate plate like a MOSFET, collector and emitter like a BJT
        return [{ d: 'M0,30H15M15,18V42M21,23L30,16V0M21,37L30,44V60' }, { d: 'M21,15V45', bold: true }, { d: 'M29,43L22.6,40.4L27.4,36Z', fill: true }];
      case 'scr': return [{ d: 'M30,0V22M30,38V60M18,38H42M0,30H10L21,38' }, { d: 'M20,22H40L30,38Z', fill: true }];
      case 'triac': return [{ d: 'M30,0V22M30,38V60M14,22H46M14,38H46M0,30H6L16,38' }, { d: 'M16,22H30L23,38Z', fill: true }, { d: 'M30,38H44L37,22Z', fill: true }];
      case 'shunt': // TL431: cathode on top, anode below, REF from the side
        return [{ d: 'M30,0V22M30,38V60M17,25L20,22H40L43,19M0,30H25' }, { d: 'M20,38H40L30,22Z', fill: true }];
      case 'opto': {
        const out = [{ d: 'M6,4H74V56H6Z', dash: true },
          { d: 'M0,10H18V22M18,34V50H0M12,34H24' }, { d: 'M12,22H24L18,34Z', fill: true },
          { d: 'M27,24L36,28M27,32L36,36' }, { d: 'M36,28L31.5,24.5L30.5,29Z', fill: true }, { d: 'M36,36L31.5,32.5L30.5,37Z', fill: true },
          { d: 'M50,25L58,18V10H80M50,35L58,42V50H80' }, { d: 'M50,19V41', bold: true }, { d: 'M57,41L50.8,38.6L55.2,34.4Z', fill: true }];
        if (d.pins.some(p => p.term === 'b')) out.push({ d: 'M80,30H50' });
        return out;
      }
      case 'relay': {
        const out = [{ d: 'M0,10H18V18M18,42V50H0M10,18H26V42H10ZM10,42L26,18' }, { d: 'M26,30H58', dash: true },
          { d: 'M80,50H64V44L71,22' }, { d: 'M64,44a2,2 0 1 1 0.1,0' }];
        if (d.pins.some(p => p.term === 'no')) out.push({ d: 'M80,10H70V20' });
        if (d.pins.some(p => p.term === 'nc')) out.push({ d: 'M80,30H62' });
        return out;
      }
      case 'vsource': {
        const wf = String(d.waveform || '').toUpperCase();
        if (!wf) return [{ d: CIRCLE + PLUS(23) + MINUS(37.5) }];
        const shape = wf === 'PULSE' ? 'M11,34H15V25H25V34H29' : wf === 'PWL' ? 'M11,34L16,25L22,31L29,24' : 'M12,30q4,-9 8,0t8,0';
        return [{ d: CIRCLE + shape + 'M27,6H33M30,3V9' }]; // the small + outside marks pin 1
      }
      case 'isource': return [{ d: CIRCLE + ARROW_DOWN }, { d: ARROW_HEAD, fill: true }];
      case 'behavioral':
        if (d.bkind === 'i') return [{ d: DIAMOND + ARROW_DOWN }, { d: ARROW_HEAD, fill: true }];
        if (d.bkind === 'r') return [{ d: 'M20,0V12M20,48V60M13,12H27V48H13Z' }];
        return [{ d: DIAMOND + PLUS(24) + MINUS(36) }];
      case 'ccvs': case 'vcvs': return [{ d: DIAMOND + PLUS(24) + MINUS(36) }];
      case 'cccs': case 'vccs': return [{ d: DIAMOND + ARROW_DOWN }, { d: ARROW_HEAD, fill: true }];
      case 'cswitch': return [{ d: 'M20,0V18M20,42V60M20,22L31,39M22,20a2,2 0 1 1 -4,0a2,2 0 1 1 4,0M22,40a2,2 0 1 1 -4,0a2,2 0 1 1 4,0' }];
      case 'mosfet': {
        const out = [{ d: 'M0,30H17M17,18V42M24,19H30V0M24,41H30V60' }, { d: 'M24,15V45', bold: true }];
        if (d.pins.length >= 4 && d.pins[3].term === 'ks') {
          // Kelvin source: a second lead from the source to the right-hand pin; arrow as for 3 pins
          const ky = isP ? 16 : 56; // below the source arrow
          out.push({ d: `M30,${ky}H44V30H60` });
          out.push({ d: isP ? 'M26.5,6L30,12L33.5,6Z' : 'M26.5,46L30,52L33.5,46Z', fill: true });
        } else if (d.pins.length >= 4) {
          out.push({ d: 'M24,30H60' });
          out.push({ d: isP ? 'M27,26.5L33,30L27,33.5Z' : 'M31,26.5L25,30L31,33.5Z', fill: true }); // NMOS arrow in, PMOS out
        } else {
          // no body pin: arrow on the source, pointing down (NMOS: out of the source; PMOS: into it)
          out.push({ d: isP ? 'M26.5,6L30,12L33.5,6Z' : 'M26.5,46L30,52L33.5,46Z', fill: true });
        }
        return out;
      }
      case 'bjt': {
        const out = [{ d: 'M0,30H22M22,25L30,16V0M22,35L30,44V60' }, { d: 'M22,17V43', bold: true }];
        out.push({ d: isP ? 'M23,24L29.6,21.8L24.4,17.2Z' : 'M29,43L22.4,40.8L27.6,36.2Z', fill: true }); // emitter arrow
        if (d.pins.length >= 4) out.push({ d: 'M38,30H60' });
        return out;
      }
      case 'jfet': case 'mesfet':
        return [{ d: 'M0,30H24M24,20H30V0M24,40H30V60' }, { d: 'M24,15V45', bold: true },
          { d: isP ? 'M11,26.5L5,30L11,33.5Z' : 'M16,26.5L22,30L16,33.5Z', fill: true }];
      default: return [];
    }
  }

  /*
   * Op-amps, comparators and gates, drawn in the unmirrored frame (W x H px) from the pins' own positions.
   * cp: pins as {term, extra, x, y} in that frame.
   */
  function blockPaths(d, W, H, cp) {
    const out = [];
    const term = t => cp.find(p => p.term === t);
    if (d.kind === 'ff') {
      out.push({ d: `M10,6H${W - 10}V${H - 6}H10Z` });
      let leads = '';
      for (const p of cp) {
        if (p.x === 0) leads += `M0,${p.y}H10`;
        else if (p.x === W) leads += `M${W},${p.y}H${W - 10}`;
        else leads += p.y === 0 ? `M${p.x},0V6` : `M${p.x},${H}V${H - 6}`;
      }
      out.push({ d: leads });
      const ck = term('clk');
      if (ck) out.push({ d: `M10,${ck.y - 5}L17,${ck.y}L10,${ck.y + 5}` }); // clock input
      return out;
    }
    if (d.kind === 'xfmr') {
      // each winding: pins w<k>a (pin 1, dotted) and w<k>b, 4 units apart; the coil bulges toward the core
      const coil = (x, y0, sweep) => `M${x},${y0}` + `a5,4.5 0 0 ${sweep} 0,9`.repeat(4);
      let p = '';
      const dots = [];
      for (let k = 0; k < cp.length / 2; k++) {
        const a = term(`w${k}a`), b = term(`w${k}b`);
        if (!a || !b) continue;
        const left = a.x === 0, x = left ? 20 : W - 20, edge = left ? 0 : W, top = Math.min(a.y, b.y);
        p += `M${edge},${top}H${x}V${top + 2}` + coil(x, top + 2, left ? 1 : 0) + `V${top + 40}H${edge}`;
        dots.push([left ? x - 8 : x + 8, a.y + 6]);
      }
      out.push({ d: p });
      out.push({ d: `M${W / 2 - 3},4V${H - 4}M${W / 2 + 3},4V${H - 4}` }); // core
      for (const [x, y] of dots) out.push({ d: `M${x + 2},${y}a2,2 0 1 1 -4,0a2,2 0 1 1 4,0`, fill: true });
      return out;
    }
    if (d.kind === 'opamp' || d.kind === 'comparator') {
      const edge = x => 30 * (x - 10) / 60; // distance of the triangle's top edge below y=0 at x
      out.push({ d: 'M10,0L70,30L10,60Z' });
      let leads = '';
      for (const p of cp) {
        if (p.term === 'in-' || p.term === 'in+') leads += `M0,${p.y}H10`;
        else if (p.term === 'out') leads += `M70,${p.y}H${W}`;
        else if (p.y === 0) leads += `M${p.x},0V${edge(p.x)}`;
        else leads += `M${p.x},${H}V${H - edge(p.x)}`;
      }
      out.push({ d: leads });
      const im = term('in-'), ip = term('in+');
      let signs = '';
      if (im) signs += `M13,${im.y}H19`;
      if (ip) signs += `M13,${ip.y}H19M16,${ip.y - 3}V${ip.y + 3}`;
      if (signs) out.push({ d: signs });
      if (d.kind === 'comparator') out.push({ d: 'M27,35H33V25H39M30,35H36V25' }); // hysteresis mark
      return out;
    }
    // gates
    const g = d.gate || 'buf', c = H / 2;
    const neg = /^(nand|nor|xnor|inv|schmtinv)$/.test(g);
    let body, leftAt = () => 12;
    if (/^(and|nand)$/.test(g)) body = `M12,0H30A18,${c} 0 0 1 30,${H}H12Z`;
    else if (/^(or|nor|xor|xnor)$/.test(g)) {
      body = `M10,0Q34,0 48,${c}Q34,${H} 10,${H}Q20,${c} 10,0Z`;
      leftAt = y => { const t = y / H; return 10 + 20 * t * (1 - t); };
    } else body = `M12,0L48,${c}L12,${H}Z`;
    out.push({ d: body });
    if (/^x/.test(g)) out.push({ d: `M4,0Q14,${c} 4,${H}` });
    if (/^schm/.test(g)) out.push({ d: `M18,${c + 4}H26V${c - 4}M22,${c + 4}V${c - 4}H30` });
    if (g === 'lvl') out.push({ d: `M17,${c + 5}H23V${c - 5}H29` }); // low to high
    // enable from below (bubble when active low), level-shifter supplies from above, to the triangle's edges
    const edgeY = x => c * (x - 12) / 36;
    const en = term('en');
    if (en) {
      const yb = H - edgeY(en.x); // bottom edge of the triangle above the pin
      if (d.enLow) out.push({ d: `M${en.x},${H}V${yb + 6}` }, { d: `M${en.x + 3},${yb + 3}a3,3 0 1 1 -6,0a3,3 0 1 1 6,0` });
      else out.push({ d: `M${en.x},${H}V${yb}` });
    }
    for (const t of ['vcca', 'vccb']) { const s = term(t); if (s) out.push({ d: `M${s.x},0V${edgeY(s.x)}` }); }
    let leads = '';
    const o = term('out'), ob = term('outb');
    const apex = neg && !ob ? 54 : 48;
    if (neg && !ob) out.push({ d: `M54,${c}a3,3 0 1 1 -6,0a3,3 0 1 1 6,0` });
    for (const p of cp) {
      if (p.extra) { leads += p.y === 0 ? `M${p.x},0V5` : `M${p.x},${H}V${H - 5}`; continue; }
      if (/^in/.test(p.term)) leads += `M0,${p.y}H${leftAt(p.y)}`;
    }
    if (o) leads += o.y === c ? `M${apex},${c}H${W}` : `M${apex},${c}H52V${o.y}H${W}`;
    if (ob) {
      leads += `M48,${c}H52V${ob.y}H53.5M58.5,${ob.y}H${W}`;
      out.push({ d: `M58.5,${ob.y}a2.5,2.5 0 1 1 -5,0a2.5,2.5 0 1 1 5,0` });
    }
    out.push({ d: leads });
    return out;
  }

  function portSymbol(u) {
    const w = Math.max(4, Math.ceil((u.port.name.length * 7 + 20) / G));
    return { w, h: 2, pins: [{ i: 0, name: '', net: u.port.name, key: u.port.key, x: u.out ? 0 : w, y: 1, dir: u.out ? 'l' : 'r' }] };
  }

  // the name sits above the part (lying parts, and ICs, centred over the box: D70), else to its right
  const nameAbove = u => (u.lab || u.orient) === 'h';
  function applySymbol(u) {
    const s = u.port ? portSymbol(u) : symbolFor(u.d, u.orient, u.mirror);
    u.w = s.w; u.h = s.h; u.pins = s.pins; u.ic = !!s.ic;
    if (u.port) { u.labelW = 0; return; }
    u.title = u.d.name;
    u.sub = trunc(u.d.kind === 'subckt' ? '' : subLabel(u.d), 18);
    u.glyph = centerGlyph(u.d);
    u.labelW = Math.ceil(Math.max(u.title.length * 7.4, u.sub.length * 6.4) / G) + 1;
    if (u.ic) u.lab = 'h';
  }

  /* ---------------- placement ---------------- */

  // A subcircuit instance that is really one transistor or diode (parser: d.asDevice) is laid out and drawn as that
  // device. It stays a closed block: double-click still opens the subcircuit (D13).
  function asDeviceView(d) {
    const a = d.asDevice;
    const pins = a.order.map((pi, k) => Object.assign({}, d.pins[pi], { name: a.names[k], orig: d.pins[pi].name, term: (a.terms ? a.terms[k] : a.names[k]).toLowerCase() }));
    for (const pi of a.extras || []) pins.push(Object.assign({}, d.pins[pi], { extra: true }));
    // more pins on one terminal (D64): kept apart, so the symbol itself is the usual one; drawn next to that terminal
    const joinedPins = [];
    for (const [t, list] of Object.entries(a.joined || {})) {
      for (const pi of list) if (d.pins[pi]) joinedPins.push(Object.assign({}, d.pins[pi], { term: t, orig: d.pins[pi].name, joined: true, src: pi }));
    }
    const en = pins.find(p => p.term === 'en');
    return Object.assign(Object.create(d), {
      kind: a.kind, polarity: a.polarity, gate: a.gate, variant: a.variant || null, model: d.kind === 'subckt' ? d.subckt : d.model, pins, joinedPins, viewOf: d, view: a,
      enLow: !!en && /(^n(?=[a-z])|_n$|_b$|[a-z]b$|bar$|^\/|#$|^~)/i.test(String(en.orig || '')),
    });
  }

  // Inductors joined by one K line (2 or 3 of them) become one transformer symbol; the dashed K link is then not needed.
  function transformers(c, opts) {
    const views = new Map(), members = new Set();
    if (opts.symbols === false) return { views, members };
    for (const k of c.devices) {
      if (k.kind !== 'coupling' || !k.couples || k.couples.length < 2 || k.couples.length > 3) continue;
      const ls = k.couples.map(n => c.devices.find(x => x.key === String(n).toLowerCase()));
      if (ls.some(l => !l || l.kind !== 'inductor' || l.pins.length !== 2 || members.has(l.key))) continue;
      const pins = ls.flatMap((l, w) => [
        Object.assign({}, l.pins[0], { term: `w${w}a`, name: `${l.name}.1` }),
        Object.assign({}, l.pins[1], { term: `w${w}b`, name: `${l.name}.2` })]);
      views.set(ls[0].key, Object.assign(Object.create(ls[0]), {
        kind: 'xfmr', pins, members: [...ls.map(l => l.key), k.key], name: ls.map(l => l.name).join(' / '),
        label: `${k.name} k=${k.valueText || '?'}`, valueText: null, model: null,
      }));
      ls.forEach(l => members.add(l.key));
    }
    return { views, members };
  }

  function makeUnits(c, rails, v, opts) {
    const units = [];
    const tx = transformers(c, opts);
    c.devices.forEach((d0, di) => {
      let d = d0.asDevice && opts.symbols !== false ? asDeviceView(d0) : d0;
      if (tx.members.has(d0.key)) { if (!tx.views.has(d0.key)) return; d = tx.views.get(d0.key); }
      if (d.kind === 'coupling' || !d.pins.length) return;
      const sig = d.pins.filter(p => !rails.has(pkey(p)));
      const orient = v.horiz && TWO_PIN.has(d.kind) && d.pins.length === 2 && sig.length === 2 ? 'h' : 'v';
      units.push({ id: 'd' + di, d, di, orient, mirror: false });
    });
    if (!c.isTop) {
      for (const n of Object.values(c.nets)) {
        if (!n.port || rails.has(n.key)) continue;
        units.push({ id: 'p:' + n.key, port: n, out: /out|^(y|q|qb|z|o)$/i.test(n.name), orient: 'v', mirror: false, di: 1e6 + n.portIndex });
      }
    }
    units.forEach(applySymbol);
    return units;
  }

  const isSource = u => u.d && (u.d.kind === 'vsource' || u.d.kind === 'isource');
  // pins that take a signal in (they decide which column a device goes in)
  const INPUT_TERMS = new Set(['in+', 'in-', 'en', 'd', 'j', 'k', 't', 's', 'r', 'clk', 'set', 'rst']);
  function isInputPin(u, p) {
    const d = u.d;
    if (!d) return false;
    if (TRI.has(d.kind)) return p.i === 1; // gate, base, TL431 ref, thyristor gate
    if (d.kind === 'gate') return /^in\d|^en$/.test(p.term || '');
    if (d.kind === 'opamp' || d.kind === 'comparator') return p.term === 'in+' || p.term === 'in-';
    if (d.kind === 'ff') return INPUT_TERMS.has(p.term);
    if (d.kind === 'opto') return p.term === 'a' || p.term === 'k';
    if (d.kind === 'relay') return p.term === 'c1' || p.term === 'c2';
    return false;
  }
  // pins that give a signal out: drain/collector, op-amp and gate outputs, Q
  function isOutputPin(u, p) {
    const d = u.d;
    if (!d) return false;
    if (TRI.has(d.kind)) return p.i === 0;
    if (d.kind === 'gate' || d.kind === 'opamp' || d.kind === 'comparator') return /^out/.test(p.term || '');
    if (d.kind === 'ff') return p.term === 'q' || p.term === 'qb';
    if (d.kind === 'opto') return p.term === 'c' || p.term === 'e';
    return false;
  }

  // a further pin of a terminal on the same net as the terminal's own pin (D64): the bar along the edge already joins
  // them, so it gets no wire, ground or supply symbol of its own (D81)
  const onBar = (u, p) => !!p.joined && u.pins.some(q => q.term === p.term && !q.joined && q.key === p.key);
  function place(units, rails, v) {
    const byNet = new Map();
    for (const u of units) {
      for (const p of u.pins) {
        if (onBar(u, p)) continue;
        if (rails.has(p.key)) continue;
        if (!byNet.has(p.key)) byNet.set(p.key, []);
        byNet.get(p.key).push({ u, p });
      }
    }

    // Vertical stacks: A's bottom pin and B's top pin on the same signal net -> B goes right below A.
    const below = new Map(), above = new Map();
    if (v.stack) {
      const links = [];
      for (const [, list] of byNet) {
        const As = list.filter(x => x.p.dir === 'd' && x.u.orient === 'v' && !x.u.port);
        const Bs = list.filter(x => x.p.dir === 'u' && x.u.orient === 'v' && !x.u.port);
        // two bottoms meeting (a differential pair's tail): the part below belongs to both, so it stacks under neither
        if (As.length >= 2) continue;
        for (const a of As) for (const b of Bs) if (a.u !== b.u) links.push({ a: a.u, b: b.u, size: list.length, o: a.u.di * 1e4 + b.u.di });
      }
      links.sort((x, y) => x.size - y.size || x.o - y.o);
      for (const l of links) {
        if (below.has(l.a) || above.has(l.b)) continue;
        let cyc = false;
        for (let t = l.a; t; t = above.get(t)) if (t === l.b) { cyc = true; break; }
        if (cyc) continue;
        below.set(l.a, l.b);
        above.set(l.b, l.a);
      }
    }
    // Stacks worth rewarding: a transistor's current path, or a chain hanging from a supply (bias divider).
    units.stackLinks = [...below].filter(([a, b]) => TRI.has(a.d.kind) || TRI.has(b.d.kind) ||
      a.pins.some(p => p.dir === 'u' && rails.has(p.key))).length;
    const stacks = [], stackOf = new Map();
    for (const u of units) {
      if (above.has(u)) continue;
      const s = { units: [], col: 0, y: 0, h: 0, order: stacks.length };
      for (let t = u; t; t = below.get(t)) { s.units.push(t); stackOf.set(t, s); }
      stacks.push(s);
    }
    for (const s of stacks) {
      let y = 0;
      for (const u of s.units) { u.offY = y; y += u.h + 4; }
      s.h = y - 4;
      s.w = Math.max(...s.units.map(u => u.w));
      // room for supply/ground symbols sticking out of the top and bottom of the stack
      s.padTop = s.units[0].pins.some(p => p.dir === 'u' && rails.has(p.key)) ? 5 : s.units[0].ic ? 2 : 0;
      s.padBot = s.units[s.units.length - 1].pins.some(p => p.dir === 'd' && rails.has(p.key)) ? 4 : 0;
    }
    const adj = new Map(stacks.map(s => [s, new Set()]));
    for (const [, list] of byNet) {
      for (const a of list) for (const b of list) {
        const sa = stackOf.get(a.u), sb = stackOf.get(b.u);
        if (sa !== sb) adj.get(sa).add(sb);
      }
    }

    // Components; stacks with only rail pins (supply sources) form their own row.
    const railOnly = stacks.filter(s => s.units.every(u => u.pins.every(p => rails.has(p.key))));
    const comps = [];
    if (railOnly.length) { railOnly.forEach((s, i) => { s.col = i; }); comps.push(railOnly); }
    const seen = new Set(railOnly);
    for (const s0 of stacks) {
      if (seen.has(s0)) continue;
      const comp = [];
      const q = [s0];
      seen.add(s0);
      while (q.length) { const s = q.shift(); comp.push(s); for (const t of adj.get(s)) if (!seen.has(t)) { seen.add(t); q.push(t); } }
      comp.sort((a, b) => a.order - b.order);
      let starts = comp.filter(s => s.units.some(u => (isSource(u) && u.pins.some(p => !rails.has(p.key))) || (u.port && !u.out)));
      if (!starts.length) starts = [comp[0]];
      const dist = new Map(starts.map(s => [s, 0]));
      const bq = starts.slice();
      while (bq.length) {
        const s = bq.shift();
        for (const t of [...adj.get(s)].sort((a, b) => a.order - b.order)) if (!dist.has(t)) { dist.set(t, dist.get(s) + 1); bq.push(t); }
      }
      for (const s of comp) s.col = dist.has(s) ? dist.get(s) : 0;
      // Signal flow: a stack goes right of the stacks that drive its inputs (gate, base, op-amp or gate inputs).
      // A driver that is also wired to the stack's own outputs is feedback (Rf, cross-coupled pair) and does not count.
      const inComp = new Set(comp);
      const drivers = new Map(comp.map(s => [s, new Set()]));
      for (const t of comp) {
        const outNets = new Set(t.units.flatMap(u => u.pins.filter(p => isOutputPin(u, p) && byNet.has(p.key)).map(p => p.key)));
        for (const u of t.units) {
          for (const p of u.pins) {
            if (!isInputPin(u, p)) continue;
            for (const o of byNet.get(p.key) || []) {
              const s = stackOf.get(o.u);
              if (s === t || !inComp.has(s) || isInputPin(o.u, o.p)) continue;
              if (s.units.some(su => su.pins.some(sp => outNets.has(sp.key)))) continue; // feedback
              drivers.get(t).add(s);
            }
          }
        }
      }
      // what came after a stack in the walk from the sources stays after it when that stack moves right
      // (unless it drives that stack: then it belongs before it)
      for (const s of comp) {
        for (const t of adj.get(s)) {
          if (inComp.has(t) && dist.has(s) && dist.get(t) === dist.get(s) + 1 && !drivers.get(s).has(t)) drivers.get(t).add(s);
        }
      }
      // longest path over these "comes before" links; links that would close a loop are dropped
      const state = new Map(), order = [];
      const visit = s => {
        state.set(s, 1);
        for (const t of comp) if (drivers.get(t).has(s) && !state.has(t)) visit(t);
        state.set(s, 2);
        order.push(s);
      };
      for (const s of comp.slice().sort((a, b) => (dist.get(a) || 0) - (dist.get(b) || 0))) if (!state.has(s)) visit(s);
      order.reverse(); // drivers first
      const rank = new Map(order.map((s, i) => [s, i]));
      for (const t of order) {
        for (const s of drivers.get(t)) if (rank.get(s) < rank.get(t)) t.col = Math.max(t.col, s.col + 1);
      }
      // no empty columns
      const used = [...new Set(comp.map(s => s.col))].sort((a, b) => a - b);
      for (const s of comp) s.col = used.indexOf(s.col);
      let maxCol = 0;
      for (const s of comp) maxCol = Math.max(maxCol, s.col);
      for (const s of comp) if (s.units.some(u => u.port && u.out)) s.col = maxCol + 1;
      comps.push(comp);
    }

    // Columns, ordering and coordinates per component; then the components are packed in rows.
    for (const comp of comps) {
      let nCols = Math.max(...comp.map(s => s.col)) + 1;
      let cols = Array.from({ length: nCols }, () => []);
      for (const s of comp) cols[s.col].push(s);
      cols.forEach(list => list.forEach((s, i) => { s.pos = i; }));
      for (let it = 0; it < 4; it++) {
        const forward = it % 2 === 0;
        for (let k = 0; k < nCols; k++) {
          const ci = forward ? k : nCols - 1 - k;
          const list = cols[ci];
          for (const s of list) {
            const nb = [...adj.get(s)].filter(t => t.col !== s.col && comp.includes(t));
            s.bary = nb.length ? nb.reduce((a, t) => a + t.pos, 0) / nb.length : s.pos;
          }
          list.sort((a, b) => a.bary - b.bary || a.order - b.order);
          list.forEach((s, i) => { s.pos = i; });
        }
      }
      // Compact (D57): in a big circuit most parts can sit one step from the sources, which makes one column hundreds
      // of parts tall. A column much taller than a screen-shaped drawing of the same area wraps into several columns.
      const slot = s => s.h + s.padTop + s.padBot + v.rowGap;
      const area = comp.reduce((a, s) => a + (s.w + v.gap + 4) * slot(s), 0);
      const targetH = Math.max(80, Math.round(Math.sqrt(area / 1.6)));
      if (cols.some(list => list.reduce((a, s) => a + slot(s), 0) > targetH * 1.4)) {
        const wrapped = [];
        for (const list of cols) {
          let cur = [], hgt = 0;
          for (const s of list) {
            if (cur.length && hgt + slot(s) > targetH) { wrapped.push(cur); cur = []; hgt = 0; }
            cur.push(s);
            hgt += slot(s);
          }
          if (cur.length) wrapped.push(cur);
        }
        cols = wrapped;
        nCols = cols.length;
        cols.forEach((list, ci) => list.forEach((s, i) => { s.col = ci; s.pos = i; }));
        comp.wrapH = targetH;
      }
      // x: column widths plus room for the labels to the right of each box
      let x = 0;
      const colX = [];
      for (let ci = 0; ci < nCols; ci++) {
        const list = cols[ci];
        const w = Math.max(4, ...list.map(s => s.w));
        const lab = Math.max(0, ...list.flatMap(s => s.units.map(u => (nameAbove(u) ? 0 : u.labelW))));
        colX.push(x);
        for (const s of list) {
          s.x = x;
          s.cw = w;
          for (const u of s.units) u.x = x + Math.floor((w - u.w) / 2);
        }
        x += w + Math.max(v.gap, lab + 6);
      }
      // y: start stacked, then pull each stack toward its neighbors (a few passes)
      for (const list of cols) {
        let y = 0;
        for (const s of list) { s.y = y + s.padTop; y = s.y + s.h + s.padBot + v.rowGap; }
      }
      const pinY = (u, p) => stackOf.get(u).y + u.offY + p.y;
      for (let it = 0; it < 6; it++) {
        const order = it % 2 === 0 ? cols : cols.slice().reverse();
        for (const list of order) {
          for (const s of list) {
            let sum = 0, n = 0;
            for (const u of s.units) {
              for (const p of u.pins) {
                const others = byNet.get(p.key);
                if (!others) continue;
                for (const o of others) {
                  if (stackOf.get(o.u) === s) continue;
                  sum += pinY(o.u, o.p) - (u.offY + p.y);
                  n++;
                }
              }
            }
            s.want = n ? sum / n : s.y;
          }
          // a wrapped column stays within the drawing's height (what is below a part still has to fit)
          let below = 0;
          const room = new Map();
          for (let k = list.length - 1; k >= 0; k--) { room.set(list[k], below); below += list[k].h + list[k].padTop + list[k].padBot + v.rowGap; }
          let prev = -Infinity;
          for (const s of list) {
            const want = comp.wrapH ? Math.min(s.want, comp.wrapH * 1.15 - room.get(s) - s.h - s.padBot) : s.want;
            s.y = Math.round(Math.max(want, prev + s.padTop, comp.wrapH ? s.padTop : -Infinity));
            prev = s.y + s.h + s.padBot + v.rowGap;
          }
        }
      }
      // Twins (two halves of a differential pair or a mirror, side by side): same height, so their wires run straight
      const sig = s => s.units.map(u => (u.d ? u.d.kind + ':' + (u.d.polarity || '') : 'port')).join(',');
      for (let pass = 0; pass < 6; pass++) for (const s of comp) {
        for (const t of comp) {
          if (t.col !== s.col + 1 || t.units.length !== s.units.length || sig(s) !== sig(t)) continue;
          if (!s.units.some(u => u.d && TRI.has(u.d.kind)) || t.y === s.y) continue;
          const shared = s.units.some((u, k) => u.pins.some(p => byNet.has(p.key) && t.units[k].pins.some(q => q.key === p.key)));
          if (!shared) continue;
          // the higher one moves down to the lower one; what is below it in its column moves down too
          const [hi, lo] = s.y < t.y ? [s, t] : [t, s];
          hi.y = lo.y;
          const col = comp.filter(o => o.col === hi.col && o !== hi).sort((a, b) => a.y - b.y);
          let floor = hi.y + hi.h + hi.padBot + v.rowGap;
          for (const o of col) {
            if (o.y + o.h <= hi.y - hi.padTop) continue; // above it
            if (o.y - o.padTop < floor) o.y = floor + o.padTop;
            floor = o.y + o.h + o.padBot + v.rowGap;
          }
        }
      }
      // Subcircuit pins: level with what they connect to (nearest free spot in their column)
      const stackPinY = (u, p) => stackOf.get(u).y + u.offY + p.y;
      for (const s of comp) {
        if (s.units.length !== 1 || !s.units[0].port) continue;
        const u = s.units[0], p = u.pins[0];
        const ys = (byNet.get(p.key) || []).filter(o => o.u !== u).map(o => stackPinY(o.u, o.p));
        if (!ys.length) continue;
        const want = Math.round(ys.reduce((a, b) => a + b, 0) / ys.length - p.y);
        const free = y => !comp.some(o => o !== s && o.col === s.col &&
          o.y - o.padTop < y + s.h + s.padBot + v.rowGap && o.y + o.h + o.padBot + v.rowGap > y - s.padTop);
        for (let k = 0; k <= 30; k++) {
          if (free(want - k)) { s.y = want - k; break; }
          if (free(want + k)) { s.y = want + k; break; }
        }
      }
      // A very long run of columns (a ladder of hundreds of sections) is cut into bands set one under the other, like
      // lines of text, so the drawing keeps a screen-like shape; nets between bands are joined by name tags (D82)
      {
        let lo = Infinity, hi = -Infinity, wide = 0;
        for (const s of comp) { lo = Math.min(lo, s.y - s.padTop); hi = Math.max(hi, s.y + s.h + s.padBot); }
        for (const s of comp) for (const u of s.units) wide = Math.max(wide, u.x + u.w + (nameAbove(u) ? 0 : u.labelW));
        const bandW = Math.max(160, Math.round(Math.sqrt(wide * (hi - lo) * 2)));
        if (wide > bandW * 1.5) {
          const step = hi - lo + 16;
          let band = 0, start = 0;
          for (let ci = 0; ci < nCols; ci++) {
            const cw = Math.max(4, ...cols[ci].map(s => s.w));
            if (colX[ci] > start && colX[ci] + cw - start > bandW) { band++; start = colX[ci]; }
            for (const s of cols[ci]) {
              s.x -= start; s.y += band * step;
              for (const u of s.units) u.x -= start;
            }
          }
        }
      }
      let minY = Infinity, maxY = -Infinity, maxX = 0;
      for (const s of comp) { minY = Math.min(minY, s.y - s.padTop); maxY = Math.max(maxY, s.y + s.h + s.padBot); }
      for (const s of comp) for (const u of s.units) maxX = Math.max(maxX, u.x + u.w + (nameAbove(u) ? 0 : u.labelW));
      comp.box = { minY, maxY, w: maxX, h: maxY - minY };
    }
    // Big components get a row of their own; small separate ones sit side by side, wrapping like text.
    const area = comps.reduce((a, cp) => a + (cp.box.w + 8) * (cp.box.h + 12), 0);
    const rowW = Math.max(...comps.map(cp => cp.box.w), Math.sqrt(area) * 1.6);
    let yOffset = 0, xCur = 0, rowH = 0;
    for (const comp of comps) {
      if (xCur > 0 && xCur + comp.box.w > rowW) { yOffset += rowH + 12; xCur = 0; rowH = 0; }
      for (const s of comp) {
        s.y += yOffset - comp.box.minY;
        s.x += xCur;
        for (const u of s.units) { u.y = s.y + u.offY; u.x += xCur; }
      }
      xCur += comp.box.w + 8;
      rowH = Math.max(rowH, comp.box.h);
    }

    // Transistor gates (and generic boxes' inputs) face the side their signal comes from.
    const neighborX = (u, p) => {
      const xs = (byNet.get(p.key) || []).filter(o => o.u !== u).map(o => o.u.x + o.p.x);
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
    };
    for (const u of units) {
      if (!u.d) continue;
      if (u.orient === 'h' && TWO_PIN.has(u.d.kind) && u.pins.length === 2) {
        const a = neighborX(u, u.pins[0]), b = neighborX(u, u.pins[1]);
        if (a != null && b != null && a > b + 0.5) { u.mirror = true; applySymbol(u); }
        continue;
      }
      if (TRI.has(u.d.kind)) {
        const gate = u.pins.find(p => p.i === 1);
        const avg = gate && neighborX(u, gate);
        if (avg != null && avg > u.x + u.w / 2 + 0.5) { u.mirror = true; applySymbol(u); }
      } else if (MIRRORABLE.has(u.d.kind)) {
        // inputs (left pins) should face what drives them, outputs what they drive
        const mid = u.x + u.w / 2;
        let score = 0;
        for (const p of u.pins) {
          const avg = (p.dir === 'l' || p.dir === 'r') ? neighborX(u, p) : null;
          if (avg != null) score += p.dir === 'l' ? avg - mid : mid - avg;
        }
        if (score > 1) { u.mirror = true; applySymbol(u); }
      }
    }

    // Parts in parallel (same two signal nets, e.g. R ∥ C): the second one goes right beside the first when there is room
    const groups = new Map();
    for (const u of units) {
      if (!u.d || !TWO_PIN.has(u.d.kind) || u.pins.length !== 2 || !u.pins.every(p => byNet.has(p.key))) continue;
      const k = u.pins.map(p => p.key).sort().join('|');
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(u);
    }
    const rectOf = u => ({ x0: u.x - 1, y0: u.y - (nameAbove(u) ? 3 : 1), x1: u.x + u.w + (nameAbove(u) ? 0 : u.labelW) + 1, y1: u.y + u.h + 1 });
    const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const first = list[0];
      if (list.length > BANK) { // a bank: left in the columns, all turned the same way, so their wires run straight (D71)
        for (const u of list.slice(1)) {
          const m = pkey(first.d.pins[0]) === pkey(u.d.pins[0]) ? first.mirror : !first.mirror;
          if (u.orient === first.orient && !!u.mirror !== !!m) { u.mirror = m; applySymbol(u); }
        }
        continue;
      }
      let prev = first;
      for (const u of list.slice(1)) {
        const old = { x: u.x, y: u.y, orient: u.orient, mirror: u.mirror };
        // same orientation as the first, pins in the same order, beside it (vertical) or below it (lying)
        if (u.orient !== first.orient) { u.orient = first.orient; }
        u.mirror = pkey(first.d.pins[0]) === pkey(u.d.pins[0]) ? first.mirror : !first.mirror;
        applySymbol(u);
        if (first.orient === 'h') { u.x = prev.x; u.y = prev.y + prev.h + 4; } else { u.x = prev.x + prev.w + prev.labelW + 2; u.y = prev.y; }
        const r = rectOf(u);
        if (units.some(o => o !== u && overlaps(rectOf(o), r))) { Object.assign(u, old); applySymbol(u); continue; }
        prev = u;
      }
    }

    // Small parts far from what they connect to (a resistor or a parallel pair left at the bottom): move them to a free
    // spot nearby when that clearly shortens their wires. Ground and supply symbols count as part of a box.
    const railRoom = u => ({
      top: u.pins.some(p => p.dir === 'u' && rails.has(p.key)) ? 5 : 0,
      bot: u.pins.some(p => p.dir === 'd' && rails.has(p.key)) ? 4 : 0,
    });
    const roomRect = u => { const r = rectOf(u), rr = railRoom(u); return { x0: r.x0, y0: r.y0 - rr.top, x1: r.x1, y1: r.y1 + rr.bot }; };
    const movable = [];
    const inGroup = new Set();
    for (const list of groups.values()) if (list.length >= 2) { if (list.length <= BANK) movable.push(list); list.forEach(u => inGroup.add(u)); }
    for (const u of units) if (u.d && !inGroup.has(u) && TWO_PIN.has(u.d.kind) && u.pins.length === 2 && u.pins.every(p => byNet.has(p.key))) movable.push([u]);
    const costOf = (grp, dx, dy) => {
      let sum = 0;
      for (const u of grp) {
        for (const p of u.pins) {
          for (const o of byNet.get(p.key) || []) {
            if (grp.includes(o.u)) continue;
            sum += Math.abs(u.x + dx + p.x - (o.u.x + o.p.x)) + Math.abs(u.y + dy + p.y - (o.u.y + o.p.y));
          }
        }
      }
      return sum;
    };
    movable.sort((a, b) => costOf(b, 0, 0) - costOf(a, 0, 0));
    for (const grp of movable) {
      const base = costOf(grp, 0, 0);
      if (base < 12) continue;
      let best = null;
      for (let dy = -30; dy <= 30; dy++) {
        for (let dx = -30; dx <= 30; dx++) {
          if (!dx && !dy) continue;
          const c = costOf(grp, dx, dy);
          if (c > base * 0.7 || c > base - 8 || (best && c >= best.c)) continue;
          const rects = grp.map(u => { const r = roomRect(u); return { x0: r.x0 + dx, y0: r.y0 + dy, x1: r.x1 + dx, y1: r.y1 + dy }; });
          if (units.some(o => !grp.includes(o) && rects.some(r => overlaps(roomRect(o), r)))) continue;
          best = { c, dx, dy };
        }
      }
      if (best) for (const u of grp) { u.x += best.dx; u.y += best.dy; }
    }

    // Moving parts can leave gaps between separate circuits: slide each one up under what is above it
    const boxes = comps.map(cp => {
      const us = cp.flatMap(s => s.units);
      const rs = us.map(roomRect);
      return { us, x0: Math.min(...rs.map(r => r.x0)), x1: Math.max(...rs.map(r => r.x1)), y0: Math.min(...rs.map(r => r.y0)), y1: Math.max(...rs.map(r => r.y1)) };
    }).sort((a, b) => a.y0 - b.y0);
    boxes.forEach((b, i) => {
      let floor = boxes[0].y0;
      for (const a of boxes.slice(0, i)) if (a.x0 < b.x1 && b.x0 < a.x1) floor = Math.max(floor, a.y1 + 6);
      const dy = Math.min(0, floor - b.y0);
      if (dy) { b.us.forEach(u => { u.y += dy; }); b.y0 += dy; b.y1 += dy; }
    });
    byNet.comps = comps.map(cp => cp.flatMap(s => s.units)); // the separate circuits (used by placeHubs)
    return byNet;
  }

  /* ---------------- placement around ICs (D75) ----------------
   * Circuits with ICs are drawn as a person does it: every two-terminal part sits beside the IC pin it belongs to. The
   * parts of one pin form a strip that runs away from the IC: parts to ground or a supply hang from the pin's wire,
   * series parts lie in it, and what follows them comes after them. Strips keep the order of their pins, so their wires
   * fan out without crossings; room for the tags of the other pins is kept next to the IC. What belongs to no IC is
   * placed by place() and packed beside the ICs.
   * Returns byNet like place(), with byNet.links: pins that are always wired together ("unit id|pin index"), and for a
   * strip the wire from the IC's pin to it. null: no IC here. */
  const HUB_PINS = 4, ROW_MAX = 6; // ROW_MAX: parts hanging from one piece of wire before the next ones go below
  const isSat = u => !!u.d && TWO_PIN.has(u.d.kind) && u.d.pins.length === 2;
  const pinId = (u, p) => u.id + '|' + p.i;
  const textW = s => Math.ceil(String(s).length * 0.61);
  function placeHubs(units, rails, v) {
    const hubs = units.filter(u => u.ic && u.pins.length >= HUB_PINS);
    if (!hubs.length) return null;
    const byNet = new Map();
    for (const u of units) for (const p of u.pins) {
      if (rails.has(p.key) || onBar(u, p)) continue;
      if (!byNet.has(p.key)) byNet.set(p.key, []);
      byNet.get(p.key).push({ u, p });
    }
    const degree = k => (byNet.get(k) || []).length;

    // which IC (or transistor, op-amp...) each small part belongs to: the nearest one along the nets
    const netOwner = new Map(), owner = new Map();
    const firm = new Set(); // nets with a pin of something that is not a small part: a strip ends there
    for (const list of [hubs, units.filter(u => !isSat(u) && !hubs.includes(u))]) {
      for (const u of list) for (const p of u.pins) {
        if (rails.has(p.key)) continue;
        firm.add(p.key);
        if (!netOwner.has(p.key)) netOwner.set(p.key, u);
      }
    }
    const queue = [...netOwner.keys()].sort((a, b) => degree(a) - degree(b));
    for (let qi = 0; qi < queue.length; qi++) {
      const key = queue[qi];
      for (const { u } of byNet.get(key)) {
        if (!isSat(u) || owner.has(u)) continue;
        owner.set(u, netOwner.get(key));
        for (const p of u.pins) if (!rails.has(p.key) && !netOwner.has(p.key)) { netOwner.set(p.key, netOwner.get(key)); queue.push(p.key); }
      }
    }

    const links = new Map(), boxes = [], claimed = new Set(hubs);
    const addLink = (key, ids, path) => { if (!links.has(key)) links.set(key, []); links.get(key).push({ ids, path: path || null }); };

    for (const hub of hubs) {
      /* A block: parts with x counted away from the IC and y from the block's wire (y 0); up, down, w: its size. */
      const size = b => b;
      const merge = (into, b, dx, dy) => {
        for (const q of b.parts) into.parts.push(Object.assign({}, q, { x: q.x + dx, y: q.y + dy }));
        into.up = Math.max(into.up, b.up - dy);
        into.down = Math.max(into.down, b.down + dy);
        into.w = Math.max(into.w, b.w + dx);
      };
      const take = (key) => {
        const out = [];
        for (const { u } of byNet.get(key) || []) if (isSat(u) && owner.get(u) === hub && !claimed.has(u)) { claimed.add(u); out.push(u); }
        return out;
      };
      // the strip of net `key`; s: 1 to the right, -1 to the left
      const build = (key, s, depth) => {
        const name = byNet.get(key)[0].p.net, lead = textW(name) + 3;
        const b = { key, parts: [], up: 2, down: 1, w: lead, ids: [] };
        const below = [], above = [], series = new Map();
        for (const u of take(key)) {
          const k = u.d.pins.map(pkey), mine = k[0] === key ? 0 : 1, other = k[1 - mine];
          for (const p of u.pins) if (p.key === key) b.ids.push(pinId(u, p));
          const q = { u, mine, other };
          if (rails.get(other) === 'pos') above.push(q);
          else if (rails.has(other) || other === key || (degree(other) === 1)) below.push(q);
          else { if (!series.has(other)) series.set(other, []); series.get(other).push(q); }
        }
        const hang = (q, x, y, up) => {
          const w = 4 + q.u.labelW;
          b.parts.push({ u: q.u, orient: 'v', mirror: up ? q.mine === 0 : q.mine === 1, x, y: up ? y - 7 : y + 1, w });
          if (up) b.up = Math.max(b.up, 13 - y); else b.down = Math.max(b.down, y + 7 + (rails.has(q.other) ? (rails.get(q.other) === 'gnd' ? 4 : 6) : 2));
          return x + w + 1;
        };
        let xa = lead, xb = lead;
        for (const q of above) xa = hang(q, xa, 0, true);
        for (const q of below.slice(0, ROW_MAX)) xb = hang(q, xb, 0, false);
        let x = Math.max(xa, xb);
        b.w = Math.max(b.w, x);
        for (let k = ROW_MAX; k < below.length; k += ROW_MAX) {
          const y = b.down + 2;
          let xc = lead;
          for (const q of below.slice(k, k + ROW_MAX)) xc = hang(q, xc, y, false);
          b.w = Math.max(b.w, xc);
        }
        // series parts: lying in the wire, parallel ones below each other; then the next net's parts
        const runs = [...series].map(([other, list]) => {
          const r = { parts: [], up: 2, down: 2, w: 0 };
          const ends = list.flatMap(q => q.u.pins.filter(p => p.key === other).map(p => pinId(q.u, p)));
          if (list.length > 3) { // a bank: standing side by side between two wires, in rows
            for (let k = 0; k < list.length; k += ROW_MAX) {
              let xc = 2;
              const y = k ? r.down + 2 : 0;
              for (const q of list.slice(k, k + ROW_MAX)) {
                const wq = 4 + q.u.labelW;
                r.parts.push({ u: q.u, orient: 'v', mirror: q.mine === 1, x: xc, y: y + 1, w: wq });
                xc += wq + 1;
              }
              r.w = Math.max(r.w, xc);
              r.down = y + 10;
            }
            if (!firm.has(other) && depth < 12) {
              const c = build(other, s, depth + 1);
              merge(r, c, 2, r.down + c.up);
              addLink(other, ends.concat(c.ids));
            } else { r.w += textW(byNet.get(other)[0].p.net) + 2; addLink(other, ends); }
            return r;
          }
          const w = Math.max(6, ...list.map(q => q.u.labelW)) + 2;
          list.forEach((q, i) => {
            r.parts.push({ u: q.u, orient: 'h', mirror: s > 0 ? q.mine === 1 : q.mine === 0, x: (w - 6) >> 1, y: 7 * i - 2, w: 6 });
            r.up = Math.max(r.up, 6 - 7 * i);
            r.down = Math.max(r.down, 7 * i + 3);
          });
          if (!firm.has(other) && depth < 12) {
            const c = build(other, s, depth + 1);
            merge(r, c, w, 0);
            addLink(other, ends.concat(c.ids));
          } else { r.w = w + textW(byNet.get(other)[0].p.net) + 4; if (ends.length > 1) addLink(other, ends); }
          return r;
        }).sort((a, c) => c.w - a.w);
        runs.forEach((r, i) => { if (i === 0) merge(b, r, x, 0); else merge(b, r, lead, b.down + r.up + 1); });
        return size(b);
      };

      const strips = [];
      const order = hub.pins.filter(p => !rails.has(p.key)).sort((a, b) => degree(a.key) - degree(b.key) || a.y - b.y);
      const done = new Set();
      for (const p of order) {
        if (done.has(p.key)) continue;
        done.add(p.key);
        if (!(byNet.get(p.key) || []).some(o => isSat(o.u) && owner.get(o.u) === hub && !claimed.has(o.u))) continue;
        strips.push({ p, s: p.dir === 'r' ? 1 : -1, b: build(p.key, p.dir === 'r' ? 1 : -1, 0) });
      }
      hub.x = 0; hub.y = 0;
      const box = { units: [hub], x0: 0, x1: hub.w, y0: -3, y1: hub.h + 1 };
      const grow = (xa, ya, xb, yb) => { box.x0 = Math.min(box.x0, xa); box.x1 = Math.max(box.x1, xb); box.y0 = Math.min(box.y0, ya); box.y1 = Math.max(box.y1, yb); };
      grow(Math.floor((hub.w - hub.labelW) / 2), -3, Math.ceil((hub.w + hub.labelW) / 2), 0);
      for (const s of [1, -1]) {
        const dir = s > 0 ? 'r' : 'l', edge = s > 0 ? hub.w : 0;
        const list = strips.filter(t => t.s === s).sort((a, b) => a.p.y - b.p.y);
        const own = new Set(list.map(t => t.p));
        let tags = 0;
        for (const p of hub.pins) if (p.dir === dir && !own.has(p)) tags = Math.max(tags, rails.get(p.key) === 'gnd' ? 4 : textW(p.net) + 4);
        grow(Math.min(0, s * tags + edge), 0, Math.max(0, s * tags + edge), 0);
        if (!list.length) continue;
        // y of each strip's wire: as near to its pin's as the order and the sizes allow (pool adjacent violators)
        let c = 0;
        const pools = [];
        list.forEach((t, i) => {
          if (i) c += list[i - 1].b.down + t.b.up + 1;
          t.c = c;
          pools.push({ sum: t.p.y - c, n: 1 });
          while (pools.length > 1 && pools[pools.length - 2].sum / pools[pools.length - 2].n > pools[pools.length - 1].sum / pools[pools.length - 1].n) {
            const z = pools.pop(); pools[pools.length - 1].sum += z.sum; pools[pools.length - 1].n += z.n;
          }
        });
        let i = 0;
        for (const z of pools) for (let k = 0; k < z.n; k++, i++) list[i].y = Math.round(z.sum / z.n) + list[i].c;
        // the fan: wires going up turn in the order of their pins, wires going down in the opposite order: no crossings
        const ups = list.filter(t => t.y < t.p.y), downs = list.filter(t => t.y > t.p.y).reverse();
        const step = Math.max(ups.length, downs.length) <= 8 ? 2 : 1;
        ups.forEach((t, k) => { t.track = k; });
        downs.forEach((t, k) => { t.track = k; });
        // (room for each wire's name between its pin and the fan)
        const start = Math.max(tags, ...list.map(t => textW(t.p.net) + 5)) + 2, base = start + Math.max(ups.length, downs.length) * step;
        for (const t of list) {
          const X = q => edge + s * q;
          const path = t.y === t.p.y ? [[X(0), t.p.y], [X(base), t.y]]
            : [[X(0), t.p.y], [X(start + t.track * step), t.p.y], [X(start + t.track * step), t.y], [X(base), t.y]];
          const near = hub.pins.filter(p => p.key === t.p.key && p.dir === dir && Math.abs(p.y - t.p.y) <= 12).map(p => pinId(hub, p));
          addLink(t.p.key, near.concat(t.b.ids), { pin: pinId(hub, t.p), pts: path });
          for (const q of t.b.parts) {
            const u = q.u;
            u.orient = q.orient; u.mirror = q.mirror;
            applySymbol(u);
            u.x = s > 0 ? edge + base + q.x : edge - base - q.x - q.w;
            u.y = t.y + q.y;
            box.units.push(u);
          }
          grow(Math.min(X(base), X(base + t.b.w)), t.y - t.b.up, Math.max(X(base), X(base + t.b.w)), t.y + t.b.down);
        }
      }
      boxes.push(box);
    }

    // the rest: its separate circuits, each as place() draws it
    let rest = units.filter(u => !claimed.has(u));
    // parts only between a supply and ground (decoupling, supply sources): a block of rows for each supply
    const bySupply = new Map();
    for (const u of rest) {
      if (!isSat(u) || u.pins.some(p => !rails.has(p.key))) continue;
      const k = (u.pins.find(p => rails.get(p.key) !== 'gnd') || u.pins[0]).key;
      if (!bySupply.has(k)) bySupply.set(k, []);
      bySupply.get(k).push(u);
    }
    for (const [k, list] of bySupply) {
      const upper = rails.get(k) !== 'neg', cols = Math.max(4, Math.ceil(Math.sqrt(list.length * 1.6))), b = { units: list, x0: 0, y0: 0, x1: 0, y1: 0 };
      list.sort((a, c) => (isSource(c) ? 1 : 0) - (isSource(a) ? 1 : 0));
      let x = 0;
      list.forEach((u, i) => {
        u.orient = 'v'; u.mirror = (pkey(u.d.pins[0]) === k) !== upper; // the supply's pin up (a negative one: down)
        applySymbol(u);
        if (i % cols === 0) x = 0;
        u.x = x; u.y = 6 + 18 * Math.floor(i / cols);
        x += 4 + Math.max(u.labelW, 6) + 1;
        b.x1 = Math.max(b.x1, x); b.y1 = Math.max(b.y1, u.y + 12);
      });
      boxes.push(b);
      const s = new Set(list);
      rest = rest.filter(u => !s.has(u));
    }
    const moveLinks = new Map(); // unit id -> how far it moved, for the strips' wires
    if (rest.length) {
      const rb = place(rest, rails, v);
      units.stackLinks = rest.stackLinks;
      for (const us of rb.comps) {
        const b = { units: us, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
        for (const u of us) {
          const up = u.pins.some(p => p.dir === 'u' && rails.has(p.key)) ? 5 : 0, dn = u.pins.some(p => p.dir === 'd' && rails.has(p.key)) ? 5 : 0;
          const side = d => Math.max(0, ...u.pins.filter(p => p.dir === d && firm.has(p.key)).map(p => textW(p.net) + 3));
          b.x0 = Math.min(b.x0, u.x - 1 - side('l')); b.y0 = Math.min(b.y0, u.y - Math.max(nameAbove(u) ? 3 : 1, up));
          b.x1 = Math.max(b.x1, u.x + u.w + Math.max(nameAbove(u) ? 1 : u.labelW + 1, side('r'))); b.y1 = Math.max(b.y1, u.y + u.h + Math.max(1, dn));
        }
        boxes.push(b);
      }
    }
    // pack: the biggest first, each at the highest free place (then the leftmost) within a screen-shaped width
    const GAPX = 8, GAPY = 6;
    const wOf = b => b.x1 - b.x0 + GAPX, hOf = b => b.y1 - b.y0 + GAPY;
    const total = boxes.reduce((a, b) => a + wOf(b) * hOf(b), 0);
    const W = Math.max(...boxes.map(wOf), Math.sqrt(total * 1.9));
    boxes.sort((a, b) => (b.units[0].ic ? 1 : 0) - (a.units[0].ic ? 1 : 0) || wOf(b) * hOf(b) - wOf(a) * hOf(a));
    const put = [];
    for (const b of boxes) {
      const w = wOf(b), h = hOf(b);
      let best = null;
      for (const x of new Set([0, ...put.map(q => q.x + q.w)])) {
        if (x + w > W + 0.5) continue;
        for (const y of new Set([0, ...put.map(q => q.y + q.h)])) {
          if (best && (y > best.y || (y === best.y && x >= best.x))) continue;
          if (put.some(q => q.x < x + w && x < q.x + q.w && q.y < y + h && y < q.y + q.h)) continue;
          best = { x, y };
        }
      }
      put.push({ x: best.x, y: best.y, w, h });
      const dx = Math.round(best.x - b.x0), dy = Math.round(best.y - b.y0);
      for (const u of b.units) { u.x += dx; u.y += dy; moveLinks.set(u.id, [dx, dy]); }
    }
    for (const list of links.values()) for (const l of list) {
      if (!l.path) continue;
      const [dx, dy] = moveLinks.get(l.path.pin.slice(0, l.path.pin.lastIndexOf('|')));
      l.path.pts = l.path.pts.map(([x, y]) => [x + dx, y + dy]);
    }
    byNet.links = links;
    return byNet;
  }

  /* ---------------- routing (A* on the grid, right angles only) ---------------- */

  class Heap {
    constructor() { this.f = []; this.s = []; }
    get size() { return this.f.length; }
    push(f, s) {
      const a = this.f, b = this.s;
      let i = a.length;
      a.push(f); b.push(s);
      while (i > 0) { const p = (i - 1) >> 1; if (a[p] <= f) break; a[i] = a[p]; b[i] = b[p]; i = p; }
      a[i] = f; b[i] = s;
    }
    pop() {
      const a = this.f, b = this.s;
      const top = b[0], lf = a.pop(), ls = b.pop();
      const n = a.length;
      if (n) {
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i, mf = lf;
          if (l < n && a[l] < mf) { m = l; mf = a[l]; }
          if (r < n && a[r] < mf) { m = r; mf = a[r]; }
          if (m === i) break;
          a[i] = a[m]; b[i] = b[m]; i = m;
        }
        a[i] = lf; b[i] = ls;
      }
      return top;
    }
  }

  const LABEL_DIST = 40; // grid units: pins of one net further apart than this are joined by net tags (D57)
  const BANK = 6; // more parallel parts than this stay in the drawing's columns instead of one long strip (D71)
  const RUN_STEP = 16; // parts in a row or column at most this far apart (one right after the other) are always wired (D71)
  const SUPPLY_JOIN = 20; // supply pins at most this far from each other share one wire and one symbol (D72)
  const TAG_MIN_SIZE = 150; // ... but only in drawings larger than this (grid units) on their long side
  function routeAll(units, rails, byNet, couplings, links) {
    const M = 10;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const lay = u => u.lab || u.orient; // how the name sits (a rotated part may differ from its automatic orientation)
    for (const u of units) {
      x0 = Math.min(x0, u.x); y0 = Math.min(y0, u.y - 3);
      x1 = Math.max(x1, u.x + u.w + (lay(u) === 'h' ? 0 : u.labelW)); y1 = Math.max(y1, u.y + u.h);
    }
    if (!units.length) { x0 = y0 = 0; x1 = y1 = 1; }
    x0 -= M; y0 -= M; x1 += M; y1 += M;
    const W = x1 - x0 + 1, H = y1 - y0 + 1, N = W * H;
    const cellOf = (x, y) => (y - y0) * W + (x - x0);
    const xy = c => [(c % W) + x0, ((c / W) | 0) + y0];
    const blocked = new Uint8Array(N), soft = new Uint8Array(N);
    const pinNet = new Int32Array(N), nodeNet = new Int32Array(N), hNet = new Int32Array(N), vNet = new Int32Array(N);

    for (const u of units) {
      for (let y = u.y; y <= u.y + u.h; y++) for (let x = u.x; x <= u.x + u.w; x++) blocked[cellOf(x, y)] = 1;
      if (u.port) continue;
      // label area: soft cost so wires prefer to go around the text
      const lo = lay(u);
      let lx0 = lo === 'h' ? u.x : u.x + u.w + 1, lx1 = lo === 'h' ? u.x + u.labelW : u.x + u.w + u.labelW;
      if (lo === 'h' && u.ic) { lx0 = Math.floor(u.x + (u.w - u.labelW) / 2); lx1 = lx0 + u.labelW; } // centred over the box
      let ly0 = lo === 'h' ? u.y - (u.ic ? 2 : 3) : u.y, ly1 = lo === 'h' ? u.y - 1 : u.y + 2;
      const rightYs = u.pins.filter(p => p.dir === 'r').map(p => p.y);
      if (lo !== 'h' && rightYs.some(y => y < 2.6)) { ly0 = u.y + Math.max(...rightYs) + 1; ly1 = ly0 + 2; } // same rule as the drawing
      for (let y = ly0; y <= ly1; y++) for (let x = lx0; x <= lx1; x++) { const c = cellOf(x, y); if (c >= 0 && c < N) soft[c] = Math.max(soft[c], 3); }
    }

    const netKeys = [...byNet.keys()];
    const netId = new Map(netKeys.map((k, i) => [k, i + 1]));
    const pins = [];
    for (const u of units) {
      for (const p of u.pins) {
        if (onBar(u, p)) continue;
        const x = u.x + p.x, y = u.y + p.y, d = DIR_INDEX[p.dir];
        const pc = cellOf(x, y), ec = cellOf(x + DX[d], y + DY[d]);
        const rail = rails.get(p.key) || null;
        const id = rail ? RAIL_ID : netId.get(p.key);
        blocked[pc] = 0;
        pinNet[pc] = id;
        pinNet[ec] = id;
        pins.push({ u, p, x, y, d, pc, ec, rail, key: p.key });
      }
    }

    // Rails: a 2-unit stub and a symbol; nobody else may use those cells.
    const railSyms = [], supplies = []; // supplies: the pins joinSupplies may wire together
    for (const pin of pins) {
      if (!pin.rail) continue;
      const cells = [], supply = pin.rail === 'gnd' ? null : supplies.length;
      for (let k = 0; k <= 3; k++) {
        const cx = pin.x + DX[pin.d] * k, cy = pin.y + DY[pin.d] * k;
        cells.push(cellOf(cx, cy));
        if (k >= 2) { cells.push(cellOf(cx + DY[pin.d], cy + DX[pin.d])); cells.push(cellOf(cx - DY[pin.d], cy - DX[pin.d])); }
      }
      for (const c of cells) if (c >= 0 && c < N && !blocked[c]) nodeNet[c] = RAIL_ID;
      railSyms.push({
        key: pin.key, kind: pin.rail, name: pin.p.net, dir: pin.d,
        x0: pin.x, y0: pin.y, x: pin.x + DX[pin.d] * 2, y: pin.y + DY[pin.d] * 2, devices: pin.u.d ? [pin.u.d.key] : [],
      });
      if (supply != null) supplies.push({ pin, cells, sym: railSyms[railSyms.length - 1] });
    }

    const passable = (n, nd, k) => {
      if (blocked[n]) return false;
      if (pinNet[n] && pinNet[n] !== k) return false;
      if (nodeNet[n] && nodeNet[n] !== k) return false;
      if (nd & 1) { if (vNet[n] && vNet[n] !== k) return false; } else if (hNet[n] && hNet[n] !== k) return false;
      return true;
    };
    const crossing = (n, nd, k) => ((nd & 1) ? hNet[n] && hNet[n] !== k : vNet[n] && vNet[n] !== k);

    function astar(pin, k, tree, tb, plain, may) {
      may = may || passable;
      if (tree.has(pin.ec)) return [pin.pc, pin.ec];
      const S = N * 4;
      const g = new Float32Array(S).fill(Infinity), from = new Int32Array(S).fill(-1), closed = new Uint8Array(S);
      const hd = c => {
        const x = c % W, y = (c / W) | 0;
        return Math.max(0, tb.x0 - x, x - tb.x1) + Math.max(0, tb.y0 - y, y - tb.y1);
      };
      const heap = new Heap();
      const s0 = pin.ec * 4 + pin.d;
      g[s0] = 1;
      heap.push(1 + hd(pin.ec), s0);
      let goal = -1, expanded = 0;
      while (heap.size) {
        const s = heap.pop();
        if (closed[s]) continue;
        closed[s] = 1;
        const cell = s >> 2, dir = s & 3;
        if (tree.has(cell)) { goal = s; break; }
        if (++expanded > 160000) break;
        const cx = cell % W, cy = (cell / W) | 0;
        const lockDir = cell !== pin.ec && crossing(cell, dir, k);
        for (let nd = 0; nd < 4; nd++) {
          if (nd === (dir ^ 2) || (lockDir && nd !== dir)) continue;
          const nx = cx + DX[nd], ny = cy + DY[nd];
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const n = ny * W + nx;
          if (!may(n, nd, k)) continue;
          let cost = 1 + (nd !== dir ? 5 : 0) + (plain ? 0 : soft[n]);
          if (!tree.has(n) && crossing(n, nd, k)) cost += 10;
          const ns = n * 4 + nd, ng = g[s] + cost;
          if (ng >= g[ns]) continue;
          g[ns] = ng;
          from[ns] = s;
          heap.push(ng + hd(n), ns);
        }
      }
      if (goal < 0) return null;
      const cells = [];
      for (let s = goal; s >= 0; s = from[s]) cells.push(s >> 2);
      cells.push(pin.pc);
      return cells.reverse();
    }

    const wires = new Map();
    let length = 0, bends = 0, crossings = 0, fails = 0, tagCount = 0, clashes = 0; // clashes: tags on parts, names or other tags
    const longestPiece = polys => {
      let best = null;
      for (const pts of polys) {
        for (let i = 0; i < pts.length - 1; i++) {
          const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
          const horiz = ay === by;
          const L = Math.abs(bx - ax) + Math.abs(by - ay) + (horiz ? 0.5 : 0);
          if (!best || L > best.L) best = { L, x: (ax + bx) / 2, y: (ay + by) / 2, horiz };
        }
      }
      return best;
    };
    const order = netKeys.slice().sort((a, b) => {
      const A = byNet.get(a), B = byNet.get(b);
      const span = L => { const xs = L.map(o => o.u.x + o.p.x), ys = L.map(o => o.u.y + o.p.y); return Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys); };
      return A.length - B.length || span(A) - span(B) || (a < b ? -1 : 1);
    });

    // Pins of a net far apart are not joined by one long wire: each group of nearby pins is wired on its own and
    // tagged with the net name (like a net label in a drawn schematic). A pin joins the nearest group whose box,
    // with the pin, stays within LABEL_DIST grid units (width + height): groups stay small even when a net's pins
    // are spread evenly over the whole drawing (D57).
    const smallDrawing = Math.max(x1 - x0, y1 - y0) - 2 * M <= TAG_MIN_SIZE; // small drawings keep every wire
    // pins of one net in a line (same x or same y, on the same side of their parts), each the next one's neighbour: no
    // other net's pin in between. Only runs longer than LABEL_DIST matter; shorter ones are grouped by distance anyway.
    const colPins = new Map(), rowPins = new Map();
    for (const p of pins) {
      for (const [m, k] of [[colPins, p.x], [rowPins, p.y]]) { if (!m.has(k)) m.set(k, []); m.get(k).push(p); }
    }
    for (const l of colPins.values()) l.sort((a, b) => a.y - b.y);
    for (const l of rowPins.values()) l.sort((a, b) => a.x - b.x);
    function runsOf(list) {
      const out = [], used = new Set(), key = list[0].key;
      for (const [lines, at, along, dirOk] of [[colPins, 'x', 'y', d => !(d & 1)], [rowPins, 'y', 'x', d => !!(d & 1)]]) {
        for (const v of new Set(list.map(p => p[at]))) {
          let cur = [];
          const close = () => {
            if (cur.length > 2 && cur[cur.length - 1][along] - cur[0][along] > LABEL_DIST) { out.push(cur); cur.forEach(p => used.add(p)); }
            cur = [];
          };
          for (const p of lines.get(v)) {
            if (p.key !== key || p.rail || used.has(p) || !dirOk(p.d)) { close(); continue; }
            const last = cur[cur.length - 1];
            if (last && (p[along] - last[along] > RUN_STEP || p.d !== last.d)) close();
            cur.push(p);
          }
          close();
        }
      }
      return out;
    }
    const linked = list => {
      const out = [], used = new Set();
      for (const l of (links && links.get(list[0].key)) || []) {
        const ids = new Set(l.ids), g = list.filter(p => ids.has(pinId(p.u, p.p)) && !used.has(p));
        if (g.length > 1) { out.push(g); g.forEach(p => used.add(p)); }
      }
      return out;
    };
    function groupsOf(list) {
      if (list.length < 2 || smallDrawing) return [list];
      const xs = list.map(p => p.x), ys = list.map(p => p.y);
      if (Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys) <= LABEL_DIST) return [list];
      // runs first (D71): the same net on parts right under or beside each other (a bank of capacitors) is one
      // straight wire, however many they are. A group with a run may be that much larger than the others.
      const given = linked(list), inGiven = new Set(given.flat()), free = list.filter(p => !inGiven.has(p)); // strips beside ICs (D75)
      const runs = (free.length > 1 ? runsOf(free) : []).sort((a, b) => b.length - a.length), inRun = new Set(runs.concat(given).flat());
      const groups = [];
      const items = given.concat(runs).concat(list.filter(p => !inRun.has(p)).sort((a, b) => a.x - b.x || a.y - b.y).map(p => [p]));
      for (const it of items) {
        const ix = it.map(p => p.x), iy = it.map(p => p.y);
        const p = { x0: Math.min(...ix), x1: Math.max(...ix), y0: Math.min(...iy), y1: Math.max(...iy) };
        const own = p.x1 - p.x0 + p.y1 - p.y0;
        let best = null, bestGrow = Infinity;
        for (const g of groups) {
          const nx0 = Math.min(g.x0, p.x0), nx1 = Math.max(g.x1, p.x1), ny0 = Math.min(g.y0, p.y0), ny1 = Math.max(g.y1, p.y1);
          const size = nx1 - nx0 + ny1 - ny0;
          if (size > LABEL_DIST + Math.max(g.run, own)) continue;
          const grow = size - (g.x1 - g.x0 + g.y1 - g.y0);
          if (grow < bestGrow) { bestGrow = grow; best = g; }
        }
        if (!best) { best = { pins: [], run: own, x0: p.x0, x1: p.x1, y0: p.y0, y1: p.y1 }; groups.push(best); }
        best.pins.push(...it);
        best.run = Math.max(best.run, own);
        best.x0 = Math.min(best.x0, p.x0); best.x1 = Math.max(best.x1, p.x1);
        best.y0 = Math.min(best.y0, p.y0); best.y1 = Math.max(best.y1, p.y1);
      }
      return groups.map(g => g.pins);
    }
    // the cells a net tag covers get a soft cost, so later wires go around it
    // where text and boxes already are, in grid squares: tags and net names look for a place beside them (D62, D71)
    const inked = new Uint8Array(N);
    const squares = (r, fn) => {
      for (let cy = Math.max(y0, Math.floor(r.y0)); cy < Math.min(y1, Math.ceil(r.y1)); cy++) {
        for (let cx = Math.max(x0, Math.floor(r.x0)); cx < Math.min(x1, Math.ceil(r.x1)); cx++) if (fn(cellOf(cx, cy))) return true;
      }
      return false;
    };
    const ink = r => { squares(r, c => { inked[c] = 1; return false; }); };
    for (const u of units) {
      ink({ x0: u.x, y0: u.y, x1: u.x + u.w, y1: u.y + u.h });
      if (u.port) continue;
      const tw = (u.title || '').length * 0.68, sw = (u.sub || '').length * 0.62, wide = Math.max(tw, sw); // the part's name and value, as drawn
      if (lay(u) === 'h') { const m = u.x + u.w / 2; ink({ x0: m - wide / 2, x1: m + wide / 2, y0: u.y - (u.ic ? 1.6 : 2.6), y1: u.y - 0.3 }); } else {
        const ys = u.pins.filter(p => p.dir === 'r').map(p => p.y), top = ys.some(y => y < 2.6) ? Math.max(...ys) + 0.5 : 0.1;
        ink({ x0: u.x + u.w + 0.5, x1: u.x + u.w + 0.5 + wide, y0: u.y + top, y1: u.y + top + (u.sub ? 2.2 : 1.1) });
      }
    }
    const tagRect = (f, name) => {
      const tw = (Math.max(2, name.length) * 6.1 + 8) / G, th = 1.3;
      if (f.dir === 1 || f.dir === 3) return { x0: f.x - tw / 2, x1: f.x + tw / 2, y0: f.dir === 3 ? f.y - th : f.y, y1: f.dir === 3 ? f.y : f.y + th };
      if (f.dir === 0 || f.dir === 2) return { x0: f.dir === 2 ? f.x - tw : f.x, x1: f.dir === 2 ? f.x : f.x + tw, y0: f.y - th / 2, y1: f.y + th / 2 };
      if (f.horiz) return { x0: f.x - tw / 2, x1: f.x + tw / 2, y0: f.y - th - 0.2, y1: f.y - 0.2 };
      return { x0: f.x + 0.3, x1: f.x + 0.3 + tw, y0: f.y - th / 2, y1: f.y + th / 2 };
    };
    const hitsInk = r => squares(r, c => inked[c]);
    // the first free place for a name along the pieces (longest first), from each piece's middle outwards
    // (the first pass also keeps off the wires of other nets)
    const onWires = (r, id) => {
      for (let cy = Math.max(y0, Math.ceil(r.y0)); cy <= Math.min(y1, r.y1); cy++) {
        for (let cx = Math.max(x0, Math.ceil(r.x0)); cx <= Math.min(x1, r.x1); cx++) { const c = cellOf(cx, cy); if ((hNet[c] && hNet[c] !== id) || (vNet[c] && vNet[c] !== id)) return true; }
      }
      return false;
    };
    const freeSpot = (cand, rect, id) => {
      for (const strict of [true, false]) {
        for (const p of cand) {
          for (let k = 0; k <= p.L / 2 - 1; k++) {
            for (const s of k ? [k, -k] : [0]) {
              const f = { x: p.x + (p.horiz ? s : 0), y: p.y + (p.horiz ? 0 : s), horiz: p.horiz };
              const r = rect(f);
              if (!hitsInk(r) && !(strict && onWires(r, id))) return f;
            }
          }
        }
      }
      return null;
    };
    // the name of a given wire (D75): above it, right beside the IC's pin (after the pin's number)
    const pinSpot = (group, rect) => {
      const p = group.find(q => given.has(q));
      if (!p) return null;
      const w = rect({ x: 0, y: 0, horiz: true }), f = { x: p.x + DX[p.d] * (2.4 + (w.x1 - w.x0) / 2), y: p.y, horiz: true };
      return hitsInk(rect(f)) ? null : f;
    };
    const pieces = (polys, minL = 3) => {
      const out = [];
      for (const pts of polys) {
        for (let i = 0; i < pts.length - 1; i++) {
          const [ax, ay] = pts[i], [bx, by] = pts[i + 1], horiz = ay === by;
          const L = Math.abs(bx - ax) + Math.abs(by - ay) + (horiz ? 0.5 : 0);
          if (L >= minL) out.push({ L, x: (ax + bx) / 2, y: (ay + by) / 2, horiz });
        }
      }
      return out.sort((a, b) => b.L - a.L);
    };
    const tagRoom = (x, y, name, dir, along) => {
      const tw = Math.ceil(name.length * 0.62 + 1.2), half = Math.ceil(tw / 2);
      const upright = false; // tags lie flat (upright ones were tried and dropped, D62)
      const xa = upright ? x - 1 : dir === 2 ? x - tw : dir === 0 ? x : x - half, xb = upright ? x + 1 : dir === 2 ? x : dir === 0 ? x + tw : x + half;
      const ya = upright ? (dir === 3 ? y - tw : y) : dir === 3 ? y - 2 : dir === 1 ? y : y - 1;
      const yb = upright ? (dir === 3 ? y : y + tw) : dir === 3 ? y : dir === 1 ? y + 2 : y + 1;
      for (let cy = ya; cy <= yb; cy++) for (let cx = xa; cx <= xb; cx++) {
        if (cx < x0 || cy < y0 || cx > x1 || cy > y1) continue;
        const c = cellOf(cx, cy);
        soft[c] = Math.max(soft[c], 4);
      }
    };

    // a single pin's stub for its tag: 2 cells, or 1 when the second would land on another net's pin exit (it would
    // wall that pin in) (D62)
    const stubEnd = (p, k) => {
      const c2 = cellOf(p.x + DX[p.d] * 2, p.y + DY[p.d] * 2);
      const taken = c2 < 0 || c2 >= N || blocked[c2] || (pinNet[c2] && pinNet[c2] !== k) || (nodeNet[c2] && nodeNet[c2] !== k);
      return taken ? p.ec : c2;
    };
    // groups first, and the tags at single pins' stubs before any wire (their places are fixed; wires and the tags
    // that can move then keep clear of them) (D62)
    const groupsBy = new Map();
    for (const key of order) {
      const netPins = pins.filter(p => p.key === key && !p.rail);
      const groups = netPins.length ? groupsOf(netPins) : [];
      groupsBy.set(key, groups);
      if (groups.length < 2) continue;
      const name = byNet.get(key)[0].p.net;
      for (const g of groups) {
        if (g.length !== 1) continue;
        const p = g[0], [ex, ey] = xy(stubEnd(p, netId.get(key)));
        const tr = tagRect({ x: ex, y: ey, dir: p.d }, name);
        if (hitsInk(tr)) clashes++;
        ink(tr);
        tagRoom(ex, ey, name, p.d, true);
      }
    }

    // the wires from IC pins to their strips are given (a fan without crossings): their squares are taken first (D75)
    const given = new Map(); // the pin -> the squares of its wire
    for (const [key, list] of links || []) {
      const k = netId.get(key);
      for (const l of list) {
        if (!l.path || !k) continue;
        const pin = pins.find(p => p.key === key && pinId(p.u, p.p) === l.path.pin);
        if (!pin || pin.x !== l.path.pts[0][0] || pin.y !== l.path.pts[0][1]) continue;
        const cells = [pin.pc];
        let ok = true;
        for (let i = 1; i < l.path.pts.length; i++) {
          const [ax, ay] = l.path.pts[i - 1], [bx, by] = l.path.pts[i], sx = Math.sign(bx - ax), sy = Math.sign(by - ay);
          for (let x = ax, y = ay; x !== bx || y !== by;) {
            x += sx; y += sy;
            const c = cellOf(x, y);
            if (!passable(c, sy ? 1 : 0, k) || crossing(c, sy ? 1 : 0, k)) ok = false;
            cells.push(c);
          }
        }
        if (!ok || cells[1] !== pin.ec) continue;
        for (let i = 0; i < cells.length - 1; i++) {
          const a = cells[i], b = cells[i + 1], horiz = Math.abs(b - a) === 1;
          if (horiz) { hNet[a] = k; hNet[b] = k; } else { vNet[a] = k; vNet[b] = k; }
          if (i && (Math.abs(a - cells[i - 1]) === 1) !== horiz) nodeNet[a] = k;
        }
        given.set(pin, cells);
      }
    }

    for (const key of order) {
      const k = netId.get(key);
      const netPins = pins.filter(p => p.key === key && !p.rail);
      const wire = { key, name: byNet.get(key)[0].p.net, polys: [], dots: [], dangling: [], failed: [], deg: new Map(), flags: [] };
      wires.set(key, wire);
      if (!netPins.length) continue;
      const groups = groupsBy.get(key);
      let tagged = groups.length > 1;
      const bump = c => wire.deg.set(c, (wire.deg.get(c) || 0) + 1);
      for (const group of groups) {
      const tree = new Set();
      const tb = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
      const grow = c => { tree.add(c); const x = c % W, y = (c / W) | 0; tb.x0 = Math.min(tb.x0, x); tb.x1 = Math.max(tb.x1, x); tb.y0 = Math.min(tb.y0, y); tb.y1 = Math.max(tb.y1, y); };
      const polyFrom = wire.polys.length;
      const commit = cells => {
        const pts = [xy(cells[0])];
        for (let i = 0; i < cells.length - 1; i++) {
          const a = cells[i], b = cells[i + 1];
          const horiz = Math.abs(b - a) === 1;
          if (horiz) { hNet[a] = k; hNet[b] = k; } else { vNet[a] = k; vNet[b] = k; }
          bump(a); bump(b);
          if (i > 0) {
            const prevH = Math.abs(cells[i] - cells[i - 1]) === 1;
            if (prevH !== horiz) { nodeNet[a] = k; pts.push(xy(a)); bends++; }
            else if (horiz ? vNet[a] && vNet[a] !== k : hNet[a] && hNet[a] !== k) crossings++;
          }
          grow(a);
        }
        const last = cells[cells.length - 1];
        grow(last);
        nodeNet[cells[0]] = k;
        nodeNet[last] = k;
        pts.push(xy(last));
        wire.polys.push(pts);
        length += cells.length - 1;
      };
      const first = group.find(p => given.has(p)) || group.reduce((a, b) => (b.x < a.x || (b.x === a.x && b.y < a.y) ? b : a));
      bump(first.pc);
      if (group.length === 1) {
        const e2 = tagged ? stubEnd(first, k) : cellOf(first.x + DX[first.d] * 2, first.y + DY[first.d] * 2);
        commit(e2 === first.ec ? [first.pc, first.ec] : [first.pc, first.ec, e2]);
        const [ex, ey] = xy(e2);
        if (tagged) wire.flags.push({ x: ex, y: ey, dir: first.d }); // its room was taken before routing
        else wire.dangling.push([ex, ey]);
        continue;
      }
      commit(given.get(first) || [first.pc, first.ec]);
      const rest = group.filter(p => p !== first);
      const failedFrom = wire.failed.length;
      while (rest.length) {
        let bi = 0, bd = Infinity;
        rest.forEach((p, i) => {
          const x = p.pc % W, y = (p.pc / W) | 0;
          const dd = Math.max(0, tb.x0 - x, x - tb.x1) + Math.max(0, tb.y0 - y, y - tb.y1);
          if (dd < bd) { bd = dd; bi = i; }
        });
        const pin = rest.splice(bi, 1)[0];
        bump(pin.pc);
        // the soft costs (labels, tags) make the search longer; when it gives up, a plain search still finds a way
        const cells = astar(pin, k, tree, tb) || astar(pin, k, tree, tb, true);
        if (cells) commit(cells);
        else if (!smallDrawing) {
          // no way through (walled in by other wires): in a big drawing the pin gets the net's tag instead (D62)
          const e2 = stubEnd(pin, k);
          commit(e2 === pin.ec ? [pin.pc, pin.ec] : [pin.pc, pin.ec, e2]);
          const [ex, ey] = xy(e2), f = { x: ex, y: ey, dir: pin.d };
          wire.flags.push(f);
          ink(tagRect(f, wire.name));
          tagRoom(ex, ey, wire.name, pin.d, true);
          tagged = true;
        } else { fails++; wire.failed.push({ x: pin.x, y: pin.y, d: pin.d }); }
      }
      if (wire.failed.length > failedFrom) wire.failed.push({ x: first.x, y: first.y, d: first.d });
      if (tagged) {
        // this group's tag: on the longest piece where it covers no other tag, else on the longest, else beside its first pin
        // (a short wire still beats a tag across the pin: it sits beside the wire, not on it)
        let cand = pieces(wire.polys.slice(polyFrom));
        if (!cand.length) cand = pieces(wire.polys.slice(polyFrom), 1);
        const free = pinSpot(group, p => tagRect(p, wire.name)) || freeSpot(cand, p => tagRect(p, wire.name), k), b = free || cand[0];
        if (!free) clashes++;
        let f;
        if (b) { f = { x: b.x, y: b.y, horiz: b.horiz }; tagRoom(Math.round(b.x), Math.round(b.y), wire.name, b.horiz ? 3 : 0); }
        else { const [ex, ey] = xy(first.ec); f = { x: ex, y: ey, dir: first.d }; tagRoom(ex, ey, wire.name, first.d, true); }
        wire.flags.push(f);
        ink(tagRect(f, wire.name));
      }
      }
      for (const [c, n] of wire.deg) if (n >= 3) wire.dots.push(xy(c));
      // net name on the longest piece (horizontal pieces win ties); a tagged net shows its name on the tags
      const best = tagged ? null : longestPiece(wire.polys);
      wire.label = best && best.L >= 3 ? best : null;
      if (tagged) tagCount++;
    }
    // the net names last, when all wires are there: where they are not under a box, on another name (D71) or across a wire
    for (const key of order) {
      const wire = wires.get(key);
      if (!wire.label) continue;
      const lw = wire.name.length * 0.62;
      const rect = f => (f.horiz ? { x0: f.x - lw / 2, x1: f.x + lw / 2, y0: f.y - 1.2, y1: f.y - 0.1 } : { x0: f.x + 0.4, x1: f.x + 0.4 + lw, y0: f.y - 0.5, y1: f.y + 0.5 });
      const f = pinSpot(groupsBy.get(key).flat(), rect) || freeSpot(pieces(wire.polys), rect, netId.get(key));
      if (f) wire.label = Object.assign({ L: wire.label.L }, f);
      ink(rect(wire.label));
    }

    // Supply pins close to each other share one wire and one symbol (D72). Done last and only for the layout that is
    // used: a join may take free space only, so it crosses no wire, name or part, and moves nothing.
    function joinSupplies() {
      const nameOf = new Map(), owners = new Map(); // cell -> the symbols whose name / whose stub and bar are there
      const put = (m, c, s) => { if (!m.has(c)) m.set(c, new Set()); m.get(c).add(s); };
      for (const s of railSyms) {
        if (s.kind === 'gnd' && s.name === '0') continue;
        const tw = s.name.length * 0.61, cx = s.x + DX[s.dir] * 1.2, cy = s.y + DY[s.dir] * 1.2;
        const x = DX[s.dir] > 0 ? cx : DX[s.dir] < 0 ? cx - tw : cx - tw / 2;
        const y = DY[s.dir] > 0 ? cy - 0.2 : DY[s.dir] < 0 ? cy - 0.8 : cy - 0.5;
        squares({ x0: x, x1: x + tw, y0: y, y1: y + 1 }, c => { put(nameOf, c, s); return false; });
      }
      for (const s of supplies) for (const c of s.cells) put(owners, c, s.sym);
      const only = (set, ok) => { if (set) for (const s of set) if (!ok(s)) return false; return true; };
      const byKey = new Map();
      for (const s of supplies) { if (!byKey.has(s.pin.key)) byKey.set(s.pin.key, []); byKey.get(s.pin.key).push(s); }
      const gone = new Set();
      let k = netKeys.length;
      for (const list of byKey.values()) {
        k++;
        // the symbol that stays: one pointing the usual way (a supply up, a negative one down), then the topmost, leftmost
        const usual = s => (s.pin.d === (s.pin.rail === 'neg' ? 1 : 3) ? 0 : 1);
        const left = new Set(list.slice().sort((a, b) => usual(a) - usual(b) || a.pin.y - b.pin.y || a.pin.x - b.pin.x));
        while (left.size > 1) {
          const root = left.values().next().value;
          left.delete(root);
          const tree = new Set([root.pin.ec]), polys = [], deg = new Map([[root.pin.ec, 2]]), tried = new Set();
          for (;;) {
            let next = null, nd = SUPPLY_JOIN + 1, at = 0;
            for (const s of left) {
              if (tried.has(s)) continue;
              for (const c of tree) {
                const [cx, cy] = xy(c), dd = Math.abs(cx - s.pin.x) + Math.abs(cy - s.pin.y);
                if (dd < nd) { nd = dd; next = s; at = c; }
              }
            }
            if (!next) break;
            tried.add(next);
            const [ax, ay] = xy(at), p = next.pin, own = s => s === next.sym;
            const win = { x0: Math.min(ax, p.x) - 4, x1: Math.max(ax, p.x) + 4, y0: Math.min(ay, p.y) - 4, y1: Math.max(ay, p.y) + 4 };
            const may = (n, dir) => {
              if (tree.has(n)) return true;
              const [x, y] = xy(n);
              if (x < win.x0 || x > win.x1 || y < win.y0 || y > win.y1) return false;
              if (blocked[n] || inked[n] || hNet[n] || vNet[n]) return false;
              if (pinNet[n] && n !== p.ec && !(owners.has(n) && owners.get(n).has(next.sym))) return false;
              if (nodeNet[n] && nodeNet[n] !== RAIL_ID) return false;
              if (nodeNet[n] === RAIL_ID && !owners.has(n)) return false; // a ground symbol
              return only(owners.get(n), own) && only(nameOf.get(n), own);
            };
            const cells = astar(p, k, tree, { x0: ax - x0, x1: ax - x0, y0: ay - y0, y1: ay - y0 }, true, may);
            let turns = 0;
            for (let i = 2; cells && i < cells.length; i++) if (cells[i] - cells[i - 1] !== cells[i - 1] - cells[i - 2]) turns++;
            if (!cells || turns > 3) continue; // a wire winding around other parts reads worse than a second symbol
            left.delete(next);
            gone.add(next.sym);
            for (const m of [nameOf, owners]) for (const set of m.values()) set.delete(next.sym);
            for (const c of next.cells) if (nodeNet[c] === RAIL_ID && !owners.get(c).size) nodeNet[c] = 0;
            const pts = [xy(cells[0])];
            for (let i = 0; i < cells.length; i++) {
              const c = cells[i], a = cells[i - 1], b = cells[i + 1];
              deg.set(c, (deg.get(c) || 0) + (a != null ? 1 : 0) + (b != null ? 1 : 0));
              hNet[c] = k; vNet[c] = k; // nothing else may cross here
              if (i) tree.add(c);
              if (i && (b == null || b - c !== c - a)) pts.push(xy(c));
            }
            polys.push(pts);
            root.sym.devices.push(...next.sym.devices);
            tried.clear(); // the wire is longer now: pins that had no way may have one
          }
          if (polys.length) { root.sym.polys = polys; root.sym.dots = [...deg].filter(([, n]) => n >= 3).map(([c]) => xy(c)); }
        }
      }
      for (let i = railSyms.length - 1; i >= 0; i--) if (gone.has(railSyms[i])) railSyms.splice(i, 1);
    }

    // a tag costs a little (the eye has to find the other end), much less than a long wire across the drawing
    const score = length + 5 * bends + 12 * crossings + 400 * fails + 15 * tagCount + 60 * clashes;
    return { wires, rails: railSyms, couplings, length, bends, crossings, fails, tags: tagCount, clashes, score, joinSupplies, bounds: { x0, y0, x1, y1 } };
  }

  /* ---------------- the whole layout ---------------- */

  const BIG_ONE = 150; // drawn parts: above this, only one layout variant is tried (D82)
  const VARIANTS = [
    { stack: true, horiz: true, gap: 10, rowGap: 6 },
    { stack: true, horiz: false, gap: 10, rowGap: 6 },
    { stack: false, horiz: true, gap: 10, rowGap: 6 },
    { stack: true, horiz: true, gap: 14, rowGap: 8 },
    { stack: false, horiz: false, gap: 12, rowGap: 6 },
    { stack: true, horiz: true, gap: 8, rowGap: 4 },
    // room for net tags between the columns: only tried for big drawings (D71)
    { stack: true, horiz: true, gap: 20, rowGap: 8, big: true },
    { stack: true, horiz: true, gap: 28, rowGap: 8, big: true },
    { stack: false, horiz: true, gap: 24, rowGap: 8, big: true },
    { stack: true, horiz: true, gap: 10, rowGap: 6, hubs: true }, // parts around the ICs (D75)
  ];

  function layoutSchematic(c, ir, opts) {
    opts = Object.assign({ splitRails: true }, opts);
    const rails = classifyRails(c, opts.splitRails);
    let best = null;
    // ICs: the parts around them first (D75). In a bigger circuit that is always the better drawing (and the others take
    // seconds there); in a smaller one it has to win: every tag counts, as the eye has to find its other end.
    const look = r => r.score + 40 * [...r.wires.values()].reduce((a, w) => a + w.flags.length, 0);
    const tries = VARIANTS.map((v, vi) => [v, vi]).sort((a, b) => (b[0].hubs ? 1 : 0) - (a[0].hubs ? 1 : 0));
    tries.forEach(([v, vi]) => {
      if (opts.only != null && vi !== opts.only) return; // one given variant (tests)
      if (best && VARIANTS[best.variant].hubs && best.units.length > 60 && !best.fails) return;
      if (v.big && opts.only == null && !(best && best.clashes)) return;
      // each variant takes seconds in a big drawing: there the first one is kept (D82)
      if (best && opts.only == null && best.units.length > BIG_ONE) return;
      const units = makeUnits(c, rails, v, opts);
      const byNet = v.hubs ? placeHubs(units, rails, v) : place(units, rails, v);
      if (!byNet) return;
      const couplings = [];
      for (const d of c.devices) {
        if (d.kind !== 'coupling') continue;
        const ls = d.couples.map(l => units.find(u => u.d && u.d.key === String(l).toLowerCase())).filter(Boolean);
        if (ls.length >= 2) couplings.push({ device: d, units: ls });
      }
      const r = routeAll(units, rails, byNet, couplings, byNet.links);
      r.units = units;
      r.variant = vi;
      r.ctx = { rails, links: byNet.links }; // for applyEdits
      // Readability, not only wire length: reward stacked current paths, prefer series parts lying flat.
      const standingSeries = units.filter(u => u.d && u.orient === 'v' && TWO_PIN.has(u.d.kind) && u.d.pins.length === 2 &&
        u.pins.every(p => !rails.has(p.key)) && !u.d.kind.endsWith('source')).length;
      r.score += 25 * standingSeries - 25 * (units.stackLinks || 0);
      if (!best || look(r) < look(best)) best = r;
    });
    if (!best) return null;
    best.joinSupplies();
    delete best.joinSupplies; // it holds the routing grid
    return best;
  }

  /* ---------------- the user's edits (D63) ----------------
   * edits: { [device key or port id]: { x, y, rot (0-3, quarter turns clockwise), flip (left-right), w, h (IC box, before it is turned) } }
   * applied on top of the automatic layout L; only the wiring is done again. Returns a new layout (L is not changed).
   * a: [x, y] is the part's automatic place when it was moved. If that is another one now (the netlist changed, or a
   * newer NetViz lays out differently), the move is kept as a step from the new place, unless the part would then sit on
   * another one: it goes to its automatic place (D75). */
  const editKey = u => (u.d ? u.d.key : u.id);
  // Space held (not while typing): a left drag moves the view, whatever the drag mode (D68)
  let spaceHeld = false;
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const typing = t => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
    const setSpace = on => { spaceHeld = on; document.documentElement.classList.toggle('space-pan', on); };
    window.addEventListener('keydown', e => {
      if (e.code !== 'Space' || typing(e.target) || document.querySelector('.modal-back')) return;
      if (!document.querySelector('svg.schem')) return;
      if (e.target === document.body || (e.target.closest && e.target.closest('svg.schem'))) e.preventDefault();
      setSpace(true);
    });
    window.addEventListener('keyup', e => { if (e.code === 'Space') setSpace(false); });
    window.addEventListener('blur', () => setSpace(false));
  }
  // what a part covers, with its name and value (beside it, or above it when it lies flat), in grid units, plus one
  // step around it as the automatic layout keeps (room for pin stubs, ground and supply symbols)
  const footprint = u => {
    const lw = u.labelW || 0;
    return nameAbove(u)
      ? { x0: u.x - 1, y0: u.y - (lw ? 3 : 1), x1: Math.max(u.x + u.w, u.x + lw) + 1, y1: u.y + u.h + 1 }
      : { x0: u.x - 1, y0: u.y - 1, x1: u.x + u.w + lw + 1, y1: u.y + u.h + 1 };
  };
  // do parts (with their labels and spacing) overlap?
  const overlapsAny = (moving, others, gx, gy) => moving.some(({ u }) => {
    const a = footprint(u);
    return others.some(v => {
      const b = footprint(v);
      return a.x0 + gx < b.x1 && b.x0 < a.x1 + gx && a.y0 + gy < b.y1 && b.y0 < a.y1 + gy;
    });
  });
  function transformUnit(u, rot, flip) {
    u.cw = u.w; u.ch = u.h; u.cpins = u.pins; // the drawing is made in this frame, then turned
    u.rot = rot; u.flip = flip;
    if (!rot && !flip) return;
    let w = u.w, h = u.h;
    const pins = u.pins.map(p => Object.assign({}, p));
    if (flip) for (const p of pins) { p.x = w - p.x; p.dir = { l: 'r', r: 'l' }[p.dir] || p.dir; }
    for (let k = 0; k < rot; k++) { // a quarter turn clockwise: (x, y) -> (h - y, x)
      for (const p of pins) { const x = p.x; p.x = h - p.y; p.y = x; p.dir = { r: 'd', d: 'l', l: 'u', u: 'r' }[p.dir]; }
      [w, h] = [h, w];
    }
    u.w = w; u.h = h; u.pins = pins;
    if (u.d && TWO_PIN.has(u.d.kind) && u.d.pins.length === 2 && rot % 2) u.lab = u.orient === 'h' ? 'v' : 'h';
    if (u.ic) u.lab = rot % 2 ? 'v' : 'h'; // turned by 90 degrees its pins are on top: the name goes beside it
  }
  // the SVG transform from the drawing frame (cw x ch px) to the turned one
  function unitMatrix(u) {
    if (!u.rot && !u.flip) return null;
    const cw = px(u.cw), ch = px(u.ch);
    const map = (x, y) => {
      let w = cw, h = ch;
      if (u.flip) x = w - x;
      for (let k = 0; k < u.rot; k++) { const nx = h - y; y = x; x = nx; [w, h] = [h, w]; }
      return [x, y];
    };
    const [e, f] = map(0, 0), [ax, ay] = map(1, 0), [cx, cy] = map(0, 1);
    return `matrix(${ax - e},${ay - f},${cx - e},${cy - f},${e},${f})`;
  }
  function applyEdits(L, edits) {
    if (!L || !edits || !Object.keys(edits).length) return L;
    const units = L.units.map(u => Object.assign({}, u));
    const shifted = [];
    for (const u of units) {
      const e = edits[editKey(u)];
      if (!e) continue;
      const auto = [u.x, u.y];
      if (u.ic) u.auto = { w: u.w, h: u.h, pins: u.pins }; // the handle starts from it again
      if (u.ic && (e.w || e.h)) Object.assign(u, icFit(u.auto, e.w, e.h));
      transformUnit(u, ((e.rot || 0) % 4 + 4) % 4, !!e.flip);
      if (Number.isFinite(e.x) && Number.isFinite(e.y)) {
        u.x = Math.round(e.x); u.y = Math.round(e.y);
        if (e.a && (e.a[0] !== auto[0] || e.a[1] !== auto[1])) { u.x += auto[0] - e.a[0]; u.y += auto[1] - e.a[1]; shifted.push({ u, auto }); }
      }
    }
    for (const { u, auto } of shifted) if (overlapsAny([{ u }], units.filter(v => v !== u), 0, 0)) { u.x = auto[0]; u.y = auto[1]; }
    // strips beside ICs stay wired as they were, except to parts that were moved or turned
    const still = new Set(units.filter((u, i) => { const o = L.units[i]; return u.x === o.x && u.y === o.y && u.w === o.w && u.h === o.h && !u.rot && !u.flip; }).map(u => u.id));
    const links = L.ctx.links && new Map([...L.ctx.links].map(([k, list]) => [k, list.map(l => ({ path: l.path, ids: l.ids.filter(id => still.has(id.slice(0, id.lastIndexOf('|')))) }))]));
    const rails = L.ctx.rails, byNet = new Map();
    for (const u of units) for (const p of u.pins) {
      if (onBar(u, p)) continue;
      if (rails.has(p.key)) continue;
      if (!byNet.has(p.key)) byNet.set(p.key, []);
      byNet.get(p.key).push({ u, p });
    }
    const couplings = (L.couplings || []).map(k => ({ device: k.device, units: k.units.map(x => units.find(y => y.id === x.id)).filter(Boolean) }))
      .filter(k => k.units.length >= 2);
    const r = routeAll(units, rails, byNet, couplings, links);
    r.joinSupplies();
    delete r.joinSupplies;
    r.units = units;
    r.ctx = L.ctx;
    r.edited = true;
    return r;
  }

  /* ---------------- rendering ---------------- */

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    if (attrs) for (const k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  const px = v => Math.round(v * G * 10) / 10;
  const ROT = [-90, 0, 90, 180]; // symbol drawn pointing down (+y) -> rotate for r, d, l, u

  const EXPORT_CSS = `
    text { font-family: "Segoe UI", system-ui, sans-serif; }
    .s-box { fill: #f7f8fa; stroke: #4b5563; stroke-width: 1.3; }
    .k-subckt .s-box { fill: #f3f0fb; } .s-stack { fill: #fff; stroke: #4b5563; stroke-width: 1.3; }
    .s-port path { fill: #e8effc; stroke: #2f6fde; stroke-width: 1.2; } .s-port text { fill: #2f6fde; font: 600 11px monospace; }
    .s-name { font-weight: 600; font-size: 11px; fill: #1f2328; } .s-val { font: 10px monospace; fill: #6b7280; }
    .s-glyph { font: 600 10px monospace; fill: #9aa1ab; } .s-pin { font: 9px monospace; fill: #6b7280; }
    .s-wire { fill: none; stroke: #1f2328; stroke-width: 1.4; } .s-dot { fill: #1f2328; }
    .s-open { fill: #fff; stroke: #b42318; stroke-width: 1.4; }
    .s-rail path { fill: none; stroke: #1f2328; stroke-width: 1.4; } .s-rail text { font: 10px monospace; fill: #1f2328; }
    .s-net { font: 10px monospace; fill: #2f6fde; } .s-fail { font: 10px monospace; fill: #9a5b00; }
    .s-flag rect { fill: #fff; stroke: #2f6fde; stroke-width: 1; } .s-flag text { font: 10px monospace; fill: #2f6fde; }
    .s-pnum { font: 9px monospace; fill: #6b7280; }
    .s-joinbar { fill: none; stroke: #2b3038; stroke-width: 2.2; stroke-linecap: round; } .s-joindot { fill: #2b3038; }
    .s-badge rect { fill: #e8effc; stroke: #2f6fde; stroke-width: 0.8; } .s-badge text { font: 600 9px monospace; fill: #2f6fde; }
    .s-couple { fill: none; stroke: #6b7280; stroke-dasharray: 4 3; } .s-coupletext { font: 10px monospace; fill: #6b7280; }
    .s-hit { display: none; } .s-symhit { fill: none; stroke: none; }
    .s-sym path { fill: none; stroke: #2b3038; stroke-width: 1.4; stroke-linejoin: round; }
    .s-sym .s-symfill { fill: #2b3038; } .s-sym .s-symbold { stroke-width: 2.8; } .s-sym .s-symdash { stroke-dasharray: 3 3; stroke-width: 1; }`;

  /*
   * o: { circuit, ir, diags, splitRails, view, selected, filter, title,
   *      onSelect(sel), onOpen(subcktKey), onView(view) }
   */
  function mount(container, o) {
    const c = o.circuit;
    const L = o.layout || layoutSchematic(c, o.ir, { splitRails: o.splitRails !== false });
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

    const sensed = new Set(c.devices.flatMap(d => d.refs.nets.map(n => String(n).toLowerCase())));
    const svg = el('svg', { class: 'schem', role: 'img', 'aria-label': 'Schematic of ' + (c.isTop ? 'the top level' : 'subcircuit ' + c.name) });
    container.appendChild(svg);
    el('rect', { class: 'g-bg', x: 0, y: 0, width: '100%', height: '100%' }, svg);
    const vp = el('g', null, svg);
    const gWires = el('g', null, vp), gRails = el('g', null, vp), gUnits = el('g', null, vp), gText = el('g', null, vp);
    const items = []; // {kind: wire|rail|couple|port|unit, el, devs:Set, nets:Set, text:[strings]}
    const item = (kind, e, devs, nets, text) => { items.push({ kind, el: e, devs: new Set(devs), nets: new Set(nets), text: text || [] }); return e; };

    // wires
    const ovWires = new Map(), ovRails = [];
    for (const w of L.wires.values()) {
      const g = item('wire', el('g', { class: 's-item s-wiregrp' + (netSev.get(w.key) ? ' sev-' + netSev.get(w.key) : ''), 'data-net': w.key }, gWires), [], [w.key], [w.name]);
      const t = el('title', null, g);
      t.textContent = 'Net ' + w.name + (w.flags && w.flags.length ? `\nDrawn in ${w.flags.length} places, joined by its name tags. Click to highlight all of them.` : '');
      for (const pts of w.polys) {
        const d = 'M' + pts.map(([x, y]) => `${px(x)},${px(y)}`).join('L');
        el('path', { class: 's-hit', d }, g);
        el('path', { class: 's-wire', d }, g);
      }
      for (const [x, y] of w.dots) el('circle', { class: 's-dot', cx: px(x), cy: px(y), r: 2.6 }, g);
      for (const [x, y] of w.dangling) {
        if (sensed.has(w.key)) {
          // read by V(...) in an expression: a named end, not a mistake
          el('circle', { class: 's-dot', cx: px(x), cy: px(y), r: 2.2 }, g);
          el('text', { class: 's-net', x: px(x) + 5, y: px(y) - 4 }, g).textContent = w.name;
        } else el('circle', { class: 's-open', cx: px(x), cy: px(y), r: 3 }, g);
      }
      let labelEl = null;
      if (w.label) {
        const a = w.label.horiz ? { x: px(w.label.x), y: px(w.label.y) - 4, 'text-anchor': 'middle' } : { x: px(w.label.x) + 4, y: px(w.label.y) + 3.5, 'text-anchor': 'start' };
        labelEl = el('text', Object.assign({ class: 's-net' }, a), g);
        labelEl.textContent = w.name;
      }
      // net tags (D57): the net goes on elsewhere under the same name
      for (const f of w.flags || []) {
        const tw = Math.max(2, w.name.length) * 6.1 + 8, th = 13, fx = px(f.x), fy = px(f.y), r1 = v => Math.round(v * 10) / 10;
        const fg = el('g', { class: 's-flag' }, g);
        let x, y;
        if (f.dir != null) { // at the end of a pin's stub, pointing away from the device
          x = DX[f.dir] < 0 ? fx - tw : DX[f.dir] > 0 ? fx : fx - tw / 2;
          y = DY[f.dir] < 0 ? fy - th : DY[f.dir] > 0 ? fy : fy - th / 2;
        } else if (f.horiz) { x = fx - tw / 2; y = fy - th - 2; } else { x = fx + 3; y = fy - th / 2; }
        el('rect', { x: r1(x), y: r1(y), width: r1(tw), height: th, rx: 3 }, fg);
        el('text', { x: r1(x + tw / 2), y: r1(y + 9.6), 'text-anchor': 'middle' }, fg).textContent = w.name;
      }
      const p0 = w.polys[0] && w.polys[0][Math.min(1, w.polys[0].length - 1)];
      ovWires.set(w.key, { g, label: labelEl, name: w.name, anchor: p0 ? [px(p0[0]), px(p0[1])] : null, extra: null });
      for (const f of w.failed) {
        // could not route: show the net name at the pin instead
        const ex = f.x + DX[f.d] * 1.5, ey = f.y + DY[f.d] * 1.5;
        el('path', { class: 's-wire', d: `M${px(f.x)},${px(f.y)}L${px(ex)},${px(ey)}` }, g);
        el('text', { class: 's-fail', x: px(ex) + (DX[f.d] < 0 ? -3 : 3), y: px(ey) + (DY[f.d] > 0 ? 10 : DY[f.d] < 0 ? -3 : 3.5), 'text-anchor': DX[f.d] < 0 ? 'end' : DX[f.d] > 0 ? 'start' : 'middle' }, g).textContent = w.name;
      }
    }

    // rails
    for (const r of L.rails) {
      const g = item('rail', el('g', { class: 's-item s-rail', 'data-net': r.key }, gRails), r.devices, [r.key], [r.name]);
      el('title', null, g).textContent = (r.kind === 'gnd' ? 'Ground ' : 'Supply ') + r.name;
      el('path', { d: `M${px(r.x0)},${px(r.y0)}L${px(r.x)},${px(r.y)}` }, g);
      for (const pts of r.polys || []) { // neighbouring pins of this supply (D72)
        const d = 'M' + pts.map(([x, y]) => `${px(x)},${px(y)}`).join('L');
        el('path', { class: 's-hit', d }, g);
        el('path', { d }, g);
      }
      for (const [x, y] of r.dots || []) el('circle', { class: 's-dot', cx: px(x), cy: px(y), r: 2.6 }, g);
      const sym = el('g', { transform: `translate(${px(r.x)},${px(r.y)}) rotate(${ROT[r.dir]})` }, g);
      if (r.kind === 'gnd') el('path', { d: 'M-8,0H8M-5,3.5H5M-2,7H2' }, sym);
      else el('path', { d: r.kind === 'pos' ? 'M-7,0H7' : 'M-7,0H7M-7,0L0,5L7,0' }, sym);
      if (r.kind !== 'gnd' || r.name !== '0') {
        const tx = px(r.x) + DX[r.dir] * 12, ty = px(r.y) + DY[r.dir] * 12 + (DY[r.dir] === 0 ? 3.5 : DY[r.dir] > 0 ? 6 : 0);
        const t = el('text', { x: tx, y: ty, 'text-anchor': DX[r.dir] > 0 ? 'start' : DX[r.dir] < 0 ? 'end' : 'middle' }, g);
        t.textContent = r.name;
        if (r.kind !== 'gnd') ovRails.push({ key: r.key, name: r.name, text: t, g });
      }
    }

    // couplings
    for (const k of L.couplings) {
      const [a, b] = k.units;
      const ax = px(a.x + a.w / 2), ay = px(a.y + a.h / 2), bx = px(b.x + b.w / 2), by = px(b.y + b.h / 2);
      const g = item('couple', el('g', { class: 's-item', 'data-dev': k.device.key }, gWires), [k.device.key, a.d.key, b.d.key], [], [k.device.name]);
      el('path', { class: 's-couple', d: `M${ax},${ay}L${bx},${by}` }, g);
      el('text', { class: 's-coupletext', x: (ax + bx) / 2, y: (ay + by) / 2 - 4, 'text-anchor': 'middle' }, g).textContent = `${k.device.name} k=${k.device.valueText || ''}`;
    }

    // devices and ports
    for (const u of L.units) {
      if (u.port) {
        const g = item('port', el('g', { class: 's-item s-port', 'data-net': u.port.key, transform: `translate(${px(u.x)},${px(u.y)})` }, gUnits), [], [u.port.key], [u.port.name]);
        el('title', null, g).textContent = `Pin ${u.port.portIndex + 1} of ${c.name}: ${u.port.name}`;
        const w = px(u.w), h = px(u.h);
        el('path', { d: u.out ? `M0,${h / 2}L8,0H${w}V${h}H8Z` : `M0,0H${w - 8}L${w},${h / 2}L${w - 8},${h}H0Z` }, g);
        el('text', { x: w / 2 + (u.out ? 3 : -3), y: h / 2 + 4, 'text-anchor': 'middle' }, g).textContent = u.port.name;
        continue;
      }
      const d = u.d;
      const nets = u.pins.map(p => p.key);
      const sev = devSev.get(d.key);
      const g = item('unit', el('g', { class: `s-item s-unit k-${d.kind}` + (sev ? ' sev-' + sev : ''), 'data-dev': d.key, transform: `translate(${px(u.x)},${px(u.y)})` }, gUnits),
        d.members || [d.key], nets, [d.name, u.sub, d.model, d.subckt]);
      const isSub = (d.viewOf || d).kind === 'subckt';
      const subInfo = isSub && o.ir.subckts[String(d.subckt).toLowerCase()];
      el('title', null, g).textContent = `${d.name}: ${d.viewOf ? `subcircuit ${d.subckt}, drawn as ${d.polarity || d.kind}` : d.label}` +
        `${!d.viewOf && d.polarity ? ' (' + d.polarity + ')' : ''}\nLine ${d.line}` + (subInfo && subInfo.lib ? ` (from ${subInfo.lib})` : '') +
        (isSub ?(o.ir.subckts[String(d.subckt).toLowerCase()] ? '\nDouble-click to open it' : '\nNot defined in this netlist') : '');
      const w = px(u.w), h = px(u.h);
      const useSym = o.symbols !== false && hasSymbol(d);
      if (useSym) {
        el('rect', { class: 's-symhit', x: 0, y: 0, width: w, height: h }, g);
        const two = TWO_PIN.has(d.kind) && d.pins.length === 2;
        // drawn in the symbol's own frame (W0 x H0), then turned as the user rotated or flipped it (D63)
        const W0 = px(u.cw || u.w), H0 = px(u.ch || u.h);
        const tf = two ? (u.orient === 'h' ? (u.mirror ? 'translate(60,0) rotate(90)' : 'translate(0,40) rotate(-90)') : (u.mirror ? 'translate(40,60) rotate(180)' : null))
          : (u.mirror ? `translate(${W0},0) scale(-1,1)` : null);
        const turned = unitMatrix(u);
        const sg = el('g', { class: 's-sym', transform: tf }, turned ? el('g', { transform: turned }, g) : g);
        const canon = () => (u.cpins || u.pins).map(p => ({ term: p.term, extra: p.extra, x: u.mirror ? W0 - px(p.x) : px(p.x), y: px(p.y) }));
        const paths = BLOCKS.has(d.kind) ? blockPaths(d, W0, H0, canon()) : !two && CTRL4.has(d.kind) ? ctrlPaths(d, W0) : symbolPaths(d);
        if (BLOCKS.has(d.kind)) {
          // extra pins (enable, shutdown, Com...) keep their names; flip-flop pins get D, CLK, Q... inside the box
          const FF_LABEL = { d: 'D', j: 'J', k: 'K', t: 'T', s: 'S', r: 'R', clk: '', en: 'EN', set: 'SET', rst: 'RST', q: 'Q', qb: 'Q̄' };
          for (const p of u.pins) {
            const x = px(p.x), y = px(p.y);
            if (d.kind === 'ff' && !p.extra) {
              const lab = FF_LABEL[p.term] || '';
              if (!lab) continue;
              const a = p.dir === 'l' ? { x: x + 20, y: y + 3.5, 'text-anchor': 'start' } : p.dir === 'r' ? { x: x - 20, y: y + 3.5, 'text-anchor': 'end' }
                : p.dir === 'u' ? { x, y: y + 17, 'text-anchor': 'middle' } : { x, y: y - 10, 'text-anchor': 'middle' };
              el('text', Object.assign({ class: 's-pin s-fflabel' }, a), g).textContent = lab;
              continue;
            }
            if (!p.extra && !/^(vcca|vccb)$/.test(p.term || '')) continue;
            const nm = p.orig || p.name;
            el('text', { class: 's-pin', x: x + (p.term === 'vcca' ? -3 : p.term === 'vccb' ? 3 : 0), y: p.dir === 'u' ? y + 14 : y - 7,
              'text-anchor': p.term === 'vcca' ? 'end' : p.term === 'vccb' ? 'start' : 'middle' }, g).textContent = nm;
          }
        }
        for (const p of paths) el('path', { d: p.d, class: p.fill ? 's-symfill' : p.bold ? 's-symbold' : p.dash ? 's-symdash' : null }, sg);
        if (d.kind === 'bjt' && d.pins.length >= 4) {
          const p = u.pins.find(q => q.i === 3);
          if (p) el('text', { class: 's-pin', x: px(p.x) + (p.dir === 'r' ? -3 : 3), y: px(p.y) - 3, 'text-anchor': p.dir === 'r' ? 'end' : 'start' }, g).textContent = p.name;
        }
      } else {
        if (d.kind === 'subckt') el('rect', { class: 's-stack', x: 4, y: 4, width: w, height: h, rx: 3 }, g);
        el('rect', { class: 's-box', x: 0, y: 0, width: w, height: h, rx: 3 }, g);
        const spot = u.ic && !(u.rot % 2) ? glyphSpot(u.glyph, u.w, u.h, u.pins) : { s: u.glyph, y: u.h / 2 };
        el('text', { class: 's-glyph', x: w / 2, y: px(spot ? spot.y : u.h / 2) + 3.5, 'text-anchor': 'middle' }, g).textContent = spot ? spot.s : '';
      }
      // further pins of a terminal (D64): a short bar along the edge to that terminal's pin
      for (const p of u.pins) {
        if (!p.joined) continue;
        const m = u.pins.find(q => q.term === p.term && !q.joined);
        if (m) el('path', { class: 's-joinbar', d: `M${px(m.x)},${px(m.y)}L${px(p.x)},${px(p.y)}` }, g);
        el('circle', { class: 's-joindot', cx: px(p.x), cy: px(p.y), r: 1.6 }, g);
      }
      if (!useSym) for (const p of u.pins) {
        const x = px(p.x), y = px(p.y);
        const a = p.dir === 'l' ? ['start', x + 3, y + 3.2] : p.dir === 'r' ? ['end', x - 3, y + 3.2] : p.dir === 'u' ? ['middle', x, y + 10] : ['middle', x, y - 3];
        el('text', { class: 's-pin', x: a[1], y: a[2], 'text-anchor': a[0] }, g).textContent = p.name;
        // IC: the pin number outside, above the pin's line (D62)
        if (u.ic) el('text', { class: 's-pnum', x: p.dir === 'l' ? x - 3 : x + 7, y: y - 2.5, 'text-anchor': p.dir === 'l' ? 'end' : 'start' }, g).textContent = pinNumber(p);
      }
      const lo = u.lab || u.orient;
      const lx = lo === 'h' ? w / 2 : w + 5, anchor = lo === 'h' ? 'middle' : 'start';
      let ly1 = lo === 'h' ? (u.ic ? -6 : -16) : 10, ly2 = lo === 'h' ? -5 : 21;
      // an output wire leaving near the top right would run through the name: put the name below the outputs
      const rightYs = u.pins.filter(p => p.dir === 'r').map(p => px(p.y));
      if (lo !== 'h' && rightYs.some(y => y < 26)) { ly1 = Math.max(...rightYs) + 14; ly2 = ly1 + 11; }
      el('text', { class: 's-name', x: lx, y: ly1, 'text-anchor': anchor }, g).textContent = u.title;
      if (u.sub) el('text', { class: 's-val', x: lx, y: ly2, 'text-anchor': anchor }, g).textContent = u.sub;
    }

    /* ----- view ----- */
    const b = L.bounds;
    const content = { x0: px(b.x0 + 6), y0: px(b.y0 + 6), x1: px(b.x1 - 6), y1: px(b.y1 - 6) };
    let view = o.view ? Object.assign({}, o.view) : null;
    const applyView = () => vp.setAttribute('transform', `translate(${Math.round(view.x * 10) / 10},${Math.round(view.y * 10) / 10}) scale(${view.k})`);
    function fitBox(bx, maxK) {
      const W = svg.clientWidth || 600, H = svg.clientHeight || 400, pad = 30;
      const k = Math.min((W - 2 * pad) / Math.max(bx.x1 - bx.x0, 1), (H - 2 * pad) / Math.max(bx.y1 - bx.y0, 1), maxK || 1.6);
      view = { k, x: W / 2 - ((bx.x0 + bx.x1) / 2) * k, y: H / 2 - ((bx.y0 + bx.y1) / 2) * k };
      applyView();
      tellView();
    }
    const fit = () => fitBox(content);
    // the view is remembered with the size it was made for
    function tellView() { if (o.onView) o.onView(Object.assign(view, { W: svg.clientWidth, H: svg.clientHeight })); }
    // when the drawing area changes size (waveform panel opened, resized, netlist hidden) keep the same centre
    const sizeNow = () => ({ W: svg.clientWidth, H: svg.clientHeight });
    let lastSize = null;
    const recentre = s => {
      if (!lastSize || !s.W || !s.H || !lastSize.W || !lastSize.H) return;
      view.x += (s.W - lastSize.W) / 2;
      view.y += (s.H - lastSize.H) / 2;
      applyView();
      if (o.onView) o.onView(Object.assign(view, s));
    };
    if (view) {
      if (view.W && view.H) { lastSize = { W: view.W, H: view.H }; recentre(sizeNow()); }
      applyView();
    } else { view = { x: 0, y: 0, k: 1 }; applyView(); requestAnimationFrame(fit); }
    lastSize = sizeNow();
    new ResizeObserver(() => { const s = sizeNow(); if (!s.W || !s.H) return; recentre(s); lastSize = s; }).observe(svg);

    svg.addEventListener('wheel', e => {
      e.preventDefault();
      const r = svg.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
      const k2 = Math.min(5, Math.max(0.1, view.k * Math.exp(-e.deltaY * 0.0015)));
      view.x = sx - (sx - view.x) * (k2 / view.k);
      view.y = sy - (sy - view.y) * (k2 / view.k);
      view.k = k2;
      applyView();
      tellView();
    }, { passive: false });

    let drag = null, last = { key: null, t: 0 };
    // the part (device or subcircuit pin) under the pointer, if any: { u, el }
    const unitUnder = t => {
      const de = t && t.closest && t.closest('.s-unit[data-dev]');
      if (de) return { u: L.units.find(x => x.d && x.d.key === de.getAttribute('data-dev')), el: de };
      const pe = t && t.closest && t.closest('.s-port[data-net]');
      if (pe) return { u: L.units.find(x => x.port && x.port.key === pe.getAttribute('data-net')), el: pe };
      return null;
    };
    const unitEl = u => (u.port ? gUnits.querySelector(`.s-port[data-net="${CSS.escape(u.port.key)}"]`) : gUnits.querySelector(`.s-unit[data-dev="${CSS.escape(u.d.key)}"]`));
    let picksNow = new Set(o.picks || []);
    // the box, its pins and its names in another size while its corner is dragged; the wires follow when it is dropped
    function showSize(g, u, f) {
      const set = (e, at) => { if (e) for (const k in at) e.setAttribute(k, at[k]); };
      const pins = u.flip ? f.pins.map(p => Object.assign({}, p, { x: f.w - p.x, dir: p.dir === 'l' ? 'r' : 'l' })) : f.pins;
      for (const e of g.querySelectorAll('.s-box, .s-stack')) set(e, { width: px(f.w), height: px(f.h) });
      const names = g.querySelectorAll('.s-pin'), nums = g.querySelectorAll('.s-pnum');
      pins.forEach((p, i) => {
        const x = px(p.x), y = px(p.y), l = p.dir === 'l';
        set(names[i], { x: l ? x + 3 : x - 3, y: y + 3.2 });
        set(nums[i], { x: l ? x - 3 : x + 7, y: y - 2.5 });
      });
      const spot = glyphSpot(u.glyph, f.w, f.h, pins), glyph = g.querySelector('.s-glyph');
      if (glyph) { glyph.textContent = spot ? spot.s : ''; set(glyph, { x: px(f.w) / 2, y: px(spot ? spot.y : 0) + 3.5 }); }
      set(g.querySelector('.s-name'), { x: px(f.w) / 2 });
    }
    const putBack = d => { for (const m of d.moving) if (m.el) { m.el.classList.remove('blocked'); m.el.setAttribute('transform', `translate(${px(m.u.x)},${px(m.u.y)})`); } };
    svg.classList.toggle('box-mode', !!(o.onEdit && o.dragSelect));
    let noMenu = false; // a right-drag that moved the view: no menu when the button comes up
    svg.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); }); // no browser auto-scroll on the wheel button
    svg.addEventListener('pointerdown', e => {
      const hit = o.onEdit ? unitUnder(e.target) : null;
      // the view moves with the wheel button, a right-drag on empty space, or Space+drag, in either drag mode (D68)
      const panButton = e.button === 1 || (e.button === 2 && !(hit && hit.u)) || (e.button === 0 && spaceHeld);
      if (e.button !== 0 && !panButton) return;
      const handle = o.onEdit && e.target.classList && e.target.classList.contains('s-handle') ? handleFor : null;
      // Ctrl or Shift held: a click adds a part to the picked ones, a drag draws a selection box (D67)
      const add = !!o.onEdit && (e.ctrlKey || e.shiftKey || e.metaKey);
      // a plain left drag on empty space: moves the view, or (View ▸ Left-drag selects) draws a selection box
      const mode = panButton ? 'pan' : handle ? 'size' : add ? 'box' : hit && hit.u ? 'unit' : o.onEdit && o.dragSelect ? 'box' : 'pan';
      drag = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false, target: e.target, button: e.button, add,
        mode, hit: handle ? { u: handle } : hit };
      svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      const gx = Math.round(dx / (G * view.k)), gy = Math.round(dy / (G * view.k));
      if (drag.mode === 'box') { // the selection box, in window pixels over the drawing
        const r = svg.getBoundingClientRect();
        if (!drag.rect) drag.rect = el('rect', { class: 's-boxsel' }, svg);
        drag.ex = e.clientX; drag.ey = e.clientY;
        drag.rect.setAttribute('x', Math.min(drag.sx, e.clientX) - r.left);
        drag.rect.setAttribute('y', Math.min(drag.sy, e.clientY) - r.top);
        drag.rect.setAttribute('width', Math.abs(dx));
        drag.rect.setAttribute('height', Math.abs(dy));
        drag.rect.classList.toggle('touch', e.clientX < drag.sx);
        return;
      }
      if (drag.mode === 'unit') { // move the part (or every picked part) on the grid; wires follow when it is dropped (D63)
        const u0 = drag.hit.u;
        if (!drag.moving) {
          const keys = picksNow.has(editKey(u0)) && picksNow.size > 1 ? picksNow : new Set([editKey(u0)]);
          drag.moving = L.units.filter(u => keys.has(editKey(u))).map(u => ({ u, el: unitEl(u) }));
          // parts already that close before the drag (a tightly packed big drawing) do not count against it
          drag.others = L.units.filter(u => !keys.has(editKey(u)) && !overlapsAny(drag.moving, [u], 0, 0));
          svg.classList.add('moving');
        }
        for (const m of drag.moving) if (m.el) m.el.setAttribute('transform', `translate(${px(m.u.x + gx)},${px(m.u.y + gy)})`);
        // red while it would land on another part (D68)
        const bad = overlapsAny(drag.moving, drag.others, gx, gy);
        if (bad !== drag.bad) { drag.bad = bad; for (const m of drag.moving) if (m.el) m.el.classList.toggle('blocked', bad); }
        drag.gx = gx; drag.gy = gy;
        return;
      }
      if (drag.mode === 'size') { // an IC box's corner: wider and taller on the grid
        const u = drag.hit.u, g = unitEl(u), f = icFit(u.auto || u, u.w + gx, u.h + gy);
        if (f.w === drag.w && f.h === drag.h) return;
        drag.w = f.w; drag.h = f.h;
        if (g) showSize(g, u, f);
        if (handleEl) handleEl.setAttribute('transform', `translate(${px(drag.w - u.w)},${px(drag.h - u.h)})`);
        return;
      }
      view.x = drag.vx + dx;
      view.y = drag.vy + dy;
      applyView();
      svg.classList.add('panning');
    });
    const end = e => {
      if (!drag) return;
      const d = drag;
      drag = null;
      svg.classList.remove('panning', 'moving');
      try { svg.releasePointerCapture(e.pointerId); } catch (err) { /* released */ }
      if (d.button === 2 && d.moved) noMenu = true;
      if (d.button !== 0 && !d.moved) return; // a plain right click: its menu; a wheel click: nothing
      if (d.mode === 'box' && d.moved) {
        // dragged to the right: parts wholly inside; to the left: every part the box touches (as in CAD programs)
        if (d.rect) d.rect.remove();
        const r = svg.getBoundingClientRect(), dx = (v) => (v - r.left - view.x) / view.k, dy = (v) => (v - r.top - view.y) / view.k;
        const x0 = dx(Math.min(d.sx, d.ex)), x1 = dx(Math.max(d.sx, d.ex)), y0 = dy(Math.min(d.sy, d.ey)), y1 = dy(Math.max(d.sy, d.ey));
        const touch = d.ex < d.sx;
        const keys = L.units.filter(u => {
          const a = px(u.x), b = px(u.x + u.w), c = px(u.y), f = px(u.y + u.h);
          return touch ? a <= x1 && b >= x0 && c <= y1 && f >= y0 : a >= x0 && b <= x1 && c >= y0 && f <= y1;
        }).map(editKey);
        if (o.onPickBox) o.onPickBox(keys, false, d.add); // a plain box replaces the picked parts, Ctrl/Shift adds to them
        return;
      }
      if (d.mode === 'box' && d.rect) d.rect.remove();
      if (d.moved && d.mode === 'unit' && d.moving && (d.gx || d.gy)) {
        let gx = d.gx, gy = d.gy;
        if (overlapsAny(d.moving, d.others, gx, gy)) { // dropped on another part: the nearest free spot instead (D68)
          let best = null;
          for (let r = 1; r <= 40 && !best; r++) {
            for (let ax = -r; ax <= r; ax++) for (let ay = -r; ay <= r; ay++) {
              if (Math.max(Math.abs(ax), Math.abs(ay)) !== r || overlapsAny(d.moving, d.others, gx + ax, gy + ay)) continue;
              const dist = ax * ax + ay * ay;
              if (!best || dist < best.dist) best = { ax, ay, dist };
            }
          }
          if (best) { gx += best.ax; gy += best.ay; }
        }
        if (!gx && !gy) { putBack(d); return; }
        o.onEdit({ type: 'move', parts: d.moving.map(m => ({ key: editKey(m.u), x: m.u.x + gx, y: m.u.y + gy })) });
        return;
      }
      if (d.moved && d.mode === 'unit' && d.moving) { putBack(d); return; } // dropped where it was
      if (d.moved && d.mode === 'size' && d.w) { o.onEdit({ type: 'size', key: editKey(d.hit.u), w: d.w, h: d.h, x: d.hit.u.x, y: d.hit.u.y }); return; }
      if (d.moved) { if (d.mode === 'pan') tellView(); return; }
      const unit = d.target.closest && d.target.closest('[data-dev]');
      const net = !unit && d.target.closest && d.target.closest('[data-net]');
      if (unit) {
        const key = unit.getAttribute('data-dev');
        const now = Date.now();
        const dbl = last.key === key && now - last.t < 400;
        last = { key, t: now };
        const u = L.units.find(x => x.d && x.d.key === key);
        if (dbl && u && (u.d.viewOf || u.d).kind === 'subckt' &&o.ir.subckts[String(u.d.subckt).toLowerCase()] && o.onOpen) { o.onOpen(String(u.d.subckt).toLowerCase()); return; }
        if (o.onSelect) o.onSelect({ type: 'dev', key, add: e.ctrlKey || e.shiftKey || e.metaKey });
      } else if (d.mode === 'box' && d.hit && d.hit.u && d.hit.u.port && o.onPickBox) {
        o.onPickBox([editKey(d.hit.u)], true); // Ctrl+click a subcircuit pin: picked like a part, to move with the others
      } else if (net) {
        if (o.onSelect) o.onSelect({ type: 'net', key: net.getAttribute('data-net') });
      } else if (o.onSelect) o.onSelect(null);
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    // right-click a part: rotate, flip, back to its automatic place (D63)
    svg.addEventListener('contextmenu', e => {
      if (noMenu) { noMenu = false; e.preventDefault(); return; }
      const hit = o.onEdit && unitUnder(e.target);
      if (!hit || !hit.u) return;
      e.preventDefault();
      // a picked part keeps the group picked: the menu then acts on all of them (D67)
      if (hit.u.d && o.onSelect && !(picksNow.has(editKey(hit.u)) && picksNow.size > 1)) o.onSelect({ type: 'dev', key: hit.u.d.key });
      if (o.onPartMenu) o.onPartMenu(editKey(hit.u), e.clientX, e.clientY, { x: hit.u.x, y: hit.u.y, rot: hit.u.rot || 0, flip: !!hit.u.flip });
    });
    // the resize handle of the selected IC box
    let handleEl = null, handleFor = null;
    function placeHandle(sel) {
      if (handleEl) { handleEl.remove(); handleEl = null; handleFor = null; }
      if (!o.onEdit || !sel || sel.type !== 'dev') return;
      const u = L.units.find(x => x.d && x.d.key === sel.key);
      if (!u || !u.ic || u.rot) return;
      handleFor = u;
      handleEl = el('g', { class: 's-handlewrap' }, gText);
      el('rect', { class: 's-handle', x: px(u.x + u.w) - 5, y: px(u.y + u.h) - 5, width: 10, height: 10, rx: 2 }, handleEl)
        .appendChild(document.createElementNS(NS, 'title')).textContent = 'Drag to make the box larger or smaller';
    }

    /* ----- selection, filter ----- */
    function setSelection(sel, reveal) {
      placeHandle(sel);
      let any = false;
      const onDevs = new Set(), onNets = new Set();
      if (sel && sel.type === 'dev') {
        onDevs.add(sel.key);
        const u = L.units.find(x => x.d && (x.d.key === sel.key || (x.d.members && x.d.members.includes(sel.key))));
        if (u) u.pins.forEach(p => onNets.add(p.key));
      } else if (sel && sel.type === 'net') {
        onNets.add(sel.key);
      }
      const touches = it => [...it.nets].some(k => onNets.has(k));
      for (const it of items) {
        let on = false, primary = false;
        if (sel && sel.type === 'dev') {
          // the device, its wires and ports, and only its own rail symbols
          on = it.devs.has(sel.key) || ((it.kind === 'wire' || it.kind === 'port') && touches(it));
          primary = (it.kind === 'unit' || it.kind === 'couple') && it.el.getAttribute('data-dev') === sel.key;
        } else if (sel && sel.type === 'net') {
          on = it.nets.has(sel.key);
          primary = on && it.kind !== 'unit';
        }
        it.el.classList.toggle('on', on);
        it.el.classList.toggle('sel', primary);
        if (on) any = true;
      }
      svg.classList.toggle('has-sel', !!sel && any);
      if (reveal && sel) {
        const els = items.filter(it => it.el.classList.contains('sel')).map(it => it.el);
        if (els.length) {
          const r = svg.getBoundingClientRect();
          const bb = els.map(e => e.getBoundingClientRect()).reduce((a, q) => ({ l: Math.min(a.l, q.left), t: Math.min(a.t, q.top), r: Math.max(a.r, q.right), b: Math.max(a.b, q.bottom) }), { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity });
          if (bb.l < r.left || bb.t < r.top || bb.r > r.right || bb.b > r.bottom) {
            view.x += r.left + r.width / 2 - (bb.l + bb.r) / 2;
            view.y += r.top + r.height / 2 - (bb.t + bb.b) / 2;
            applyView();
            tellView();
          }
        }
      }
    }
    // several devices picked with Ctrl/Shift+click (to give them a symbol together)
    function setPicks(keys) {
      picksNow = new Set(keys || []);
      for (const u of L.units) { const e = unitEl(u); if (e) e.classList.toggle('picked', picksNow.has(editKey(u))); }
      svg.classList.toggle('has-picks', !!keys && keys.size > 0);
    }
    let matched = [];
    function setFilter(text) {
      const q = String(text || '').trim().toLowerCase();
      matched = [];
      for (const it of items) {
        const m = !!q && it.text.some(s => s && String(s).toLowerCase().includes(q));
        it.el.classList.toggle('match', m);
        if (m) matched.push(it.el);
      }
      svg.classList.toggle('has-filter', !!q);
      return matched.length;
    }
    function zoomToEls(els, pad, maxK) {
      if (!els.length) return;
      const r = svg.getBoundingClientRect();
      const bb = els.map(e => e.getBoundingClientRect()).reduce((a, q) => ({ l: Math.min(a.l, q.left), t: Math.min(a.t, q.top), r: Math.max(a.r, q.right), b: Math.max(a.b, q.bottom) }), { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity });
      const toLocal = (sx, sy) => [(sx - r.left - view.x) / view.k, (sy - r.top - view.y) / view.k];
      const [x0, y0] = toLocal(bb.l, bb.t), [x1, y1] = toLocal(bb.r, bb.b);
      fitBox({ x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad }, maxK);
    }
    function zoomToMatches() { zoomToEls(matched, 20, 2); }
    // Zoom to the selection; for a pin search ({dev, net}) put a ring around that pin of that device.
    let pinMark = null;
    function zoomToSelection(pin) {
      if (pinMark) { pinMark.remove(); pinMark = null; }
      let els = items.filter(it => it.el.classList.contains('sel')).map(it => it.el);
      if (pin) {
        const u = L.units.find(x => x.d && (x.d.key === pin.dev || (x.d.members && x.d.members.includes(pin.dev))));
        const p = u && u.pins.find(q => q.key === pin.net);
        if (p) {
          pinMark = el('circle', { class: 's-pinmark', cx: px(u.x + p.x), cy: px(u.y + p.y), r: 7 }, gText);
          const unitEl = items.find(it => it.kind === 'unit' && it.devs.has(pin.dev));
          if (unitEl) unitEl.el.classList.add('on');
          els = [pinMark].concat(unitEl ? [unitEl.el] : []);
        }
      }
      zoomToEls(els, 60, 1.5);
    }

    /* ----- export ----- */
    function svgText() {
      const pad = 24;
      const x = content.x0 - pad, y = content.y0 - pad - 20, w = content.x1 - content.x0 + 2 * pad, h = content.y1 - content.y0 + 2 * pad + 20;
      const clone = vp.cloneNode(true);
      clone.removeAttribute('transform');
      clone.querySelectorAll('.on,.sel,.match').forEach(n => n.classList.remove('on', 'sel', 'match'));
      clone.querySelectorAll('.s-hit,title').forEach(n => n.remove());
      const title = o.title ? `<text x="${x + pad}" y="${y + 20}" style="font: 600 13px 'Segoe UI', sans-serif; fill: #1f2328">${escapeXml(o.title)}</text>` : '';
      return `<svg xmlns="${NS}" viewBox="${x} ${y} ${w} ${h}" width="${Math.round(w)}" height="${Math.round(h)}">` +
        `<style>${EXPORT_CSS}</style><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#ffffff"/>${title}${new XMLSerializer().serializeToString(clone)}</svg>`;
    }
    function download(name, blob) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }
    function exportSVG(name) { download(name + '.svg', new Blob([svgText()], { type: 'image/svg+xml' })); }
    function exportPNG(name) {
      const text = svgText();
      const img = new Image();
      const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
      img.onload = () => {
        const scale = 2, canvas = document.createElement('canvas');
        canvas.width = img.width * scale;
        canvas.height = img.height * scale;
        const ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        canvas.toBlob(b2 => b2 && download(name + '.png', b2), 'image/png');
      };
      img.src = url;
    }

    /* ----- simulation overlay: map netKey -> {color, text} or null ----- */
    function setOverlay(map) {
      for (const [key, w] of ovWires) {
        const v = map && map.get(key);
        w.g.classList.toggle('ov', !!v);
        if (v) w.g.style.setProperty('--ov', v.color); else w.g.style.removeProperty('--ov');
        if (w.label) w.label.textContent = v ? `${w.name} ${v.text}` : w.name;
        else if (v && w.anchor) {
          if (!w.extra) w.extra = el('text', { class: 's-net s-ovval', x: w.anchor[0] + 4, y: w.anchor[1] - 4 }, w.g);
          w.extra.textContent = v.text;
        } else if (w.extra) { w.extra.remove(); w.extra = null; }
      }
      for (const r of ovRails) {
        const v = map && map.get(r.key);
        r.text.textContent = v ? `${r.name} ${v.text}` : r.name;
      }
    }

    /* ----- transistor region badges: map devKey -> {badge, title} or null ----- */
    let badgeEls = [];
    function setBadges(map) {
      for (const b of badgeEls) b.remove();
      badgeEls = [];
      if (!map) return;
      for (const u of L.units) {
        if (!u.d) continue;
        const b = map.get(u.d.key);
        if (!b) continue;
        const text = b.badge, w = text.length * 6 + 6;
        const g = el('g', { class: 's-badge b-' + b.badge, transform: `translate(${px(u.x + u.w) - w + 4},${px(u.y) - 13})` }, gText);
        el('title', null, g).textContent = b.title || text;
        el('rect', { x: 0, y: 0, width: w, height: 12, rx: 3 }, g);
        el('text', { x: w / 2, y: 9, 'text-anchor': 'middle' }, g).textContent = text;
        badgeEls.push(g);
      }
    }

    setSelection(o.selected || null, false);
    if (o.filter) setFilter(o.filter);
    if (o.overlay) setOverlay(o.overlay);
    if (o.badges) setBadges(o.badges);
    if (o.picks) setPicks(o.picks);
    return { setSelection, setFilter, setOverlay, setBadges, setPicks, zoomToMatches, zoomToSelection, fit, exportSVG, exportPNG, svgText, layout: L };
  }
  const escapeXml = s => String(s).replace(/[<>&"]/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[ch]));

  root.NetVizSchematic = { layoutSchematic, applyEdits, icFit, mount, classifyRails, symbolFor, hasSymbol, symbolPaths };
})(typeof window !== 'undefined' ? window : globalThis);
