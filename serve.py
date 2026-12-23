"""NetViz local helper: serves the app and runs ngspice or LTspice for it (D53, D54).

    NetViz.bat                       (double-click: helper without a window + NetViz in its own window;
                                      closing the last NetViz window stops the helper and any running simulation)
    python serve.py --app            (what NetViz.bat runs)
    python serve.py [port]           (development: serve only, http://127.0.0.1:8765, stops with Ctrl+C)

Only the Python standard library is used. The simulator paths are kept in
%APPDATA%\\NetViz\\simulators.json (~/.config/netviz on other systems).

Safety: listens on 127.0.0.1 only; the /api/ calls answer only this page
(Host and Origin must be this server, JSON body required, so other web sites
cannot use it); the programs it starts are the two the user chose in the
settings, and their names must look like ngspice or LTspice. On Windows the
simulators run in a job object, so they die with the helper even if it is killed.
"""
import json
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import http.server
import functools
import urllib.request
import webbrowser
from urllib.parse import urlparse, parse_qs

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import rawtools  # noqa: E402  (next to this file)
ROOT = HERE  # index.html sits next to this file
ARGS = sys.argv[1:]
APP = "--app" in ARGS  # started by NetViz.bat: open a window, stop when the last NetViz page closes
PORT = next((int(a) for a in ARGS if a.isdigit()), 8765)

IS_WIN = os.name == "nt"
CONF_DIR = pathlib.Path(os.environ.get("APPDATA") or (pathlib.Path.home() / ".config")) / ("NetViz" if IS_WIN else "netviz")
CONF_FILE = CONF_DIR / "simulators.json"
RUNS_DIR = pathlib.Path(tempfile.gettempdir()) / "netviz-runs"
KEEP_RUNS = 8
LOG_MAX = 400_000  # characters of log / console output sent back

NAME_OK = {
    "ngspice": re.compile(r"ngspice", re.I),
    "ltspice": re.compile(r"ltspice|xvii|scad3", re.I),
}
LABEL = {"ngspice": "ngspice", "ltspice": "LTspice"}

_lock = threading.Lock()        # one simulation at a time
_running = {}                   # run id -> Popen
_browse_lock = threading.Lock()
_stopping = threading.Event()
_alive = {"n": 0, "seen": False, "last": time.time(), "bye": 0.0}  # open NetViz pages (each keeps /api/sim/alive open)
_alive_lock = threading.Lock()


