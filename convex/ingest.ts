/**
 * Everything that writes messages into the database.
 *
 * Two constraints shape this file, and both are hard:
 *
 *   1. **Mutations get one second of user code.** A Telegram history pull can
 *      return thousands of messages in a single call, so the bridge chunks and
 *      loops rather than handing over a thread at a time. 200 is comfortably
 *      inside the budget with room for the dedupe reads.
 *
 *   2. **externalId must be unique, stable and never reused.** It is the
 *      citation key the entire UI points at. Minting it needs a read of the
 *      client's counter, an assignment, and a write-back — which is only safe
 *      if nothing interleaves. Convex mutations are transactional, so that
 *      sequence is atomic here for free. This is the main reason the counter
 *      lives in the database rather than in the bridge.
 */

import { v } from "convex/values";
import { internalMutation, internalQuery, mutation } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { contactLink } from "./schema";
import {
  DEFAULT_PLATFORM,
  chatBySource,
  clientBySource as findClient,
  platformOf,
  platformValidator,
  sourceKey,
  type Platform,
} from "./platform";

/** Per-call ceiling. The bridge is responsible for chunking to this size. */
export const BATCH_LIMIT = 200;

const messageShape = v.object({
  sourceId: v.string(),
  from: v.union(v.literal("advisor"), v.literal("client")),
  ts: v.number(),
  text: v.string(),
});

/**
 * Record the chats the account can see, so the advisor has something to pick
 * from. Upsert rather than replace: a chat's identity is (platform, sourceId),
 * and losing the row would orphan any client already promoted from it.
 *
 * The upsert also stamps the platform onto a legacy row, so Telegram chats
 * migrate off the no-platform fallback simply by being listed again.
 */
export const upsertChats = mutation({
  args: {
    platform: v.optional(platformValidator),
    chats: v.array(
      v.object({
        sourceId: v.string(),
        name: v.string(),
        handle: v.string(),
        isGroup: v.boolean(),
        isBot: v.boolean(),
        lastTs: v.number(),
        msgCount: v.number(),
        spanDays: v.number(),
        links: v.optional(v.array(contactLink)),
        replyWindowMs: v.optional(v.number()),
      }),
    ),
  },
  handler: async (ctx, { platform = DEFAULT_PLATFORM, chats }) => {
    for (const c of chats) {
      const existing = await chatBySource(ctx.db, platform, c.sourceId);
      if (existing) await ctx.db.patch(existing._id, { ...c, platform });
      else await ctx.db.insert("chats", { ...c, platform });
    }
    return chats.length;
  },
});

/**
 * Promote chats to tracked clients.
 *
 * Keys are assigned in pick order — A, B, C … Z, then AA — and are permanent:
 * every citation ever rendered begins with one, so reassigning a key would
 * invalidate history that is already on screen. Re-picking an existing chat is
 * therefore a no-op rather than a re-key.
 */
export const pickClients = mutation({
  args: { platform: v.optional(platformValidator), sourceIds: v.array(v.string()) },
  handler: async (ctx, { platform = DEFAULT_PLATFORM, sourceIds }) => {
    const existing = await ctx.db.query("clients").collect();
    const taken = new Set(existing.map((c) => c.key));
    const bySource = new Map(existing.map((c) => [sourceKey(platformOf(c), c.sourceId), c]));

    const picked: Array<{ key: string; sourceId: string }> = [];

    for (const sourceId of sourceIds) {
      const already = bySource.get(sourceKey(platform, sourceId));
      if (already) {
        picked.push({ key: already.key, sourceId });
        continue;
      }

      const chat = await chatBySource(ctx.db, platform, sourceId);
      if (!chat) continue;

      const key = nextKey(taken);
      taken.add(key);

      await ctx.db.insert("clients", {
        key,
        platform,
        sourceId,
        name: chat.name,
        handle: chat.handle,
        seq: 1,
      });
      picked.push({ key, sourceId });
    }

    return picked;
  },
});

