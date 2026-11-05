# WhatsApp as a second platform: plan and running log

Read this first when resuming. It records what is done, what was decided and
why, what Meta's own docs confirmed, and what is still open.

## Scope decision (2026-11-05)

**One advisor, one number: yours.** Connecting other advisors (Embedded Signup
for many numbers, per-advisor isolation, the always-on relay in §8) is out of
scope until you say otherwise. Phase 5 shrinks to connecting your own number,
and §8 stays as notes only. The adapter stays keyed by `phone_number_id`, so
nothing built now blocks adding advisors later.

Answers recorded the same day:
- **Number:** Meta's test number for Phases 1–4. Whether your real number joins
  later (via Coexistence through a BSP or Tech Provider) is decided once that
  works.
- **Q1 resolved:** you will install Docker Desktop. The Phase 1 proof runs
  against the docker Convex.
- **Q4 resolved:** presence status replies go to **both** platforms. No gate is
  needed in the bridge's routing; WhatsApp clients get the same reply as
  Telegram clients.
- **Phase 1 start:** approved 2026-11-05.
- **Q2, Meta app:** lend the existing app ("Auto reply Rag 1 (WA)") to
  ChadBuddy during Phases 3–4 and switch it back afterwards. While it is lent,
  the aesthetic clinic project receives nothing. The switch itself still needs
  an explicit OK at the moment it happens, and so does the switch back.

## Status

| Phase | State |
|---|---|
| 0 · Read and plan | **done, 2026-11-05.** Awaiting review. |
| 1 · Multi-platform plumbing, Telegram only | **done 2026-11-05.** All checks pass, and the restart proof passed against a throwaway docker Convex. Awaiting review. See the Phase 1 log below. |
| 2 · WhatsApp adapter, offline | **done 2026-11-05.** 41 offline tests, mutation-checked. See the Phase 2 log. |
| 3 · Live receive, test number | **built and proven locally, 2026-11-05**, including through a public tunnel. **Waiting on you:** pointing the Meta app's callback at the tunnel (it stops the clinic project receiving), then a message from your phone. See the Phase 3 log. |
| 4 · Send through the outbox | **built and proven locally, 2026-11-05**, including the hand-off buttons in the real page. **Waiting on you:** one real send to your allow-listed number, and a click test of "Open in WhatsApp". See the Phase 4 log. |
| 5 · Connect WhatsApp (Coexistence) | not started. Waits on Tech Provider status or a Solution Partner (BSP). |
| 6 · Chat-export import | **done 2026-11-05**, proven end to end locally. Ready for your first real export. See the Phase 6 log. |

Baseline on `chadbuddy2.0` @ `42dd717`, before any change: `bun run check`,
`bun run check:backend`, `bun test bridge/` (31 pass), `bun run verify:seed` and
`bun run verify:ui` all pass. `cloudflared` 2026.10.0 is installed; `docker` is
not.

`convex/_generated/ai/guidelines.md` is gitignored and installed per machine
by `npx convex ai-files install`. Installed and read on 2026-11-05 (Q6
resolved). The installer also rewrote the line endings of `AGENTS.md` and
`CLAUDE.md`, with no content change; that was reverted.

### Phase 1 log (2026-11-05)

What changed:
- `convex/platform.ts` (new): `platformValidator`, `platformOf` (missing means
  telegram), `sourceKey`, and `chatBySource` / `clientBySource` /
  `ringingBySource`: the only way to find a row by its native id.
- `convex/schema.ts`: optional `platform` on `chats`, `clients`, `outbox`,
  `ringing`; `by_platform_source` on `chats`, `clients`, `ringing`;
  `by_platform` on `pairing`.
