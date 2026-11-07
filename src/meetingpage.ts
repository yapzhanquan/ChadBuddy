/**
 * The meeting workspace — what the calls tab became.
 *
 * Modelled on how a meeting-notes tool is actually used, which is three
 * different screens wearing one page. Before a meeting you want to walk in
 * knowing things. During it you want to type badly and not think about the
 * tool. Afterwards you want the tidy version, the actions, and to be done.
 * The page switches between those on its own rather than making the advisor
 * pick a mode.
 *
 * ── the one borrowed idea worth naming ─────────────────────────────────────
 * "My notes" and "Enhanced" are two views of the same meeting. The advisor
 * types fragments while half-listening; the model later rewrites THOSE NOTES
 * using the transcript as context, rather than summarising the transcript and
 * ignoring what the human thought was important. The rough version is kept and
 * switchable, because the enhanced one is a reading of it and a reading can be
 * wrong.
 *
 * ── where this is not a copy ───────────────────────────────────────────────
 * The brief. A general meeting tool can tell you who is attending and what you
 * said last time. This one knows what the client holds, what it is worth, what
 * they told you on a call three weeks ago and which of those facts a market
 * story has just made urgent — because the rest of ChadBuddy already computed
 * all of it. That is the reason this lives here instead of beside the product
 * it borrows its shape from.
 */

import type { ClientKey } from "../data/types.ts";
import { agenda } from "./agenda.ts";
import type { AgendaSlot } from "./agenda.ts";
import { clients } from "./derive.ts";
import { liveNotes } from "./live.ts";
import { keyPointsFor } from "./emotions.ts";
import { hasConsent } from "./callconsent.ts";
import { captureRoom, elapsedText, meeting } from "./meetingrec.ts";

export interface MeetingRow {
  meetingId: string;
  clientKey: string;
  title: string;
  startedTs: number;
  durationSec: number;
  turns: number;
  summary: string | null;
  sentTs: number | null;
  emptyTracks: string[];
  state: string;
  reason: string | null;
}

/* ── the live store, same idiom as proposals.ts ───────────────────────── */

export let meetingRows: MeetingRow[] = [];

export function setMeetings(next: MeetingRow[]): void {
  meetingRows = next.slice().sort((a, b) => b.startedTs - a.startedTs);
}

/** The advisor's own rough notes, per meeting, kept locally while they type.
 *  Not sent anywhere until the meeting is filed — a half-written thought is
 *  not a record of anything. */
const scratch = new Map<string, string>();

export function myNotes(id: string): string {
  return scratch.get(id) ?? "";
}
export function setMyNotes(id: string, text: string): void {
  scratch.set(id, text);
}

/** Which view the advisor last chose, per meeting. */
const view = new Map<string, "mine" | "enhanced">();
export function noteView(id: string): "mine" | "enhanced" {
  return view.get(id) ?? "enhanced";
}
export function setNoteView(id: string, v: "mine" | "enhanced"): void {
  view.set(id, v);
}

/* ── helpers ──────────────────────────────────────────────────────────── */

const e = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const when = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "Asia/Kuala_Lumpur",
});

function nameOf(key: string): string {
  return clients.find((c) => c.key === key)?.name ?? key.toUpperCase();
}

function mins(sec: number): string {
  const m = Math.round(sec / 60);
  return m < 1 ? "<1 min" : `${m} min`;
}

/** Today's meetings that are with a client and have not finished. */
function upcoming(): AgendaSlot[] {
  return agenda.filter((s) => !s.past && s.withClient !== undefined && s.kind === "meeting");
}

/**
 * The brief.
 *
 * Everything already known about this person, arranged as the three questions
 * actually asked on the way into a room: who are they, what did we last say,
 * and what is live right now. Each line is something another part of ChadBuddy
 * measured or gated — nothing here is written for the brief.
 */
function brief(key: ClientKey): string {
  const c = clients.find((x) => x.key === key);
  if (!c) return "";
  const notes = liveNotes(key) ?? [];
  const points = keyPointsFor(key);

  const facts = c.facts
    .slice(0, 4)
    .map((f) => `<div class="brow"><span class="bk">${e(f.k)}</span><span class="bv">${e(f.v)}</span></div>`)
    .join("");

  const said = notes.length
    ? notes
        .slice(0, 5)
        .map(
          (n) =>
            `<li>${e(n.text)} <button class="cite" data-act="cite" data-client="${key}" data-id="${e(n.cite)}">${e(n.cite)} →</button></li>`,
        )
        .join("")
    : points.length
      ? points.slice(0, 5).map((p) => `<li>${e(p.point)}</li>`).join("")
      : `<li class="dim">Nothing noted yet — the agent reads a thread once it has a few messages.</li>`;

  return `
    <div class="tile mbrief">
      <div class="thead"><span class="lbl">your brief</span><span class="lbl dim">${e(c.name)}</span></div>
      <div class="bfacts">${facts}</div>
      <div class="lbl sub">what they have told you</div>
      <ul class="blist">${said}</ul>
    </div>`;
}

