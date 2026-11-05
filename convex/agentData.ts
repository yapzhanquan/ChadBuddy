/**
 * Database access for the agent.
 *
 * Split from agent.ts because that file carries the `"use node"` directive,
 * and a Node-runtime file may contain only actions — an action cannot touch
 * the database directly. So the action reads through `threadFor` and writes
 * through `recordAnalysis`, and both stay ordinary Convex functions.
 *
 * All internal: nothing here is callable from the browser. The agent is
 * triggered by ingest or by hand, never by whoever can reach port 3210.
 */

import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { platformOf } from "./platform";

/**
 * Must match the window in threads.ts — see below.
 */
const WINDOW_DAYS = 120;
const DAY = 86_400_000;

/**
 * Everything one analysis pass needs, in one round trip.
 *
 * **Windowed to exactly what the frontend can see.** This is not an
 * optimisation; it is a correctness requirement, and it was found the hard way.
 *
 * `threads.list` returns the last 120 days, because that is all the dashboard
 * measures. An earlier version of this query returned the *entire* thread, so
 * the agent reasoned over messages the UI would never receive — and duly cited
 * one. The gate passed it, correctly: the message was real and the quote was
 * exact. But the citation resolved to nothing on screen, which is precisely the
 * broken evidence link the whole design exists to prevent.
 *
 * The agent must not be able to cite something the advisor cannot click.
 * Whatever window the UI reads, this reads the same one.
 */
export const threadFor = internalQuery({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const client = await ctx.db
      .query("clients")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    if (!client) return null;

    const floor = Date.now() - WINDOW_DAYS * DAY;
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_client_ts", (q) => q.eq("clientId", client._id).gte("ts", floor))
      .collect();

    return {
      clientId: client._id,
      key: client.key,
      name: client.name,
      analyzedTs: client.analyzedTs ?? null,
      messages: messages
        .sort((a, b) => a.ts - b.ts)
        .map((m) => ({ externalId: m.externalId, sender: m.sender, ts: m.ts, text: m.text })),
    };
  },
});

/** Every tracked client's key, for the analyse-everything entry point. */
export const clientKeys = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("clients").collect()).map((c) => c.key),
});

/**
 * Queue a message the agent decided to send, with nobody reading it first.
 *
 * This is the autonomous path, and every guard in it exists because the normal
 * path has a human in it and this one does not:
 *
 *   · seed clients are refused — a fictional client has no real chat, and the
 *     failure mode is delivering to the wrong person rather than erroring
 *   · a cooldown per client, so a re-analysis loop cannot turn into a stream of
 *     messages to someone who has not replied yet
 *   · identical text is never sent twice, because "the model produced the same
 *     recommendation again" is not the same as "the client should hear it again"
 *
 * Returns why it declined rather than throwing, so a refusal is visible in the
 * pass result instead of failing the whole analysis.
 */
export const autoQueue = internalMutation({
  args: {
    clientId: v.id("clients"),
    text: v.string(),
    ideaRank: v.string(),
    cooldownMs: v.number(),
  },
  handler: async (ctx, { clientId, text, ideaRank, cooldownMs }) => {
    const trimmed = text.trim();
    if (trimmed === "") return { queued: false, reason: "empty draft" };

    const client = await ctx.db.get(clientId);
    if (!client) return { queued: false, reason: "no such client" };
    if (client.sourceId.startsWith("seed:")) {
      return { queued: false, reason: "seed client has no real chat" };
    }

    const prior = await ctx.db
      .query("outbox")
      .withIndex("by_client", (q) => q.eq("clientId", clientId))
      .collect();

    if (prior.some((r) => r.text.trim() === trimmed)) {
      return { queued: false, reason: "already sent this exact message" };
    }

    const last = prior.reduce((m, r) => Math.max(m, r.queuedTs), 0);
    const since = Date.now() - last;
    if (last > 0 && since < cooldownMs) {
      return { queued: false, reason: `cooldown, ${Math.round((cooldownMs - since) / 60000)}m left` };
    }

    await ctx.db.insert("outbox", {
      clientId,
      platform: platformOf(client),
      sourceId: client.sourceId,
      text: trimmed,
      ideaRank,
      state: "queued",
      queuedTs: Date.now(),
    });

    return { queued: true, reason: `auto-sent to ${client.name}` };
  },
});

