/**
 * The consent ledger for recorded calls.
 *
 * Recording a two-party call is a consent question before it is an engineering
 * one, so this file exists before the feature that needs it. Three rules shape
 * everything below:
 *
 *   1. **Append, never overwrite.** A grant is a row. A revocation is a
 *      `revokedTs` written onto that row, not a delete. A consent that vanished
 *      cannot be told apart from one that never existed, and that difference is
 *      the entire value of an audit trail.
 *
 *   2. **The server decides, not the page.** `isGranted` is what
 *      `POST /call/audio` re-checks (convex/http.ts). A UI-only gate is a
 *      courtesy, not a consent ledger: anything holding the ingest token could
 *      otherwise upload audio for a client who never agreed.
 *
 *   3. **Revoking removes the speech.** Withdrawn consent that leaves the
 *      transcript sitting in the thread is not a withdrawal. `revoke` deletes
 *      this client's `via:"spoken"` rows and re-runs the analysis pass, because
 *      notes and ideas are replaced wholesale by `agentData.recordAnalysis`
 *      (:190-211) — which is what actually takes a call-derived fact off the
 *      Key information panel.
 *
 * Keyed by `clientKey` ("A", "D") rather than by `Id<"clients">` on purpose:
 * the key is the stable, human-readable identity that every citation already
 * carries, and a consent record that outlives a re-pick is the useful one.
 */

import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { api, internal } from "./_generated/api";

const method = v.union(v.literal("spoken-on-call"), v.literal("written"));

/**
 * Deleting a client's call speech is an unbounded amount of work and mutations
 * get one second of user code (convex/ingest.ts:4-9), so `revoke` sweeps in
 * bounded passes that re-schedule themselves. Smaller than ingest's 200: each
 * step here is a delete rather than an insert, but the scan that finds them
 * walks every message in the thread, not just the spoken ones.
 */
const PURGE_SCAN = 400;
const PURGE_DELETE = 100;

/**
 * Record that this client agreed to be recorded.
 *
 * Idempotent in the way that matters: granting twice while a grant already
 * stands is a no-op rather than a second row, so the ledger reads as a history
 * of *decisions* and not of button presses. Granting after a revocation does
 * open a new row — that is a new decision, and collapsing the two would erase
 * the fact that consent was once withdrawn.
 */
export const grant = mutation({
  args: { clientKey: v.string(), method, cite: v.optional(v.string()) },
  handler: async (ctx, { clientKey, method: how, cite }) => {
    const rows = await ctx.db
      .query("callConsent")
      .withIndex("by_client", (q) => q.eq("clientKey", clientKey))
      .collect();

    const standing = rows.find((r) => r.revokedTs === undefined);
    if (standing) return { granted: true, created: false, id: standing._id };

    const id = await ctx.db.insert("callConsent", {
      clientKey,
      method: how,
      ...(cite === undefined ? {} : { cite }),
      grantedTs: Date.now(),
      // No accounts in this product yet; the advisor is the only actor who can
      // reach a mutation at all. Stored as a string rather than left out so the
      // day a second seat exists is a value change, not a schema migration.
      takenBy: "advisor",
    });
    return { granted: true, created: true, id };
  },
});

/**
 * Withdraw consent, and take the speech with it.
 *
 * Tombstones every standing grant, then hands off to a self-rescheduling sweep.
 * The sweep is scheduled rather than inlined because a long call can be
 * hundreds of turns and this mutation has one second; scheduling also means the
 * tombstone is durable the instant this returns, even if the purge needs three
 * more passes to finish. The order is deliberate — consent is revoked first, so
 * there is no window in which the audio path still sees a grant.
 */
export const revoke = mutation({
  args: { clientKey: v.string() },
  handler: async (ctx, { clientKey }) => {
    const now = Date.now();
    const rows = await ctx.db
      .query("callConsent")
      .withIndex("by_client", (q) => q.eq("clientKey", clientKey))
      .collect();

    let tombstoned = 0;
    for (const r of rows) {
      if (r.revokedTs !== undefined) continue;
      await ctx.db.patch(r._id, { revokedTs: now });
      tombstoned++;
    }

    await ctx.scheduler.runAfter(0, internal.consent.purgeSpoken, { clientKey, removed: 0 });
    return { revoked: tombstoned };
  },
});

/**
 * One bounded pass of "remove this client's recorded speech", re-scheduling
 * itself until the thread is clean and then re-running the analysis.
 *
 * Note what is NOT done here: the client's `seq` counter is left alone. The
 * externalIds these rows held are burned, not recycled — ingest.ts:11-16 is
 * explicit that a reused id would make the same citation key answer to two
 * different messages across time. A gap in the sequence is the correct scar.
 */
