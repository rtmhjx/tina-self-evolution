#!/usr/bin/env python3
"""Build the offline illustrated handbook from the same data as the iOS view."""
import argparse
import base64
import html
import json
import plistlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONTENT = ROOT / "奶Coo" / "GuideContent.json"
OUTPUT = ROOT / "奶coo-iOS-图文使用说明.html"
ICON = ROOT / "奶Coo" / "Assets.xcassets" / "MilkMark.imageset" / "MilkMark.png"

ICONS = {
    "computer": '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M9 21h6M12 17v4"/>',
    "qr": '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><path d="M8 8h2v2H8zM14 8h2v2h-2zM8 14h2v2H8zM14 14h2v2h-2z"/>',
    "phone": '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M10 5h4M11 19h2"/>',
    "chat": '<path d="M4 5h16v12H9l-4 3v-3H4z"/><path d="M8 9h8M8 13h5"/>',
    "media": '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="m4 17 5-5 3 3 2-2 6 5"/>',
    "send": '<circle cx="12" cy="12" r="9"/><path d="M12 17V7m-4 4 4-4 4 4"/>',
    "pet": '<path d="M12 3c-4 0-7 3-7 7v4c0 3 3 5 7 5s7-2 7-5v-4c0-4-3-7-7-7z"/><path d="M8 5 7 2m9 3 1-3M9 12h.1M15 12h.1M10 15h4"/>',
    "sync": '<path d="M20 8a8 8 0 0 0-14-2L4 8m0-4v4h4M4 16a8 8 0 0 0 14 2l2-2m0 4v-4h-4"/>',
    "camera": '<rect x="3" y="6" width="18" height="14" rx="2"/><path d="M8 6l1-2h6l1 2"/><circle cx="12" cy="13" r="4"/>',
    "sliders": '<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="10" cy="18" r="2"/>',
    "eye": '<path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="2.5"/>',
    "world": '<path d="m12 3 9 5-9 5-9-5 9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
    "search": '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
    "list": '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h1m3 0h4M8 12h1m3 0h4M8 16h1m3 0h4"/>',
    "bell": '<path d="M5 17h14l-2-3V9a5 5 0 0 0-10 0v5zM10 20h4"/>',
    "check": '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
    "document": '<path d="M6 3h8l4 4v14H6zM14 3v4h4M9 11h6M9 15h6M9 18h4"/>',
    "share": '<path d="M12 15V3m-4 4 4-4 4 4M5 12v8h14v-8"/>',
    "link": '<path d="m9 15 6-6M8 18H6a4 4 0 0 1 0-8h3m6 4h3a4 4 0 0 0 0-8h-2"/>',
    "question": '<circle cx="12" cy="12" r="9"/><path d="M9 9a3 3 0 1 1 4 3c-1 .4-1 1-1 2m0 3h.1"/>',
}

def esc(value):
    return html.escape(str(value), quote=True)

def validate(book):
    with (ROOT / "奶Coo" / "Info.plist").open("rb") as file:
        assert plistlib.load(file)["CFBundleShortVersionString"] == book["version"], "guide/app version mismatch"
    pages = {"chat", "events", "worlds", "alerts", "camera", "model", "connection", "diagnostics"}
    ids = [chapter["id"] for chapter in book["chapters"]]
    assert len(ids) == len(set(ids)) and ids, "chapter IDs must be unique"
    for index, chapter in enumerate(book["chapters"], 1):
        assert chapter["number"] == f"{index:02d}" and chapter["page"] in pages
        assert chapter["icon"] in ICONS and 2 <= len(chapter["scene"]) <= 3 and chapter["steps"]
        assert all(item["icon"] in ICONS and item["label"] for item in chapter["scene"])
        assert all(step["title"] and step["detail"] for step in chapter["steps"])
        assert chapter["screen"]["title"] and chapter["screen"]["rows"]
        assert all(row["label"] and row["kind"] in {"action", "field", "toggle", "text"} for row in chapter["screen"]["rows"])

