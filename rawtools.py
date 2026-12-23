"""NetViz: reading SPICE .raw files on disk, for the helper (D56).

The browser cannot hold results of gigabytes, so the helper reads them where they are and sends
  - an overview: every signal at a few thousand points, each slice keeping its lowest and highest value
    (so peaks and edges stay visible), in the ngspice binary .raw format NetViz already reads;
  - details: chosen signals in a time window, at screen resolution, when the user zooms in;
  - snapshots of a file that is still being written (live view while simulating).

Formats: ngspice binary (doubles) and ASCII ("Values:"), LTspice binary (UTF-16 header; time double and
traces float32 unless "double"; complex; "fastaccess" column order). One or more plots per file.
Standard library only.
"""
import array
import os
import re
import sys

SWAP = sys.byteorder != "little"  # .raw data is little-endian


def plot_type(name):
    s = str(name).lower()
    if "transient" in s:
        return "tran"
    if re.search(r"\bac\b|ac analysis", s):
        return "ac"
    if "operating point" in s:
        return "op"
    if re.search(r"\bdc\b|dc transfer", s):
        return "dc"
    if "noise" in s:
        return "noise"
    return "other"


class Plot:
    """One analysis in a .raw file."""

    def __init__(self):
        self.title = self.date = self.name = self.command = ""
        self.flags = []
        self.vars = []          # [(name, type)]
        self.header_points = 0
        self.points = 0
        self.kind = "binary"    # or "values" (ASCII)
        self.start = 0          # first data byte
        self.end = None         # byte after the data, when known
        self.sizes = (8, 8)     # bytes per value: scale, others
        self.utf16 = False
        self._x = None          # scale values (cached)
        self._x_points = 0

    @property
    def nvars(self):
        return len(self.vars)

    @property
    def complex(self):
        return "complex" in self.flags

    @property
    def fast(self):
        return "fastaccess" in self.flags

    @property
    def type(self):
        return plot_type(self.name)

    @property
    def has_scale(self):
        if self.type == "op":
            return False
        if self.type == "other":
            return bool(self.vars) and bool(re.search(r"time|frequency", self.vars[0][1]))
        return True

    @property
    def rec(self):
        s0, s1 = self.sizes
        return s0 + s1 * (self.nvars - 1)


def _parse_header(text):
    p = Plot()
    in_vars = False
    for line in re.split(r"\r?\n", text):
        if in_vars:
            m = re.match(r"^\s*(\d+)\s+(\S+)\s+(\S+)", line)
            if m:
                p.vars.append((m.group(2), m.group(3).lower()))
                continue
            if line.strip():
                in_vars = False
            else:
                continue
        m = re.match(r"^([A-Za-z. ]+):\s*(.*)$", line)
        if not m:
            continue
        key, val = m.group(1).strip().lower(), m.group(2).strip()
        if key == "title":
            p.title = val
        elif key == "date":
            p.date = val
        elif key == "plotname":
            p.name = val
        elif key == "flags":
            p.flags = val.lower().split()
        elif key == "no. points":
            try:
                p.header_points = int(val.split()[0])
            except Exception:
                p.header_points = 0
        elif key == "command":
            p.command = val
        elif key == "variables":
            in_vars = True
            vm = re.match(r"^\s*(\d+)\s+(\S+)\s+(\S+)", val)
            if vm:
                p.vars.append((vm.group(2), vm.group(3).lower()))
    return p


