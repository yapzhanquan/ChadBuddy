/**
 * An empty thread must not take the page down with it.
 *
 * A chat joins the book the moment it is picked, and that can happen before a
 * single message has been read — the bridge reports those as "0 messages read".
 * `build()` in src/derive.ts reads `messages[0]` and `messages[length - 1]` for
 * the first and last contact dates, so one of those threads threw
 * "undefined is not an object (evaluating 'm.at')" inside `rebuild()`.
 *
 * That throw was the expensive part. `rebuild()` runs inside the live Convex
 * subscription and inside the minute ticker, in both cases immediately before
 * `onRender()` — so the exception ate every repaint. The app did not show a
 * broken client; it stopped updating at all, and the only visible symptom was
 * a page that would not respond.
 *
 * These tests pin both halves: it must not throw, and the thread must not be
 * quietly dropped either — an unscored client is counted and stated, because
 * the alternative is a book whose client count silently disagrees with the
 * number of chats being tracked.
 */

import { expect, test, describe } from "bun:test";
import { rebuild, clients, totals } from "../src/derive.ts";
import type { SeedThread } from "../data/types.ts";

const withMessages = (key: string, name: string): SeedThread =>
  ({
    key,
    clientName: name,
    handle: "+60 12-000 0000",
    messages: [
      {
        externalId: `${key}-001`,
        from: "client",
        at: "2026-10-01T02:00:00.000Z",
        text: "Is the global fund still where we left it?",
      },
    ],
  }) as unknown as SeedThread;

const empty = (key: string, name: string): SeedThread =>
  ({ key, clientName: name, handle: "+60 12-000 0001", messages: [] }) as unknown as SeedThread;

describe("a tracked thread with no messages", () => {
  test("does not throw when the book is rebuilt", () => {
    expect(() => rebuild([withMessages("A", "Has Messages"), empty("J", "Sports Planet Subang")])).not.toThrow();
  });

  test("is left out of the book rather than scored on invented dates", () => {
    rebuild([withMessages("A", "Has Messages"), empty("J", "Sports Planet Subang")]);
    expect(clients.map((c) => c.key)).toEqual(["A"]);
    expect(totals.clients).toBe(1);
  });

  test("is counted, so the discrepancy is accountable", () => {
    rebuild([withMessages("A", "Has Messages"), empty("J", "Sports Planet Subang")]);
    expect(totals.unmeasured).toBe(1);
  });

  test("leaves the count at zero when every thread has messages", () => {
    rebuild([withMessages("A", "Has Messages"), withMessages("B", "Also Has Messages")]);
    expect(totals.unmeasured).toBe(0);
    expect(clients.map((c) => c.key)).toEqual(["A", "B"]);
  });

  test("a book of nothing but empty threads renders as empty, not as healthy", () => {
    rebuild([empty("J", "One"), empty("K", "Two")]);
    expect(clients).toEqual([]);
    expect(totals.clients).toBe(0);
    expect(totals.unmeasured).toBe(2);
  });
});
