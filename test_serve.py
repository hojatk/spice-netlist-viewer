"""Tests for the NetViz helper (serve.py): what it may read, write and run. Standard library only.

    python test_serve.py          (or: python\\python.exe test_serve.py with the Python that comes with NetViz)

No simulator, browser or file window is used; everything happens in a temporary folder.
"""
import os
import pathlib
import sys
import tempfile
import threading
import time
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import make_versions  # noqa: E402
import serve  # noqa: E402


class Folder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        serve._editable.clear()

    def tearDown(self):
        serve._editable.clear()
        self.tmp.cleanup()

    def write(self, rel, text, raw=None):
        p = self.dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        if raw is not None:
            p.write_bytes(raw)
        else:
            p.write_text(text, encoding="utf-8", newline="")
        return p


class Saving(Folder):
    def setUp(self):
        super().setUp()
        self.net = self.write("proj/main.cir", "T\r\nX1 a b AMP\r\n.include sub\\amp.lib\r\n.end\r\n")
        self.amp = self.write("proj/sub/amp.lib", None, raw="* amp µ\r\n.subckt AMP a b\r\nR1 a b 1k\r\n.include dio.inc\r\n.ends\r\n".encode("cp1252"))
        self.dio = self.write("proj/sub/dio.inc", "* d\n.model D1 D\n")
        self.other = self.write("elsewhere/secret.txt", "do not touch")

    def test_only_opened_files_and_what_they_include(self):
        self.assertTrue(serve.save_netlist({"path": str(self.amp), "text": "x", "via": str(self.net)}).get("needSaveAs"), "netlist not opened")
        serve._remember(self.net, self.net.read_bytes())
        for path, via in ((self.other, self.net), (self.amp, None)):
            r = serve.save_netlist({"path": str(path), "text": "x", "via": str(via) if via else ""})
            self.assertTrue(r.get("needSaveAs"), f"{path.name} via {via}")
        self.assertEqual(self.other.read_text(), "do not touch")

    def test_included_file_keeps_its_form(self):
        serve._remember(self.net, self.net.read_bytes())
        raw = self.amp.read_bytes()
        text = serve.decode(raw).replace("\r\n", "\n")
        r = serve.save_netlist({"path": str(self.amp), "text": text, "via": str(self.net), "base": serve._stamp(self.amp)})
        self.assertTrue(r["ok"])
        self.assertEqual(self.amp.read_bytes(), raw, "Windows-1252 and CRLF kept")
        r = serve.save_netlist({"path": str(self.dio), "text": "* d\n.model D2 D\n", "via": str(self.net), "base": serve._stamp(self.dio)})
        self.assertTrue(r["ok"], "a file included by an included file")

    def test_changed_on_disk_is_a_conflict(self):
        serve._remember(self.net, self.net.read_bytes())
        r = serve.save_netlist({"path": str(self.net), "text": "T\n.end\n", "base": "1:1"})
        self.assertTrue(r.get("conflict"))


class Includes(Folder):
    def test_edited_library_is_used_instead_of_the_disk_file(self):
        run = self.dir / "run"
        run.mkdir()
        (run / "amp.lib").write_text("* edited", encoding="utf-8")
        self.write("proj/sub/amp.lib", "* on disk")
        net = "T\n.include sub\\amp.lib\n.lib \"C:\\x\\My Lib.lib\" TT\n"
        out, info = serve.resolve_includes(net, str(self.dir / "proj"), {"amp.lib": "* edited"}, run)
        self.assertIn(str(self.dir / "proj" / "sub" / "amp.lib"), out, "not edited: the file on disk")
        out, info = serve.resolve_includes(net, str(self.dir / "proj"), {"amp.lib": "* edited"}, run, ["amp.lib"])
        self.assertIn(".include amp.lib", out, "edited: the copy in the run folder")
        self.assertIn('"C:\\x\\My Lib.lib" TT', out, "other lines unchanged")

    def test_a_relative_library_cannot_leave_the_run_folder(self):
        run = self.dir / "run"
        run.mkdir()
        serve.resolve_includes("T\n.include ..\\..\\escape.lib\n", "", {"escape.lib": "x"}, run)
        self.assertFalse((self.dir.parent / "escape.lib").exists())