export const purgeSpoken = internalMutation({
  args: { clientKey: v.string(), removed: v.number() },
  handler: async (ctx, { clientKey, removed }) => {
    const client = await ctx.db
      .query("clients")
      .withIndex("by_key", (q) => q.eq("key", clientKey))
      .unique();
    if (!client) return { removed, done: true };

    const scanned = await ctx.db
      .query("messages")
      .withIndex("by_client_ts", (q) => q.eq("clientId", client._id))
      .take(PURGE_SCAN);

    let deleted = 0;
    for (const m of scanned) {
      if (m.via !== "spoken") continue;
      if (deleted >= PURGE_DELETE) break;
      await ctx.db.delete(m._id);
      deleted++;
    }

    /* Another pass is worth scheduling only if this one was capped. A pass that
       deleted fewer than its ceiling saw the whole of the first PURGE_SCAN
       messages; a pass that hit the ceiling may have left more behind it, and a
       thread longer than PURGE_SCAN needs the scan to start again from the
       front now that these rows are gone. */
    if (deleted >= PURGE_DELETE) {
      await ctx.scheduler.runAfter(0, internal.consent.purgeSpoken, {
        clientKey,
        removed: removed + deleted,
      });
      return { removed: removed + deleted, done: false };
    }

    /* The thread is clean; now make the *derived* record follow it. Ideas and
       notes are deleted and rewritten wholesale by recordAnalysis, so a fresh
       pass is what removes a Key information row that quoted the call. `force`
       skips the debounce — a revocation is exactly the case where "analysed
       recently" is the wrong answer. */
    await ctx.scheduler.runAfter(0, api.agent.analyze, { key: clientKey, force: true });
    return { removed: removed + deleted, done: true };
  },
});

/**
 * Consent state for the clients the dashboard is showing.
 *
 * Returns a row per client whether or not consent was ever asked for, because
 * "not granted" is the answer the UI most needs and an absent row is easy to
 * misread as "still loading". Pass `keys` to scope it; omit them for the book.
 */
export const forClients = query({
  args: { keys: v.optional(v.array(v.string())) },
  handler: async (ctx, { keys }) => {
    const wanted = keys ?? (await ctx.db.query("clients").collect()).map((c) => c.key);

    const out: Array<{
      clientKey: string;
      granted: boolean;
      grantedTs: number | null;
      method: "spoken-on-call" | "written" | null;
      revokedTs: number | null;
    }> = [];

    for (const clientKey of wanted) {
      const rows = await ctx.db
        .query("callConsent")
        .withIndex("by_client", (q) => q.eq("clientKey", clientKey))
        .collect();

      const standing = rows.find((r) => r.revokedTs === undefined);
      if (standing) {
        out.push({
          clientKey,
          granted: true,
          grantedTs: standing.grantedTs,
          method: standing.method,
          revokedTs: null,
        });
        continue;
      }

      // No standing grant. Surface the most recent *revoked* one anyway: a
      // client who withdrew consent reads differently from one never asked,
      // and the panel should be able to say which.
      const last = rows.sort((a, b) => b.grantedTs - a.grantedTs)[0];
      out.push({
        clientKey,
        granted: false,
        grantedTs: last?.grantedTs ?? null,
        method: last?.method ?? null,
        revokedTs: last?.revokedTs ?? null,
      });
    }

    return out;
  },
});

/**
 * The server-side re-check, called by `POST /call/audio` before a single byte
 * of audio is stored.
 *
 * `CALL_CONSENT_REQUIRED=0` exists for a demo on a machine talking to itself
 * and is reported back rather than hidden, so the caller can write the bypass
 * into the `callSessions` row and the UI can say so on screen. A silent bypass
 * would turn the one check this feature cannot do without into a flag nobody
 * remembers is off.
 */
export const isGranted = internalQuery({
  args: { clientKey: v.string() },
  handler: async (ctx, { clientKey }) => {
    const rows = await ctx.db
      .query("callConsent")
      .withIndex("by_client", (q) => q.eq("clientKey", clientKey))
      .collect();
    const standing = rows.find((r) => r.revokedTs === undefined);

    const required = (process.env["CALL_CONSENT_REQUIRED"] ?? "1") !== "0";
    const bypassed = !required && standing === undefined;

    return {
      granted: standing !== undefined || bypassed,
      bypassed,
      method: standing?.method ?? null,
      grantedTs: standing?.grantedTs ?? null,
    };
  },
});