/**
 * The consent question, asked on this page.
 *
 * One sentence to say out loud and two answers. "Not now" still starts the
 * meeting — unrecorded — because the advisor was about to have it either way
 * and refusing to open the page would be answering a different question.
 */
function consentCard(key: string, title: string): string {
  return `
    <div class="tile mconsent">
      <div class="lbl sub">before recording ${e(nameOf(key))}</div>
      <p class="msay">“I take notes with an assistant — it records our meetings so I don't miss
         anything. Is that alright?”</p>
      <div class="mcacts">
        <button class="btn acc" data-act="meet-consent-yes" data-client="${key}" data-title="${e(title)}">
          They agreed — start recording
        </button>
        <button class="btn sm" data-act="meet-consent-no" data-client="${key}" data-title="${e(title)}">
          Start without recording
        </button>
        <button class="btn sm" data-act="meet-consent-cancel">Cancel</button>
      </div>
      <p class="mt dim">Asked once per client and remembered. Recording is refused server-side
         without it, so this is the gate rather than a formality.</p>
    </div>`;
}

/* ── the three states ─────────────────────────────────────────────────── */

/** Nothing recording: what is coming up, and what has already been captured. */
function idleView(): string {
  const next = upcoming();
  const cards = next.length
    ? next
        .map((s) => {
          const key = s.withClient as ClientKey;
          const armed = hasConsent(key);
          return `
          <div class="tile mcard">
            <div class="mcrow">
              <span class="mclock">${e(s.clock)}</span>
              <span class="mctitle">${e(s.title)}</span>
              <span class="lbl dim">${e(nameOf(key))}</span>
            </div>
            <div class="mcacts">
              <button class="btn sm ${armed ? "acc" : ""}" data-act="meet-start"
                      data-client="${key}" data-title="${e(s.title)}">
                ${armed ? "● Record this meeting" : "Ask about recording first"}
              </button>
            </div>
          </div>`;
        })
        .join("")
    : `<p class="qfoot">No client meetings left today. Start one anyway below — it will ask who it is with.</p>`;

  const past = meetingRows.length
    ? meetingRows
        .slice(0, 8)
        .map((m) => {
          const bad = m.state === "failed" || m.state === "refused";
          return `
          <button class="tile mpast${bad ? " bad" : ""}" data-act="meet-open" data-meeting="${e(m.meetingId)}">
            <span class="mpwhen">${e(when.format(m.startedTs))}</span>
            <span class="mptitle">${e(m.title)}</span>
            <span class="lbl dim">${e(nameOf(m.clientKey))} · ${e(mins(m.durationSec))}${m.turns ? ` · ${m.turns} turns` : ""}</span>
            ${bad ? `<span class="lbl bad">${e(m.reason ?? m.state)}</span>` : m.sentTs ? `<span class="lbl">summary sent</span>` : ""}
          </button>`;
        })
        .join("")
    : `<p class="qfoot">Nothing recorded yet.</p>`;

  return `
    <div class="mcols">
      <div class="mleft sc">
        <div class="lbl sub">next up</div>
        ${cards}
        <div class="lbl sub">recorded</div>
        ${past}
      </div>
      <div class="mmain sc">
        ${askingConsent ? consentCard(askingConsent, askingTitle) : `
        <div class="tile mempty">
          <span class="hero-h d">Ready when you are</span>
          <p class="mt">ChadBuddy listens through your computer — no bot joins the call, and nobody
             on the other end sees a third participant. It records your microphone and, if you share
             it, the meeting's audio, so both sides can be told apart.</p>
          <p class="mt dim">By default it records your microphone only, which in a room picks up
             everyone and starts with a single click. Nothing records without a consent row for that
             client, and the audio is deleted the moment it has been transcribed.</p>
          <div class="mcacts">
            <button class="btn acc" data-act="meet-adhoc">● Start recording</button>
          </div>
          <label class="mroom">
            <input type="checkbox" data-act="meet-room" ${captureRoom ? "checked" : ""}>
            <span>
              <b>Also capture computer audio</b>
              <i>For Zoom, Teams or Meet, where the other side comes through the speakers.
                 Windows will ask which window to share and you must switch on
                 <b>Share with system audio</b>. Leave this off for a meeting in a room —
                 the microphone already hears everyone, and nothing interrupts you.</i>
            </span>
          </label>
        </div>`}
      </div>
    </div>`;
}