class Results(Folder):
    def test_results_go_only_beside_a_netlist(self):
        conf = {"resultsNext": True}
        net = self.write("p/rc.cir", "T\n.end\n")
        self.assertEqual(serve._results_home(str(net), conf), net)
        for bad in (str(self.dir / "p" / "missing.cir"), str(self.write("p/x.raw", "x")), "rc.cir", ""):
            self.assertIsNone(serve._results_home(bad, conf), bad)
        self.assertIsNone(serve._results_home(str(net), {"resultsNext": False}))

    def test_moved_under_the_netlist_name(self):
        net = self.write("p/rc test.cir", "T\n.end\n")
        run = serve.Run("t", "ngspice", self.dir / "run")
        run.dir.mkdir()
        for n in ("circuit.raw", "circuit.op.raw", "circuit.log", "circuit.cir"):
            (run.dir / n).write_text(n)
        run.save_to = net
        moved, err = serve._move_results(run, ["circuit.raw", "circuit.op.raw"])
        self.assertEqual(err, "")
        self.assertEqual(sorted(p.name for p in net.parent.iterdir()), ["rc test.cir", "rc test.log", "rc test.op.raw", "rc test.raw"])
        self.assertEqual(sorted(p.name for p in run.dir.iterdir()), ["circuit.cir"], "the netlist as run stays")


class Watch(unittest.TestCase):
    """The helper stops soon after the last window closes, survives a reload, and waits when a connection breaks."""

    def trial(self, events):
        class H:
            down = None

            def shutdown(self):
                self.down = time.time()
        serve._stopping.clear()
        serve._alive.update(n=1, seen=True, last=time.time(), bye=0.0)
        h, t0 = H(), time.time()
        th = threading.Thread(target=serve.watch, args=(h,), kwargs=dict(grace=0.6, lost=2.5, first=30), daemon=True)
        th.start()
        events()
        th.join(10)
        serve._stopping.clear()
        return h.down - t0 if h.down else None

    def test_closed(self):
        def ev():
            time.sleep(0.2)
            serve._alive["bye"] = time.time()
            serve._alive.update(n=0, last=time.time())
        self.assertLess(self.trial(ev), 2.0)

    def test_connection_lost(self):
        def ev():
            time.sleep(0.2)
            serve._alive.update(n=0, last=time.time())
        self.assertGreater(self.trial(ev), 2.5)

    def test_reload(self):
        def ev():
            time.sleep(0.2)
            serve._alive["bye"] = time.time()
            serve._alive.update(n=0, last=time.time())
            time.sleep(0.3)
            serve._alive["n"] = 1  # the reloaded page
            time.sleep(1.5)
            serve._alive["bye"] = time.time()
            serve._alive.update(n=0, last=time.time())
        self.assertGreater(self.trial(ev), 1.8, "still there after the reload")


class Versions(unittest.TestCase):
    def test_pages_name_the_current_files(self):
        here = pathlib.Path(__file__).resolve().parent
        for page in make_versions.PAGES:
            text = (here / page).read_bytes().decode("utf-8")
            self.assertIn("?v=", text, page)
            self.assertEqual(text, make_versions.stamped(page), f"{page}: run make_versions.py")


class Requests(unittest.TestCase):
    """Only this page may use the helper: Host and Origin must be the helper itself."""

    def same_site(self, host, origin=None):
        h = serve.Handler.__new__(serve.Handler)
        h.headers = {"Host": host, **({"Origin": origin} if origin else {})}
        return serve.Handler._same_site(h)

    def test_host_and_origin(self):
        here = f"127.0.0.1:{serve.PORT}"
        self.assertTrue(self.same_site(here))
        self.assertTrue(self.same_site(here, "http://" + here))
        self.assertFalse(self.same_site(here, "https://evil.example"))
        self.assertFalse(self.same_site("evil.example"), "DNS rebinding")


if __name__ == "__main__":
    unittest.main(verbosity=2)
