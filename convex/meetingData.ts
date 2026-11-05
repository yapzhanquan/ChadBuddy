/**
 * Database access for recorded meetings.
 *
 * Split from convex/meetings.ts for the same reason agentData.ts is split from
 * agent.ts: that file carries `"use node"`, and a Node-runtime module may
 * export only actions. An action cannot touch the database, so it reads and
 * writes through here.
 */

import { v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";

/** Opened when the audio arrives, before a byte is transcribed. */
export const open = internalMutation({
  args: {
    meetingId: v.string(),
    clientKey: v.string(),
    title: v.string(),
    startedTs: v.number(),
    durationSec: v.number(),
    tracks: v.optional(v.array(v.string())),
    state: v.union(
      v.literal("recording"),
      v.literal("uploaded"),
      v.literal("transcribing"),
      v.literal("filed"),
      v.literal("refused"),
      v.literal("failed"),
    ),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const existing = await ctx.db
      .query("meetings")
      .withIndex("by_meeting", (q) => q.eq("meetingId", a.meetingId))
      .unique();
    if (existing) return existing._id;
    return await ctx.db.insert("meetings", { ...a, updatedTs: Date.now() });
  },
});

export const update = internalMutation({
  args: {
    meetingId: v.string(),
    state: v.optional(
      v.union(
        v.literal("recording"),
        v.literal("uploaded"),
        v.literal("transcribing"),
        v.literal("filed"),
        v.literal("refused"),
        v.literal("failed"),
      ),
    ),
    turns: v.optional(v.number()),
    summary: v.optional(v.string()),
    reason: v.optional(v.string()),
    emptyTracks: v.optional(v.array(v.string())),
    endedTs: v.optional(v.number()),
  },
  handler: async (ctx, { meetingId, ...patch }) => {
    const row = await ctx.db
      .query("meetings")
      .withIndex("by_meeting", (q) => q.eq("meetingId", meetingId))
      .unique();
    if (!row) return null;
    await ctx.db.patch(row._id, { ...patch, updatedTs: Date.now() });
    return row._id;
  },
});

/**
 * Recent meetings, newest first, for the recorder page.
 *
 * Capped rather than paged: this is a working list, not an archive, and a page
 * that grows without bound is one nobody scrolls to the end of.
 */
export const recent = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const rows = await ctx.db.query("meetings").withIndex("by_started").order("desc").take(limit ?? 20);
    return rows.map((m) => ({
      id: m._id,
      meetingId: m.meetingId,
      clientKey: m.clientKey,
      title: m.title,
      startedTs: m.startedTs,
      durationSec: m.durationSec,
      turns: m.turns ?? 0,
      summary: m.summary ?? null,
      sentTs: m.sentTs ?? null,
      emptyTracks: m.emptyTracks ?? [],
      state: m.state,
      reason: m.reason ?? null,
    }));
  },
});

/**
 * Mark a summary as sent.
 *
 * Called after the advisor has approved and the outbox has taken the message —
 * never before. Nothing in this file sends anything; it records that a human
 * did.
 */
export const markSummarySent = mutation({
  args: { meetingId: v.string() },
  handler: async (ctx, { meetingId }) => {
    const row = await ctx.db
      .query("meetings")
      .withIndex("by_meeting", (q) => q.eq("meetingId", meetingId))
      .unique();
    if (!row) return null;
    await ctx.db.patch(row._id, { sentTs: Date.now(), updatedTs: Date.now() });
    return row._id;
  },
});