/**
 * Recording.
 *
 * The notes box is the page. Everything else is a thin strip that answers one
 * question — is this on? — because that is the only thing worth confirming
 * mid-sentence, and anything else moving would pull the eye off the person
 * being listened to.
 *
 * Headings are the point. Type a topic, leave it bare, keep listening: the
 * write-up fills your headings in from what was actually said rather than
 * replacing them with its own structure. Write nothing and it builds the
 * structure itself. Both are handled, so there is no wrong way to use it.
 */
function liveView(): string {
  const live = meeting.live!;
  const key = live.clientKey as ClientKey;
  const id = live.meetingId;
  const both = live.tracks.includes("room");

  return `
    <div class="mcols">
      <div class="mleft sc">
        ${pastNotes(key)}
      </div>
      <div class="mmain sc">
        <div class="tile mlive">
          <div class="mstatus">
            <span class="recdot"></span>
            <span class="lbl rec">Recording</span>
            <span class="mtime" data-keep="mclock">${e(elapsedText())}</span>
            <span class="lbl dim">${both ? "you + computer audio" : "your microphone"}</span>
            <button class="btn sm" style="margin-left:auto" data-act="meet-stop">Finish &amp; write up</button>
          </div>
          <div class="mwith">${e(live.title)} · ${e(nameOf(key))}</div>
          <textarea class="mnotes" id="mynotes" data-keep="mynotes" aria-label="Your meeting notes"
                    placeholder="Type topic headings as you go — Fees, Timeline, Kids' school…

Leave them bare. The write-up fills each one in from what was actually said.
Write nothing at all and it builds the structure itself."
          >${e(myNotes(id))}</textarea>
          ${meeting.error ? `<div class="lbl bad">${e(meeting.error)}</div>` : ""}
        </div>
      </div>
    </div>`;
}

/**
 * The only thing on screen beside the notes while a meeting runs.
 *
 * Deliberately not the client page. That page is built for preparing and
 * reviewing and carries first-message dates, channels, phone numbers and a
 * whole thread — none of which anybody reads while a person is talking to
 * them, and all of which competes with the one box that matters.
 *
 * So: what this client has told you, gated and cited, and nothing else. The
 * question actually asked mid-meeting is "did they not already tell me this",
 * and the answer is otherwise three weeks back in a thread nobody can scroll
 * to while holding a conversation.
 */
function pastNotes(key: ClientKey): string {
  const notes = liveNotes(key) ?? [];
  const points = keyPointsFor(key);
  const rows = notes.length
    ? notes.map(
        (n) =>
          `<li>${e(n.text)} <button class="cite" data-act="cite" data-client="${key}" data-id="${e(n.cite)}">${e(n.cite)} →</button></li>`,
      )
    : points.map((p) => `<li>${e(p.point)}</li>`);

  return `
    <div class="tile mbrief">
      <div class="thead">
        <span class="lbl">what ${e(nameOf(key).split(" ")[0] ?? "they")} has told you</span>
      </div>
      ${
        rows.length
          ? `<ul class="blist">${rows.slice(0, 10).join("")}</ul>`
          : `<p class="mt dim">Nothing on file yet. Whatever is said here becomes the first of it.</p>`
      }
    </div>`;
}

