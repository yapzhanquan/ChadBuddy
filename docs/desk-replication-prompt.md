# Build the News Impact Desk

You are building one screen of an AI copilot for financial advisers. I call it
**the desk**. Its job is to turn today's market headlines into a specific,
personal, evidence-backed message to the specific clients each headline
actually affects — and to prove on screen that every claim came from something
the client really said or something their portfolio really holds.

Build it so that a sceptic can click any claim on the page and land on its
source. That is the whole product; the rest is detail.

## Stack

The reference implementation is TypeScript with no UI framework (string-
templated HTML and a single `render()`), Convex for the backend and live
subscriptions, Bun to build. Swap any of it. What must survive translation is
the behaviour and the invariants below, not the tools. Assume a reactive
backend: the page subscribes to queries and re-renders when data changes, and
every number on screen is recomputed at render time rather than snapshotted at
module load.

## 1. Data model

```
clients      { key, name, sourceId, email, seq }
messages     { clientId, externalId, sourceId, sender, ts, text, via? }
keypoints    { clientId, sourceId, quote, kind, point, ts, model }
notes        { clientId, text, cite }
holdings     { clientKey, name, kind, classes[], invested, value,
               value1yAgo, series[], maturesAtIso?, lastUpdateDaysAgo }
marketEvents { ts, headline, summary, lean, classes[], sourceName,
               sourceUrl, impactNote, fetchedAt }
```

Notes on the fields that carry weight:

- `clients.key` is a short stable letter (`A`, `B`, `E`…). `clients.sourceId`
  is the messaging-platform chat id; a client whose `sourceId` starts with
  `seed:` is fictional demo data and **must not be sendable**.
- `messages.externalId` is the citation key — `F-001`, `A-069`. Stable,
  human-readable, unique across the whole book. Every citation anywhere in the
  UI is one of these, and clicking one opens that message highlighted in the
  thread.
- `keypoints` are mined personal facts. `kind` is one of `budget`, `goal`,
  `constraint`, `deadline`, `instruction`. `quote` **must be an exact
  substring** of the cited message's text. `point` is the fact restated in the
  adviser's words.
- `holdings.classes` is drawn from a closed set: `us-bonds`, `global-bonds`,
  `asia-equity`, `malaysia-equity`, `global-equity`, `tech-equity`,
  `money-market`.
- `marketEvents.lean` is one of `pressure`, `relief`, `watch`.
  `impactNote` is one plain line about what the story means for holders,
  phrased so it can be dropped into a client message, and containing no
  figures.

## 2. The wire — an hourly ingestion job

1. Fetch Google News RSS for a handful of coarse queries covering the book.
   The reference uses four: `US treasury yields federal reserve`,
   `bank of japan yen policy`, `malaysia bursa KLCI ringgit`,
   `global equity markets selloff rally`. One dead feed must not kill the sweep.
2. Keep items from the last 48 hours, dedupe by title, sort newest first, cap
   at 24 before the model sees anything.
3. One LLM call with a strict JSON schema. For each item the model returns
   `relevant` (would an adviser act on or mention this?), `lean`, `classes[]`,
   `summary` (two factual sentences, no advice), and `impactNote`.
4. Keep relevant items with at least one class, cap at 6, write to
   `marketEvents`.

Two rules make the feed checkable, and they are the point of the whole job:

- **The model never writes the headline or the URL.** The outlet's own
  headline is stored verbatim and the link is kept exactly as given, so every
  card in the UI still ends at a real article a sceptic can open. A feed where
  the model paraphrases headlines quietly stops being verifiable.
- **A sweep that returns nothing keeps the previous crop.** Never blank the
  desk on an outage — stale news beats an empty section that reads as broken.

## 3. Panel one — the wire (left column)

Every kept headline, impact-first. Each row shows the lean as a coloured glyph
and word, the headline, `source · time ago`, and either `N clients · RM X` or,
dimmed, `no exposure on the book`.

Sort by exposure descending, then newest first.

**Keep the zero-exposure events visible.** Breadth is the proof that the sweep
is real rather than curated, and a feed that only ever shows hits looks
handpicked.

## 4. Materiality — who a story touches

A holding is touched when **both**:

```
holding.value >= 25_000                                  // the materiality floor
holding.classes ∩ event.classes ≠ ∅
```

Exposure for a card is the sum of touched holding values; client count is the
distinct clients behind them.

## 5. Panel two — impact (right column, before a client is chosen)

Shows the headline, the summary, the source hostname, then every touched
client as a button. For each, compute three things:

**The tier** — how hard this story lands on this client's money. Deterministic,
computed from the client's own mined facts, so it is identical on every render
and every demo run:

```
dated = first keypoint whose kind is "deadline" or "constraint"

pressure && dated  →  action, high risk,      because: dated.point
pressure           →  watch,  moderate,       because: "no dated cash need on file — time absorbs the swing"
watch    && dated  →  watch,  moderate,       because: dated.point
otherwise          →  steady, low,            because: "the news leans in their favour"
                                                     or "no dated stakes near this"
```

**Reachable** — `sourceId` is non-empty and does not start with `seed:`. Only
reachable clients can actually be written to.

**Owed an answer** — their last message is from them and contains `?`. Return
the text and its `externalId`.

Sort the clients: **reachable first, then owed an answer, then tier rank, then
holding value descending.** An urgent client with no chat behind them is a dead
end however large the holding.

Two presentation rules that matter more than they look:

- A client with no chat behind them still appears, dimmed, tagged
  `demo data · no chat`, with the send button disabled and a tooltip saying
  why — never a server error at click time.
