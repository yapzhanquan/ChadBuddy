/**
 * Sending, and the deliberate seam in the middle of it.
 *
 * The agent drafts. A human approves. The bridge delivers. Those are three
 * separate steps in three separate processes, and the queue between them is
 * what makes the middle one unskippable — the page cannot reach Telegram, and
 * nothing the agent writes lands in this table.
 *
 * That seam is not ceremony. The verbatim gate proves the agent quoted a real
 * message; it cannot prove the advice built on that quote is sound, and this
 * codebase has already measured a model asserting a claim its own citation did
 * not support. Here the output stops being a suggestion on a screen and becomes
 * a message from a financial advisor to a client. A person should press that.
 *
 * `send` also exists as an autonomous path — see AUTO_SEND in the bridge — but
 * it is off, and it should stay off until the rejection rate on real threads is
 * something you have watched for a while rather than something you assume.
 */

import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { platformOf } from "./platform";

/**
 * Queue an approved message.
 *
 * Takes the text as given rather than re-reading the idea, because the advisor
 * may have edited the draft before approving it — and what was approved is what
 * should be sent, not what the model originally wrote.
 */
export const queueSend = mutation({
  args: {
    key: v.string(),
    text: v.string(),
    ideaRank: v.optional(v.string()),
    fileId: v.optional(v.id("_storage")),
    fileName: v.optional(v.string()),
  },
  handler: async (ctx, { key, text, ideaRank, fileId, fileName }) => {
    const trimmed = text.trim();
    if (trimmed === "" && fileId === undefined) throw new Error("Refusing to queue an empty message.");

    const client = await ctx.db
      .query("clients")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    if (!client) throw new Error(`No tracked client with key ${key}`);

    // A seeded client has no real chat behind it. Sending would either fail
    // obscurely or, worse, deliver a fictional client's message to a real one.
    if (client.sourceId.startsWith("seed:")) {
      throw new Error(`${client.name} is seed data, not a real chat — nothing to send to.`);
    }

    const id = await ctx.db.insert("outbox", {
      clientId: client._id,
      platform: platformOf(client),
      sourceId: client.sourceId,
      text: trimmed,
      ...(ideaRank === undefined ? {} : { ideaRank }),
      ...(fileId === undefined ? {} : { fileId }),
      ...(fileName === undefined ? {} : { fileName }),
      state: "queued",
      queuedTs: Date.now(),
    });

    return { id, to: client.name };
  },
});

/**
 * What the bridge should deliver. Subscribed to, so a click sends in about a
 * second. `platform` is always present here — a row queued before platforms
 * existed reads as Telegram — so the bridge routes without a default of its own.
 */
export const pending = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("outbox")
      .withIndex("by_state", (q) => q.eq("state", "queued"))
      .collect();
    // The bridge cannot reach storage directly; a signed URL rides along.
    return await Promise.all(
      rows.map(async (r) => ({
        ...r,
        platform: platformOf(r),
        fileUrl: r.fileId ? await ctx.storage.getUrl(r.fileId) : null,
      })),
    );
  },
});

/** Where the page PUTs an attachment before queueing the send. */
export const uploadUrl = mutation({
  args: {},
  handler: async (ctx) => await ctx.storage.generateUploadUrl(),
});

export const markSent = mutation({
  args: { id: v.id("outbox"), platformMessageId: v.optional(v.string()) },
  handler: async (ctx, { id, platformMessageId }) => {
    await ctx.db.patch(id, {
      state: "sent",
      sentTs: Date.now(),
      ...(platformMessageId === undefined ? {} : { platformMessageId }),
    });
  },
});

/**
 * A send that was accepted and then not delivered — WhatsApp reports this
 * after the fact. Turns the row from sent to failed with the reason. Never
 * re-queues: whether to try again is the advisor's call.
 */
export const deliveryFailed = mutation({
  args: { platformMessageId: v.string(), error: v.string() },
  handler: async (ctx, { platformMessageId, error }) => {
    // Ids are the platform's and unique in practice; acting only on rows still
    // marked sent keeps a failure from rewriting a row that already settled.
    const rows = await ctx.db
      .query("outbox")
      .withIndex("by_platform_message", (q) => q.eq("platformMessageId", platformMessageId))
      .take(8);
    const sent = rows.filter((r) => r.state === "sent");
    for (const row of sent) await ctx.db.patch(row._id, { state: "failed", error });
    return { matched: sent.length > 0 };
  },
});

/**
 * The advisor took a draft to an app to send it themselves. Recorded so the
 * history shows what was done with the draft; it sends nothing, so it is
 * never in `pending` and the bridge never sees it.
 */
export const recordHandoff = mutation({
  args: { key: v.string(), text: v.string(), app: v.string(), ideaRank: v.optional(v.string()) },
  handler: async (ctx, { key, text, app, ideaRank }) => {
    const trimmed = text.trim();
    if (trimmed === "") return null;
    const client = await ctx.db
      .query("clients")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    if (!client) throw new Error(`No tracked client with key ${key}`);
    return await ctx.db.insert("outbox", {
      clientId: client._id,
      platform: platformOf(client),
      sourceId: client.sourceId,
      text: trimmed,
      ...(ideaRank === undefined ? {} : { ideaRank }),
      state: "handed",
      handedTo: app,
      queuedTs: Date.now(),
    });
  },
});

export const markFailed = mutation({
  args: { id: v.id("outbox"), error: v.string() },
  handler: async (ctx, { id, error }) => {
    await ctx.db.patch(id, { state: "failed", error });
  },
});

/**
 * Everything that has been sent or tried, newest first.
 *
 * Exposed so the record is visible in the product rather than only in the
 * database. A queue you cannot inspect is indistinguishable from a system that
 * sends things on its own.
 */
export const history = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const rows = await ctx.db.query("outbox").order("desc").take(limit ?? 30);
    const names = new Map(
      (await ctx.db.query("clients").collect()).map((c) => [c._id, { key: c.key, name: c.name }]),
    );
    return rows.map((r) => ({
      id: r._id,
      key: names.get(r.clientId)?.key ?? "?",
      name: names.get(r.clientId)?.name ?? "unknown",
      text: r.text,
      kind: r.kind ?? null,
      ideaRank: r.ideaRank ?? null,
      fileName: r.fileName ?? null,
      state: r.state,
      handedTo: r.handedTo ?? null,
      queuedTs: r.queuedTs,
      sentTs: r.sentTs ?? null,
      error: r.error ?? null,
    }));
  },
});
