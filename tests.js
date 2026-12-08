/* NetViz tests. Open tests.html in a browser; results also go to window.TEST_RESULTS. */
(function () {
  'use strict';
  const P = window.NetVizParser, L = window.NetVizLint;
  const results = [];
  function test(name, fn) {
    try { fn(); results.push({ name, ok: true }); } catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
  }
  const j = x => JSON.stringify(x);
  function eq(a, b, msg) { if (j(a) !== j(b)) throw new Error(`${msg ? msg + ': ' : ''}expected ${j(b)}, got ${j(a)}`); }
  function near(a, b, msg) { if (a == null || Math.abs(a - b) > Math.abs(b) * 1e-9 + 1e-30) throw new Error(`${msg ? msg + ': ' : ''}expected ${b}, got ${a}`); }
  function ok(c, msg) { if (!c) throw new Error(msg || 'assertion failed'); }

  const sample = id => { const s = window.NETVIZ_SAMPLES.find(x => x.id === id); if (!s) throw new Error('no sample ' + id); return s.text; };
  const run = (text, o) => { const ir = P.parse(text, o); return { ir, d: L.lint(ir) }; };
  const runS = (id, o) => run(sample(id), o);
  const dev = (c, n) => { const d = c.devices.find(x => x.key === n.toLowerCase()); if (!d) throw new Error('no device ' + n); return d; };
  const pins = d => Object.fromEntries(d.pins.map(p => [p.name, p.net.toLowerCase()]));
  let LDO_TEXT = ''; // a generic LTspice-style LDO (set by its lint test, used again by a layout test)
  const serious = d => d.filter(x => x.severity !== 'info');
  const rules = d => [...new Set(d.map(x => x.rule))].sort();
  const netNames = c => Object.keys(c.nets).sort();

  /* ---------- numbers and tokens ---------- */
  test('parseNumber: SPICE suffixes', () => {
    near(P.parseNumber('10k').value, 1e4);
    near(P.parseNumber('1MEG').value, 1e6);
    near(P.parseNumber('1meg').value, 1e6);
    near(P.parseNumber('1M').value, 1e-3, 'M is milli');
    near(P.parseNumber('2.2uF').value, 2.2e-6);
    near(P.parseNumber('1µ').value, 1e-6, 'micro sign');
    near(P.parseNumber('100p').value, 1e-10);
    near(P.parseNumber('1e-3').value, 1e-3);
    near(P.parseNumber('.5').value, 0.5);
    near(P.parseNumber('-3').value, -3);
    near(P.parseNumber('1F').value, 1e-15, 'F is femto');
    near(P.parseNumber('10mOhm').value, 1e-2);
    eq(P.parseNumber('abc'), null);
    eq(P.parseNumber('{x}'), null);
  });
  test('fmtEng', () => {
    eq(P.fmtEng(10000), '10k'); eq(P.fmtEng(1.59e-7), '159n'); eq(P.fmtEng(1e6), '1Meg'); eq(P.fmtEng(0.001), '1m');
  });
  test('tokenizeLine: parentheses, braces, equals', () => {
    eq(P.tokenizeLine('V1 a 0 SIN (0 1 1k)'), ['V1', 'a', '0', 'SIN(0 1 1k)']);
    eq(P.tokenizeLine('R1 a b r = {x * 2}'), ['R1', 'a', 'b', 'r={x * 2}']);
    eq(P.tokenizeLine('.model nch nmos (level=1 vto=0.4)'), ['.model', 'nch', 'nmos(level=1 vto=0.4)']);
  });
  test('stripInlineComment', () => {
    eq(P.stripInlineComment('R1 a b 1k ; note'), 'R1 a b 1k ');
    eq(P.stripInlineComment('R1 a b 1k $ note'), 'R1 a b 1k ');
    eq(P.stripInlineComment('R1 N$1 b 1k'), 'R1 N$1 b 1k');
  });
  test('evalExpr', () => {
    near(P.evalExpr('2*(3+4)'), 14);
    near(P.evalExpr('1k*2'), 2000);
    near(P.evalExpr('sqrt(16)+1'), 5);
    near(P.evalExpr('2**3'), 8);
    near(P.evalExpr('a+1', n => (n === 'a' ? 4 : null)), 5);
    eq(P.evalExpr('b+1', () => null), null);
  });
  test('scanExpr finds params, nets and devices', () => {
    const r = P.scanExpr('V(in)*gain + I(Vsense) + sqrt(time)');
    eq(r.params, ['gain']); eq(r.nets, ['in']); eq(r.devices, ['Vsense']);
  });

  /* ---------- parser, per sample ---------- */
  test('rc_lowpass: devices, nets, values', () => {
    const { ir } = runS('rc_lowpass');
    eq(ir.title, 'RC low-pass filter');
    eq(ir.top.devices.length, 3);
    eq(netNames(ir.top), ['0', 'in', 'out']);
    near(dev(ir.top, 'R1').valueNum, 1000);
    near(dev(ir.top, 'C1').valueNum, 159e-9);
    eq(dev(ir.top, 'V1').waveform, 'SIN');
    eq(dev(ir.top, 'V1').hasAC, true);
    eq(ir.directives.map(d => d.cmd), ['.ac', '.tran']);
  });
  test('cs_amp: parameters resolve, 4-pin MOSFET', () => {
    const { ir } = runS('cs_amp');
    near(dev(ir.top, 'RD').valueNum, 10000);
    eq(pins(dev(ir.top, 'M1')), { D: 'out', G: 'in', S: '0', B: '0' });
    eq(dev(ir.top, 'M1').polarity, 'NMOS');
    eq(dev(ir.top, 'M1').polarityGuessed, false);
    eq(dev(ir.top, 'M1').refs.params.sort(), ['lch', 'wn']);
  });
  test('opamp: subcircuit definition and instance', () => {
    const { ir } = runS('opamp');
    const sub = ir.subckts.opamp;
    eq(sub.ports, ['inp', 'inn', 'out', 'vdd', 'vss']);
    eq(sub.devices.length, 10);
    eq(ir.top.devices.length, 6);
    const x = dev(ir.top, 'X1');
    eq(x.pins.map(p => p.name), ['inp', 'inn', 'out', 'vdd', 'vss']);
    eq(x.pins.map(p => p.net), ['inp', 'out', 'out', 'vdd', 'vss']);
    eq(dev(sub, 'M3').polarity, 'PMOS');
    eq(Object.keys(ir.top.nets).length, 6, 'top level nets do not include subcircuit internals');
  });
  test('bjt_ce: 3-pin BJT with model', () => {
    const { ir } = runS('bjt_ce');
    const q = dev(ir.top, 'Q1');
    eq(pins(q), { C: 'col', B: 'base', E: 'emit' });
    eq(q.model, 'q2n3904');
    eq(q.polarity, 'NPN');
  });
  test('buck: switch and diode pins', () => {
    const { ir } = runS('buck');
    eq(pins(dev(ir.top, 'S1')), { '+': 'vin', '-': 'sw', 'c+': 'gate', 'c-': '0' });
    eq(dev(ir.top, 'S1').model, 'swmod');
    eq(pins(dev(ir.top, 'D1')), { A: '0', K: 'sw' });
  });
  test('lt_opamp: LTspice detected, micro sign, Rser', () => {
    const { ir, d } = runS('lt_opamp');
    eq(ir.dialect, 'ltspice');
    near(dev(ir.top, 'C2').valueNum, 1e-6);
    eq(dev(ir.top, 'C2').params.rser, '10m');
    eq(dev(ir.top, 'XU1').pins.length, 5);
    eq(dev(ir.top, 'XU1').subckt, 'LT1001');
    eq(ir.includes.length, 1);
    ok(d.some(x => x.rule === 'missing-subckt' && x.severity === 'info'), 'missing LT1001 is only info');
  });
  test('nested: subcircuit params and params: keyword', () => {
    const { ir } = runS('nested');
    eq(ir.subckts.inv.ports, ['in', 'out', 'vdd', 'vss']);
    eq(Object.keys(ir.subckts.inv.params).sort(), ['wn', 'wp']);
    eq(dev(ir.subckts.buf2, 'X2').params.wn, '4u');
    eq(dev(ir.subckts.buf2, 'X1').params.wp, '2u');
    eq(dev(ir.subckts.buf2, 'X1').pins.length, 4);
    near(dev(ir.top, 'VDD').valueNum, 3.3);
    eq(dev(ir.top, 'XB').pins.map(p => p.name), ['a', 'y', 'vdd', 'vss']);
  });
  test('controlled: E, G, F, H, B and POLY', () => {
    const { ir } = runS('controlled');
    eq(pins(dev(ir.top, 'E1')), { '+': 'e_out', '-': '0', 'c+': 'in', 'c-': '0' });
    near(dev(ir.top, 'E1').valueNum, 10);
    eq(dev(ir.top, 'E2').pins.length, 6);
    eq(dev(ir.top, 'E2').form, 'poly');
    eq(dev(ir.top, 'F1').control, ['VSENSE']);
    eq(dev(ir.top, 'H1').control, ['VSENSE']);
    const b = dev(ir.top, 'B1');
    eq(b.bkind, 'v');
    eq(b.refs.nets, ['in']);
    eq(b.refs.devices, ['VSENSE']);
  });
  test('transformer: K couples two inductors', () => {
    const { ir } = runS('transformer');
    eq(dev(ir.top, 'K1').couples, ['L1', 'L2']);
    near(dev(ir.top, 'K1').valueNum, 0.99);
    eq(dev(ir.top, 'K1').pins.length, 0);
  });
  test('xspice: bracket syntax', () => {
    const { ir } = runS('xspice');
    eq(ir.dialect, 'ngspice');
    eq(dev(ir.top, 'AAND').pins.map(p => p.net), ['da', 'db', 'dy']);
    eq(dev(ir.top, 'AADC').pins.length, 4);
    eq(dev(ir.top, 'AAND').model, 'and1');
    eq(ir.models.and1.type, 'd_and');
  });
  test('lt_driver: 3-pin VDMOS-style MOSFET and 8-pin A device', () => {
    const { ir } = runS('lt_driver');
    eq(ir.dialect, 'ltspice');
    eq(pins(dev(ir.top, 'M1')), { D: 'n004', G: 'n002', S: '0' });
    eq(dev(ir.top, 'M1').model, 'IRF530');
    const a = dev(ir.top, 'A1');
    eq(a.pins.length, 8);
    eq(a.pins[6].name, 'Out');
    eq(a.pins[6].net, 'N003');
    eq(ir.includes.length, 2);
  });
  test('edge: continuation lines, comments, case, .control, .end', () => {
    const { ir } = runS('edge');
    near(dev(ir.top, 'r1').valueNum, 2200);
    near(dev(ir.top, 'C1').valueNum, 10e-9);
    eq(netNames(ir.top), ['0', 'in', 'mid']);
    eq(ir.top.nets.in.name, 'IN', 'first spelling is kept for display');
    eq(ir.top.devices.length, 3, 'R99 after .end and .control lines are ignored');
    eq(ir.directives.map(d => d.cmd), ['.tran']);
    eq(dev(ir.top, 'r1').line, 4);
    eq(dev(ir.top, 'r1').endLine, 5);
  });
  test('first line title can be turned off', () => {
    const text = 'R1 a b 1k\nC1 b 0 1p';
    eq(P.parse(text, { firstLineTitle: false }).top.devices.length, 2);
    const on = P.parse(text);
    eq(on.top.devices.length, 1);
    ok(on.diagnostics.some(x => x.rule === 'title'), 'warns that line 1 looks like a device');
  });
  test('pasted .subckt without a title line', () => {
    const ir = P.parse('.subckt rdiv a b mid\nR1 a mid 1k\nR2 mid b 1k\n.ends');
    eq(ir.subckts.rdiv.devices.length, 2);
  });
  test('forced dialect', () => {
    eq(P.parse(sample('rc_lowpass'), { dialect: 'ltspice' }).dialect, 'ltspice');
    eq(P.parse(sample('lt_opamp'), { dialect: 'ngspice' }).dialect, 'ngspice');
  });

  /* ---------- lint ---------- */
  ['rc_lowpass', 'cs_amp', 'opamp', 'bjt_ce', 'buck', 'lt_opamp', 'nested', 'controlled', 'transformer', 'xspice', 'lt_driver', 'edge'].forEach(id => {
    test(`lint: ${id} has no errors or warnings`, () => {
      const { d } = runS(id);
      const s = serious(d);
      ok(!s.length, s.map(x => `[${x.rule}] ${x.message}`).join(' | '));
    });
  });
  test('lint: buggy netlist finds every planted bug', () => {
    const { d } = runS('buggy');
    const expected = ['source-loop', 'milli-mega', 'missing-model', 'no-dc-path', 'duplicate-name', 'large-value',
      'pin-count', 'single-connection', 'zero-value', 'unused-subckt', 'unused-param'];
    const got = rules(d);
    for (const r of expected) ok(got.includes(r), `missing rule ${r}; got ${got.join(', ')}`);
    eq(d.filter(x => x.rule === 'no-dc-path').length, 2, 'gate and c');
    ok(d.some(x => x.rule === 'no-dc-path' && /Floating gate/.test(x.message)), 'floating gate wording');
    ok(d.find(x => x.rule === 'source-loop').severity === 'error');
    eq(d.find(x => x.rule === 'single-connection').net, 'dangling');
  });
  test('lint: removing VCM leaves the op-amp input floating', () => {
    const { d } = run(sample('opamp').replace('VCM cm 0 0.9\n', ''));
    ok(d.some(x => x.rule === 'no-dc-path'), rules(d).join(', '));
  });
  test('lint: DC path goes through a subcircuit only where it conducts', () => {
    const text = 'T\n.subckt buf in out\nE1 out 0 in 0 1\n.ends\nX1 a b buf\nC1 a 0 1p\nR1 b 0 1k\n.end';
    const { d } = run(text);
    const nd = d.filter(x => x.rule === 'no-dc-path');
    eq(nd.length, 1);
    eq(nd[0].net, 'a');
  });
  test('lint: ideal inductor across a source is a loop in ngspice, not in LTspice', () => {
    const text = 'T\nV1 a 0 1\nL1 a 0 1u\n.end';
    ok(run(text).d.some(x => x.rule === 'source-loop' && x.severity === 'warning'));
    ok(!run(text, { dialect: 'ltspice' }).d.some(x => x.rule === 'source-loop'));
  });
  test('lint: shorted source and missing ground', () => {
    ok(run('T\nV1 a a 1\nR1 a 0 1k\n.end').d.some(x => x.rule === 'shorted-source'));
    ok(run('T\nV1 a b 1\nR1 a b 1k\n.end').d.some(x => x.rule === 'no-ground'));
  });
  test('lint: F with a missing control source, K with a missing inductor', () => {
    const { d } = run('T\nV1 a 0 1\nR1 a 0 1k\nF1 0 a Vnone 2\nK1 L1 L9 0.9\nL1 a 0 1m\n.end');
    eq(d.filter(x => x.rule === 'missing-ref').length, 2);
  });
  test('lint: LTspice-style LDO, a net read only by V(REF) is not dangling', () => {
    // a generic textbook PNP regulator written for this test (no customer circuit)
    const text = LDO_TEXT = String.raw`* C:\sim\pnp_ldo.asc
* Generic PNP low-dropout regulator with a behavioral error amplifier
V1 IN 0 12
Q1 OUT BASE IN 0 PNP
R1 BASE IN 47k
C1 BASE IN 10p
B1 BASE 0 I=LIMIT(GM*(V(REF)-V(FB)), 0, 5m)
V2 REF 0 1.25
R2 OUT FB 30k
R3 FB 0 10k
C2 OUT 0 10u
R4 OUT 0 50
.model PNP PNP
.lib C:\lib\standard.bjt
.param GM=0.05
.tran 2m startup
.backanno
.end`;
    const { ir, d } = run(text);
    eq(ir.dialect, 'ltspice');
    eq(ir.top.devices.length, 10);
    eq(pins(dev(ir.top, 'Q1')), { C: 'out', B: 'base', E: 'in', S: '0' });
    eq(dev(ir.top, 'Q1').polarity, 'PNP');
    near(dev(ir.top, 'R1').valueNum, 47e3);
    const s = serious(d);
    ok(!s.length, s.map(x => x.message).join(' | '));
  });
  test('lint: undefined parameter', () => {
    const { d } = run('T\nV1 a 0 1\nR1 a 0 {rx}\n.end');
    ok(d.some(x => x.rule === 'missing-param' && x.severity === 'warning'));
  });

  /* ---------- graph model and layout ---------- */
  const G = window.NetVizGraph;
  const count = (arr, f) => arr.filter(f).length;
  test('graph: rc_lowpass model (2-pin nets are direct lines, ground is split)', () => {
    const { ir } = runS('rc_lowpass');
    const m = G.buildModel(ir.top, ir);
    eq(count(m.nodes, n => n.type === 'device'), 3);
    eq(count(m.nodes, n => n.type === 'gnd'), 2);
    eq(count(m.nodes, n => n.type === 'hub'), 0);
    eq(count(m.edges, e => e.kind === 'direct'), 2);
    const e = m.edges.find(x => x.netName === 'in');
    eq([e.pinA, e.pinB], ['+', '1']);
  });
  test('graph: ground as one net when splitting is off', () => {
    const { ir } = runS('rc_lowpass');
    const m = G.buildModel(ir.top, ir, { splitGround: false });
    eq(count(m.nodes, n => n.type === 'gnd'), 0);
    eq(count(m.nodes, n => n.type === 'hub'), 0, 'ground has 2 pins here, so it is a direct line');
  });
  test('graph: hubs for 3+ pins, dangling net is a hub with one wire', () => {
    const { ir } = runS('buggy');
    const m = G.buildModel(ir.top, ir);
    ok(m.nodes.some(n => n.id === 'n:dangling'), 'dangling hub');
    eq(count(m.edges, e => e.b === 'n:dangling'), 1);
    ok(m.nodes.some(n => n.id === 'd:r2#2'), 'duplicate names get separate boxes');
  });
  test('graph: subcircuit inside view has its pins as port nodes', () => {
    const { ir } = runS('opamp');
    const m = G.buildModel(ir.subckts.opamp, ir);
    eq(count(m.nodes, n => n.type === 'port'), 3, 'inp, inn, out; vdd and vss are drawn as supply labels');
    ok(count(m.nodes, n => n.type === 'gnd' && n.supply && n.port && n.net.key === 'vdd') >= 3, 'vdd labels at each device');
    eq(count(m.nodes, n => n.type === 'device'), 10);
    eq(count(G.buildModel(ir.subckts.opamp, ir, { splitGround: false }).nodes, n => n.type === 'port'), 5);
    const top = G.buildModel(ir.top, ir);
    eq(count(top.nodes, n => n.type === 'device'), 6, 'top level shows X1 as one closed box');
  });
  test('graph: coupling K is drawn to its inductors', () => {
    const { ir } = runS('transformer');
    const m = G.buildModel(ir.top, ir);
    eq(count(m.edges, e => e.kind === 'couple'), 2);
  });
  test('graph: layout is the same every time and boxes do not overlap', () => {
    for (const id of ['opamp', 'buggy', 'controlled', 'lt_driver']) {
      const { ir } = runS(id);
      const a = G.buildModel(ir.top, ir), b = G.buildModel(ir.top, ir);
      G.layout(a, null); G.layout(b, null);
      eq(a.nodes.map(n => [Math.round(n.x), Math.round(n.y)]), b.nodes.map(n => [Math.round(n.x), Math.round(n.y)]), id + ' deterministic');
      const boxes = a.nodes.filter(n => n.type === 'device');
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const p = boxes[i], q = boxes[j];
        const overlap = Math.abs(p.x - q.x) < (p.w + q.w) / 2 && Math.abs(p.y - q.y) < (p.h + q.h) / 2;
        ok(!overlap, `${id}: ${p.id} overlaps ${q.id}`);
      }
      ok(a.nodes.every(n => isFinite(n.x) && isFinite(n.y)), id + ' finite positions');
    }
  });
  test('graph: kept positions do not move when nothing is new', () => {
    const { ir } = runS('opamp');
    const a = G.buildModel(ir.top, ir);
    G.layout(a, null);
    const prev = new Map(a.nodes.map(n => [n.id, { x: n.x, y: n.y }]));
    const b = G.buildModel(ir.top, ir);
    G.layout(b, prev);
    eq(b.nodes.map(n => [n.x, n.y]), a.nodes.map(n => [n.x, n.y]));
  });

  /* ---------- schematic ---------- */
  const S = window.NetVizSchematic;
  const unitOf = (L, name) => L.units.find(u => u.d && u.d.key === name.toLowerCase());
  const allSamples = ['rc_lowpass', 'cs_amp', 'opamp', 'bjt_ce', 'buck', 'lt_opamp', 'nested', 'controlled', 'transformer', 'xspice', 'lt_driver', 'buggy', 'edge'];
  test('schematic: every sample routes every wire, boxes do not overlap', () => {
    for (const id of allSamples) {
      const { ir } = runS(id);
      for (const c of [ir.top, ...Object.values(ir.subckts)]) {
        const L = S.layoutSchematic(c, ir);
        eq(L.fails, 0, `${id}/${c.name} unrouted connections`);
        const us = L.units;
        for (let i = 0; i < us.length; i++) for (let j = i + 1; j < us.length; j++) {
          const a = us[i], b = us[j];
          const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
          ok(!overlap, `${id}/${c.name}: ${a.id} overlaps ${b.id}`);
        }
        ok(us.every(u => Number.isInteger(u.x) && Number.isInteger(u.y)), `${id}/${c.name}: on the grid`);
      }
    }
  });
  test('schematic: same netlist gives the same layout', () => {
    const { ir } = runS('opamp');
    const a = S.layoutSchematic(ir.subckts.opamp, ir), b = S.layoutSchematic(ir.subckts.opamp, ir);
    eq(a.units.map(u => [u.id, u.x, u.y]), b.units.map(u => [u.id, u.x, u.y]));
    eq(a.score, b.score);
  });
  test('schematic: ground and supplies are symbols, not wires', () => {
    const { ir } = runS('rc_lowpass');
    const L = S.layoutSchematic(ir.top, ir);
    eq(L.rails.filter(r => r.kind === 'gnd').length, 2);
    ok(!L.wires.has('0'), 'no ground wire');
    const off = S.layoutSchematic(ir.top, ir, { splitRails: false });
    ok(off.wires.has('0') && off.rails.length === 0, 'ground is a wire when symbols are off');
  });
  test('schematic: CE amplifier stacks RC over Q1 over an emitter part', () => {
    const { ir } = runS('bjt_ce');
    const L = S.layoutSchematic(ir.top, ir);
    const rc = unitOf(L, 'RC'), q = unitOf(L, 'Q1');
    eq(rc.x + rc.w / 2, q.x + q.w / 2, 'same column, pins lined up');
    ok(rc.y < q.y, 'RC above Q1');
    const emit = [unitOf(L, 'RE'), unitOf(L, 'CE')].find(u => u.x + u.w / 2 === q.x + q.w / 2);
    ok(emit && emit.y > q.y, 'RE or CE below Q1');
  });
  test('schematic: op-amp puts PMOS loads above their NMOS', () => {
    const { ir } = runS('opamp');
    const L = S.layoutSchematic(ir.subckts.opamp, ir);
    const m3 = unitOf(L, 'M3'), m1 = unitOf(L, 'M1');
    eq(m3.x, m1.x);
    ok(m3.y < m1.y);
    eq(L.units.filter(u => u.port).length, 3, 'inp, inn, out as pins; vdd/vss as supply symbols');
  });
  test('schematic: signal source is left of what it drives', () => {
    const { ir } = runS('rc_lowpass');
    const L = S.layoutSchematic(ir.top, ir);
    ok(unitOf(L, 'V1').x < unitOf(L, 'R1').x && unitOf(L, 'R1').x < unitOf(L, 'C1').x);
  });

  test('schematic: real symbols for R, C, L, D, V, I, MOS, BJT, E; a box for a subcircuit', () => {
    const { ir } = run('T\nV1 a 0 SIN(0 1 1k)\nI1 a 0 1m\nR1 a b 1k\nC1 b 0 1n\nL1 b c 1u\nD1 c 0 dd\nM1 c a 0 0 nmos\nQ1 c a 0 qp\nE1 e 0 a 0 2\nX1 a e sub\n' +
      '.model qp pnp\n.model dd d\n.subckt sub p q\nR1 p q 1\n.ends\n.end');
    const has = n => S.hasSymbol(dev(ir.top, n));
    ok(['V1', 'I1', 'R1', 'C1', 'L1', 'D1', 'M1', 'Q1', 'E1'].every(has), 'symbols');
    ok(!has('X1'), 'X stays a box');
    ok(/q4,-9/.test(S.symbolPaths(dev(ir.top, 'V1')).map(p => p.d).join('')), 'SIN source shows a sine');
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:-9999px;width:600px;height:400px';
    document.body.appendChild(box);
    S.mount(box, { circuit: ir.top, ir, diags: [] });
    eq(box.querySelectorAll('.s-sym').length, 9);
    eq(box.querySelectorAll('.s-box').length, 1);
    box.replaceChildren();
    S.mount(box, { circuit: ir.top, ir, diags: [], symbols: false });
    eq(box.querySelectorAll('.s-sym').length, 0, 'symbols off: all boxes');
    box.remove();
  });

  test('schematic: E, G (4 pins) and S get symbols; 2-pin behavioral E is a diamond', () => {
    const { ir } = run('T\nV1 a 0 1\nE1 o1 0 a 0 2\nG1 o2 0 a 0 1m\nS1 o3 0 a 0 sw\nE2 o4 0 value={V(a)*2}\nR1 o1 0 1\nR2 o2 0 1\nR3 o3 0 1\nR4 o4 0 1\n.model sw sw\n.end');
    ok(['E1', 'G1', 'S1', 'E2'].every(n => S.hasSymbol(dev(ir.top, n))), 'all have symbols');
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:-9999px;width:600px;height:400px';
    document.body.appendChild(box);
    S.mount(box, { circuit: ir.top, ir, diags: [] });
    eq(box.querySelectorAll('.s-box').length, 0, 'no boxes left');
    ok(box.querySelector('.k-vswitch .s-symdash'), 'switch shows its control link');
    box.remove();
  });

  /* ---------- library files ---------- */
  const LIB_MOS = `* vendor file
.subckt PMOS_L0 drain gate source
Lg gate g1 5n
Rg g1 g2 1
M1 drain g2 source source PM
.model PM PMOS(VTO=-2)
Dbody drain source DB
.model DB D
.ends
.subckt BEH_L1 drain gate source
B1 drain source I=V(gate,source)*2
.ends
.subckt UNUSED a b
R1 a b 1
.ends
.subckt ENC d g s
.protect
1234 5678 9abc
.unprotect
.ends
.model Q2X NPN(BF=100)
.model QUNUSED NPN`;
  const LIB_SEC = `.lib tt\n.model nch NMOS(VTO=0.5)\n.endl tt\n.lib ff\n.model nch NMOS(VTO=0.3)\n.endl ff`;
  const NET_LIB = `T\nV1 vdd 0 5\nX1 d g vdd PMOS_L0\nX2 d g 0 BEH_L1\nX3 d g 0 ENC\nR1 d 0 1k\nVg g 0 1\nQ1 d g 0 Q2X\nM1 d g 0 0 nch\n.include C:\\models\\vendor.lib\n.lib "corners.lib" ff\n.end`;
  test('libraries: .include and .lib (with section) are read from added files', () => {
    const { ir, d } = run(NET_LIB, { libs: { 'vendor.lib': LIB_MOS, 'corners.lib': LIB_SEC } });
    eq(ir.includes.map(i => i.file), ['vendor.lib', 'corners.lib']);
    eq(Object.keys(ir.subckts).sort(), ['beh_l1', 'enc', 'pmos_l0'], 'unused library subcircuit left out');
    ok(ir.models.q2x && !ir.models.qunused, 'only used library models kept');
    eq(ir.models.nch.text.includes('0.3'), true, 'section ff, not tt');
    eq(dev(ir.top, 'Q1').polarity, 'NPN');
    eq(ir.subckts.pmos_l0.lib, 'vendor.lib');
    eq(ir.subckts.enc.encrypted, true);
    eq(ir.subckts.pmos_l0.line, 10, 'points at the .include line');
    const serious = d.filter(x => x.severity !== 'info');
    ok(!serious.length, serious.map(x => x.message).join(' | '));
  });
  test('libraries: missing files keep the old hint; the netlist wins over a library', () => {
    const { d } = run(NET_LIB);
    ok(d.some(x => x.rule === 'missing-subckt' && x.severity === 'info' && /not loaded/.test(x.message)));
    const { ir } = run('T\nQ1 c b 0 Q2X\nV1 c 0 1\nV2 b 0 1\n.model Q2X PNP\n.include vendor.lib\n.end', { libs: { 'vendor.lib': LIB_MOS } });
    eq(ir.models.q2x.polarity, 'PNP');
    ok(!ir.models.q2x.lib);
  });
  test('libraries: a vendor transistor subcircuit is drawn as a transistor', () => {
    const { ir } = run(NET_LIB, { libs: { 'vendor.lib': LIB_MOS, 'corners.lib': LIB_SEC } });
    const x1 = dev(ir.top, 'X1').asDevice, x2 = dev(ir.top, 'X2').asDevice, x3 = dev(ir.top, 'X3').asDevice;
    eq([x1.kind, x1.polarity, x1.order], ['mosfet', 'PMOS', [0, 1, 2]], 'structure: one MOSFET behind Lg/Rg');
    eq([x2.kind, x2.polarity, x2.guessed], ['mosfet', 'NMOS', true], 'behavioral model: from pin names, polarity guessed');
    eq(x3.kind, 'mosfet', 'encrypted: from pin names');
    const own = run('T\nX1 a b c MYCELL\nR1 a 0 1\nV1 b 0 1\nR2 c 0 1\n.subckt MYCELL d g s\nR1 d g 1\nR2 g s 1\n.ends\n.end').ir;
    ok(!dev(own.top, 'X1').asDevice, 'pin names alone do not count for the user\'s own subcircuit');
    const L = S.layoutSchematic(ir.top, ir);
    const u = L.units.find(q => q.d && q.d.key === 'x1');
    eq([u.w, u.h], [6, 6], 'laid out as a transistor');
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:-9999px;width:600px;height:400px';
    document.body.appendChild(box);
    S.mount(box, { circuit: ir.top, ir, diags: [], layout: L });
    ok(box.querySelector('[data-dev="x1"] .s-sym'), 'drawn with the MOSFET symbol');
    box.remove();
  });

  /* ---------- blocks: op-amps, comparators, gates; symbols set by hand ---------- */
  const COMP_LIB = '.SUBCKT MAX9119 OUT VEE INP INN VCC\nXCOMP VCC VEE INP INN OUT MAX9119_S\n.ENDS MAX9119\n' +
    '.SUBCKT MAX9119_S VCC VEE INP INN OUT\nR1 INP VEE 1G\nR2 INN VEE 1G\nE1 OUT 0 VALUE={LIMIT(V(INP,INN)*1e6,0,5)}\n.ENDS MAX9119_S\n';
  test('blocks: a comparator from a library, by pin names (the MAX9119 case)', () => {
    const { ir, d } = run('T\nV1 vcc 0 5\nV2 inp 0 1\nV3 inn 0 2\nXU1 out 0 inp inn vcc MAX9119\nR1 out 0 1k\n.lib MAX9119.lib\n.end', { libs: { 'MAX9119.lib': COMP_LIB } });
    const a = dev(ir.top, 'XU1').asDevice;
    eq(a.sym, 'comparator');
    eq(a.terms.map((t, i) => t + '=' + a.order[i]), ['in-=3', 'in+=2', 'out=0', 'v+=4', 'v-=1']);
    ok(!d.some(x => x.severity !== 'info'), 'no warnings');
  });
  test('blocks: a file that only defines subcircuits says what each will look like', () => {
    const { ir } = run('* model file\n' + COMP_LIB);
    eq(ir.top.devices.length, 0);
    eq(ir.subckts.max9119.symbolGuess.sym, 'comparator');
  });
  test('blocks: op-amp by pin names; by name and LTspice pin order when not loaded', () => {
    const { ir } = run(sample('opamp'));
    const a = dev(ir.top, 'X1').asDevice;
    eq(a && a.sym, 'opamp', 'the sample op-amp subcircuit (inp inn out vdd vss) is drawn as an op-amp');
    const g = run('T\nXU1 a b vcc vee o LT1001\nV1 vcc 0 5\nV2 vee 0 -5\nR1 o b 10k\nR2 a 0 1k\n.end').ir;
    const u = dev(g.top, 'XU1').asDevice;
    eq([u.sym, u.guessed, u.order[u.terms.indexOf('in+')], u.order[u.terms.indexOf('out')]], ['opamp', true, 0, 4]);
  });
  test('blocks: LTspice and XSPICE gates', () => {
    const lt = run('T\nV1 a 0 1\nV2 b 0 1\nA1 a b 0 0 0 0 y 0 AND\nA2 y 0 0 0 0 yb yo 0 OR\nR1 yo 0 1k\nR2 yb 0 1k\n.end').ir;
    const a1 = dev(lt.top, 'A1').asDevice, a2 = dev(lt.top, 'A2').asDevice;
    eq([a1.sym, a1.terms], ['and', ['in1', 'in2', 'out']], 'pins on 0 are not connected');
    eq([a2.sym, a2.terms], ['or', ['in1', 'out', 'outb']]);
    const xs = run('T\nA1 [a b] y nand1\n.model nand1 d_nand\nA2 y z inv1\n.model inv1 d_inverter\n.end').ir;
    eq([dev(xs.top, 'A1').asDevice.sym, dev(xs.top, 'A1').asDevice.terms], ['nand', ['in1', 'in2', 'out']]);
    eq(dev(xs.top, 'A2').asDevice.sym, 'inv');
    const L = S.layoutSchematic(lt.top, lt);
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:-9999px;width:600px;height:400px';
    document.body.appendChild(box);
    S.mount(box, { circuit: lt.top, ir: lt, diags: [], layout: L });
    ok(box.querySelector('[data-dev="a1"].k-gate .s-sym'), 'drawn as a gate');
    box.remove();
  });
  test('notes: "* netviz:" lines set symbols; errors are reported', () => {
    const base = 'T\nXU1 a b o vp vn MYAMP\nXU2 c d p vp vn MYAMP\nM1 dd gg ss ss nch\nV1 vp 0 5\n.subckt MYAMP 1 2 3 4 5\nR1 1 3 1k\n.ends\n.end';
    const withNote = (n) => run(base.replace('T\n', 'T\n' + n + '\n'));
    let { ir } = withNote('* netviz: subckt=MYAMP symbol=opamp in+=1 in-=2 out=3 v+=4 v-=5');
    eq([dev(ir.top, 'XU1').asDevice.sym, dev(ir.top, 'XU2').asDevice.sym], ['opamp', 'opamp'], 'every instance');
    eq(dev(ir.top, 'XU1').asDevice.order[dev(ir.top, 'XU1').asDevice.terms.indexOf('out')], 2);
    ({ ir } = withNote('* netviz: XU1 symbol=comparator in+=1 in-=2 out=3'));
    eq(dev(ir.top, 'XU1').asDevice.sym, 'comparator');
    eq(dev(ir.top, 'XU1').asDevice.extras, [3, 4], 'unmapped pins become extra pins');
    ok(!dev(ir.top, 'XU2').asDevice);
    ({ ir } = withNote('* netviz: M1 symbol=pmos'));
    eq([dev(ir.top, 'M1').asDevice.kind, dev(ir.top, 'M1').asDevice.polarity], ['mosfet', 'PMOS'], 'mapping guessed from D G S B');
    ({ ir } = withNote('* netviz: XU1 symbol=box'));
    ok(!dev(ir.top, 'XU1').asDevice && dev(ir.top, 'XU1').forcedBox);
    const bad = withNote('* netviz: XU9 symbol=opamp\n* netviz: XU1 symbol=wobble\n* netviz: XU2 symbol=opamp in+=7');
    eq(bad.d.filter(x => x.rule === 'netviz-note').length, 4, 'no XU9; unknown symbol; no pin 7; so in-, in+, out missing');
  });

  /* ---------- details card: source waveforms ---------- */
  test('sources: PULSE, SIN, PWL and {param} values are read and can be drawn', () => {
    const { ir } = run('T\nV1 a 0 PULSE(0 5 1u 10n 10n 5u 10u)\nV2 b 0 SIN(2.5 1 1k 0 0 90)\nI1 c 0 PWL(0 0 1m 2m 3m 0)\nV4 e 0 PULSE(0 {VH} 0 1n 1n 1u 2u)\n.param VH=3.3\nR1 a 0 1\n.end');
    const s1 = P.describeSource(dev(ir.top, 'V1'), ir.top, ir);
    eq([s1.fn, s1.args.length, s1.args[2].name], ['PULSE', 7, 'Delay']);
    near(s1.args[6].value, 10e-6, 'period');
    eq([s1.at(0), s1.at(3e-6), s1.at(8e-6)], [0, 5, 0], 'before, during and after the pulse');
    eq(s1.at(13e-6), 5, 'the next period');
    const s2 = P.describeSource(dev(ir.top, 'V2'), ir.top, ir);
    near(s2.at(0), 3.5, 'SIN with 90° phase starts at the top');
    const s3 = P.describeSource(dev(ir.top, 'I1'), ir.top, ir);
    eq(s3.points, [[0, 0], [1e-3, 2e-3], [3e-3, 0]]);
    near(s3.at(2e-3), 1e-3, 'PWL interpolates');
    const s4 = P.describeSource(dev(ir.top, 'V4'), ir.top, ir);
    eq([s4.args[1].text, s4.args[1].value], ['{VH}', 3.3]);
    eq(dev(ir.top, 'V1').text, 'V1 a 0 PULSE(0 5 1u 10n 10n 5u 10u)', 'the whole line is kept');
  });

  /* ---------- layout polish ---------- */
  test('layout: op-amp stages flow left to right; differential pair halves side by side', () => {
    const { ir } = runS('opamp');
    const L = S.layoutSchematic(ir.subckts.opamp, ir);
    const u = n => L.units.find(x => x.d && x.d.name === n);
    eq(u('M1').y, u('M2').y, 'M1 and M2 at the same height');
    eq(u('M3').y, u('M4').y, 'mirror halves at the same height');
    ok(u('M1').x < u('M2').x && u('M2').x < u('M6').x, 'first stage before second stage');
    ok(u('M5').y > u('M1').y, 'tail below the pair');
  });
  test('layout: bias divider left of the transistor it drives; parts after it stay after it', () => {
    const { ir } = runS('bjt_ce');
    const L = S.layoutSchematic(ir.top, ir);
    const u = n => L.units.find(x => x.d && x.d.name === n);
    ok(u('R1').x < u('Q1').x, 'divider before Q1');
    ok(u('C2').x > u('Q1').x && u('RL').x > u('C2').x, 'output coupling and load after Q1');
  });
  test('layout: DC sources feeding IC supply pins become supply symbols; lying parts face their neighbors', () => {
    const { ir } = runS('lt_opamp');
    const rails = S.classifyRails(ir.top, true);
    eq([rails.get('n001'), rails.get('n003')], ['pos', 'neg']);
    const L = S.layoutSchematic(ir.top, ir);
    const r1 = L.units.find(x => x.d && x.d.name === 'R1');
    ok(r1.orient !== 'h' || r1.pins.find(p => p.key === 'in').x < r1.pins.find(p => p.key === 'n002').x, 'IN end on the left');
    eq(L.crossings, 0);
  });

  test('layout: parallel parts sit together, near what they connect to (LDO)', () => {
    const { ir } = run(LDO_TEXT);
    const L = S.layoutSchematic(ir.top, ir);
    const u = n => L.units.find(x => x.d && x.d.name === n);
    const gap = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    ok(gap(u('R1'), u('C1')) <= 12, 'R1 and C1 (in parallel) are together');
    ok(u('R1').x > u('V1').x && u('R1').x < u('Q1').x, 'between the supply and Q1, the two ends they connect');
    eq(L.fails, 0);
  });

  /* ---------- all symbols (M5) ---------- */
  test('symbols: every symbol in the table draws when set by a note', () => {
    const SY = P.SYMBOLS;
    const lines = ['* gallery'], subs = [];
    let i = 0;
    for (const [name, s] of Object.entries(SY)) {
      if (!s.kind) continue;
      let terms = s.terms.filter(t => !/^in[3-8]$/.test(t));
      if (s.kind === 'gate' && !s.terms.some(t => /^(en|vcca)$/.test(t))) terms = ['in1', 'in2', 'out'];
      const ports = terms.map((t, k) => 'p' + k);
      subs.push(`.subckt SUB_${name} ${ports.join(' ')}\nR1 p0 p1 1k\n.ends`);
      lines.splice(1, 0, `* netviz: X${name} symbol=${name} ` + terms.map((t, k) => `${t}=p${k}`).join(' '));
      lines.push(`X${name} ${ports.map(p => `n${i}${p}`).join(' ')} SUB_${name}`);
      i++;
    }
    const { ir, d } = run(lines.concat(subs, ['.end']).join('\n'));
    eq(d.filter(x => x.rule === 'netviz-note').map(x => x.message), []);
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:-9999px;width:800px;height:600px';
    document.body.appendChild(box);
    S.mount(box, { circuit: ir.top, ir, diags: [] });
    eq(box.querySelectorAll('.s-sym').length, i, 'one symbol per device');
    eq(box.querySelectorAll('.s-box').length, 0, 'no boxes');
    box.remove();
  });
  test('symbols: found automatically (diode type, part names, pin names, XSPICE and LTspice digital)', () => {
    const net = `T
D1 a 0 DZ
.model DZ D(BV=5.1 type=zener)
D2 a 0 1N5819
X1 c g e IGBT_X
.subckt IGBT_X C G E
R1 C E 1
.ends
X2 k r a TL431
X3 a k e c PC817
X4 a k c e OPTO
.subckt OPTO A K C E
R1 A K 1
.ends
X5 i o en BUFX
.subckt BUFX IN OUT OE
R1 IN OUT 1
.ends
A1 d clk NULL NULL q qb ff1
.model ff1 d_dff
A2 d clk 0 0 0 qn q 0 DFLOP
X6 1 2 FUSE_1A
.end`;
    const ir = run(net).ir;
    const sym = n => (dev(ir.top, n).asDevice || {}).sym;
    eq(['D1', 'D2', 'X1', 'X2', 'X3', 'X4', 'X5', 'A1', 'A2', 'X6'].map(sym),
      ['zener', 'schottky', 'igbt', 'shunt', 'opto', 'opto', 'tribuf', 'dff', 'dff', 'fuse']);
    const a1 = dev(ir.top, 'A1').asDevice;
    eq(a1.terms, ['d', 'clk', 'q', 'qb'], 'NULL set/reset are skipped');
    ok(dev(ir.top, 'X3').asDevice.guessed, 'PC817 not loaded: pin order guessed');
  });
  test('symbols: K-coupled inductors are one transformer; separate parts sit side by side', () => {
    const { ir } = run('T\nV1 a 0 SIN(0 1 1k)\nL1 a 0 1m\nL2 b 0 1m\nK1 L1 L2 0.99\nR1 b 0 1k\nV2 x 0 1\nR2 x 0 1k\nV3 y 0 1\nR3 y 0 1k\n.end');
    const L = S.layoutSchematic(ir.top, ir);
    const t = L.units.find(u => u.d && u.d.kind === 'xfmr');
    ok(t, 'a transformer unit');
    eq(t.d.members, ['l1', 'l2', 'k1']);
    ok(!L.units.some(u => u.d && u.d.key === 'l2'), 'L2 is part of it');
    eq(L.couplings.length, 0, 'no dashed K link');
    const at = n => L.units.find(u => u.d && u.d.name === n);
    ok(at('V2').y < 10 && at('V2').x > at('R1').x, 'a small separate circuit sits beside the main one, not below it');
  });
  test('symbols: MW:PinRole lines place the pins of a box', () => {
    const { ir } = run('T\nX1 a b c d CHIP\n.subckt CHIP P1 P2 P3 P4\n* MW:PinRole: OUT = P1\n* MW:PinRole: IN = P2\n* MW:PinRole: SUP = P3\n* MW:PinRole: GND = P4\nR1 P1 P2 1\n.ends\n.end');
    eq(dev(ir.top, 'X1').pinRoles, ['OUT', 'IN', 'SUP', 'GND']);
    const s = S.symbolFor(dev(ir.top, 'X1'), 'v', false);
    eq(s.pins.map(p => p.name + ':' + p.dir).sort(), ['P1:r', 'P2:l', 'P3:u', 'P4:d']);
  });

  /* ---------- simulation results (.raw) ---------- */
  const R = window.NetVizRaw;
  const DEMO = window.NETVIZ_DEMO_RESULTS;
  function u16(s) { const o = new Uint8Array(s.length * 2); for (let i = 0; i < s.length; i++) { o[2 * i] = s.charCodeAt(i) & 255; o[2 * i + 1] = s.charCodeAt(i) >> 8; } return o; }
  // Build a binary .raw: header (ASCII or UTF-16) + values written by `write(dataView, offset)`.
  function rawFile(header, utf16, bytes, write) {
    const hb = utf16 ? u16(header) : new TextEncoder().encode(header);
    const buf = new ArrayBuffer(hb.length + bytes);
    new Uint8Array(buf).set(hb, 0);
    write(new DataView(buf), hb.length);
    return buf;
  }
  const hdr = (plot, flags, vars, n) => `Title: t\nDate: d\nPlotname: ${plot}\nFlags: ${flags}\nNo. Variables: ${vars.length}\nNo. Points: ${n}\nVariables:\n` +
    vars.map((v, i) => `\t${i}\t${v[0]}\t${v[1]}`).join('\n') + '\nBinary:\n';

  test('raw: ngspice ASCII with two plots (demo RC filter)', () => {
    const res = R.parse(DEMO.rc_lowpass.make(), 'x.raw');
    eq(res.plots.map(p => p.type), ['op', 'tran']);
    const tr = res.plots[1];
    eq(tr.points, 501);
    eq(tr.vars.map(v => v.name), ['time', 'in', 'out', 'v1#branch']);
    near(tr.data[0][500], 5e-3);
    near(tr.data[1][125], Math.sin(2 * Math.PI * 1e3 * 1.25e-3), 'in at 1.25 ms');
    ok(Math.abs(tr.data[2][500]) < 1, 'filtered output is smaller than the input');
    const { ir } = runS('rc_lowpass');
    const m = R.mapVariables(tr, ir.top, ir);
    eq([...m.nets.keys()].sort(), ['in', 'out']);
    eq([...m.devices.keys()], ['v1']);
    eq(res.plots[0].hasScale, false);
    eq([...R.mapVariables(res.plots[0], ir.top, ir).nets.keys()].sort(), ['in', 'out']);
  });
  test('raw: LTspice binary, UTF-16 header, double time + float32 traces (demo)', () => {
    const res = R.parse(DEMO.lt_opamp.make(), 'y.raw');
    eq(res.plots.length, 1);
    const p = res.plots[0];
    eq(p.source, 'ltspice');
    eq(p.points, 201);
    near(p.data[0][200], 5e-3);
    ok(Math.abs(p.data[1][50] - 5) < 1e-6, 'V(n001) = 5');
    const t = p.data[0][37];
    ok(Math.abs(p.data[5][37] - -10 * Math.sin(2 * Math.PI * 1e3 * t - 0.063)) < 1e-4, 'V(out)');
    const { ir } = runS('lt_opamp');
    const m = R.mapVariables(p, ir.top, ir);
    eq([...m.nets.keys()].sort(), ['in', 'n001', 'n002', 'n003', 'out']);
    eq([...m.devices.keys()].sort(), ['r1', 'r2']);
  });
  test('raw: LTspice "double" and "fastaccess" layouts', () => {
    const vars = [['time', 'time'], ['V(a)', 'voltage']];
    const dbl = rawFile(hdr('Transient Analysis', 'real forward double', vars, 2), true, 2 * 16, (dv, o) => {
      dv.setFloat64(o, 0, true); dv.setFloat64(o + 8, 1.5, true); dv.setFloat64(o + 16, 1e-3, true); dv.setFloat64(o + 24, 2.5, true);
    });
    eq(Array.from(R.parse(dbl).plots[0].data[1]), [1.5, 2.5]);
    const fast = rawFile(hdr('Transient Analysis', 'real forward fastaccess', vars, 3), true, 3 * 8 + 3 * 4, (dv, o) => {
      [0, 1e-3, 2e-3].forEach((v, i) => dv.setFloat64(o + 8 * i, v, true));
      [1, 2, 3].forEach((v, i) => dv.setFloat32(o + 24 + 4 * i, v, true));
    });
    const fp = R.parse(fast).plots[0];
    eq(Array.from(fp.data[1]), [1, 2, 3]);
    near(fp.data[0][2], 2e-3);
  });
  test('raw: ngspice binary AC (complex) gives magnitude and phase', () => {
    const vars = [['frequency', 'frequency'], ['v(out)', 'voltage']];
    const buf = rawFile(hdr('AC Analysis', 'complex', vars, 2), false, 2 * 2 * 16, (dv, o) => {
      const vals = [[10, 0], [1, 0], [100, 0], [0, -0.1]]; // f=10: out=1; f=100: out=-0.1j
      vals.forEach(([re, im], i) => { dv.setFloat64(o + 16 * i, re, true); dv.setFloat64(o + 16 * i + 8, im, true); });
    });
    const p = R.parse(buf).plots[0];
    eq(p.type, 'ac');
    eq(p.complex, true);
    near(R.valueAt(p, 1, 0).db, 0);
    near(R.valueAt(p, 1, 1).db, -20);
    near(R.valueAt(p, 1, 1).phase, -90);
    const { ir } = runS('rc_lowpass');
    eq([...R.mapVariables(p, ir.top, ir).nets.keys()], ['out']);
  });
  test('raw: names inside a subcircuit used once (V(x1:n1), x1.n2)', () => {
    const vars = [['time', 'time'], ['V(x1:n1)', 'voltage'], ['x1.n2', 'voltage'], ['V(out)', 'voltage']];
    const buf = rawFile(hdr('Transient Analysis', 'real', vars, 1), false, 32, () => {});
    const p = R.parse(buf).plots[0];
    const { ir } = runS('opamp');
    eq([...R.mapVariables(p, ir.subckts.opamp, ir).nets.keys()].sort(), ['n1', 'n2']);
    eq([...R.mapVariables(p, ir.top, ir).nets.keys()], ['out']);
  });
  test('raw: only names in this netlist are kept; pin currents Ic(Q1)/Id(M1) map to the device', () => {
    const vars = [['time', 'time'], ['V(vin)', 'voltage'], ['V(out)', 'voltage'], ['V(nc_01)', 'voltage'], ['V(zz)', 'voltage'],
      ['Ib(Q1)', 'device_current'], ['Ic(Q1)', 'device_current'], ['Id(M1)', 'device_current'], ['I(R9)', 'device_current']];
    const buf = rawFile(hdr('Transient Analysis', 'real', vars, 1), false, 8 * vars.length, () => {});
    const p = R.parse(buf).plots[0];
    const { ir } = run('T\nQ1 c b vin 0 PNP\nM1 vin vin out out NMOS\nR1 out 0 1k\nV1 vin 0 5\n.end');
    const m = R.mapVariables(p, ir.top, ir);
    eq([...m.nets.keys()].sort(), ['out', 'vin']);
    eq(p.vars[m.devices.get('q1')].name, 'Ic(Q1)');
    eq(p.vars[m.devices.get('m1')].name, 'Id(M1)');
    ok(!m.devices.has('r9'));
    eq(m.total, 3, 'vin, out, zz (NC_01 left out)');
    const rc = runS('rc_lowpass').ir;
    eq([...R.mapVariables(p, rc.top, rc).nets.keys()], ['out'], 'wrong netlist: only out matches');
  });
  test('raw: .step runs are found, and named from .step lines or the .log', () => {
    const p = R.parse(DEMO.lt_rc_step.make(), 's.raw').plots[0];
    eq(p.runs.map(r => [r.start, r.end]), [[0, 200], [201, 401], [402, 602]]);
    const { ir } = runS('lt_rc_step');
    eq(R.stepLabels(ir.directives, 3), ['R=1k', 'R=2k', 'R=5k']);
    eq(R.stepLabels(ir.directives, 4), null, 'does not fit: no names');
    const out = p.vars.findIndex(v => v.name === 'V(out)');
    ok(Math.abs(p.data[out][200] - Math.exp(-5) * (1 - Math.exp(-5))) < 1e-6, 'R=1k run ends at e^-5 of its 5 ms value');
    eq(R.logStepLabels('Circuit: x\n.step r=1k\n.step r=2k\nDate: y'), ['r=1k', 'r=2k']);
  });
  test('raw: .step forms (list, linear, dec, source, model parameter) and nesting order', () => {
    eq(R.stepSweep('.step param R list 1k 2k 5k').vals, [1e3, 2e3, 5e3]);
    eq(R.stepSweep('.step V1 1 3 1'), { name: 'V1', vals: [1, 2, 3] });
    eq(R.stepSweep('.step dec param C 1n 100n 1').vals.length, 3);
    eq(R.stepSweep('.step NPN 2N2222(BF) 100 300 100'), { name: '2N2222(BF)', vals: [100, 200, 300] });
    eq(R.stepSweep('.step temp list -40 25 85').vals, [-40, 25, 85]);
    const dirs = [{ cmd: '.step', text: '.step param a 1 2 1' }, { cmd: '.step', text: '.step param b list 10 20' }];
    eq(R.stepLabels(dirs, 4), ['a=1 b=10', 'a=2 b=10', 'a=1 b=20', 'a=2 b=20'], 'the first .step changes fastest');
  });
  test('raw: a file that is not a .raw gives a clear error', () => {
    let msg = '';
    try { R.parse(new TextEncoder().encode('hello world').buffer); } catch (e) { msg = e.message; }
    ok(/raw/i.test(msg), msg);
  });

  /* ---------- waveform panel: zoom (D47) ---------- */
  const WV = window.NetVizWave;
  const nearAll = (a, b, msg) => { ok(a && a.length === b.length, `${msg}: expected ${j(b)}, got ${j(a)}`); a.forEach((v, i) => near(v, b[i], msg)); };
  test('wave: zoom windows (clamp, zoom at a point, move, log axis)', () => {
    const full = [0, 10];
    nearAll(WV.clampRange(full, [4, 2]), [2, 4], 'either order');
    nearAll(WV.clampRange(full, [-1, 3]), [0, 4], 'slides inside on the left');
    nearAll(WV.clampRange(full, [9, 12]), [7, 10], 'slides inside on the right');
    eq(WV.clampRange(full, [0, 10]), null, 'the whole range is no zoom');
    nearAll(WV.clampRange(full, [5, 5]), [5 - 5e-6, 5 + 5e-6], 'deepest zoom is a millionth');
    nearAll(WV.zoomAt(full, null, 5, 0.5), [2.5, 7.5], 'zoom in around the middle');
    nearAll(WV.zoomAt(full, [2.5, 7.5], 2.5, 0.5), [2.5, 5], 'the point under the mouse stays');
    eq(WV.zoomAt(full, [2.5, 7.5], 5, 4), null, 'zooming out far shows everything');
    nearAll(WV.panBy(full, [2, 4], 0.5), [3, 5], 'move by half a window');
    nearAll(WV.panBy(full, [2, 4], 10), [8, 10], 'stops at the end');
    eq(WV.panBy(full, null, 1), null, 'nothing to move when not zoomed');
    nearAll(WV.zoomAt([10, 1e6], null, 1000, 0.5, true), [100, Math.pow(10, 4.5)], 'log axis zooms in decades');
  });
  test('wave: tick text keeps the digits a zoom needs', () => {
    eq(WV.fmtTick(2e-4, 2e-4, 1e-3), '200u', 'coarse steps look as before');
    eq(WV.fmtTick(1.0001e-3, 1e-7, 1.0005e-3), '1.0001m');
    eq(WV.fmtTick(3.30012, 1e-5, 3.3002), '3.30012');
    eq(WV.fmtTick(0, 1e-7, 1e-3), '0');
    const step = 2e-7, t = WV.linTicks(0.9995e-3, 1.0005e-3, 5).map(v => WV.fmtTick(v, step, 1.0005e-3));
    eq(t, ['0.9996m', '0.9998m', '1m', '1.0002m', '1.0004m']);
    eq(WV.logTicks(1e3, 1e4).length, 10, 'inside one decade: every digit');
    eq(WV.logTicks(10, 1e6), [10, 100, 1000, 1e4, 1e5, 1e6], 'many decades: decades only');
  });
  test('wave: a zoomed chart draws only the window, with lines to its edges', () => {
    const css = document.createElement('style');
    css.textContent = '.wvtest .wv-plot { flex: 1; min-height: 0; position: relative; }';
    const box = document.createElement('div');
    box.className = 'wvtest';
    box.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:240px;display:flex;flex-direction:column;visibility:hidden';
    document.head.append(css);
    document.body.append(box);
    try {
      const N = 101, x = new Float64Array(N), y = new Float64Array(N);
      for (let i = 0; i < N; i++) { x[i] = i * 1e-5; y[i] = i; } // 0..1 ms, a ramp from 0 to 100 V
      const w = WV.mount(box, { x, xUnit: 's', xName: 'Time', traces: [{ key: 'net:a', label: 'a', y, unit: 'V', color: '#257de0' }],
        cursor: 0, xRange: [2.05e-4, 2.95e-4] });
      const svg = box.querySelector('svg.wv-svg');
      ok(svg, 'chart drawn');
      const xs = [...svg.querySelector('path.wv-line').getAttribute('d').matchAll(/[ML]([\d.]+),/g)].map(m => +m[1]);
      eq(xs.length, 11, 'two edge points and the 9 samples inside');
      ok(Math.abs(Math.min(...xs) - 58) < 0.2 && Math.abs(Math.max(...xs) - 586) < 0.2, 'line runs from edge to edge: ' + xs.join(' '));
      const ticks = [...svg.querySelectorAll('text.wv-tick')].map(e => e.textContent);
      ok(ticks.includes('20V') && ticks.includes('30V') && !ticks.includes('100V'), 'y follows the visible data: ' + ticks.join(' '));
      ok(ticks.includes('220us'), 'x ticks inside the window: ' + ticks.join(' '));
      ok(/Reset zoom/.test(box.textContent), 'legend offers Reset zoom');
      eq(box.querySelector('.wv-cursor').getAttribute('display'), 'none', 'cursor at 0 s is outside the window');
      w.destroy();
    } finally { box.remove(); css.remove(); }
  });

  /* ---------- source timing (idea 2) and transistor regions (idea 5) ---------- */
  test('source timing: PULSE off time, frequency, duty, phases and corners', () => {
    const { ir } = run('t\nV1 a 0 PULSE(0 5 1u 10n 20n 4u 10u)\nR1 a 0 1k\n.tran 1n 25u\n.end');
    const s = P.describeSource(dev(ir.top, 'V1'), ir.top, ir), tm = s.timing;
    near(tm.off, 10e-6 - 10e-9 - 4e-6 - 20e-9, 'off = period - rise - on - fall');
    near(tm.freq, 1e5); near(tm.duty, 0.4); near(tm.vpp, 5);
    eq(['0.5u', '1.005u', '3u', '5.02u', '8u'].map(t => tm.phase(P.parseNumber(t).value)), ['delay', 'rise', 'on', 'fall', 'off']);
    const cs = s.corners(25e-6, 100);
    ok(cs.some(t => Math.abs(t - 11e-6) < 1e-15) && cs.some(t => Math.abs(t - 15.03e-6) < 1e-15) && cs.every(t => t <= 25e-6), 'corners of each cycle up to the stop time');
    near(P.tranStop(ir.directives), 25e-6);
    eq(P.tranStop([{ cmd: '.tran', text: '.tran 10m' }]), 0.01, 'LTspice: one number is the stop time');
    near(P.tranStop([{ cmd: '.tran', text: '.tran 0 2m 0 1u uic' }]), 2e-3);
    const bad = P.describeSource(run('t\nV1 a 0 PULSE(0 1 0 1u 1u 5u 6u)\n.end').ir.top.devices[0], ir.top, ir);
    ok(bad.timing.off < 0, 'a period shorter than rise + on + fall gives a negative off time');
  });
  test('source timing: SIN period and swing, PWL range', () => {
    const { ir } = run('t\nV1 a 0 SIN(1 2 1k)\nV2 b 0 PWL(0 0 1m 3 2m -1)\n.end');
    const sin = P.describeSource(dev(ir.top, 'V1'), ir.top, ir).timing;
    near(sin.per, 1e-3); near(sin.vpp, 4); near(sin.vmin, -1); near(sin.vmax, 3);
    const pwl = P.describeSource(dev(ir.top, 'V2'), ir.top, ir);
    eq([pwl.timing.vmin, pwl.timing.vmax, pwl.timing.vpp], [-1, 3, 4]);
    eq(pwl.corners(1.5e-3, 10), [0, 1e-3]);
  });
  test('transistor regions from pin voltages', () => {
    const R = window.NetVizRaw, nm = { kind: 'mosfet', polarity: 'NMOS' }, pm = { kind: 'mosfet', polarity: 'PMOS' }, npn = { kind: 'bjt', polarity: 'NPN' };
    eq(R.region(nm, { D: 2, G: 1.5, S: 0 }, 0.7).region, 'sat');
    eq(R.region(nm, { D: 0.3, G: 1.5, S: 0 }, 0.7).region, 'lin');
    eq(R.region(nm, { D: 2, G: 0.5, S: 0 }, 0.7).region, 'off');
    ok(R.region(nm, { D: 2, G: 0.6, S: 0 }, null).assumed, 'no VTO: 0.5 V assumed and marked');
    const sw = R.region(nm, { D: 0, G: 1.5, S: 0.2 }, 0.7);
    ok(sw.swapped && sw.region === 'lin', 'drain below source: roles swap');
    eq(R.region(pm, { S: 3, G: 1.5, D: 0.5 }, -0.7).region, 'sat', 'PMOS uses Vsg and Vsd, VTO negative');
    eq(R.region(nm, { D: 1, G: 0, S: 0 }, -1).region, 'sat', 'depletion NMOS conducts at Vgs = 0');
    eq(R.region(npn, { C: 5, B: 0.7, E: 0 }).badge, 'act');
    eq(R.region(npn, { C: 0.1, B: 0.75, E: 0 }).badge, 'sat');
    eq(R.region(npn, { C: 5, B: 0.2, E: 0 }).badge, 'off');
    eq(R.region({ kind: 'bjt', polarity: 'PNP' }, { C: 0, B: 4.3, E: 5 }).badge, 'act');
    eq(R.region(nm, { D: 1, S: 0 }, 0.7), null, 'a pin without a value: no region');
  });

  /* ---------- measurements, cursors and expressions (D50) ---------- */
  const close = (a, b, tol, msg) => { if (a == null || Math.abs(a - b) > tol) throw new Error(`${msg || ''}: expected ${b} ± ${tol}, got ${a}`); };
  test('measure: square wave frequency, duty, rise/fall, levels, time-weighted average', () => {
    const N = 10001, x = new Float64Array(N), y = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const t = i * 1e-6, u = (t % 1e-3) * 1e6; // µs into the 1 ms period
      x[i] = t;
      y[i] = u < 10 ? u / 2 : u < 300 ? 5 : u < 310 ? 5 - (u - 300) / 2 : 0; // 10 µs edges, 300 µs wide at 50%
    }
    const m = WV.measure(x, y, { start: 0, end: N - 1 }, 0, 10e-3, false);
    close(m.freq, 1000, 1e-6, 'frequency'); close(m.period, 1e-3, 1e-12, 'period');
    close(m.duty, 30, 1e-6, 'duty %'); close(m.wpos, 300e-6, 1e-12, '+width'); close(m.wneg, 700e-6, 1e-12, '-width');
    close(m.rise, 8e-6, 1e-12, 'rise 10-90%'); close(m.fall, 8e-6, 1e-12, 'fall 90-10%');
    close(m.top, 5, 1e-9, 'top'); close(m.base, 0, 1e-9, 'base'); close(m.amp, 5, 1e-9, 'amplitude');
    close(m.avg, 1.5, 1e-6, 'average'); close(m.over, 0, 1e-9, 'overshoot'); eq(m.pp, 5);
  });
  test('measure: sine RMS and frequency; window edges interpolated', () => {
    const N = 1001, x = new Float64Array(N), y = new Float64Array(N);
    for (let i = 0; i < N; i++) { x[i] = i * 5e-6; y[i] = 1 + 2 * Math.sin(2 * Math.PI * 1000 * x[i]); }
    const m = WV.measure(x, y, { start: 0, end: N - 1 }, 0, 5e-3, false);
    close(m.freq, 1000, 0.5, 'frequency'); close(m.avg, 1, 1e-3, 'average'); close(m.rms, Math.sqrt(3), 2e-3, 'RMS of 1 V + 2 V peak');
    const rx = Float64Array.from([0, 10]), ry = Float64Array.from([0, 10]);
    const w = WV.measure(rx, ry, { start: 0, end: 1 }, 2.5, 7.5, false);
    eq([w.min, w.max, w.avg], [2.5, 7.5, 5], 'a ramp cut to 2.5..7.5');
    ok(w.freq == null, 'one edge in a ramp: no frequency');
  });
  test('expressions: arithmetic, units, functions, errors', () => {
    const E = window.NetVizExpr;
    const sig = { 'V(a)': [1, 2, 3], 'V(b)': [0.5, 0.5, 0.5], 'I(R1)': [1, 1, 2] };
    const ctx = { n: 3, x: Float64Array.from([0, 1, 2]), complex: false,
      signal: (kind, args, text) => { const k = kind === 'raw' ? text : text; if (!sig[k]) throw new Error('no ' + k); return { re: Float64Array.from(sig[k]), im: null, unit: kind === 'i' ? 'A' : 'V' }; } };
    const ev = s => E.evaluate(E.compile(s), ctx);
    const arr = r => Array.from(r.re);
    let r = ev('V(a)-V(b)'); eq([arr(r), r.unit], [[0.5, 1.5, 2.5], 'V']);
    r = ev('V(a)*I(R1)'); eq([arr(r), r.unit], [[1, 2, 6], 'W'], 'V·A is W');
    r = ev('V(a)/I(R1)'); eq(r.unit, 'Ω');
    r = ev('2*V(a)+1'); eq([arr(r), r.unit], [[3, 5, 7], 'V'], 'numbers keep the unit');
    r = ev('-V(a)^2'); eq(arr(r), [-1, -4, -9]);
    r = ev('db(V(a)/V(b))'); close(r.re[1], 20 * Math.log10(4), 1e-12, 'dB'); eq(r.unit, 'dB');
    r = ev('ddt(time)'); eq(arr(r), [1, 1, 1]);
    r = ev('idt(I(R1))'); eq([arr(r), r.unit], [[0, 1, 2.5], 'C'], 'integral of a current is charge');
    r = ev('max(V(a), 2.5)'); eq(arr(r), [2.5, 2.5, 3]);
    r = ev('1k*I(R1)'); eq(arr(r), [1000, 1000, 2000], 'SPICE suffixes');
    const err = s => { try { E.compile(s); return ''; } catch (e) { return e.message; } };
    ok(/closing bracket/.test(err('V(a')), err('V(a'));
    ok(/Unknown function/.test(err('foo(1)')), err('foo(1)'));
    ok(/ends too early/.test(err('1 +')), err('1 +'));
    // AC: complex arithmetic
    const cctx = { n: 1, x: Float64Array.from([1e3]), complex: true,
      signal: (k, a, t) => (t === 'V(a)' ? { re: Float64Array.from([1]), im: Float64Array.from([1]) } : { re: Float64Array.from([1]), im: Float64Array.from([-1]) }) };
    const p = E.evaluate(E.compile('V(a)*V(b)'), cctx);
    eq([p.re[0], p.im[0]], [2, 0], '(1+j)(1-j) = 2');
    close(E.evaluate(E.compile('ph(V(a))'), cctx).re[0], 45, 1e-12, 'phase');
    let msg = '';
    try { E.evaluate(E.compile('sqrt(V(a))'), cctx); } catch (e) { msg = e.message; }
    ok(/real/.test(msg), 'sqrt on AC is refused: ' + msg);
  });
  test('wave: cursors A/B and the measurement table', () => {
    const css = document.createElement('style');
    css.textContent = '.wvtest .wv-plot { flex: 1; min-height: 0; position: relative; } .wvtest [hidden] { display: none; }';
    const box = document.createElement('div');
    box.className = 'wvtest';
    box.style.cssText = 'position:fixed;left:0;top:0;width:700px;height:320px;display:flex;flex-direction:column;visibility:hidden';
    document.head.append(css);
    document.body.append(box);
    try {
      const N = 101, x = new Float64Array(N), y = new Float64Array(N);
      for (let i = 0; i < N; i++) { x[i] = i * 1e-5; y[i] = i; }
      let told = null;
      const w = WV.mount(box, { x, xUnit: 's', xName: 'Time', traces: [{ key: 'net:a', label: 'a', y, unit: 'V', color: '#257de0' }],
        cursor: null, cursors: { on: true, a: 1e-4, b: 3e-4 }, measureOn: true, measures: ['min', 'max', 'avg', 'freq'], onMeasure: m => { told = m; } });
      const head = box.querySelector('.wv-mhead').textContent;
      ok(/Δt 200us/.test(head) && /1\/Δt 5kHz/.test(head), 'Δt and 1/Δt: ' + head);
      const cells = [...box.querySelectorAll('.wv-mtable tbody td')].map(td => td.textContent);
      eq(cells, ['a', '10V', '30V', '20V', '10V', '30V', '20V', '—'], 'A, B, B−A, then min/max/avg between the cursors; no edges: no frequency');
      eq(box.querySelectorAll('.wv-ab:not([display])').length, 2, 'both cursor lines drawn');
      const box2 = [...box.querySelectorAll('.wv-choose input')].find(i => !i.checked);
      box2.checked = true;
      box2.dispatchEvent(new Event('change'));
      ok(told && told.list.length === 5, 'choosing a measurement is reported (to be remembered)');
      w.destroy();
    } finally { box.remove(); css.remove(); }
  });

  /* ---------- report ---------- */
  const passed = results.filter(r => r.ok).length, failed = results.length - passed;
  window.TEST_RESULTS = { passed, failed, failures: results.filter(r => !r.ok) };
  const out = document.getElementById('out');
  for (const r of results) {
    const li = document.createElement('li');
    li.className = r.ok ? 'pass' : 'fail';
    li.textContent = (r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.ok ? '' : '  —  ' + r.err);
    out.append(li);
  }
  document.getElementById('summary').textContent = `${passed} passed, ${failed} failed`;
  document.getElementById('summary').className = failed ? 'fail' : 'pass';
})();
