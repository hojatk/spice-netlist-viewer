# NetViz user guide

NetViz turns a SPICE netlist (ngspice or LTspice) into a schematic, a connection graph, tables and checks. It runs ngspice or LTspice for you and shows the results on the drawing and as waveforms.

It runs **in your web browser, offline**. Nothing you open is uploaded anywhere.

> This guide is also in the NetViz folder as `guide.html`, and opens from **Help ▸ User guide**.

---

## Getting started

### Two ways to open NetViz

| | Double-click `index.html` | Double-click `NetViz.bat` |
|---|---|---|
| Look at netlists: schematic, checks, tables | yes | yes |
| Load simulation results (`.raw`) | yes, up to a few hundred MB | yes, any size |
| **Run ngspice or LTspice** | no | **yes** |
| **Save** into the netlist file | no (it downloads a copy) | **yes** |
| Read included files from disk by themselves | no (add them with *Add libraries…*) | **yes** |
| Notice files changed by other programs | no | yes |

`NetViz.bat` opens NetViz in a window of its own and starts a small helper in the background. The helper uses the Python in the `python` folder that comes with NetViz, so nothing has to be installed. **Closing the NetViz window stops the helper and any simulation still running.**

**Browser:** Chrome or Edge (for `NetViz.bat`); `index.html` also works in Firefox.

### First steps
1. Double-click `NetViz.bat` (or `index.html`).
2. Load a circuit:
   - **File ▸ Open netlist…** (Ctrl+O). Any text file holding a netlist works: `.cir`, `.net`, `.sp`, `.txt`…
   - **File ▸ Samples** has small example circuits.
   - Or drop a file on the netlist box, or paste the netlist text into it.
3. The **Schematic** tab draws it. Click a part or a wire: its netlist lines light up on the left, and a details card opens.
4. To simulate, set up the simulators once (see *Simulating*), then press **▶ Simulate** (Ctrl+Enter).

NetViz remembers the netlist you were working on, in this browser on this computer.

### The window
- **Menu bar:** File, Edit, View, Simulate, Help. **Help ▸ Mouse and keys** lists every mouse action and shortcut.
- **Left: the netlist**, with tabs for the subcircuits you open. Drag the bar between the panes to resize them; double-click it for the default.
- **Right: the views:** Schematic, Graph, Checks, Nets, Devices, Library, and Output after a simulation. Tabs that do not fit go into **»**.
- **Below: the waveforms**, once there are results.
- **Status line:** title, dialect (ngspice or LTspice, detected from the netlist), counts, results file.
- **View** menu: waveforms *below* or *beside* the drawing, *netlist on top*, or *netlist and waveforms only* (like LTspice). **View ▸ Netlist** hides the netlist to give the drawing the whole width.

---

## The netlist

### Editing
- Type in the box as in any editor. **Undo / Redo:** Ctrl+Z / Ctrl+Y.
- **Find and replace:** Ctrl+F / Ctrl+H. **Aa** matches case, **Word** whole words, **.\*** regular expressions. **Replace all** is one undo step.
- **Colors:** comments, directives, names, values and models each have their own color. Switch them off with **View ▸ Colors in the netlist**.
- **Clicking a part's line** selects the part in the drawing. If it belongs to another subcircuit, the drawing opens that subcircuit first.
- **Ctrl+click** (or **F12**) on a model, subcircuit or parameter name jumps to where it is defined, also in an included file.
- The **gutter** (line numbers) shows a dot where a check found something; click it to see the message.

### Saving
- **Save** (Ctrl+S) writes the file in the open tab. It keeps the file's encoding (LTspice's UTF-16 too) and its line ends. **Save as…** (Ctrl+Shift+S) asks for a new name. **File ▸ Save all** saves every changed file.
- **●** after a name means unsaved changes.
- Saving into the file needs `NetViz.bat` and a netlist opened with **File ▸ Open netlist…**. Otherwise Save downloads a copy.

### Subcircuits in tabs
- Opening a subcircuit opens a tab with its code: double-click it in the drawing, or pick it in the list at the top right.
- A bar beside the line numbers marks the subcircuit's lines.
- Clicking a tab switches the code and the drawing together. The first tab is the netlist. **×** or a middle-click closes a tab.
- In the **Library** tab, click an included file's path to see the whole file.

### Included files (`.include`, `.lib`)
- **With `NetViz.bat`:** included files are read from disk by themselves, wherever the `.include` and `.lib` lines point (relative paths such as `..\..\lib\x.cir` too, and the files those include).
- **With `index.html`:** use **File ▸ Add libraries…** and pick the files. They are matched by file name and remembered (up to 4 MB).
- **Editing them:** type in their tab; the drawing follows. Each file has its own undo, and Ctrl+S saves it. Simulate asks to save changed included files first, because the simulators read them from disk.
- A library added with *Add libraries…* is a copy in the browser: your changes stay there, and your file on disk is not touched.
- Files with characters NetViz cannot write back (some encrypted vendor models) stay read-only.