class RawFile:
    """A .raw file on disk; call refresh() again while it grows."""

    def __init__(self, path):
        self.path = str(path)
        self.plots = []
        self.utf16 = None
        self._ascii = {}  # plot start -> {"offsets": array('q'), "x": array('d'), "pos": int}

    # ---------- structure ----------

    def refresh(self, growing=False):
        """Read the headers and work out how many points each plot has (so far)."""
        try:
            size = os.path.getsize(self.path)
        except OSError:
            self.plots = []
            return self
        with open(self.path, "rb") as f:
            head = f.read(4)
            if len(head) < 4:
                self.plots = []
                return self
            self.utf16 = head[1] == 0 and head[3] == 0
            enc = "utf-16-le" if self.utf16 else "latin-1"
            cw = 2 if self.utf16 else 1
            markers = [(m.encode(enc), k) for m, k in (("Binary:", "binary"), ("Values:", "values"))]
            plots, pos = [], 0
            while pos < size:
                f.seek(pos)
                block = f.read(8 << 20)
                best = None
                for pat, kind in markers:
                    i = block.find(pat)
                    if i >= 0 and (best is None or i < best[0]):
                        best = (i, kind, len(pat))
                if best is None:
                    break  # header not complete yet
                i, kind, ln = best
                p = _parse_header(block[:i].decode(enc, "replace"))
                if not p.vars:
                    break
                nl = block.find(b"\n", i + ln)
                if nl < 0:
                    break
                start = pos + nl + 1
                if self.utf16 and start < size:
                    f.seek(start)
                    if f.read(1) == b"\x00":
                        start += 1
                p.kind, p.start, p.utf16 = kind, start, self.utf16
                more = False
                if kind == "binary":
                    if p.complex:
                        p.sizes = (16, 16)
                    elif "double" in p.flags or not self.utf16:
                        p.sizes = (8, 8)
                    else:
                        p.sizes = (8, 4)
                    avail = max(0, (size - start) // p.rec)
                    hp = p.header_points
                    p.points = hp if 0 < hp <= avail else avail
                    if p.fast and hp > avail:
                        p.points = 0  # column order: unreadable until complete
                    p.end = start + p.points * p.rec
                    more = p.end < size and hp > 0 and hp <= avail
                else:
                    self._scan_ascii(f, p, size)
                    more = p.end is not None and p.end < size
                plots.append(p)
                if not more:
                    break
                # the next plot: skip blank bytes, then it must start with a header
                f.seek(p.end)
                nxt = f.read(64)
                j = 0
                while j < len(nxt) and nxt[j] in (10, 13, 0, 32):
                    j += 1
                if not nxt[j:].startswith("Title:".encode(enc)) and not nxt[j:].startswith("Plotname:".encode(enc)):
                    break
                pos = p.end + j
            self.plots = plots
        return self

    def _scan_ascii(self, f, p, size):
        """Index an ASCII plot: where each point starts and its scale value (incremental while the file grows)."""
        st = self._ascii.setdefault(p.start, {"offsets": array.array("q"), "x": array.array("d"), "pos": p.start, "end": None})
        point_re = re.compile(rb"(?m)^(\d+)[ \t]+([^\s,]+)")
        title = b"Title:"
        pos = st["pos"]
        tail = b""
        while pos < size and st["end"] is None:
            f.seek(pos)
            chunk = f.read(32 << 20)
            if not chunk:
                break
            data = tail + chunk
            base = pos - len(tail)
            cut = data.rfind(b"\n")
            if cut < 0:
                tail = data
                pos += len(chunk)
                continue
            body = data[:cut + 1]
            t = body.find(title)
            if t >= 0:
                body = body[:t]
                st["end"] = base + t
            for m in point_re.finditer(body):
                st["offsets"].append(base + m.start())
                v = m.group(2)
                try:
                    st["x"].append(float(v))
                except ValueError:
                    st["x"].append(float("nan"))
            tail = data[cut + 1:] if st["end"] is None else b""
            pos += len(chunk)
            if st["end"] is None:
                st["pos"] = pos - len(tail)
        n = len(st["offsets"])
        hp = p.header_points
        # while growing, the last indexed point may be incomplete: keep it out until a newer one follows
        p.points = hp if 0 < hp <= n else max(0, n - (0 if st["end"] is not None else 1))
        p.end = st["end"]
        p._ascii = st

    # ---------- values ----------

    def columns(self, p, p0, p1, vis):
        """Values of variables `vis` for points p0..p1-1: {vi: array('d')} (complex: {vi: (re, im)})."""
        p1 = min(p1, p.points)
        if p1 <= p0:
            return {v: (array.array("d"), array.array("d")) if p.complex else array.array("d") for v in vis}
        if p.kind == "values":
            return self._columns_ascii(p, p0, p1, vis)
        if p.fast:
            return self._columns_fast(p, p0, p1, vis)
        return self._columns_rows(p, p0, p1, vis)

    def _columns_rows(self, p, p0, p1, vis):
        out = {v: (array.array("d"), array.array("d")) if p.complex else array.array("d") for v in vis}
        rec, (s0, s1), nv = p.rec, p.sizes, p.nvars
        uniform = s0 == s1 and s0 in (4, 8, 16)
        step = max(1, (48 << 20) // rec)
        with open(self.path, "rb") as f:
            for a in range(p0, p1, step):
                b = min(p1, a + step)
                f.seek(p.start + a * rec)
                buf = f.read((b - a) * rec)
                if uniform:
                    arr = array.array("f" if s0 == 4 else "d")
                    arr.frombytes(buf[: len(buf) - len(buf) % arr.itemsize])
                    if SWAP:
                        arr.byteswap()
                    if p.complex:  # re, im pairs
                        w = 2 * nv
                        for v in vis:
                            out[v][0].extend(arr[2 * v::w])
                            out[v][1].extend(arr[2 * v + 1::w])
                    else:
                        for v in vis:
                            col = arr[v::nv]
                            out[v].extend(col if s0 == 8 else array.array("d", col))
                else:  # LTspice: time as double, traces as float32
                    n = len(buf) // rec
                    for v in vis:
                        off = 0 if v == 0 else s0 + (v - 1) * s1
                        size = s0 if v == 0 else s1
                        col = bytearray(n * size)
                        for k in range(size):
                            col[k::size] = buf[off + k: off + k + (n - 1) * rec + 1: rec]
                        arr = array.array("d" if size == 8 else "f")
                        arr.frombytes(bytes(col))
                        if SWAP:
                            arr.byteswap()
                        out[v].extend(arr if size == 8 else array.array("d", arr))
        return out

    def _columns_fast(self, p, p0, p1, vis):
        out = {}
        (s0, s1), np_ = p.sizes, p.points
        with open(self.path, "rb") as f:
            for v in vis:
                size = s0 if v == 0 else s1
                base = p.start + (0 if v == 0 else np_ * s0 + (v - 1) * np_ * s1)
                f.seek(base + p0 * size)
                arr = array.array("d" if size in (8, 16) else "f")
                arr.frombytes(f.read((p1 - p0) * size))
                if SWAP:
                    arr.byteswap()
                if p.complex:
                    out[v] = (arr[0::2], arr[1::2])
                else:
                    out[v] = arr if size == 8 else array.array("d", arr)
        return out

    def _columns_ascii(self, p, p0, p1, vis):
        st = p._ascii
        offs = st["offsets"]
        out = {v: (array.array("d"), array.array("d")) if p.complex else array.array("d") for v in vis}
        nv = p.nvars
        step = max(1, 4_000_000 // max(1, nv))
        with open(self.path, "rb") as f:
            for a in range(p0, p1, step):
                b = min(p1, a + step)
                f.seek(offs[a])
                end = offs[b] if b < len(offs) else (st["end"] if st["end"] is not None else None)
                text = f.read(end - offs[a]) if end is not None else f.read()
                toks = text.split()
                stride = nv + 1  # point index, then the values
                toks = toks[: (b - a) * stride]
                for v in vis:
                    col = toks[1 + v::stride]
                    if p.complex:
                        re_, im_ = array.array("d"), array.array("d")
                        for t in col:
                            r, _, i = t.partition(b",")
                            re_.append(float(r))
                            im_.append(float(i or 0))
                        out[v][0].extend(re_)
                        out[v][1].extend(im_)
                    else:
                        out[v].extend(map(float, col))
        return out

    def scale(self, p):
        """All scale values (time/frequency) of a plot, |x| for transient (LTspice marks some points negative)."""
        if p._x is not None and p._x_points == p.points:
            return p._x
        if p.kind == "values":
            x = array.array("d", p._ascii["x"][: p.points])
        else:
            c = self.columns(p, 0, p.points, [0])[0]
            x = c[0] if p.complex else c
        if p.type == "tran":
            x = array.array("d", map(abs, x))
        p._x, p._x_points = x, p.points
        return x


# ---------------- reduced .raw output ----------------

def runs_of(p, x):
    """[(start, end)] with end excluded: a new run where the scale goes back (.step)."""
    n = p.points
    if not n:
        return []
    if not p.has_scale:
        return [(i, i + 1) for i in range(n)]
    runs, s = [], 0
    for i in range(1, n):
        if x[i] < x[i - 1]:
            runs.append((s, i))
            s = i
    runs.append((s, n))
    return runs


def _header(p, nvars_names, npoints, flags=None):
    lines = [
        f"Title: {p.title}", f"Date: {p.date}", f"Plotname: {p.name}",
        f"Flags: {flags or ('complex' if p.complex else 'real')}",
        f"No. Variables: {len(nvars_names)}", f"No. Points: {npoints}",
    ]
    if p.command:
        lines.append(f"Command: {p.command}")
    lines.append("Variables:")
    for k, (name, typ) in enumerate(nvars_names):
        lines.append(f"\t{k}\t{name}\t{typ}")
    lines.append("Binary:")
    return ("\n".join(lines) + "\n").encode("latin-1", "replace")


def _rows_bytes(cols, nrows, complex_):
    """Interleave columns (lists of array('d'), or (re, im) pairs) row by row as little-endian doubles."""
    nv = len(cols)
    w = 2 * nv if complex_ else nv
    out = array.array("d", bytes(8 * w * nrows))
    for k, c in enumerate(cols):
        if complex_:
            out[2 * k::w] = c[0]
            out[2 * k + 1::w] = c[1]
        else:
            out[k::w] = c
    if SWAP:
        out.byteswap()
    return out.tobytes()


def envelope(rf, p, x, ranges, vis, buckets, progress=None):
    """Signals `vis` (0, the scale, first) over point ranges [(a, b)] (one per run), reduced to about `buckets`
    slices in all; each slice gives two rows (its lowest and highest value, in time order) for every signal.
    Ranges small enough are passed exactly. Returns (columns, rows)."""
    total = sum(b - a for a, b in ranges)
    cols = {v: array.array("d") for v in vis}
    if total <= 2 * buckets or p.complex or not p.has_scale:
        # small enough (or complex): exact; complex plots larger than the budget are thinned evenly
        stride = 1 if total <= 4 * buckets else max(1, total // (2 * buckets))
        out = {v: ((array.array("d"), array.array("d")) if p.complex else array.array("d")) for v in vis}
        for a, b in ranges:
            c = rf.columns(p, a, b, vis)
            for v in vis:
                if p.complex:
                    out[v][0].extend(c[v][0][::stride])
                    out[v][1].extend(c[v][1][::stride])
                else:
                    out[v].extend(c[v][::stride] if v else array.array("d", (x[i] for i in range(a, b, stride))))
        rows = len(out[vis[0]][0] if p.complex else out[vis[0]])
        return out, rows
    done = 0
    chunk_pts = max(1000, 6_000_000 // max(1, len(vis)))
    for a, b in ranges:
        nb = max(1, round(buckets * (b - a) / total))
        edges = [a + (b - a) * k // nb for k in range(nb + 1)]
        # bucket groups that fit in one read
        g0 = 0
        while g0 < nb:
            g1 = g0
            while g1 < nb and edges[g1 + 1] - edges[g0] <= chunk_pts:
                g1 += 1
            g1 = max(g1, g0 + 1)
            pa, pb = edges[g0], edges[g1]
            c = rf.columns(p, pa, pb, [v for v in vis if v])
            for k in range(g0, g1):
                i0, i1 = edges[k] - pa, edges[k + 1] - pa
                if i1 <= i0:
                    continue
                if i1 - i0 == 1:
                    cols[0].append(x[pa + i0])
                    for v in vis[1:]:
                        cols[v].append(c[v][i0])
                    continue
                # two rows: at the slice's first and last time; each signal gives its min and max in the order they occur
                cols[0].append(x[pa + i0])
                cols[0].append(x[pa + i1 - 1])
                for v in vis[1:]:
                    seg = c[v][i0:i1]
                    lo, hi = min(seg), max(seg)
                    if seg.index(lo) <= seg.index(hi):
                        cols[v].append(lo)
                        cols[v].append(hi)
                    else:
                        cols[v].append(hi)
                        cols[v].append(lo)
            done += pb - pa
            if progress:
                progress(done / total)
            g0 = g1
    return cols, len(cols[0])


def reduced_raw(rf, buckets=2500, max_values=6_000_000, progress=None):
    """Every plot of the file with all its signals, reduced (see envelope). Returns (bytes, info per plot)."""
    parts, info = [], []
    nplots = len(rf.plots)
    for k, p in enumerate(rf.plots):
        if not p.points:
            continue
        x = rf.scale(p) if p.has_scale else None
        b = max(200, min(buckets, max_values // max(1, 2 * p.nvars)))
        ranges = runs_of(p, x) if p.has_scale else [(0, p.points)]
        if not p.has_scale:
            cols = rf.columns(p, 0, p.points, list(range(p.nvars)))
            rows = p.points
        else:
            sub = (lambda f, k=k: progress((k + f) / nplots)) if progress else None
            cols, rows = envelope(rf, p, x, ranges, list(range(p.nvars)), b, sub)
        parts.append(_header(p, p.vars, rows) + _rows_bytes([cols[v] for v in range(p.nvars)], rows, p.complex))
        info.append({"name": p.name, "type": p.type, "points": p.points, "rows": rows, "reduced": rows < p.points,
                     "vars": p.nvars, "runs": len(ranges)})
    return b"".join(parts), info


def detail_raw(rf, pi, names, a, b, buckets=1500):
    """The scale and the named signals of plot `pi` between scale values a and b (every run), reduced to about
    `buckets` slices, with one point either side so lines reach the edges."""
    p = rf.plots[pi]
    x = rf.scale(p)
    index = {n.lower(): i for i, (n, _) in enumerate(p.vars)}
    vis = [0]
    for n in names:  # each signal once, in the order asked
        v = index.get(str(n).lower())
        if v and v not in vis:
            vis.append(v)
    ranges = []
    for s, e in runs_of(p, x):
        lo, hi = s, e
        while lo < hi:  # first point >= a
            m = (lo + hi) // 2
            if x[m] < a:
                lo = m + 1
            else:
                hi = m
        i0 = max(s, lo - 1)
        lo, hi = i0, e
        while lo < hi:  # first point > b
            m = (lo + hi) // 2
            if x[m] <= b:
                lo = m + 1
            else:
                hi = m
        i1 = min(e, lo + 1)
        ranges.append((i0, max(i1, i0 + 1)))
    cols, rows = envelope(rf, p, x, ranges, vis, buckets)
    names_out = [p.vars[v] for v in vis]
    data = _header(p, names_out, rows) + _rows_bytes([cols[v] for v in vis], rows, p.complex)
    return data, {"rows": rows, "points": sum(e - s for s, e in ranges), "vars": [p.vars[v][0] for v in vis]}


def rows_at(rf, p, idx, cols):
    """Whole points (every signal) at indices idx of a row-order binary plot, one read each, into cols."""
    rec, (s0, s1), nv = p.rec, p.sizes, p.nvars
    with open(rf.path, "rb") as f:
        for i in idx:
            f.seek(p.start + i * rec)
            buf = f.read(rec)
            if len(buf) < rec:
                break
            if p.complex:
                arr = array.array("d")
                arr.frombytes(buf)
                if SWAP:
                    arr.byteswap()
                for v in range(nv):
                    cols[v][0].append(arr[2 * v])
                    cols[v][1].append(arr[2 * v + 1])
                continue
            t = array.array("d")
            t.frombytes(buf[:s0] if s0 == 8 else bytes(8))
            rest = array.array("d" if s1 == 8 else "f")
            rest.frombytes(buf[s0:])
            if SWAP:
                t.byteswap()
                rest.byteswap()
            cols[0].append(t[0])
            for v in range(1, nv):
                cols[v].append(rest[v - 1])


def sample_raw(rf, n=1500, max_values=3_000_000):
    """A quick look at a file still being written: about n evenly spaced points of every plot so far."""
    parts, info = [], []
    for p in rf.plots:
        if not p.points:
            continue
        m = max(2, min(n, max_values // max(1, p.nvars)))
        idx = list(range(p.points)) if p.points <= m else sorted({round(i * (p.points - 1) / (m - 1)) for i in range(m)})
        cols = {v: ((array.array("d"), array.array("d")) if p.complex else array.array("d")) for v in range(p.nvars)}
        if p.kind == "binary" and not p.fast:
            rows_at(rf, p, idx, cols)
        else:
            for i in idx:
                c = rf.columns(p, i, i + 1, list(range(p.nvars)))
                for v in range(p.nvars):
                    if p.complex:
                        cols[v][0].append(c[v][0][0])
                        cols[v][1].append(c[v][1][0])
                    else:
                        cols[v].append(c[v][0])
        if p.type == "tran" and not p.complex:
            cols[0] = array.array("d", map(abs, cols[0]))
        rows = len(idx)
        parts.append(_header(p, p.vars, rows) + _rows_bytes([cols[v] for v in range(p.nvars)], rows, p.complex))
        info.append({"name": p.name, "type": p.type, "points": p.points, "rows": rows, "reduced": rows < p.points,
                     "last": cols[0][-1] if rows and not p.complex else (cols[0][0][-1] if rows else None)})
    return b"".join(parts), info
