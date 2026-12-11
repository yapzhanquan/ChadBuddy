/**
 * Loading the hand-written seed threads into Convex.
 *
 * Separate from ingest.ts on purpose, because it breaks that file's central
 * rule — that externalId is minted in the database and nowhere else. Seed
 * messages arrive *already carrying* their citation keys: `src/copy.ts` cites
 * "C-058" by hand, `scripts/verify-ui.ts` fails the build if that id doesn't
 * resolve, and `data/ledger-seed.ts` quotes against specific ids. Re-minting
 * them would break every one of those references.
 *
 * So this path preserves ids rather than assigning them, and lives in its own
 * file where that exception is visible instead of hidden behind a flag on the
 * live ingest path.
 *
 * Live messages keep the original rule. Only pre-keyed seed data comes through
 * here, and only for demos and for testing the agent against a corpus whose
 * correct answers are already known.
 */

import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { isVerbatim } from "./verbatim";

export const importThread = mutation({
  args: {
    key: v.string(),
    clientName: v.string(),
    handle: v.string(),
    messages: v.array(
      v.object({
        externalId: v.string(),
        from: v.union(v.literal("advisor"), v.literal("client")),
        /** ISO 8601 with offset, exactly as data/types.ts stores it. */
        at: v.string(),
        text: v.string(),
      }),
    ),
  },
  handler: async (ctx, { key, clientName, handle, messages }) => {
    let client = await ctx.db
      .query("clients")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();

    if (!client) {
      const id = await ctx.db.insert("clients", {
        key,
        sourceId: `seed:${key}`,
        name: clientName,
        handle,
        seq: 1,
      });
      client = (await ctx.db.get(id))!;
    }

    let inserted = 0;
    let highest = 0;

    for (const m of messages) {
      const ts = Date.parse(m.at);
      if (Number.isNaN(ts)) throw new Error(`Unparseable timestamp on ${m.externalId}: ${m.at}`);

      // Track the highest number seen so live messages appended later continue
      // the sequence instead of colliding with a seeded id.
      const n = Number(m.externalId.split("-")[1] ?? "0");
      if (Number.isFinite(n) && n > highest) highest = n;

      const dupe = await ctx.db
        .query("messages")
        .withIndex("by_client_source", (q) => q.eq("clientId", client._id).eq("sourceId", m.externalId))
        .unique();
      if (dupe) continue;

      await ctx.db.insert("messages", {
        clientId: client._id,
        externalId: m.externalId,
        sourceId: m.externalId,
        sender: m.from,
        ts,
        text: m.text,
      });
      inserted++;
    }

    if (highest + 1 > client.seq) await ctx.db.patch(client._id, { seq: highest + 1 });

    return { key, inserted, skipped: messages.length - inserted };
  },
});

/** Remove every seeded client and its messages, leaving live data alone. */
export const clearSeed = mutation({
  args: {},
  handler: async (ctx) => {
    const seeded = (await ctx.db.query("clients").collect()).filter((c) =>
      c.sourceId.startsWith("seed:"),
    );
    let removed = 0;
    for (const c of seeded) {
      for (const m of await ctx.db
        .query("messages")
        .withIndex("by_client_ts", (q) => q.eq("clientId", c._id))
        .collect()) {
        await ctx.db.delete(m._id);
        removed++;
      }
      for (const i of await ctx.db
        .query("ideas")
        .withIndex("by_client", (q) => q.eq("clientId", c._id))
        .collect()) {
        await ctx.db.delete(i._id);
      }
      for (const r of await ctx.db
        .query("rejected")
        .withIndex("by_client", (q) => q.eq("clientId", c._id))
        .collect()) {
        await ctx.db.delete(r._id);
      }
      await ctx.db.delete(c._id);
    }
    return { clients: seeded.length, messages: removed };
  },
});

/**
 * The demo book of dated work.
 *
 * Idempotent by construction — every task carries a `demo:` ref and every
 * suggestion dedupes on (client, title) — so the bridge can call this at
 * every startup and the second call costs nothing. Dates are relative to
 * now, because a demo where everything went overdue last Tuesday is a demo
 * of neglect.
 */