def build(book):
    symbols = "".join(f'<symbol id="icon-{name}" viewBox="0 0 24 24">{path}</symbol>' for name, path in ICONS.items())
    navigation = "".join(f'<a href="#{esc(c["id"])}"><span>{esc(c["number"])}</span> {esc(c["title"])}</a>' for c in book["chapters"])
    sections = []
    for c in book["chapters"]:
        scene = "".join(f'<li><span class="scene-icon"><svg aria-hidden="true"><use href="#icon-{esc(v["icon"])}"/></svg></span><span>{esc(v["label"])}</span></li>' for v in c["scene"])
        steps = "".join(f'<li><span class="step-number">{i}</span><div><h3>{esc(step["title"])}</h3><p>{esc(step["detail"])}</p></div></li>' for i, step in enumerate(c["steps"], 1))
        notes = "".join(f'<li>{esc(note)}</li>' for note in c["notes"])
        rows = ""
        for row in c["screen"]["rows"]:
            marker = '<span aria-hidden="true">›</span>' if row["kind"] == "action" else ""
            rows += f'<li class="mock-{esc(row["kind"])}"><span>{esc(row["label"])}</span>{marker}</li>'
        sections.append(f'''<section id="{esc(c["id"])}" class="chapter" aria-labelledby="title-{esc(c["id"])}">
          <div class="chapter-heading"><span class="chapter-number">{esc(c["number"])}</span><div><p class="eyebrow">奶coo · 使用指南</p><h2 id="title-{esc(c["id"])}">{esc(c["title"])}</h2><p class="subtitle">{esc(c["subtitle"])}</p></div></div>
          <ol class="scene" aria-label="步骤示意">{scene}</ol>
          <figure class="mockup"><figcaption>页面示意 <span>示意图不可点击</span></figcaption><div class="mock-screen"><strong>{esc(c["screen"]["title"])}</strong><ul>{rows}</ul></div></figure>
          <h3 class="small-heading">怎么做</h3><ol class="steps">{steps}</ol>
          <aside class="notes"><h3>记住这些</h3><ul>{notes}</ul></aside>
        </section>''')
    logo = base64.b64encode(ICON.read_bytes()).decode("ascii")
    return TEMPLATE.replace("@@VERSION@@", esc(book["version"])).replace("@@TITLE@@", esc(book["title"])) \
        .replace("@@SUBTITLE@@", esc(book["subtitle"])).replace("@@INTRO@@", esc(book["intro"])) \
        .replace("@@LOGO@@", logo).replace("@@SYMBOLS@@", symbols).replace("@@NAV@@", navigation).replace("@@SECTIONS@@", "\n".join(sections))

