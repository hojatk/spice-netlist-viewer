"""Makes guide.html (the user guide as a web page) from README.md, so both always say the same.

    python\\python.exe make_guide.py

Standard library only. Understands the Markdown README.md uses: headings, paragraphs, lists (nested by indent),
tables, block quotes, rules, **bold**, *italic*, `code`, [links](url) and backslash escapes.
"""
import html
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parent


def inline(text):
    """Markdown inline marks -> HTML, with everything else escaped."""
    keep = []

    def stash(s):
        keep.append(s)
        return f"\x00{len(keep) - 1}\x00"
    text = re.sub(r"`([^`]+)`", lambda m: stash(f"<code>{html.escape(m.group(1))}</code>"), text)
    text = re.sub(r"\\([\\`*_\[\]()#+\-.!|>])", lambda m: stash(html.escape(m.group(1))), text)
    text = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", lambda m: stash(
        f'<a href="{html.escape(m.group(2), quote=True)}"{" target=\"_blank\" rel=\"noopener\"" if m.group(2).startswith("http") else ""}>'
        f"{inline(m.group(1))}</a>"), text)
    text = html.escape(text, quote=False)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<em>\1</em>", text)
    return re.sub("\x00(\\d+)\x00", lambda m: keep[int(m.group(1))], text)


def slug(text, used):
    s = re.sub(r"[^\w]+", "-", re.sub(r"<[^>]+>", "", text).lower()).strip("-") or "part"
    base, k = s, 2
    while s in used:
        s, k = f"{base}-{k}", k + 1
    used.add(s)
    return s