/**
 * Arm the live moment: put the advisor inside a meeting starting now.
 *
 * The status auto-reply only fires while the calendar says he is genuinely
 * busy — that gate is the honest part of the feature and it stays. But a
 * demo happens whenever it happens, so this mints the block the presenter
 * is about to be sitting in. Idempotent: re-running extends the same
 * block rather than stacking meetings.
 *
 * With this armed, a real message from a client gets a real auto-reply,
 * and the row that lands on the day-page ledger is the actual outbox row —
 * nothing about the evidence is staged, only the meeting.
 */
export const demoMeetingNow = mutation({
  args: { minutes: v.optional(v.number()) },
  handler: async (ctx, { minutes }) => {
    const now = Date.now();
    const span = minutes ?? 45;
    /* Five minutes back so the block is already running when the first
       message arrives — a meeting that starts in the future is not one
       you are inside of. */
    const startsAt = now - 5 * 60_000;

    const existing = (
      await ctx.db
        .query("events")
        .withIndex("by_start", (q) => q.gte("startsAt", now - 12 * 3_600_000).lt("startsAt", now + 60_000))
        .collect()
    ).find((e) => e.calendarId === "local" && e.title === "Client review (demo)");

    if (existing) {
      await ctx.db.patch(existing._id, { startsAt, minutes: span, booking: "confirmed", updatedAt: now });
      return { armed: "extended", untilMs: startsAt + span * 60_000 };
    }

    await ctx.db.insert("events", {
      calendarId: "local",
      title: "Client review (demo)",
      startsAt,
      minutes: span,
      kind: "meeting",
      where: "",
      booking: "confirmed",
      updatedAt: now,
    });
    return { armed: "created", untilMs: startsAt + span * 60_000 };
  },
});

/** Stand the advisor back up — ends the demo meeting immediately. */
export const demoMeetingEnd = mutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    let ended = 0;
    for (const e of await ctx.db
      .query("events")
      .withIndex("by_start", (q) => q.gte("startsAt", now - 12 * 3_600_000).lt("startsAt", now + 60_000))
      .collect()) {
      if (e.calendarId === "local" && e.title === "Client review (demo)") {
        await ctx.db.patch(e._id, { booking: "cancelled", updatedAt: now });
        ended++;
      }
    }
    return { ended };
  },
});

