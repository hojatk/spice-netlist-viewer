/* Sample netlists for the viewer and the tests. Exposes window.NETVIZ_SAMPLES. */
(function (root) {
  'use strict';
  root.NETVIZ_SAMPLES = [
    {
      id: 'rc_lowpass', name: 'RC low-pass filter (ngspice)',
      text: String.raw`RC low-pass filter
V1 in 0 DC 0 AC 1 SIN(0 1 1k)
R1 in out 1k
C1 out 0 159n
.ac dec 20 10 100k
.tran 10u 5m
.end
`,
    },
    {
      id: 'cs_amp', name: 'NMOS common-source amplifier, with parameters',
      text: String.raw`NMOS common-source amplifier
.param rd=10k wn=2u lch=180n
VDD vdd 0 DC 1.8
VIN in 0 DC 0.7 AC 1
RD vdd out {rd}
M1 out in 0 0 nch W={wn} L={lch}
CL out 0 1p
.model nch nmos (level=1 vto=0.45 kp=200u lambda=0.05)
.op
.ac dec 10 1k 10G
.end
`,
    },
    {
      id: 'opamp', name: 'Two-stage op-amp in a subcircuit',
      text: String.raw`Two-stage Miller op-amp testbench
.subckt opamp inp inn out vdd vss
* input pair
M1 n1 inn tail vss nch W=4u L=1u
M2 n2 inp tail vss nch W=4u L=1u
* current-mirror load
M3 n1 n1 vdd vdd pch W=8u L=1u
M4 n2 n1 vdd vdd pch W=8u L=1u
* tail current and bias
M5 tail bias vss vss nch W=2u L=1u
M8 bias bias vss vss nch W=2u L=1u
IB vdd bias 20u
* second stage
M6 out n2 vdd vdd pch W=32u L=0.5u
M7 out bias vss vss nch W=8u L=1u
CC n2 out 1p
.ends opamp

VDD vdd 0 1.8
VSS vss 0 0
VCM cm 0 0.9
VIN inp cm AC 1 SIN(0 1m 1k)
X1 inp out out vdd vss opamp
CL out 0 2p
.model nch nmos (level=1 vto=0.5 kp=120u)
.model pch pmos (level=1 vto=-0.5 kp=40u)
.ac dec 10 1 1G
.end
`,
    },
    {
      id: 'bjt_ce', name: 'BJT common-emitter amplifier',
      text: String.raw`BJT common-emitter amplifier
VCC vcc 0 12
VS src 0 AC 1 SIN(0 10m 1k)
RS src b1 1k
C1 b1 base 10u
R1 vcc base 47k
R2 base 0 10k
RC vcc col 4.7k
RE emit 0 1k
CE emit 0 100u
Q1 col base emit q2n3904
C2 col out 10u
RL out 0 10k
.model q2n3904 npn (is=6.7f bf=416 vaf=74)
.tran 10u 5m
.end
`,
    },
    {
      id: 'buck', name: 'Buck converter with a switch and diode',
      text: String.raw`Buck converter (12 V to 5 V)
VIN vin 0 12
VG gate 0 PULSE(0 10 0 10n 10n 4.1u 10u)
S1 vin sw gate 0 swmod
D1 0 sw dmod
L1 sw out 22u
C1 out 0 100u
RLOAD out 0 5
.model swmod sw (vt=5 vh=0.5 ron=10m roff=10meg)
.model dmod d (is=1n rs=10m)
.tran 10n 2m uic
.end
`,
    },
    {
      id: 'lt_opamp', name: 'LTspice export: inverting amplifier',
      text: String.raw`* C:\Users\me\Documents\LTspice\filter_opamp.asc
V1 N001 0 5
V2 0 N003 5
V3 IN 0 SINE(0 1 1k) AC 1
R1 N002 IN 10k
R2 OUT N002 100k
C1 OUT N002 100p
XU1 0 N002 N001 N003 OUT LT1001
C2 N001 0 1µ Rser=10m
.tran 0 5m 0 1µ
.lib LTC.lib
.backanno
.end
`,
    },
    {
      id: 'nested', name: 'Nested subcircuits with parameters',
      text: String.raw`Nested subcircuits with parameters
.param vsup=3.3
.subckt inv in out vdd vss params: wn=1u wp=2u
MP out in vdd vdd pch W={wp} L=0.18u
MN out in vss vss nch W={wn} L=0.18u
.ends inv
.subckt buf2 a y vdd vss
X1 a mid vdd vss inv wn=1u wp=2u
X2 mid y vdd vss inv params: wn=4u wp=8u
.ends buf2
VDD vdd 0 {vsup}
VIN in 0 PULSE(0 {vsup} 1n 0.1n 0.1n 5n 10n)
XB in out vdd 0 buf2
CL out 0 10f
.model nch nmos (level=1 vto=0.4 kp=300u)
.model pch pmos (level=1 vto=-0.4 kp=100u)
.tran 0.05n 40n
.end
`,
    },
    {
      id: 'controlled', name: 'Controlled and behavioral sources (E, G, F, H, B)',
      text: String.raw`Controlled and behavioral sources
VIN in 0 SIN(0 1 1k)
RIN in 0 1k
E1 e_out 0 in 0 10
RE e_out 0 1k
G1 0 g_out in 0 1m
RG g_out 0 1k
VSENSE in sense 0
RS sense 0 100
F1 0 f_out VSENSE 5
RF f_out 0 1k
H1 h_out 0 VSENSE 100
RH h_out 0 1k
B1 b_out 0 V=V(in)*V(in) + I(VSENSE)*10
RB b_out 0 1k
E2 poly_out 0 POLY(2) in 0 e_out 0 0 1 0.5
RP poly_out 0 1k
.tran 10u 3m
.end
`,
    },
    {
      id: 'transformer', name: 'Transformer (coupled inductors)',
      text: String.raw`Coupled-inductor transformer
V1 pri 0 SIN(0 10 50)
R1 pri p1 1
L1 p1 0 10m
L2 s1 s2 1m
K1 L1 L2 0.99
RL s1 s2 100
RG s2 0 1meg
.tran 10u 60m
.end
`,
    },
    {
      id: 'xspice', name: 'ngspice XSPICE digital gate',
      text: String.raw`XSPICE digital gate with A devices
VA a 0 PULSE(0 5 0 1n 1n 50u 100u)
VB b 0 PULSE(0 5 0 1n 1n 25u 50u)
AADC [a b] [da db] adc1
AAND [da db] dy and1
ADAC [dy] [y] dac1
RL y 0 1k
.model adc1 adc_bridge (in_low=1 in_high=2)
.model and1 d_and (rise_delay=1n fall_delay=1n)
.model dac1 dac_bridge (out_low=0 out_high=5)
.tran 1u 200u
.end
`,
    },
    {
      id: 'lt_driver', name: 'LTspice export: gate driver with power MOSFET',
      text: String.raw`* C:\sim\gate_driver.asc
V1 N001 0 12
V2 IN 0 PULSE(0 5 0 10n 10n 5u 10u)
A1 IN 0 0 0 0 0 N003 0 BUF Vhigh=10 Td=20n
R1 N003 N002 10
M1 N004 N002 0 IRF530
L1 N001 N004 100µ Rser=50m
D1 N004 N001 MBR745
C1 N002 0 1n
.model D D
.lib C:\Users\me\AppData\Local\LTspice\lib\cmp\standard.dio
.model NMOS NMOS
.model PMOS PMOS
.lib C:\Users\me\AppData\Local\LTspice\lib\cmp\standard.mos
.tran 100u
.backanno
.end
`,
    },
    {
      id: 'buggy', name: 'Buggy netlist (shows the checks)',
      text: String.raw`Buggy netlist for trying the checks
VDD vdd 0 5
VDD2 vdd 0 3.3
R1 vdd a 1M
R2 a 0 10k
M1 out gate 0 0 nfet
C1 gate a 1p
RD vdd out 10k
R2 out b 1k
I1 vdd c 1m
C2 c 0 1n
C3 out 0 100
X1 a out amp
R3 vdd dangling 1k
R4 b 0 0
.subckt amp in out vdd
RA in out 1k
RB out vdd 1k
.ends amp
.subckt unused_block x y
RX x y 1k
.ends
.param unused_p=1
.end
`,
    },
    {
      id: 'edge', name: 'Continuation lines, comments and mixed case',
      text: String.raw`Continuation lines, comments and mixed case
* full-line comment
V1 IN 0 DC 1 ; inline comment
r1 in mid
+ 2.2k
C1 MID 0
+ 10n $ ngspice inline comment
.control
run
plot v(mid)
.endc
.tran 1u 1m
.end
R99 this line is after .end and is ignored
`,
    },
    {
      id: 'lt_rc_step', name: 'LTspice export: RC filter with .step (3 runs)',
      text: String.raw`* C:\Users\me\Documents\LTspice\rc_step.asc
V1 in 0 PULSE(0 1 0 1u 1u 5m 10m)
R1 in out {R}
C1 out 0 1µ
.param R=1k
.step param R list 1k 2k 5k
.tran 10m
.backanno
.end
`,
    },
  ];

  /*
   * Demo simulation results (computed here, not from a real simulator) so the overlay can be tried
   * without ngspice or LTspice. rc_lowpass -> ngspice ASCII .raw; lt_opamp -> LTspice binary .raw.
   */
  const enc = s => new TextEncoder().encode(s);
  function utf16(s) {
    const out = new Uint8Array(s.length * 2);
    for (let i = 0; i < s.length; i++) { out[2 * i] = s.charCodeAt(i) & 255; out[2 * i + 1] = s.charCodeAt(i) >> 8; }
    return out;
  }
  const e15 = v => v.toExponential(15);

  function rcLowpassRaw() {
    const R = 1e3, C = 159e-9, f = 1e3, N = 501, T = 5e-3, sub = 20;
    const vin = t => Math.sin(2 * Math.PI * f * t);
    const rows = [];
    let out = 0;
    for (let k = 0; k < N; k++) {
      const t = (k * T) / (N - 1);
      rows.push([t, vin(t), out, -(vin(t) - out) / R]);
      const h = T / (N - 1) / sub;
      for (let s = 0; s < sub; s++) { // RK2 on dv/dt = (vin - v) / RC
        const tt = t + s * h;
        const k1 = (vin(tt) - out) / (R * C), k2 = (vin(tt + h) - (out + h * k1)) / (R * C);
        out += (h * (k1 + k2)) / 2;
      }
    }
    const plot = (name, vars, data) => [
      'Title: RC low-pass filter', 'Date: Sat Dec  5 10:00:00  2026', 'Plotname: ' + name, 'Flags: real',
      'No. Variables: ' + vars.length, 'No. Points: ' + data.length, 'Variables:',
      ...vars.map((v, i) => `\t${i}\t${v[0]}\t${v[1]}`), 'Values:',
      ...data.map((r, p) => ` ${p}\t${e15(r[0])}\n` + r.slice(1).map(x => `\t${e15(x)}`).join('\n')), '', '',
    ].join('\n');
    const text = plot('Operating Point', [['in', 'voltage'], ['out', 'voltage'], ['v1#branch', 'current']], [[0, 0, 0]]) +
      plot('Transient Analysis', [['time', 'time'], ['in', 'voltage'], ['out', 'voltage'], ['v1#branch', 'current']], rows);
    return enc(text).buffer;
  }

  function ltOpampRaw() {
    const N = 201, T = 5e-3;
    const names = [['time', 'time'], ['V(n001)', 'voltage'], ['V(n003)', 'voltage'], ['V(in)', 'voltage'], ['V(n002)', 'voltage'], ['V(out)', 'voltage'], ['I(R1)', 'device_current'], ['I(R2)', 'device_current']];
    const header = [
      'Title: * C:\\Users\\me\\Documents\\LTspice\\filter_opamp.asc', 'Date: Sat Dec  5 10:00:00 2026', 'Plotname: Transient Analysis',
      'Flags: real forward', 'No. Variables: ' + names.length, 'No. Points: ' + N, 'Offset:   0.0000000000000000e+000',
      'Command: Linear Technology Corporation LTspice XVII', 'Variables:', ...names.map((v, i) => `\t${i}\t${v[0]}\t${v[1]}`), 'Binary:', '',
    ].join('\n');
    const h = utf16(header);
    const row = 8 + 4 * (names.length - 1);
    const buf = new ArrayBuffer(h.length + N * row);
    new Uint8Array(buf).set(h, 0);
    const dv = new DataView(buf);
    let off = h.length;
    for (let k = 0; k < N; k++) {
      const t = (k * T) / (N - 1);
      const vin = Math.sin(2 * Math.PI * 1e3 * t);
      const vout = -10 * Math.sin(2 * Math.PI * 1e3 * t - 0.063); // gain -10, small lag from the 100p feedback cap
      const vneg = -vout / 1e5;                                   // virtual ground: tiny error voltage
      const vals = [5, -5, vin, vneg, vout, (vneg - vin) / 1e4, (vout - vneg) / 1e5];
      dv.setFloat64(off, t, true); off += 8;
      for (const v of vals) { dv.setFloat32(off, v, true); off += 4; }
    }
    return buf;
  }

  // LTspice .step: the three runs (R = 1k, 2k, 5k) one after another in one plot, flagged "stepped"
  function ltRcStepRaw() {
    const N = 201, T = 10e-3, Rs = [1e3, 2e3, 5e3], C = 1e-6;
    const names = [['time', 'time'], ['V(in)', 'voltage'], ['V(out)', 'voltage'], ['I(C1)', 'device_current'], ['I(R1)', 'device_current'], ['I(V1)', 'device_current']];
    const header = [
      'Title: * C:\\Users\\me\\Documents\\LTspice\\rc_step.asc', 'Date: Sun Dec  6 10:00:00 2026', 'Plotname: Transient Analysis',
      'Flags: real forward stepped', 'No. Variables: ' + names.length, 'No. Points: ' + N * Rs.length, 'Offset:   0.0000000000000000e+000',
      'Command: Linear Technology Corporation LTspice XVII', 'Variables:', ...names.map((v, i) => `\t${i}\t${v[0]}\t${v[1]}`), 'Binary:', '',
    ].join('\n');
    const h = utf16(header);
    const row = 8 + 4 * (names.length - 1);
    const buf = new ArrayBuffer(h.length + N * Rs.length * row);
    new Uint8Array(buf).set(h, 0);
    const dv = new DataView(buf);
    let off = h.length;
    for (const R of Rs) {
      const tau = R * C, v5 = 1 - Math.exp(-5e-3 / tau);
      for (let k = 0; k < N; k++) {
        const t = (k * T) / (N - 1);
        const vin = t < 5e-3 ? 1 : 0;
        const vout = t < 5e-3 ? 1 - Math.exp(-t / tau) : v5 * Math.exp(-(t - 5e-3) / tau);
        const i = (vin - vout) / R;
        dv.setFloat64(off, t, true); off += 8;
        for (const v of [vin, vout, i, i, -i]) { dv.setFloat32(off, v, true); off += 4; }
      }
    }
    return buf;
  }

  root.NETVIZ_DEMO_RESULTS = {
    rc_lowpass: { name: 'rc_lowpass.raw (demo, ngspice format)', make: rcLowpassRaw },
    lt_opamp: { name: 'filter_opamp.raw (demo, LTspice format)', make: ltOpampRaw },
    lt_rc_step: { name: 'rc_step.raw (demo, LTspice .step)', make: ltRcStepRaw },
  };
})(typeof window !== 'undefined' ? window : globalThis);