/**
 * Write one chunk of messages for one client.
 *
 * Idempotent by construction: every message is checked against
 * `by_client_source` before insert, so re-running a full backfill adds nothing
 * and — critically — burns no externalIds. A re-sync that silently advanced
 * the counter would leave gaps in the citation sequence and make the same
 * message answer to two different ids across restarts.
 */
export const ingestBatch = mutation({
  args: {
    platform: v.optional(platformValidator),
    sourceId: v.string(),
    messages: v.array(messageShape),
  },
  handler: async (ctx, { platform = DEFAULT_PLATFORM, sourceId, messages }) => {
    if (messages.length > BATCH_LIMIT) {
      throw new Error(
        `ingestBatch got ${messages.length} messages; the limit is ${BATCH_LIMIT}. ` +
          "Mutations have a one-second budget — chunk in the bridge.",
      );
    }

    const client = await findClient(ctx.db, platform, sourceId);
    if (!client) throw new Error(`No tracked client for chat ${sourceId} — call pickClients first.`);

    let inserted = 0;
    let seq = client.seq;

    for (const m of messages) {
      // Text-only is enforced at the adapter, but a placeholder slipping
      // through here would become a quotable "message" that no human wrote.
      if (m.text.trim() === "") continue;

      const dupe = await ctx.db
        .query("messages")
        .withIndex("by_client_source", (q) => q.eq("clientId", client._id).eq("sourceId", m.sourceId))
        .unique();
      if (dupe) continue;

      const externalId = `${client.key}-${String(seq).padStart(3, "0")}`;

      await ctx.db.insert("messages", {
        clientId: client._id,
        externalId,
        sourceId: m.sourceId,
        sender: m.from,
        ts: m.ts,
        text: m.text,
      });

      /* Read for a schedule change. Scheduled rather than called: writing to
         Google is a network round trip and a mutation gets one second, so
         doing it inline would make a backfill of a thousand messages die on
         the first one that mentioned a Tuesday.

         Both senders, not just the client. "Thursday 4pm works" is an
         agreement whichever end of the thread types it. */
      await ctx.scheduler.runAfter(0, internal.scheduling.consider, {
        clientId: client._id,
        cite: externalId,
        text: m.text,
        ts: m.ts,
        // Proposals need to know who asked: a client offering 6pm is a card
        // for the advisor; the advisor offering 6pm is a question the CLIENT
        // answers, and carding it would have the advisor confirm to themselves.
        sender: m.from,
      });

      seq++;
      inserted++;
    }

    if (seq !== client.seq) await ctx.db.patch(client._id, { seq });

    return { inserted, skipped: messages.length - inserted, nextSeq: seq };
  },
});

/**
 * One email into the record, with the same guarantees as a chat message:
 * externalId minted transactionally, deduped on (client, sourceId), text only.
 * Everything downstream — ledger, agent, schedule reader — reads messages,
 * not channels, which is the whole point of ingesting email here rather than
 * building an email pipeline beside the chat one.
 */
/** Which client tracks this chat, for actions that only hold a sourceId. */
export const clientForSource = internalQuery({
  args: { platform: v.optional(platformValidator), sourceId: v.string() },
  handler: async (ctx, { platform = DEFAULT_PLATFORM, sourceId }) => {
    const c = await findClient(ctx.db, platform, sourceId);
    return c ? { clientId: c._id, key: c.key } : null;
  },
});

/**
 * A transcribed voice note enters the thread as the client's own words —
 * which they are — and gets the same second reader chat gets: "Thursday 4pm
 * works" said aloud is the same agreement it is typed.
 */
export const ingestVoice = internalMutation({
  args: { clientId: v.id("clients"), sourceId: v.string(), ts: v.number(), text: v.string() },
  handler: async (ctx, { clientId, sourceId, ts, text }) => {
    if (text.trim() === "") return { inserted: 0 };
    const client = await ctx.db.get(clientId);
    if (!client) return { inserted: 0 };

    const dupe = await ctx.db
      .query("messages")
      .withIndex("by_client_source", (q) => q.eq("clientId", clientId).eq("sourceId", sourceId))
      .unique();
    if (dupe) return { inserted: 0 };

    const externalId = `${client.key}-${String(client.seq).padStart(3, "0")}`;
    await ctx.db.insert("messages", {
      clientId, externalId, sourceId, sender: "client", ts, text, via: "voice",
    });
    await ctx.db.patch(clientId, { seq: client.seq + 1 });

    await ctx.scheduler.runAfter(0, internal.scheduling.consider, {
      clientId, cite: externalId, text, ts,
    });
    return { inserted: 1 };
  },
});

