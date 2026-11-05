# Call Notes — record Telegram calls, transcribe both sides, fill Key information

*Status: **built**. Typechecks clean across frontend, Convex, bridge and Rust;
31 gate tests pass; seed and UI proofs unchanged.*

**Not yet measured on a real call.** Three things in here are reasoned, not
observed, and the first call you place is the experiment that settles them:
whether the injected hooks actually tee both tracks, whether Telegram asks for
`echoCancellation:false` (and so whether the advisor track carries the client's
voice), and whether the transcription model returns the segment timestamps the
interleave depends on. `whisper-1` is the configured default precisely because
its timestamp support is documented rather than assumed.

---

## What this does

Today a call leaves one row behind: a metadata line saying it happened
(`convex/calls.ts:65`). Everything said in it is lost, and the **Key
information** panel on a client's page (`src/main.ts:3364`) can only ever show
facts read out of typed messages.

This feature records a Telegram call, transcribes **each speaker separately**,
files what was said into the client's thread, and lets the existing analysis
pipeline turn it into cited Key information — within about a minute of hanging
up, on every device logged into ChadBuddy.

| | Decision |
|---|---|
| Capture | Both sides, as **two separate tracks** — not one mixed stream |
| Timing | **After the call ends.** No streaming websocket. |
| Devices | **Laptop captures. Every logged-in device sees the result live.** |
| Consent | **Asked once per client, remembered**, and re-checked server-side |

---

## Why the codebase says this is impossible, and why it isn't

Two comments assert it. `convex/voice.ts:14-17`:

> What this deliberately does NOT do: listen to calls. Telegram calls are
> end-to-end encrypted peer-to-peer audio; no bridge can hear them…

And `convex/calls.ts:94-97`: *"Metadata only: call audio is end-to-end encrypted
and this system does not pretend otherwise."*

**Both are correct about the bridge, and both predate the Tauri shell.** The
bridge is a GramJS MTProto client; a third session on the account sees call
*signalling* and nothing else. That limit is real and permanent.

But the call does not happen in the bridge. It happens in **`tgweb`** — a
WebView2 window this app builds itself (`src-tauri/src/lib.rs:264`), loading
`web.telegram.org/a/`, with microphone permission this app grants
(`lib.rs:400-405`), running WebRTC in a renderer this app already injects
JavaScript into (`lib.rs:281-350`).

The audio is decrypted at the endpoint by design. Recording it is what any call
recorder does — not an attack on Telegram's encryption. **The real constraint is
the other person's consent.** Say it that way; don't imply cleverness.

Both comments must be rewritten as part of this work. Shipping the opposite
while leaving them in place would make the codebase lie about itself.

---

## The core idea

**Call speech becomes `messages` rows. Then the existing agent pass runs.**

That one decision means facts land in `notes` where Key information already
reads them; the verbatim gate (`convex/verbatim.ts:77`) works unchanged because
utterances are real messages with real `externalId`s; cite chips scroll to a
real row; and multi-device sync is free, because Convex is reactive.

### Two tracks, not diarization

The browser hands us the microphone stream and the remote stream as *separate
objects*. Recording them separately makes speaker separation **structural, not
inferred** — no diarization model, no confidence score, no chance of filing the
client's words as the advisor's.

Do **not** use `gpt-4o-transcribe-diarize` here. Two physically separate tracks
are cheaper, perfect, and — unlike a diarized mixed track — tell you *which*
cluster is the advisor.

---

## Architecture

```
┌─ Tauri tgweb window (WebView2 · web.telegram.org/a/) ─────────────────┐
│  initialization_script — runs BEFORE any page script                  │
│    ├─ patch getUserMedia ──► local mic  ─┐                            │
│    └─ patch RTCPeerConnection (ontrack) ─┼─► each into its OWN        │
│                                          │   AudioContext dest node   │
│                                          └─► MediaRecorder ×2         │
│  call ends ──► two webm/opus blobs + a t0 timestamp each              │
└──────────────────────────┬────────────────────────────────────────────┘
                           │ POST FormData ──► CONVEX httpAction
                           │ (https in cloud; loopback self-hosted)
                           ▼
┌─ convex/http.ts  POST /call/audio ────────────────────────────────────┐
│  token check · consent re-check · ctx.storage.store() · 202           │
│  scheduler.runAfter(0, internal.calltalk.process)                     │
└──────────────────────────┬────────────────────────────────────────────┘
                           ▼
┌─ convex/calltalk.ts (new, "use node") ────────────────────────────────┐
│  transcribe EACH track separately, with segment timestamps            │
│  absolute time = t0[track] + segment.start                            │
│  merge-sort both lists ─► group consecutive same-speaker ─► TURNS     │
│  file each turn via ingestCallTurn (chunked)                          │
│  ctx.storage.delete(audio)                                            │
│  ctx.runAction(api.agent.analyze, { key, force: true })               │
└──────────────────────────┬────────────────────────────────────────────┘
                           ▼
        EXISTING pipeline: gate ─► notes ─► threads.notes ─► every device
```

