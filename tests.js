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
  test('a value in braces right behind the node is its own word, as in LTspice (D73)', () => {
    eq(P.tokenizeLine('R1 a b{1M}'), ['R1', 'a', 'b', '{1M}']);
    eq(P.tokenizeLine('C1 N001 0{c*2}Rser={r}'), ['C1', 'N001', '0', '{c*2}', 'Rser={r}']);
    eq(P.tokenizeLine('L1 a/x out-{l}'), ['L1', 'a/x', 'out-', '{l}']);
    for (const t of ['V1 a 0 -{v}', 'B1 a 0 V=V(x)*k{g}', 'V1 a 0 2*{v}', 'V1 a 0 SIN(0 x{a} 1k)', 'E1 a 0 value={V(a)*2}', '.func f(x){x*2}', '.param a=1 b={a}']) {
      eq(P.tokenizeLine(t), t.match(/(?:\([^)]*\)|\S)+/g), t);
    }
    const { ir, d } = run('* glued\n.param rr=2k\nV1 a 0 1\nR1 a b{1M}\nC1 b 0{1u}\nL1 b c{10u}\nR2 c 0{rr}\n.tran 1m\n.end');
    eq(netNames(ir.top), ['0', 'a', 'b', 'c']);
    near(dev(ir.top, 'R1').valueNum, 1e-3); near(dev(ir.top, 'C1').valueNum, 1e-6); near(dev(ir.top, 'R2').valueNum, 2000);
    eq(d.filter(x => x.severity === 'error').length, 0);
    eq(d.filter(x => x.rule === 'glued-value').length, 1, 'one note for all of them');
    ok(d.some(x => x.rule === 'milli-mega' && x.device === 'R1' && /1Meg/.test(x.message)), '{1M} is 1 milliohm');
    eq(run('* spaced\nV1 a 0 1\nR1 a 0 {1k}\nR2 a 0 r={1k}\n.op\n.end').d.filter(x => x.rule === 'glued-value').length, 0);
  });
  test('syntax colors (D74)', () => {
    const X = window.NetVizSyntax;
    const c = (line, ctx) => X.tokens(line, Object.assign({ types: new Set(['nch', 'amp']) }, ctx)).filter(([k, t]) => k && k !== 'op' && t.trim()).map(([k, t]) => k + ':' + t.trim()).join(' ');
    eq(c('R1 a 0 20Meg ; note'), 'dev:R1 gnd:0 num:20Meg com:; note');
    eq(c('R1 1 2 1k'), 'dev:R1 num:1k', 'nodes named 1 and 2 are not numbers');
    eq(c('*** VCC POR'), 'com:*** VCC POR');
    eq(c('X1 in 0 5 amp gain=10'), 'sub:X1 gnd:0 type:amp prop:gain num:10');
    eq(c('M1 d g 0 0 nch W=1u L={2*Lmin}'), 'dev:M1 gnd:0 gnd:0 type:nch prop:W num:1u prop:L num:2');
    eq(c('V1 a 0 DC 0 SIN(0 1 1k)'), 'dev:V1 gnd:0 kw:DC num:0 kw:SIN num:0 num:1 num:1k');
    eq(c('E1 a 0 Value={IF(V(x)>0.5, 1, VUV)}'), 'dev:E1 gnd:0 prop:Value fn:IF fn:V num:0.5 num:1');
    eq(c('.model NM NMOS(LEVEL=1 VTO={V})'), 'dir:.model type:NM kw:NMOS prop:LEVEL num:1 prop:VTO');
    eq(c('.include ..\\lib\\a b.lib'), 'dir:.include str:..\\lib\\a b.lib');
    eq(c('+ PARAMS: A=0', { head: '.subckt RX a b' }), 'kw:PARAMS: prop:A num:0');
    eq(c('R1 1N23 3V3 1k'), 'dev:R1 num:1k');
    // the colored text is always exactly the line: it has to lie on the text box's own letters
    const odd = ['', '  ', '+', '\tR1\ta  b\t1k', 'V§_A a§b 0 {x', 'B1 a 0 V=\'a*(b', '"open', '.', ')}=', 'R1 a b ' + '1 '.repeat(4000) + '; x', 'µ1 a $ b', '+ -3e-', '=={}'];
    const all = window.NETVIZ_SAMPLES.map(s => s.text).concat(odd.join('\n'));
    for (const text of all) {
      const ix = X.index(text), ls = text.split('\n');
      eq(ix.count, ls.length);
      X.lines(ix, 0, ix.count, {}).forEach((t, i) => eq(t.map(x => x[1]).join(''), ls[i]));
    }
    const ix = X.index('t\n.control\nrun\n.endc\nR1 a 0 1k\n* note\n+ tc=1');
    eq(X.lines(ix, 2, 3, {})[0], [['kw', 'run']]);
    eq(X.lines(ix, 6, 7, {})[0].map(t => t[0]), ['op', '', 'prop', 'op', 'num'], 'a continuation far from its first line');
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
    eq(ir.top.devices.length, 3, '.control lines are not devices');
    eq(run('T\nR1 a 0 1\nV1 a 0 1\n.end\nR99 after the end').ir.top.devices.length, 2, 'a line after .end is ignored');
    near(dev(ir.top, 'C1').valueNum, 10e-9, 'a ; comment on a continuation line');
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
  test('schematic: big circuits wrap into a screen shape and use net tags; small ones keep every wire (D57)', () => {
    // 120 RC branches all fed from one bus: one step from the source, so they used to make one very tall column
    const lines = ['* bus with many branches', 'V1 bus 0 PULSE(0 1 0 1n 1n 5u 10u)'];
    for (let k = 1; k <= 120; k++) lines.push(`R${k} bus n${k} 1k`, `C${k} n${k} 0 1n`, `R${k}b n${k} out${k % 6} 10k`);
    lines.push('.tran 1u 100u', '.end');
    const ir = P.parse(lines.join('\n'), {});
    const L = S.layoutSchematic(ir.top, ir);
    const ys = L.units.map(u => u.y), xs = L.units.map(u => u.x);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    ok(h < 3 * w, `not a tall strip: ${w} wide, ${h} high`);
    ok(L.tags > 0, 'far-apart pins of the bus are joined by tags');
    const bus = L.wires.get('bus');
    ok(bus.flags.length >= 2, 'the bus is drawn in several places');
    eq(L.fails, 0, 'every group routed');
    for (const id of allSamples) {
      const { ir: sir } = runS(id);
      eq(S.layoutSchematic(sir.top, sir).tags, 0, `${id}: no tags in a small drawing`);
    }
  });
  test('schematic: a bank of parallel parts is wired down each whole column (D71)', () => {
    const lines = ['* capacitor bank', 'V1 raw 0 12', 'L1 raw p 1u', 'Rr n 0 1m'];
    for (let k = 1; k <= 40; k++) lines.push(`C${k} p n 100n`);
    for (let k = 1; k <= 25; k++) lines.push(`R${k} p a${k} 1k`, `Ra${k} a${k} b${k} 10k`, `Cb${k} b${k} n 10n`, `Rb${k} b${k} c${k % 5} 47k`);
    const ir = P.parse(lines.concat('.tran 1m', '.end').join('\n'), {});
    const L = S.layoutSchematic(ir.top, ir);
    eq(L.fails, 0, 'every wire drawn');
    const w = L.bounds.x1 - L.bounds.x0, hgt = L.bounds.y1 - L.bounds.y0;
    ok(hgt < 1.5 * w, `not one tall strip: ${w} x ${hgt}`);
    // neighbours in a column are joined by one wire piece: between them, the net's line covers the whole gap
    const caps = L.units.filter(u => u.d && /^c\d+$/.test(u.d.key)), cols = new Map();
    for (const u of caps) { if (!cols.has(u.x)) cols.set(u.x, []); cols.get(u.x).push(u); }
    const tall = [...cols.values()].find(c => c.length > 6);
    ok(tall, 'a column with more than 6 capacitors');
    tall.sort((a, b) => a.y - b.y);
    const joined = (key, a, b) => L.wires.get(key).polys.some(pts => pts.some((q, i) => i && q[0] === pts[i - 1][0] && Math.min(q[1], pts[i - 1][1]) <= a && Math.max(q[1], pts[i - 1][1]) >= b));
    for (const key of ['p', 'n']) {
      for (let i = 1; i < tall.length; i++) {
        if (tall[i].y - tall[i - 1].y > 16) continue;
        const y = u => u.y + u.pins.find(p => p.key === key).y;
        ok(joined(key, y(tall[i - 1]), y(tall[i])), `${key}: ${tall[i - 1].d.name} to ${tall[i].d.name} wired`);
      }
    }
  });
  test('schematic: neighbouring pins of one supply share a wire and a symbol (D72)', () => {
    const seg = polys => polys.flatMap(pts => pts.slice(1).map((q, i) => [pts[i], q]));
    // do two straight pieces touch?
    const touch = ([a, b], [c, d]) => Math.max(Math.min(a[0], b[0]), Math.min(c[0], d[0])) <= Math.min(Math.max(a[0], b[0]), Math.max(c[0], d[0])) &&
      Math.max(Math.min(a[1], b[1]), Math.min(c[1], d[1])) <= Math.min(Math.max(a[1], b[1]), Math.max(c[1], d[1]));
    const check = (id, c, ir) => {
      const L = S.layoutSchematic(c, ir);
      const wires = [...L.wires.values()].flatMap(w => seg(w.polys));
      const sup = L.rails.filter(r => r.kind !== 'gnd');
      let joined = 0;
      for (const r of sup) {
        const own = seg(r.polys || []);
        ok(!own.some(p => wires.some(q => touch(p, q))), `${id}: the ${r.name} wire touches no other net`);
        for (const o of sup) if (o !== r) ok(!own.some(p => seg(o.polys || []).concat([[[o.x0, o.y0], [o.x, o.y]]]).some(q => touch(p, q))), `${id}: ${r.name} keeps off other supply symbols`);
        joined += (r.polys || []).length;
      }
      // every supply pin has its symbol or is on a joined wire of its own net
      for (const u of L.units) for (const p of u.pins) {
        const rs = sup.filter(r => r.key === p.key);
        if (!rs.length) continue;
        const x = u.x + p.x, y = u.y + p.y;
        ok(rs.some(r => (r.x0 === x && r.y0 === y) || (r.polys || []).some(q => q[0][0] === x && q[0][1] === y)), `${id}: ${u.d && u.d.name} is on ${p.net}`);
      }
      return { L, sup, joined };
    };
    const ir = P.parse(['* clamp', 'VCC VCC1 0 12', 'VG g 0 5', 'M1 VCC1 g out out nch', 'D1 out VCC1 Dx', 'D2 g VCC1 Dx', 'R1 out 0 10',
      'C1 VCC1 0 1u', 'C2 VCC1 0 1u', 'C3 VCC1 0 1u', '.model nch nmos', '.model Dx d', '.tran 1m', '.end'].join('\n'), {});
    const { L, sup, joined } = check('clamp', ir.top, ir);
    ok(joined > 0, 'some are joined');
    eq(joined + sup.length, 7, 'each join saves one symbol');
    eq(sup.flatMap(r => r.devices).length, 7, 'the symbols know all their parts');
    ok(L.rails.filter(r => r.kind === 'gnd').length >= 5, 'every ground pin keeps its own symbol');
    for (const id of allSamples) { const { ir: sir } = runS(id); for (const c of [sir.top, ...Object.values(sir.subckts)]) check(id, c, sir); }
  });
  test('schematic: parts sit beside the IC pin they belong to (D75)', () => {
    // two ICs with pull-ups, decoupling, filters, a bank and a few separate parts
    const l = ['* two ICs', 'V1 P_VCC 0 5', 'V2 vin 0 12', 'Rin vin n1 10'];
    const pa = Array.from({ length: 24 }, (_, k) => `a${k + 1}`), pb = Array.from({ length: 12 }, (_, k) => `b${k + 1}`);
    l.push(`XU1 ${pa.join(' ')} CHIPA`, `XU2 ${pb.join(' ')} CHIPB`, 'Rl1 a24 b1 22', 'Rl2 a23 b2 22');
    for (let k = 1; k <= 8; k++) l.push(`Rp${k} P_VCC a${k} 4.7k`, `Cp${k} a${k} 0 1n`);
    for (let k = 9; k <= 14; k++) l.push(`Rs${k} a${k} f${k} 100`, `Cf${k} f${k} 0 10n`, `Rf${k} f${k} g${k} 1k`, `Cg${k} g${k} 0 1u`);
    for (let k = 1; k <= 9; k++) l.push(`Cb${k} a16 b6 100n`);
    for (let k = 1; k <= 12; k++) l.push(`Cd${k} P_VCC 0 100n`);
    l.push('Da 0 a18 Dz', 'Db a19 0 Dz', 'Rx1 q1 q2 1k', 'Cx1 q2 0 1n', 'Vx q1 0 1',
      `.subckt CHIPA ${pa.map((_, k) => 'p_' + (k + 1)).join(' ')}`, 'R1 p_1 p_2 1', '.ends', `.subckt CHIPB ${pb.map((_, k) => 'p_' + (k + 1)).join(' ')}`, 'R1 p_1 p_2 1', '.ends', '.model Dz d', '.tran 1m', '.end');
    const ir = P.parse(l.join('\n'), {}), L = S.layoutSchematic(ir.top, ir);
    eq(L.fails, 0, 'every wire drawn');
    const box = u => ({ x0: u.x, y0: u.y, x1: u.x + u.w, y1: u.y + u.h });
    const noOverlap = (M, what) => M.units.forEach((a, i) => M.units.slice(i + 1).forEach(b => {
      const p = box(a), q = box(b);
      ok(!(p.x0 < q.x1 && q.x0 < p.x1 && p.y0 < q.y1 && q.y0 < p.y1), `${what}: ${a.d.name} on ${b.d.name}`);
    }));
    noOverlap(L, 'automatic');
    const unit = k => L.units.find(u => u.d && u.d.key === k);
    // a net used at one IC pin only is drawn in one piece, not with name tags
    for (const k of ['a1', 'a5', 'a9', 'f9', 'g9', 'f14', 'g14', 'a18', 'a19']) eq(L.wires.get(k).flags.length, 0, `${k} is wired`);
    ok(L.tags <= 6, `few tags: ${L.tags}`);
    // room between the ICs for their name tags
    const a = box(unit('xu1')), b = box(unit('xu2'));
    ok(a.x1 + 6 <= b.x0 || b.x1 + 6 <= a.x0 || a.y1 + 3 <= b.y0 || b.y1 + 3 <= a.y0, 'the ICs stand apart');
    // a diode to ground hangs from its pin the right way round: the ground end down, whichever end it is
    for (const k of ['da', 'db']) eq(unit(k).pins.find(p => p.key === '0').dir, 'd', k);
    ok(L.rails.some(r => r.key === 'p_vcc'), 'a pull-up net ending in _VCC is a supply');
    // the user's move, kept as a step from the part's automatic place when that has changed; never onto another part
    const c = unit('cd3'), moved = S.applyEdits(L, { cd3: { x: c.x + 2, y: c.y + 60, a: [c.x, c.y] } }).units.find(u => u.d.key === 'cd3');
    eq([moved.x, moved.y], [c.x + 2, c.y + 60]);
    const old = S.applyEdits(L, { cd3: { x: 502, y: 560, a: [500, 500] } }).units.find(u => u.d.key === 'cd3');
    eq([old.x, old.y], [c.x + 2, c.y + 60], 'made in another layout');
    const u2 = unit('xu2'), u1 = unit('xu1'), M = S.applyEdits(L, { xu2: { x: u1.x + 4 + 100, y: u1.y + 4, a: [u2.x + 100, u2.y] } });
    const v2 = M.units.find(u => u.d.key === 'xu2');
    eq([v2.x, v2.y], [u2.x, u2.y], 'an old move that would put one IC on the other is dropped');
    noOverlap(M, 'edited');
  });
  test('symbols: several pins on one terminal (D64)', () => {
    const g = P.guessMap('nmos', ['D1', 'D2', 'G', 'S1', 'S2']);
    eq([g.map.d, g.map.g, g.map.s, g.joined.d, g.joined.s, g.extras], [0, 2, 3, [1], [4], []], '5-pin MOSFET grouped by name');
    const net = ['* multi-pin parts', 'X1 dr dr gt 0 0 PWRFET', 'X2 a k k DUALK', 'V1 dr 0 10', 'V2 gt 0 5', 'V3 a 0 1', 'R1 k 0 1k',
      '* netviz: X2 symbol=diode a=A k=K1,K2',
      // a vendor-style model: one MOSFET, package resistors join D1/D2 and S1/S2, a gate-source resistor of 1 MOhm
      '.subckt PWRFET D1 D2 G S1 S2', 'M1 D1 G S1 S1 nch', 'R1 D1 D2 1m', 'R2 G S1 1meg', 'R3 S1 S2 1m', '.model nch nmos', '.ends',
      '.subckt DUALK A K1 K2', 'R1 A K1 1k', 'R2 K1 K2 1m', '.ends', '.tran 1m', '.end'].join('\n');
    const ir = P.parse(net, {});
    const x2 = dev(ir.top, 'X2').asDevice;
    eq([x2.sym, x2.joined], ['diode', { k: [2] }], 'note k=K1,K2');
    const x1 = dev(ir.top, 'X1').asDevice;
    ok(x1 && x1.kind === 'mosfet' && x1.joined.d && x1.joined.s, 'D1/D2, S1/S2 found without a note: ' + JSON.stringify(x1 && x1.joined));
    const L = S.layoutSchematic(ir.top, ir);
    eq(L.fails, 0, 'every pin wired');
    for (const key of ['x1', 'x2']) {
      const u = L.units.find(v => v.d && v.d.key === key);
      eq(u.pins.length, key === 'x1' ? 5 : 3, key + ': every pin has a place');
      for (const p of u.pins.filter(q => q.joined)) {
        const m = u.pins.find(q => q.term === p.term && !q.joined);
        ok(p.dir === m.dir && (p.x === m.x || p.y === m.y) && Math.abs(p.x - m.x) + Math.abs(p.y - m.y) <= 3, `${key} ${p.name} next to ${m.name}`);
      }
    }
  });
  test('schematic: further pins of a terminal on its own net get no symbol of their own (D81)', () => {
    const net = ['* SiC switch, six source pins', 'V1 vd 0 400', 'V2 g 0 15', 'R1 vd d 10', 'RG g gx 2',
      'X1 d gx 0 0 0 0 0 0 SICFET', 'X2 d gx s s s s s ks SICFET', 'RS s 0 10m', 'RK ks 0 1',
      '.subckt SICFET DRAIN GATE SOURCE1 SOURCE2 SOURCE3 SOURCE4 SOURCE5 SOURCESENSE', 'M1 DRAIN GATE SOURCE1 SOURCE1 nch',
      'R1 SOURCE1 SOURCE2 1m', 'R2 SOURCE1 SOURCE3 1m', 'R3 SOURCE1 SOURCE4 1m', 'R4 SOURCE1 SOURCE5 1m', 'R5 SOURCE1 SOURCESENSE 1m',
      '.model nch nmos', '.ends', '.tran 1u', '.end'].join('\n');
    const ir = P.parse(net, {}), L = S.layoutSchematic(ir.top, ir);
    ok(dev(ir.top, 'X1').asDevice && dev(ir.top, 'X1').asDevice.kind === 'mosfet', 'drawn as a MOSFET');
    eq(L.fails, 0, 'every wire drawn');
    eq(L.rails.filter(r => r.devices.includes('x1')).length, 1, 'X1: one ground symbol for its six source pins');
    const u2 = L.units.find(u => u.d && u.d.key === 'x2');
    ok(u2.pins.filter(p => p.joined).length >= 4, 'X2 keeps its further source pins on the bar');
    const w = L.wires.get('s'), wk = L.wires.get('ks');
    ok(w && wk && !wk.failed.length, 'the sense pin on its own net is still wired');
  });
  test('lint: the Greek letter mu as micro (D83)', () => {
    const { d, ir } = run('T\nV1 a 0 1\nC1 a 0 1μ\nC2 a 0 2µ\nR1 a 0 1k\n.tran 1m\n.end');
    near(dev(ir.top, 'C1').valueNum, 1e-6, 'read as micro');
    const g = d.filter(x => x.rule === 'greek-mu');
    eq(g.length, 1, 'one note');
    ok(/C1/.test(g[0].message) && !/C2/.test(g[0].message), 'the micro sign µ is fine');
  });
  test('speed: long lines and long chains (D82)', () => {
    const line = 'T\nV1 a 0 PWL(' + Array.from({ length: 12000 }, (_, i) => `${i}u ${i % 2}`).join(' ') + ')\nR1 a 0 1k\n.end';
    let t0 = performance.now();
    const ir = P.parse(line, {});
    ok(performance.now() - t0 < 1000, `a ${line.length}-character PWL line read in ${Math.round(performance.now() - t0)} ms`);
    eq(dev(ir.top, 'V1').pins.length, 2);
    const chain = P.parse('T\n' + Array.from({ length: 400 }, (_, i) => `R${i} n${i} n${i + 1} 1k`).join('\n') + '\nV1 n0 0 1\n.op\n.end', {});
    t0 = performance.now();
    const L = S.layoutSchematic(chain.top, chain);
    const ms = performance.now() - t0, w = L.bounds.x1 - L.bounds.x0, h = L.bounds.y1 - L.bounds.y0;
    ok(ms < 4000, `400 resistors in a row laid out in ${Math.round(ms)} ms`);
    eq(L.fails, 0, 'every wire drawn');
    ok(w < 4 * h, `wrapped into rows, not one long line: ${w} x ${h}`);
  });
  test('schematic: moving, turning and flipping parts (D63)', () => {
    const { ir } = runS('rc_lowpass');
    const L = S.layoutSchematic(ir.top, ir);
    const r1 = L.units.find(u => u.d && u.d.key === 'r1'), c1 = L.units.find(u => u.d && u.d.key === 'c1');
    const E = S.applyEdits(L, { r1: { rot: 1, x: r1.x, y: r1.y }, c1: { x: c1.x + 10, y: c1.y + 6, flip: true } });
    eq(E.fails, 0, 'every wire routed again');
    const r1e = E.units.find(u => u.d && u.d.key === 'r1'), c1e = E.units.find(u => u.d && u.d.key === 'c1');
    eq([r1e.w, r1e.h], [r1.h, r1.w], 'a quarter turn swaps width and height');
    ok(r1e.pins.every(p => p.dir === 'u' || p.dir === 'd'), 'a lying resistor turned stands up');
    eq([c1e.x, c1e.y], [c1.x + 10, c1.y + 6], 'moved');
    eq(L.units.find(u => u.d && u.d.key === 'r1').w, r1.w, 'the automatic layout is not changed');
    eq(S.applyEdits(L, {}), L, 'no edits: the same layout');
  });
  test('schematic: an IC box larger, smaller and back (D79)', () => {
    const { ir } = run('T\nV1 vin 0 5\nX1 vin en fb gnd out pg CHIP\nR1 out fb 1k\nR2 fb 0 1k\nR3 pg out 1k\nV2 en 0 1\nR4 gnd 0 1\n.subckt CHIP vin en fb gnd out pg\nR1 vin out 1\nR2 en fb 1\nR3 pg gnd 1\n.ends\n.end');
    const L = S.layoutSchematic(ir.top, ir), at = M => M.units.find(u => u.d && u.d.key === 'x1'), a = at(L);
    const sized = (w, h, more) => S.applyEdits(L, { x1: Object.assign({ x: a.x, y: a.y, w, h }, more) });
    const big = at(sized(a.w + 10, a.h + 6));
    eq([big.w, big.h], [a.w + 10, a.h + 6], 'larger');
    eq([big.auto.w, big.auto.h], [a.w, a.h], 'knows its automatic size');
    const back = S.icFit(big.auto, a.w, a.h);
    eq([back.w, back.h, back.pins.map(p => [p.x, p.y])], [a.w, a.h, a.pins.map(p => [p.x, p.y])], 'and back to it');
    const M = sized(1, 1), s = at(M);
    ok(s.w < a.w && s.h < a.h, `smaller than automatic: ${s.w} x ${s.h}, was ${a.w} x ${a.h}`);
    eq(M.fails, 0, 'wired again');
    for (const dir of ['l', 'r']) {
      const ys = s.pins.filter(p => p.dir === dir).map(p => p.y).sort((x, y) => x - y);
      ok(ys.every((y, i) => y >= 1 && y <= s.h - 1 && (!i || y - ys[i - 1] >= 2)), dir + ': pins inside and apart: ' + ys.join(' '));
    }
    for (let h = 1; h < a.h + 3; h++) ok(S.icFit(a, 1, h).h >= h && S.icFit(a, 1, h).pins.every(p => Number.isInteger(p.y)), 'every height on the grid');
    const t = at(sized(1, 1, { rot: 1 }));
    eq([t.w, t.h], [s.h, s.w], 'keeps its size when turned');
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
  test('libraries: everything knows its lines in the included file (D76)', () => {
    const inc = '* dio\n.model DX D(IS=1n)', lib = '* amp\n.subckt AMP a y\nR1 a y 1k\nC1 y 0\n+ 10n\n.param k=2\nD1 y 0 DX\n.include dio.inc\nR2 a\n.ends AMP';
    const { ir } = run('T\nV1 a 0 1\nX1 a y AMP\nR1 y 0 1k\n.include sub\\amp.lib\n.end', { libs: { 'amp.lib': lib, 'dio.inc': inc } });
    const s = ir.subckts.amp;
    eq([s.lib, s.fileLine, s.fileEnd, s.line], ['amp.lib', 2, 10, 5], 'the block in its file; line: the .include');
    eq([dev(s, 'C1').file, dev(s, 'C1').fileLine, dev(s, 'C1').fileEnd], ['amp.lib', 4, 5], 'with its continuation line');
    eq([s.models.dx.lib, s.models.dx.fileLine, s.models.dx.fileEnd], ['dio.inc', 2, 2], 'a file included by the file');
    eq([s.params.k.lib, s.params.k.fileLine], ['amp.lib', 6]);
    ok(ir.diagnostics.some(x => x.file === 'amp.lib' && x.fileLine === 9 && x.line === 5), 'a note about the file names its line there');
    ok(!dev(ir.top, 'R1').file, 'the netlist\'s own lines name no file');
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
  test('symbols: PinRole lines place the pins of a box, with any prefix or none', () => {
    const { ir } = run('T\nX1 a b c d CHIP\n.subckt CHIP P1 P2 P3 P4\n* ABC:PinRole: OUT = P1\n* PinRole: IN = P2\n* x1:PINROLE: SUP = P3\n*PinRole: GND = P4\nR1 P1 P2 1\n.ends\n.end');
    eq(dev(ir.top, 'X1').pinRoles, ['OUT', 'IN', 'SUP', 'GND']);
    const s = S.symbolFor(dev(ir.top, 'X1'), 'v', false);
    // an IC drawn like a datasheet symbol (D62): only left and right; on the left the supply on top, the ground last
    eq(s.pins.map(p => p.name + ':' + p.dir).sort(), ['P1:r', 'P2:l', 'P3:l', 'P4:l']);
    const y = n => s.pins.find(p => p.name === n).y;
    ok(y('P3') < y('P2') && y('P2') < y('P4'), 'supply above input above ground');
    ok(y('P4') - y('P2') >= 4, 'a gap between the groups');
    ok(s.ic, 'drawn as an IC (pin numbers outside)');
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
      const fit = [...box.querySelectorAll('button')].find(b => b.textContent === 'Fit');
      ok(fit && !fit.disabled, 'zoomed in: Fit zooms out');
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
  /* ----- simulator messages (D53) ----- */
  test('sim messages: LTspice error with line and marker, shifted title', () => {
    const S = window.NetVizSim;
    const log = 'LTspice 26.0.2 for Windows\nCircuit: C:\\t\\circuit.net\nC:\\t\\circuit.net(4): This sub-circuit name is not defined.\nX1 in out nosuch\n          ^^^^^^\n';
    const p = S.problems(log, 1);
    eq(p.length, 1);
    eq(p[0].severity, 'error');
    eq(p[0].line, 3, 'one line added before the user text');
    eq(p[0].text, 'This sub-circuit name is not defined.');
    ok(/\^+/.test(p[0].context));
  });
  test('sim messages: LTspice remarks and operating-point notes', () => {
    const S = window.NetVizSim;
    const log = 'Instance "x1:M1": Length shorter than recommended for a level 1 MOSFET.\nDirect Newton iteration failed to find operating point.\nStarting Gmin stepping\nGmin stepping succeeded in finding the operating point.\nTotal elapsed time: 0.09 seconds.\n';
    const p = S.problems(log);
    eq(p.map(x => x.severity), ['warning', 'info']);
    const q = S.problems('Direct Newton iteration failed to find operating point.\nGmin stepping failed\nSource stepping failed\n');
    ok(q.every(x => x.severity === 'error'), 'no later success: errors');
  });
  test('sim messages: ngspice errors and warnings', () => {
    const S = window.NetVizSim;
    const out = 'Note: No compatibility mode selected!\nError on line 5 :\n  q1 c b e nomodel\nError: unknown subckt: x1 in out amp\nWarning: vin: no DC value, transient time 0 value used\ndoAnalyses: TRAN:  Timestep too small; time = 1e-9\nrun simulation(s) aborted\n';
    const p = S.problems(out);
    eq(p.find(x => /line 5/.test(x.text)).line, 5);
    ok(p.some(x => x.severity === 'error' && /unknown subckt/.test(x.text)));
    ok(p.some(x => x.severity === 'warning' && /no DC value/.test(x.text)));
    ok(p.some(x => /Timestep too small/.test(x.text) && x.severity === 'error'));
    ok(!p.some(x => /^Note/.test(x.text)), 'notes are not problems');
    // ngspice-47 as it really prints: details on indented lines under the message
    const log47 = "warning, can't find model 'nomodel' from line\n    q1 out in 0 nomodel\nError: unknown subckt: x1 in out nosuch\n    in line no. 3 from file circuit.cir\n    Simulation interrupted due to error!\n\nNote: No compatibility mode selected!\n";
    const r = S.problems(log47);
    eq(r.length, 2);
    eq([r[0].severity, r[0].context], ['warning', 'q1 out in 0 nomodel']);
    eq([r[1].severity, r[1].line, r[1].context], ['error', 3, '']);
  });
  test('sim messages: names point inside subcircuits first', () => {
    const S = window.NetVizSim;
    const n = S.namesIn('Instance "x1:M3": Width narrower');
    ok(n.indexOf('m3') >= 0 && n.indexOf('m3') < n.indexOf('x1'), 'm3 before x1');
    ok(S.namesIn('m.x2.m7 has a problem').includes('x2'), 'ngspice m.x2.m7 gives x2');
  });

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