/**
 * One turn of a recorded call, filed as what it is: somebody's real words.
 *
 * Deliberately a sibling of `ingestVoice` above rather than a parameter on it.
 * The externalId minting and the `by_client_source` dedupe are copied exactly —
 * those are the invariants of this file and a call must not get a weaker
 * version of them — but three things differ, and each difference is the reason
 * a separate function exists:
 *
 *   1. **`sender` is an argument.** `ingestVoice` hardcodes `"client"` and so
 *      structurally cannot file an advisor turn. A call has two speakers, and
 *      the whole point of recording two separate tracks (docs/call-notes.md:66)
 *      is that which one spoke is known rather than inferred. Passing it in is
 *      what carries that certainty into the row.
 *
 *   2. **`via: "spoken"`, not `"voice"`.** A voice note is a message the client
 *      chose to send; a call turn is a sentence said out loud inside a
 *      conversation. They quote the same but they are not the same event, and
 *      the two must stay separable — not least because src/signals.ts counts
 *      conversation activity from an allowlist and gets to decide each one.
 *
 *   3. **No `internal.scheduling.consider`.** `ingestVoice` schedules it, and is
 *      right to: a voice note is a deliberate message, so "Thursday 4pm works"
 *      in one is an agreement worth a tentative calendar block. A twenty-minute
 *      call contains dozens of sentences shaped like that — "yeah Thursday
 *      works", "next week sometime", "morning's better" — most of them thinking
 *      out loud on the way to one actual decision. Scheduling every one of them
 *      would bury the advisor's calendar in phantom blocks they never agreed to
 *      and did not ask for. The call gets read by the analysis pass instead,
 *      which looks at the conversation whole. docs/call-notes.md:156-162 ruled
 *      on exactly this.
 *
 * The ts is the turn's absolute wall-clock start, computed by calltalk.ts from
 * the track's t0 plus the segment offset, so turns interleave correctly with
 * the typed messages around them.
 */
export const ingestCallTurn = internalMutation({
  args: {
    clientId: v.id("clients"),
    sourceId: v.string(),
    ts: v.number(),
    text: v.string(),
    sender: v.union(v.literal("advisor"), v.literal("client")),
  },
  handler: async (ctx, { clientId, sourceId, ts, text, sender }) => {
    if (text.trim() === "") return { inserted: 0 };
    const client = await ctx.db.get(clientId);
    if (!client) return { inserted: 0 };

    const dupe = await ctx.db
      .query("messages")
      .withIndex("by_client_source", (q) => q.eq("clientId", clientId).eq("sourceId", sourceId))
      .unique();
    if (dupe) return { inserted: 0 };

    const externalId = `${client.key}-${String(client.seq).padStart(3, "0")}`;
    await ctx.db.insert("messages", {
      clientId, externalId, sourceId, sender, ts, text, via: "spoken",
    });
    await ctx.db.patch(clientId, { seq: client.seq + 1 });

    return { inserted: 1, externalId };
  },
});

/**
 * A chunk of call turns in one transaction.
 *
 * Same reason `ingestBatch` exists: a mutation gets one second of user code, and
 * a call is a hundred round trips otherwise. The ceiling is `BATCH_LIMIT`, and
 * as there it is the *caller's* job to chunk — throwing is better than silently
 * filing the first 200 turns of a conversation and dropping the rest of it.
 *
 * Turns are filed in order so their externalIds run in the order the sentences
 * were actually said; a citation sequence that jumps around inside one call
 * would make the thread unreadable to anyone following a chip back to a quote.
 */