export const demoWork = mutation({
  args: {},
  handler: async (ctx) => {
    const DAY = 86_400_000;
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const today = noon.getTime();

    const TASKS: Array<{
      ref: string; title: string; dueMs: number; clientKey?: string;
      hardMs?: number; cite?: string; kind?: "email" | "outreach" | "prep";
      done?: boolean;
    }> = [
      { ref: "demo:t1", title: "Send Michelle the written quarterly summary", dueMs: today, clientKey: "C", cite: "C-051", kind: "email" },
      { ref: "demo:t2", title: "Rebook Faizal — he asked for next week", dueMs: today + 1 * DAY, clientKey: "B", cite: "B-041", kind: "outreach" },
      { ref: "demo:t3", title: "Quarterly statements batch — send by Friday", dueMs: today + 3 * DAY, kind: "email" },
      { ref: "demo:t4", title: "Call Priya about the 5% gold fund switch", dueMs: today + 2 * DAY, clientKey: "A", cite: "A-068", kind: "outreach" },
      { ref: "demo:t5", title: "Renewal papers to Priya before her plan matures", dueMs: today + 6 * DAY, clientKey: "A", hardMs: today + 8 * DAY, kind: "email" },
      { ref: "demo:t6", title: "Chase ops for the transfer confirmation", dueMs: today - 2 * DAY },
      { ref: "demo:t7", title: "Morning book review", dueMs: today, done: true },
      { ref: "demo:t8", title: "KYC refresh — compliance window closes", dueMs: today + 10 * DAY, kind: "email" },

      /* The two reachable chats, and the work they are genuinely owed. */
      { ref: "demo:e1", title: "Reply to Vince — he asked for a meeting", dueMs: today, clientKey: "E", cite: "E-006", kind: "outreach" },
      { ref: "demo:e2", title: "Return Vince's calls — two went unanswered", dueMs: today, clientKey: "E", cite: "E-003", kind: "outreach" },
      { ref: "demo:f1", title: "Answer Wen Shung on the bond buyback", dueMs: today, clientKey: "F", cite: "F-001", kind: "email" },
    ];

    let tasks = 0;
    for (const t of TASKS) {
      const dupe = await ctx.db
        .query("tasks")
        .withIndex("by_ref", (q) => q.eq("ref", t.ref))
        .first();
      if (dupe) continue;
      const { done, ...rest } = t;
      await ctx.db.insert("tasks", {
        ...rest,
        done: done ?? false,
        ...(done ? { doneTs: Date.now() } : {}),
        source: "chadbuddy",
        createdTs: Date.now(),
      });
      tasks++;
    }

    const SUGGS: Array<{
      clientKey: string; title: string; dueMs: number; why: string;
      cite: string; kind: "email" | "outreach" | "prep";
    }> = [
      { clientKey: "A", title: "Set up Priya's 5% gold fund allocation", dueMs: today + 2 * DAY, why: "She agreed to 5% in gold, held as a fund rather than physical.", cite: "A-068", kind: "outreach" },
      { clientKey: "B", title: "Offer Faizal two slots for next week", dueMs: today + 4 * DAY, why: "He said this week is hard and next week is better.", cite: "B-041", kind: "outreach" },
      { clientKey: "C", title: "Draft Michelle's written summary", dueMs: today + 1 * DAY, why: "She asked for a written summary instead of a call this quarter.", cite: "C-051", kind: "email" },
      { clientKey: "E", title: "Offer Vince two slots this week", dueMs: today + 1 * DAY, why: "He asked for a meeting and has not been given a time.", cite: "E-006", kind: "outreach" },
      { clientKey: "F", title: "Send Wen Shung the bond-buyback impact note", dueMs: today + 1 * DAY, why: "He asked how the buyback affects his portfolio, and his relocation is dated.", cite: "F-001", kind: "email" },
    ];

    let suggs = 0;
    for (const s of SUGGS) {
      const dupe = await ctx.db
        .query("taskSuggestions")
        .withIndex("by_client_title", (q) =>
          q.eq("clientKey", s.clientKey).eq("title", s.title),
        )
        .first();
      if (dupe) continue;
      await ctx.db.insert("taskSuggestions", { ...s, status: "pending", createdTs: Date.now() });
      suggs++;
    }

    return { tasks, suggs };
  },
});

/**
 * The story seed: one load-bearing personal fact per client, as real
 * messages with verbatim-verified keypoints and notes citing them.
 *
 * Idempotent like demoWork. The messages carry their authored externalIds
 * so the seed files and the deployment agree on every cite; keypoints and
 * notes are APPENDED with dedupe, never wholesale — when the extraction
 * pass later re-reads these same messages with a working model, its
 * replace is the upgrade, not a fight. Every quote is checked with
 * isVerbatim against the stored text before anything cites it.
 */