---

## Corrections the design review caught

These were wrong in the first draft. They are the reason this doc exists.

**1. `initialization_script` is confirmed feasible — this was the big unknown.**
Verified in the vendored crates: `tauri-2.11.5/src/webview/webview_window.rs:945`
→ `tauri-runtime-wry-2.11.4/src/lib.rs:5172` → `wry-0.55.1/src/webview2/mod.rs:493`
→ WebView2 `AddScriptToExecuteOnDocumentCreated`. **No origin filter anywhere in
that path**, and the contract is "before any other script included by the HTML
document is run". Telegram cannot capture `getUserMedia` first. On Windows it
also reaches subframes for free. Guard on `location.origin` anyway — the script
will also run on Telegram's redirect pages.

**2. Do NOT attach `MediaRecorder` directly to a track.** Opus DTX means a remote
WebRTC track delivers nothing during silence, so the recorded file is *shorter
than wall-clock by a variable amount* — which silently destroys the interleave
that `t0 + segment.start` depends on. Route both directions through
`AudioContext` → `createMediaStreamDestination()` and record the destination
stream: silence becomes real samples and both files advance at wall-clock rate.
Also start recorders on `track.onunmute` / `connectionState === 'connected'`,
not on `ontrack` — a remote track is `muted` until media flows.

**3. Echo contamination is the highest-severity risk and was missed entirely.**
If Telegram requests `echoCancellation: false` (real clients do, when they run
AEC on the encoded path) and the advisor is on speakers, the advisor's mic picks
up the client — and you file the client's sentences as the advisor's words. That
is a fabricated attribution that passes every gate in this system. Force
`echoCancellation / noiseSuppression / autoGainControl: true` onto the
constraints before delegating. Add a post-filter: an advisor turn overlapping a
client turn with >0.8 token-Jaccard similarity gets dropped.
**Test with speakers on, not headphones.**

**4. `server.ts` is the wrong destination.** It's the dev server —
`tauri.conf.json` uses `beforeDevCommand: "bun run web"` and production ships
`frontendDist`, so **port 4321 does not exist in a `tauri build`**. Routing call
audio through it makes the feature dev-only. POST straight to a Convex
httpAction instead: cloud is `https` (no mixed content at all), self-hosted is
loopback (same trustworthy-origin carve-out). One hop instead of two.

**5. `agent.analyze` takes `key`, not `clientId`, and is a public `action`**
(`convex/agent.ts:358`). `ctx.runAction(internal.agent.analyze, {clientId})`
would not compile, and `convex dev` typechecks before it pushes. Use
`ctx.runAction(api.agent.analyze, { key: client.key, force: true })`.

**6. `ingestVoice` cannot be reused.** `convex/ingest.ts:220-244` hardcodes
`sender: "client"` and `via: "voice"`, so it structurally cannot produce an
advisor row — and at `:239` it schedules `internal.scheduling.consider` on every
insert. A call contains dozens of "yeah, Thursday works" sentences; every one
would create a tentative calendar block. Write `ingestCallTurn` instead, and do
**not** schedule `consider`.

---

## Implementation

### Phase 0 — measure first (~30 min, and it decides the design)

Do not skip this. Three probes:

1. **Injection probe.** Add a three-line `initialization_script` that diags
   `location.origin`, `typeof navigator.mediaDevices.getUserMedia`,
   `typeof RTCPeerConnection`, `typeof window.__TAURI_INTERNALS__` to `/__diag`.
   *(Worth checking: `lib.rs:289-292` claims `__TAURI_INTERNALS__` never
   materialises, but `tauri-2.11.5/src/manager/webview.rs:166-180` pushes it
   unconditionally. Probably what actually fails is `invoke`'s transport, not
   the object. Don't plan around it either way — WebView2 `postMessage` is
   JSON-string-only and multi-MB base64 through it is a bad idea.)*