export const ingestCallTurns = internalMutation({
  args: {
    clientId: v.id("clients"),
    turns: v.array(
      v.object({
        sourceId: v.string(),
        ts: v.number(),
        text: v.string(),
        sender: v.union(v.literal("advisor"), v.literal("client")),
      }),
    ),
  },
  handler: async (ctx, { clientId, turns }) => {
    if (turns.length > BATCH_LIMIT) {
      throw new Error(
        `ingestCallTurns got ${turns.length} turns; the limit is ${BATCH_LIMIT}. ` +
          "Mutations have a one-second budget — chunk in calltalk.ts.",
      );
    }

    const client = await ctx.db.get(clientId);
    if (!client) return { inserted: 0, skipped: turns.length };

    let inserted = 0;
    let seq = client.seq;
    /* The ids minted here, in the order the turns were filed. A summary that
       cites its transcript needs them, and only this mutation knows them —
       externalId is minted inside the transaction and never anywhere else. */
    const externalIds: string[] = [];

    for (const t of turns) {
      if (t.text.trim() === "") continue;

      const dupe = await ctx.db
        .query("messages")
        .withIndex("by_client_source", (q) => q.eq("clientId", clientId).eq("sourceId", t.sourceId))
        .unique();
      if (dupe) {
        externalIds.push(dupe.externalId);
        continue;
      }

      const externalId = `${client.key}-${String(seq).padStart(3, "0")}`;
      await ctx.db.insert("messages", {
        clientId,
        externalId,
        sourceId: t.sourceId,
        sender: t.sender,
        ts: t.ts,
        text: t.text,
        via: "spoken",
      });
      externalIds.push(externalId);
      seq++;
      inserted++;
      // No scheduling.consider, for the reason written out on ingestCallTurn.
    }

    if (seq !== client.seq) await ctx.db.patch(clientId, { seq });
    return { inserted, skipped: turns.length - inserted, nextSeq: seq, externalIds };
  },
});

/** The by-key twin of `clientForSource`, for the call path — audio arrives
 *  tagged with the citation key the advisor sees, not with a chat sourceId. */
export const clientByKey = internalQuery({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const c = await ctx.db
      .query("clients")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    return c ? { clientId: c._id, key: c.key, name: c.name } : null;
  },
});

/* ── the call envelope ──────────────────────────────────────────────────────
   These two write `callSessions`, which is not a message, so they sit oddly in
   a file whose header says it writes messages. They are here because they
   cannot be where they belong: their only callers are convex/http.ts and
   convex/calltalk.ts, and calltalk.ts is a `"use node"` module, which may
   export actions and nothing else. A mutation cannot live in it.

   The row is the part of a recorded call that survives. The audio does not —
   calltalk.ts deletes it in a `finally` — so this envelope is the whole answer
   to "what was recorded, and what came of it". */

/**
 * Open (or re-open) the envelope for one call.
 *
 * Upsert on `callId` rather than insert, because a browser that retries an
 * upload after a dropped connection must not leave two rows claiming to be the
 * same call. `state: "refused"` comes through here too: a call that was blocked
 * for want of consent is a first-class outcome and the one most worth being
 * able to point at later.
 */
export const openCallSession = internalMutation({
  args: {
    callId: v.string(),
    clientKey: v.string(),
    startedTs: v.number(),
    durationSec: v.number(),
    state: v.union(
      v.literal("received"),
      v.literal("transcribing"),
      v.literal("filed"),
      v.literal("refused"),
      v.literal("failed"),
    ),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const now = Date.now();
    const existing = await ctx.db
      .query("callSessions")
      .withIndex("by_call", (q) => q.eq("callId", a.callId))
      .first();

    const row = {
      callId: a.callId,
      clientKey: a.clientKey,
      startedTs: a.startedTs,
      durationSec: a.durationSec,
      state: a.state,
      ...(a.reason === undefined ? {} : { reason: a.reason }),
      updatedTs: now,
    };

    if (existing) {
      await ctx.db.patch(existing._id, row);
      return existing._id;
    }
    return await ctx.db.insert("callSessions", row);
  },
});

