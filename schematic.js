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

  // Smart IC box: which side a pin goes on. 1) "* MW:PinRole:" lines in the model, 2) the pin's name, 3) its position.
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

  function symbolFor(d, orient, mirror) {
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
      return { w: 4, h: 6, pins: [P(0, 2, 0, 'u'), P(1, 2, 6, 'd')] };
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
    const nameW = Math.ceil(((len(sides.l) + len(sides.r)) * 6.2 + 22) / G);
    const glyphW = Math.ceil((centerGlyph(d).length * 6.6 + 12) / G);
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

  function applySymbol(u) {
    const s = u.port ? portSymbol(u) : symbolFor(u.d, u.orient, u.mirror);
    u.w = s.w; u.h = s.h; u.pins = s.pins;
    if (u.port) { u.labelW = 0; return; }
    u.title = u.d.name;
    u.sub = trunc(u.d.kind === 'subckt' ? '' : subLabel(u.d), 18);
    u.glyph = centerGlyph(u.d);
    u.labelW = Math.ceil(Math.max(u.title.length * 7.4, u.sub.length * 6.4) / G) + 1;
  }

  /* ---------------- placement ---------------- */

  // A subcircuit instance that is really one transistor or diode (parser: d.asDevice) is laid out and drawn as that
  // device. It stays a closed block: double-click still opens the subcircuit (D13).
  function asDeviceView(d) {
    const a = d.asDevice;
    const pins = a.order.map((pi, k) => Object.assign({}, d.pins[pi], { name: a.names[k], orig: d.pins[pi].name, term: (a.terms ? a.terms[k] : a.names[k]).toLowerCase() }));
    for (const pi of a.extras || []) pins.push(Object.assign({}, d.pins[pi], { extra: true }));
    const en = pins.find(p => p.term === 'en');
    return Object.assign(Object.create(d), {
      kind: a.kind, polarity: a.polarity, gate: a.gate, variant: a.variant || null, model: d.kind === 'subckt' ? d.subckt : d.model, pins, viewOf: d, view: a,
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

  function place(units, rails, v) {
    const byNet = new Map();
    for (const u of units) {
      for (const p of u.pins) {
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
      s.padTop = s.units[0].pins.some(p => p.dir === 'u' && rails.has(p.key)) ? 5 : 0;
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
      const nCols = Math.max(...comp.map(s => s.col)) + 1;
      const cols = Array.from({ length: nCols }, () => []);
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
      // x: column widths plus room for the labels to the right of each box
      let x = 0;
      const colX = [];
      for (let ci = 0; ci < nCols; ci++) {
        const list = cols[ci];
        const w = Math.max(4, ...list.map(s => s.w));
        const lab = Math.max(0, ...list.flatMap(s => s.units.map(u => (u.orient === 'h' ? 0 : u.labelW))));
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
          let prev = -Infinity;
          for (const s of list) {
            s.y = Math.round(Math.max(s.want, prev + s.padTop));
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
      let minY = Infinity, maxY = -Infinity, maxX = 0;
      for (const s of comp) { minY = Math.min(minY, s.y - s.padTop); maxY = Math.max(maxY, s.y + s.h + s.padBot); }
      for (const s of comp) for (const u of s.units) maxX = Math.max(maxX, u.x + u.w + (u.orient === 'h' ? 0 : u.labelW));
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
    const rectOf = u => ({ x0: u.x - 1, y0: u.y - (u.orient === 'h' ? 3 : 1), x1: u.x + u.w + (u.orient === 'h' ? 0 : u.labelW) + 1, y1: u.y + u.h + 1 });
    const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const first = list[0];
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
    for (const list of groups.values()) if (list.length >= 2) { movable.push(list); list.forEach(u => inGroup.add(u)); }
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

  function routeAll(units, rails, byNet, couplings) {
    const M = 10;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const u of units) {
      x0 = Math.min(x0, u.x); y0 = Math.min(y0, u.y - 3);
      x1 = Math.max(x1, u.x + u.w + (u.orient === 'h' ? 0 : u.labelW)); y1 = Math.max(y1, u.y + u.h);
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
      const lx0 = u.orient === 'h' ? u.x : u.x + u.w + 1, lx1 = u.orient === 'h' ? u.x + u.labelW : u.x + u.w + u.labelW;
      let ly0 = u.orient === 'h' ? u.y - 3 : u.y, ly1 = u.orient === 'h' ? u.y - 1 : u.y + 2;
      const rightYs = u.pins.filter(p => p.dir === 'r').map(p => p.y);
      if (u.orient !== 'h' && rightYs.some(y => y < 2.6)) { ly0 = u.y + Math.max(...rightYs) + 1; ly1 = ly0 + 2; } // same rule as the drawing
      for (let y = ly0; y <= ly1; y++) for (let x = lx0; x <= lx1; x++) { const c = cellOf(x, y); if (c >= 0 && c < N) soft[c] = Math.max(soft[c], 3); }
    }

    const netKeys = [...byNet.keys()];
    const netId = new Map(netKeys.map((k, i) => [k, i + 1]));
    const pins = [];
    for (const u of units) {
      for (const p of u.pins) {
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
    const railSyms = [];
    for (const pin of pins) {
      if (!pin.rail) continue;
      const cells = [];
      for (let k = 0; k <= 3; k++) {
        const cx = pin.x + DX[pin.d] * k, cy = pin.y + DY[pin.d] * k;
        cells.push(cellOf(cx, cy));
        if (k >= 2) { cells.push(cellOf(cx + DY[pin.d], cy + DX[pin.d])); cells.push(cellOf(cx - DY[pin.d], cy - DX[pin.d])); }
      }
      for (const c of cells) if (c >= 0 && c < N && !blocked[c]) nodeNet[c] = RAIL_ID;
      railSyms.push({
        key: pin.key, kind: pin.rail, name: pin.p.net, dir: pin.d,
        x0: pin.x, y0: pin.y, x: pin.x + DX[pin.d] * 2, y: pin.y + DY[pin.d] * 2, device: pin.u.d ? pin.u.d.key : null,
      });
    }

    const passable = (n, nd, k) => {
      if (blocked[n]) return false;
      if (pinNet[n] && pinNet[n] !== k) return false;
      if (nodeNet[n] && nodeNet[n] !== k) return false;
      if (nd & 1) { if (vNet[n] && vNet[n] !== k) return false; } else if (hNet[n] && hNet[n] !== k) return false;
      return true;
    };
    const crossing = (n, nd, k) => ((nd & 1) ? hNet[n] && hNet[n] !== k : vNet[n] && vNet[n] !== k);

    function astar(pin, k, tree, tb) {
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
          if (!passable(n, nd, k)) continue;
          let cost = 1 + (nd !== dir ? 5 : 0) + soft[n];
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
    let length = 0, bends = 0, crossings = 0, fails = 0;
    const order = netKeys.slice().sort((a, b) => {
      const A = byNet.get(a), B = byNet.get(b);
      const span = L => { const xs = L.map(o => o.u.x + o.p.x), ys = L.map(o => o.u.y + o.p.y); return Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys); };
      return A.length - B.length || span(A) - span(B) || (a < b ? -1 : 1);
    });

    for (const key of order) {
      const k = netId.get(key);
      const netPins = pins.filter(p => p.key === key && !p.rail);
      const wire = { key, name: byNet.get(key)[0].p.net, polys: [], dots: [], dangling: [], failed: [], deg: new Map() };
      wires.set(key, wire);
      if (!netPins.length) continue;
      const tree = new Set();
      const tb = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
      const grow = c => { tree.add(c); const x = c % W, y = (c / W) | 0; tb.x0 = Math.min(tb.x0, x); tb.x1 = Math.max(tb.x1, x); tb.y0 = Math.min(tb.y0, y); tb.y1 = Math.max(tb.y1, y); };
      const bump = c => wire.deg.set(c, (wire.deg.get(c) || 0) + 1);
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
      const first = netPins.reduce((a, b) => (b.x < a.x || (b.x === a.x && b.y < a.y) ? b : a));
      bump(first.pc);
      if (netPins.length === 1) {
        const e2 = cellOf(first.x + DX[first.d] * 2, first.y + DY[first.d] * 2);
        commit([first.pc, first.ec, e2]);
        wire.dangling.push(xy(e2));
        continue;
      }
      commit([first.pc, first.ec]);
      const rest = netPins.filter(p => p !== first);
      while (rest.length) {
        let bi = 0, bd = Infinity;
        rest.forEach((p, i) => {
          const x = p.pc % W, y = (p.pc / W) | 0;
          const dd = Math.max(0, tb.x0 - x, x - tb.x1) + Math.max(0, tb.y0 - y, y - tb.y1);
          if (dd < bd) { bd = dd; bi = i; }
        });
        const pin = rest.splice(bi, 1)[0];
        bump(pin.pc);
        const cells = astar(pin, k, tree, tb);
        if (cells) commit(cells);
        else { fails++; wire.failed.push({ x: pin.x, y: pin.y, d: pin.d }); }
      }
      if (wire.failed.length) wire.failed.push({ x: first.x, y: first.y, d: first.d });
      for (const [c, n] of wire.deg) if (n >= 3) wire.dots.push(xy(c));
      // net name on the longest piece (horizontal pieces win ties)
      let best = null;
      for (const pts of wire.polys) {
        for (let i = 0; i < pts.length - 1; i++) {
          const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
          const horiz = ay === by;
          const L = Math.abs(bx - ax) + Math.abs(by - ay) + (horiz ? 0.5 : 0);
          if (!best || L > best.L) best = { L, x: (ax + bx) / 2, y: (ay + by) / 2, horiz };
        }
      }
      wire.label = best && best.L >= 3 ? best : null;
    }

    const score = length + 5 * bends + 12 * crossings + 400 * fails;
    return { wires, rails: railSyms, couplings, length, bends, crossings, fails, score, bounds: { x0, y0, x1, y1 } };
  }

  /* ---------------- the whole layout ---------------- */

  const VARIANTS = [
    { stack: true, horiz: true, gap: 10, rowGap: 6 },
    { stack: true, horiz: false, gap: 10, rowGap: 6 },
    { stack: false, horiz: true, gap: 10, rowGap: 6 },
    { stack: true, horiz: true, gap: 14, rowGap: 8 },
    { stack: false, horiz: false, gap: 12, rowGap: 6 },
    { stack: true, horiz: true, gap: 8, rowGap: 4 },
  ];

  function layoutSchematic(c, ir, opts) {
    opts = Object.assign({ splitRails: true }, opts);
    const rails = classifyRails(c, opts.splitRails);
    let best = null;
    VARIANTS.forEach((v, vi) => {
      const units = makeUnits(c, rails, v, opts);
      const byNet = place(units, rails, v);
      const couplings = [];
      for (const d of c.devices) {
        if (d.kind !== 'coupling') continue;
        const ls = d.couples.map(l => units.find(u => u.d && u.d.key === String(l).toLowerCase())).filter(Boolean);
        if (ls.length >= 2) couplings.push({ device: d, units: ls });
      }
      const r = routeAll(units, rails, byNet, couplings);
      r.units = units;
      r.variant = vi;
      // Readability, not only wire length: reward stacked current paths, prefer series parts lying flat.
      const standingSeries = units.filter(u => u.d && u.orient === 'v' && TWO_PIN.has(u.d.kind) && u.d.pins.length === 2 &&
        u.pins.every(p => !rails.has(p.key)) && !u.d.kind.endsWith('source')).length;
      r.score += 25 * standingSeries - 25 * (units.stackLinks || 0);
      if (!best || r.score < best.score) best = r;
    });
    return best;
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
      t.textContent = 'Net ' + w.name;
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
      const g = item('rail', el('g', { class: 's-item s-rail', 'data-net': r.key }, gRails), r.device ? [r.device] : [], [r.key], [r.name]);
      el('title', null, g).textContent = (r.kind === 'gnd' ? 'Ground ' : 'Supply ') + r.name;
      el('path', { d: `M${px(r.x0)},${px(r.y0)}L${px(r.x)},${px(r.y)}` }, g);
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
        const tf = two ? (u.orient === 'h' ? (u.mirror ? 'translate(60,0) rotate(90)' : 'translate(0,40) rotate(-90)') : null)
          : (u.mirror ? `translate(${w},0) scale(-1,1)` : null);
        const sg = el('g', { class: 's-sym', transform: tf }, g);
        const canon = () => u.pins.map(p => ({ term: p.term, extra: p.extra, x: u.mirror ? w - px(p.x) : px(p.x), y: px(p.y) }));
        const paths = BLOCKS.has(d.kind) ? blockPaths(d, w, h, canon()) : !two && CTRL4.has(d.kind) ? ctrlPaths(d, w) : symbolPaths(d);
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
        el('text', { class: 's-glyph', x: w / 2, y: h / 2 + 3.5, 'text-anchor': 'middle' }, g).textContent = u.glyph;
      }
      if (!useSym) for (const p of u.pins) {
        const x = px(p.x), y = px(p.y);
        const a = p.dir === 'l' ? ['start', x + 3, y + 3.2] : p.dir === 'r' ? ['end', x - 3, y + 3.2] : p.dir === 'u' ? ['middle', x, y + 10] : ['middle', x, y - 3];
        el('text', { class: 's-pin', x: a[1], y: a[2], 'text-anchor': a[0] }, g).textContent = p.name;
      }
      const lx = u.orient === 'h' ? w / 2 : w + 5, anchor = u.orient === 'h' ? 'middle' : 'start';
      let ly1 = u.orient === 'h' ? -16 : 10, ly2 = u.orient === 'h' ? -5 : 21;
      // an output wire leaving near the top right would run through the name: put the name below the outputs
      const rightYs = u.pins.filter(p => p.dir === 'r').map(p => px(p.y));
      if (u.orient !== 'h' && rightYs.some(y => y < 26)) { ly1 = Math.max(...rightYs) + 14; ly2 = ly1 + 11; }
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
    svg.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      drag = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false, target: e.target };
      svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      view.x = drag.vx + dx;
      view.y = drag.vy + dy;
      applyView();
      svg.classList.add('panning');
    });
    const end = e => {
      if (!drag) return;
      const d = drag;
      drag = null;
      svg.classList.remove('panning');
      try { svg.releasePointerCapture(e.pointerId); } catch (err) { /* released */ }
      if (d.moved) { tellView(); return; }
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
      } else if (net) {
        if (o.onSelect) o.onSelect({ type: 'net', key: net.getAttribute('data-net') });
      } else if (o.onSelect) o.onSelect(null);
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);

    /* ----- selection, filter ----- */
    function setSelection(sel, reveal) {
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
      for (const it of items) if (it.kind === 'unit') it.el.classList.toggle('picked', !!keys && keys.has(it.el.getAttribute('data-dev')));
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

  root.NetVizSchematic = { layoutSchematic, mount, classifyRails, symbolFor, hasSymbol, symbolPaths };
})(typeof window !== 'undefined' ? window : globalThis);