### Changed by another program
With `NetViz.bat`, NetViz checks every few seconds whether the netlist or an included file changed on disk, and takes the new version over by itself (one undo step). If you have unsaved changes it asks: **Reload** or **Keep mine**. **⟳** next to the file name, **File ▸ Reload from disk** or **F5** reads everything again at once.

---

## The schematic

### Moving around
- **Zoom:** scroll. **Fit** (top right) shows everything.
- **Move the view:** left-drag on empty space (like LTspice), drag with the wheel button, right-drag, or hold Space and drag.
- **Open a subcircuit:** double-click it. **↑ Top** goes back.
- **Find:** type in the **Search** box: a name (`R1`, `out`), a value (`10k` also finds `10000`), or a pin (`R1.2`, `XU1.OUT`). Start with `net:`, `dev:` or `pin:` to search only those. **Enter** steps to the next match.

### Selecting
- Click a part or a wire to select it. Its lines are highlighted in the netlist and a details card opens.
- The **details card** shows the part's line, pins, value and model. For sources it names each waveform setting (PULSE, SIN, PWL…), works out frequency, duty cycle and the like, and draws a small preview. **Show in waveform panel** draws the ideal waveform, even without results.
- **Several parts:** Ctrl+click (or Shift+click), or **Ctrl+drag a box**. Dragged to the right, the box picks parts wholly inside; dragged to the left, every part it touches. **Edit ▸ Select all parts** picks everything; **Esc** lets go.

### Arranging it yourself
- **Drag** a part to move it, or all picked parts together. A part dropped on another one goes to the nearest free spot.
- **R** turns it 90° (Shift+R back), **X** flips it left–right, **Y** up–down, the **arrow keys** move it (Shift: five steps). Right-click a part for the same, and for *Back to its automatic place*.
- **IC size:** a selected IC has a handle at its bottom-right corner. Drag it to make the box larger or smaller, as small as its pins and names allow.
- Your arrangement is kept **in this browser** for that netlist; the netlist file is not changed. **Re-layout** (or **Edit ▸ Put moved parts back**) returns to the automatic layout.
- **View ▸ Left-drag on empty space** can make a plain left-drag draw the selection box instead (like KiCad).

### How NetViz lays out circuits
- **ICs:** each part sits beside the IC pin it belongs to. Parts to ground or a supply hang from the pin's wire, and series parts lie in it. Decoupling capacitors form one block per supply.
- **Supplies and ground** are drawn as symbols. In larger circuits, nets ending in VCC, VDD, GND or RTN with many connections, and any net with 20 or more, become symbols with their name.
- **Big circuits:** pins of a net that are far apart get a **blue tag with the net name** instead of one long wire, like net labels on a paper schematic. Click a tag to highlight every place the net goes. Very long chains (ladder networks) are wrapped into rows, like lines of text.
- **Parts with several pins per terminal** (a power MOSFET with D1/D2 and S1…S5, a diode with two cathodes) are drawn as one symbol. The extra pins sit beside the terminal, joined by a short bar.

### Wrong symbol?
Select the part (Ctrl+click to pick several), then click **Symbol…** (top right of the drawing, **Edit ▸ Symbol**, or right-click). Choose the symbol and which pin is which; **+ add pin** puts several pins on one terminal. NetViz writes the choice as a `* netviz:` comment line in the netlist, which SPICE ignores, so it travels with the file.

### Pictures
**File ▸ Export drawing as SVG / PNG** saves the schematic as a picture.

---

## Other views
- **Graph:** parts and nets as boxes and lines. Drag boxes to move them; **Re-layout** starts over.
- **Checks:** errors and warnings: floating nodes, a missing ground, `1M` that should be `1MEG`, wrong pin counts, voltage sources in a loop, the Greek letter μ (ngspice does not read it), and more. Click one to jump to its line.
- **Nets, Devices:** tables of every net and every part. Click a row to select it.
- **Library:** subcircuits, models, parameters, included files and simulation commands, with where each is defined.
- **Top level / Inside …** (right of the tabs): pick which circuit to show.

---

## Simulating

### Setting up (once)
1. Start NetViz with `NetViz.bat`.
2. Click **⚙** next to **▶ Simulate**.
3. Click **Find automatically**, or **Browse…** for each simulator, then **Save**:
   - ngspice: `ngspice_con.exe` in ngspice's `bin` folder (for example `C:\Spice64\bin\ngspice_con.exe`)
   - LTspice: `LTspice.exe` (older versions: `XVIIx64.exe`)

