"""Writes design/round-1/capsules/A.md … J.md — the withheld concept capsules."""
import os

COMMON_ASSUMPTIONS = (
    "Working copy is drawn from ChadBuddy itself: the product proposition, the overview's 'silent 148 days · 3 owed', "
    "the market desk's RM 436,600, the brand-mark note that a decaying client's average message falls from 105 characters "
    "to 20, and two verbatim client messages from the sample threads (B-041, C-051). 'Nothing sends without you.' is "
    "provisional working copy written for this round. Client names are the product's sample personas, not real people. "
    "Joining punctuation between a name, a quote and a reference is typesetting, not copy."
)

C = {
"A": dict(
 premise="ChadBuddy's decay signal is a reply that shortens: a client's average message falls from 105 characters to 20. The page is set as that thread, from its longest statement to its shortest.",
 font="Crimson Pro (variable, weight 200–900, roman and italic). Jacques Le Bailly, Netherlands. Primary source github.com/Fonthausen/CrimsonPro. SIL OFL 1.1, free for web embedding and redistribution with the licence. Fallback: Georgia.",
 roles="One family carries every role. Order is by message length, longest first: proposition, Michelle Tan's verbatim message, the traceability claim, Faizal Rahman's verbatim message, Adrian Lim's status, the approval line, the decay figure, the sum, the name.",
 rules="Nine steps, each smaller, lighter and narrower than the last: size 64px → 14px (clamped to viewport), weight 640 → 240, measure 19ch → 8ch. Verbatim messages in italic; references in roman at about half size. Sentence case. Old-style proportional figures; the decay figure switches to lining tabular figures. Tracking tightens on large steps (-0.022em) and opens on the smallest (+0.03em).",
 color="Ground #DCE5EC (pale cold blue). One ink: #13202F (navy-black), 100% of text. Contrast 12.9:1.",
 space="Single left-aligned column from a deep left margin (13vw). Ragged right. Vertical gaps shrink with each step (40px → 16px). No second column. The lower right of the page stays empty.",
 signature="The column itself is the decay curve: each line is a shorter reply than the one above, and the product's own name arrives last, as the shortest reply of all.",
 invariants="Monotonic shrink of size, weight and measure down the page; one ink; the name last and smallest.",
 variation="Number of steps; which statements occupy them, provided the order follows length.",
 prohibited="Re-centering; a second accent colour; giving the name a large lockup at the top.",
 risks="The smallest steps (14px, weight 240) are near the floor for legibility on low-DPI screens.",
 round2="Interface: list rows and notifications shorten and lighten as a relationship decays; the dashboard's hierarchy follows message length, not a fixed type scale.",
),
"B": dict(
 premise="ChadBuddy's verbatim gate: only words a client actually wrote may be quoted, and everything ChadBuddy says must point back to them. The page has two voices that never mix.",
 font="EB Garamond (variable, weight 400–800, width 75–100, roman and italic). Georg Duffner (Austria), extended by Octavio Pardo. Primary source github.com/octaviopardo/EBGaramond12. SIL OFL 1.1. Fallback: Garamond, Times New Roman.",
 roles="Client words: the only large type, in the italic. ChadBuddy's voice: small capitals in the margins — names to the left of each quote, references to the right, notes below.",
 rules="Quotes 28–92px italic, weight 420, balanced wrapping, hanging first punctuation; the shorter quote is set larger. Margin text 13–16px small caps, tracked +0.06–0.1em, old-style figures (tabular in references). Lead note in normal case at 16–20px.",
 color="Ground #2B1915 (dark oxblood). Primary ink #F4EAE0 (client words, about 60% of the page by area). Secondary ink #C4A79A (everything ChadBuddy says, about 40%). Contrast 14.1:1 and 7.5:1.",
 space="Three-column grid 15 : 58 : 12 (margin, quote, reference) with baseline alignment across a row. Large vertical silences between quotes (40–104px). Collapses to one column under 560px.",
 signature="The only large type on the page is something a client actually said; the product only ever speaks small, in the margin beside it.",
 invariants="Two voices, two inks; quotes italic and large; system text small caps in margins; references beside the quote they cite.",
 variation="Number of quotes shown; margin side in right-to-left languages.",
 prohibited="Setting any system text larger than a quote; quotation marks on anything not verbatim.",
 risks="On narrow screens the margin logic collapses into a single column and loses the left/right distinction.",
 round2="Interface: the client room and evidence cards; citations as marginal small caps; every claim visibly anchored to its quote.",
),
"C": dict(
 premise="The advisor's book is a ledger: people, days, sums and references. ChadBuddy's work is keeping those entries aligned and accountable.",
 font="Intel One Mono (Regular 400, Medium 500). Frere-Jones Type (US) for Intel. Primary source github.com/intel/intel-one-mono (release V1.5.0 woff2). SIL OFL 1.1. Fallback: Consolas, ui-monospace.",
 roles="One monospaced voice. Entries (names, statements) in the main ink; figures (days, owed, the sum) in a second ink; references (B-041, C-051, the traceability claim, the decay figure) in a third.",
 rules="One size for entries (13–18px), the sum at 2.6× as the single scale change. Line height 1.7 throughout. Lining tabular figures. Sentence case. Medium weight only for the name and the approval line.",
 color="Ground #E1E9DA (pale ledger green). Entries #18221B (about 65%). Figures #7A4510 brown (about 20%). References #4F6156 grey-green (about 15%). Contrast 13.1, 6.3, 5.3:1.",
 space="A character grid: columns of 15ch, 17ch, up to 46ch and 7ch with 2ch gutters, so names, days, sums and references align vertically. One empty line between sections. Under 760px the grid folds to two columns.",
 signature="Every element sits on a single character grid, so people, their silence, the money and the evidence line up like entries in a book.",
 invariants="Monospace only; character-based columns; figures in their own ink.",
 variation="Column order; how many entries.",
 prohibited="Proportional fonts for entries; centering; decorative rules between rows (spacing carries separation).",
 risks="Long verbatim quotes wrap within the 46ch column and break the one-line-per-entry rhythm.",
 round2="Interface: the clients list, approval queue and market desk as aligned ledgers; money and day counts always in the figure ink.",
),
"D": dict(
 premise="ChadBuddy lives as a small island centred at the top of the screen, above the advisor's other work. It must say what matters in the space of a notch, and defer the rest.",
 font="Alegreya Sans (Regular, Medium, Bold, Italic). Juan Pablo del Peral, Huerta Tipográfica (Argentina). Primary source github.com/huertatipografica/Alegreya-Sans. SIL OFL 1.1. Fallback: Segoe UI.",
 roles="Top line: the name in bold, then the most urgent relationship. Second line in italic: the most recent client message. Everything else waits at the bottom edge at the smallest size.",
 rules="Top line 14–17px, tracked +0.015em; name +0.03em bold. Second line 12–14px italic. Bottom text 12px, tracked +0.03em, centred, wrapping at 52ch. Lining tabular figures.",
 color="Ground #0D0E10 (the island's black). One ink #E6E2D8, 100%. Contrast 14.9:1.",
 space="Two bands only: a centred top band and a centred bottom band, with the whole height between them empty. Items in a line are separated by 1.6em of space, not punctuation.",
 signature="The page is almost entirely silence; the type sits exactly where the island sits and nowhere else.",
 invariants="Centred top band; empty middle; one ink; small sizes only.",
 variation="Which relationship occupies the top line; how much waits at the bottom.",
 prohibited="Any large type; filling the middle; adding a second ink for emphasis.",
 risks="All text is small; on a large monitor the composition may read as unfinished rather than deliberate.",
 round2="Interface: the idle and peek states of the island; a rule that the compact states hold at most one line of meaning.",
),
"E": dict(
 premise="ChadBuddy measures silence in days. The number of days is the loudest fact about a relationship, so it governs the page.",
 font="League Gothic Condensed (display) by Micah Rich and Caleb Maclennan, The League of Moveable Type (US), github.com/theleagueof/league-gothic, SIL OFL 1.1. Commit Mono (variable 200–700) by Eigil Nikolajsen (Denmark), github.com/eigilnikolajsen/commit-mono, MIT licence. Fallbacks: Arial Narrow; Consolas.",
 roles="The count '148' at page scale in League Gothic. Every other word in Commit Mono at footnote size; names in weight 650.",
 rules="Numerals 220–900px (58vw), line height 0.78, lining figures. Text 12–15px, line height 1.55, tabular figures. 'silent', 'days', '3 owed' and the approval line in the second ink.",
 color="Ground #344150 (slate). Primary ink #ECF0F3 (the count and plain text, about 85%). Secondary ink #F0A27F (oxide; the words that qualify the silence and what is owed, about 15%). Contrast 9.1 and 5.0:1.",
 space="The numerals bleed off the left edge (-0.03em) and fill the width. A name-and-status line runs above them, justified to both edges. Notes sit below in an auto-fit grid of 30ch columns.",
 signature="One number at architectural scale; the words that explain it are footnotes around it.",
 invariants="One dominant count; mono footnotes; oxide only for qualifiers and obligations.",
 variation="Which count leads (days silent, days overdue, days to maturity).",
 prohibited="Two large numbers at once; setting names large.",
 risks="The giant numeral is decorative to screen readers (it duplicates '148' in the status line) and is marked aria-hidden.",
 round2="Interface: the client room header and alert states lead with the single most important count.",
),
"F": dict(
 premise="A relationship is a sequence of turns. Who spoke last, and how long the gap has been, is the signal ChadBuddy reads.",
 font="Recursive (variable: weight 300–1000, MONO 0–1, CASL 0–1, slant). Stephen Nixon, Arrow Type (US). Primary source github.com/arrowtype/recursive (1.085). SIL OFL 1.1. Fallback: Segoe UI.",
 roles="Client words flush right in the casual voice (CASL 1, weight 560). ChadBuddy and the advisor flush left in the linear voice (CASL 0). References and counts in the monospaced voice (MONO 1).",
 rules="Client quotes 20–50px; system text 14–17px; names weight 700; the name 20–28px weight 800. Space between turns is elapsed time: about a day 16–28px, about a week 36–70px, Adrian's 148 days 120–300px.",
 color="Ground #E6E3EE (pale lavender). Client #1F3D2C (deep green, about 40%). ChadBuddy #2B2A36 (about 35%). References #55625A (about 15%). Owed #B0402B (about 10%). Contrast 9.4, 11.2, 5.1, 4.6:1.",
 space="A single column with two edges: right for the client, left for everything else. No horizontal gutter system; vertical space is the only measure of time.",
 signature="The right edge belongs to the client, the left to everyone else, and the space between turns is the length of the silence.",
 invariants="Edge = speaker; casual = client; vertical gap = elapsed time.",
 variation="Gap scale; how many turns.",
 prohibited="Chat bubbles or boxes; centring either voice; equal gaps regardless of time.",
 risks="The 148-day gap leaves a tall empty region that may read as a layout error.",
 round2="Interface: the client thread view, where message spacing encodes reply latency.",
),
"G": dict(
 premise="Nothing leaves ChadBuddy without the advisor's approval. Everything it finds or drafts is provisional until a person acts.",
 font="League Spartan (variable, weight 100–900). Tyler Finck, The League of Moveable Type (US). Primary source github.com/theleagueof/league-spartan. SIL OFL 1.1. Fallback: Segoe UI.",
 roles="Drafted and derived text: weight 200–250, right-aligned, top. The approval line: weight 800, 'you.' at 900, bottom left, the largest type. Measures and figures: small, weight 250, bottom.",
 rules="Approval line 54–176px, line height 0.9, tracking -0.035em, max 9ch. Drafted lede 1.5× body at weight 200; body 15–20px. Name uppercase, tracked +0.14em, weight 400. Lining tabular figures.",
 color="Ground #FFFFFF. Primary ink #0F0E0C (the human act, about 45% by area). Secondary ink #6E685F (everything drafted, about 55%). Contrast 19.3 and 5.5:1.",
 space="Three rows: drafted block top right (max 44ch), the act anchored bottom left, small measures along the bottom edge. The diagonal between them stays open.",
 signature="Weight is permission: the system's text is thin and waiting; the only heavy type is the person's act, and 'you' is the heaviest word.",
 invariants="Two weights far apart; the act is always the heaviest and largest; drafted text always thin.",
 variation="Which act is shown (send, approve, call).",
 prohibited="Bold for emphasis inside drafted text; a third weight in between.",
 risks="Weight 200 at 15px on white is near the legibility floor at low DPI.",
 round2="Interface: buttons and states where approval is the only heavy element; drafts render light until approved.",
),
"H": dict(
 premise="A relationship drifts. The longer the silence, the further away the person feels: ChadBuddy's job is noticing distance.",
 font="Cormorant (variable, weight 300–700, roman and italic). Christian Thalmann, Catharsis Fonts (Switzerland). Primary source github.com/CatharsisFonts/Cormorant. SIL OFL 1.1. Fallback: Garamond.",
 roles="Near: the proposition, large. Drifting: the two clients' verbatim messages, smaller, in italic, each lower and further right. Far: Adrian Lim's silence, smallest and dimmest. The remaining claims sit at the bottom-right edge.",
 rules="Near 34–84px weight 500; first drift 22–44px italic; second drift 17–28px italic; far 14–18px. Names uppercase at 0.5× tracked +0.12em. Old-style figures.",
 color="Ground #101828 (night blue). Near #ECE4D4 (about 55%). Drifting #9DA6B8 (about 25%). Far #8590A8 (about 20%). Contrast 14.0, 7.3, 5.5:1.",
 space="Absolute placement on a diagonal: each step is lower (top 7%, 34%, 52%, 72%) and further right (left 6vw, 22vw, 40vw, 60vw). Under 640px it becomes a stacked column with increasing indents.",
 signature="Distance down and across the page is time since they last spoke; the dimmest ink belongs to the person who has drifted furthest.",
 invariants="Monotonic drift down-right; size and ink dim with distance.",
 variation="Angle of drift; number of people.",
 prohibited="Aligning people on one edge; giving the furthest person the strongest ink.",
 risks="Absolute positions can overlap at unusual aspect ratios between 640px and 900px wide.",
 round2="Interface: the overview's needs-you list as a field of distances; urgency read as proximity.",
),
"I": dict(
 premise="ChadBuddy's mark is two bars, the second shorter: a message and the reply that came back shorter. Every statement on the page is set as that pair.",
 font="Archivo (variable, weight 100–900, width 62–125). Héctor Gatti, Omnibus-Type (Argentina). Primary source github.com/Omnibus-Type/Archivo. SIL OFL 1.1. Fallback: Segoe UI.",
 roles="Each pair: the first line wide (width 125) and full; its partner below in the same family, condensed (width 62) and shorter. The name and approval line open as the first pair.",
 rules="First lines 22–52px weight 620 (quotes 19–38px weight 480); partner lines 18–34px weight 460; the name 44–128px weight 860, tracking -0.04em. Lining tabular figures.",
 color="Ground #D6CFBE (dry clay). Primary #1F241C (first lines, about 65%). Secondary #46523F (partner lines, about 28%). Accent #963A17 (the figures that measure shortening: 148, 3, 105, 20; about 7%). Contrast 10.2, 5.3, 4.6:1.",
 space="Left-aligned pairs with a 0.1em internal gap and 26–58px between pairs. No columns. The sum stands alone as an unpaired line at the end.",
 signature="Every pair is a message and its shorter reply, made by moving only the width axis of one family.",
 invariants="Pairs; wide then condensed; accent only on measuring figures.",
 variation="Which statements pair; the width extremes.",
 prohibited="Using a second family for the reply; colour as the only difference between lines.",
 risks="Width 62 at 18px is tight for long partner lines.",
 round2="Interface: list rows as message/reply pairs; the logo's two-bar proportion as the rhythm of headings and their subtitles.",
),
"J": dict(
 premise="ChadBuddy watches money held on behalf of people, with dates when it matures. The page takes the gravity of a deed: a sum, and the people it belongs to.",
 font="Junicode 2 (variable, weight 300–700, width 75–125, roman and italic). Peter S. Baker (independent, US). Primary source github.com/psb1558/Junicode-font. SIL OFL 1.1. Fallback: Garamond.",
 roles="The sum centred and largest. Names as signatories in spaced small capitals. Clients' verbatim messages in italic beneath their names. Closing statements small; the approval line in small capitals.",
 rules="Sum 56–168px at width 92, old-style proportional figures, currency in small caps at 0.32×. Names 14–17px small caps tracked +0.22em. Quotes 17–25px italic. Lede 17–23px. Close 13–16px.",
 color="Ground #0F1D18 (green-black). Document #ECE3CB (about 50%). Names #C2AE7C (about 15%). Client words and references #98C2AD (about 30%). Owed #E58A6B (about 5%). Contrast 13.6, 8.0, 8.8, 6.8:1.",
 space="One centred axis, symmetric, max 46em. Vertical rhythm 18–38px between blocks. Generous outer margins (8vw).",
 signature="The figure is set like a sum on a deed, and the people around it like signatories.",
 invariants="Centred symmetry; old-style figures; names in small caps; client words in italic.",
 variation="Which sum leads; how many signatories.",
 prohibited="Left-aligned layouts; lining figures for the sum; sans serif.",
 risks="Centred, ceremonial composition may read as slow for a daily working tool.",
 round2="Interface: maturity and renewal views, statements, and anything that concerns money held for a client.",
),
}

os.makedirs("design/round-1/capsules", exist_ok=True)
for k, c in C.items():
    md = f"""# Direction {k}

**Premise.** {c['premise']}

**Typeface.** {c['font']}

**Hierarchy and roles.** {c['roles']}

**Type rules.** {c['rules']}

**Canvas and inks.** {c['color']}

**Space.** {c['space']}

**Signature relationship.** {c['signature']}

**Candidate invariants.** {c['invariants']}
**Allowed variation.** {c['variation']}
**Prohibited normalization.** {c['prohibited']}

**Assumptions.** {COMMON_ASSUMPTIONS}
**Risks.** {c['risks']}

**Round 2 translation.** {c['round2']}
"""
    open(f"design/round-1/capsules/{k}.md", "w", encoding="utf-8", newline="\n").write(md)
print("wrote", len(C), "capsules")
