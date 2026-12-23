/* NetViz: running ngspice or LTspice through the local helper (serve.py, started by NetViz.bat), and reading their messages (D53, D54).
 * The page itself cannot start programs: the helper does it, only when NetViz is opened from it
 * (NetViz.bat does that). Opened as a file or from a web site, simulation is not available.
 */
(function () {
  'use strict';

  const fromHelper = /^https?:$/.test(location.protocol) && /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
  // while this page is open it keeps a link to the helper; NetViz.bat's helper stops when the last page closes
  if (fromHelper && window.EventSource) { try { new EventSource('/api/sim/alive'); } catch (e) { /* not the helper */ } }
  // closing (or reloading) the window: the helper may stop at once instead of waiting for a lost connection
  if (fromHelper) window.addEventListener('pagehide', () => {
    try { fetch('/api/sim/bye', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (e) { /* gone */ }
  });

  const api = async (path, body) => {
    const opt = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const r = await fetch('/api/sim/' + path, opt);
    const ct = r.headers.get('Content-Type') || '';
    if (!ct.includes('json')) throw new Error(`The helper did not answer (${r.status}).`);
    return r.json();
  };

  // Does this page come from the helper? (null when it does not; the status object when it does)
  async function helper() {
    if (!fromHelper) return null;
    try { const s = await api('status'); return s && s.helper ? s : null; } catch (e) { return null; }
  }

  // results data from the helper (a reduced .raw plus its description); null when there is none (yet)
  async function bytes(path, body) {
    const opt = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const r = await fetch('/api/sim/' + path, opt);
    if (r.status === 204) return null;
    if (!r.ok) {
      let msg = `${r.status}`;
      try { msg = (await r.json()).error || msg; } catch (e) { /* not JSON */ }
      throw new Error('The helper could not send the results: ' + msg);
    }
    let info = null;
    try { info = JSON.parse(r.headers.get('X-NetViz-Info') || 'null'); } catch (e) { /* none */ }
    return { buf: await r.arrayBuffer(), info };
  }

  /* ----- messages ----- */
  const ERR = /\b(errors?|fatal|singular matrix|time ?step too small|timestep too small|unknown (subcircuit|subckt|device|model|parameter|node)|undefined|not defined|can'?t (find|open)|cannot (find|open)|could not|couldn'?t|unable to|not found|no such|aborted|failed|too few|too many|missing|syntax)\b/i;
  const WARN = /\bwarn(ing)?s?\b/i;
  const QUIET = /^\s*(\d+ errors?|no errors|errors?: 0)\b|succeeded|completed|found by inspection|go to log-?file/i;

  // Problems in the simulator's log and console output: [{severity, text, line, context}]
  // line is the netlist line when the simulator names it (LTspice "file.net(12): ...", ngspice "Error on line 12").
  // lineShift: lines the helper added before the user's text (e.g. a title line), subtracted from simulator line numbers.
  function problems(text, lineShift) {
    const shift = lineShift || 0, out = [], seen = new Set();
    const lines = String(text || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i], t = raw.trim();
      if (!t || QUIET.test(t)) continue;
      let line = 0, severity = null, msg = t;
      let m = /\.(?:net|cir|sp|spi|cki?t)\((\d+)\):\s*(.*)$/i.exec(t); // LTspice: path\circuit.net(3): message
      if (m) { line = +m[1]; msg = m[2] || t; severity = WARN.test(msg) ? 'warning' : 'error'; }
      if (!severity && /^Instance\s+"[^"]+":/i.test(t)) severity = ERR.test(t) && !/recommended/i.test(t) ? 'error' : 'warning'; // LTspice device remarks
      if (!severity) {
        m = /\bline(?:\s+no\.?)?\s+(\d+)\b/i.exec(t);
        if (m && (ERR.test(t) || WARN.test(t))) line = +m[1];
        if (WARN.test(t) && !/\berror/i.test(t)) severity = 'warning';
        else if (ERR.test(t)) severity = 'error';
      }
      if (!severity) continue;
      // LTspice follows an error with the netlist line and a ^^^ marker under the bad part;
      // ngspice with indented lines: the bad netlist line and/or "in line no. 3 from file circuit.cir"
      let context = '';
      if (lines[i + 1] && lines[i + 2] && /^\s*\^+\s*$/.test(lines[i + 2])) { context = lines[i + 1] + '\n' + lines[i + 2]; i += 2; }
      else {
        const more = [];
        while (more.length < 3 && lines[i + 1] && /^\s+\S/.test(lines[i + 1])) more.push(lines[++i].trim());
        const at = more.findIndex(x => /\bline(?:\s+no\.?)?\s+\d+/i.test(x));
        if (at >= 0 && !line) line = +/\bline(?:\s+no\.?)?\s+(\d+)/i.exec(more[at])[1];
        context = more.filter((x, k) => k !== at && !/interrupted due to error|^while reading\b/i.test(x)).join('\n');
      }
      if (line) line = Math.max(0, line - shift);
      const key = severity + '|' + line + '|' + msg;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ severity, text: msg, line, context });
      if (out.length >= 200) break;
    }
    // a first operating-point method that failed is only a note when a later one succeeded
    if (/succeeded in finding the operating point|operating point found|\.op point found/i.test(text)) {
      for (const p of out) if (/(newton iteration|gmin stepping|source stepping) failed|failed to find (the )?(operating|\.op) point/i.test(p.text)) p.severity = 'info';
    }
    return out;
  }

  // Names a message mentions that may be devices, models or subcircuits, most precise first:
  // LTspice x1:M3 and ngspice x1.m3 / m.x1.m3 give m3 (the device inside) before x1 (the instance)
  function namesIn(text) {
    const set = new Set();
    for (const w of String(text).match(/[A-Za-z_][\w.$#:]*/g) || []) {
      const k = w.toLowerCase().replace(/[.:]+$/, '');
      set.add(k);
      const parts = k.split(/[.:]/).filter(Boolean);
      if (parts.length > 1) {
        set.add(parts[parts.length - 1]);
        set.add(parts.length > 2 && parts[0].length === 1 ? parts[1] : parts[0]);
      }
    }
    return [...set];
  }

  window.NetVizSim = { helper, api, bytes, problems, namesIn };
})();