The settings are kept in `%APPDATA%\NetViz\simulators.json`.

### Running
- Press **▶ Simulate** (Ctrl+Enter). It runs the text in the netlist box, saved or not.
- **Which simulator:** by default the netlist decides (LTspice syntax → LTspice, else ngspice). The ⚙ settings can fix it to one.
- **While it runs**, the results appear as they are computed. Plot a signal to watch it grow; the button shows how far the `.tran` run has got.
- **■ Stop** ends a run. A time limit (120 s unless you change it) stops runaway ones.
- **Errors and warnings** go to the **Output** tab, which opens by itself when there are no results. Click a message to jump to its line. The full log and the command used are underneath.

### Where the results go
- As in LTspice, **next to the netlist**: `name.raw` and `name.log` beside `name.cir`. The next run replaces them.
- When there is no netlist file to put them beside (a pasted or dropped netlist), or the file cannot be written (open in another program), they stay in `%TEMP%\netviz-runs`, where the last 8 runs are kept. The Output tab says where they went.
- To keep them only in the temporary folder, untick *Save results next to the netlist* in the ⚙ settings.

### Included files when simulating
- Relative `.include` and `.lib` paths are looked up in the netlist's folder, so open the netlist with **File ▸ Open netlist…**.
- For a dropped or pasted netlist, the Output tab offers **Choose folder…** when an include is missing.
- Files added with *Add libraries…* are used too.

### Good to know
- ngspice with a `.control` block: the block decides what runs. When it has no `write` line, NetViz adds one so the results come back.
- NetViz runs a copy of your netlist. It changes only what the simulator needs: relative include paths, a title line when the first line is a part, and the Greek letter μ, written as `u` for ngspice.

---

## Results and waveforms

### Loading results
- After **▶ Simulate** they load by themselves.
- **File ▸ Load results…** (or drop a `.raw` on the page) opens results from LTspice or ngspice run elsewhere. For LTspice `.step` runs, also add the `.log`, so the runs get their names.
- Big results (hundreds of MB or GB) stay on disk with `NetViz.bat`. NetViz shows an overview that keeps every peak, and fetches full detail when you zoom in.

### On the circuit
- Wires are colored by voltage and labeled with their value. Transistors get a badge with their region (`sat`, `lin`, `off`, `act`…).
- The slider in the results bar picks the moment shown.

### Plotting
- **Click a net** (voltage) or a part (current) to add its waveform to the selected pane.
- The **Plot** box lists every signal; type to narrow the list, Enter to plot. Typing an expression such as `V(out)-V(in)` offers to plot that.
- **Add traces…** (Simulate menu, or right-click the chart), like LTspice: every signal with a filter (`V(*out*)`). Click names to build an expression line, double-click to plot at once.
- **Edit a trace:** right-click its name in the legend to change its expression or color, or to delete it.

### The waveform panel
- **Zoom:** scroll over the chart, or drag across it. **F**, a double-click or **Fit** shows everything. **Shift+scroll** moves along.
- Click the chart to set the moment shown on the circuit.
- **Panes:** **⋯ ▸ Add a plot pane below**, **⋯ ▸ Remove this pane**. Click a pane to select it; drag a trace's name to another pane to move it. Panes share the time axis.
- **□** maximizes the panel (**Esc** to go back). **⋯ ▸ Save these traces as CSV** saves a table for Excel.

### Cursors, measurements, expressions
- **Cursors:** A and B, dragged along the chart. The table under the chart shows each trace at A and B, the difference, Δt and 1/Δt.
- **Measure:** min, max, average, RMS, peak-to-peak, and for time results frequency, period, duty cycle, rise and fall time, overshoot and more. **Choose…** picks which. They are measured between A and B when the cursors are on, otherwise over the visible range.
- **Expressions:** `V(out)-V(in)`, `V(out)*I(R1)` (power), `db(V(out)/V(in))` (AC gain), `idt(I(C1))` (charge). Functions: `abs sqrt exp ln log10 sin cos tan atan sgn min max db mag re im ph ddt idt`.

---

## Mouse and keys

