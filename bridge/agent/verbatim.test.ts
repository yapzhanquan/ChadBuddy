/**
 * The gate is the only thing standing between a language model and the app's
 * central claim — that everything on screen traces to something a human
 * actually wrote. It gets tested properly.
 *
 *   bun test bridge/agent/verbatim.test.ts
 *
 * The cases below are the ways a model actually fails, not invented edge
 * cases: it paraphrases while sounding verbatim, it changes capitalisation, it
 * cites a plausible id that doesn't exist, it quotes across a line break, it
 * merges two messages into one quote.
 */

import { describe, expect, test } from "bun:test";

import { flatten, gate, gateNotes, isVerbatim, type Claim } from "../../convex/verbatim.ts";

const A1 = "Sorry been quiet, quarter end has been brutal.";
const A2 = "Park it for now,\nI'll come back to you.";
const A3 = "No.";

const messages = new Map<string, string>([
  ["A-001", A1],
  ["A-002", A2],
  ["A-003", A3],
]);

const claim = (sourceId: string, quote: string): Claim => ({ statement: "s", sourceId, quote });

describe("flatten", () => {
  test("collapses runs of whitespace and trims", () => {
    expect(flatten("  a \n\t b  ")).toBe("a b");
  });
});

describe("isVerbatim", () => {
  test("accepts an exact substring", () => {
    expect(isVerbatim(A1, "quarter end has been brutal")).toBe(true);
  });

  test("accepts the whole message", () => {
    expect(isVerbatim(A1, A1)).toBe(true);
  });

  test("accepts a quote spanning a line break, since a break is not a different quote", () => {
    expect(isVerbatim(A2, "Park it for now, I'll come back to you.")).toBe(true);
  });

  test("accepts a very short but genuine reply", () => {
    expect(isVerbatim(A3, "No.")).toBe(true);
  });

  // The failure that matters: fluent, close, and not what was said.
  test("rejects a paraphrase", () => {
    expect(isVerbatim(A1, "quarter end has been rough")).toBe(false);
  });

  test("rejects a case change — the original gate is case-sensitive", () => {
    expect(isVerbatim(A1, "Quarter End Has Been Brutal")).toBe(false);
  });

  test("rejects a word silently dropped from the middle", () => {
    expect(isVerbatim(A1, "quarter end has brutal")).toBe(false);
  });

  test("rejects an empty quote, which bare includes() would accept", () => {
    expect(isVerbatim(A1, "")).toBe(false);
    expect(isVerbatim(A1, "   \n  ")).toBe(false);
  });

  test("rejects a quote stitched from two different messages", () => {
    expect(isVerbatim(A1, "quarter end has been brutal. Park it for now")).toBe(false);
  });
});

describe("gate", () => {
  test("keeps well-cited claims and rejects the rest, without dropping either", () => {
    const claims = [
      claim("A-001", "quarter end has been brutal"),
      claim("A-002", "Park it for now"),
      claim("A-001", "quarter end has been rough"),
      claim("A-404", "anything at all"),
      claim("A-003", ""),
    ];

    const { kept, rejected } = gate(claims, messages);

    expect(kept).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    expect(kept.length + rejected.length).toBe(claims.length);
  });

  test("labels why each claim failed, so the rate is diagnosable", () => {
    const { rejected } = gate(
      [
        claim("A-404", "anything"),
        claim("A-001", "a paraphrase of sorts"),
        claim("A-001", ""),
      ],
      messages,
    );

    expect(rejected.map((r) => r.reason)).toEqual([
      "no-such-message",
      "quote-not-verbatim",
      "quote-not-verbatim",
    ]);
  });

  test("a missing message is rejected as firmly as a misquote", () => {
    const { kept } = gate([claim("A-404", "quarter end has been brutal")], messages);
    expect(kept).toHaveLength(0);
  });

  test("empty input is not an error", () => {
    expect(gate([], messages)).toEqual({ kept: [], rejected: [] });
  });
});

