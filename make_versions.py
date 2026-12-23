"""Puts a version number behind every script and style sheet in index.html and tests.html: app.js -> app.js?v=1a2b3c4d.

    python\\python.exe make_versions.py

The number is made from the file's content, so it changes only when the file does. Browsers keep files of a website for
a while (GitHub Pages: 10 minutes); a new number makes them fetch the new file, and old and new files are never mixed.
Run it after changing a .js or .css file, before publishing. test_serve.py fails when it was forgotten.
"""
import hashlib
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parent
PAGES = ("index.html", "tests.html")
LINK = re.compile(r'((?:src|href)=")([\w.-]+\.(?:js|css))(?:\?v=\w*)?(")')


def version(path):
    # the same whatever line ends git or an editor gives the file
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()[:8]


def stamped(page):
    """The page's text with the current version numbers."""
    text = (HERE / page).read_bytes().decode("utf-8")
    return LINK.sub(lambda m: f"{m.group(1)}{m.group(2)}?v={version(HERE / m.group(2))}{m.group(3)}", text)


def main():
    for page in PAGES:
        new = stamped(page).encode("utf-8")
        changed = new != (HERE / page).read_bytes()
        if changed:
            (HERE / page).write_bytes(new)
        print(f"{page}: {'updated' if changed else 'already up to date'}")


if __name__ == "__main__":
    main()
