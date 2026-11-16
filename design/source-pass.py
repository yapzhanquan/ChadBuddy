import re, sys, html
BANNED_CSS = r"\bborder(-[a-z]+)?\s*:|box-shadow|text-shadow|gradient\(|::?(before|after|selection|marker)|\bfilter\s*:|backdrop-filter|mask|clip-path|\banimation|\btransition|@keyframes|(?<!text-)\btransform\s*:|outline\s*:|text-decoration|background-image|url\((?!\"fonts/)"
BANNED_HTML = r"<(svg|canvas|img|picture|video|iframe|button|input|form|hr|table)\b"
COPY = ["ChadBuddy", "Which relationships are decaying, why, and what is owed.", "Every claim traceable to a message.",
        "Adrian Lim", "silent", "148", "days", "3", "owed", "Faizal Rahman", "“This week hard. Next week better.”", "B-041",
        "Michelle Tan", "“A written summary is fine for now, thanks. No need for a call this quarter.”", "C-051",
        "From", "105 characters", "to", "20", "RM", "436,600", "Nothing sends without", "you."]
def lum(h):
    h = h.lstrip("#"); r, g, b = (int(h[i:i+2], 16) / 255 for i in (0, 2, 4))
    f = lambda c: c / 12.92 if c <= .03928 else ((c + .055) / 1.055) ** 2.4
    return .2126 * f(r) + .7152 * f(g) + .0722 * f(b)
def ratio(a, b):
    la, lb = sorted([lum(a), lum(b)], reverse=True); return (la + .05) / (lb + .05)
bad = 0
for L in "ABCDEFGHIJ":
    s = open(f"{L}.html", encoding="utf-8").read()
    css = re.search(r"<style>(.*?)</style>", s, re.S).group(1)
    css_nocomment = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    body = re.search(r"<body>(.*)</body>", s, re.S).group(1)
    text = html.unescape(re.sub(r"<[^>]+>", " ", body)); text = re.sub(r"\s+", " ", text)
    issues = []
    for m in re.finditer(BANNED_CSS, css_nocomment): issues.append("css:" + m.group(0))
    for m in re.finditer(BANNED_HTML, body): issues.append("html:" + m.group(0))
    missing = [c for c in COPY if c not in text]
    if missing: issues.append("missing copy: " + " | ".join(missing))
    bg = re.search(r"html\{ background: (#[0-9A-Fa-f]{6})", css).group(1)
    inks = sorted(set(re.findall(r"(?<![-\w])color: (#[0-9A-Fa-f]{6})", css_nocomment)))
    cr = ", ".join(f"{c} {ratio(c, bg):.1f}" for c in inks)
    low = [c for c in inks if ratio(c, bg) < 4.5]
    fonts = sorted(set(re.findall(r'font-family: "([^"]+)"; src', css)))
    print(f"{L}: ground {bg} · {len(inks)} ink{'s' if len(inks) != 1 else ''} [{cr}] · fonts {', '.join(fonts)}")
    if low: print(f"   below 4.5:1 → {low} (allowed only on large text)")
    for i in issues: print("   ISSUE", i); bad += 1
print("source pass:", "clean" if bad == 0 else f"{bad} issues")