- Below the list, **name the clients this story does not touch**: "not touched
  by this: Priya, Adrian — no exposure to these classes". Saying who is fine is
  as much of the product as saying who is not, and it is what stops the desk
  reading as an alarm generator.

## 6. The churn radar (a strip above the wire)

Every client on one line, worst first, scored against **their own baseline**
rather than a global threshold. Four signals, each compared between a baseline
window and a recent window: reply latency, who starts conversations, questions
asked, and message length. Weights: latency `.3`, initiation `.25`, questions
`.25`, length `.2`, combined into a 0–100 composite.

The distinction worth building carefully:

```
silent = latency.severity < 0.25       // still replying at a normal speed
      && questions.severity  > 0.6     // but has stopped asking anything
      && initiation.severity > 0.6     // and stopped starting conversations
```

That is silent churn — the client who looks fine on every ordinary dashboard.
It fires regardless of the composite. Everything else falls out of the
composite: `>= 55` decaying, `>= 30` watch, otherwise healthy. A client who was
always slow must not be called silent for being slow again.

Each chip carries the computed headline, e.g. *"Replies in 40 minutes, and
hasn't asked a single question in 30 days"*. Sort by status band first, then
reachable, then composite. Clicking a chip opens that client's card under the
story that touches them, or their profile if none does.

## 7. Panel three — the outreach room

Replaces the impact panel when a client is chosen. Three zones:

**Header** — back to impact, client name, the holding in play, full profile.

**Left: "what they told you — lit when the draft uses it."** Every keypoint and
note as a row: a kind chip, the fact, and a cite chip that jumps to the source
message. A row lights up when the draft actually used it — implemented as *at
least two shared words longer than four characters* between the note text and
the draft. This is the single most persuasive thing on the screen: it shows the
message was built from that specific fact rather than decorated with it.

**Right: the draft.** An editable textarea whose content survives re-renders, a
Telegram/Email toggle, and buttons for approve-and-send, attach a file, and
regenerate.

## 8. The draft contract

Compose three strings and hand them to the model.

**FACTS** — everything the model is allowed to use, and the only place figures
may come from: client name; holding name, current value, invested amount,
classes; other affected holdings; the news source, headline, `impactNote` and
lean; every mined keypoint as `[kind] point ("quote" CITE)`; notes; the
computed risk level and the required stance; and, when they are owed an answer,
`STILL UNANSWERED — they asked "…" (CITE) and nobody has replied.`

**ASK** — the arc, chosen by tier. When a question is outstanding, prefix every
arc with: *open by answering it directly in one plain sentence, no apology
paragraph, no preamble, and only then go on.*

- *action* — (1) what happened, one plain line; (2) how it lands on their
  holding by name, tied to the personal situation they told you about, named;
  (3) the risk level to their plan using the word given in FACTS, and one line
  of why; (4) close by proposing a short meeting this week, offering two
  weekday choices and asking which suits.
- *watch* — what happened; how it touches their holding and their stated
  situation; the risk word from FACTS with one line on why nothing needs
  changing today; close with an open offer of availability.
- *steady* — what happened; then say plainly this one does **not** require
  anything from them and why, named from their own words; the risk word; close
  warmly. The point is they hear it from you first.

**VOICE** — appended verbatim to every ask:

> Voice: a helpful, professional, detailed relationship manager, personal to
> this client. Never offer your own opinion — recommend only what the client's
> own words support, and name which of their words the recommendation rests on.

Three gates sit around the model:

- **Digit guard** — the server refuses any figure in the output that is not
  present in FACTS. A model allowed to write numbers will eventually write one
  wrong by RM 40,000.
- **Verbatim gate** — a quote is valid only if it is an exact substring of the
  cited message after whitespace normalisation. Case-sensitive. This makes
  fabricated *evidence* impossible; it does not make fabricated *inference*
  impossible, so treat it as a floor.
- **Template fallback** — a deterministic template is always composed, from the
  same facts, in the same arcs. It is what shows instantly while the model
  writes, what shows when the guard refuses, and the whole answer when there is
  no model. The label above the draft always says which one is on screen:
  *drafted by chadbuddy · woven from the news and their own words* versus
  *template — the model is off; the impact line is the classifier's*.

Cache drafts by a content-derived id (client, a hash of the headline, holding,
regenerate nonce) so a draft costs one call ever rather than one per render.
Hash the headline rather than the event id — a sweep that re-inserts rows mints
new ids for the same story.

## 9. Non-negotiables

1. Never invent a figure. Every number traces to the holdings table.
2. Never rewrite a headline or a link.
3. Every claim on screen carries a cite chip that opens the real message.
4. The risk tier is computed from data and handed to the model as a fact — the
   model never decides how risky something is.
5. Nothing sends without a human pressing a button.
6. A client who cannot be messaged says so, before the click.
7. Name the clients a story does *not* affect.
8. A failed refresh keeps the last good data.

## 10. Acceptance checks

- Click a headline with no exposure: it is still listed, dimmed, and says so.
- Click a headline with exposure: reachable clients lead, anyone owed a reply
  leads within that, and untouched clients are named underneath.
- Open a client who asked a question: the draft's first sentence answers it,
  quoting them.
- Open a client with a dated cash need under a pressure story: the tier reads
  action, and the draft ends with two named weekday options.
- Every cite chip opens the cited message, highlighted.
- Turn the model off: drafts still appear, the label says template, and no
  figure appears that is not in the holdings table.
- Point the book at a client with no chat: their send button is disabled and
  explains why.
