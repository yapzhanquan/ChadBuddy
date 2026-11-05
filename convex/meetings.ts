"use node";

/**
 * A recorded meeting, turned into thread rows and a summary, then thrown away.
 *
 * The sibling of convex/calltalk.ts, and deliberately a separate file. A call
 * is a Telegram call captured inside the tgweb window by hooking WebRTC; a
 * meeting is whatever happens in front of the advisor's laptop — a room, a
 * Zoom, a Teams bridge — captured by ChadBuddy's own page with getUserMedia
 * and getDisplayMedia. They share transcription and filing and nothing else,
 * and pretending otherwise would put two capture models in one file.
 *
 * ── two tracks again, for the same reason ─────────────────────────────────
 * The microphone and the system-audio share arrive as separate streams, so
 * which side said a sentence is a fact about which file it came out of rather
 * than a cluster a diarization model assigned a confidence to. A mixed track
 * that misattributes one sentence produces a perfectly-quoted, perfectly
 * verbatim citation that puts the client's words in the adviser's mouth, and
 * the gate in convex/verbatim.ts cannot catch it — the quote is real.
 *
 * ── what this deletes ─────────────────────────────────────────────────────
 * Both blobs, in a `finally`, on every path including the failures.
 */

import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

/* `process` would be shadowed by an export of that name, as it is in
   calltalk.ts. Read the environment off globalThis so the two files cannot
   drift into different habits. */
const env = globalThis.process.env;

const API_KEY = env["SPEECH_API_KEY"] ?? env["OPENAI_API_KEY"] ?? "";
const BASE_URL = (
  env["SPEECH_BASE_URL"] ??
  env["AGENT_BASE_URL"] ??
  "https://api.openai.com/v1"
).replace(/\/+$/, "");
const MODEL = env["CALL_TRANSCRIBE_MODEL"] ?? "gpt-transcribe";
const CHAT_MODEL = env["AGENT_MODEL"] ?? "gpt-5.6-terra";

/** Turns per mutation — well under convex/ingest.ts's BATCH_LIMIT of 200,
 *  because each turn costs a dedupe read plus an insert. */
const FILE_CHUNK = 100;

type Track = "mic" | "room";

interface Segment {
  startMs: number;
  endMs: number;
  text: string;
}

interface Turn {
  speaker: Track;
  startMs: number;
  text: string;
}

interface Verbose {
  text?: string;
  segments?: Array<{ start?: number; end?: number; text?: string }>;
}

/**
 * One track to segments, with absolute times.
 *
 * Asks for timestamps and accepts being told no — measured, not assumed:
 * `whisper-1` supports `verbose_json` with segment granularity and is not
 * available on every OpenAI project, and `gpt-transcribe`, which is, answers
 * that format with "not compatible with model gpt-transcribe-api-ev3". When
 * timestamps are refused the honest output is one turn per track anchored at
 * that track's own t0 — the words are real and the fine timing is not
 * knowable, so it is left coarse rather than fabricated to look precise.
 */