def convert(md):
    lines = md.replace("\r\n", "\n").split("\n")
    out, toc, used = [], [], set()
    para = []
    lists = []  # open lists: [(indent, tag)]
    i = 0

    def flush():
        if para:
            out.append("<p>" + inline(" ".join(para)) + "</p>")
            para.clear()

    def close_lists(indent=-1):
        while lists and lists[-1][0] > indent:
            out.append(f"</li></{lists.pop()[1]}>")

    while i < len(lines):
        line = lines[i]
        s = line.strip()
        m_list = re.match(r"^(\s*)([-*]|\d+\.)\s+(.*)$", line)
        if not s:
            flush()
            i += 1
            continue
        if m_list:
            flush()
            ind, tag = len(m_list.group(1)), "ol" if m_list.group(2)[0].isdigit() else "ul"
            if lists and ind > lists[-1][0]:
                out.append(f"<{tag}>")
                lists.append((ind, tag))
            else:
                close_lists(ind)
                if lists and lists[-1][0] == ind and lists[-1][1] == tag:
                    out.append("</li>")
                else:
                    if lists and lists[-1][0] == ind:
                        out.append(f"</li></{lists.pop()[1]}>")
                    out.append(f"<{tag}>")
                    lists.append((ind, tag))
            out.append("<li>" + inline(m_list.group(3)))
            i += 1
            continue
        if lists and line.startswith(" ") and not s.startswith("|"):  # a list item's text going on
            out[-1] += " " + inline(s)
            i += 1
            continue
        close_lists()
        m = re.match(r"^(#{1,3})\s+(.*)$", s)
        if m:
            flush()
            level, text = len(m.group(1)), inline(m.group(2))
            if level == 1:
                out.append(f"<h1>{text}</h1>")
            else:
                sid = slug(text, used)
                toc.append((level, sid, re.sub(r"<[^>]+>", "", text)))
                if level == 2:
                    out.append(f'</section><section class="part" id="{sid}">' if any(t[0] == 2 for t in toc[:-1]) else f'<section class="part" id="{sid}">')
                    out.append(f'<h2>{text}</h2>')
                else:
                    out.append(f'<h3 id="{sid}">{text}</h3>')
            i += 1
            continue
        if s == "---":
            flush()
            i += 1
            continue
        if s.startswith(">"):
            flush()
            quote = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                quote.append(lines[i].strip()[1:].strip())
                i += 1
            out.append('<aside class="note">' + inline(" ".join(quote)) + "</aside>")
            continue
        if s.startswith("|"):
            flush()
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                if not all(re.fullmatch(r":?-{3,}:?", c) for c in cells):
                    rows.append(cells)
                i += 1
            head, body = rows[0], rows[1:]
            t = ["<div class=\"tbl\"><table><thead><tr>" + "".join(f"<th>{inline(c)}</th>" for c in head) + "</tr></thead><tbody>"]
            for r in body:
                t.append("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in r) + "</tr>")
            out.append("".join(t) + "</tbody></table></div>")
            continue
        para.append(s)
        i += 1
    flush()
    close_lists()
    if any(t[0] == 2 for t in toc):
        out.append("</section>")
    return "\n".join(out), toc


PAGE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NetViz user guide</title>
<!-- Made by make_guide.py from README.md: edit README.md, then run make_guide.py again. -->
<style>
:root { --bg: #f6f7f9; --panel: #fff; --text: #1f2328; --muted: #5f6b7a; --line: #dfe3e8; --accent: #2f6fde; --accent-soft: #e8effc; --code: #f1f3f6; --note: #fff7e6; --note-line: #f0c36d; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #16181c; --panel: #1e2126; --text: #e6e8eb; --muted: #9aa3ad; --line: #30353c; --accent: #7aa7ff; --accent-soft: #23304a; --code: #2a2e35; --note: #2d2718; --note-line: #8a6d2c; }
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: 16px; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.6 "Segoe UI", system-ui, -apple-system, sans-serif; }
a { color: var(--accent); }
.layout { display: grid; grid-template-columns: 270px minmax(0, 1fr); max-width: 1180px; margin: 0 auto; }
nav { position: sticky; top: 0; align-self: start; height: 100vh; overflow: auto; padding: 22px 14px 40px 22px; border-right: 1px solid var(--line); }
nav .brand { font-weight: 700; font-size: 17px; margin-bottom: 2px; }
nav .sub { color: var(--muted); font-size: 12.5px; margin-bottom: 14px; }
nav input { width: 100%; padding: 6px 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--panel); color: var(--text); font: inherit; font-size: 13.5px; }
nav ol { list-style: none; margin: 14px 0 0; padding: 0; font-size: 13.5px; }
nav li { margin: 1px 0; }
nav li.l3 { padding-left: 14px; font-size: 13px; }
nav a { display: block; padding: 3px 8px; border-radius: 5px; color: var(--text); text-decoration: none; }
nav a:hover { background: var(--accent-soft); }
nav a.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
nav li.hide { display: none; }
main { padding: 28px 40px 80px; min-width: 0; }
h1 { font-size: 30px; margin: 0 0 6px; }
h2 { font-size: 22px; margin: 0 0 10px; padding-top: 6px; }
h3 { font-size: 17px; margin: 22px 0 6px; }
.part { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 20px 26px 12px; margin: 22px 0; }
.part.hide { display: none; }
p, li { max-width: 78ch; }
ul, ol { padding-left: 22px; }
li { margin: 3px 0; }
code { font: 13px/1.4 Consolas, "Cascadia Mono", monospace; background: var(--code); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; }
.tbl { overflow-x: auto; margin: 10px 0 14px; }
table { border-collapse: collapse; font-size: 14px; }
th, td { border: 1px solid var(--line); padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: var(--code); }
.note { background: var(--note); border-left: 4px solid var(--note-line); padding: 10px 14px; border-radius: 6px; margin: 14px 0; max-width: 78ch; }
mark { background: #ffe27a; color: #1f2328; border-radius: 2px; }
.none { display: none; color: var(--muted); margin-top: 20px; }
.top { position: fixed; right: 18px; bottom: 18px; padding: 6px 11px; border-radius: 18px; background: var(--panel); border: 1px solid var(--line); color: var(--text); text-decoration: none; font-size: 13px; box-shadow: 0 2px 8px rgba(0,0,0,.12); }
@media (max-width: 860px) {
  .layout { grid-template-columns: 1fr; }
  nav { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--line); }
  main { padding: 18px 14px 60px; }
  .part { padding: 16px 16px 8px; }
}
@media print {
  nav, .top { display: none; }
  .layout { display: block; }
  .part { border: 0; padding: 0; break-inside: avoid-page; }
  body { background: #fff; color: #000; }
}
</style>
</head>
<body>
<div class="layout">
<nav aria-label="Contents">
  <div class="brand">NetViz</div>
  <div class="sub">User guide</div>
  <input type="search" id="q" placeholder="Search the guide…" aria-label="Search the guide">
  <ol id="toc">
__TOC__
  </ol>
</nav>
<main>
__BODY__
<p class="none" id="none">Nothing in the guide matches.</p>
</main>
</div>
<a class="top" href="#">↑ Top</a>
<script>
(function () {
  // the contents list follows the part being read
  const links = [...document.querySelectorAll('#toc a')], byId = new Map(links.map(a => [a.getAttribute('href').slice(1), a]));
  const seen = new IntersectionObserver(es => {
    for (const e of es) if (e.isIntersecting) {
      links.forEach(a => a.classList.remove('on'));
      const a = byId.get(e.target.id); if (a) a.classList.add('on');
    }
  }, { rootMargin: '0px 0px -70% 0px' });
  document.querySelectorAll('.part, h3[id]').forEach(el => seen.observe(el));
  // search: only the parts that contain every word stay; the words are marked
  const q = document.getElementById('q'), parts = [...document.querySelectorAll('.part')];
  const plain = parts.map(p => p.innerHTML);
  q.addEventListener('input', () => {
    const words = q.value.trim().toLowerCase().split(/\\s+/).filter(Boolean);
    let any = false;
    parts.forEach((p, k) => {
      p.innerHTML = plain[k];
      const hit = !words.length || words.every(w => p.textContent.toLowerCase().includes(w));
      p.classList.toggle('hide', !hit);
      const li = byId.get(p.id) && byId.get(p.id).parentElement;
      if (li) li.classList.toggle('hide', !hit);
      if (hit) any = true;
      if (hit && words.length) mark(p, words);
    });
    links.forEach(a => { const li = a.parentElement; if (li.classList.contains('l3')) { const t = document.getElementById(a.getAttribute('href').slice(1)); li.classList.toggle('hide', !!(t && t.closest('.part.hide'))); } });
    document.getElementById('none').style.display = any ? 'none' : 'block';
  });
  function mark(root, words) {
    const re = new RegExp('(' + words.map(w => w.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')).join('|') + ')', 'gi');
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), nodes = [];
    while (walk.nextNode()) nodes.push(walk.currentNode);
    for (const n of nodes) {
      if (!re.test(n.nodeValue)) continue;
      re.lastIndex = 0;
      const span = document.createElement('span');
      span.innerHTML = n.nodeValue.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(re, '<mark>$1</mark>');
      n.replaceWith(...span.childNodes);
    }
  }
})();
</script>
</body>
</html>
"""


def main():
    body, toc = convert((HERE / "README.md").read_text(encoding="utf-8"))
    items = "\n".join(f'    <li class="l{lvl}"><a href="#{sid}">{html.escape(text)}</a></li>' for lvl, sid, text in toc)
    page = PAGE.replace("__TOC__", items).replace("__BODY__", body)
    (HERE / "guide.html").write_text(page, encoding="utf-8", newline="\n")
    print(f"guide.html: {len(toc)} sections, {len(page) // 1024} KB")


if __name__ == "__main__":
    main()