/**
 * Move an open envelope along: transcribing → filed, or → failed.
 *
 * Patches only what it is given, so a later pass cannot blank the `startedTs`
 * it never knew. An `emptyTracks` entry is the important one: a track that
 * recorded nothing is a broken hook, not a quiet call, and docs/call-notes.md
 * risk 6 is explicit that it must surface as an error rather than as an empty
 * transcript that looks like a conversation nobody spoke in.
 */
export const updateCallSession = internalMutation({
  args: {
    callId: v.string(),
    state: v.union(
      v.literal("received"),
      v.literal("transcribing"),
      v.literal("filed"),
      v.literal("refused"),
      v.literal("failed"),
    ),
    turns: v.optional(v.number()),
    reason: v.optional(v.string()),
    emptyTracks: v.optional(v.array(v.string())),
  },
  handler: async (ctx, a) => {
    const existing = await ctx.db
      .query("callSessions")
      .withIndex("by_call", (q) => q.eq("callId", a.callId))
      .first();
    if (!existing) return { updated: false };

    await ctx.db.patch(existing._id, {
      state: a.state,
      ...(a.turns === undefined ? {} : { turns: a.turns }),
      ...(a.reason === undefined ? {} : { reason: a.reason }),
      ...(a.emptyTracks === undefined ? {} : { emptyTracks: a.emptyTracks }),
      updatedTs: Date.now(),
    });
    return { updated: true };
  },
});

/**
 * One line from the capture script, kept so a failed recording can be read
 * back instead of reasoned about. Trims itself so it cannot grow without
 * bound; this is a debugging aid, not a log service.
 */
export const captureLog = internalMutation({
  args: { line: v.string(), peer: v.optional(v.string()) },
  handler: async (ctx, { line, peer }) => {
    await ctx.db.insert("captureLog", {
      ts: Date.now(),
      line,
      ...(peer ? { peer } : {}),
    });
    const old = await ctx.db
      .query("captureLog")
      .withIndex("by_ts", (q) => q.lt("ts", Date.now() - 24 * 60 * 60_000))
      .take(50);
    for (const row of old) await ctx.db.delete(row._id);
  },
});

/** An advisor-only line in the thread: call logs, voice-note digests. */
export const noteInThread = internalMutation({
  args: { clientId: v.id("clients"), sourceId: v.string(), ts: v.number(), text: v.string() },
  handler: async (ctx, { clientId, sourceId, ts, text }) => {
    const client = await ctx.db.get(clientId);
    if (!client) return { inserted: 0 };
    const dupe = await ctx.db
      .query("messages")
      .withIndex("by_client_source", (q) => q.eq("clientId", clientId).eq("sourceId", sourceId))
      .unique();
    if (dupe) return { inserted: 0 };
    const externalId = `${client.key}-${String(client.seq).padStart(3, "0")}`;
    await ctx.db.insert("messages", {
      clientId, externalId, sourceId, sender: "advisor", ts, text, via: "call",
    });
    await ctx.db.patch(clientId, { seq: client.seq + 1 });
    return { inserted: 1 };
  },
});

export const ingestEmail = internalMutation({
  args: {
    key: v.string(),
    sourceId: v.string(),
    ts: v.number(),
    text: v.string(),
  },
  handler: async (ctx, { key, sourceId, ts, text }) => {
    if (text.trim() === "") return { inserted: 0 };
    const client = await ctx.db
      .query("clients")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    if (!client) return { inserted: 0 };

    const dupe = await ctx.db
      .query("messages")
      .withIndex("by_client_source", (q) => q.eq("clientId", client._id).eq("sourceId", sourceId))
      .unique();
    if (dupe) return { inserted: 0 };

    const externalId = `${client.key}-${String(client.seq).padStart(3, "0")}`;
    await ctx.db.insert("messages", {
      clientId: client._id,
      externalId,
      sourceId,
      sender: "client",
      ts,
      text,
      via: "email",
    });
    await ctx.db.patch(client._id, { seq: client.seq + 1 });

    // Email gets the same second reader chat gets: "Thursday 4pm works" in an
    // email is the same agreement it is in a chat.
    await ctx.scheduler.runAfter(0, internal.scheduling.consider, {
      clientId: client._id,
      cite: externalId,
      text,
      ts,
    });

    return { inserted: 1 };
  },
});