/**
 * The documented limitation, asserted rather than described.
 *
 * This claim is false — nothing in A-002 states a timeline — but its quote is
 * real and exact, so the gate passes it. If this test ever starts failing, the
 * gate has grown semantic judgement it was never designed to have, and the
 * comments promising otherwise need rewriting.
 */
describe("known limitation", () => {
  test("a real quote supporting an unsupported claim still passes", () => {
    const unsupported: Claim = {
      statement: "The client's stated timeline is indefinite.",
      sourceId: "A-002",
      quote: "Park it for now",
    };
    expect(gate([unsupported], messages).kept).toHaveLength(1);
  });
});

/**
 * The notes gate, and the bug it was written for.
 *
 * Live in the database, for client I: the note "Daughter starts secondary
 * school in January." cited I-019 — a message the ADVISOR wrote, beginning
 * "Thanks for explaining. With your daughter starting secondary school in
 * January…". Hansen never said it. The quote was real and exact, so `gate`
 * passed it, correctly: `gate` proves a quote is real and says nothing about
 * who said it.
 *
 * These cases use that exact pair of messages rather than invented ones,
 * because the failure was not hypothetical and the regression test should look
 * like the thing that happened.
 */
describe("gateNotes", () => {
  const I19 =
    "Thanks for explaining. With your daughter starting secondary school in January, I understand that keeping this money safe until then is the priority.";
  const I26 = "I'm going back on 19th September. I want to exchange some Japanese yen.";

  /** The whole thread, as ideas see it. */
  const all = new Map<string, string>([
    ["I-019", I19],
    ["I-026", I26],
  ]);
  /** The client's half, as notes see it. */
  const fromClient = new Map<string, string>([["I-026", I26]]);

  const note = (sourceId: string, quote: string): Claim => ({
    statement: "n",
    sourceId,
    quote,
  });

  test("a note quoting the advisor is rejected, verbatim or not", () => {
    const { kept, rejected } = gateNotes(
      [note("I-019", "your daughter starting secondary school in January")],
      all,
      fromClient,
    );
    expect(kept).toHaveLength(0);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBe("not-the-client");
  });

  /* The distinction the reason literal exists to preserve. "no-such-message"
     would say the model invented a citation; it did not. It quoted a real
     message belonging to the wrong person, which is a different regression
     with a different fix, and collapsing the two would hide it. */
  test("wrong mouth is reported as wrong mouth, not as a missing message", () => {
    const { rejected } = gateNotes([note("I-019", "nowhere in this message")], all, fromClient);
    expect(rejected[0]!.reason).toBe("not-the-client");
  });

  test("a note quoting the client survives", () => {
    const { kept, rejected } = gateNotes(
      [note("I-026", "I want to exchange some Japanese yen")],
      all,
      fromClient,
    );
    expect(kept).toHaveLength(1);
    expect(rejected).toHaveLength(0);
  });

  test("an id in no half of the thread is still a missing message", () => {
    const { rejected } = gateNotes([note("I-404", "anything")], all, fromClient);
    expect(rejected[0]!.reason).toBe("no-such-message");
  });

  test("a misquoted client message is still a misquote", () => {
    const { rejected } = gateNotes([note("I-026", "I want to exchange some Korean won")], all, fromClient);
    expect(rejected[0]!.reason).toBe("quote-not-verbatim");
  });

  /* The asymmetry, asserted. Every note either survives or is counted; none is
     dropped on the floor. `rejected` is the rate the product's honesty is read
     from, and a failure mode filtered out upstream of it is one that has been
     hidden rather than fixed. */
  test("nothing is dropped silently — every note is kept or counted", () => {
    const notes = [
      note("I-019", "your daughter starting secondary school in January"),
      note("I-026", "I want to exchange some Japanese yen"),
      note("I-404", "anything"),
      note("I-026", "paraphrased entirely"),
    ];
    const { kept, rejected } = gateNotes(notes, all, fromClient);
    expect(kept.length + rejected.length).toBe(notes.length);
  });
});