/**
 * Write one pass's results.
 *
 * Ideas are replaced wholesale rather than appended: they are a view of the
 * thread as it stands, and yesterday's advice sitting beside today's would be
 * indistinguishable from two current recommendations.
 *
 * Rejections accumulate. They are the record of how often the model fabricated
 * a citation, and a rate you reset every run is a rate you cannot read.
 */
/** Clients with an email on file, for the inbound mail poll. */
export const clientEmails = internalQuery({
  args: {},
  handler: async (ctx) =>
    (await ctx.db.query("clients").collect())
      .filter((c) => (c.email ?? "") !== "")
      .map((c) => ({ key: c.key, email: c.email! })),
});

/** How many notes stand for this client. Used to decide whether the pass that
 *  just ran after a call actually put anything on the page. */
export const noteCount = internalQuery({
  args: { clientId: v.id("clients") },
  handler: async (ctx, { clientId }) =>
    (
      await ctx.db
        .query("notes")
        .withIndex("by_client", (q) => q.eq("clientId", clientId))
        .collect()
    ).length,
});

export const recordAnalysis = internalMutation({
  args: {
    clientId: v.id("clients"),
    model: v.string(),
    ideas: v.array(
      v.object({
        rank: v.string(),
        title: v.string(),
        why: v.string(),
        draftLabel: v.string(),
        draft: v.string(),
        btn: v.string(),
        meta: v.string(),
        intent: v.union(
          v.literal("send"),
          v.literal("hold"),
          v.literal("blocked"),
          v.literal("note"),
        ),
        cites: v.array(v.string()),
      }),
    ),
    notes: v.array(v.object({ text: v.string(), cite: v.string() })),
    rejected: v.array(
      v.object({
        claim: v.string(),
        sourceId: v.string(),
        quote: v.string(),
        /* Mirrors RejectReason in convex/verbatim.ts and the `rejected` table
           in convex/schema.ts. All three move together. */
        reason: v.union(
          v.literal("no-such-message"),
          v.literal("quote-not-verbatim"),
          v.literal("no-surviving-cites"),
          v.literal("not-the-client"),
        ),
      }),
    ),
  },
  handler: async (ctx, { clientId, model, ideas, notes, rejected }) => {
    const now = Date.now();

    for (const stale of await ctx.db
      .query("ideas")
      .withIndex("by_client", (q) => q.eq("clientId", clientId))
      .collect()) {
      await ctx.db.delete(stale._id);
    }

    /* Notes are a reading of the thread as it stands, not an archive — so a
       pass that returns notes replaces the previous ones wholesale, same as
       ideas.
       A pass that returns NONE leaves them alone, and that exception is the
       point. Notes come back from a language model and the model is not
       deterministic about them: the same thread analysed twice, with identical
       code, returned three notes and then none. Wholesale replacement turned
       that variance into a Key information panel that emptied itself — an
       advisor finishes a call, watches the facts appear, and finds them gone
       after the next fifteen-minute cron for no reason anybody can see.
       "The model found nothing this time" is not the same statement as "there
       is nothing to know about this person", and only the first one is true
       here. Deleting on the strength of the second is the panel lying. */
    {
      /* Merged, not replaced — and the reason is what a note IS.
         An idea is a recommendation about right now, so a new pass supersedes
         the last one and replacing wholesale is correct. A note is a durable
         fact about a person: "planned UK travel from 14 September", "wants to
         exchange yen". That does not stop being true because this pass did not
         happen to mention it. Measured on this thread — three passes, same
         code, same messages: 3 notes, then 1, then 1. Replacement meant two
         real facts a client had stated out loud vanished from Key information
         with nothing to explain it.
         So a note survives until the message it quotes does. Which keeps the
         honesty intact from the other direction: consent revocation deletes
         the `via:"spoken"` rows, their cites stop resolving, and the notes
         built on them are swept below rather than lingering as orphans. */
      const live = new Set(
        (
          await ctx.db
            .query("messages")
            .withIndex("by_client_ts", (q) => q.eq("clientId", clientId))
            .collect()
        ).map((m) => m.externalId),
      );

      const existing = await ctx.db
        .query("notes")
        .withIndex("by_client", (q) => q.eq("clientId", clientId))
        .collect();

      /* Kept, by cite, as token sets. Exact-text matching is not enough: the
         model restates the same fact differently every pass, and this thread
         collected "Plans UK travel from 14 September to 20 October",
         "Traveling to UK 14 September to 20 October" and "Plans travel to the
         UK from 14 September to 20 October" as three separate notes about one
         sentence. Merging without this turns a durable panel into a pile.
         Same token-overlap idea convex/calltalk.ts uses to spot echo. */
      const kept = new Map<string, Array<Set<string>>>();

      /* Filler the model varies freely between phrasings of one fact. Leaving
         it in is what let "Needs an investment plan" and "Wants an investment
         plan put together" look like different facts. */
      const FILLER = new Set([
        "a", "an", "the", "to", "of", "for", "and", "or", "in", "on", "at",
        "is", "was", "be", "his", "her", "their", "them", "him", "they",
        "client", "asked", "wants", "needs", "plans", "planned", "planning",
        "would", "like", "still", "about", "from", "with", "that", "this",
      ]);

      const tokens = (text: string): Set<string> =>
        new Set(
          text
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, " ")
            .split(/\s+/)
            .filter((w) => w !== "" && !FILLER.has(w)),
        );

      /* Containment, not Jaccard. One phrasing is routinely a longer version of
         another — "Needs an investment plan" inside "Wants an investment plan
         put together" — and Jaccard punishes the extra words hard enough to
         call them different facts (0.43). Asking instead what fraction of the
         SHORTER note appears in the longer one gets 0.67 and reads the way a
         person would. Only ever compared within one cite, so being generous
         here cannot merge facts from two different sentences. */
      const sameFact = (a: Set<string>, b: Set<string>): boolean => {
        let shared = 0;
        for (const w of a) if (b.has(w)) shared++;
        const smaller = Math.min(a.size, b.size);
        return smaller > 0 && shared / smaller >= 0.6;
      };

      /* At most two facts per quoted sentence. A sentence can genuinely carry
         two — "wants an investment plan" and "asking about the Claude IPO" came
         out of one message — but a third is the model rewording, and an
         unbounded merge is how Key information becomes a pile nobody reads. */
      const PER_CITE = 2;

      const duplicate = (cite: string, text: string): boolean => {
        const prior = kept.get(cite) ?? [];
        if (prior.length >= PER_CITE) return true;
        const t = tokens(text);
        return prior.some((prev) => sameFact(prev, t));
      };
      const remember = (cite: string, text: string): void => {
        const list = kept.get(cite) ?? [];
        list.push(tokens(text));
        kept.set(cite, list);
      };

      // Oldest first, so the earliest phrasing of a fact is the one that stays.
      for (const row of [...existing].sort((x, y) => x.updatedAt - y.updatedAt)) {
        if (!live.has(row.cite) || duplicate(row.cite, row.text)) {
          /* Either the message it quoted is gone — which is what makes consent
             revocation sweep these — or an earlier note already says this. */
          await ctx.db.delete(row._id);
          continue;
        }
        remember(row.cite, row.text);
      }

      for (const n of notes) {
        if (duplicate(n.cite, n.text)) continue;
        remember(n.cite, n.text);
        await ctx.db.insert("notes", { ...n, clientId, updatedAt: now });
      }
    }

    for (const i of ideas) {
      await ctx.db.insert("ideas", { ...i, clientId, generatedTs: now, model });
    }
    for (const r of rejected) {
      await ctx.db.insert("rejected", { ...r, clientId, ts: now, model });
    }

    await ctx.db.patch(clientId, { analyzedTs: now });
    return { ideas: ideas.length, rejected: rejected.length };
  },
});
