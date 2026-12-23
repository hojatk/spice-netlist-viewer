/*
 * NetViz waveform panel (milestone 4): line chart of simulation traces against time, frequency or a sweep.
 *   - one y axis per unit: traces with different units go in separate stacked charts, never a second axis
 *   - 2px lines, recessive grid, legend always shown for 2+ traces, direct end labels for up to 4
 *   - crosshair + tooltip on hover; click sets the cursor (the moment shown on the circuit)
 *   - zoom (D47): drag across the chart to zoom to that x range, double-click to show everything again,
 *     scroll (or pinch) zooms around the mouse, Shift+scroll moves a zoomed window; y follows the visible data
 * Exposes window.NetVizWave = { mount, zoomAt, panBy, clampRange, fmtTick, linTicks, logTicks }.
 */
(function (root) {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const fmtEng = v => (root.NetVizParser ? root.NetVizParser.fmtEng(v) : String(v));
  let clipSeq = 0; // unique clip-path ids across charts

  function svgEl(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    if (attrs) for (const k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'class') e.className = v;
      else if (k === 'style') e.setAttribute('style', v);
      else e.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
    return e;
  }

  function niceStep(span, count) {
    const raw = span / Math.max(count, 1);
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
  }
  // ticks are whole multiples of the step (no drift from adding the step again and again)
  function linTicks(lo, hi, count) {
    if (!(hi > lo)) return [lo];
    const step = niceStep(hi - lo, count);
    const out = [];
    for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-9 && out.length < 1000; k++) out.push(k === 0 ? 0 : k * step);
    return out;
  }
  // decades; inside one or two decades also 2 and 5 (or every digit), so a zoomed AC chart still has ticks
  function logTicks(lo, hi) {
    const decades = Math.log10(hi) - Math.log10(lo);
    const mults = decades > 2.5 ? [1] : decades > 1 ? [1, 2, 5] : [1, 2, 3, 4, 5, 6, 7, 8, 9];
    const out = [];
    for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
      for (const m of mults) { const v = m * Math.pow(10, e); if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v); }
    }
    return out;
  }

  const PREFIX = [[1e12, 'T'], [1e9, 'G'], [1e6, 'Meg'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'u'], [1e-9, 'n'], [1e-12, 'p'], [1e-15, 'f']];
  // A tick (or value) as text with enough digits to tell values `step` apart. `ref` (largest value on the axis) picks
  // one prefix for the whole axis. Coarse steps keep the usual 4-digit text, so an unzoomed chart looks as before.
  function fmtTick(v, step, ref) {
    if (!isFinite(v)) return '';
    const a = Math.max(Math.abs(ref == null ? v : ref), Math.abs(v));
    if (!(step > 0) || !(a > 0) || step / a >= 1e-3) return fmtEng(v);
    if (Math.abs(v) < step * 1e-6) return '0';
    const p = PREFIX.find(([m]) => a >= m * 0.99999);
    if (!p) return v.toExponential(2);
    const digits = Math.min(9, Math.max(0, Math.ceil(-Math.log10(step / p[0]) - 1e-9)));
    return String(parseFloat((v / p[0]).toFixed(digits))) + p[1];
  }

  /*
   * Zoom windows. full = [lo, hi] of the data, range = [a, b] shown or null for everything. With logX the
   * window is handled in decades. Results are clamped inside full; a window as wide as full becomes null.
   */
  const fwd = logX => (logX ? Math.log10 : v => v);
  const back = logX => (logX ? v => Math.pow(10, v) : v => v);
  function clampRange(full, r, logX) {
    if (!r) return null;
    const f = fwd(logX), g = back(logX);
    const A = f(full[0]), B = f(full[1]), span = B - A;
    let a = f(Math.min(r[0], r[1])), b = f(Math.max(r[0], r[1]));
    if (!isFinite(a) || !isFinite(b) || !(span > 0)) return null;
    const min = span * 1e-6; // deepest zoom: a millionth of the whole range
    if (b - a < min) { const c = (a + b) / 2; a = c - min / 2; b = c + min / 2; }
    if (b - a >= span * 0.999) return null;
    if (a < A) { b += A - a; a = A; }
    if (b > B) { a -= b - B; b = B; }
    return [g(Math.max(a, A)), g(Math.min(b, B))];
  }
  // factor < 1 zooms in, > 1 out; the x value `at` stays where it is
  function zoomAt(full, range, at, factor, logX) {
    const f = fwd(logX), g = back(logX), cur = range || full;
    const a = f(cur[0]), b = f(cur[1]), c = Math.min(Math.max(f(at), a), b);
    return clampRange(full, [g(c - (c - a) * factor), g(c + (b - c) * factor)], logX);
  }
  // move the window by `frac` of its width (positive: to the right)
  function panBy(full, range, frac, logX) {
    if (!range) return null;
    const f = fwd(logX), g = back(logX);
    const a = f(range[0]), b = f(range[1]), d = (b - a) * frac;
    return clampRange(full, [g(a + d), g(b + d)], logX);
  }

  /*
   * Measurements (D50). measure(x, y, run, a, b, logX) looks at y over x in [a, b] inside one run (x rising), with the
   * window edges interpolated. Values are weighted by time (simulators use uneven steps): min, max, pp, avg, rms.
   * Scope-style: top and base are the most common level in the upper and lower half (else max and min); edges are
   * crossings of 50% between base and top, with 40%/60% hysteresis so noise is not an edge; crossing times are
   * interpolated between samples. period from rising edges (else falling), +/- width, duty, rise 10-90%, fall 90-10%,
   * overshoot and undershoot in % of the amplitude.
   */
  function measure(x, y, r, a, b, logX) {
    const f = fwd(logX), xs = [], ys = [];
    const rising = x[r.end] >= x[r.start];
    const interp = (i, j, xv) => y[i] + ((f(xv) - f(x[i])) / (f(x[j]) - f(x[i]))) * (y[j] - y[i]);
    for (let i = r.start; i <= r.end; i++) {
      const xi = x[i], yi = y[i];
      if (!isFinite(yi) || (logX && xi <= 0)) continue;
      if (rising && i > r.start && isFinite(y[i - 1])) {
        const xp = x[i - 1];
        if (xp < a && xi > a) { xs.push(a); ys.push(interp(i - 1, i, a)); }
        if (xp < b && xi > b) { xs.push(b); ys.push(interp(i - 1, i, b)); }
      }
      if (xi >= a && xi <= b) { xs.push(xi); ys.push(yi); }
    }
    const n = xs.length;
    if (!n) return null;
    let min = Infinity, max = -Infinity;
    for (const v of ys) { if (v < min) min = v; if (v > max) max = v; }
    const out = { min, max, pp: max - min, n };
    const span = xs[n - 1] - xs[0];
    if (span > 0) {
      let s1 = 0, s2 = 0;
      for (let k = 1; k < n; k++) {
        const dt = xs[k] - xs[k - 1], y0 = ys[k - 1], y1 = ys[k];
        s1 += dt * (y0 + y1) / 2;
        s2 += dt * (y0 * y0 + y0 * y1 + y1 * y1) / 3; // exact for a straight line between samples
      }
      out.avg = s1 / span;
      out.rms = Math.sqrt(Math.max(0, s2 / span));
    } else { out.avg = ys[0]; out.rms = Math.abs(ys[0]); }
    if (!(max > min) || !(span > 0)) return out;
    // top and base
    const NB = 64, w = new Float64Array(NB), wy = new Float64Array(NB);
    const bin = v => Math.min(NB - 1, Math.max(0, Math.floor(((v - min) / (max - min)) * NB)));
    for (let k = 1; k < n; k++) { const dt = xs[k] - xs[k - 1], ym = (ys[k] + ys[k - 1]) / 2, bi = bin(ym); w[bi] += dt; wy[bi] += dt * ym; }
    let tb = NB / 2, bb = 0;
    for (let i = NB / 2; i < NB; i++) if (w[i] > w[tb]) tb = i;
    for (let i = 0; i < NB / 2; i++) if (w[i] > w[bb]) bb = i;
    const top = w[tb] >= 0.1 * span ? wy[tb] / w[tb] : max, base = w[bb] >= 0.1 * span ? wy[bb] / w[bb] : min, amp = top - base;
    Object.assign(out, { top, base, amp });
    if (!(amp > 0)) return out;
    out.over = ((max - top) / amp) * 100;
    out.under = ((base - min) / amp) * 100;
    // edges
    const L10 = base + 0.1 * amp, L50 = base + 0.5 * amp, L90 = base + 0.9 * amp, Llo = base + 0.4 * amp, Lhi = base + 0.6 * amp;
    const cross = (k, L) => xs[k - 1] + ((L - ys[k - 1]) / (ys[k] - ys[k - 1])) * (xs[k] - xs[k - 1]);
    let state = ys[0] > Lhi ? 1 : ys[0] < Llo ? -1 : 0, up50 = null, dn50 = null, t10 = null, t90 = null;
    const R = [], F = [], rises = [], falls = [];
    for (let k = 1; k < n; k++) {
      const y0 = ys[k - 1], y1 = ys[k];
      if (y1 > y0) {
        if (y0 < L10 && y1 >= L10) t10 = cross(k, L10);
        if (y0 < L50 && y1 >= L50) up50 = cross(k, L50);
        if (y0 < L90 && y1 >= L90) { if (t10 != null) rises.push(cross(k, L90) - t10); t10 = null; t90 = null; }
      } else if (y1 < y0) {
        if (y0 > L90 && y1 <= L90) t90 = cross(k, L90);
        if (y0 > L50 && y1 <= L50) dn50 = cross(k, L50);
        if (y0 > L10 && y1 <= L10) { if (t90 != null) falls.push(cross(k, L10) - t90); t90 = null; t10 = null; }
      }
      if (y1 > Lhi && state !== 1) { if (state === -1 && up50 != null) R.push(up50); state = 1; }
      else if (y1 < Llo && state !== -1) { if (state === 1 && dn50 != null) F.push(dn50); state = -1; }
    }
    const mean = list => (list.length ? list.reduce((s, v) => s + v, 0) / list.length : null);
    const per = list => (list.length >= 2 ? (list[list.length - 1] - list[0]) / (list.length - 1) : null);
    out.period = per(R) != null ? per(R) : per(F);
    out.freq = out.period ? 1 / out.period : null;
    const pos = [], neg = [];
    let j = 0;
    for (const t of R) { while (j < F.length && F[j] <= t) j++; if (j < F.length) pos.push(F[j] - t); }
    j = 0;
    for (const t of F) { while (j < R.length && R[j] <= t) j++; if (j < R.length) neg.push(R[j] - t); }
    out.wpos = mean(pos);
    out.wneg = mean(neg);
    out.duty = out.wpos != null && out.period ? (out.wpos / out.period) * 100
      : out.wpos != null && out.wneg != null ? (out.wpos / (out.wpos + out.wneg)) * 100 : null;
    out.rise = mean(rises);
    out.fall = mean(falls);
    out.edges = R.length + F.length;
    return out;
  }
  // [id, column, name, unit ('y' = the trace's unit), needs time on the x axis]
  const MEASURES = [
    ['min', 'Min', 'Minimum', 'y'], ['max', 'Max', 'Maximum', 'y'], ['avg', 'Avg', 'Average (time-weighted)', 'y'],
    ['rms', 'RMS', 'RMS (time-weighted)', 'y'], ['pp', 'P-P', 'Peak-to-peak', 'y'],
    ['freq', 'Freq', 'Frequency', 'Hz', true], ['period', 'Period', 'Period', 's', true], ['duty', 'Duty', 'Duty cycle (+ width ÷ period)', '%', true],
    ['wpos', '+Width', 'Positive pulse width (50% to 50%)', 's', true], ['wneg', '−Width', 'Negative pulse width (50% to 50%)', 's', true],
    ['rise', 'Rise', 'Rise time 10–90%', 's', true], ['fall', 'Fall', 'Fall time 90–10%', 's', true],
    ['top', 'Top', 'Top level', 'y', true], ['base', 'Base', 'Base level', 'y', true], ['amp', 'Ampl', 'Amplitude (top − base)', 'y', true],
    ['over', 'Over', 'Overshoot (% of amplitude)', '%', true], ['under', 'Under', 'Undershoot (% of amplitude)', '%', true],
  ];
  const MEAS_BY_ID = Object.fromEntries(MEASURES.map(m => [m[0], m]));
  const DEFAULT_MEASURES = ['min', 'max', 'avg', 'rms', 'pp', 'freq', 'duty'];

  /*
   * o: { x: Float64Array, xUnit, xName, logX, traces: [{key, label, y: Float64Array, unit, color, pinned}],
   *      cursor (index|null), onCursor(i), onPin(key), onRemove(key), csvName,
   *      runs: [{start, end, label}] (.step runs, end included), run (index of the run shown), allRuns, runColors,
   *      xRange ([a, b] zoom window or null), onZoom(range|null), maximized, onMaximize(on),
   *      cursors: {on, a, b} (x values of cursors A and B), onCursors({on, a, b}),
   *      measureOn, measures: [ids of MEASURES], onMeasure({on, list}) }
   * With several runs: one trace and "all runs" -> one color per run, labeled; otherwise the chosen run is drawn
   * strongly and the other runs faded in the same color.
   */
  function mount(container, o) {
    container.replaceChildren();
    const legend = h('div', { class: 'wv-legend' });
    const plotBox = h('div', { class: 'wv-plot' });
    const tip = h('div', { class: 'wv-tip', role: 'status' });
    const band = h('div', { class: 'wv-band' });
    const meas = h('div', { class: 'wv-meas', hidden: true });
    container.append(legend, plotBox, meas);
    plotBox.append(band, tip);
    // cursors A and B, and the measurement table
    let cursorsOn = !!(o.cursors && o.cursors.on), measureOn = !!o.measureOn;
    let ab = o.cursors && o.cursors.a != null && o.cursors.b != null ? { a: o.cursors.a, b: o.cursors.b } : null;
    let mlist = (o.measures || DEFAULT_MEASURES).filter(id => MEAS_BY_ID[id]);
    const x = o.x;
    const n = x.length;
    const runs = o.runs && o.runs.length ? o.runs : [{ start: 0, end: n - 1, label: '' }];
    const runIdx = Math.min(Math.max(o.run || 0, 0), runs.length - 1);
    const stepped = runs.length > 1;
    const shown = stepped && o.allRuns ? runs.map((r, i) => i) : [runIdx];        // runs drawn
    const perRunColor = stepped && o.allRuns && o.traces.length === 1 && runs.length <= 8 && o.runColors;
    const runColor = (t, ri) => (perRunColor ? o.runColors[ri % o.runColors.length] : t.color);
    let cursor = o.cursor == null ? null : Math.min(Math.max(o.cursor, 0), n - 1);

    // the whole x range of the runs drawn; a zoom window lies inside it
    let fx0 = Infinity, fx1 = -Infinity;
    for (const ri of shown) {
      const r = runs[ri];
      for (let i = r.start; i <= r.end; i++) { const v = x[i]; if (o.logX && v <= 0) continue; if (v < fx0) fx0 = v; if (v > fx1) fx1 = v; }
    }
    if (!isFinite(fx0)) fx0 = o.logX ? 1 : 0;
    if (!(fx1 > fx0)) fx1 = o.logX ? fx0 * 10 : fx0 + 1;
    const full = [fx0, fx1];
    let range = clampRange(full, o.xRange, o.logX);
    const win = () => range || full;

    // x as text; when zoomed in, with the digits the window needs
    const fmtX = (v, r = range) => {
      if (!r) return fmtEng(v) + (o.xUnit || '');
      const [a, b] = r;
      const step = o.logX ? v * (Math.pow(b / a, 1 / 1000) - 1) : (b - a) / 1000;
      return fmtTick(v, step, Math.max(Math.abs(a), Math.abs(b))) + (o.xUnit || '');
    };
    const fmtY = (v, u) => (v == null || !isFinite(v) ? '—' : fmtEng(v) + (u === 'dB' ? ' dB' : u || ''));

    // nearest index to xv inside one run (x rises within a run)
    function nearestIn(r, xv) {
      let lo = r.start, hi = r.end;
      if (hi < lo) return -1;
      if (x[hi] < x[lo]) { let best = lo; for (let i = lo; i <= hi; i++) if (Math.abs(x[i] - xv) < Math.abs(x[best] - xv)) best = i; return best; }
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (x[mid] < xv) lo = mid; else hi = mid; }
      return Math.abs(x[lo] - xv) <= Math.abs(x[hi] - xv) ? lo : hi;
    }
    const nearest = xv => nearestIn(runs[runIdx], xv);

    const fX = fwd(o.logX);
    // value of y at x = xv inside run r, on the straight line between samples (null outside the run)
    function yAt(y, r, xv) {
      let i0 = -1;
      if (x[r.end] >= x[r.start]) {
        if (xv < x[r.start] || xv > x[r.end]) return null;
        let lo = r.start, hi = r.end;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (x[mid] <= xv) lo = mid; else hi = mid; }
        i0 = lo;
      } else {
        for (let i = r.start; i < r.end; i++) if ((x[i] - xv) * (x[i + 1] - xv) <= 0) { i0 = i; break; }
        if (i0 < 0) return null;
      }
      const i1 = Math.min(i0 + 1, r.end), a = x[i0], b = x[i1], ya = y[i0], yb = y[i1];
      if (b === a) return isFinite(ya) ? ya : null;
      const v = ya + ((fX(xv) - fX(a)) / (fX(b) - fX(a))) * (yb - ya);
      return isFinite(v) ? v : null;
    }
    // what the cursor readout and the measurements list: each trace in the run shown, or each run of one trace
    const series = () => (perRunColor
      ? shown.map(ri => ({ t: o.traces[0], r: runs[ri], label: runs[ri].label || `Run ${ri + 1}`, color: runColor(o.traces[0], ri) }))
      : o.traces.map(t => ({ t, r: runs[runIdx], label: t.label, color: t.color })));
    // cursors start at 30% and 70% of the window when they are off-screen
    function ensureAB() {
      const [a, b] = win(), g = back(o.logX), fa = fX(a), fb = fX(b);
      const inside = v => v >= a && v <= b;
      if (!ab || !inside(ab.a) || !inside(ab.b)) ab = { a: g(fa + (fb - fa) * 0.3), b: g(fa + (fb - fa) * 0.7) };
    }
    if (cursorsOn) ensureAB();
    const tellCursors = () => { if (o.onCursors) o.onCursors({ on: cursorsOn, a: ab ? ab.a : null, b: ab ? ab.b : null }); };
    const tellMeasure = () => { if (o.onMeasure) o.onMeasure({ on: measureOn, list: mlist.slice() }); };

    // zoom readout, CSV and maximize, at the right end of the legend
    function tools() {
      const help = 'Scroll to zoom in and out · drag across the chart to zoom to that range · Fit, F or double-click to show everything · Shift+scroll to move when zoomed';
      // Fit: always there (like the schematic's), so getting back to the whole range never needs scrolling
      const fit = h('button', {
        type: 'button', class: 'wv-btn', disabled: !range,
        title: range ? 'Zoom out to show the whole range (F, or double-click the chart)' : 'Showing the whole range',
        onclick: () => setRange(null),
      }, 'Fit');
      fit.title += '\n' + help;
      const zoom = range
        ? [h('span', { class: 'wv-zoom', title: 'Range shown. ' + help }, `${fmtX(range[0])} – ${fmtX(range[1])}`), fit]
        : [fit];
      // the less used ones in a "⋯" menu (D66)
      const Menu = typeof NVMenu !== 'undefined' ? NVMenu : null;
      const more = Menu ? h('button', {
        type: 'button', class: 'wv-btn wv-more', title: 'More: CSV, plot panes', 'aria-label': 'More waveform tools', 'aria-haspopup': 'menu',
        onclick: (e) => Menu.dropdown(e.currentTarget, [
          { label: 'Save these traces as CSV…', action: downloadCSV },
          ...(o.moreItems ? ['sep', ...o.moreItems()] : []),
        ]),
      }, '⋯') : null;
      return h('span', { class: 'wv-tools' }, ...zoom,
        h('button', {
          type: 'button', class: 'wv-btn', 'aria-pressed': String(cursorsOn),
          title: 'Cursors A and B: drag them on the chart to read values, ΔV, Δt and 1/Δt; measurements then use the range between them',
          onclick: () => { cursorsOn = !cursorsOn; if (cursorsOn) ensureAB(); placeAB(); drawLegend(); drawMeasure(); tellCursors(); },
        }, 'Cursors'),
        h('button', {
          type: 'button', class: 'wv-btn', 'aria-pressed': String(measureOn),
          title: 'Measurements of each trace (min, max, average, RMS, frequency, duty cycle, rise time…) over the visible range or between the cursors',
          onclick: () => { measureOn = !measureOn; drawLegend(); drawMeasure(); tellMeasure(); },
        }, 'Measure'),
        o.onPlotMenu ? h('button', { type: 'button', class: 'wv-btn', title: 'Add signals or expressions to this pane (or right-click the chart)', onclick: () => o.onPlotMenu() }, 'Add traces…') : null,
        more || h('button', { type: 'button', class: 'wv-btn', title: 'Download these traces as a CSV table', onclick: downloadCSV }, 'CSV'),
        ...(!more && o.extraTools ? o.extraTools() : []),
        o.onMaximize ? h('button', {
          type: 'button', class: 'wv-btn wv-max', 'aria-pressed': String(!!o.maximized),
          'aria-label': o.maximized ? 'Restore' : 'Maximize',
          title: o.maximized ? 'Restore: back to the schematic and the netlist (Esc)' : 'Maximize: give the waveforms the whole window',
          onclick: () => o.onMaximize(!o.maximized),
        }, o.maximized ? '❐' : '□') : null);
    }

    function drawLegend() {
      if (perRunColor) {
        // one trace, every run: the legend lists the runs, each with its value at the cursor's x
        const t = o.traces[0];
        const xv = cursor != null ? x[cursor] : null;
        legend.replaceChildren(
          h('span', { class: 'wv-x' }, xv != null ? `${o.xName || 'x'} = ${fmtX(xv)}` : ''),
          h('span', { class: 'wv-item' }, h('span', { class: 'wv-name' }, t.label),
            t.pinned ? h('button', { type: 'button', class: 'wv-btn', title: 'Remove this trace', onclick: () => o.onRemove && o.onRemove(t.key) }, '×')
              : h('button', { type: 'button', class: 'wv-btn', title: 'Keep this trace when you select something else', onclick: () => o.onPin && o.onPin(t.key) }, 'Pin')),
          ...runs.map((r, ri) => h('span', { class: 'wv-item' + (ri === runIdx ? ' wv-cur' : '') },
            h('span', { class: 'wv-swatch', style: `background:${runColor(t, ri)}` }),
            h('span', { class: 'wv-name' }, r.label || `Run ${ri + 1}`),
            h('span', { class: 'wv-val' }, xv != null ? fmtY(t.y[nearestIn(r, xv)], t.unit) : ''))),
          tools());
        return;
      }
      // with several panes, a trace's name can be dragged to another pane (D59); right-click or double-click edits it (D61)
      const editable = t => o.onEditTrace && t.pinned && !String(t.key).startsWith('ideal:');
      const drag = t => Object.assign(o.dragTraces && t.pinned ? {
        draggable: 'true',
        ondragstart: e => { e.dataTransfer.setData('text/x-netviz-trace', t.key); e.dataTransfer.effectAllowed = 'move'; },
      } : {}, editable(t) ? {
        title: 'Right-click or double-click: change the expression or the color, or delete' + (o.dragTraces ? ' · drag to another pane to move it' : ''),
        oncontextmenu: e => { e.preventDefault(); o.onEditTrace(t.key); },
        ondblclick: e => { if (e.target.closest('button')) return; e.preventDefault(); o.onEditTrace(t.key); },
      } : {});
      const items = o.traces.map(t => h('span', Object.assign({ class: 'wv-item' + (o.dragTraces && t.pinned ? ' wv-drag' : '') + (editable(t) ? ' wv-edit' : '') }, drag(t)),
        h('span', { class: 'wv-swatch', style: `background:${t.color}` }),
        h('span', { class: 'wv-name' }, t.label),
        h('span', { class: 'wv-val' }, cursor != null ? fmtY(t.y[cursor], t.unit) : ''),
        t.pinned
          ? h('button', { type: 'button', class: 'wv-btn', title: 'Remove this trace', 'aria-label': 'Remove ' + t.label, onclick: () => o.onRemove && o.onRemove(t.key) }, '×')
          : h('button', { type: 'button', class: 'wv-btn', title: 'Keep this trace when you select something else', onclick: () => o.onPin && o.onPin(t.key) }, 'Pin')));
      legend.replaceChildren(
        h('span', { class: 'wv-x' }, cursor != null ? `${o.xName || 'x'} = ${fmtX(x[cursor])}` : ''),
        ...(stepped ? [h('span', { class: 'wv-run' }, runs[runIdx].label || `Run ${runIdx + 1}`)] : []),
        ...items,
        tools());
    }

    function downloadCSV() {
      const q = s => (/[",]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s);
      const head = [...(stepped ? ['run'] : []), `${o.xName || 'x'} (${o.xUnit || ''})`, ...o.traces.map(t => `${t.label} (${t.unit || ''})`)];
      const lines = [head.map(q).join(',')];
      for (const ri of shown) {
        const r = runs[ri];
        for (let i = r.start; i <= r.end; i++) lines.push([...(stepped ? [q(r.label || `Run ${ri + 1}`)] : []), x[i], ...o.traces.map(t => t.y[i])].join(','));
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
      a.download = (o.csvName || 'traces') + '.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }

    let geom = null;
    function render() {
      plotBox.querySelectorAll('svg').forEach(s => s.remove());
      geom = null;
      const W = plotBox.clientWidth, H = plotBox.clientHeight;
      if (W < 50 || H < 40 || !n) return;
      const units = [...new Set(o.traces.map(t => t.unit || ''))];
      const direct = (o.traces.length <= 4 && o.traces.length >= 2) || perRunColor;
      const M = { l: 58, r: direct ? 84 : 14, t: 8, b: 24 };
      const svg = svgEl('svg', { class: 'wv-svg', width: W, height: H, role: 'img', 'aria-label': 'Waveforms: ' + o.traces.map(t => t.label).join(', ') }, null);
      plotBox.insertBefore(svg, band);
      const defs = svgEl('defs', null, svg);
      // x scale over the window shown
      const [x0, x1] = win();
      const f = fwd(o.logX), lx0 = f(x0), lx1 = f(x1);
      const pw = W - M.l - M.r;
      const sx = v => M.l + ((f(v) - lx0) / (lx1 - lx0)) * pw;
      const inWin = v => v >= x0 && v <= x1 && !(o.logX && v <= 0);
      const panelH = (H - M.b) / units.length;
      const panels = [];
      units.forEach((unit, ui) => {
        const top = ui * panelH + M.t, bottom = (ui + 1) * panelH - 6;
        const tr = o.traces.filter(t => (t.unit || '') === unit);
        // y range of what is visible (zoomed: the samples inside the window and the values at its edges)
        let y0 = Infinity, y1 = -Infinity;
        const take = v => { if (v != null && isFinite(v)) { if (v < y0) y0 = v; if (v > y1) y1 = v; } };
        for (const t of tr) for (const ri of shown) {
          const r = runs[ri];
          for (let i = r.start; i <= r.end; i++) if (inWin(x[i])) take(t.y[i]);
          if (range) { take(yAt(t.y, r, x0)); take(yAt(t.y, r, x1)); }
        }
        if (!isFinite(y0)) { y0 = 0; y1 = 1; }
        if (y1 - y0 < 1e-15) { const c = y0; y0 = c - (Math.abs(c) * 0.1 || 1); y1 = c + (Math.abs(c) * 0.1 || 1); }
        const pad = (y1 - y0) * 0.06;
        y0 -= pad; y1 += pad;
        const sy = v => bottom - ((v - y0) / (y1 - y0)) * (bottom - top);
        panels.push({ unit, top, bottom, sy, tr });
        // grid and y ticks
        const ycount = Math.max(2, Math.floor((bottom - top) / 34)), ystep = niceStep(y1 - y0, ycount), yref = Math.max(Math.abs(y0), Math.abs(y1));
        for (const tv of linTicks(y0, y1, ycount)) {
          const yy = sy(tv);
          svgEl('line', { class: 'wv-grid', x1: M.l, x2: M.l + pw, y1: yy, y2: yy }, svg);
          svgEl('text', { class: 'wv-tick', x: M.l - 6, y: yy + 3.5, 'text-anchor': 'end' }, svg).textContent = fmtTick(tv, ystep, yref) + (unit === 'dB' ? '' : unit);
        }
        if (unit === 'dB') svgEl('text', { class: 'wv-tick', x: 4, y: top + 8 }, svg).textContent = 'dB';
        svgEl('line', { class: 'wv-axis', x1: M.l, x2: M.l + pw, y1: bottom, y2: bottom }, svg);
        // lines are clipped to the panel
        const clipId = 'wv-clip-' + (++clipSeq);
        svgEl('rect', { x: M.l - 2, y: top - 2, width: pw + 4, height: bottom - top + 4 }, svgEl('clipPath', { id: clipId }, defs));
        const lines = svgEl('g', { 'clip-path': `url(#${clipId})` }, svg);
        // traces (min/max per pixel column when there are many points)
        const ends = [];
        const pathOf = (t, r) => {
          let d = '', cnt = 0;
          for (let i = r.start; i <= r.end; i++) if (inWin(x[i])) cnt++;
          if (cnt > pw * 2) { // many points: min/max per pixel column
            let col = -1, mn = 0, mx = 0, first = true;
            const flush = () => { if (col >= 0) { d += `${first ? 'M' : 'L'}${col},${sy(mx).toFixed(1)}L${col},${sy(mn).toFixed(1)}`; first = false; } };
            for (let i = r.start; i <= r.end; i++) {
              if (!inWin(x[i])) continue;
              const c = Math.round(sx(x[i])), v = t.y[i];
              if (!isFinite(v)) continue;
              if (c !== col) { flush(); col = c; mn = mx = v; } else { if (v < mn) mn = v; if (v > mx) mx = v; }
            }
            flush();
          } else {
            // samples inside the window, plus the points where the line crosses its left and right edges
            let pen = 'M', px = null, py = 0, pin = false;
            const put = (xv, yv) => { d += `${pen}${sx(xv).toFixed(1)},${sy(yv).toFixed(1)}`; pen = 'L'; };
            const at = (xa, ya, xb, yb, e) => ya + ((f(e) - f(xa)) / (f(xb) - f(xa))) * (yb - ya);
            for (let i = r.start; i <= r.end; i++) {
              const xi = x[i], v = t.y[i];
              if ((o.logX && xi <= 0) || !isFinite(v)) { pen = 'M'; px = null; continue; }
              const inside = inWin(xi);
              if (px == null) { if (inside) put(xi, v); }
              else if (pin && inside) put(xi, v);
              else if (pin) { const e = xi > x1 ? x1 : x0; put(e, at(px, py, xi, v, e)); pen = 'M'; }
              else if (inside) { const e = px < x0 ? x0 : x1; pen = 'M'; put(e, at(px, py, xi, v, e)); put(xi, v); }
              else if (Math.min(px, xi) < x0 && Math.max(px, xi) > x1) { // one segment spans the whole window
                const e1 = px < x0 ? x0 : x1, e2 = e1 === x0 ? x1 : x0;
                pen = 'M'; put(e1, at(px, py, xi, v, e1)); put(e2, at(px, py, xi, v, e2)); pen = 'M';
              }
              px = xi; py = v; pin = inside;
            }
          }
          return d;
        };
        const lastY = (t, r) => {
          if (range) { const v = yAt(t.y, r, x1); if (v != null) return sy(v); }
          let li = r.end;
          while (li > r.start && (!isFinite(t.y[li]) || x[li] > x1)) li--;
          return sy(t.y[li]);
        };
        for (const t of tr) {
          // the chosen run last, so it is drawn on top
          for (const ri of shown.filter(k => k !== runIdx).concat(shown.includes(runIdx) ? [runIdx] : [])) {
            const faded = stepped && !perRunColor && ri !== runIdx;
            svgEl('path', { class: 'wv-line' + (faded ? ' wv-faded' : ''), d: pathOf(t, runs[ri]), stroke: runColor(t, ri) }, lines);
            if (perRunColor) ends.push({ label: runs[ri].label || `Run ${ri + 1}`, y: lastY(t, runs[ri]) });
          }
          if (!perRunColor) ends.push({ label: t.label, y: lastY(t, runs[runIdx]) });
        }
        if (direct) {
          ends.sort((a, b) => a.y - b.y);
          for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 12) ends[i].y = ends[i - 1].y + 12;
          for (const e of ends) svgEl('text', { class: 'wv-end', x: M.l + pw + 6, y: Math.min(bottom, Math.max(top + 8, e.y + 3.5)) }, svg).textContent = e.label;
        }
      });
      // x ticks (a log chart zoomed inside a decade falls back to linear ticks)
      const xcount = Math.max(2, Math.floor(pw / 90));
      let xt = o.logX ? logTicks(x0, x1) : null, xstep = null;
      if (!xt || xt.length < 3) { xt = linTicks(x0, x1, xcount); xstep = niceStep(x1 - x0, xcount); }
      const xref = Math.max(Math.abs(x0), Math.abs(x1));
      for (const tv of xt) {
        const xx = sx(tv);
        svgEl('line', { class: 'wv-grid', x1: xx, x2: xx, y1: M.t, y2: H - M.b }, svg);
        svgEl('text', { class: 'wv-tick', x: xx, y: H - 8, 'text-anchor': 'middle' }, svg).textContent = (xstep ? fmtTick(tv, xstep, xref) : fmtEng(tv)) + (o.xUnit || '');
      }
      const cursorLine = svgEl('line', { class: 'wv-cursor', y1: M.t, y2: H - M.b }, svg);
      // cursors A and B: a line with a lettered flag at the top
      const abEls = {};
      for (const k of ['a', 'b']) {
        const g = svgEl('g', { class: 'wv-ab', display: 'none' }, svg);
        svgEl('line', { x1: 0, x2: 0, y1: M.t, y2: H - M.b }, g);
        svgEl('rect', { x: -7, y: M.t, width: 14, height: 13, rx: 2 }, g);
        svgEl('text', { x: 0, y: M.t + 10, 'text-anchor': 'middle' }, g).textContent = k.toUpperCase();
        abEls[k] = g;
      }
      const hover = svgEl('g', { class: 'wv-hover', style: 'display:none' }, svg);
      const hoverLine = svgEl('line', { class: 'wv-crosshair', y1: M.t, y2: H - M.b }, hover);
      const dots = perRunColor
        ? shown.map(ri => svgEl('circle', { r: 4, fill: runColor(o.traces[0], ri), class: 'wv-dot' }, hover))
        : o.traces.map(t => svgEl('circle', { r: 4, fill: t.color, class: 'wv-dot' }, hover));
      geom = { sx, inWin, M, pw, panels, cursorLine, hover, hoverLine, dots, W, H, abEls };
      placeCursor();
      placeAB();
    }
    function placeAB() {
      if (!geom) return;
      for (const k of ['a', 'b']) {
        const g = geom.abEls[k], v = ab && ab[k];
        if (!cursorsOn || v == null || !geom.inWin(v)) { g.setAttribute('display', 'none'); continue; }
        g.removeAttribute('display');
        g.setAttribute('transform', `translate(${geom.sx(v).toFixed(1)},0)`);
      }
    }

    // the table under the chart: cursor values and measurements of each trace
    const measHead = h('div', { class: 'wv-mhead' });
    const measBody = h('div', { class: 'wv-mbody' });
    const chooser = h('details', { class: 'wv-choose' }, h('summary', { title: 'Choose the measurements shown' }, 'Choose…'),
      h('div', { class: 'wv-choose-list' },
        h('div', { class: 'wv-choose-grp' }, 'Values'),
        MEASURES.filter(m => !m[4]).map(chooseBox),
        h('div', { class: 'wv-choose-grp' }, 'Scope-style (time results)'),
        MEASURES.filter(m => m[4]).map(chooseBox)));
    function chooseBox(m) {
      return h('label', { title: m[2] }, h('input', {
        type: 'checkbox', checked: mlist.includes(m[0]),
        onchange: e => {
          const on = e.target.checked;
          mlist = MEASURES.map(q => q[0]).filter(id => (id === m[0] ? on : mlist.includes(id)));
          drawMeasure();
          tellMeasure();
        },
      }), ' ' + m[2]);
    }
    // the list opens above "Choose…" (the table sits at the bottom of the window)
    chooser.addEventListener('toggle', () => {
      if (!chooser.open) return;
      const list = chooser.querySelector('.wv-choose-list'), r = chooser.getBoundingClientRect();
      list.style.left = Math.max(8, Math.min(r.right - list.offsetWidth, innerWidth - list.offsetWidth - 8)) + 'px';
      list.style.top = Math.max(8, r.top - list.offsetHeight - 4) + 'px';
    });
    const closeChooser = e => { if (chooser.open && !chooser.contains(e.target)) chooser.open = false; };
    document.addEventListener('pointerdown', closeChooser);
    meas.append(measHead, measBody);
    let measRaf = 0;
    const measureSoon = () => { if (!measRaf) measRaf = requestAnimationFrame(() => { measRaf = 0; drawMeasure(); }); };
    function drawMeasure() {
      const show = cursorsOn || measureOn;
      if (meas.hidden === show) meas.hidden = !show;
      if (!show) return;
      const time = o.xUnit === 's', useAB = cursorsOn && ab;
      const lo = useAB ? Math.min(ab.a, ab.b) : win()[0], hi = useAB ? Math.max(ab.a, ab.b) : win()[1];
      const dx = useAB ? ab.b - ab.a : null;
      const fmtD = v => (v == null || !isFinite(v) ? '—' : fmtX(v));
      const headBits = useAB
        ? [h('b', null, 'A '), fmtD(ab.a), '   ', h('b', null, 'B '), fmtD(ab.b), '   ', h('b', null, time ? 'Δt ' : 'Δx '), fmtD(dx),
          time && dx ? ['   ', h('b', null, '1/Δt '), fmtEng(1 / Math.abs(dx)) + 'Hz'] : null]
        : [h('span', { class: 'muted' }, `Visible range ${fmtD(lo)} – ${fmtD(hi)}`)];
      measHead.replaceChildren(h('span', { class: 'wv-mrange' }, headBits.flat()),
        measureOn ? h('span', { class: 'muted' }, useAB ? ' · measured between A and B' : '') : null,
        measureOn ? chooser : null);
      const cols = measureOn ? mlist.map(id => MEAS_BY_ID[id]) : [];
      const thead = h('tr', null, h('th', null, ''),
        ...(useAB ? [h('th', null, 'A'), h('th', null, 'B'), h('th', null, 'B − A')] : []),
        ...cols.map(m => h('th', { title: m[2] + (m[4] && !time ? ' (needs time on the x axis)' : '') }, m[1])));
      const rows = series().map(s => {
        const u = s.t.unit || '';
        // below a femto is float noise around zero (fmtEng would print 3.674e-16)
        const fy = v => (v == null || !isFinite(v) ? '—' : fmtEng(Math.abs(v) < 1e-15 ? 0 : v) + (u === 'dB' ? ' dB' : u));
        const cells = [];
        if (useAB) {
          const va = yAt(s.t.y, s.r, ab.a), vb = yAt(s.t.y, s.r, ab.b);
          cells.push(fy(va), fy(vb), fy(va != null && vb != null ? vb - va : null));
        }
        if (cols.length) {
          const m = measure(x, s.t.y, s.r, lo, hi, o.logX) || {};
          for (const c of cols) {
            const v = c[4] && !time ? null : m[c[0]];
            cells.push(v == null || !isFinite(v) ? '—' : c[3] === 'y' ? fy(v) : c[3] === '%' ? parseFloat(v.toFixed(1)) + '%' : fmtEng(v) + c[3]);
          }
        }
        return h('tr', null, h('td', { class: 'wv-mname' }, h('span', { class: 'wv-swatch', style: `background:${s.color}` }), s.label),
          ...cells.map(t => h('td', null, t)));
      });
      measBody.replaceChildren(cols.length || useAB ? h('table', { class: 'wv-mtable' }, h('thead', null, thead), h('tbody', null, rows)) : '');
    }
    let raf = 0;
    const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); };

    function yOf(t, i) {
      const p = geom.panels.find(pp => pp.tr.includes(t));
      return p ? p.sy(t.y[i]) : 0;
    }
    function placeCursor() {
      if (!geom) return;
      if (cursor == null || !geom.inWin(x[cursor])) { geom.cursorLine.setAttribute('display', 'none'); return; }
      const xx = geom.sx(x[cursor]);
      geom.cursorLine.removeAttribute('display');
      geom.cursorLine.setAttribute('x1', xx);
      geom.cursorLine.setAttribute('x2', xx);
    }

    // pixel <-> x through the current window (not the last drawing, so fast wheel steps stay anchored)
    const plotPx = e => e.clientX - plotBox.getBoundingClientRect().left;
    const inPlot = px => geom && px >= geom.M.l && px <= geom.M.l + geom.pw;
    const clampPx = px => Math.min(Math.max(px, geom.M.l), geom.M.l + geom.pw);
    function xAtPx(px, r = win()) {
      const t = (px - geom.M.l) / geom.pw, f = fwd(o.logX);
      return back(o.logX)(f(r[0]) + t * (f(r[1]) - f(r[0])));
    }
    function setRange(r, lazy) {
      const next = clampRange(full, r, o.logX);
      if (!next && !range) return;
      range = next;
      if (lazy) schedule(); else render();
      drawLegend();
      if (!cursorsOn) measureSoon(); // measurements follow the visible range
      if (o.onZoom) o.onZoom(range);
    }

    // the cursor (A or B) within 6 px of the mouse, if any
    function nearAB(px) {
      if (!cursorsOn || !ab || !geom) return null;
      let best = null, bd = 7;
      for (const k of ['a', 'b']) {
        if (!geom.inWin(ab[k])) continue;
        const d = Math.abs(geom.sx(ab[k]) - px);
        if (d < bd) { bd = d; best = k; }
      }
      return best;
    }
    plotBox.addEventListener('mousemove', e => {
      if (!geom || (drag && (dragged || drag.ab))) return;
      const px = plotPx(e);
      plotBox.classList.toggle('wv-near-ab', !!nearAB(px));
      if (!inPlot(px)) { geom.hover.style.display = 'none'; tip.style.display = 'none'; return; }
      const i = nearest(xAtPx(px));
      if (i < 0 || !geom.inWin(x[i])) { geom.hover.style.display = 'none'; tip.style.display = 'none'; return; }
      const xx = geom.sx(x[i]);
      geom.hover.style.display = '';
      geom.hoverLine.setAttribute('x1', xx);
      geom.hoverLine.setAttribute('x2', xx);
      if (perRunColor) {
        const t = o.traces[0];
        const idx = shown.map(ri => nearestIn(runs[ri], x[i]));
        shown.forEach((ri, k) => { geom.dots[k].setAttribute('cx', geom.sx(x[idx[k]])); geom.dots[k].setAttribute('cy', yOf(t, idx[k])); });
        tip.replaceChildren(h('div', { class: 'wv-tipx' }, `${t.label} at ${fmtX(x[i])}`),
          ...shown.map((ri, k) => h('div', null, h('span', { class: 'wv-swatch', style: `background:${runColor(t, ri)}` }),
            `${runs[ri].label || 'Run ' + (ri + 1)}: `, h('b', null, fmtY(t.y[idx[k]], t.unit)))));
      } else {
        o.traces.forEach((t, k) => { geom.dots[k].setAttribute('cx', xx); geom.dots[k].setAttribute('cy', yOf(t, i)); });
        tip.replaceChildren(h('div', { class: 'wv-tipx' }, fmtX(x[i]) + (stepped ? ` · ${runs[runIdx].label || 'Run ' + (runIdx + 1)}` : '')),
          ...o.traces.map(t => h('div', null, h('span', { class: 'wv-swatch', style: `background:${t.color}` }), `${t.label}: `, h('b', null, fmtY(t.y[i], t.unit)))));
      }
      showTip(xx);
    });
    function showTip(xx) {
      tip.style.display = 'block';
      const w = plotBox.clientWidth;
      tip.style.left = (xx + 14 + tip.offsetWidth > w ? xx - 14 - tip.offsetWidth : xx + 14) + 'px';
      tip.style.top = '8px';
    }
    plotBox.addEventListener('mouseleave', () => { if (geom) geom.hover.style.display = 'none'; if (!drag) tip.style.display = 'none'; });

    // drag across the chart: zoom to that x range (a plain click still sets the cursor)
    let drag = null, dragged = false, preClick = null;
    plotBox.addEventListener('pointerdown', e => {
      dragged = false;
      if (e.button !== 0 || !geom) return;
      const px = plotPx(e);
      const k = nearAB(px);
      if (k) { // grab cursor A or B
        drag = { ab: k, id: e.pointerId };
        try { plotBox.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
        geom.hover.style.display = 'none';
        tip.style.display = 'none';
        return;
      }
      if (inPlot(px)) drag = { px, id: e.pointerId };
    });
    plotBox.addEventListener('pointermove', e => {
      if (!drag || !geom) return;
      const px = clampPx(plotPx(e));
      if (drag.ab) { ab[drag.ab] = xAtPx(px); placeAB(); measureSoon(); return; }
      if (!dragged && Math.abs(px - drag.px) < 5) return;
      if (!dragged) { dragged = true; try { plotBox.setPointerCapture(drag.id); } catch (err) { /* pointer already gone */ } }
      const a = Math.min(px, drag.px), b = Math.max(px, drag.px);
      band.style.cssText = `display:block;left:${a}px;width:${b - a}px;top:${geom.M.t}px;height:${geom.H - geom.M.b - geom.M.t}px`;
      geom.hover.style.display = 'none';
      const r = [xAtPx(a), xAtPx(b)];
      tip.replaceChildren(h('div', null, `Zoom to ${fmtX(r[0], r)} – ${fmtX(r[1], r)}`));
      showTip(b);
    });
    const endDrag = e => {
      if (!drag) return;
      const d = drag;
      drag = null;
      if (d.ab) { dragged = true; drawMeasure(); tellCursors(); return; } // the click that follows does not move the moment
      band.style.display = 'none';
      if (!dragged || !geom || e.type === 'pointercancel') { dragged = false; return; }
      tip.style.display = 'none';
      const px = clampPx(plotPx(e));
      setRange([xAtPx(Math.min(px, d.px)), xAtPx(Math.max(px, d.px))]);
    };
    plotBox.addEventListener('pointerup', endDrag);
    plotBox.addEventListener('pointercancel', endDrag);
    plotBox.addEventListener('click', e => {
      if (dragged) { dragged = false; return; }
      if (e.detail <= 1) preClick = cursor; // a double-click puts the cursor back where it was
      if (!geom) return;
      const px = plotPx(e);
      if (!inPlot(px)) return;
      const i = nearest(xAtPx(px));
      if (i < 0) return;
      cursor = i;
      placeCursor();
      drawLegend();
      if (o.onCursor) o.onCursor(i);
    });
    // double-click: show the whole range again
    plotBox.addEventListener('dblclick', e => {
      if (!range) return;
      e.preventDefault();
      if (preClick != null && preClick !== cursor) { cursor = preClick; if (o.onCursor) o.onCursor(cursor); }
      setRange(null);
    });
    // scroll (with or without Ctrl, or a pinch): zoom in and out around the mouse, like the schematic;
    // Shift+scroll or a sideways swipe: move a zoomed window
    plotBox.addEventListener('wheel', e => {
      if (!geom) return;
      const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY), move = e.shiftKey || sideways;
      const zoomKey = !move || e.ctrlKey || e.metaKey;
      if (!zoomKey && !range) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1; // lines or pages -> pixels
      if (zoomKey) setRange(zoomAt(full, range, xAtPx(clampPx(plotPx(e))), Math.exp(e.deltaY * unit * 0.002), o.logX), true);
      else setRange(panBy(full, range, ((sideways ? e.deltaX : e.deltaY) * unit) / geom.pw, o.logX), true);
    }, { passive: false });

    // right-click on the chart: add traces (like LTspice) (D61)
    plotBox.addEventListener('contextmenu', e => { if (o.onPlotMenu) { e.preventDefault(); o.onPlotMenu(); } });
    // F (mouse over the chart, not typing): fit the whole range
    let hover = false;
    plotBox.addEventListener('pointerenter', () => { hover = true; });
    plotBox.addEventListener('pointerleave', () => { hover = false; });
    const onKey = e => {
      if (!hover || e.ctrlKey || e.metaKey || e.altKey || (e.key !== 'f' && e.key !== 'F')) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (!range) return;
      e.preventDefault();
      setRange(null);
    };
    document.addEventListener('keydown', onKey);

    const ro = new ResizeObserver(schedule);
    ro.observe(plotBox);
    drawLegend();
    drawMeasure();
    render();
    return {
      setCursor(i) { cursor = i; placeCursor(); drawLegend(); },
      // the zoom of another pane (panes share the x axis); does not report back through onZoom
      setRange(r) {
        const next = clampRange(full, r, o.logX);
        if (!next && !range) return;
        if (next && range && next[0] === range[0] && next[1] === range[1]) return;
        range = next;
        schedule();
        drawLegend();
        if (!cursorsOn) measureSoon();
      },
      destroy() {
        ro.disconnect();
        document.removeEventListener('pointerdown', closeChooser);
        document.removeEventListener('keydown', onKey);
        if (raf) cancelAnimationFrame(raf);
        if (measRaf) cancelAnimationFrame(measRaf);
        raf = measRaf = 0;
      },
    };
  }

  root.NetVizWave = { mount, zoomAt, panBy, clampRange, fmtTick, linTicks, logTicks, measure, MEASURES, DEFAULT_MEASURES };
})(typeof window !== 'undefined' ? window : globalThis);