/** Finished: the write-up, the actions, and one button that sends it. */
function doneView(m: MeetingRow): string {
  const key = m.clientKey as ClientKey;
  const v = noteView(m.meetingId);
  const mine = myNotes(m.meetingId);

  const body =
    v === "mine"
      ? mine.trim() === ""
        ? `<p class="mt dim">You did not write anything during this one. The enhanced view is built from what was said.</p>`
        : `<pre class="mraw">${e(mine)}</pre>`
      : m.summary
        ? `<div class="mnoteout">${renderSummary(m.summary, key)}</div>`
        : m.state === "filed"
          ? `<p class="mt dim">Transcribed, no write-up came back. The facts still reached Key information.</p>`
          : `<p class="mt dim">${e(m.reason ?? "Still working on it…")}</p>`;

  return `
    <div class="mcols">
      <div class="mleft sc">
        ${brief(key)}
      </div>
      <div class="mmain sc">
        <div class="tile mdone">
          <div class="thead">
            <span class="lbl">${e(m.title)}</span>
            <span class="lbl dim">${e(nameOf(key))} · ${e(mins(m.durationSec))}</span>
            <span class="mtoggle" style="margin-left:auto">
              <button class="tg${v === "mine" ? " on" : ""}" data-act="meet-view" data-meeting="${e(m.meetingId)}" data-view="mine">My notes</button>
              <button class="tg${v === "enhanced" ? " on" : ""}" data-act="meet-view" data-meeting="${e(m.meetingId)}" data-view="enhanced">Enhanced</button>
            </span>
          </div>
          ${m.emptyTracks.length ? `<div class="lbl bad">only ${m.emptyTracks.includes("room") ? "your side" : "the other side"} carried audio — half this meeting was not captured</div>` : ""}
          ${body}
          <div class="mcacts">
            <button class="btn ${m.sentTs ? "" : "acc"}" data-act="meet-send" data-meeting="${e(m.meetingId)}"
                    ${m.summary ? "" : "disabled"}>
              ${m.sentTs ? "Sent ✓" : "Approve &amp; send to client"}
            </button>
            <button class="btn sm" data-act="meet-close">Back</button>
          </div>
        </div>
      </div>
    </div>`;
}

/**
 * The write-up, rendered.
 *
 * The model is asked for headed sections and bullets, and the ids it cites are
 * turned into the same chips the rest of the app uses — so a line in a summary
 * jumps to the sentence it came from exactly like a line in Key information
 * does. A summary nobody can check is a summary nobody should act on.
 */
function renderSummary(text: string, key: ClientKey): string {
  const cite = (s: string): string =>
    s.replace(/\[([A-Z]-\d{3})\]/g, (_m, id: string) =>
      `<button class="cite" data-act="cite" data-client="${key}" data-id="${id}">${id} →</button>`);

  return text
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block.split("\n").filter((l) => l.trim() !== "");
      if (lines.length === 0) return "";
      const head = lines[0] ?? "";
      const isHead = /^(#+\s|\*\*)|^[A-Z][A-Za-z /]+(—|:)?$/.test(head.trim()) && !head.trim().startsWith("-");
      const bullets = lines.filter((l) => /^\s*[-*•]/.test(l));
      const rest = lines.slice(isHead ? 1 : 0).filter((l) => !/^\s*[-*•]/.test(l));
      return `
        ${isHead ? `<div class="lbl sub">${e(head.replace(/^#+\s*|\*\*/g, "").replace(/[:—]\s*$/, ""))}</div>` : ""}
        ${rest.map((r) => `<p class="mt">${cite(e(r))}</p>`).join("")}
        ${bullets.length ? `<ul class="blist">${bullets.map((b) => `<li>${cite(e(b.replace(/^\s*[-*•]\s*/, "")))}</li>`).join("")}</ul>` : ""}`;
    })
    .join("");
}

/* ── the page ─────────────────────────────────────────────────────────── */

/** Which finished meeting is open, if any. Set by the page's click handler. */
/** A client the page is asking about recording, asked HERE rather than by
 *  throwing the advisor onto another page. Diverting mid-click loses the
 *  meeting they were starting, which is the one thing they were doing. */
export let askingConsent: string | null = null;
export let askingTitle = "Meeting";
export function setAskingConsent(key: string | null, title = "Meeting"): void {
  askingConsent = key;
  askingTitle = title;
}

export let openMeeting: string | null = null;
export function setOpenMeeting(id: string | null): void {
  openMeeting = id;
}

export function meetingPage(): string {
  const head = meeting.live
    ? `recording · ${nameOf(meeting.live.clientKey)}`
    : meeting.uploading
      ? "writing up the last one…"
      : `${meetingRows.length} recorded · ${upcoming().length} coming up today`;

  const body = meeting.live
    ? liveView()
    : (() => {
        const open = openMeeting ? meetingRows.find((m) => m.meetingId === openMeeting) : null;
        return open ? doneView(open) : idleView();
      })();

  return `
    <div class="page">
      <div class="qhead">
        <span class="hero-h d">Meetings</span>
        <span class="mt">${e(head)}</span>
      </div>
      ${body}
    </div>`;
}
