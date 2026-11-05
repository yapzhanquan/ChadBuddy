"use node";

/**
 * Two tracks of a recorded call, turned into thread rows and then thrown away.
 *
 * `convex/voice.ts:14-17` says this system deliberately does not listen to
 * calls, and for the *bridge* that is still true and permanent: a GramJS MTProto
 * session sees call signalling and never a sample of audio. But the call does
 * not happen in the bridge. It happens in a WebView2 window this app builds
 * itself, where the audio is decrypted at the endpoint by design and the local
 * and remote streams are two separate objects. Recording them is what any call
 * recorder does; the real constraint is the other person's consent, which is
 * why `convex/consent.ts` is checked twice before anything reaches here.
 *
 * ── why two transcriptions instead of one ─────────────────────────────────
 * Each track is transcribed on its own, so which speaker said a sentence is a
 * fact about which file it came out of rather than a cluster a diarization
 * model assigned a confidence to. That matters more than accuracy: a mixed
 * track that misattributes one sentence produces a perfectly-quoted, perfectly
 * verbatim citation that puts the client's words in the advisor's mouth, and
 * the gate in convex/verbatim.ts cannot catch it — the quote is real. The only
 * defence is never to have guessed.
 *
 * ── what this deletes ─────────────────────────────────────────────────────
 * Both blobs, in a `finally`, on every path including the failures. "We do not
 * keep your call audio" is a claim that has to be demonstrable, and the way to
 * demonstrate it is that there is no code path that keeps it.
 */

import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

/* `process` is the name this module exports its action under, and that const
   shadows Node's `process` global for the whole module scope — `process.env`
   anywhere below would be a use-before-declaration error, not a lookup. The
   name is fixed by the caller (`internal.calltalk.process` in http.ts), so the
   environment is read off globalThis instead. */
const env = globalThis.process.env;

const API_KEY = env["SPEECH_API_KEY"] ?? env["OPENAI_API_KEY"] ?? "";
const BASE_URL = (env["SPEECH_BASE_URL"] ?? env["AGENT_BASE_URL"] ?? "https://api.openai.com/v1").replace(/\/+$/, "");

/* whisper-1 was the default here and is NOT available on every OpenAI
   project — including the one this was built against, where it 404s. The
   models that do exist there answer plain `json` only, which transcribe()
   now handles. Set CALL_TRANSCRIBE_MODEL to whisper-1 where it IS available:
   it is the only one of these that returns segment timestamps. */
const MODEL = env["CALL_TRANSCRIBE_MODEL"] ?? "gpt-transcribe";

/**
 * Turns per mutation. Smaller than ingest's BATCH_LIMIT of 200
 * (convex/ingest.ts:26) for the same reason that limit exists — a mutation gets
 * one second of user code — with extra margin because each turn here costs a
 * dedupe read plus an insert and call turns are long rows.
 */
const FILE_CHUNK = 100;

/** Above this token overlap, an advisor turn sitting on top of a client turn is
 *  the client's voice coming back through the advisor's microphone. */
const ECHO_JACCARD = 0.8;

type Track = "advisor" | "client";

interface Segment {
  /** Absolute wall clock, epoch ms: the track's t0 plus the segment offset. */
  startMs: number;
  endMs: number;
  text: string;
  /** True when the model gave no timestamps and this is a whole-track turn.
   *  The words are exact; only the timing inside the track is unknown. */
  coarse?: boolean;
}

interface Turn {
  speaker: Track;
  startMs: number;
  endMs: number;
  text: string;
}

interface Verbose {
  text?: string;
  segments?: Array<{ start?: number; end?: number; text?: string }>;
}

