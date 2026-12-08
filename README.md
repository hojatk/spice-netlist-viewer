# Netlist Viewer (NetViz)

Turns a SPICE netlist (ngspice or LTspice) into a schematic, a connection graph, tables and checks. It can also show simulation results (`.raw` files) on the drawing and as waveforms.

It runs **entirely in your web browser, offline**. No install, no server, no internet. Nothing you open is uploaded anywhere.

---

## Sending it to someone

1. Zip the whole `netviz` folder (right-click the folder → *Send to* → *Compressed (zipped) folder*).
2. Send the zip file (email, Teams, USB stick…).
3. The other person unzips it and double-clicks `index.html`.

All of these files must stay together in one folder:

| File | What it is |
|---|---|
| `index.html` | The page: open this one |
| `style.css` | Look of the page |
| `parser.js`, `lint.js`, `graph.js`, `schematic.js`, `raw.js`, `wave.js`, `expr.js`, `app.js` | The program |
| `samples.js` | Example circuits |
| `tests.html`, `tests.js` | Self-test (optional: open `tests.html` to check everything works) |
| `README.md` | This file |
| `LICENSE` | MIT license |

**Browser:** Chrome, Edge or Firefox (current versions).

> If the page says **"Scripts are not running"**, it was opened in a preview window (for example inside a mail program, Teams, or an app's file preview). Save the folder to disk and open `index.html` in a real browser.

---

## Quick start

1. Open `index.html`.
2. Load a circuit, by any of these:
   - choose one under **Load a sample…**;
   - click **Open file…** (`.cir`, `.net`, `.sp`, `.spi`, `.txt`…);
   - drop the file onto the netlist box on the left;
   - paste the netlist text into the box.
3. The **Schematic** tab draws it. Click a device or wire to select it; its netlist lines are highlighted on the left and a details card opens.

The netlist you were working on is remembered when you open the page again (in this browser, on this computer).

### Examples
The samples in **Load a sample…** are small textbook circuits written for this tool (no real product or customer designs). For more, use the simulators' own public examples:

- **ngspice:** example netlists in the ngspice source, [ngspice/examples on SourceForge](https://sourceforge.net/p/ngspice/ngspice/ci/master/tree/examples/) (open a `.cir` or `.sp` file, then copy the text into the netlist box, or download it and use **Open file…**). The [ngspice manual](https://ngspice.sourceforge.io/docs.html) has more.
- **LTspice:** example circuits are installed together with LTspice. Open one in LTspice, choose *View → SPICE Netlist*, and copy the text into the netlist box (or open the `.net` file LTspice writes next to the `.asc`).

---

## What you can do

### Look at the circuit
- **Schematic:** drag to pan, scroll to zoom, **Fit** to see everything. Double-click a subcircuit block to open its inside; **↑ Top level** goes back.
- **Graph:** devices and nets as boxes and lines; drag boxes to move them, **Re-layout** to start over.
- **Checks:** warnings and errors (floating nodes, missing ground, `1M` that should be `1MEG`, wrong pin counts…). Click one to jump to the line.
- **Nets / Devices / Library:** tables of every net, every device, and the models, subcircuits, parameters and include files.
- **Showing:** pick which subcircuit to show.
- **Hide netlist:** gives the drawing the whole width.
- **Export SVG / Export PNG:** save the schematic as a picture.

### Find things
Type in the **Search** box: a name (`R1`, `out`), a value (`10k` also finds `10000`), or a pin (`R1.2`, `XU1.OUT`). Start with `net:`, `dev:` or `pin:` to search only those. **Enter** goes to the next match, **Shift+Enter** to the previous one.

### Details card
Selecting a device shows its netlist line, pins, value and model. For sources it lists the waveform settings by name (PULSE, SIN, PWL…), works out off time, frequency, duty cycle and peak-to-peak, and draws a small preview with the timing marked (hover it to read values). **Show in waveform panel** draws the ideal waveform, even without simulation results.

### In the netlist box
- Clicking a line selects that device in the drawing.
- **Ctrl+click** (or **F12**) on a model, subcircuit or parameter name jumps to where it is defined.

### Library files (`.include` / `.lib`)
Click **Add libraries…** and pick the model files the netlist includes (`.lib`, `.inc`, `.mod`, `.sub`, LTspice `.bjt`/`.mos`/`.dio`…). They are matched by file name. The **Library** tab shows which includes were found. Browsers cannot read files by their path, so they must be added once this way; they are then remembered (up to 4 MB).

### Wrong symbol?
Select the device (Ctrl+click to pick several), click **Symbol…**, choose the symbol and which pin is which. This writes a `* netviz:` comment line into the netlist, which SPICE ignores, so the choice travels with the file.

### Simulation results
1. Run the simulation in LTspice or ngspice; it writes a `.raw` file.
2. Click **Load results…** (or drop the `.raw` onto the page). For LTspice `.step` runs, also add the `.log` file so the runs get their names.
3. Wires are colored by voltage and labeled with their value. Hover a wire to read it; transistors get a badge with their region (`sat`, `lin`, `off`, `act`…).
4. The slider in the results bar picks the moment shown. **Plot a signal…** plots any trace from the file.

The RC filter, LTspice inverting amplifier and `.step` samples have **Load demo results** to try this without a simulator.

### Waveform panel
- Click a net (voltage) or device (current) to see its waveform; **Pin** keeps a trace while you select others.
- Drag across the chart to **zoom** to that time range; double-click or **Reset zoom** to see all; **Ctrl+scroll** zooms, **Shift+scroll** moves along.
- Click the chart to set the moment shown on the circuit.
- Drag the bar above the panel to make it taller or shorter; **Maximize** gives it the whole window (**Esc** to go back).
- **CSV** saves the traces as a table for Excel.

### Cursors, measurements and expressions
- **Cursors:** turns on cursors A and B; drag them along the chart. The table under the chart shows each trace's value at A and at B, the difference, and Δt and 1/Δt (a frequency).
- **Measure:** adds measurements to that table, like an oscilloscope: min, max, average, RMS, peak-to-peak, and (for time results) frequency, period, duty cycle, pulse widths, rise and fall time (10–90%), top, base, amplitude, overshoot and undershoot. **Choose…** picks which ones; the choice is remembered. They are measured between A and B when the cursors are on, otherwise over the visible (zoomed) range.
- **Expression** box in the results bar: type math on the signals and press Enter, for example `V(out)-V(in)`, `V(out)*I(R1)` (power, in W), `db(V(out)/V(in))` (gain of an AC result), `idt(I(C1))` (charge). Signals: `V(net)`, `V(a,b)`, `I(R1)`, `Ic(Q1)`, or a trace name from the file. Functions: `abs sqrt exp ln log10 sin cos tan atan sgn min max db mag re im ph ddt idt`. Hover the box for the full list. Expressions are not saved: they last until the results are cleared.

Measurements use the simulator's sample points (with straight lines between them); a coarse time step gives coarse rise times.

---

## Good to know

- **Offline and private:** everything happens in the browser. Settings, the last netlist and library files are kept in the browser's own storage on that computer only.
- **View only:** the drawing cannot be edited; the netlist text is the source.
- **Supported:** ngspice and LTspice syntax, circuits up to roughly 100 devices for good drawings. Not supported: HSPICE and Spectre syntax, LTspice `.asc` schematic files (open the netlist instead: in LTspice, *View → SPICE Netlist*).
- **Check it works:** open `tests.html`; it should say "… passed, 0 failed".

---

## For developers (optional)

Plain JavaScript, no build step, no dependencies. To run it from a local web server instead of opening the file, start any static server in this folder, for example:

```powershell
python -m http.server 8765
```

then go to http://127.0.0.1:8765 (tests at `/tests.html`).

## License

MIT: see `LICENSE`.