def _make_job():
    """Windows job object that kills its processes when the helper ends, however it ends."""
    if not IS_WIN:
        return None
    try:
        import ctypes
        from ctypes import wintypes
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]

        class Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

        class Io(ctypes.Structure):
            _fields_ = [(n, ctypes.c_uint64) for n in ("r", "w", "o", "rb", "wb", "ob")]

        class Extended(ctypes.Structure):
            _fields_ = [("Basic", Basic), ("Io", Io), ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                        ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

        job = k32.CreateJobObjectW(None, None)
        info = Extended()
        info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not job or not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
            return None
        return lambda proc: k32.AssignProcessToJobObject(job, int(proc._handle))
    except Exception:
        return None


_add_to_job = _make_job()


# ---------------- settings ----------------

def load_conf():
    try:
        c = json.loads(CONF_FILE.read_text(encoding="utf-8"))
    except Exception:
        c = {}
    return {"ngspice": c.get("ngspice", ""), "ltspice": c.get("ltspice", ""), "timeout": int(c.get("timeout", 120) or 120),
            "resultsNext": c.get("resultsNext", True) is not False}


def save_conf(c):
    CONF_DIR.mkdir(parents=True, exist_ok=True)
    CONF_FILE.write_text(json.dumps(c, indent=2), encoding="utf-8")


def check_exe(sim, path):
    """'' when the path is usable for this simulator, else the reason."""
    if not path:
        return "not set"
    p = pathlib.Path(path)
    if not p.is_file():
        return "file not found"
    if IS_WIN and p.suffix.lower() != ".exe":
        return "pick the program (.exe)"
    if not NAME_OK[sim].search(p.name):
        return f"this does not look like {LABEL[sim]} ({p.name})"
    return ""


def ngspice_console(path):
    """On Windows, ngspice.exe opens its own window; the console build ngspice_con.exe next to it suits batch runs."""
    p = pathlib.Path(path)
    if IS_WIN and p.name.lower() == "ngspice.exe":
        con = p.with_name("ngspice_con.exe")
        if con.is_file():
            return str(con)
    return str(p)


def ngspice_version(path):
    try:
        r = subprocess.run([ngspice_console(path), "-v"], capture_output=True, timeout=8, stdin=subprocess.DEVNULL,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        m = re.search(r"ngspice[- ]?(\d+[\w.]*)", decode(r.stdout + r.stderr), re.I)
        return "ngspice-" + m.group(1) if m else ""
    except Exception:
        return ""


def status():
    c = load_conf()
    out = {"ok": True, "helper": 1, "timeout": c["timeout"], "resultsNext": c["resultsNext"], "config": str(CONF_FILE)}
    for sim in ("ngspice", "ltspice"):
        why = check_exe(sim, c[sim])
        info = {"path": c[sim], "ok": not why, "problem": why}
        if not why and sim == "ngspice":
            info["version"] = ngspice_version(c[sim])
        out[sim] = info
    return out


def detect():
    env = os.environ
    pf = [env.get("ProgramFiles", r"C:\Program Files"), env.get("ProgramFiles(x86)", r"C:\Program Files (x86)")]
    local = env.get("LOCALAPPDATA", "")
    ng, lt = [], []
    if IS_WIN:
        roots = [r"C:\Spice64", r"C:\Spice", *(os.path.join(p, d) for p in pf for d in ("ngspice", "Spice64", "Spice"))]
        if local:
            roots.append(os.path.join(local, "Programs", "ngspice"))
        for r in roots:
            ng += [os.path.join(r, "bin", "ngspice_con.exe"), os.path.join(r, "bin", "ngspice.exe")]
        if local:
            lt.append(os.path.join(local, "Programs", "ADI", "LTspice", "LTspice.exe"))
        for p in pf:
            lt += [os.path.join(p, "ADI", "LTspice", "LTspice.exe"), os.path.join(p, "LTC", "LTspiceXVII", "XVIIx64.exe"),
                   os.path.join(p, "LTC", "LTspiceIV", "scad3.exe")]
    else:
        ng += ["/usr/bin/ngspice", "/usr/local/bin/ngspice", "/opt/homebrew/bin/ngspice"]
        lt += ["/Applications/LTspice.app/Contents/MacOS/LTspice"]
    # unzipped ngspice in the user's own folders (Desktop\Spice64, Downloads\something\Spice64, ...)
    home = pathlib.Path.home()
    for base in (home / "Desktop", home / "Downloads", home / "Documents", home):
        for pat in ("Spice64/bin/ngspice_con.exe", "*/Spice64/bin/ngspice_con.exe", "ngspice*/bin/ngspice_con.exe",
                    "*/ngspice*/bin/ngspice_con.exe", "Spice64/bin/ngspice", "*/Spice64/bin/ngspice"):
            try:
                ng += [str(p) for p in base.glob(pat)]
            except Exception:
                pass
    for name in ("ngspice_con", "ngspice"):
        w = shutil.which(name)
        if w:
            ng.insert(0, w)
    w = shutil.which("LTspice")
    if w:
        lt.insert(0, w)
    seen = set()
    pick = lambda lst, sim: [p for p in lst if not (p.lower() in seen or seen.add(p.lower())) and not check_exe(sim, p)]
    return {"ok": True, "ngspice": pick(ng, "ngspice"), "ltspice": pick(lt, "ltspice")}


def _win_dialog(kind, title, types, initial, name):
    """Windows' own Open, Save as and folder windows (D82), through ctypes and COM (IFileOpenDialog / IFileSaveDialog):
    the portable Python that comes with NetViz has no tkinter. SetFolder makes them open in the netlist's folder (Windows
    otherwise reopens the folder last used by any Python program). Owned by a hidden window kept on top, so they open in
    front of the browser. Returns (path or '', error or None)."""
    import ctypes
    from ctypes import wintypes as W
    u32, ole, s32 = ctypes.windll.user32, ctypes.windll.ole32, ctypes.windll.shell32
    HR = ctypes.c_long

    class GUID(ctypes.Structure):
        _fields_ = [("a", ctypes.c_uint32), ("b", ctypes.c_uint16), ("c", ctypes.c_uint16), ("d", ctypes.c_ubyte * 8)]

        def __init__(self, s):
            h = s.replace("-", "")
            super().__init__(int(h[:8], 16), int(h[8:12], 16), int(h[12:16], 16), (ctypes.c_ubyte * 8)(*bytes.fromhex(h[16:])))

    class SPEC(ctypes.Structure):
        _fields_ = [("name", W.LPCWSTR), ("spec", W.LPCWSTR)]

    def method(obj, index, *args):  # call the index-th function of a COM object's table
        table = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
        proto = ctypes.WINFUNCTYPE(HR, ctypes.c_void_p, *[type(a) for a in args])  # every argument a ctypes object
        return proto(table[index])(obj, *args)

    def release(obj):
        if obj:
            table = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
            ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(table[2])(obj)

    u32.CreateWindowExW.restype = W.HWND
    u32.CreateWindowExW.argtypes = [W.DWORD, W.LPCWSTR, W.LPCWSTR, W.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                    W.HWND, W.HMENU, W.HINSTANCE, W.LPVOID]
    u32.DestroyWindow.argtypes = [W.HWND]
    pt = W.POINT()
    u32.GetCursorPos(ctypes.byref(pt))  # near the mouse, on the screen NetViz is on
    owner = u32.CreateWindowExW(0x8 | 0x80, "STATIC", "NetViz", 0x80000000, pt.x - 300, pt.y - 200, 0, 0, None, None, None, None)
    com = ole.CoInitializeEx(None, 0x2 | 0x4)
    dlg = item = folder = None
    try:
        save = kind == "save"
        clsid = GUID("C0B4E2F3-BA21-4773-8DBA-335EC946EB8B" if save else "DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")
        iid = GUID("84BCCD23-5FDE-4CDB-AEA4-AF64B83D78AB" if save else "D57C7288-D4AD-4768-BE02-9D969532D960")
        dlg = ctypes.c_void_p()
        ole.CoCreateInstance.argtypes = [ctypes.POINTER(GUID), ctypes.c_void_p, W.DWORD, ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
        hr = ole.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(iid), ctypes.byref(dlg))
        if hr < 0:
            raise OSError(f"no file window (0x{hr & 0xFFFFFFFF:08x})")
        dlg = dlg.value
        opts = 0x40 | 0x8  # FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR
        opts |= 0x20 if kind == "dir" else 0x2 | 0x800 if save else 0x1000 | 0x800  # pick folders / ask before overwriting / must exist
        method(dlg, 9, ctypes.c_uint(opts))  # SetOptions
        method(dlg, 17, ctypes.c_wchar_p(title))  # SetTitle
        if kind != "dir":
            types = types or [("All files", "*.*")]
            specs = (SPEC * len(types))(*[SPEC(label, ";".join(pat.split())) for label, pat in types])
            method(dlg, 4, ctypes.c_uint(len(types)), specs)  # SetFileTypes
            method(dlg, 5, ctypes.c_uint(1))  # SetFileTypeIndex (1-based)
            if save and types[0][1].startswith("*.cir"):
                method(dlg, 22, ctypes.c_wchar_p("cir"))  # SetDefaultExtension
            if name:
                method(dlg, 15, ctypes.c_wchar_p(os.path.basename(name)))  # SetFileName
        if initial and os.path.isdir(initial):
            s32.SHCreateItemFromParsingName.argtypes = [W.LPCWSTR, ctypes.c_void_p, ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
            got = ctypes.c_void_p()
            if s32.SHCreateItemFromParsingName(initial, None, ctypes.byref(GUID("43826D1E-E718-42EE-BC55-A1E261C37BFE")), ctypes.byref(got)) >= 0:
                folder = got.value
                method(dlg, 12, ctypes.c_void_p(folder))  # SetFolder
        hr = method(dlg, 3, ctypes.c_void_p(owner))  # Show
        if hr == -2147023673:  # cancelled (HRESULT_FROM_WIN32(ERROR_CANCELLED))
            return "", None
        if hr < 0:
            return "", f"The Windows file window did not open (0x{hr & 0xFFFFFFFF:08x})."
        got = ctypes.c_void_p()
        if method(dlg, 20, ctypes.pointer(got)) < 0 or not got.value:  # GetResult
            return "", None
        item = got.value
        out = ctypes.c_wchar_p()
        if method(item, 5, ctypes.c_uint(0x80058000), ctypes.pointer(out)) < 0:  # GetDisplayName(SIGDN_FILESYSPATH)
            return "", "That place is not a folder on this computer."
        path = out.value
        ole.CoTaskMemFree.argtypes = [ctypes.c_void_p]
        ole.CoTaskMemFree(ctypes.cast(out, ctypes.c_void_p))
        return os.path.normpath(path), None
    finally:
        release(item)
        release(folder)
        release(dlg)
        u32.DestroyWindow(owner)
        if com in (0, 1):
            ole.CoUninitialize()


def _dialog(kind, title, types=None, initial="", name=""):
    """A native file or folder window, kept on top. Returns (path or '', error or None)."""
    if IS_WIN:
        with _browse_lock:
            try:
                return _win_dialog(kind, title, types, initial, name)
            except Exception as e:  # ctypes trouble: tkinter, when this Python has it
                print("file window:", type(e).__name__, e)
    try:
        import tkinter
        from tkinter import filedialog
    except Exception:
        return "", "This Python has no tkinter: type or paste the path instead."
    initial = initial if initial and os.path.isdir(initial) else None
    with _browse_lock:
        root = tkinter.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        if kind == "dir":
            p = filedialog.askdirectory(parent=root, title=title, initialdir=initial, mustexist=True)
        elif kind == "save":
            p = filedialog.asksaveasfilename(parent=root, title=title, filetypes=types or [("All files", "*.*")],
                                             initialdir=initial, initialfile=name or "", defaultextension=".cir")
        else:
            p = filedialog.askopenfilename(parent=root, title=title, filetypes=types or [("All files", "*.*")], initialdir=initial)
        root.destroy()
    return (os.path.normpath(p) if p else ""), None


def browse(sim):
    """Pick the simulator program."""
    types = [("Programs", "*.exe"), ("All files", "*.*")] if IS_WIN else [("All files", "*")]
    path, err = _dialog("file", f"Find the {LABEL[sim]} program", types)
    return {"ok": not err, "path": path, "error": err}


NETLIST_TYPES = [("Netlists", "*.cir *.net *.sp *.spi *.spice *.ckt *.txt"), ("Libraries", "*.lib *.inc *.mod *.sub"), ("All files", "*.*")]


def open_netlist(initial):
    """Open a netlist through a native window, so NetViz knows its folder (for relative .include paths) and can
    save it back (D58)."""
    path, err = _dialog("file", "Open a netlist", NETLIST_TYPES, initial)
    if err or not path:
        return {"ok": not err, "path": "", "error": err}
    p = pathlib.Path(path)
    if p.stat().st_size > 20_000_000:
        return {"ok": False, "error": f"{p.name} is larger than 20 MB."}
    raw, stamp = _read_whole(p)
    _remember(p, raw)
    return {"ok": True, "path": str(p), "name": p.name, "dir": str(p.parent), "text": decode(raw), "stamp": stamp}


# ---------------- files changed by other programs (D69) ----------------

def _stamp(p):
    """Which version of a file is on disk (time and size), as text; empty when it is not there."""
    try:
        st = os.stat(p)
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return ""


def _read_whole(p):
    """A file and its stamp; read again when another program wrote to it meanwhile."""
    for _ in range(5):
        stamp = _stamp(p)
        raw = p.read_bytes()
        if stamp == _stamp(p):
            break
        time.sleep(0.1)
    return raw, stamp


def check_files(req):
    """The stamps of the netlist and the files it includes: the page asks every few seconds."""
    return {"ok": True, "stamps": {str(p): _stamp(str(p)) for p in (req.get("paths") or [])[:300]}}


def reload_netlist(req):
    """The netlist as it is on disk now. Reading it does not make it a file Save may write to."""
    p = pathlib.Path(str(req.get("path") or ""))
    if not p.is_absolute() or not p.is_file():
        return {"ok": False, "gone": True, "error": f"{p.name} is not on disk any more."}
    if p.stat().st_size > 20_000_000:
        return {"ok": False, "error": f"{p.name} is larger than 20 MB."}
    raw, stamp = _read_whole(p)
    info = _editable.get(os.path.normcase(str(p)))
    if info:
        info.update(_form(raw))  # the other program may write another encoding or line ends
    return {"ok": True, "path": str(p), "text": decode(raw), "stamp": stamp}


# ---------------- included files, read for the drawing (D59) ----------------

INC_ANY = re.compile(r"""^[ \t]*\.(?:include|inc|lib)[ \t]+(?:"([^"]+)"|'([^']+)'|(\S+))""", re.I | re.M)


def read_includes(req):
    """The files a netlist includes, read from disk so NetViz can draw what is in them: relative paths from the
    netlist's folder (nested ones also from the including file's folder), absolute paths as they are. Follows
    nested includes. At most 200 files, 20 MB each, 60 MB in all."""
    top = str(req.get("dir") or "")
    queue = [(str(p), top) for p in (req.get("paths") or [])[:100]]
    files, missing, seen, total = {}, [], set(), 0
    while queue and len(files) < 200:
        path, base = queue.pop(0)
        path = path.strip().strip('"').strip("'")
        if not path:
            continue
        absolute = os.path.isabs(path) or re.match(r"^[A-Za-z]:", path)
        cands = [path] if absolute else [os.path.join(base, path), os.path.join(top, path)]
        hit = next((os.path.normpath(c) for c in cands if c and os.path.isfile(c)), None)
        if not hit:
            if path not in missing:
                missing.append(path)
            continue
        key = os.path.normcase(hit)
        if key in seen:
            continue
        seen.add(key)
        size = os.path.getsize(hit)
        if size > 20_000_000 or total + size > 60_000_000:
            missing.append(path + " (too big)")
            continue
        total += size
        stamp = _stamp(hit)
        text = read_text(pathlib.Path(hit))
        files[os.path.basename(hit)] = {"text": text, "path": hit, "asked": path, "stamp": stamp}
        for m in INC_ANY.finditer(text):
            p2 = m.group(1) or m.group(2) or m.group(3)
            if re.search(r"[./\\]", p2):  # a file (".lib TT" alone starts a section of a library)
                queue.append((p2, os.path.dirname(hit)))
    return {"ok": True, "files": files, "missing": missing, "paths": sorted(seen)}


# ---------------- saving netlists (D58) ----------------

_editable = {}  # files this helper opened or saved: normcase(path) -> {enc, bom, crlf, mtime}


def _form(raw):
    """How a file is written: encoding, byte-order mark, Windows line ends."""
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        le = raw[:2] == b"\xff\xfe"
        return {"enc": "utf-16-le" if le else "utf-16-be", "bom": True, "crlf": (b"\r\x00\n\x00" if le else b"\x00\r\x00\n") in raw}
    if len(raw) > 3 and raw[1] == 0 and raw[3] == 0:
        return {"enc": "utf-16-le", "bom": False, "crlf": b"\r\x00\n\x00" in raw}
    bom = raw[:3] == b"\xef\xbb\xbf"
    try:
        raw.decode("utf-8")
        enc = "utf-8"
    except UnicodeDecodeError:
        enc = "cp1252"
    return {"enc": enc, "bom": bom, "crlf": b"\r\n" in raw or (b"\n" not in raw and IS_WIN)}


def _remember(p, raw):
    info = _form(raw)
    info["mtime"] = p.stat().st_mtime
    _editable[os.path.normcase(str(p))] = info


def _write(p, text, form):
    """Write text in the file's own form, through a temporary file (a failed write leaves the old file whole)."""
    text = text.replace("\r\n", "\n")
    if form["crlf"]:
        text = text.replace("\n", "\r\n")
    try:
        data = text.encode(form["enc"])
    except UnicodeEncodeError:
        form = dict(form, enc="utf-8")  # a character the old encoding cannot hold: save as UTF-8
        data = text.encode("utf-8")
    if form["bom"]:
        data = {"utf-16-le": b"\xff\xfe", "utf-16-be": b"\xfe\xff", "utf-8": b"\xef\xbb\xbf"}.get(form["enc"], b"") + data
    tmp = p.with_name(p.name + ".netviz-tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, p)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise
    _remember(p, data)
    return form


def _included_by(netlist, path):
    """Is path one of the files that netlist includes (also through other included files), as it is on disk?"""
    p = pathlib.Path(netlist)
    if not p.is_file():
        return False
    asked = [m.group(1) or m.group(2) or m.group(3) for m in INC_ANY.finditer(read_text(p))]
    return os.path.normcase(path) in read_includes({"dir": str(p.parent), "paths": asked})["paths"]


def save_netlist(req):
    """Save the netlist, or a file it includes (then "via" names the netlist)."""
    path = str(req.get("path") or "")
    info = _editable.get(os.path.normcase(path)) if path else None
    via = str(req.get("via") or "")
    if not info and path and os.path.normcase(via) in _editable and os.path.isfile(path) and _included_by(via, path):
        info = dict(_form(pathlib.Path(path).read_bytes()), mtime=0)  # D77
    if not info:  # only files opened or saved through this helper, and what they include (a page cannot name any file to overwrite)
        return {"ok": False, "needSaveAs": True}
    p = pathlib.Path(path)
    base = str(req.get("base") or "")  # the version the page's text comes from (D69)
    if p.exists() and not req.get("force") and (_stamp(p) != base if base else p.stat().st_mtime != info["mtime"]):
        return {"ok": False, "conflict": True, "error": f"{p.name} was changed on disk after NetViz opened it."}
    form = _write(p, str(req.get("text") or ""), info)
    return {"ok": True, "path": str(p), "name": p.name, "dir": str(p.parent), "enc": form["enc"], "stamp": _stamp(p)}


def save_netlist_as(req):
    name = os.path.basename(str(req.get("name") or "")).replace("sample: ", "") or "netlist.cir"
    title = f"Save the included file {name}" if req.get("included") else "Save the netlist as"
    path, err = _dialog("save", title, NETLIST_TYPES, str(req.get("dir") or ""), name)
    if err or not path:
        return {"ok": not err, "path": "", "error": err}
    p = pathlib.Path(path)
    src = str(req.get("from") or "")
    old = _editable.get(os.path.normcase(src))
    if not old and src and os.path.isfile(src):
        old = _form(pathlib.Path(src).read_bytes())  # written the way the original is
    form = dict(old) if old else {"enc": "utf-8", "bom": False, "crlf": IS_WIN}
    form = _write(p, str(req.get("text") or ""), form)
    return {"ok": True, "path": str(p), "name": p.name, "dir": str(p.parent), "enc": form["enc"], "stamp": _stamp(p)}


def choose_folder(initial):
    path, err = _dialog("dir", "Folder of the netlist (where its relative .include files are)", initial=initial)
    return {"ok": not err, "path": path, "error": err}


# .include / .inc / .lib with a path, quoted or not (the rest of the line, e.g. an ngspice .lib section, is kept)
INC_LINE = re.compile(r"""^(\s*\.(?:include|inc|lib)\s+)(?:"([^"]+)"|'([^']+)'|(\S+))(.*)$""", re.I)


def resolve_includes(netlist, folder, libs, run_dir, edited=()):
    """Relative include paths: point them at the netlist's folder when the file is there; otherwise, when a
    library added in NetViz has that file name, place it at that relative path in the run folder. A library that
    was changed in NetViz (edited: its names) is used instead of the file on disk: the drawing shows that one."""
    found, placed, missing = [], [], []
    out = []
    by_name = {os.path.basename(str(k)).lower(): v for k, v in (libs or {}).items()}
    for line in netlist.split("\n"):
        m = INC_LINE.match(line)
        if m:
            path = m.group(2) or m.group(3) or m.group(4)
            name = re.split(r"[\\/]", path)[-1]
            own = next((str(e) for e in edited if str(e).lower() == name.lower()), None)
            if own and (run_dir / own).is_file():  # run_sim wrote it there
                # what it includes itself: from where the file on disk is
                there = os.path.dirname(os.path.normpath(os.path.join(folder or "", path)))
                inner, _ = resolve_includes(read_text(run_dir / own).replace("\r\n", "\n"), there if os.path.isdir(there) else folder, libs, run_dir)
                (run_dir / own).write_text(inner, encoding="utf-8", newline="")
                q = '"' if " " in own or m.group(2) or m.group(3) else ""
                out.append(f"{m.group(1)}{q}{own}{q}{m.group(5)}")
                placed.append(path)
                continue
            rel = not (os.path.isabs(path) or re.match(r"^[A-Za-z]:", path) or path.startswith(("\\\\", "/")))
            if rel and folder:
                full = os.path.normpath(os.path.join(folder, path))
                if os.path.isfile(full):
                    q = '"' if " " in full or m.group(2) or m.group(3) else ""
                    line = f"{m.group(1)}{q}{full}{q}{m.group(5)}"
                    found.append(path)
                    out.append(line)
                    continue
            if rel:
                text = by_name.get(os.path.basename(path).lower())
                target = (run_dir / path).resolve()
                if text is not None and run_dir.resolve() in target.parents:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(str(text), encoding="utf-8", newline="")
                    placed.append(path)
                elif text is None and not (run_dir / os.path.basename(path)).exists():
                    missing.append(path)
        out.append(line)
    return "\n".join(out), {"folder": folder or "", "found": found, "placed": placed, "missing": missing}


# ---------------- running ----------------

def decode(b):
    if not b:
        return ""
    if b[:2] == b"\xff\xfe":
        return b[2:].decode("utf-16-le", "replace")
    if b[:2] == b"\xfe\xff":
        return b[2:].decode("utf-16-be", "replace")
    if len(b) > 3 and b[1] == 0 and b[3] == 0:  # LTspice writes UTF-16 without a BOM
        return b.decode("utf-16-le", "replace")
    try:
        return b.decode("utf-8-sig")  # without the byte-order mark: saving writes it again
    except UnicodeDecodeError:
        return b.decode("cp1252", "replace")


def read_text(p):
    try:
        return decode(p.read_bytes())
    except Exception:
        return ""


RUNS_MAX_BYTES = 8 << 30  # results of big circuits are gigabytes: keep at most about 8 GB of old runs


def clean_runs():
    """Keep the newest runs: at most KEEP_RUNS, and only as many as fit in RUNS_MAX_BYTES (the newest always stays)."""
    try:
        dirs = sorted((d for d in RUNS_DIR.iterdir() if d.is_dir()), key=lambda d: d.stat().st_mtime, reverse=True)
        busy = {rid for rid, r in list(_runs.items()) if r.state != "done"}
        total = 0
        for k, d in enumerate(dirs):
            size = sum(f.stat().st_size for f in d.iterdir() if f.is_file())
            total += size
            if d.name in busy:
                continue
            if k >= KEEP_RUNS or (k > 0 and total > RUNS_MAX_BYTES):
                shutil.rmtree(d, ignore_errors=True)
    except Exception:
        pass


SAFE_NAME = re.compile(r"^[\w.\- ]{1,120}$")


def run_sim(req):
    sim = req.get("sim")
    if sim not in NAME_OK:
        return {"ok": False, "error": "Unknown simulator."}
    conf = load_conf()
    exe = conf[sim]
    why = check_exe(sim, exe)
    if why:
        return {"ok": False, "error": f"{LABEL[sim]}: {why}. Set its path in the simulator settings.", "settings": True}
    netlist = str(req.get("netlist", ""))
    if not netlist.strip():
        return {"ok": False, "error": "The netlist is empty."}
    if not _lock.acquire(blocking=False):
        return {"ok": False, "error": "A simulation is already running."}
    started = False
    try:
        RUNS_DIR.mkdir(parents=True, exist_ok=True)
        clean_runs()
        rid = time.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(3)
        d = RUNS_DIR / rid
        d.mkdir()
        # library files added in NetViz go next to the netlist, so relative .include/.lib lines find them
        for name, text in (req.get("libs") or {}).items():
            base = os.path.basename(str(name))
            if SAFE_NAME.match(base) and not base.startswith("."):
                (d / base).write_text(str(text), encoding="utf-8", newline="")
        folder = str(req.get("folder") or "")
        folder = folder if folder and os.path.isdir(folder) else ""
        netlist, includes = resolve_includes(netlist, folder, req.get("libs"), d, req.get("edited") or ())
        if sim == "ngspice":
            # ngspice reads the micro sign µ but not the Greek letter μ (it would drop the value): 1μ -> 1u (D83)
            netlist = re.sub(r"(?<=[0-9.])\u03bc", "u", netlist)
            # A .control block decides what ngspice saves in batch mode: without a write of its own, save the results.
            # -r is left out then: after the block, ngspice would overwrite (and drop) that file with an empty run.
            control = re.search(r"^\s*\.control\b", netlist, re.I | re.M)
            if control and not re.search(r"^\s*write\b", netlist, re.I | re.M):
                netlist = re.sub(r"^(\s*\.endc\b)", "write circuit.raw\n\\1", netlist, count=1, flags=re.I | re.M)
            cir = d / "circuit.cir"
            cir.write_text(netlist, encoding="utf-8", newline="")
            cmd = [ngspice_console(exe), "-b"] + ([] if control else ["-r", "circuit.raw"]) + ["-o", "circuit.log", "circuit.cir"]
            # binary results (about 3x smaller than text, much faster to read): ngspice reads .spiceinit from the folder
            # it runs in instead of the user's own, so the user's settings are copied in first
            own = ""
            for home in (os.environ.get("HOME"), os.environ.get("USERPROFILE")):
                if home and os.path.isfile(os.path.join(home, ".spiceinit")):
                    own = read_text(pathlib.Path(home) / ".spiceinit")
                    break
            (d / ".spiceinit").write_text(own + "\n* added by NetViz: binary results\nset filetype=binary\n", encoding="utf-8")
        else:
            cir = d / "circuit.net"
            try:
                cir.write_bytes(netlist.replace("\r\n", "\n").replace("\n", "\r\n").encode("cp1252"))
            except UnicodeEncodeError:
                cir.write_text(netlist, encoding="utf-8", newline="")
            cmd = [exe, "-b", str(cir)]
        timeout = max(5, min(int(req.get("timeout") or conf["timeout"]), 24 * 3600))
        run = Run(rid, sim, d)
        run.timeout = timeout
        run.command = subprocess.list2cmdline(cmd) if IS_WIN else " ".join(cmd)
        run.includes = includes
        run.save_to = _results_home(req.get("saveTo"), conf)
        run.live_name = "" if sim == "ngspice" and control else "circuit.raw"
        proc = subprocess.Popen(cmd, cwd=d, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        run.proc = proc
        _running[rid] = proc
        if _add_to_job:
            try:
                _add_to_job(proc)
            except Exception:
                pass
        register(run)
        threading.Thread(target=_wait_run, args=(run,), daemon=True).start()
        started = True
        return {"ok": True, "id": rid, "sim": sim, "dir": str(d), "command": run.command, "includes": includes, "timeout": timeout}
    finally:
        if not started:
            _lock.release()


# ---------------- results next to the netlist (D80) ----------------

NETLIST_EXT = {".cir", ".net", ".sp", ".spi", ".spice", ".ckt", ".txt"}


def _results_home(path, conf):
    """The netlist file whose folder gets the results (as LTspice does: name.raw, name.log), or None. Only an existing
    file with a netlist's extension: the page can make NetViz write name.raw and name.log beside it, nothing else."""
    if not path or not conf.get("resultsNext"):
        return None
    p = pathlib.Path(str(path))
    return p if p.is_absolute() and p.suffix.lower() in NETLIST_EXT and p.is_file() else None


def _move_results(run, raws):
    """circuit.raw, circuit.op.raw, circuit.log... of a finished run to the netlist's folder, named after it; the
    helper's own files (the netlist as run, .spiceinit) stay in the run folder. Returns {raw name: new path}, error."""
    moved, err = {}, ""
    for name in raws + ["circuit.log"]:
        src = run.dir / name
        if not src.is_file():
            continue
        dst = run.save_to.with_name(run.save_to.stem + name[len("circuit"):])
        try:
            try:
                os.replace(src, dst)
            except OSError:
                if dst.exists() and not os.access(dst, os.W_OK):
                    raise
                shutil.move(str(src), str(dst))  # another drive
            moved[name] = dst
        except OSError as e:
            err = err or f"Could not write {dst} ({type(e).__name__}: {e.strerror or e}). Is it open in another program? The results stay in {run.dir}."
    return moved, err


# ---------------- runs in the background (D56) ----------------

class Run:
    """A simulation (or a .raw file opened through the helper) and what the page may ask about it."""

    def __init__(self, rid, sim, d):
        self.id, self.sim, self.dir = rid, sim, d
        self.t0 = time.time()
        self.state = "running"       # running -> reading (building the overview) -> done
        self.proc = None
        self.result = None           # what ended the run: code, log, output, ...
        self.raw_path = None         # results file being read
        self.rf = None               # rawtools.RawFile of the finished results
        self.live_rf = None          # the same file while it grows
        self.live_name = "circuit.raw"
        self.overview = None         # (bytes, info)
        self.progress = 0.0
        self.timeout = 0
        self.command = ""
        self.includes = {}
        self.save_to = None          # the netlist whose folder gets the results (D80)
        self.lock = threading.Lock()


_runs = {}
_runs_lock = threading.Lock()


def register(run):
    with _runs_lock:
        _runs[run.id] = run
        for rid in sorted(_runs)[:-KEEP_RUNS]:  # forget the oldest (their folders are cleaned separately)
            if _runs[rid].state == "done":
                del _runs[rid]


def get_run(rid):
    with _runs_lock:
        return _runs.get(str(rid))


def _wait_run(run):
    proc, d = run.proc, run.dir
    timed_out = False
    try:
        out, _ = proc.communicate(timeout=run.timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        proc.kill()
        out, _ = proc.communicate()
    finally:
        stopped = _running.pop(run.id, None) is None and not timed_out
        _lock.release()
    raws = sorted(p.name for p in d.glob("*.raw"))
    # the main results first, LTspice's operating point file (name.op.raw) last
    raws.sort(key=lambda n: (n.lower() != "circuit.raw", n.lower().endswith(".op.raw")))
    raw = raws[0] if raws and (d / raws[0]).stat().st_size > 0 else ""
    log = read_text(d / "circuit.log")
    raw_path = d / raw if raw else None
    saved, save_error = {}, ""
    if run.save_to:
        run.state = "reading"  # moving gigabytes to another drive takes a while
        moved, save_error = _move_results(run, raws)
        if raw in moved:
            raw_path = moved[raw]
        saved = {k: str(v) for k, v in moved.items()}
    run.result = {
        "ok": proc.returncode == 0 and not timed_out and not stopped, "sim": run.sim, "id": run.id, "code": proc.returncode,
        "seconds": round(time.time() - run.t0, 2), "timedOut": timed_out, "stopped": stopped, "timeout": run.timeout,
        "log": log[-LOG_MAX:], "output": decode(out)[-LOG_MAX:], "raw": raw_path.name if raw else "", "raws": raws,
        "dir": str(d), "command": run.command, "includes": run.includes,
        "rawBytes": raw_path.stat().st_size if raw else 0, "saved": saved, "saveError": save_error,
        "rawFile": str(raw_path) if raw else "",
    }
    if raw:
        run.raw_path = raw_path
        _read_results(run)
    else:
        run.state = "done"


def _read_results(run):
    """Build the overview of a finished results file (can take a while for gigabytes; progress is reported)."""
    run.state = "reading"
    run.progress = 0.0
    try:
        rf = rawtools.RawFile(run.raw_path).refresh()
        if not rf.plots:
            raise ValueError("no results found in the file")
        run.overview = rawtools.reduced_raw(rf, progress=lambda f: setattr(run, "progress", f))
        run.rf = rf
    except Exception as e:
        run.result = dict(run.result or {}, readError=f"Could not read {run.raw_path.name}: {type(e).__name__}: {e}")
    run.state = "done"


def poll(rid):
    run = get_run(rid)
    if not run:
        return {"ok": False, "error": "This run is no longer known to the helper."}
    out = {"ok": True, "id": run.id, "state": run.state, "seconds": round(time.time() - run.t0, 1), "progress": run.progress}
    if run.state == "running" and run.live_name:
        try:
            out["liveBytes"] = (run.dir / run.live_name).stat().st_size
        except OSError:
            out["liveBytes"] = 0
    if run.state != "running":
        out["result"] = run.result
    if run.state == "done" and run.overview:
        out["plots"] = run.overview[1]
    return out


def live(rid):
    """A sampled look at the results file while the simulator is still writing it: (bytes, info) or None."""
    run = get_run(rid)
    if not run or run.state != "running" or not run.live_name:
        return None
    path = run.dir / run.live_name
    if not path.is_file():
        return None
    with run.lock:
        if run.live_rf is None:
            run.live_rf = rawtools.RawFile(path)
        rf = run.live_rf.refresh(growing=True)
        if not rf.plots or not any(p.points > 1 for p in rf.plots):
            return None
        return rawtools.sample_raw(rf)


def detail(req):
    run = get_run(req.get("id"))
    if not run or not run.rf:
        return None
    shown = [k for k, p in enumerate(run.rf.plots) if p.points]  # the overview leaves out empty plots
    pi = int(req.get("plot") or 0)
    if not 0 <= pi < len(shown):
        return None
    with run.lock:
        return rawtools.detail_raw(run.rf, shown[pi], [str(n) for n in req.get("names") or []], float(req.get("a")), float(req.get("b")),
                                   max(200, min(int(req.get("n") or 1500), 20000)))


def open_results(initial):
    """Results file chosen in a native window: read on disk like a finished run (any size)."""
    path, err = _dialog("file", "Open simulation results", [("Results", "*.raw"), ("All files", "*.*")], initial)
    if err or not path:
        return {"ok": not err, "path": "", "error": err}
    p = pathlib.Path(path)
    rid = time.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(3)
    run = Run(rid, "file", p.parent)
    run.live_name = ""
    run.raw_path = p
    # LTspice's .log (next to the .raw) names the .step runs
    log = p.with_suffix(".log")
    run.result = {"ok": True, "id": rid, "raw": p.name, "rawBytes": p.stat().st_size, "dir": str(p.parent),
                  "log": read_text(log)[-LOG_MAX:] if log.is_file() else "", "output": "", "file": str(p)}
    register(run)
    threading.Thread(target=_read_results, args=(run,), daemon=True).start()
    return {"ok": True, "id": rid, "name": p.name, "path": str(p), "bytes": run.result["rawBytes"]}


def stop_all():
    n = 0
    for rid, proc in list(_running.items()):
        _running.pop(rid, None)
        try:
            proc.kill()
            n += 1
        except Exception:
            pass
    return {"ok": True, "stopped": n}


# ---------------- HTTP ----------------

class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or "") and not self.path.endswith("/check"):  # asked every few seconds
            super().log_message(fmt, *args)

    def _same_site(self):
        hosts = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
        if self.headers.get("Host", "") not in hosts:
            return False
        origin = self.headers.get("Origin")
        return origin is None or origin in {"http://" + h for h in hosts}

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        if not u.path.startswith("/api/"):
            return super().do_GET()
        if not self._same_site():
            return self._json({"ok": False, "error": "forbidden"}, 403)
        if u.path == "/api/sim/status":
            return self._json(status())
        if u.path == "/api/sim/alive":
            return self._alive_stream()
        rid = (parse_qs(u.query).get("id") or [""])[0]
        if u.path == "/api/sim/poll":
            return self._json(poll(rid))
        if u.path == "/api/sim/live":
            try:
                got = live(rid)
            except Exception as e:  # a file caught half-written: try again next time
                got = None
                print("live:", type(e).__name__, e)
            return self._bytes(got)
        if u.path == "/api/sim/overview":
            run = get_run(rid)
            return self._bytes(run.overview if run and run.overview else None)
        return self._json({"ok": False, "error": "not found"}, 404)

    def _bytes(self, got):
        """Results data (a reduced .raw) with its description in the X-NetViz-Info header; 204 when there is none."""
        if not got:
            self.send_response(204)
            self.end_headers()
            return
        data, info = got
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-NetViz-Info", json.dumps(info))
        self.end_headers()
        self.wfile.write(data)

    def _alive_stream(self):
        """Each open NetViz page keeps this stream open; when the last one closes, NetViz.bat's helper stops."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        with _alive_lock:
            _alive["n"] += 1
            _alive["seen"] = True
        try:
            while not _stopping.is_set():
                self.wfile.write(b": alive\n\n")
                self.wfile.flush()
                _stopping.wait(1)
        except Exception:
            pass  # the page went away
        finally:
            with _alive_lock:
                _alive["n"] -= 1
                _alive["last"] = time.time()

    def do_POST(self):
        u = urlparse(self.path)
        if not self._same_site() or not self.headers.get("Content-Type", "").startswith("application/json"):
            return self._json({"ok": False, "error": "forbidden"}, 403)
        try:
            n = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(n).decode("utf-8") or "{}") if n else {}
        except Exception:
            return self._json({"ok": False, "error": "bad request"}, 400)
        try:
            if u.path == "/api/sim/run":
                return self._json(run_sim(req))
            if u.path == "/api/sim/stop":
                return self._json(stop_all())
            if u.path == "/api/sim/bye":  # a window is closing (or reloading): stop soon if it was the last one
                with _alive_lock:
                    _alive["bye"] = time.time()
                return self._json({"ok": True})
            if u.path == "/api/sim/detail":
                return self._bytes(detail(req))
            if u.path == "/api/sim/results":
                return self._json(open_results(str(req.get("dir") or "")))
            if u.path == "/api/sim/detect":
                return self._json(detect())
            if u.path == "/api/sim/includes":
                return self._json(read_includes(req))
            if u.path == "/api/sim/check":
                return self._json(check_files(req))
            if u.path == "/api/sim/reload":
                return self._json(reload_netlist(req))
            if u.path == "/api/sim/save":
                return self._json(save_netlist(req))
            if u.path == "/api/sim/saveas":
                return self._json(save_netlist_as(req))
            if u.path == "/api/sim/open":
                return self._json(open_netlist(str(req.get("dir") or "")))
            if u.path == "/api/sim/folder":
                return self._json(choose_folder(str(req.get("dir") or "")))
            if u.path == "/api/sim/browse":
                return self._json(browse(req.get("sim") if req.get("sim") in NAME_OK else "ngspice"))
            if u.path == "/api/sim/settings":
                c = load_conf()
                problems = {}
                for sim in ("ngspice", "ltspice"):
                    if sim in req:
                        path = str(req[sim] or "").strip().strip('"')
                        why = check_exe(sim, path) if path else ""
                        if why:
                            problems[sim] = why
                        else:
                            c[sim] = path
                if "resultsNext" in req:
                    c["resultsNext"] = bool(req["resultsNext"])
                if "timeout" in req:
                    c["timeout"] = max(5, min(int(req["timeout"] or 120), 3600))
                save_conf(c)
                out = status()
                out["problems"] = problems
                return self._json(out)
        except Exception as e:  # report, do not drop the connection
            return self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)
        return self._json({"ok": False, "error": "not found"}, 404)


# ---------------- NetViz.bat: own window, stop with it ----------------

def find_browser():
    """Chrome or Edge, for a window of its own (--app: no tabs or address bar)."""
    env = os.environ
    places = [("ProgramFiles", r"Google\Chrome\Application\chrome.exe"), ("ProgramFiles(x86)", r"Google\Chrome\Application\chrome.exe"),
              ("LOCALAPPDATA", r"Google\Chrome\Application\chrome.exe"), ("ProgramFiles(x86)", r"Microsoft\Edge\Application\msedge.exe"),
              ("ProgramFiles", r"Microsoft\Edge\Application\msedge.exe")]
    for var, rel in places:
        p = os.path.join(env.get(var, ""), rel)
        if env.get(var) and os.path.isfile(p):
            return p
    return None


def open_window(url):
    b = find_browser()
    if b:
        subprocess.Popen([b, f"--app={url}", "--new-window"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, close_fds=True)
    else:
        webbrowser.open(url)


def helper_at(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/sim/status", timeout=10) as r:
            return json.loads(r.read()).get("helper") == 1
    except Exception:
        return False


def watch(httpd, grace=4, lost=90, first=120):
    """Stop when no NetViz page is open: `grace` seconds after the last window said goodbye (closed or reloaded), `lost`
    seconds when the connection just broke (the computer slept, the browser stalled), `first` when none ever opened."""
    t0 = time.time()
    while not _stopping.is_set():
        time.sleep(0.5)
        with _alive_lock:
            n, seen, last, bye = _alive["n"], _alive["seen"], _alive["last"], _alive["bye"]
        now = time.time()
        wait = grace if bye >= last - 2 else lost
        if (not seen and now - t0 > first) or (seen and n == 0 and now - last > wait):
            break
    print("No NetViz window open: stopping.")
    _stopping.set()
    stop_all()  # a simulation still running is killed too
    httpd.shutdown()


def message_box(text):
    if IS_WIN:
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, text, "NetViz", 0x10)
            return
        except Exception:
            pass
    print(text)


def main():
    global PORT
    handler = functools.partial(Handler, directory=str(ROOT))

    class Server(http.server.ThreadingHTTPServer):
        allow_reuse_address = not IS_WIN  # on Windows that would let two servers share the port

    httpd = None
    for port in range(PORT, PORT + 20):
        try:
            httpd = Server(("127.0.0.1", port), handler)
            PORT = port
            break
        except OSError:
            if APP and helper_at(port):  # NetViz is already running: just open another window on it
                open_window(f"http://127.0.0.1:{port}/")
                return
            if not APP:
                raise
    if httpd is None:
        raise OSError(f"no free port between {PORT} and {PORT + 19}")
    if APP:  # no console window (pythonw): keep a log instead; only now, so a second start does not empty the first one's log
        RUNS_DIR.mkdir(parents=True, exist_ok=True)
        sys.stdout = sys.stderr = open(RUNS_DIR / "helper.log", "w", encoding="utf-8", buffering=1)
    httpd.daemon_threads = True
    url = f"http://127.0.0.1:{PORT}/"
    print(f"NetViz: {url}  (serving {ROOT}; simulator settings in {CONF_FILE})")
    with httpd:
        if APP:
            threading.Thread(target=watch, args=(httpd,), daemon=True).start()
            if "--no-window" not in ARGS:  # (tests)
                open_window(url)
        else:
            print("Press Ctrl+C to stop.")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
    _stopping.set()
    stop_all()


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        if APP:
            message_box(f"NetViz could not start:\n{type(e).__name__}: {e}")
        raise