| Where | Action | What it does |
|---|---|---|
| Drawing | Click a part or wire | select it; with results, plot it |
| Drawing | Ctrl+click, Ctrl+drag a box | pick several parts |
| Drawing | Drag a part | move it (or all picked parts) |
| Drawing | R, Shift+R / X, Y | turn / flip the selected parts |
| Drawing | Arrow keys (Shift: 5 steps) | move the selected parts |
| Drawing | Drag the corner of a selected IC | make it larger or smaller |
| Drawing | Double-click a subcircuit | open it, with its code in a tab |
| Drawing | Scroll; wheel-button, right or Space+drag | zoom; move the view |
| Netlist | Ctrl+click a name, F12 | go to its definition |
| Netlist | Ctrl+S, Ctrl+Shift+S | save, save as |
| Netlist | Ctrl+Z, Ctrl+Y | undo, redo |
| Netlist | Ctrl+F, Ctrl+H | find, replace |
| Waveforms | Scroll, drag across; F | zoom; fit |
| Waveforms | Right-click the chart | add traces |
| Anywhere | Ctrl+Enter | simulate |
| Anywhere | Ctrl+O | open a netlist |
| Anywhere | F5 | reload the netlist and its included files |

---

## Troubleshooting

- **The page says "Scripts are not running":** it was opened in a preview (a mail program, Teams, a file preview). Save the folder to disk and open it from there.
- **▶ Simulate does not run anything:** NetViz was opened with `index.html`. Close it and double-click `NetViz.bat`.
- **`NetViz.bat` shows "NetViz needs Python 3":** the `python` folder is missing. Unzip NetViz again with all its folders.
- **"Include file not found":** open the netlist with **File ▸ Open netlist…** (so NetViz knows its folder), or use **Choose folder…** in the Output tab, or **Add libraries…**.
- **Save downloads a file instead of saving:** start NetViz with `NetViz.bat` and open the netlist with **File ▸ Open netlist…**.
- **Results did not appear next to the netlist:** the Output tab says why (no netlist file, or the `.raw` is open in another program).
- **A file window does not appear:** look behind the NetViz window or on the taskbar.
- **Something else went wrong with the helper:** its log is `%TEMP%\netviz-runs\helper.log`.
- **Check that NetViz works:** open `tests.html`; it should say "… passed, 0 failed".

---

## Sharing NetViz

1. Zip the whole `netviz` folder (right-click → *Send to* → *Compressed (zipped) folder*).
2. Send the zip. The other person unzips it and double-clicks `NetViz.bat` (or `index.html`).

The files must stay together in one folder:

| File | What it is |
|---|---|
| `index.html` | NetViz itself |
| `NetViz.bat`, `serve.py`, `rawtools.py` | Start NetViz with the helper (simulate, save, big results) |
| `python\` | Portable Python 3.15 from python.org, with its `LICENSE.txt`; used by `NetViz.bat` |
| `guide.html`, `README.md` | This guide |
| `style.css`, `*.js` | The program |
| `samples.js` | Example circuits |
| `tests.html`, `tests.js`, `test_serve.py` | Self-tests |
| `make_guide.py`, `make_versions.py` | Make `guide.html` from this guide, and the version numbers in `index.html` (for developers) |
| `LICENSE` | The license (MIT) |

### Example netlists
The samples in **File ▸ Samples** are small textbook circuits written for NetViz. For more, use the simulators' own public examples:
- **ngspice:** [example netlists in the ngspice source](https://sourceforge.net/p/ngspice/ngspice/ci/master/tree/examples/), and the [ngspice manual](https://ngspice.sourceforge.io/docs.html).
- **LTspice:** example circuits come with LTspice. Open one, choose *View → SPICE Netlist*, and open that netlist in NetViz.

---

## Privacy and limits
- **Offline and private:** everything happens on your computer. Settings, the last netlist and added libraries are kept in the browser's storage on that computer only.
- **The netlist is the source:** moving parts only changes the picture, never the circuit.
- **Supported:** ngspice and LTspice netlists, from small circuits to sheets with several hundred parts. Not supported: HSPICE and Spectre syntax, and LTspice `.asc` schematic files (open the netlist instead: in LTspice, *View → SPICE Netlist*).
- **Netlists can run programs:** an ngspice `.control` block can start other programs (`shell`). Treat netlists from unknown sources like scripts.

---

## For developers
Plain JavaScript, no build step, no dependencies.
- `python\python.exe serve.py` serves NetViz at http://127.0.0.1:8765 and runs the simulators, without opening a window. `--app` is what `NetViz.bat` uses.
- Tests: `tests.html` in the browser, and `python\python.exe test_serve.py` for the helper.
- After editing this guide, run `python\python.exe make_guide.py` to update `guide.html`.
- After changing a `.js` or `.css` file, run `python\python.exe make_versions.py`. It gives each file in `index.html` and `tests.html` a version number (`app.js?v=…`), so browsers fetch the new file instead of a stored old one.

## License
NetViz: MIT, see `LICENSE`. The Python in the `python` folder: the Python Software Foundation License, in `python\LICENSE.txt`.