export const demoStory = mutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    let messages = 0;

    const MSGS: Array<{ key: string; externalId: string; at: string; text: string }> = [
      { key: "A", externalId: "A-069", at: "2026-08-16T09:05:00+08:00", text: "One more thing — Anitha's wedding is confirmed for early 2028. We will need about RM 80k in cash for it, so whatever we do, that part cannot be locked up or taking risks." },
      { key: "B", externalId: "B-052", at: "2026-08-16T21:40:00+08:00", text: "Before I forget — second outlet is confirmed, opening around March. Fit-out will eat my buffer so I need that money reachable until then." },
      { key: "C", externalId: "C-060", at: "2026-08-16T11:02:00+08:00", text: "Actually one update — we have set aside about RM 60k for the condo down payment, aiming to pay it around the middle of next year." },
      { key: "D", externalId: "D-045", at: "2026-08-15T20:12:00+08:00", text: "Also for planning — baby number two is due in March, so monthly costs go up right when the pay went down." },
    ];

    /* Grace Lim exists only here.
     *
     * The pinned Australian-dollar story needs somebody on the book holding
     * Australian dollars against a dated commitment, and no real chat does.
     * She is created with the rest of the seeded book — seed:H, so nothing can
     * ever be delivered to a Telegram chat that does not exist — and her email
     * is her own plus-address, which lands in the advisor's inbox.
     */
    const LIM_MSGS: Array<{ externalId: string; from: "advisor" | "client"; at: string; text: string }> = [
      { externalId: "H-001", from: "client", at: "2026-06-11T10:22:00+08:00", text: "Hi, following up on the Australian dollar plan we discussed. Happy to go ahead with what you suggested." },
      { externalId: "H-002", from: "advisor", at: "2026-06-11T10:41:00+08:00", text: "Set up and confirmed. I will keep an eye on the currency side for you." },
      { externalId: "H-003", from: "client", at: "2026-06-11T10:58:00+08:00", text: "Just so you know, this money is for my daughter's tuition. She starts in two years, so it has to be there when the fees come due." },
      { externalId: "H-004", from: "advisor", at: "2026-07-02T09:15:00+08:00", text: "Noted, and that changes how I watch it. Quarterly statement is on its way to you." },
    ];

    let lim = await ctx.db.query("clients").withIndex("by_key", (q) => q.eq("key", "H")).unique();
    if (!lim) {
      const id = await ctx.db.insert("clients", {
        key: "H",
        sourceId: "seed:H",
        name: "Grace Lim",
        handle: "+60 12-770 ••59",
        email: "0372345@sd.taylors.edu.my",
        seq: LIM_MSGS.length + 1,
      });
      lim = (await ctx.db.get(id))!;
    }
    for (const m of LIM_MSGS) {
      const sourceId = `story:${m.externalId}`;
      const dupe = await ctx.db
        .query("messages")
        .withIndex("by_client_source", (q) => q.eq("clientId", lim!._id).eq("sourceId", sourceId))
        .unique();
      if (dupe) continue;
      await ctx.db.insert("messages", {
        clientId: lim._id,
        externalId: m.externalId,
        sourceId,
        sender: m.from,
        ts: Date.parse(m.at),
        text: m.text,
      });
      messages++;
    }

    const clientsByKey = new Map(
      (await ctx.db.query("clients").collect()).map((c) => [c.key, c]),
    );

    for (const m of MSGS) {
      const client = clientsByKey.get(m.key);
      if (!client) continue;
      const sourceId = `story:${m.externalId}`;
      const dupe = await ctx.db
        .query("messages")
        .withIndex("by_client_source", (q) => q.eq("clientId", client._id).eq("sourceId", sourceId))
        .unique();
      if (dupe) continue;
      const ts = Date.parse(m.at);
      await ctx.db.insert("messages", {
        clientId: client._id,
        externalId: m.externalId,
        sourceId,
        sender: "client",
        ts,
        text: m.text,
      });
      const n = Number(m.externalId.split("-")[1]);
      if (Number.isFinite(n) && n + 1 > client.seq) {
        await ctx.db.patch(client._id, { seq: n + 1 });
      }
      messages++;
    }

    // F has no authored thread: their relocation fact is seq-minted.
    const f = clientsByKey.get("F");
    if (f) {
      const sourceId = "story:F-reloc";
      const dupe = await ctx.db
        .query("messages")
        .withIndex("by_client_source", (q) => q.eq("clientId", f._id).eq("sourceId", sourceId))
        .unique();
      if (!dupe) {
        const externalId = `${f.key}-${String(f.seq).padStart(3, "0")}`;
        await ctx.db.insert("messages", {
          clientId: f._id,
          externalId,
          sourceId,
          sender: "client",
          ts: now - 2 * 86_400_000,
          text: "Heads up — I am relocating to Singapore next August for work, will need my funds transferable around then.",
        });
        await ctx.db.patch(f._id, { seq: f.seq + 1 });
        messages++;
      }
    }

    /* Keypoints + notes, each quote verified against the stored message. */
    const POINTS: Array<{ key: string; cite: string; kind: string; point: string; quote: string }> = [
      { key: "A", cite: "A-069", kind: "deadline", point: "Anitha's wedding early 2028 — needs ~RM 80k in cash, not locked up.", quote: "We will need about RM 80k in cash for it" },
      { key: "B", cite: "B-052", kind: "constraint", point: "Second outlet opens ~March; buffer must stay reachable until fit-out is paid.", quote: "I need that money reachable until then" },
      { key: "B", cite: "B-051", kind: "instruction", point: "Buy-sell agreement parked at his request.", quote: "Park it for now." },
      { key: "C", cite: "C-060", kind: "goal", point: "~RM 60k condo down payment, paying around the middle of next year.", quote: "about RM 60k for the condo down payment" },
      { key: "C", cite: "C-059", kind: "goal", point: "Condo plan unchanged as of mid-August.", quote: "Still the plan I think, nothing's changed on my end." },
      { key: "D", cite: "D-045", kind: "deadline", point: "Second baby due in March — monthly costs rise as pay fell.", quote: "baby number two is due in March" },
      { key: "D", cite: "D-041", kind: "constraint", point: "Take-home pay dropped RM 380/month.", quote: "Yes it dropped. RM380 less." },

      /* E and F are the two reachable chats — the only clients a message can
         actually be sent to — so their facts are mined from what they really
         wrote rather than authored here. Nothing below is invented: every
         quote is a substring of a message that exists in the live thread. */
      { key: "E", cite: "E-006", kind: "instruction", point: "Asked for a meeting — still waiting on a time from you.", quote: "may i know if i can have a meeting with you" },
      { key: "E", cite: "E-005", kind: "goal", point: "Wants an investment plan put together.", quote: "I need the investment plan" },
      { key: "E", cite: "E-005", kind: "goal", point: "Watching the Claude IPO — asking about tech exposure.", quote: "what do u think about Claude IPO Soon" },
      { key: "E", cite: "E-001", kind: "goal", point: "Asked which insurance suits him — never answered.", quote: "may i know which insurance suits me" },
      { key: "F", cite: "F-001", kind: "goal", point: "Asked how the US bond buyback affects his portfolio — still unanswered.", quote: "How will that affect my portfolio?" },
      { key: "H", cite: "H-003", kind: "deadline", point: "Daughter’s tuition starts in two years — this money has to be intact when the fees come due.", quote: "this money is for my daughter's tuition" },
    ];

    /* The relocation fact cites whichever id the seq-minted message landed on,
       so a fresh deployment mints it correctly instead of pointing at nothing. */
    const reloc = f
      ? await ctx.db
          .query("messages")
          .withIndex("by_client_source", (q) => q.eq("clientId", f._id).eq("sourceId", "story:F-reloc"))
          .unique()
      : null;
    if (reloc) {
      POINTS.push({
        key: "F",
        cite: reloc.externalId,
        kind: "deadline",
        point: "Relocating to Singapore next August — funds must be transferable by then.",
        quote: "relocating to Singapore next August for work, will need my funds transferable around then",
      });
    }

    let keypoints = 0;
    let notes = 0;
    for (const p of POINTS) {
      const client = clientsByKey.get(p.key);
      if (!client) continue;
      const msg = await ctx.db
        .query("messages")
        .withIndex("by_external", (q) => q.eq("externalId", p.cite))
        .first();
      if (!msg || !isVerbatim(msg.text, p.quote)) continue;

      const existingPoints = await ctx.db
        .query("keypoints")
        .withIndex("by_client", (q) => q.eq("clientId", client._id))
        .collect();
      if (!existingPoints.some((x) => x.point === p.point)) {
        await ctx.db.insert("keypoints", {
          clientId: client._id,
          sourceId: p.cite,
          quote: p.quote,
          kind: p.kind,
          point: p.point,
          ts: msg.ts,
          generatedTs: now,
          model: "seeded",
        });
        keypoints++;
      }

      const existingNotes = await ctx.db
        .query("notes")
        .withIndex("by_client", (q) => q.eq("clientId", client._id))
        .collect();
      if (!existingNotes.some((x) => x.text === p.point)) {
        await ctx.db.insert("notes", {
          clientId: client._id,
          text: p.point,
          cite: p.cite,
          updatedAt: now,
        });
        notes++;
      }
    }

    return { messages, keypoints, notes };
  },
});