TEMPLATE = '''<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark light"><title>@@TITLE@@</title>
<style>
:root{color-scheme:dark;--bg:#0c1515;--panel:#152121;--text:#f3f7ed;--muted:#b4c1b9;--mint:#68e1b6;--yellow:#efda92;--line:#30413b}
*{box-sizing:border-box}html{scroll-padding-top:85px}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.72 "PingFang SC","Microsoft YaHei",system-ui,sans-serif}
a{color:inherit}svg{fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.wrap{max-width:840px;margin:auto;padding:0 20px}.hero{padding:42px 0 28px;background:radial-gradient(circle at 85% 15%,#285c4c 0,transparent 38%),linear-gradient(140deg,#142b23,#0c1515 75%)}
.hero-top{display:flex;align-items:center;gap:14px}.logo{width:60px;height:60px;border-radius:16px}.eyebrow{margin:0;color:var(--mint);font-size:12px;letter-spacing:.1em;font-weight:700}.version{margin-left:auto;color:var(--yellow);font-size:12px;letter-spacing:.08em}
h1{font-size:clamp(30px,7vw,48px);line-height:1.15;letter-spacing:-.04em;margin:32px 0 12px}.lead{font-size:18px;color:#d8e9dc;margin:0}.intro{font-size:14px;color:var(--muted);max-width:580px;margin:16px 0 0}
.nav-shell{position:sticky;top:0;z-index:2;background:#0c1515ee;border-block:1px solid var(--line);backdrop-filter:blur(14px)}.nav{display:flex;gap:8px;overflow:auto;padding-top:11px;padding-bottom:11px;scrollbar-width:thin}.nav a{white-space:nowrap;text-decoration:none;border:1px solid var(--line);border-radius:999px;padding:5px 12px;font-size:13px}.nav a span{color:var(--mint);font-size:11px}.nav a:hover,.nav a:focus-visible{border-color:var(--mint)}
main{padding-top:28px;padding-bottom:45px}.chapter{margin-bottom:18px;padding:25px;border:1px solid var(--line);border-radius:22px;background:var(--panel)}.chapter-heading{display:flex;gap:16px;align-items:flex-start}.chapter-number{display:grid;place-items:center;flex:none;width:48px;height:48px;background:var(--mint);color:#072116;border-radius:15px;font-weight:800}.chapter-heading .eyebrow{letter-spacing:.06em}
h2{font-size:25px;line-height:1.25;margin:3px 0}.subtitle{color:var(--muted);font-size:14px;margin:2px 0 0}.scene{list-style:none;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:22px 0;padding:17px 8px;background:#0b1715;border-radius:16px}.scene li{display:flex;flex-direction:column;align-items:center;text-align:center;gap:8px;font-size:12px;line-height:1.4;color:#d9e6db;min-width:0}.scene li:not(:last-child){border-right:1px solid #263c34}.scene-icon{display:grid;place-items:center;width:48px;height:48px;border-radius:15px;background:#183b2f;color:var(--mint)}.scene svg{width:25px;height:25px}
.mockup{margin:0 0 22px}.mockup figcaption{display:flex;justify-content:space-between;font-size:14px;font-weight:700;margin-bottom:9px}.mockup figcaption span{font-size:11px;color:var(--muted);font-weight:400}.mock-screen{background:#0b1715;border:1px solid #2b4036;border-radius:15px;padding:14px}.mock-screen strong{font-size:14px}.mock-screen ul{list-style:none;padding:0;margin:10px 0 0;display:grid;gap:7px}.mock-screen li{display:flex;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:8px;background:#22332a;font-size:13px;line-height:1.45}.mock-screen .mock-action{color:var(--mint);background:#29473a}.mock-screen .mock-field{border:1px dashed #536b5b;color:#c2d0c5}.mock-screen .mock-toggle:after{content:'● ━';color:var(--mint)}
.small-heading{font-size:15px;margin:0 0 15px}.steps{list-style:none;padding:0;margin:0;display:grid;gap:18px}.steps li{display:flex;gap:13px}.step-number{display:grid;place-items:center;flex:none;width:26px;height:26px;border-radius:50%;background:var(--mint);color:#072116;font-size:12px;font-weight:800}.steps h3{font-size:15px;line-height:1.5;margin:0 0 4px}.steps p{font-size:14px;color:var(--muted);margin:0}
.notes{margin-top:23px;padding:16px 18px;background:#352f1c70;border:1px solid #564c2f;border-radius:15px}.notes h3{font-size:14px;color:var(--yellow);margin:0 0 7px}.notes ul{margin:0;padding-left:18px}.notes li{font-size:13px;color:#d9d6bc;margin:5px 0}.footer{border-top:1px solid var(--line);padding:22px 0 40px;color:var(--muted);font-size:13px}.footer strong{color:var(--text)}
@media(max-width:420px){.wrap{padding-left:14px;padding-right:14px}.hero{padding-top:28px}h1{margin-top:25px}.chapter{padding:19px 16px}.scene{gap:3px}.scene li{font-size:11px}.scene-icon{width:42px;height:42px}}
@media print{:root{color-scheme:light;--bg:white;--panel:white;--text:#102018;--muted:#354b40;--line:#bccdc2}.hero,.nav-shell{background:white}.nav-shell{position:static}.chapter{break-inside:avoid}.scene{background:#eef6f0}.notes{background:#faf4df}.notes li{color:#4b432d}}
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" style="position:absolute;width:0;height:0;overflow:hidden" aria-hidden="true">@@SYMBOLS@@</svg>
<header class="hero"><div class="wrap"><div class="hero-top"><img class="logo" src="data:image/png;base64,@@LOGO@@" alt="奶coo 图标"><p class="eyebrow">Coo 的手机小伙伴</p><span class="version">iOS @@VERSION@@</span></div>
<h1>@@TITLE@@</h1><p class="lead">@@SUBTITLE@@</p><p class="intro">@@INTRO@@</p></div></header>
<div class="nav-shell"><nav class="wrap nav" aria-label="章节目录">@@NAV@@</nav></div>
<main class="wrap">@@SECTIONS@@</main>
<footer class="wrap footer"><strong>给体验者</strong> · 说明与苹果端源码候选同步，图形仅为操作示意；尚未完成苹果真机验收。<br>日志请先预览，再自行选择分享方式。</footer>
</body></html>'''

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="check the existing handbook is up to date")
    args = parser.parse_args()
    book = json.loads(CONTENT.read_text(encoding="utf-8"))
    validate(book)
    rendered = build(book)
    if args.check:
        if not OUTPUT.exists() or OUTPUT.read_text(encoding="utf-8") != rendered:
            raise SystemExit("Handbook is missing or out of date")
        print(f"Handbook content matches {len(book['chapters'])} in-app chapters")
    else:
        OUTPUT.write_text(rendered, encoding="utf-8")
        print(f"Created {OUTPUT} ({len(book['chapters'])} chapters)")

if __name__ == "__main__":
    main()
