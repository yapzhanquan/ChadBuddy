# Direction A

**Premise.** ChadBuddy's decay signal is a reply that shortens: a client's average message falls from 105 characters to 20. The page is set as that thread, from its longest statement to its shortest.

**Typeface.** Crimson Pro (variable, weight 200–900, roman and italic). Jacques Le Bailly, Netherlands. Primary source github.com/Fonthausen/CrimsonPro. SIL OFL 1.1, free for web embedding and redistribution with the licence. Fallback: Georgia.

**Hierarchy and roles.** One family carries every role. Order is by message length, longest first: proposition, Michelle Tan's verbatim message, the traceability claim, Faizal Rahman's verbatim message, Adrian Lim's status, the approval line, the decay figure, the sum, the name.

**Type rules.** Nine steps, each smaller, lighter and narrower than the last: size 64px → 14px (clamped to viewport), weight 640 → 240, measure 19ch → 8ch. Verbatim messages in italic; references in roman at about half size. Sentence case. Old-style proportional figures; the decay figure switches to lining tabular figures. Tracking tightens on large steps (-0.022em) and opens on the smallest (+0.03em).

**Canvas and inks.** Ground #DCE5EC (pale cold blue). One ink: #13202F (navy-black), 100% of text. Contrast 12.9:1.

**Space.** Single left-aligned column from a deep left margin (13vw). Ragged right. Vertical gaps shrink with each step (40px → 16px). No second column. The lower right of the page stays empty.

**Signature relationship.** The column itself is the decay curve: each line is a shorter reply than the one above, and the product's own name arrives last, as the shortest reply of all.

**Candidate invariants.** Monotonic shrink of size, weight and measure down the page; one ink; the name last and smallest.
**Allowed variation.** Number of steps; which statements occupy them, provided the order follows length.
**Prohibited normalization.** Re-centering; a second accent colour; giving the name a large lockup at the top.

**Assumptions.** Working copy is drawn from ChadBuddy itself: the product proposition, the overview's 'silent 148 days · 3 owed', the market desk's RM 436,600, the brand-mark note that a decaying client's average message falls from 105 characters to 20, and two verbatim client messages from the sample threads (B-041, C-051). 'Nothing sends without you.' is provisional working copy written for this round. Client names are the product's sample personas, not real people. Joining punctuation between a name, a quote and a reference is typesetting, not copy.
**Risks.** The smallest steps (14px, weight 240) are near the floor for legibility on low-DPI screens.

**Round 2 translation.** Interface: list rows and notifications shorten and lighten as a relationship decays; the dashboard's hierarchy follows message length, not a fixed type scale.