- `upsertChats`, `pickClients`, `ingestBatch`, `clientForSource`,
  `clientBySource`, `calls.fromTelegram`, `calls.ringStart` and `voice.ingest`
  take an optional `platform` (default telegram) and look up by the pair.
  `setPairing` keeps one row per platform. `chats.recent` returns `platform` and
  marks `tracked` on the pair. `chats.pairing` returns the Telegram row only;
  the new `chats.pairings` returns all rows. All three outbox writers
  (`queueSend`, the agent's auto-send, presence) stamp the client's platform;
  `outbox.pending` always returns one.
- `bridge/main.ts`: runs a list of sources built from env (Telegram today).
  Each source has its own pairing row, sweep, backfill and live handlers. A
  source that fails to connect or start is reported on its own row and left
  out; the bridge exits only when none is running, which for Telegram alone is
  the old behaviour. Outbox rows are routed by `row.platform`.
- `.env.example` (new), `bridge/README.md` (`chats.pairings`).
- `.gitignore`: now ignores every `.env*` except `.env.example`. A file named
  `.env whatsapp` with your WhatsApp credentials was sitting untracked in the
  project root and was **not** ignored by the old rules. Its contents were not
  read.

Decisions made on the way:
- **Legacy rows are found through `by_source`, not an `eq(undefined)` index
  range.** `guidelines.md` doesn't say whether an index range can match a
  missing field, so the code doesn't depend on it. `by_platform_source` is the
  main lookup; for Telegram only, a miss falls back to `by_source` and accepts
  only a row with no platform. The `by_source` indexes therefore stay.
  `upsertChats` stamps the platform on every chat it touches, so Telegram chats
  migrate by being listed. Clients and seed rows keep no platform, which reads
  as Telegram.
- **An outbox row for a platform the bridge isn't running is marked failed**
  ("no whatsapp connection on this bridge"), not left queued. A queued row
  would go out whenever that platform next came up, possibly hours after it
  was approved.
- `scripts/dev.ts` is unchanged. Its "no Telegram session, skip the bridge"
  preflight is still correct while Telegram is the only source; it changes in
  Phase 3, when WhatsApp can start a bridge on its own.
- Log lines now name the platform where they count ("published 12 telegram
  chats", "telegram connected").

Checks after Phase 1: `bun run check`, `bun run check:backend`,
`bunx tsc -p convex/tsconfig.json`, `bun test bridge/` (31 pass),
`verify:seed`, `verify:ui`, `bun run build`: all pass.

**Machine setup, same day:**
- Docker Desktop 4.98.0 was installed with winget. The engine is 29.9.2, on
  WSL 2.
- **The Convex self-hosted images moved** from `ghcr.io/get-convex/…` (now
  refusing anonymous pulls with 403) to `ghcr.io/convex/convex-backend` and
  `ghcr.io/convex/convex-dashboard`, per the compose file in
  `get-convex/convex-backend` `main`. `docker-compose.yml` was updated. Any
  teammate on the old file will hit "denied".
- The local Convex is running (`chadbuddy` project, `chadbuddy_data` volume),
  with this branch's schema and functions pushed. **It holds no data yet.**
- `.env.local` was created with the `WHATSAPP_*` lines copied from
  `.env whatsapp` (values never displayed; `ANTHROPIC_API_KEY` deliberately
  left out), plus `CONVEX_SELF_HOSTED_URL` and the admin key. The admin key
  contains `|`, so it is single-quoted. Unquoted, it breaks shell `source`.
  `.env whatsapp` also has `WHATSAPP_TEST_NUMBER`, which the brief doesn't
  name; it was copied anyway (probably the allow-listed recipient for
  Phase 4).

**Restart proof.** The real bridge can't start on this machine: there are no
Telegram credentials and no `.tg/` session. So the proof replays the bridge's
own mutation sequence (`upsertChats` → `pickClients` → `ingestBatch`, with
`platform`) twice, as a restart does. It ran against a **throwaway** docker
Convex (`-p chadbuddy-proof`, port 3310) loaded with the four seed threads,
which was then deleted with its volume. Script: `scripts-local/phase1-proof.ts`
(gitignored). 13/13 checks passed:
- A legacy (platform-less) seed client is found through the fallback, and an
  existing message dedupes (0 inserted).
- A Telegram run inserts 3; the restart inserts **0** and keeps the same key.
- The same digits on WhatsApp get their own client and key, the restart
  inserts 0, and the Telegram client is untouched.
- A WhatsApp lookup never falls back to a legacy Telegram row.
- The picker lists both chats with their platforms; `chats.pairing` is
  Telegram's row; `chats.pairings` has one row per platform; `outbox.pending`
  carries the right platform for each row.
- Export check: **233 messages, 233 unique `externalId`s, no duplicates**
  (226 seed + 1 + 3 + 3).

Side note: while it was being loaded, half of the **throwaway** instance's
admin key was printed in a shell error (the unquoted `|`). That instance is
deleted, so the key unlocks nothing. The main instance's key was never shown.

### Phase 2 log (2026-11-05)

`bridge/whatsapp/`:
- `webhook.ts`: `verifySubscription`, `verifySignature` (raw bytes,
  timing-safe; false whenever no secret is configured) and `parseWebhook`,
  which turns any payload into platform-neutral events (`message`, `echo`,
  `voice`, `contact`, `history`, `history-declined`, `status`, `account`)
  keyed by `phone_number_id`. Junk parses to nothing rather than throwing.
- `store.ts`: `bun:sqlite` under `.wa/<phone_number_id>/store.sqlite`.
  It dedupes on the wamid, answers `listChats` (contact name, then profile
  name, then `+digits`; Telegram's span and density definitions) and `history`
  (oldest first). Writes are synchronous.
- `graph.ts`: `phoneNumber` (proves the token at connect), `sendText`, and
  `media` (two-step voice download, 15 MB cap). `fetch` is injected. The token
  appears only in the `Authorization` header. `reasonFor` maps Meta codes to
  the outbox wording in §6.
- `source.ts`: `WhatsAppSource`. `receive(events)` stores first, then
  dispatches. Events that arrive before handlers exist are replayed when
  `onMessage`/`onVoice`/`onHistory` are registered. Successful API sends enter
  the thread as advisor messages (no echo comes back for them). `onCall` is a
  no-op, and voice notes are deduped so a redelivery isn't transcribed twice.
- `bridge/types.ts`: optional `onHistory` on `Source` (§5).

**Changed from the plan:** the webhook will answer 200 once events are in the
local store, not once they are in Convex. The store is durable on disk and
already deduped, so Meta's retry isn't needed to avoid loss. A Convex write
that fails is the same case as a Telegram ingest failing today: logged, and
recoverable by backfill from the store.

Tests: `bridge/whatsapp/{webhook,source}.test.ts` with fixtures in
`fixtures.ts` shaped like Meta's documented examples. They cover the
handshake; valid, tampered, missing and wrong-secret signatures; text and
captions; dropped bare media, stickers, reactions, button and list replies,
unsupported and plain audio files; voice notes; echoes as advisor messages;
contact names; history out of order, advisor vs client, placeholders dropped
and declined; duplicate deliveries; statuses never ingested; another number's
traffic ignored; sends (body shape, thread entry); and 131047, 190, 131056
and unknown errors, each with exactly one attempt. **Mutation check:**
skipping the signature check, accepting button labels, and emitting
duplicates each made tests fail (2, 7 and 1 failures).

### Phase 3 log (2026-11-05)

Built:
- `bridge/whatsapp/config.ts`: reads the `WHATSAPP_*` variables. It is "on"
  only when all four required ones are set; partial config is reported by
  name and treated as off. Defaults are `v27.0` and port 4330 (your
  `.env.local` pins `v23.0`, which works).
- `bridge/whatsapp/server.ts`: the receiver (`Bun.serve`, loopback,
  `/webhook/whatsapp`). It reads the raw bytes, then checks the signature
  (401), then routes by `phone_number_id` into the store, then answers 200; a
  store failure answers 500 so Meta redelivers. It refuses to start without
  `WHATSAPP_APP_SECRET`. Bodies over 5 MB get 413. Traffic for a number it
  doesn't serve is acknowledged once and ignored.
- `bridge/whatsapp/index.ts`: `whatsappSources()` is the only import the
  bridge makes from this directory.
- `bridge/main.ts`: adds WhatsApp sources, and on `onHistory` backfills a chat
  only if it is tracked.
- `scripts/dev.ts`: the bridge starts if **either** platform can (a Telegram
  session or the WhatsApp config). WhatsApp-only is announced.
- New scripts: `bun run wa:check` (names set + one read-only Graph call; prints
  no values) and `bun run wa:tunnel` (cloudflared quick tunnel; prints the exact
  callback URL to paste into Meta).
- `bridge/whatsapp/server.test.ts`: 8 tests over real loopback HTTP.

Verified:
- `wa:check`: the token works for **Test Number +1 555-173-9613**.
- **End to end, local** (`scripts-local/phase3-proof.ts`, gitignored): the
  real bridge, WhatsApp only, against a throwaway docker Convex loaded with the
  seed, fed signed Meta-shaped webhooks. 15/15. The handshake echoes the
  challenge and a wrong token gets 403. Unsigned gets 401. A new DM
  auto-promotes to client E. The echo is stored as the advisor's. Sticker,
  status and redelivery add nothing. After a restart, the chat list comes from
  the store, a redelivery adds 0, a new message adds 1, the key is unchanged
  and the citation ids are unique. The WhatsApp pairing row is `open`.
- **Through the public internet** (`scripts-local/tunnel-proof.ts`): the
  bridge plus `wa:tunnel`. The Meta-style handshake via the trycloudflare URL
  returns 200 with the challenge; a signed POST is ingested; unsigned gets 401.
- The throwaway Convex, the test `.wa/` store and the proof key file were
  deleted afterwards. The real local Convex holds no data.

**Found on the way (pre-existing, not changed): demo seeding writes into real
clients.** On every bridge start, `seed.demoStory` / `seed.demoWork`
(convex/seed.ts) insert authored content into whichever clients hold keys
A–F and H. That means invented *client messages* ("Anitha's wedding…" as
A-069…D-045; "relocating to Singapore" minted on **F**), plus key points and
dated tasks on E/F ("Reply to Vince…", "Answer Wen Shung…"). The code assumes
the original author's database, where A–D and H are seed clients and E/F are
two specific real Telegram chats. On any other database, real clients can
receive invented messages. That breaks "every claim traces to a real message".
The first proof run caught it: with no seed loaded, the WhatsApp client became
A and received A-069. With the seed loaded first (what `bun run dev` does on an
empty backend), your first two real clients become E and F, and **F would get
the invented relocation message.** Suggested fix, not applied: only write
story content into clients whose `sourceId` starts with `seed:`, or gate both
mutations behind an env flag the author's machine sets. (Q13)

**To finish Phase 3 (needs you):**
1. Your OK to point "Auto reply Rag 1 (WA)"'s callback URL at the tunnel. The
   clinic project stops receiving until it is switched back.
2. Start the stack (`bun run dev`, or `bun run bridge` plus `bun run wa:tunnel`),
   paste the printed callback URL and your verify token into Meta → WhatsApp →
   Configuration, and subscribe the `messages` field.
3. Message the test number from your phone. It should appear in the dashboard.

### Phase 4 log (2026-11-05)

Q11/Q12 settled by your instruction: **both** apps' buttons are offered,
each opens its own app with the draft typed in, and the running app is
reused.

Built:
- **Delivery, honestly.** `WhatsAppSource.sendMessage` returns the wamid.
  The message enters the thread only when a `sent`/`delivered`/`read` status
  arrives; a `failed` status calls `onSendFailed` with the mapped reason and
  the message never enters the thread. The thread feeds the decay engine's
  view of the advisor's replies, so a reply the client never got must not
  count. A status that beats the send's own response back is kept and
  honoured (store tables `pending`, `statuses`). The bridge records the wamid
  on the outbox row (`markSent({platformMessageId})`), and
  `outbox.deliveryFailed` turns a row that is still `sent` into `failed` with
  the reason. Never re-queued.
- **Attachments on a platform without `sendFile`** now fail with "attachments
  can't be sent on whatsapp yet" instead of silently sending the text alone.
  Telegram is unaffected.
- **Contact links** (`ContactLink` in `bridge/types.ts`). Each adapter builds
  them: WhatsApp gives a `draft` link for any phone number
  (`whatsapp://send?phone=…&text=…`, browser fallback `https://wa.me/…`).
  Telegram gives a `draft` link by username or phone (`tg://resolve?…`,
  fallback `t.me`), plus `call` (`tg://user?id=`) and `chat` (Telegram Web)
  for its own chats. The bridge asks **every** connected source for every
  chat and stores the result as `chats.links`. `threads.list` returns
  `links` and `chatApp` (a label). The page never compares a platform: it
  renders buttons from the links and shows the label.
- **Page:** "Open in <app>" buttons in the reply composer, both draft rooms
  and on idea cards (disabled when the idea isn't a send). The chat toggle
  and placeholder say the client's app. The ☏ Call button, the after-send
  "watch it land" step, and the "↗ <app>" button on suggestion rows each
  appear only when the client has the matching link, so WhatsApp clients no
  longer get Telegram's call screen. A hand-off writes an outbox row in the
  new `handed` state (`outbox.recordHandoff`), never `queued`, and the
  activity log shows it as "Opened in WhatsApp for you to send".
- **Tauri shell** (`src-tauri/src/lib.rs`): `open_external` allows
  `whatsapp://`, `https://wa.me/` and `https://t.me/`, refuses spaces, quotes
  and control characters, and **opens through `rundll32
  url.dll,FileProtocolHandler` instead of `cmd /C start`**. cmd reads `&` as a
  command separator, which would have cut the text off every draft link (and
  run the remainder as a command). New `protocol_installed(scheme)` checks
  `HKCR\<scheme>` or a default-app choice, so the page opens the installed
  app (Windows hands it to the running copy) and uses the browser link only
  when there is no app.

Verified:
- 90 bridge tests (new: sent-status → thread, failed-status → reason and no
  thread entry, early status, statuses for unknown sends, WhatsApp and
  Telegram link building including injection attempts). `cargo check`
  passes; the one warning (`let mut w`, lib.rs:141) predates this branch.
- **Local proof** (`scripts-local/phase4-proof.ts`, throwaway Convex; the
  bridge is stopped before anything is queued, so nothing can reach Meta),
  9/9. The WhatsApp client is labelled "WhatsApp" with exactly the WhatsApp
  draft link and no call/chat link. Seed clients read as Telegram with no
  links. A hand-off is `handed` and never pending. `deliveryFailed` turns
  sent into failed with the reason, and an unknown id changes nothing. A
  rerun caught `deliveryFailed` patching an older row with the same id;
  fixed to act only on rows still `sent`.
- **The real page in headless Edge** (`scripts-local/ui-proof.ts`) against
  the throwaway Convex: the WhatsApp client opens with the toggle "WhatsApp",
  placeholder "Message Mei on WhatsApp…", one "Open in WhatsApp" button, and
  no Call button. Screenshot checked.
- Throwaway Convex, test store, web server and browser profile removed. The
  real local Convex has the new schema pushed and still holds no data.

Not verifiable here, and needs you:
- **A real API send**: one message to your allow-listed number, inside the
  24h window (message the test number first), then one outside it to see the
  131047 reason. Only on your word.
- **A click on "Open in WhatsApp"** in the Tauri app. Neither WhatsApp nor
  Telegram is installed on this machine, so the "reuse the running app" path
  and the Store-app detection in `protocol_installed` are untested. The
  `rundll32` route keeps `&` by how it is documented to work; a click
  confirms it.

**Fixed on the way (pre-existing): live mode crashed on any client with no
messages in the 120-day window.** `src/derive.ts` read the first and last
message without checking there was one. On 2026-11-05 the demo client Grace
Lim (H, all messages in June) had aged out of the window, so `?live` failed
to load at all ("Cannot read properties of undefined (reading 'at')") and the
page stayed on the seed. Exactly those clients are the ones the backend
deliberately keeps ("a client who has said nothing in 120 days is the single
most important row"). `threads.list` now also returns each client's
first/last message time ever (`firstTs`/`lastTs`), and the page uses them
when the window is empty. Verified: the grid loads all 6 clients, including H.

**Q13 grows:** besides `demoStory`/`demoWork`, the bridge's startup import of
`data/import/holdings.sample.csv` attaches the author's demo holdings and
emails by client key. In the UI proof, the WhatsApp test client (E) was given
`yaphongsan+vince@…` as its email. On your real database, your first real
clients would inherit Vince's and Wen Shung's demo holdings and email
addresses, and email replies would go to those addresses.

### Phase 6 log (2026-11-05)

Built early, as planned, because Phase 5 is blocked on Tech Provider status
or a BSP.

- `bridge/whatsapp/export.ts` (pure): parses Android
  (`12/03/2026, 14:05 - Name: text`, with 12-hour and two-digit-year
  variants) and iOS (`[03/12/26, 9:15:02 AM] Name: text`) exports, with
  invisible direction marks, narrow no-break spaces and CRLF. Day-first vs
  month-first is read from the file (any first field over 12, any second over
  12), with `--order` for ambiguous files. Times are the phone's local clock
  plus `--tz`, default +08:00. Multi-line messages are joined. Dropped and
  counted: system notices (no `Name: `), `<Media omitted>`, `image omitted`,
  `<attached: …>`, deletions, voice and video calls, `null`. The
  `<This message was edited>` suffix is stripped (WhatsApp's words, not the
  sender's).
- **Dedupe key**: `export:` plus a hash of (minute, sender, text). Stable across
  re-imports and across a longer export of the same chat. Two identical
  messages from one sender in one minute collapse into one, deliberately: the
  alternative shifts every later key when an export starts a minute earlier.
- **The cutoff**: an exported message can't match its live twin (that one has
  a real wamid), so the import stops at the minute of the chat's first
  live/history message (`WaStore.earliestLive`).
- `bun run wa:import <file> --phone <digits> --me "<your name>" [--write]`:
  a **dry run by default** (counts, date range, who wrote how much, what was
  dropped, the cutoff, the resulting span). It refuses a `--me` that never
  wrote, refuses group chats (more than one other sender), and refuses
  `--write` without `CONVEX_SELF_HOSTED_URL`. With `--write` it goes into the
  store (so the bridge's picker sees the span), sets the contact name if
  none, then `upsertChats` → `pickClients` → `ingestBatch` as WhatsApp,
  the same path as live messages.

Verified: 13 parser tests. End to end (`scripts-local/phase6-proof.ts`,
throwaway Convex + seed), 12/12: a generated 150-day Android export; the dry
run writes nothing; bad `--me` is refused; a live message arrives first
through the real bridge and promotes client E; the import lands on **the same
client E** (50 new); the live message stays last; the advisor/client split
follows `--me`; no placeholders; a re-import adds 0; citation ids are unique;
the all-time span is 150 days; and the write is refused without a
self-hosted Convex. Throwaway removed afterwards.

**Before Phase 3:** nothing outstanding from Phase 1. Telegram stays
unconfigured on this machine. A real-bridge restart test with Telegram needs
`TELEGRAM_API_ID`/`HASH` and `bun run tg:spike`, if you want Telegram running
here at all.

---

## 1. What Meta's docs confirm, and what they correct

Checked on 2026-11-05 against developers.facebook.com only. Every claim in the
brief came from BSP docs; this is what survives.

### Confirmed

| Claim | Meta's wording / source |
|---|---|
| Coexistence = WhatsApp Business **app** number also on Cloud API, onboarded through Embedded Signup | `embedded-signup/custom-flows/onboarding-business-app-users` ("Coexistence page" below). Business app **2.24.17+** required. |
| Webhook fields `smb_message_echoes`, `smb_app_state_sync`, `history` | Coexistence page, step 1. Also subscribe **`account_update`** (lifecycle: disconnects, offboarding). |
| History up to ~6 months, in phases | `webhooks/reference/history`: 180 days. Phase 0 = day 0–1, phase 1 = day 1–90, phase 2 = day 90–180. |
| History requires the advisor's consent | The advisor taps **Confirm** in the app to share history. If they decline, a `history` webhook arrives carrying error **2593109** "History sync is turned off by the business from the WhatsApp Business App". |
| 24-hour customer service window | `cloud-api/guides/send-messages`: opened by the user's message **or call**; reset by each new one. Outside it, only templates. |
| Outside-window error | **131047** "More than 24 hours have passed since the recipient last replied to the sender number." (`support/error-codes`) |
| Signature check | `graph-api/webhooks/getting-started`: header `X-Hub-Signature-256: sha256=<hex>`, SHA-256 keyed with the app secret over the payload. Compute it over the raw bytes, never re-serialised JSON. |

### Corrected or sharpened

1. **Who can offer Coexistence.** It's "Solution Partner **or** Tech Provider"
   on the integrator side, not "the Meta app must be a Tech Provider".
   Becoming a Tech Provider needs business verification and App Review for
   Advanced Access to `whatsapp_business_messaging` and
   `whatsapp_business_management`. Until then, a BSP that is already a
   Solution Partner can stand in. That supports the brief's "don't hard-code
   either path".
2. **The 24 hours is a deadline to *start*, and the sync is one-shot.** "You
   have 24 hours to synchronize their contacts and messaging history,
   otherwise they must be offboarded and they must complete the flow again."
   The sync is started by calling `POST /{phone-number-id}/smb_app_data` twice
   (`sync_type: "smb_app_state_sync"`, then `sync_type: "history"`). **Each
   call can be made once.** Repeating it means offboarding and redoing
   Embedded Signup. So ChadBuddy must persist every history chunk the first
   time. There is no "fetch it again later".
3. **Embedded Signup v2 and v3 were deprecated on 2026-10-15.** That date has
   passed. Meta's Coexistence example still shows `sessionInfoVersion: "3"`.
   Phase 5 must target **v5**, where "WhatsApp Business app onboarding is on
   by default". The v5 details are not yet read (Q9).
4. **Delivery retries last up to 7 days and produce duplicates.** This is from
   the WhatsApp webhooks overview. (The generic Graph page says 36 hours; the
   WhatsApp-specific page wins.) Dedupe on the wamid is mandatory, and Convex
   already provides it (§4).
5. **Whether 131047 comes back synchronously isn't documented.** Meta: errors
   are returned "synchronously … asynchronously via Webhook, or sometimes
   through both." The send path must handle both (§6, Phase 4).
6. **The app's own messages don't affect the window.** "Messages sent from the
   WhatsApp Business app are not subject to the customer service window and
   do not create, extend, or affect Cloud API conversation windows."
7. **API sends are not echoed.** `smb_message_echoes` covers messages the
   advisor sends *from the app*. A message ChadBuddy sends through the API
   produces no echo, so the adapter must ingest its own successful sends
   itself (§6).
8. **There is a per-number callback override.** `POST /{phone-number-id}` with
   `webhook_configuration.override_callback_uri` beats the WABA override,
   which beats the app callback (`embedded-signup/webhooks/override`). This
   changes the "one Meta app, one webhook" constraint (Q2). Like any callback
   change, it needs your approval first.

### Coexistence limits that shape the product

- **No group chats.** They are neither synced nor mirrored. Every WhatsApp
  chat ChadBuddy sees is a 1:1, so `isGroup` is always `false`.
- Throughput is fixed at 20 msg/s per coexistence number. Separately, each
  recipient can get 1 message every 6 seconds (131056). Neither matters for a
  human-approved outbox.
- Disabled in the app for 1:1 chats once connected: disappearing messages,
  view once, live location, broadcast lists. **The onboarding screen should
  say so**, alongside "switch to WhatsApp Business first".
- `account_update` reports `PRIMARY_INACTIVITY` (~14 days without opening the
  app on the phone) and `COMPANION_INACTIVITY` (~30 days). Map these to the
  pairing row as `logged-out` with the reason.
- Media in history arrives as `media_placeholder`, which is dropped (text
  only). Media IDs follow only for media from the last 14 days.
- Not found in Meta's docs: a list of countries where Coexistence is
  unavailable. BSP docs mention some; this is unverified (Q10).

### Not verified (pages not read or silent)

- The payload shapes for `reaction`, `sticker`, reply `context`, `system`,
  and `video`/`document` captions. Phase 2 fixtures will follow the
  documented `text`, `image` (caption), `audio` (`voice: true`) and
  `unsupported` shapes, plus the reference project's fixtures. Anything that
  isn't text or a caption is dropped anyway, so a shape error only costs a
  dropped message, not a fabricated one.
- The test number's recipient allow-list (the commonly cited maximum of 5) and
  its error code (131030). Neither was found on the pages read.
- A webhook response deadline. Meta says only "respond … with 200 OK".
- The latest Graph API version is **v27.0** per the changelog. The reference
  project defaults to v23.0, which is available until 2027-10-08.

---

## 2. The shape of the change

```
                 ┌──────────── bridge/main.ts ─────────────┐
 Telegram socket │  sources: Source[]  (built from env)    │
 ─────────────── │   ├─ TelegramSource      (as today)     │──► self-hosted Convex
 Meta webhook ──►│   └─ WhatsAppSource(phoneNumberId)      │    (docker, loopback)
 (tunnel → Bun   │  per source: pairing, sweep, backfill,  │
  HTTP server)   │  live handlers. Outbox routed by        │
                 │  row.platform → matching source.        │
                 └─────────────────────────────────────────┘
```

The webhook receiver runs inside the bridge process, on its own port, exposed
in development by `cloudflared`. It does not go in `convex/http.ts`: the docker
Convex binds to loopback, and Cloud must never hold real conversations.

Only three places learn the platform: the adapter, the bridge's routing, and
the `platform` field on `chats`, `clients`, `outbox` and `ringing`. The ledger,
the agent, scoring and `src/` don't change.

---

## 3. Exact schema changes

### Phase 1

```ts
// shared by four tables
const platform = v.optional(v.union(v.literal("telegram"), v.literal("whatsapp")));
// missing = "telegram": existing rows keep working, no backfill.

chats:   { ...existing, platform }   .index("by_platform_source", ["platform", "sourceId"])
clients: { ...existing, platform }   .index("by_platform_source", ["platform", "sourceId"])
outbox:  { ...existing, platform }   // copied from the client at queue time
ringing: { ...existing, platform }   .index("by_platform_source", ["platform", "sourceId"])
pairing: unchanged shape (`platform: v.string()` is already there)
         .index("by_platform", ["platform"])   // one row per platform
```

**Indexes over an optional field.** A row written before Phase 1 has no
`platform`, and `q.eq("platform", "telegram")` doesn't match it. Every lookup
goes through one helper:

```ts
// convex/platform.ts
bySource(ctx, table, platform, sourceId)
  → index by_platform_source, eq(platform, sourceId)
  → if not found and platform === "telegram": eq(undefined, sourceId)
```

Telegram rows written from Phase 1 on carry `platform: "telegram"`
explicitly. The fallback means an old row is found before a duplicate could
be inserted. As built, the fallback reads `by_source` and keeps only a
platform-less row, so `by_source` stays (see the Phase 1 log).

Functions that switch to `(platform, sourceId)`, each with a `platform`
argument that defaults to `"telegram"`:

| Where | What |
|---|---|
| `convex/ingest.ts` | `upsertChats` (per chat), `pickClients`, `ingestBatch`, `clientForSource`, `clientBySource`, `setPairing` (row per platform) |
| `convex/outbox.ts` | `queueSend` copies `client.platform`; `pending` returns `platform` |
| `convex/agentData.ts`, `convex/presenceLive.ts` | the two other outbox writers copy `client.platform` |
| `convex/calls.ts` | `fromTelegram`, `ringStart` (client and chat lookup, ringing row) |
| `convex/voice.ts` | `ingest` passes `platform` through to `clientForSource` |
| `convex/chats.ts` | `recent` returns `platform` and computes `tracked` on the pair; `pairing` returns the Telegram row (island unchanged); new `pairings` returns all rows |

`messages` is untouched. Its `(clientId, sourceId)` dedupe is already safe,
because a client belongs to exactly one chat on one platform.

### Phase 4 (send)

```ts
outbox: { ..., platformMessageId: v.optional(v.string()) }
        .index("by_platform_message", ["platformMessageId"])
```

This holds the wamid of a successful send, so a later `failed` status webhook
(an asynchronous 131047, say) can turn a `sent` row into `failed` with the
reason. The field is platform-neutral, and Telegram simply never sets it.

### Phase 5 (Coexistence)

No tenant tables (multi-tenancy is out of scope, §8). The advisor's token from
Embedded Signup must stay server-side. Where it lives depends on Q3.

---

## 4. Identity: how a WhatsApp chat maps to `sourceId`

| Thing | WhatsApp value | Notes |
|---|---|---|
| `BridgeChat.sourceId` / `clients.sourceId` | the client's **`wa_id`**, digits only, e.g. `60123456789` | Webhook `contacts[].wa_id` and `messages[].from`, echo `to`, history `threads[].id`. No `wa:` prefix: `platform` disambiguates. |
| `BridgeMessage.sourceId` / `messages.sourceId` | the **wamid** (`wamid.HBgL…`) | Globally unique, stable across redeliveries and history. This is the dedupe key that makes Meta's retries harmless. |
| `from` | `"client"` when the sender is the `wa_id`; `"advisor"` for echoes, history messages whose `from` equals the business number, and the adapter's own successful API sends | Compare digits only. Meta formats numbers inconsistently. |
| `name` | `smb_app_state_sync` `contact.full_name` (the advisor's own contact name, which is what "as their phone shows it" means), else webhook `contacts[].profile.name` (the client's self-chosen name), else `+<wa_id>` | |
| `handle` | `+<wa_id>` | Same as Telegram showing the phone number. |
| `isGroup` / `isBot` | always `false` | Coexistence has no groups; WhatsApp has no bots in this sense. |
| Adapter instance | one `WhatsAppSource` per **`phone_number_id`** | The webhook router dispatches on `value.metadata.phone_number_id`. One instance today, many with tenancy. |

`wa_id` is not always the dialled number (Brazil's 9th digit, Mexico's `1`).
Treat `wa_id` as the identity and never rebuild it from a contact's
`phone_number`. Matching a `smb_app_state_sync` contact to a `wa_id` therefore
goes digits to digits, and a contact that doesn't match leaves the chat on its
profile name.

**Cross-platform identity (later).** v1 keeps the same person on Telegram and
WhatsApp as two clients with two keys. To link them later, add a `personId`
on `clients`, or a `people` table that clients point at. The citation keys
(`A-012`, `F-003`) stay per client, so linking never renumbers a citation.
Nothing in Phases 1–6 should assume one client per person beyond what exists
today.

---

## 5. The adapter: `bridge/whatsapp/`

```
bridge/whatsapp/
  webhook.ts        verifySubscription, verifySignature (raw bytes, timing-safe), parse()
  source.ts         WhatsAppSource implements Source
  store.ts          local store under .wa/<phoneNumberId>/ (bun:sqlite, built in)
  graph.ts          Graph API calls: send, media download, phone-number status
  *.test.ts         Phase 2, no network
```

Ported from `aesthetic clinic/src/channels/whatsapp-cloud.ts` and its tests,
with three deliberate differences:

1. **The signature check is mandatory.** The reference skips it when the app
   secret is unset. Here a missing `WHATSAPP_APP_SECRET` means WhatsApp is
   disabled, not unverified.
2. **Button and interactive replies are dropped.** Their text is a label the
   business wrote, not the client's words. Under the verbatim gate that is a
   quote surface no client typed. The same rule as "never a placeholder"
   (Q7).
3. **No conversation logic and no mark-read.** ChadBuddy reads the advisor's
   account. Blue ticks from a background process would tell clients the
   advisor has read something they haven't.

### Why a local store

WhatsApp has no "list my chats" and no "fetch history" call. Everything
arrives once, by webhook. The `Source` interface still needs `listChats()` and
`history()`, so the adapter keeps what it has received in `.wa/<phoneNumberId>/`.
That path is already gitignored, and the `.gitignore` comment calls it a full
account session. It uses `bun:sqlite`, which is built into Bun, so no new
dependency.

- `listChats(limit)`: from the store, newest first. `spanDays` comes from the
  oldest stored message and `msgCount` from text messages in the 120-day
  window: the same definitions as Telegram.
- `history(chatId, sinceTs)`: whatever the store holds. It is best-effort, as
  the interface already says, and `backfill()`'s span warning handles a short
  result.

### Mapping webhook traffic

| Arrives as | Becomes |
|---|---|
| `messages`, type `text` | `onMessage(wa_id, {from: "client"})` |
| `messages`, `image` / `video` / `document` with a caption | the same, with the caption as text |
| `messages`, `audio` with `voice: true` | `onVoice` (media downloaded via `GET /{media-id}`, then the URL with the bearer token; the URL expires after 5 minutes) |
| `messages`, any other type (`sticker`, `reaction`, `unsupported`, `system`, `button`, `interactive`, `location`, …) | dropped |
| `messages` → `statuses[]` | not ingested. Phase 4 uses `failed` to correct the outbox row. |
| `smb_message_echoes` → `message_echoes[]`, text or caption | `onMessage(to, {from: "advisor"})`. A voice echo is dropped, as Telegram drops the advisor's own notes. |
| echo `edit` / `revoke` | dropped in v1 (Q8) |
| `smb_app_state_sync` → `state_sync[]` contact `add` / `remove` | the store's name table; `upsertChats` on the next refresh |
| `history` chunks | the store, de-duplicated by wamid and sorted by `ts` (`chunk_order` arrives out of order), then an `onHistory(chatId)` signal (below) |
| `history` with error 2593109 | pairing detail: "history not shared". Live messages still work. |
| `account_update` | pairing state |

**A small, platform-neutral interface addition.** History lands
asynchronously, possibly hours after a chat was promoted. Today `backfill()`
runs only at startup. The proposal is an optional `onHistory?(cb: (chatId)
=> void)` on `Source`, meaning "history for this chat grew". The bridge
responds by re-running the idempotent backfill for that chat if it is
tracked. Telegram doesn't implement it. The alternative, feeding history
through `onMessage`, would auto-promote six months of contacts through the
"new conversation" path, so it is the wrong door.

### The webhook server (in the bridge)

- `Bun.serve` on `WHATSAPP_WEBHOOK_PORT`, one path, `/webhook/whatsapp`.
- `GET`: answer `hub.challenge` if `hub.verify_token` matches, else 403.
- `POST`: read the raw bytes, verify `X-Hub-Signature-256` (else 401), and
  parse. Then **write the received messages to the store and to Convex before
  returning 200**, and return 500 if that write fails. Meta then retries for up
  to 7 days, and the wamid dedupe makes the retry harmless. The reference
  project answers 200 first; that is right for a bot that can afford to lose
  one message and wrong for a record whose whole claim is completeness.
  Promotion and backfill (slow) run after the response.
- The signature is checked before anything is parsed or logged. Logs show the
  type, chat and first 60 characters, the same as `[live]` today. They never
  show headers or tokens.

---

## 6. Sending

- `sendMessage(wa_id, text)`: `POST /{phone-number-id}/messages`
  `{messaging_product: "whatsapp", recipient_type: "individual", to: "+<wa_id>", type: "text", text: {body}}`.
- **On success** the adapter emits the message through its own `onMessage`
  callback (`from: "advisor"`, `sourceId: wamid`). That puts the sent message
  in the thread, the way Telegram's `NewMessage` does for outgoing messages
  today, because Coexistence doesn't echo API sends. Phase 4 also stores the
  wamid on the outbox row.
- **Errors throw a typed error with a plain reason. The bridge already marks
  the row failed and never re-queues it**, so the existing outbox loop is
  already non-retrying. The table below only decides the wording.

| Code | Shown reason | Retry? |
|---|---|---|
| 131047 | "Outside WhatsApp's 24h window, so reply from the app or use a template." | never |
| 131026 | "Not a WhatsApp number, or it can't receive messages." | never |
| 130403, 131050 | "This contact can't be messaged from this number." | never |
| 131048 | "WhatsApp is limiting this number (quality). Check WhatsApp Manager." | never |
| 190, 0 | "WhatsApp token expired or revoked." Also sets pairing to `needs-login`. | never |
| 130429, 131056, 80007, 4 | "WhatsApp rate limit. Try again in a minute." | not automatically. The advisor can re-queue. |
| 131000, other | "WhatsApp send failed (code N): <Meta's message>" | never automatically |

- **Async failure.** A `statuses[]` entry with `status: "failed"` is matched by
  wamid to `outbox.platformMessageId`, and the row moves `sent → failed` with
  the mapped reason. One mutation, no resend.
- **No pre-check of the window from the store.** Calls also open the window,
  and the store can't see calls, so a local check would block sends Meta
  would accept. Meta's error is the authority.
- **Templates** for sends outside the window are a later phase.

### Hand-off: "draft it in the app" (decided 2026-11-05)

Outside the 24h window, an API send fails, but a message the advisor sends from
the app has no window at all ("Messages sent from the WhatsApp Business app are
not subject to the customer service window"). So each draft also offers
**hand-off buttons, one per app**: **Open in WhatsApp** and **Open in
Telegram**. Each opens that app on that client's chat with the draft already in
the input box. The advisor presses send in the app. Nothing is sent without
that tap, so the human-approved rule holds.

The direct **Send** button stays for drafts that can go out through the API:
Telegram always, WhatsApp inside the window. The hand-off buttons are always
offered. Sending outside the window becomes one extra tap, not a failure.

**What the official links support (verified 2026-11-05):**

| App | Link | Source |
|---|---|---|
| WhatsApp | `https://wa.me/<digits>?text=<urlencoded>`. Full international number, no `+`, spaces, brackets or dashes. The text "appears automatically in the chat text field". | faq.whatsapp.com/5913398998672934. Works "on your phone and WhatsApp Web". |
| WhatsApp | `whatsapp://send?phone=<digits>&text=…` (straight to the desktop app, no browser) | **not found in official docs**, so it must be tested |
| Telegram | `tg://resolve?domain=<username>&text=…` / `t.me/<username>?text=…` | core.telegram.org/api/links: "UTF-8 text to pre-enter into the text input bar". Prefix a space if the text starts with `@`. |
| Telegram | `tg://resolve?phone=<digits>&text=…` / `t.me/+<digits>?text=…` | same page: "Used to link to public and private users by their phone number" |
| Telegram | by numeric user id | **no official link with text.** A contact with no username and no known phone gets no Telegram button (direct Send still works). |

**Both buttons on every client, without linking identities.** A link needs only
a phone number or a username, not a chat id. A WhatsApp client's `wa_id` *is*
their phone number, which is enough for `tg://resolve?phone=`. A Telegram client
whose phone is visible gives a `wa.me` link. If the person isn't on the other
app, that app says so, and the draft is safe in ChadBuddy.

The catch: a message sent to someone through the *other* app lands in a chat
ChadBuddy tracks as a different client, and a human DM there auto-promotes into
a **second client for the same person**. Cross-platform identity linking (§4)
is what eventually merges them. Until then the UI should say which client's
thread the reply will appear in.

**"Don't keep opening the app."** The app protocols (`tg://`, `whatsapp://`)
are handed by the OS to the **already-running** app, which switches to the chat
and fills the draft. They don't start a second copy. (That is how Telegram
Desktop and WhatsApp Desktop handle these links; it's from memory and gets
tested on Windows and macOS in Phase 4.) So the Tauri shell opens the
**protocol** link first, through the opener, and falls back to the `https`
link only if no app is registered. An `https` link always goes through the
browser, and every click becomes a new tab, which is exactly the "opening again
and again" to avoid. A browser tab can't be reused from outside the browser.

**Windows caveat.** Meta's Coexistence page lists **WhatsApp for Windows as an
unsupported companion**. On Windows, a Coexistence advisor may have only
WhatsApp Web, which means the `https` path and a browser tab. Test this before
promising one-tap drafting on Windows (Q11).

**Keeping the platform out of `src/`.** Each `Source` gets an optional,
platform-neutral `draftLink?(contact: { phone?: string; username?: string })`
that returns `{ app, protocol?, https }` templates with a `{text}` slot, or
`null` when it can't build one. The bridge asks **every** configured source for
every chat and publishes the results on the chat row as `handoff: Array<{ app,
protocol?, https }>`. The page renders one button per entry, fills `{text}`
with `encodeURIComponent(draft)`, and never learns a URL format. The link
formats live only in the adapters.

**The record.** A hand-off click writes an outbox row in a new state,
`handed`, with the app it was handed to, so the history shows what the advisor
chose. The sent message then arrives in the thread like any other message the
advisor types: a WhatsApp echo, or Telegram's own outgoing message event.
Nothing marks it "sent" on a guess.

---

## 7. Environment variables

Names fixed by the brief. They go in `.env.local`. `.env.example` will list
them with empty values, plus the existing Telegram and Convex names. That file
doesn't exist yet and is created in Phase 1.

| Var | Required to enable WhatsApp | Use |
|---|---|---|
| `WHATSAPP_PHONE_NUMBER_ID` | yes | which number this `Source` is; send endpoint; webhook routing |
| `WHATSAPP_ACCESS_TOKEN` | yes | Graph API bearer token. A permanent System User token: never logged. |
| `WHATSAPP_APP_SECRET` | yes | `X-Hub-Signature-256`. Without it the bridge refuses to run WhatsApp. |
| `WHATSAPP_VERIFY_TOKEN` | yes | the `GET` subscription handshake |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | no (Phases 3–4), yes (Phase 5) | `subscribed_apps`, per-WABA override |
| `WHATSAPP_API_VERSION` | no | defaults to `v27.0` |
| `WHATSAPP_WEBHOOK_PORT` | no | defaults to **4330**. Avoids 3000 (the other project), 4321 (web), 3210/6791 (docker Convex). |

WhatsApp is enabled only when all four required variables are set. The
bridge checks they are non-empty and prints only which are missing, never a
value. With none set, the bridge runs Telegram alone, as today.
`scripts/dev.ts` currently skips the bridge whenever `.tg/session.txt` is
missing. Phase 1 changes that to "skip when no source is configured", and
Telegram without a session becomes one source not starting, not the whole
bridge.

---

## 8. Multi-tenancy: what it would take (not built)

v1 is one advisor and one WhatsApp number per installation, but nothing in the
adapter assumes one: it is keyed by `phone_number_id` and the webhook router
dispatches on it. Real tenancy would need:

1. **Isolation first.** Every table gains an `advisorId`, and every query and
   mutation checks it, or else (simpler and stronger) **one Convex deployment
   per advisor**. Today's Convex functions have no auth at all (bridge
   README), so the per-deployment route fits the current code far better.
2. **Token storage per number.** A secret store, not env: one token per
   connected number, encrypted at rest, readable only by the process that
   sends for that number.
3. **One public webhook for all numbers.** A Meta app has one callback URL
   (overridable per WABA or number). Production needs an **always-on HTTPS
   server**, not a laptop tunnel. It verifies the signature once, reads
   `phone_number_id`, and hands the payload to that advisor's store.
4. **Real conversations in transit.** That server holds client messages in
   flight, which conflicts with the rule "real conversations only in the
   self-hosted Convex". The likely answer: the relay persists nothing, queues
   only until the advisor's bridge collects over an outbound connection, and
   leans on Meta's 7-day retry rather than its own storage. This needs a
   decision before Phase 5 goes past one advisor (Q3).
5. **Onboarding limits.** By default 10 new business customers per rolling 7
   days, rising to 200 after verification, App Review and Access
   Verification.

---

## 9. Plan by phase (what each one touches)

**Phase 1.** `convex/schema.ts`, `convex/platform.ts` (new helper), the
functions in §3, `bridge/main.ts` (a source list built from env; per-source
`say`, sweep, backfill and live handlers in their own try/catch; the outbox
routes by `row.platform` and marks a row failed with "no <platform> connection
on this bridge" when that source is absent), `scripts/dev.ts` (the preflight
in §7), `.env.example`. The `unhandledRejection` guard stays as it is: it is
process-wide and already Telegram-tolerant. Proof: the rule checks, plus a
docker restart that inserts 0 messages and reuses no `externalId`.

**Phase 2.** `bridge/whatsapp/{webhook,source,store,graph}.ts` and tests, and
the optional `onHistory` in `bridge/types.ts`. No network in tests: `graph.ts`
takes a `fetch` parameter, and the tests pass a fake.

**Phase 3.** The webhook server inside the bridge, behind the env flags, and a
`wa:tunnel` script that runs `cloudflared tunnel --url
http://localhost:4330`. Uses the test number. **Before the callback URL is
changed or overridden, ask you (Q2).**

**Phase 4.** The send path, `platformMessageId`, async failure, and the
hand-off buttons (§6): `draftLink` on both adapters, `chats.handoff`, the
`handed` outbox state, and the Tauri opener with protocol-first and `https`
fallback. Test that a second click reuses the running app on Windows and macOS.
One API send to your allow-listed number, **only when you say so.** The
hand-off needs no permission to test: it never sends on its own.

**Phase 5.** Embedded Signup v5 with Coexistence, the code exchange
server-side within its **30-second** code lifetime, `subscribed_apps`, the
two one-shot `smb_app_data` calls immediately after onboarding, echoes,
contacts, history and `account_update`.

**Phase 6.** Import WhatsApp's "Export chat" `.txt`: the Android
(`dd/mm/yy, HH:MM - Name: text`) and iOS (`[dd/mm/yy, HH:MM:SS] Name: text`)
formats, multi-line messages, and `<Media omitted>`-style lines dropped.
Exports carry no wamids, so the dedupe key is a hash of `(ts to the minute,
sender, text)`. **An exported message and the same message arriving live
won't share a key, so they can't be deduped against each other exactly.** The
import must stop at the timestamp of the earliest live or history message for
that chat. Its own key prevents re-import duplicates.

---

## 10. Open questions

**Q1 · Docker isn't installed here.** Phase 1's proof is "restart against the
docker stack: 0 new messages, no reused `externalId`". Options: install Docker
Desktop, or run the proof against a fresh personal Cloud dev deployment loaded
with the seed only (no real conversations). Real WhatsApp messages from Phase
3 onwards must go to docker regardless. **Needs your call.**

**Q2 · The callback URL.** Meta supports a **per-phone-number override**, so
ChadBuddy could take over one number without moving the app's callback. If the
other project uses the same test number, any override still takes its
messages, so a separate Meta app for ChadBuddy is still the clean answer. Also:
a `cloudflared` **quick** tunnel gets a new random URL on every start, so every
bridge restart means a new callback URL. Each change needs your OK, and
anything Meta retries to the old URL is lost. A **named** tunnel on a domain
you control fixes that, but needs a Cloudflare account.

**Q3 · Where real conversations go in production.** See §8.4. This must be
settled before Phase 5 goes beyond your own number.

**Q4 · Presence auto-replies.** `convex/presenceLive.ts` queues outbox rows with
no click ("He is in a meeting until 15:00…"), once per client per busy block.
That's the existing exception to "only a click queues a send". Once WhatsApp is
wired, it would send real WhatsApp messages to WhatsApp clients, inside the
window, so they'd succeed. Should presence apply to WhatsApp? If not, the gate
belongs in the bridge's routing, not in `presenceLive.ts`.

**Q5 · Embedded Signup inside the Tauri window.** Embedded Signup needs an
HTTPS page on a domain registered with the Meta app, and the code exchange
must happen server-side within 30 seconds. A `tauri://` or `localhost` page
can't host it. The likely shape: "Connect WhatsApp" opens a hosted HTTPS page
in the system browser, which is the same always-on server as §8.3.

**Q6 · Convex guidelines.** `npx convex ai-files install` writes
`convex/_generated/ai/guidelines.md` (gitignored). OK to run before Phase 1?

**Q7 · Button and interactive replies.** Dropped in v1, because their text is a
label the business wrote. A tap is still a signal ("Yes, call me"). If wanted
later, it could be stored as a `via`-flagged, advisor-only line like call logs,
never as client text.

**Q8 · Edits and deletes.** Echoes carry `edit` and `revoke`, and `messages`
can too. Telegram ignores both today, so a deleted message stays citable. v1
matches that. Is that acceptable for WhatsApp, where "delete for everyone" is
common?

**Q9 · Embedded Signup v5.** Not read yet. It's needed before Phase 5, along
with the BSP's own onboarding if a Solution Partner stands in.

**Q10 · Countries.** Meta's Coexistence page doesn't list unsupported regions.
Malaysia (the seed's timezone) should be checked with a BSP or Meta support
before promising the feature to advisors there.

**Q11 · Hand-off on Windows.** If WhatsApp for Windows can't be a companion
for a Coexistence number, the WhatsApp button on Windows opens WhatsApp Web in
the browser, a new tab per click. Acceptable, or should the Windows build show
a QR code of the `wa.me` link to scan with the phone instead?

**Q12 · Sending through the "other" app.** Hand-off to the other platform
creates a second client for the same person until identities are linked.
Offer the cross-app button from v1 anyway, or only the client's own app until
linking exists?

**Q13 · Author-specific demo data writes into real clients.** `seed.demoStory`,
`seed.demoWork` and the sample holdings import run on every bridge start and
attach the original author's demo content (invented client messages, tasks,
key points, holdings, email addresses) to whichever clients hold keys A–H.
Proposed fix: only touch clients whose `sourceId` starts with `seed:`, and
skip the sample holdings when the database has real clients, or gate all
three behind an env flag set on the author's machine. Needs your call,
because it changes the author's demo too.

---

## Sources (developers.facebook.com, read 2026-11-05)

Hand-off links: faq.whatsapp.com/5913398998672934 (Click to Chat),
core.telegram.org/api/links (username and phone links, `text` parameter).

- Coexistence: `/docs/whatsapp/embedded-signup/custom-flows/onboarding-business-app-users`
- Embedded Signup: `/docs/whatsapp/embedded-signup/overview`, `/documentation/business-messaging/whatsapp/embedded-signup/implementation`, `.../onboarding-customers-as-a-tech-provider`
- Tech Provider: `/docs/whatsapp/solution-providers/get-started-for-tech-providers`
- Callback override: `/docs/whatsapp/embedded-signup/webhooks/override`
- Webhooks: `/docs/whatsapp/cloud-api/webhooks/reference/{messages,smb_message_echoes,smb_app_state_sync,history}`, `/documentation/business-messaging/whatsapp/webhooks/overview`, `/docs/graph-api/webhooks/getting-started`
- Sending: `/docs/whatsapp/cloud-api/guides/send-messages`, `/docs/whatsapp/cloud-api/support/error-codes`, `/docs/whatsapp/cloud-api/reference/{messages,media}`, `/docs/whatsapp/pricing`
- Limits: `/documentation/business-messaging/whatsapp/{throughput,messaging-limits,about-the-platform}`
- Versions: `/docs/graph-api/changelog`
