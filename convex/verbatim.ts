/**
 * The citation gate.
 *
 * Mirrors `findVerbatim` at src/ledger.ts:50 — that function is the source of
 * truth and this one must not drift from it. It is reimplemented rather than
 * imported because src/ belongs to the frontend work happening in parallel,
 * and a backend that reaches across that boundary makes both jobs harder.
 *
 * The rule, verbatim from the original: whitespace is normalised, because a
 * line break is not a different quote. **Every other character must match,
 * including case.** An earlier version of this check lowercased both sides and
 * was quietly more permissive than the gate it claimed to mirror.
 *
 * ── What this gate does not do ──────────────────────────────────────────────
 *
 * It proves the quote is real. It does NOT prove the quote supports the claim
 * built on top of it. That distinction is not theoretical: asked a question a
 * thread could not answer ("what is the client's stated timeline?" against a
 * thread that states none), a model answered anyway — "the timeline is
 * indefinite" — citing a real, correctly-quoted message that says nothing of
 * the kind. It passed this gate cleanly.
 *
 * So this is a floor, not a guarantee. It makes fabricated *evidence*
 * impossible and leaves fabricated *inference* to be caught by watching the
 * rejection rate and by choosing a model that declines rather than guesses.
 *
 * It also does not know WHO said the thing it verified. A quote from an
 * advisor message is as verbatim as a quote from a client message, and the
 * gate has no way to tell them apart because it is handed text, not authorship.
 * Callers that care about authorship — the notes pass does, ideas deliberately
 * do not — narrow the map they pass in. `gate()` checks what it is given; what
 * it is given is the policy. See `RejectReason`'s `"not-the-client"`.
 */

/**
 * Why a claim did not survive.
 *
 * The first three are properties of the *quote*: the message does not exist,
 * the text does not match, or an idea was left with nothing standing.
 *
 * `"not-the-client"` is different in kind, and it is worth saying why it lives
 * in the same union anyway. It does not mean the quote was fake — it means the
 * quote was real and belonged to the wrong mouth: the agent read a fact about
 * the client off a message the ADVISOR wrote. The gate below cannot see this,
 * and is not being asked to; it proves a quote is real, not who said it. Who
 * said it is decided by the caller, which is the only place that knows what
 * kind of claim is being made. See the notes pass in convex/agent.ts.
 */
export type RejectReason =
  | "no-such-message"
  | "quote-not-verbatim"
  | "no-surviving-cites"
  | "not-the-client";

/** One factual assertion the agent makes, with the evidence it claims for it. */
export interface Claim {
  statement: string;
  /** externalId of the message the quote is supposed to come from. */
  sourceId: string;
  quote: string;
}

export interface RejectedClaim extends Claim {
  reason: RejectReason;
}

export interface GateResult {
  kept: Claim[];
  rejected: RejectedClaim[];
}