/**
 * One track to segments, with absolute times.
 *
 * The fetch shape is copied from convex/voice.ts:77-88 so both transcription
 * paths fail the same way and drift is visible. The two additions are the ones
 * this feature cannot work without: `verbose_json` and segment granularity.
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

  /* Ask for timestamps; accept being told no.
     ── measured, not assumed ──────────────────────────────────────────────
     `whisper-1` supports verbose_json with segment granularity and was this
     file's default. It is not available on every OpenAI project — it was not
     available on the one this was built against — and `gpt-transcribe`, which
     was, answers verbose_json with
        "response_format 'verbose_json' is not compatible with model
         'gpt-transcribe-api-ev3'. Use 'json' or 'text' instead."
     So the model that exists and the format this wanted do not intersect, and
     an earlier version of this function simply threw on every real call. */
  let res = await post("verbose_json");
  let coarse = false;
  if (!res.ok) {
    const why = (await res.text()).slice(0, 300);
    const rejectedFormat = res.status === 400 && why.includes("response_format");
    if (!rejectedFormat) {
      throw new Error(`transcription (${label}) ${res.status}: ${why}`);
    }
    coarse = true;
    res = await post("json");
    if (!res.ok) {
      throw new Error(`transcription (${label}) ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
  }

  const body = (await res.json()) as Verbose;
  const segments = body.segments ?? [];
  const whole = (body.text ?? "").trim();

  /* Without segments the only honest output is ONE turn per track, anchored at
     that track's own t0 and running to the end of what it recorded.
     Deliberately not split into sentences with invented offsets: the words are
     real and the fine timing is not knowable, so the timing is left coarse
     rather than fabricated to look like a transcript.
     What survives is the part this feature exists for — which side said what.
     That is structural here, because the two speakers were recorded on
     separate tracks, and it does not depend on the model at all. */
  if (segments.length === 0) {
    if (whole === "") return [];
    return [{ startMs: t0, endMs: t0 + Math.max(1000, blob.size / 3), text: whole, coarse: true }];
  }

  const out: Segment[] = [];
  for (const s of segments) {
    const text = (s.text ?? "").trim();
    if (text === "") continue;
    const start = typeof s.start === "number" ? s.start : 0;
    const end = typeof s.end === "number" ? s.end : start;
    // Absolute time of a segment = this track's own t0 + its offset. The two
    // recorders did not start together, so t0 is per track and not per call.
    out.push({ startMs: t0 + start * 1000, endMs: t0 + end * 1000, text, coarse });
  }
  return out;
}

/**
 * Segments to turns.
 *
 * One filed row per *turn*, never per STT segment, and this is a cost decision
 * as much as a readability one. convex/agent.ts:242 renders every message in
 * the window into the prompt — `[id] sender: text`, one line each — so a call
 * broken into three hundred four-second segments adds three hundred lines to
 * every analysis prompt for that client, on every pass, for the next 120 days.
 * The crons re-run analysis every 15 minutes. Grouping consecutive segments
 * from the same speaker turns that into a dozen rows saying the same thing.
 *
 * `gapMs` closes the case where one speaker pauses mid-sentence: two segments
 * from the same track separated by a breath are one turn, not two. A long
 * silence is a genuine break and starts a new one.
 */
function toTurns(sorted: Array<Segment & { speaker: Track }>, gapMs = 2_000): Turn[] {
  const turns: Turn[] = [];
  for (const s of sorted) {
    const last = turns[turns.length - 1];
    if (last && last.speaker === s.speaker && s.startMs - last.endMs <= gapMs) {
      last.text = `${last.text} ${s.text}`.replace(/\s+/g, " ").trim();
      last.endMs = Math.max(last.endMs, s.endMs);
      continue;
    }
    turns.push({ speaker: s.speaker, startMs: s.startMs, endMs: s.endMs, text: s.text });
  }
  return turns;
}

const tokens = (s: string): Set<string> =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => w !== ""),
  );

function jaccard(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const t of x) if (y.has(t)) shared++;
  return shared / (x.size + y.size - shared);
}

const overlaps = (a: Turn, b: Turn): boolean => a.startMs < b.endMs && b.startMs < a.endMs;

/**
 * Drop advisor turns that are really the client, echoed.
 *
 * If Telegram asked for `echoCancellation: false` — real clients do, when they
 * run AEC on the encoded path — and the advisor is on speakers rather than
 * headphones, the advisor's microphone picks up the client's voice out of the
 * room and the advisor track transcribes it as the advisor speaking. The result
 * is a message row asserting the advisor said something the client said, with a
 * real timestamp and a quotable text. Every gate in this system passes it,
 * because nothing about it is fabricated except the attribution — the one thing
 * no check here looks at.
 *
 * So it is caught structurally: an advisor turn that overlaps a client turn in
 * time *and* repeats its words is echo and is discarded. Only the advisor side
 * is filtered. The client track is the remote WebRTC stream and cannot contain
 * the advisor's room, so a symmetric filter would only ever throw away real
 * speech. Dropping a genuine advisor turn that happened to agree verbatim with
 * the client over the same two seconds is the acceptable error here; filing a
 * fabricated attribution is not.
 */
function dropEcho(turns: readonly Turn[]): { kept: Turn[]; dropped: number } {
  const client = turns.filter((t) => t.speaker === "client");
  const kept: Turn[] = [];
  let dropped = 0;

  for (const t of turns) {
    if (t.speaker === "advisor") {
      const echo = client.some((c) => overlaps(t, c) && jaccard(t.text, c.text) > ECHO_JACCARD);
      if (echo) {
        dropped++;
        continue;
      }
    }
    kept.push(t);
  }
  return { kept, dropped };
}

export const process = internalAction({
  args: {
    callId: v.string(),
    clientKey: v.string(),
    advisorAudio: v.id("_storage"),
    clientAudio: v.id("_storage"),
    advisorT0: v.number(),
    clientT0: v.number(),
  },
  handler: async (ctx, a): Promise<{ ok: boolean; turns: number; note: string }> => {
    const fail = async (reason: string, emptyTracks?: string[]) => {
      await ctx.runMutation(internal.ingest.updateCallSession, {
        callId: a.callId,
        state: "failed",
        reason: reason.slice(0, 300),
        ...(emptyTracks === undefined ? {} : { emptyTracks }),
      });
      return { ok: false, turns: 0, note: reason };
    };

    try {
      if (API_KEY === "") return await fail("no SPEECH_API_KEY or OPENAI_API_KEY set");

      const client = await ctx.runQuery(internal.ingest.clientByKey, { key: a.clientKey });
      if (!client) return await fail(`no tracked client with key ${a.clientKey}`);

      await ctx.runMutation(internal.ingest.updateCallSession, {
        callId: a.callId,
        state: "transcribing",
      });

      const [advisorBlob, clientBlob] = await Promise.all([
        ctx.storage.get(a.advisorAudio),
        ctx.storage.get(a.clientAudio),
      ]);
      if (!advisorBlob || !clientBlob) {
        return await fail("stored call audio is gone before it was transcribed");
      }

      const [advisorSegs, clientSegs] = await Promise.all([
        transcribe(advisorBlob, a.advisorT0, "advisor"),
        transcribe(clientBlob, a.clientT0, "client"),
      ]);

      /* A track that produced nothing is a broken capture hook, not a quiet
         participant, and it is the failure mode this feature is most likely to
         hit — the recorder is attached to a Telegram bundle nobody here
         controls. Recording it as a failure with the track named is the whole
         difference between "the hook broke" and a transcript that appears to
         show one person talking to themselves for twenty minutes. */
      const emptyTracks: string[] = [];
      if (advisorSegs.length === 0) emptyTracks.push("advisor");
      if (clientSegs.length === 0) emptyTracks.push("client");

      /* BOTH empty is a failure — there is nothing to file and the hook is
         broken. ONE empty is a flaw worth recording and not worth discarding
         the call over.
         Measured: a real call transcribed the client's side perfectly and the
         advisor's not at all, and an earlier version threw the whole thing
         away. That is the wrong trade. What this feature exists to capture is
         what the CLIENT said — the facts, the constraints, the life events —
         and half a conversation containing all of them beats nothing.
         The empty side is named on the session row either way, so a half
         recording is visible as a half recording and never mistaken for a
         client who said nothing. */
      if (emptyTracks.length === 2) {
        return await fail("no audio transcribed on either track", emptyTracks);
      }
      if (emptyTracks.length === 1) {
        console.warn(
          `[calltalk] only the ${emptyTracks[0] === "advisor" ? "client" : "advisor"} track carried audio; filing it anyway`,
        );
      }

      // Merge-sort the two tracks into one wall-clock timeline, then collapse
      // runs of the same speaker into turns before anything is written.
      const merged = [
        ...advisorSegs.map((s) => ({ ...s, speaker: "advisor" as Track })),
        ...clientSegs.map((s) => ({ ...s, speaker: "client" as Track })),
      ].sort((x, y) => x.startMs - y.startMs || (x.speaker === "client" ? -1 : 1));

      const { kept, dropped } = dropEcho(toTurns(merged));
      if (kept.length === 0) return await fail("every turn was filtered out as echo");

      /* sourceId is derived from the call and the turn's position, not from a
         timestamp or a random id, so a retried `process` run for the same call
         hits the `by_client_source` dedupe instead of filing the conversation
         twice. */
      const rows = kept.map((t, i) => ({
        sourceId: `call:${a.callId}:${String(i).padStart(4, "0")}`,
        ts: Math.round(t.startMs),
        text: t.text,
        sender: t.speaker,
      }));

      let inserted = 0;
      for (let i = 0; i < rows.length; i += FILE_CHUNK) {
        const r = await ctx.runMutation(internal.ingest.ingestCallTurns, {
          clientId: client.clientId as Id<"clients">,
          turns: rows.slice(i, i + FILE_CHUNK),
        });
        inserted += r.inserted;
      }

      await ctx.runMutation(internal.ingest.updateCallSession, {
        callId: a.callId,
        state: "filed",
        turns: inserted,
        ...(dropped > 0 ? { reason: `${dropped} advisor turn(s) dropped as echo` } : {}),
      });

      /* The whole point of filing turns as messages: from here the existing
         pipeline does the rest. `analyze` is a PUBLIC action taking the client
         `key` as a string, not an internal one taking a clientId
         (convex/agent.ts:358) — `internal.agent.analyze` does not exist and
         would not compile. `force` skips the debounce, because a call that just
         ended is precisely when "analysed recently" is the wrong answer. */
      await ctx.runAction(api.agent.analyze, { key: client.key, force: true });

      /* Run it again if the first pass wrote nothing.
         The model is not deterministic about notes — the same thread, the same
         code, returned three and then none — and the moment that variance is
         least acceptable is here: the advisor has just hung up and is looking
         at Key information expecting what was said to appear. A pass that
         happens to return nothing is not evidence the call contained nothing.
         One retry, and only when the panel would otherwise be empty, so a
         client whose notes are already on file costs nothing extra. */
      const after = await ctx.runQuery(internal.agentData.noteCount, {
        clientId: client.clientId,
      });
      if (after === 0) {
        await ctx.runAction(api.agent.analyze, { key: client.key, force: true });
      }

      return { ok: true, turns: inserted, note: `filed ${inserted} turns, dropped ${dropped}` };
    } catch (e) {
      return await fail(e instanceof Error ? e.message : String(e));
    } finally {
      /* Unconditional, and the reason it is in a `finally` rather than at the
         end of the happy path: a failed transcription is exactly the case where
         audio would otherwise sit in storage indefinitely with nothing left
         pointing at it. The envelope row in `callSessions` is what survives a
         call; the sound never does. */
      await ctx.storage.delete(a.advisorAudio).catch(() => {});
      await ctx.storage.delete(a.clientAudio).catch(() => {});
    }
  },
});
