/**
 * The two things Google needs to reach.
 *
 * ── /google/callback ─────────────────────────────────────────────────
 * Where the consent screen sends the user back. It lands here rather than in
 * the app on purpose: the authorization code is exchanged for tokens on the
 * server, so the refresh token — which is a permanent key to the advisor's
 * calendar — is written to the database without ever existing in a page
 * anybody can open devtools on.
 *
 * ── /google/push ─────────────────────────────────────────────────────
 * Google's change notification. It carries no event data at all, only "the
 * calendar you are watching changed" — which is exactly enough, because the
 * response is to run the incremental sync that would have run anyway. The
 * webhook is a latency improvement over the cron, not a separate path, and
 * that is what makes a missed push survivable.
 *
 * ── why the token check is not optional ──────────────────────────────
 * The push URL is public and unauthenticated by construction; Google will not
 * send credentials. The channel token is the only thing distinguishing a real
 * notification from anyone who guesses the URL, and without it a stranger can
 * make this deployment call Google in a loop.
 */

import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api, internal } from "./_generated/api";

const http = httpRouter();

const page = (title: string, body: string, ok: boolean) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>
  body{margin:0;height:100vh;display:grid;place-items:center;background:#232136;
       color:#e0def4;font:15px/1.6 ui-sans-serif,system-ui,sans-serif}
  div{text-align:center;max-width:34ch}
  h1{margin:0 0 .4em;font-size:17px;font-weight:600;color:${ok ? "#9ccfd8" : "#eb6f92"}}
  p{margin:0;color:#908caa}
</style>
<div><h1>${title}</h1><p>${body}</p></div>`,
    { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } },
  );

http.route({
  path: "/google/callback",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    const state = url.searchParams.get("state");

    // The user pressed Cancel, or Google refused. Not an error worth a stack
    // trace — say so plainly and let them close the tab.
    if (error) return page("Not connected", `Google returned: ${error}`, false);
    if (!code) return page("Not connected", "Google sent no authorization code.", false);

    // Anyone can hit this URL with a code of their own. The state value is what
    // ties this callback to a consent flow this deployment actually started.
    const expected = process.env["CALENDAR_STATE_SECRET"] ?? "";
    if (expected && state !== expected) {
      return page("Not connected", "That sign-in did not start here.", false);
    }

    try {
      await ctx.runAction(internal.calendar.exchange, { code });
      // First sync immediately, so the dashboard has a day before the advisor
      // has finished switching windows back to it.
      await ctx.runAction(api.calendar.pull, {});
      await ctx.runAction(api.calendar.watch, {});
    } catch (e) {
      return page("Not connected", String(e instanceof Error ? e.message : e), false);
    }

    return page("Calendar connected", "You can close this tab and go back to ChadBuddy.", true);
  }),
});

http.route({
  path: "/google/push",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const token = request.headers.get("x-goog-channel-token");
    const expected = process.env["GOOGLE_PUSH_TOKEN"] ?? "";
    // 200 rather than 401 on a bad token: a non-2xx teaches Google to retry,
    // and retrying a request that will never be accepted is noise on both ends.
    if (expected && token !== expected) return new Response(null, { status: 200 });

    // The handshake Google sends when a channel opens. There is nothing to
    // sync yet, and pulling on it would waste a call on every renewal.
    if (request.headers.get("x-goog-resource-state") === "sync") {
      return new Response(null, { status: 200 });
    }

    // Failing loudly here would make Google retry with backoff, which is the
    // right behaviour: a sync that failed should be attempted again.
    await ctx.runAction(api.calendar.pull, {});
    return new Response(null, { status: 200 });
  }),
});

/**
 * The phone's call log, arriving.
 *
 * A desktop app cannot see missed calls; the phone can, and automation apps
 * (MacroDroid, Tasker) can POST on every call ended or missed. This is the
 * receiver: token-checked, matched to a client by the last eight digits —
 * enough to survive +60 vs 0 prefix differences — and stored either way.
 *
 * The token rule is the same as the Google push route: the URL is public by
 * construction, so the shared secret is the entire difference between the
 * advisor's phone and anyone who guesses the address.
 */
http.route({
  path: "/phone/call",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const token = new URL(request.url).searchParams.get("token") ?? request.headers.get("x-phone-token") ?? "";
    const expected = process.env["PHONE_WEBHOOK_TOKEN"] ?? "";
    if (expected === "" || token !== expected) return new Response("no", { status: 401 });

    let body: { number?: string; direction?: string; durationSec?: number; ts?: number };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return new Response("bad json", { status: 400 });
    }

    const number = String(body.number ?? "").trim();
    const direction =
      body.direction === "outgoing" ? "outgoing" : body.direction === "missed" ? "missed" : "incoming";
    if (number === "") return new Response("no number", { status: 400 });

    await ctx.runMutation(internal.calls.record, {
      number,
      direction,
      durationSec: Math.max(0, Math.round(Number(body.durationSec ?? 0))),
      ts: Number.isFinite(body.ts) ? Number(body.ts) : Date.now(),
    });

    return new Response("ok", { status: 200 });
  }),
});

/**
 * Two recorded call tracks, arriving from the Telegram web view.
 *
 * The call happens in a WebView2 window this app builds itself, so the audio is
 * already decrypted at the endpoint and both directions are separate MediaStream
 * objects. They are POSTed here as two files rather than one mixed track, which
 * is what makes speaker attribution structural instead of a diarization guess.
 *
 * Three rules this route exists to enforce, in order:
 *
 *   1. **The token, same as /phone/call above.** The URL is public by
 *      construction, so the shared secret is the entire difference between this
 *      advisor's laptop and anyone who guesses the address. Empty expected value
 *      fails closed: an unset `CALL_INGEST_TOKEN` must mean "nobody may upload",
 *      never "everybody may".
 *
 *   2. **Consent is re-checked here, server-side.** The page also checks before
 *      it records, and that check is worth nothing on its own — it runs in a
 *      renderer. A refusal is written to `callSessions` rather than dropped,
 *      because "a call was refused for want of consent" is the single most
 *      useful row this feature can leave behind.
 *
 *   3. **Store, do not transcribe.** Two 20-minute tracks are minutes of STT.
 *      An httpAction holding that request open would time out and take the only
 *      copy of the audio with it, since the blobs die with the page. Storing and
 *      handing off to the scheduler makes the upload survivable in one hop.
 *
 * FormData, not a raw Blob: multipart/form-data is a CORS-safelisted content
 * type, so the browser sends it without a preflight. The token rides in the
 * query string for the same reason — a custom header would force one.
 */

/** So the Telegram page can read the response and know the upload landed. */
const CALL_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "https://web.telegram.org",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const callReply = (body: string, status: number) =>
  new Response(body, { status, headers: { ...CALL_CORS, "content-type": "text/plain" } });

http.route({
  path: "/call/audio",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const token = new URL(request.url).searchParams.get("token") ?? request.headers.get("x-call-token") ?? "";
    const expected = process.env["CALL_INGEST_TOKEN"] ?? "";
    if (expected === "" || token !== expected) return callReply("no", 401);

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return callReply("bad multipart", 400);
    }

    const str = (name: string): string => {
      const raw = form.get(name);
      return typeof raw === "string" ? raw.trim() : "";
    };
    const num = (name: string, fallback: number): number => {
      const n = Number(str(name));
      return Number.isFinite(n) ? n : fallback;
    };

    const callId = str("callId");
    const clientKey = str("clientKey");
    if (callId === "" || clientKey === "") return callReply("need callId and clientKey", 400);

    const startedTs = num("startedTs", Date.now());
    const durationSec = Math.max(0, Math.round(num("durationSec", 0)));
    // t0 is each recorder's own first-sample wall clock. The two differ — the
    // remote recorder starts on track.onunmute, which is later — and that
    // difference is exactly what the interleave in calltalk.ts corrects for.
    const advisorT0 = num("advisorT0", startedTs);
    const clientT0 = num("clientT0", startedTs);

    const consent = await ctx.runQuery(internal.consent.isGranted, { clientKey });
    if (!consent.granted) {
      /* Refused before a byte is stored. The row is the point: without it a
         refusal is indistinguishable from a call that never happened, and the
         advisor has no way to see that the feature declined on purpose. */
      await ctx.runMutation(internal.ingest.openCallSession, {
        callId,
        clientKey,
        startedTs,
        durationSec,
        state: "refused",
        reason: "no standing consent for this client",
      });
      return callReply("no consent on file for this client", 403);
    }

    const advisor = form.get("advisor");
    const client = form.get("client");
    if (!(advisor instanceof Blob) || !(client instanceof Blob)) {
      return callReply("need both advisor and client audio parts", 400);
    }

    const advisorAudio = await ctx.storage.store(advisor);
    const clientAudio = await ctx.storage.store(client);

    await ctx.runMutation(internal.ingest.openCallSession, {
      callId,
      clientKey,
      startedTs,
      durationSec,
      state: "received",
      ...(consent.bypassed ? { reason: "CALL_CONSENT_REQUIRED=0 — consent check bypassed" } : {}),
    });

    await ctx.scheduler.runAfter(0, internal.calltalk.process, {
      callId,
      clientKey,
      advisorAudio,
      clientAudio,
      advisorT0,
      clientT0,
    });

    // 202, not 200: the work has been accepted, not done. The page's job ends
    // here, and it can navigate away the moment it reads this.
    return callReply("accepted", 202);
  }),
});

/**
 * The preflight sibling.
 *
 * Sending FormData with the token in the query string should never trigger one,
 * which is the whole reason it is shaped that way — but a browser that decides
 * otherwise (a header added later, a fetch mode change) would otherwise fail the
 * upload with no server-side trace at all. This route costs nothing and removes
 * an entire class of silent loss.
 */
http.route({
  path: "/call/audio",
  method: "OPTIONS",
  handler: httpAction(async () => new Response(null, { status: 204, headers: CALL_CORS })),
});

/**
 * May this call be recorded, and whose call is it?
 *
 * The capture script asks before it starts a recorder, and the answer is the
 * difference between a feature that works and one that only works if the
 * advisor started the call from the right button. The script used to be armed
 * by a marker in the URL, which meant a call answered in the Telegram window
 * itself — or a call that arrived while the window was already open — recorded
 * nothing at all, silently. Now the script arms on every load and asks here.
 *
 * Asking BEFORE recording rather than refusing after the upload is the whole
 * point. The /call/audio route re-checks consent and is the real gate, but by
 * the time it runs the audio has already left the machine. Someone who never
 * agreed to be recorded should not have their voice uploaded and then deleted
 * on principle; they should not have it uploaded.
 *
 * Identified by Telegram peer id, because that is all the page knows about who
 * it is talking to — the citation key is a ChadBuddy invention the renderer has
 * no access to.
 */
http.route({
  path: "/call/consent",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const token = url.searchParams.get("token") ?? "";
    const expected = process.env["CALL_INGEST_TOKEN"] ?? "";
    if (expected === "" || token !== expected) return callReply("no", 401);

    /* The page's best guess, which is often nothing. An incoming call can
       arrive while the Telegram window sits on the chat list, and the hash
       then names nobody at all — the case that made every client-initiated
       call record silence. */
    let peer = (url.searchParams.get("peer") ?? "").trim();

    let client = peer === ""
      ? null
      : await ctx.runQuery(internal.ingest.clientForSource, { sourceId: peer });

    if (!client) {
      /* Ask who is ringing. The bridge writes this row from Telegram's own
         PhoneCallRequested the moment a call comes in, so for exactly the case
         the page cannot answer — someone calling US — the server already knows
         precisely who, and knew before the page did. */
      const ringing = (await ctx.runQuery(api.calls.ringingNow, {})) as Array<{
        sourceId: string;
      }>;
      const caller = ringing[0]?.sourceId ?? "";
      if (caller !== "") {
        peer = caller;
        client = await ctx.runQuery(internal.ingest.clientForSource, { sourceId: caller });
      }
    }

    if (!client) {
      // A stranger, or a chat never promoted to a client. Nothing to consent
      // to and nowhere to file a transcript, so the honest answer is no.
      return new Response(JSON.stringify({ granted: false, reason: "untracked" }), {
        status: 200,
        headers: { ...CALL_CORS, "content-type": "application/json" },
      });
    }

    const consent = await ctx.runQuery(internal.consent.isGranted, { clientKey: client.key });
    return new Response(
      JSON.stringify({
        granted: consent.granted === true,
        clientKey: client.key,
        ...(consent.bypassed === true ? { bypassed: true } : {}),
      }),
      { status: 200, headers: { ...CALL_CORS, "content-type": "application/json" } },
    );
  }),
});

http.route({
  path: "/call/consent",
  method: "OPTIONS",
  handler: httpAction(async () => new Response(null, { status: 204, headers: CALL_CORS })),
});

/**
 * The capture script, saying what it just did.
 *
 * A GET with the line in the query string, so it works under `no-cors` and
 * cannot itself become a reason the recording fails. Fire-and-forget: the
 * script never waits for this and never checks the answer.
 *
 * This exists so "the recording did not happen" can be answered by querying
 * the database instead of asking someone to catch a log line scrolling past.
 */
http.route({
  path: "/call/diag",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    if ((process.env["CALL_INGEST_TOKEN"] ?? "") !== (url.searchParams.get("token") ?? "")) {
      return new Response(null, { status: 204, headers: CALL_CORS });
    }
    const line = (url.searchParams.get("m") ?? "").slice(0, 300);
    if (line !== "") {
      await ctx.runMutation(internal.ingest.captureLog, {
        line,
        peer: url.searchParams.get("peer") ?? "",
      });
    }
    return new Response(null, { status: 204, headers: CALL_CORS });
  }),
});

/**
 * A recorded meeting, arriving.
 *
 * The sibling of /call/audio and the same shape deliberately: token-checked,
 * consent re-checked SERVER-SIDE, both blobs stored, processing scheduled, and
 * a 202 returned at once rather than holding the request open while a model
 * works.
 *
 * Consent is re-checked here even though the page checked it before it started
 * recording, because a gate inside a page the user controls is a button. The
 * same `callConsent` ledger covers both: the client is consenting to being
 * recorded, not to a particular microphone.
 */
http.route({
  path: "/meeting/audio",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const token =
      new URL(request.url).searchParams.get("token") ?? request.headers.get("x-call-token") ?? "";
    const expected = process.env["CALL_INGEST_TOKEN"] ?? "";
    if (expected === "" || token !== expected) return callReply("no", 401);

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return callReply("bad multipart", 400);
    }

    const str = (n: string): string => {
      const raw = form.get(n);
      return typeof raw === "string" ? raw.trim() : "";
    };
    const num = (n: string, fallback: number): number => {
      const v = Number(str(n));
      return Number.isFinite(v) ? v : fallback;
    };

    const meetingId = str("meetingId");
    const clientKey = str("clientKey");
    if (meetingId === "" || clientKey === "") {
      return callReply("need meetingId and clientKey", 400);
    }

    const startedTs = num("startedTs", Date.now());
    const title = str("title") || "Meeting";

    const consent = await ctx.runQuery(internal.consent.isGranted, { clientKey });
    if (consent.granted !== true) {
      /* Refused before a byte is stored, and recorded as refused — without the
         row, a refusal looks identical to a meeting that never happened. */
      await ctx.runMutation(internal.meetingData.open, {
        meetingId,
        clientKey,
        title,
        startedTs,
        durationSec: Math.max(0, Math.round(num("durationSec", 0))),
        state: "refused",
        reason: "no consent on file for this client",
      });
      return callReply("no consent", 403);
    }

    const mic = form.get("mic");
    const room = form.get("room");
    const tracks: string[] = [];
    let micId = undefined as undefined | Awaited<ReturnType<typeof ctx.storage.store>>;
    let roomId = undefined as undefined | Awaited<ReturnType<typeof ctx.storage.store>>;
    if (mic instanceof Blob && mic.size > 1024) {
      micId = await ctx.storage.store(mic);
      tracks.push("mic");
    }
    if (room instanceof Blob && room.size > 1024) {
      roomId = await ctx.storage.store(room);
      tracks.push("room");
    }
    if (tracks.length === 0) return callReply("no audio", 400);

    await ctx.runMutation(internal.meetingData.open, {
      meetingId,
      clientKey,
      title,
      startedTs,
      durationSec: Math.max(0, Math.round(num("durationSec", 0))),
      tracks,
      state: "uploaded",
    });

    await ctx.scheduler.runAfter(0, internal.meetings.process, {
      meetingId,
      clientKey,
      title,
      startedTs,
      durationSec: Math.max(0, Math.round(num("durationSec", 0))),
      ...(micId ? { micId } : {}),
      ...(roomId ? { roomId } : {}),
      micT0: num("micT0", startedTs),
      roomT0: num("roomT0", startedTs),
      ...(str("notes") === "" ? {} : { notes: str("notes") }),
    });

    return callReply("accepted", 202);
  }),
});

http.route({
  path: "/meeting/audio",
  method: "OPTIONS",
  handler: httpAction(async () => new Response(null, { status: 204, headers: CALL_CORS })),
});

export default http;