async function transcribe(blob: Blob, t0: number, label: Track): Promise<Segment[]> {
  const bytes = await blob.arrayBuffer();

  const post = async (format: "verbose_json" | "json"): Promise<Response> => {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "audio/webm" }), `${label}.webm`);
    form.append("model", MODEL);
    form.append("response_format", format);
    if (format === "verbose_json") form.append("timestamp_granularities[]", "segment");
    return fetch(`${BASE_URL}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}` },
      body: form,
    });
  };

  let res = await post("verbose_json");
  if (!res.ok) {
    const why = (await res.text()).slice(0, 300);
    if (!(res.status === 400 && why.includes("response_format"))) {
      throw new Error(`transcription (${label}) ${res.status}: ${why}`);
    }
    res = await post("json");
    if (!res.ok) {
      throw new Error(`transcription (${label}) ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
  }

  const body = (await res.json()) as Verbose;
  const segments = body.segments ?? [];
  const whole = (body.text ?? "").trim();

  if (segments.length === 0) {
    return whole === "" ? [] : [{ startMs: t0, endMs: t0 + 1000, text: whole }];
  }

  const out: Segment[] = [];
  for (const s of segments) {
    const text = (s.text ?? "").trim();
    if (text === "") continue;
    const start = typeof s.start === "number" ? s.start : 0;
    const end = typeof s.end === "number" ? s.end : start;
    out.push({ startMs: t0 + start * 1000, endMs: t0 + end * 1000, text });
  }
  return out;
}

/** Runs of the same speaker become one turn. One filed row per turn, never per
 *  STT segment: convex/agent.ts renders every message in the window into the
 *  prompt, so per-segment rows would inflate every future pass permanently. */
function toTurns(segments: Array<Segment & { speaker: Track }>): Turn[] {
  const sorted = [...segments].sort((a, b) => a.startMs - b.startMs);
  const turns: Turn[] = [];
  for (const s of sorted) {
    const last = turns[turns.length - 1];
    if (last && last.speaker === s.speaker && s.startMs - last.startMs < 120_000) {
      last.text = `${last.text} ${s.text}`.trim();
      continue;
    }
    turns.push({ speaker: s.speaker, startMs: s.startMs, text: s.text });
  }
  return turns;
}

/**
 * The summary, shaped the way a meeting-notes tool shapes one.
 *
 * Headed sections and tight bullets rather than prose, because the thing an
 * adviser does with this is scan it before the next conversation — paragraphs
 * are for reading once and notes are for reading again.
 *
 * The one rule that is not stylistic: every factual bullet must carry the
 * externalId of a turn it came from. The gate in convex/verbatim.ts cannot run
 * over free prose, so the citation is what keeps this summary the same kind of
 * object as everything else on screen — traceable to something somebody
 * actually said, rather than a fluent paragraph nobody can check.
 */
const SUMMARY_SYSTEM = `You write meeting notes for a financial adviser, to be read again later rather than once.

Return these sections, omitting any that has nothing real in it:

TL;DR — two sentences at most. What this meeting was and what changed.
Discussion — the topics covered, one tight bullet each.
Decisions — what was actually decided. Only things decided IN this meeting.
Action items — who does what, and by when if a date was said. Name the owner.
Follow-ups — questions raised and left open.

Rules:
- Bullets, not paragraphs. No greeting, no sign-off, no filler.
- Every factual bullet ends with the message id it came from, like [M-012].
- Never state a figure, date or commitment that is not in the transcript.
- If something was ambiguous, say so plainly rather than resolving it.
- Do not invent an action item because a meeting "should" have one.`;

export const process = internalAction({
  args: {
    meetingId: v.string(),
    clientKey: v.string(),
    title: v.string(),
    startedTs: v.number(),
    durationSec: v.number(),
    micId: v.optional(v.id("_storage")),
    roomId: v.optional(v.id("_storage")),
    micT0: v.number(),
    roomT0: v.number(),
    /** What the adviser typed while it was running. The skeleton the write-up
     *  fills in — absent when they typed nothing, which is also fine. */
    notes: v.optional(v.string()),
  },
  handler: async (ctx, a): Promise<{ ok: boolean; note: string }> => {
    const mark = async (
      state: "transcribing" | "filed" | "failed",
      extra: Record<string, unknown> = {},
    ): Promise<void> => {
      await ctx.runMutation(internal.meetingData.update, {
        meetingId: a.meetingId,
        state,
        ...extra,
      });
    };

    const fail = async (reason: string, emptyTracks?: string[]): Promise<{ ok: boolean; note: string }> => {
      await mark("failed", { reason, ...(emptyTracks ? { emptyTracks } : {}) });
      return { ok: false, note: reason };
    };

    try {
      await mark("transcribing");

      const client = await ctx.runQuery(internal.ingest.clientByKey, { key: a.clientKey });
      if (!client) return await fail(`no client with key ${a.clientKey}`);
      // As calltalk.ts: with no key, the audio must not leave for a request
      // that can only be refused. The finally below still deletes it.
      if (API_KEY === "") return await fail("no SPEECH_API_KEY or OPENAI_API_KEY set");

      const mic = a.micId ? await ctx.storage.get(a.micId) : null;
      const room = a.roomId ? await ctx.storage.get(a.roomId) : null;

      const micSegs = mic ? await transcribe(mic, a.micT0, "mic") : [];
      const roomSegs = room ? await transcribe(room, a.roomT0, "room") : [];

      /* One empty track is a flaw worth naming and not worth discarding a
         meeting over — what this exists to capture is what the CLIENT said,
         and half a conversation containing all of it beats nothing. Both
         empty means the capture broke, and that is a failure. */
      const emptyTracks: string[] = [];
      if (micSegs.length === 0) emptyTracks.push("mic");
      if (roomSegs.length === 0) emptyTracks.push("room");
      if (emptyTracks.length === 2) {
        return await fail("no audio transcribed on either track", emptyTracks);
      }

      const merged = [
        ...micSegs.map((s) => ({ ...s, speaker: "mic" as Track })),
        ...roomSegs.map((s) => ({ ...s, speaker: "room" as Track })),
      ];
      const turns = toTurns(merged);
      if (turns.length === 0) return await fail("nothing was said");

      /* The microphone is the adviser; the shared system audio is everyone
         else. That mapping is the whole reason two tracks are recorded, and it
         is structural — no model is asked to guess it. */
      const rows = turns.map((t, i) => ({
        sourceId: `meet:${a.meetingId}:${String(i).padStart(4, "0")}`,
        ts: t.startMs,
        text: t.text,
        sender: (t.speaker === "mic" ? "advisor" : "client") as "advisor" | "client",
      }));

      let inserted = 0;
      const ids: string[] = [];
      for (let i = 0; i < rows.length; i += FILE_CHUNK) {
        const r = (await ctx.runMutation(internal.ingest.ingestCallTurns, {
          clientId: client.clientId as Id<"clients">,
          turns: rows.slice(i, i + FILE_CHUNK),
        })) as { inserted: number; externalIds?: string[] };
        inserted += r.inserted;
        if (r.externalIds) ids.push(...r.externalIds);
      }

      /* The summary is written from the filed rows, with their ids attached, so
         the model is quoting things that exist rather than things it remembers
         saying. */
      const transcript = turns
        .map((t, i) => `[${ids[i] ?? `#${i}`}] ${t.speaker === "mic" ? "Adviser" : client.name}: ${t.text}`)
        .join("\n");

      let summary = "";
      try {
        const res = await fetch(`${BASE_URL}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: CHAT_MODEL,
            messages: [
              { role: "system", content: SUMMARY_SYSTEM },
              {
                role: "user",
                content:
                  `Meeting: ${a.title}
With: ${client.name}

` +
                  (a.notes && a.notes.trim() !== ""
                    ? `THE ADVISER'S NOTES (your skeleton — keep these headings):
${a.notes.trim()}

`
                    : `The adviser typed nothing. Build the structure yourself.

`) +
                  `TRANSCRIPT:
${transcript}`,
              },
            ],
          }),
        });
        if (res.ok) {
          const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
          summary = body.choices?.[0]?.message?.content?.trim() ?? "";
        }
      } catch {
        /* The turns are filed and the facts will still be extracted by the
           agent pass. A missing summary is a smaller loss than a failed
           meeting, so it does not take the rest down with it. */
      }

      await mark("filed", {
        turns: inserted,
        ...(summary === "" ? {} : { summary }),
        ...(emptyTracks.length ? { emptyTracks } : {}),
      });

      /* From here the existing pipeline does the rest: the agent reads a
         thread that now contains the meeting and writes Key information,
         gated and cited, exactly as it does for chat. */
      await ctx.runAction(api.agent.analyze, { key: client.key, force: true });

      return { ok: true, note: `filed ${inserted} turns` };
    } catch (e) {
      return await fail(e instanceof Error ? e.message : String(e));
    } finally {
      /* Unconditional. "We do not keep your meeting audio" has to be a claim
         with no code path that contradicts it. */
      if (a.micId) await ctx.storage.delete(a.micId).catch(() => undefined);
      if (a.roomId) await ctx.storage.delete(a.roomId).catch(() => undefined);
    }
  },
});
