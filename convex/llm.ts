/**
 * The one place that talks to the language model: Claude, through the
 * official Anthropic SDK.
 *
 * Every text feature — ideas, notes, ask, briefs, stages, suggestions, email
 * capture, news tagging, voice-note digests, meeting write-ups — goes through
 * here, so the model, the auth and the failure shapes cannot drift between
 * them. Speech-to-text does NOT: Anthropic has no transcription API, so
 * convex/meetings.ts, calltalk.ts and voice.ts still send audio to an
 * OpenAI-compatible endpoint (SPEECH_API_KEY / OPENAI_API_KEY).
 *
 *   bunx convex env set ANTHROPIC_API_KEY <key>
 *   bunx convex env set CLAUDE_MODEL <id>        (optional, default below)
 *
 * Refusals: Claude Opus 5.5 can decline a request on a safety classifier
 * (stop_reason "refusal"). The server-side fallback is on, so a declined
 * request is retried on a fallback model inside the same call; if the whole
 * chain declines, this throws with the category rather than returning an
 * empty answer that would read as "nothing to say".
 */

import Anthropic from "@anthropic-ai/sdk";

export const CLAUDE_MODEL = process.env["CLAUDE_MODEL"] ?? "claude-opus-5-5";

export const NO_KEY = "No ANTHROPIC_API_KEY set for the Convex backend.";

export function hasClaude(): boolean {
  return (process.env["ANTHROPIC_API_KEY"] ?? "") !== "";
}

let client: Anthropic | undefined;
function claude(): Anthropic {
  if (!hasClaude()) throw new Error(NO_KEY);
  return (client ??= new Anthropic());
}

export type Effort = "low" | "medium" | "high";

interface Call {
  system: string;
  user: string;
  /** Opus 5.5 defaults to medium; said explicitly so a model change can't move it. */
  effort?: Effort;
  maxTokens?: number;
  /** A JSON Schema the reply must satisfy. Absent: plain prose. */
  schema?: object;
}

async function run(call: Call): Promise<string> {
  const res = await claude().beta.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: call.maxTokens ?? 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: call.system,
    messages: [{ role: "user", content: call.user }],
    output_config: {
      effort: call.effort ?? "medium",
      ...(call.schema ? { format: { type: "json_schema" as const, schema: call.schema as Record<string, unknown> } } : {}),
    },
  });

  if (res.stop_reason === "refusal") {
    throw new Error(`${res.model} declined this request (${res.stop_details?.category ?? "no category"}).`);
  }
  if (res.stop_reason === "max_tokens") {
    throw new Error(`${res.model} ran out of room before finishing — the answer would be cut off.`);
  }
  return res.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
    .trim();
}

/** A reply that satisfies `schema`, parsed. */
export async function structured<T>(system: string, user: string, schema: object, effort?: Effort): Promise<T> {
  const raw = await run({ system, user, schema, ...(effort ? { effort } : {}) });
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${CLAUDE_MODEL} returned non-JSON despite a schema: ${raw.slice(0, 200)}`);
  }
}

/** Plain prose. Empty string if the model had nothing to say. */
export async function prose(system: string, user: string, opts: { effort?: Effort; maxTokens?: number } = {}): Promise<string> {
  return await run({ system, user, ...opts });
}