/** A line break is not a different quote; nothing else is negotiable. */
export function flatten(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Deliberate divergence from src/ledger.ts:50, and the only one.
 *
 * The original does a bare `includes()`, and `"anything".includes("")` is
 * true — so an empty quote cites any message successfully. Harmless for
 * hand-written seed data, and the single cheapest way for a model to
 * manufacture a citation. Empty quotes are rejected here.
 *
 * Short quotes are still allowed. A three-character reply like "No." is
 * genuine evidence in this domain, and a minimum length would throw it away
 * to catch something the rejection rate will surface anyway.
 */
export function isVerbatim(sourceText: string, quote: string): boolean {
  const q = flatten(quote);
  if (q === "") return false;
  return flatten(sourceText).includes(q);
}

/**
 * Run every claim past the gate.
 *
 * `messages` maps externalId → the message's real text. Claims citing an id
 * that isn't there are rejected as firmly as claims that misquote one: a
 * citation pointing at nothing is not a weaker citation, it is a fabricated one.
 */
export function gate(claims: readonly Claim[], messages: ReadonlyMap<string, string>): GateResult {
  const kept: Claim[] = [];
  const rejected: RejectedClaim[] = [];

  for (const c of claims) {
    const source = messages.get(c.sourceId);
    if (source === undefined) {
      rejected.push({ ...c, reason: "no-such-message" });
      continue;
    }
    if (!isVerbatim(source, c.quote)) {
      rejected.push({ ...c, reason: "quote-not-verbatim" });
      continue;
    }
    kept.push(c);
  }

  return { kept, rejected };
}

/**
 * The gate for notes, which have one rule ideas do not.
 *
 * A `notes` row is "what the agent noticed about the PERSON" (convex/schema.ts)
 * — a fact the client disclosed, stored to be read back to them on the next
 * call as their own. Evidence for that can only be a message the CLIENT sent.
 * `gate()` above cannot enforce this and should not learn how to: it is handed
 * text, not authorship, and ideas need the identical check with the opposite
 * scope ("you promised a fund comparison at D-012" cites the advisor, quite
 * correctly). So the scoping lives here, in a wrapper, and `gate()` stays a
 * function with one job and no modes.
 *
 * `all` is every message in the thread; `fromClient` is the client's half.
 * Passing only `fromClient` to `gate()` would already exclude advisor-sourced
 * notes — but as `"no-such-message"`, which is a lie about what happened. The
 * message exists; the agent read it off the wrong mouth. This is why the extra
 * lookup against `all` comes first.
 *
 * ── The failure this exists for ─────────────────────────────────────────────
 *
 * Live, in the database, for client I: the note "Daughter starts secondary
 * school in January." cited I-019 — an ADVISOR message reading "Thanks for
 * explaining. With your daughter starting secondary school in January…". The
 * quote was real and exact and `gate()` passed it, correctly, because a gate
 * that proves a quote is real proves nothing about who said it. The advisor
 * had restated something back to the client and the agent read the restatement
 * as the disclosure.
 *
 * ── Why this is not symmetric with under-noting ─────────────────────────────
 *
 * Missing a real fact is a conservative error and a visible one: the note is
 * simply absent, and the advisor notices that nothing was noticed. Keeping a
 * fact sourced to the advisor's own mouth is the product telling the advisor
 * something about a person that the person never said — in the one field
 * designed to be repeated back to them. Had the advisor misheard, the note
 * would launder that mistake into a fact with a citation attached to it.
 * Under-noting costs a conversation opener. Over-noting costs the thing the
 * citations exist to buy.
 *
 * ── Precedent ───────────────────────────────────────────────────────────────
 *
 * This is the rule the repo already follows elsewhere. The keypoints/emotions
 * pass (bridge/emotion/extract.py, bridge/README.md "The emotion pass") reads
 * only the client's side of the thread: "Only the client's messages are read…
 * mixing the two would let an exasperated advisor message colour a healthy
 * client's read." Same reasoning, same kind of output. The notes pass was the
 * one that had drifted.
 *
 * ── Rejected, not filtered ──────────────────────────────────────────────────
 *
 * Everything that fails comes back in `rejected`, to be counted in the visible
 * rate. This codebase's claim to trustworthiness is that the ways the model
 * goes wrong are counted in the open, and a failure mode quietly dropped
 * upstream of that rate has been hidden rather than fixed.
 */
export function gateNotes(
  claims: readonly Claim[],
  all: ReadonlyMap<string, string>,
  fromClient: ReadonlyMap<string, string>,
): GateResult {
  const kept: Claim[] = [];
  const rejected: RejectedClaim[] = [];

  for (const c of claims) {
    if (all.has(c.sourceId) && !fromClient.has(c.sourceId)) {
      rejected.push({ ...c, reason: "not-the-client" });
      continue;
    }
    const one = gate([c], fromClient);
    kept.push(...one.kept);
    rejected.push(...one.rejected);
  }

  return { kept, rejected };
}