2. **Timestamp probe.** **Unverified:** whether `gpt-transcribe` returns segment
   timestamps. The `gpt-4o-transcribe` family historically supported only `json`
   and `text` — no `verbose_json`. Run:
   ```bash
   curl -s https://api.openai.com/v1/audio/transcriptions \
     -H "Authorization: Bearer $OPENAI_API_KEY" \
     -F model=gpt-transcribe -F response_format=verbose_json \
     -F 'timestamp_granularities[]=segment' -F file=@sample.webm
   ```
   `whisper-1` + `verbose_json` is documented, stable, and already this repo's
   default (`convex/voice.ts:27`). **Start there; it is the safe path.**
3. **Echo probe.** Place one real call with speakers on and log the constraints
   Telegram passes to `getUserMedia`. One log line decides risk #3.

### Phase 1 — consent, before the feature

Build the gate first. It's this repo's own convention.

```ts
callConsent: defineTable({
  clientKey: v.string(),
  method: v.union(v.literal("spoken-on-call"), v.literal("written")),
  /** externalId of the disclosure, where there is one. */
  cite: v.optional(v.string()),
  grantedTs: v.number(),
  /** A tombstone, never a delete — a consent that vanished cannot be told
      apart from one that never existed, and the difference is the audit. */
  revokedTs: v.optional(v.number()),
  takenBy: v.string(),
}).index("by_client", ["clientKey"]),
```

**Re-check it server-side in the httpAction**; a UI-only gate is not a
consent ledger.

### Phase 2 — capture

- `src-tauri/src/lib.rs:268-281` — add `.initialization_script_for_all_frames(...)`
  to the builder chain. Bake `CONVEX_SITE_URL` and `CALL_INGEST_TOKEN` in with
  `std::env::var(...).or_else(|| option_env!(...))` so it survives `tauri build`.
  The script must read `location.search` **immediately** — the existing
  `on_page_load` handler strips the marker at `:317`.
- Extend `open_telegram` (`lib.rs:128`) with a `record` flag → `?cbcall=1&cbrec=1`.
- `src/shell.ts:209` — `openTelegram(peer, dial, record)`.
- **Wrap `RTCPeerConnection` with a `Proxy` on `construct`**, or copy statics and
  `setPrototypeOf`. A naive `function(){}` wrapper breaks `instanceof` and any
  prototype check in Telegram's bundle.
- Recording params: `{ mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 24000 }`
  ≈ 3 MB per track per 20 min.
- **POST the instant the recorder stops.** If the SPA navigates the document
  dies and the blob is gone. `sendBeacon` won't help — it caps well under a MB.
- **Disable the Call button while a capture is live** (`src/main.ts`). A
  re-navigate destroys the recording; Rust can't know, so the dashboard must.

### Phase 3 — ingest

- `convex/http.ts` — `POST /call/audio` + an `OPTIONS` sibling. Token check
  mirroring `/phone/call` at `:119-121`. Send as **`FormData`** — multipart is a
  CORS-safelisted content type, so no preflight; a raw `Blob` with
  `Content-Type: audio/webm` is *not* safelisted and `no-cors` fetch will throw.
  Return `Access-Control-Allow-Origin: https://web.telegram.org` so the page can
  confirm the upload landed.
- **Store, don't transcribe, in the HTTP action.** `ctx.storage.store(blob)` →
  `scheduler.runAfter(0, ...)` → return `202`. Don't hold a multi-minute request
  open.
- **Pass `v.id("_storage")`, never `v.bytes()`.** `voice.ts:67` uses bytes for a
  voice *note* (seconds). A 20-minute call base64-inflated 4/3 is a different
  object, and there are documented Convex ceilings (~20 MB body, ~16 MiB args).
- `convex/calltalk.ts` (new, `"use node"`) — transcribe both, merge to turns,
  chunk-file, **`ctx.storage.delete(id)`**, then trigger analysis. Deleting the
  audio is what makes "we don't keep your recordings" demonstrable.
- `convex/ingest.ts` — `ingestCallTurn`: takes `sender`, mints `externalId`
  transactionally like `ingestVoice`, **no `scheduling.consider`**. Chunk the
  inserts — `BATCH_LIMIT = 200` exists because mutations get one second.
- **Group consecutive same-speaker segments into turns** before filing. One row
  per turn, not per STT segment — otherwise every future prompt carries hundreds
  of extra rows, permanently (`agent.ts:242` renders the whole window).

### Phase 4 — don't break the measurement

- **`src/signals.ts:100` — use an allowlist, not a denylist.** Count only
  `via === undefined || via === "voice" || via === "email"`. A denylist leaks the
  moment a new `via` value lands. Apply it *before* `conversationStarts()` at `:101`.
  This also fixes a **pre-existing bug**: `via:"call"` metadata lines already
  count toward latency and question cadence today.