/**
 * Where this client's email replies go.
 *
 * Advisor-entered, because no platform we read carries it. Stored on the
 * client rather than in the page so it survives reinstalls and is one fact,
 * not one per machine.
 */
export const setEmail = mutation({
  args: { key: v.string(), email: v.string() },
  handler: async (ctx, { key, email }) => {
    const client = (await ctx.db.query("clients").collect()).find((c) => c.key === key);
    if (!client) throw new Error(`No client ${key}`);
    // Empty clears it: a wrong address is worse than none.
    await ctx.db.patch(client._id, { email: email.trim() === "" ? undefined : email.trim() });
  },
});

/**
 * A WhatsApp number for this client, so WhatsApp can be opened on them even
 * when their chat is on another app. Spaces, dashes, brackets and a leading
 * + are dropped; what is left must be 7–15 digits (country code first).
 */
export const setPhone = mutation({
  args: { key: v.string(), phone: v.string() },
  handler: async (ctx, { key, phone }) => {
    const client = (await ctx.db.query("clients").collect()).find((c) => c.key === key);
    if (!client) throw new Error(`No client ${key}`);
    const digits = phone.replace(/[\s\-().+]/g, "");
    if (digits === "") {
      await ctx.db.patch(client._id, { phone: undefined });
      return;
    }
    if (!/^\d{7,15}$/.test(digits)) throw new Error("Use the full number with country code, e.g. 60123456789");
    await ctx.db.patch(client._id, { phone: digits });
  },
});

/**
 * Connection state for the pairing UI. One row per platform, replaced in
 * place, so a WhatsApp outage and a healthy Telegram socket can both be true
 * at once — and the island, which reads only Telegram's row, never notices
 * WhatsApp exists.
 */
export const setPairing = mutation({
  args: {
    platform: platformValidator,
    state: v.union(
      v.literal("connecting"),
      v.literal("needs-login"),
      v.literal("qr"),
      v.literal("open"),
      v.literal("closed"),
      v.literal("logged-out"),
    ),
    qr: v.optional(v.string()),
    detail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("pairing")
      .withIndex("by_platform", (q) => q.eq("platform", args.platform))
      .first();
    const next = { ...args, updatedAt: Date.now() };
    if (row) await ctx.db.patch(row._id, next);
    else await ctx.db.insert("pairing", next);
  },
});

/** Marks a Hermes pass as done, so the debounce has something to read. */
export const markAnalyzed = mutation({
  args: { clientId: v.id("clients") },
  handler: async (ctx: MutationCtx, { clientId }: { clientId: Id<"clients"> }) => {
    await ctx.db.patch(clientId, { analyzedTs: Date.now() });
  },
});

/**
 * A, B, … Z, AA, AB … — spreadsheet columns.
 *
 * `data/types.ts` types ClientKey as the union "A"|"B"|"C"|"D" today, which the
 * frontend widens to string as part of going live. Single letters cover the
 * realistic case; the two-letter tail exists so the 27th client is a naming
 * question rather than a crash.
 */
function nextKey(taken: ReadonlySet<string>): string {
  for (let i = 0; i < 26 * 27; i++) {
    const key = i < 26 ? letter(i) : `${letter(Math.floor(i / 26) - 1)}${letter(i % 26)}`;
    if (!taken.has(key)) return key;
  }
  throw new Error("Ran out of client keys");
}

const letter = (i: number): string => String.fromCharCode(65 + i);

/** Exported for the query layer, which needs the same client→doc lookup. */
export async function clientBySource(
  ctx: MutationCtx,
  sourceId: string,
  platform: Platform = DEFAULT_PLATFORM,
): Promise<Doc<"clients"> | null> {
  return await findClient(ctx.db, platform, sourceId);
}
