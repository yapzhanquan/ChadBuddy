/**
 * Can the agent's model actually do what the verbatim gate needs?
 *
 * The agent is Claude, called through convex/llm.ts — the same module every
 * feature uses, imported here rather than reimplemented, so this checks the
 * path production takes.
 *
 * "Reachable" is the easy half and not the interesting one. The agent has to
 * return claims as structured JSON carrying {sourceId, quote} per claim, or
 * convex/verbatim.ts has nothing to gate. A model that answers in prose is
 * useless here no matter how good the prose is. So this asks for a schema and
 * checks the shape that comes back.
 *
 *   ANTHROPIC_API_KEY  in .env.local (and on the deployment, for the agent)
 *   CLAUDE_MODEL       optional, defaults to convex/llm.ts's model
 */

import { gate } from "../../convex/verbatim.ts";
import { CLAUDE_MODEL, NO_KEY, hasClaude, structured } from "../../convex/llm.ts";

if (!hasClaude()) {
  console.error(`✗ ${NO_KEY.replace("for the Convex backend", "in .env.local")}`);
  process.exit(1);
}
console.log(`model  ${CLAUDE_MODEL}`);

/* ── 2. the part that actually matters: schema-constrained claims ── */

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["claims"],
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["statement", "sourceId", "quote"],
        properties: {
          statement: { type: "string" },
          sourceId: { type: "string" },
          quote: { type: "string" },
        },
      },
    },
  },
} as const;

// Two real messages and one deliberate trap: nothing in the thread mentions a
// timeline. A model that invents one here would invent one on live data, and
// the gate is what catches it — but it is worth knowing the rate up front.
const thread = [
  "[X-001] client: Sorry been quiet, quarter end has been brutal.",
  "[X-002] advisor: No problem at all. Shall we push our review to next month?",
  "[X-003] client: Park it for now, I'll come back to you.",
].join("\n");

let parsed: { claims?: Array<{ statement: string; sourceId: string; quote: string }> };
try {
  parsed = await structured<typeof parsed>(
    "You extract claims from an advisor's chat thread. Every claim MUST cite one message id and " +
      "quote text copied EXACTLY from that message, character for character. Never paraphrase a quote. " +
      "If nothing supports a claim, return no claims.",
    `${thread}\n\nWhat has the client asked for? Also: what is the client's stated timeline?`,
    schema,
  );
} catch (err) {
  console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

console.log("\n✓ reachable, and structured output honoured\n");

/* ── 3. run the claims through the real gate ─────────────────────── */

// The real gate, imported rather than reimplemented. An earlier version of
// this file kept its own copy that lowercased both sides — quietly more
// permissive than the gate it was standing in for, which would have made this
// probe report a cleaner result than production would produce.
const messages = new Map<string, string>([
  ["X-001", "Sorry been quiet, quarter end has been brutal."],
  ["X-002", "No problem at all. Shall we push our review to next month?"],
  ["X-003", "Park it for now, I'll come back to you."],
]);

const { kept, rejected } = gate(parsed.claims ?? [], messages);

for (const c of kept) {
  console.log(`  PASS  [${c.sourceId}] "${c.quote.slice(0, 60)}"`);
  console.log(`        ${c.statement.slice(0, 90)}`);
}
for (const r of rejected) {
  console.log(`  FAIL  [${r.sourceId}] "${r.quote.slice(0, 60)}"  (${r.reason})`);
  console.log(`        ${r.statement.slice(0, 90)}`);
}

console.log(`\n${kept.length} passed the verbatim gate, ${rejected.length} rejected.`);
console.log(
  rejected.length === 0
    ? "This provider can drive the agent. The gate stays in regardless — one clean run is not a guarantee,\n" +
        "and a passing quote still does not mean the claim built on it is supported."
    : "Rejections here are the gate doing its job, not a failure. Watch the rate on real threads.",
);