- Widening the `via` union costs five edits, and TypeScript will find them:
  `convex/schema.ts:118`, `src/derive.ts:277`, `src/live.ts:373`, `:510`, `:527`,
  `src/autopilot.ts:59-60`.
- `src/live.ts:510-536` computes each client's latest message — call utterances
  become "last contact" and change every gap number on the dashboard. Probably
  what you want; decide it deliberately.
- **Collapse a call into one expandable block in the thread.** Hundreds of new
  bubbles per call otherwise. The "zero new UI" claim does not survive this.

### Phase 5 — plumbing

`scripts/dev.ts:127-137` armed-line entry · `.env.example` · `README.md` ·
`bun run check` and `check:backend` stay clean.

---

## Environment variables

The speech-to-text key follows the repo's existing `AGENT_API_KEY ?? OPENAI_API_KEY`
idiom (`convex/voice.ts:25`), so a separate key is *possible* but not required.

| Var | Where | Default | For |
|---|---|---|---|
| `SPEECH_API_KEY` | Convex | falls back to `OPENAI_API_KEY` | The STT key. Set only to bill/scope call audio separately. |
| `OPENAI_API_KEY` | already in `.env.local` | — | The fallback. |
| `CALL_RECORD` | Rust env | unset = **off** | Master switch, same posture as `AUTO_SEND`. |
| `CALL_INGEST_TOKEN` | Rust **and** `bunx convex env set` | — | Shared secret, mirrors `PHONE_WEBHOOK_TOKEN`. Empty → 401. |
| `CALL_TRANSCRIBE_MODEL` | Convex | `whisper-1` | Must support segment timestamps. Move to `gpt-transcribe` only after the Phase 0 probe. |
| `CALL_MAX_MINUTES` | Rust → script | `45` | Hard cap; keeps you under the body ceiling. |
| `CALL_AUDIO_BITRATE` | Rust → script | `24000` | Same reason. |
| `CALL_CONSENT_REQUIRED` | Convex | `1` | `0` is demo-only and must show on screen. |
| `CONVEX_SITE_URL` | already in `.env.example:27` | — | **New requirement: it must reach the Rust process.** Present in dev via `scripts/dev.ts:248`; needs `option_env!` for bundled builds. |

---

## Verification

```bash
bun run check && bun run check:backend && bun test bridge/
```

End to end: consent a test client, call them, hang up. Within a minute expect
`via:"spoken"` turns in the thread with the right speaker on each, a new Key
information row quoting a sentence from the call, a cite chip that scrolls to
it, and the same row on a second device untouched.

**Prove the separation is real:** have the other party say one fact and the
advisor say a *different* fact. Both must be attributed correctly. A mixed-track
implementation gets this wrong about half the time, so it is the test that
distinguishes this from a lazy build — and the one that catches echo bleed.

---

## Risks, ranked

1. **Echo contamination → fabricated attribution.** Highest severity, cheapest
   to measure. Phase 0 probe 3.
2. **`gpt-transcribe` may not return timestamps.** Retires with one curl;
   `whisper-1` is the safe default.
3. **Note churn.** `agent.ts:173` caps notes at **6**, and `recordAnalysis`
   replaces them wholesale (`agentData.ts:199-207`). Call facts compete with
   long-standing chat facts for six slots, so the panel will visibly churn — and
   `analyzeAll` re-runs every 15 min (`crons.ts:35`), so a fact can vanish with
   no user-visible cause. Raise the cap to ~12 and sort by evidence recency, or
   pin call-derived notes. Do not let this be discovered on stage.
4. **Phantom calendar blocks** if `scheduling.consider` fires on call speech.
   Guaranteed if you reuse `ingestVoice`.
5. **Thread readability and prompt cost** — hundreds of rows per call, in every
   prompt, forever.
6. **Telegram Web A can change its call implementation** at any time. These
   hooks are against a bundle you don't control. Diag every failure so a broken
   hook is a log line, not silence. A recording that produced no audio must
   surface as an error, never as an empty transcript.
7. **Legal.** Every timezone here is `Asia/Kuala_Lumpur`. Recording a two-party
   call is a consent question. The table is the right instinct; it is not legal
   advice. Get it reviewed.

## If time is short

Cut: the `callSessions` envelope table (a `callId` on the rows is enough), then
client-side VAD chunking (only needed if timestamps fail), then the echo
post-filter (force the constraint and accept the residual), then the collapsed
thread UI.

**Do not cut:** the consent check, the **server-side** consent re-check, the
`signals.ts` allowlist, and dropping `scheduling.consider`. Those four are the
difference between a feature and a system that lies about the number it exists
to measure.
