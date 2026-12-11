/**
 * Warmline — the island and everything it opens into.
 *
 * One element moves through five states (idle · alert · call · peek · open) and
 * the open state carries four pages. Markup is built as strings and swapped per
 * render, which at this size is faster than any diffing and keeps every screen
 * in one readable place.
 *
 * Every value rendered here comes from src/derive.ts, which computes it from the
 * real seed threads. Nothing on screen is a placeholder number.
 */

import { NOW } from "../data/clock.ts";
import type { ClientKey } from "../data/types.ts";
import { apDone, approvals, ideas, pendingApprovals, toggleApproval } from "./copy.ts";
import type { QueueKind } from "./copy.ts";
import type { ClientView, RecMessage, Tone } from "./derive.ts";
import {
  ADVISOR, INK, MARK, clientById, clients, dateShort, findClient, humanGap,
  stamp, totals,
} from "./derive.ts";
import { openDays } from "./ledger.ts";
import type { LedgerEntry } from "./ledger.ts";
import { buckets, stageOf } from "./book.ts";
import { STAGE_NOTE } from "../data/book.ts";
import type { Stage } from "../data/book.ts";
import { agenda, bigSlots, dayTotals, nextUp, nextUpIndex, slotById, untilText } from "./agenda.ts";
import type { AgendaSlot } from "./agenda.ts";
import { enclavePanel, enclaveView, recheckEnclave, startEnclaveJob, toggleEnclavePanel, watchEnclave } from "./enclave.ts";
import { acceptProposal, askAgent, clientMeta, declineProposal, grantConsent, initLive, isLive, liveConnections, liveHoldings, liveNotes, queueSend, recordHandoff, revokeConsent, sendEmail, sendEmailWithFile, setClientEmail, setClientPhone, uploadFile } from "./live.ts";
import type { ContactLink } from "./live.ts";
import { consentFor, hasConsent } from "./callconsent.ts";
import { meetingPage, setAskingConsent, setMyNotes, setNoteView, setOpenMeeting, meetingRows } from "./meetingpage.ts";
import { markSummarySent, meeting, onMeetingChange, setCaptureRoom, startMeeting, stopMeeting } from "./meetingrec.ts";
import { aiText, initDeskAi } from "./deskAi.ts";
import type { Task, Urgency } from "./tasks.ts";
import { initTasks, taskCreate, taskDone, taskMove, taskRemove, tasks, tasksOn, urgencyOf } from "./tasks.ts";
import { canUndo, initSuggest, reopenSuggestion, resolveSuggestion, runSuggest, suggestions } from "./suggest.ts";
import { afterRender, confirmOn, foldAway, shakeOn, themeFade } from "./feel.ts";
import { initTrail } from "./trail.ts";
import { openProposals, proposalReply, proposalWhen } from "./proposals.ts";
import { autopilotRows } from "./autopilot.ts";
import type { AutoRow } from "./autopilot.ts";
import { digestFor, emotionTone, keyPointsFor, latestEmotion } from "./emotions.ts";
import type { KeyPoint } from "./emotions.ts";
import { connectCalendar } from "./convexCalendar.ts";
import { initScramble } from "./scramble.ts";
import { POINT_GLYPH, POINT_LABEL, notesFor } from "./contact.ts";
import { decisions, inboxTotals } from "./inbox.ts";
import { GATE_REASON, TIER_ACTION } from "./gates.ts";
import { NOTIFY_THRESHOLD_MIN, conflictsFrom, delayText, laterToday, markRunningOver, overrunFor } from "./presence.ts";
import { calendarDay, calendarMonth, calendarSource, calendarWeek, mondayOf, nowMs, refreshCalendar, refreshMonth, refreshWeek } from "./daysource.ts";
import type { CalendarEvent, Importance } from "./calendar.ts";
import { IMPORTANCE } from "./calendar.ts";
import { BIG } from "../data/schedule.ts";
import { type Holding, holdings } from "../data/holdings.ts";
import type { NewsCard } from "./desk.ts";
import { newsBoard } from "./desk.ts";
import { deskView, dismissBrief, snoozeBrief } from "./desk.ts";
import { initDrag } from "./drag.ts";
import { focusWindow, isTauri, openExternal, openLink, openMailDraft, openTelegram, quit, reportHotRect, setContentProtected, watchHotRect } from "./shell.ts";

/* ── tiny helpers ────────────────────────────────────────────────── */

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const e = (s: string): string => s.replace(/[&<>"]/g, (c) => ESC[c]!);

function need<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id) as T | null;
  if (!el) throw new Error(`Missing #${id}`);
  return el;
}

/** Is this specific recommendation's draft currently open for editing? */
const isEditing = (key: ClientKey, rank: string): boolean => state.editing === `${key}:${rank}`;

/* Accent text uses the text-safe accent; fills (markOf) keep the raw one. */
const inkOf = (t: Tone): string => (t === "butter" ? "var(--butter-ink)" : INK[t]);
const markOf = (t: Tone): string => (t === "butter" ? "var(--butter)" : MARK[t]);

/**
 * A status colour at partial strength — a fill behind a chip, a ring, a glow.
 *
 * These used to be written by suffixing two hex digits onto the token — mark
 * followed by "29" — which worked only because custom-property substitution is
 * textual and the tokens happened to be six-digit hex. They are `oklch()` now,
 * and `oklch(...)29` is not a colour, so the alpha has to be applied rather
 * than appended. `oklab` keeps the mix perceptually even across the four hues.
 */
const tint = (colour: string, pct: number): string =>
  `color-mix(in oklab, ${colour} ${pct}%, transparent)`;

/* ── state ───────────────────────────────────────────────────────── */

/**
 * Which calendar view greets the advisor.
 *
 * Decided by a five-advisor council review rather than by taste — the verdict
 * and its reasoning are in the working record. The toggle persists per user,
 * so this only shapes the first opening and anyone who disagrees overrules it
 * once, permanently.
 */
const DEFAULT_CAL_VIEW: "week" | "month" = "week";

type IslandState = "idle" | "alert" | "call" | "peek" | "open";
type Page = "home" | "clients" | "agenda" | "calendar" | "desk" | "assist" | QueueKind;
type Mode = "profile" | "record";
type Filter = "all" | "client" | "flagged";
/** The clients page is a grid of cards until one of them is opened. */
type ClientView2 = "grid" | "detail";

/** One turn in the ask-the-agent box. `sug` indexes into ideas[client]. */
interface AskTurn {
  from: "you" | "agent";
  text: string;
  sug?: number[];
  cites?: string[];
}

interface State {
  st: IslandState;
  page: Page;
  sel: ClientKey;
  filter: Filter;
  /** Message the current citation is pointing at. */
  lit: string | null;
  /** Clients page: the grid of cards, or one client opened. */
  cview: ClientView2;
  /** Clients page: the stage the grid is filtered to. Null shows everyone. */
  stage: Stage | null;
  /** Dashboard tile: index into bigSlots being shown. Null follows nextUp. */
  up: number | null;
  /** Agenda page: which slot's context is open. Defaults to the next one. */
  slot: string | null;
  /** Calendar page: first-of-month being shown. Null follows the clock. */
  month: number | null;
  /** Calendar page: which view is the main one. Persisted per user. */
  calView: "week" | "month";
  /** Calendar page: whether the other view is open as an overlay. */
  calOverlay: boolean;
  /** Calendar page: the single-day page, or null for the main view. */
  calDay: number | null;
  /** Month view: which layers are drawn. A filter hides, it never deletes. */
  calFilters: { meetings: boolean; emails: boolean; outreach: boolean };
  /** Which of the contract's four numbers is opened into its list. */
  contractOpen: "meetings" | "due" | "done" | "overdue" | null;
  /** Day page: which day is shown. Null follows the clock. */
  agendaDay: number | null;
  /** Day page: the task whose detail panel is open. */
  taskSel: string | null;
  /** Clients page: the stage workroom open over the grid, or null. */
  room: { key: ClientKey; stage: Stage } | null;
  /** Desk: the selected news event (id), and the client being written to. */
  newsSel: string | null;
  newsClient: ClientKey | null;
  /** Bumped by Regenerate so the draft cache asks the model afresh. */
  roomNonce: number;
  /** The advisor's in-progress edit of the room draft, surviving re-renders. */
  roomText: string | null;
  /** A file staged onto the room draft, already in Convex storage. */
  roomFile: { fileId: string; fileName: string } | null;
  /** Week view: Monday of the week shown. Null follows the clock. */
  wk: number | null;
  /** Desk: the expanded row, by brief id. Null is everything collapsed. */
  desk: string | null;
  /** Desk: which market hit's draft is open inside an expanded event. */
  deskHit: string | null;
  /** Live text in the chat-history search box. */
  q: string;
  /** Ask-the-agent transcript, per client — switching clients keeps yours. */
  ask: Partial<Record<ClientKey, AskTurn[]>>;
  /** Draft in the ask composer. */
  draft: string;
  /**
   * Which recommendation's draft is open for editing, as "key:rank".
   *
   * The agent writes a message in the advisor's name, and the advisor is the
   * one who has to stand behind it. Editing before sending is the difference
   * between a tool that suggests and a tool that dictates — and what actually
   * goes out is what was approved, not what the model originally wrote.
   */
  editing: string | null;
  /** Reply composer: which channel, and the draft surviving re-renders. */
  replyVia: "tg" | "em" | "wa";
  replyDraft: string;
  /** The edited text, held apart so cancelling restores the agent's original. */
  editText: string;
  /**
   * Which client's recording prompt is open, or null.
   *
   * Held in state rather than dropped into the DOM by hand because every other
   * panel on this screen survives a re-render by being re-rendered, and a
   * subscription can fire mid-sentence. A prompt that vanishes because a
   * message arrived would be a prompt the advisor answers twice.
   */
  consentAsk: ClientKey | null;
  /**
   * A capture the advisor believes is running right now, or null.
   *
   * This exists because Rust cannot tell us. The recorders live inside the
   * tgweb window's renderer, and the blobs only leave it when the recorder
   * stops — so re-navigating that window mid-call destroys the document, and
   * the audio with it, silently. The shell has no way to know a call is in
   * progress; the dashboard is the only place that knows it asked for one.
   *
   * It is INFORMATION, not a gate. An earlier version disabled the Call button
   * while this was set, and every signal that should have cleared it turned
   * out to be unreachable, so one recorded call killed calling until restart.
   * Losing a recording is visible and redoable; a dead Call button is neither.
   * It now clears itself when the call row lands (see onCallEnded in live.ts),
   * on ringEnd for incoming calls, on the manual button, or on a timer — in
   * that order of reliability.
   */
  capture: { key: ClientKey; since: number } | null;
  /**
   * Whether the shell reports the window as hidden from screen capture.
   * Set from Rust's answer, never from the request — see setContentProtected.
   */
  hidden: boolean;
  /** Plan: the day contract (Today) rather than the week or month grid. */
  planToday: boolean;
  /** Clients: which lens narrows the orbit, the search text, the picked dot. */
  lens: "all" | "needs" | "quiet" | "top" | "maturing";
  cq: string;
  pick: ClientKey | null;
  /** Clients: groups opened to show everyone rather than the top three. */
  expand: Record<string, boolean>;
}

const top = clients[0]!;

/**
 * Reply drafts, one per client, kept across a restart.
 *
 * There used to be one draft for the whole app: type to Priya, open Faizal,
 * and the same words sat in his composer one click from going to the wrong
 * person. Each client now has their own, saved as it is typed, so switching
 * clients, closing the island or a crash loses nothing and mixes nothing.
 * Storage can throw (private mode); the drafts then last the session.
 */
const DRAFT_STORE = "cb-drafts-v1";
const drafts: Record<string, string> = ((): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(DRAFT_STORE) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
})();
function saveDraft(key: string, text: string): void {
  if (text.trim() === "") delete drafts[key];
  else drafts[key] = text;
  try {
    localStorage.setItem(DRAFT_STORE, JSON.stringify(drafts));
  } catch {
    /* private mode: the draft lasts the session */
  }
}

const state: State = {
  st: "idle",
  page: "home",
  sel: top.key,
  filter: "all",
  lit: null,
  cview: "grid",
  stage: null,
  up: null,
  slot: null,
  month: null,
  calView: ((): "week" | "month" => {
    try {
      const saved = localStorage.getItem("cb-calview");
      if (saved === "week" || saved === "month") return saved;
    } catch {
      /* private mode: the default stands */
    }
    return DEFAULT_CAL_VIEW;
  })(),
  calOverlay: false,
  calDay: null,
  contractOpen: null,
  room: null,
  newsSel: null,
  newsClient: null,
  roomNonce: 0,
  roomText: null,
  roomFile: null,
  agendaDay: null,
  taskSel: null,
  calFilters: ((): { meetings: boolean; emails: boolean; outreach: boolean } => {
    const all = { meetings: true, emails: true, outreach: true };
    try {
      const saved = localStorage.getItem("cb-calfilters");
      if (saved) return { ...all, ...(JSON.parse(saved) as Partial<typeof all>) };
    } catch {
      /* private mode: everything shows */
    }
    return all;
  })(),
  wk: null,
  desk: null,
  deskHit: null,
  q: "",
  ask: {},
  draft: "",
  editing: null,
  replyVia: "tg",
  replyDraft: "",
  editText: "",
  consentAsk: null,
  capture: null,
  // Off by default: the island should be visible in a screen recording made
  // deliberately, and hidden only when the advisor says so.
  hidden: false,
  planToday: true,
  lens: "all",
  cq: "",
  pick: null,
  expand: {},
};
state.replyDraft = drafts[state.sel] ?? "";

const island = need("island");

/* ── island: compact states ──────────────────────────────────────── */


/* ── the day, as a contract ───────────────────────────────────────────
   What the advisor actually asks of this product, many times a day: what do
   I do first, who is waiting on me, and when am I on top of it. Everything
   below answers those from the real task book, the real threads and the real
   calendar — the pill, the peek, Today and Plan all read the same three
   answers, so they can never disagree with each other. */

/**
 * Minutes a task will take, by kind.
 *
 * Tasks carry no duration, and asking for one on every task is a form nobody
 * fills in. These are honest round estimates, and everywhere they surface the
 * copy says "about", because a guess dressed as a measurement is the one
 * thing this app refuses to do.
 */
const EST_MIN: Record<string, number> = { email: 15, outreach: 10, prep: 20 };
const estMin = (t: Task): number => EST_MIN[t.kind ?? ""] ?? 15;

const fmtMin = (m: number): string =>
  m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${m} min`;

/** Somebody whose last word was to you, or to whom you owe something. */
interface Waiting {
  c: ClientView;
  /** Days since the thing they are waiting on began. */
  days: number;
  why: string;
}

/* One render asks this many times — the orbit asks once per client — so the
   answer is held for a moment rather than re-walked per dot. */
let waitMemo: { at: number; v: Waiting[] } | null = null;
function waitingOn(): Waiting[] {
  if (waitMemo && performance.now() - waitMemo.at < 250) return waitMemo.v;
  const v = computeWaiting();
  waitMemo = { at: performance.now(), v };
  return v;
}

function computeWaiting(): Waiting[] {
  const now = nowMs();
  const out: Waiting[] = [];
  for (const c of clients) {
    const msgs = c.thread.messages;
    let last = msgs.length - 1;
    while (last >= 0 && msgs[last]!.via === "call") last--;
    const tail = msgs[last];
    const unreplied = tail !== undefined && tail.from === "client";
    const mine = c.open.filter((x) => x.owedBy === "advisor");
    if (!unreplied && mine.length === 0) continue;
    const since = mine.length > 0 ? Math.min(...mine.map((x) => x.openedAt)) : Date.parse(tail!.at);
    const days = Math.max(0, Math.floor((now - since) / 86_400_000));
    const ago = days === 0 ? "today" : `${days} day${days === 1 ? "" : "s"} ago`;
    out.push({
      c,
      days,
      why: mine.length > 0 ? `You owe them: ${mine[0]!.text}` : `Messaged you ${ago} — not answered`,
    });
  }
  return out.sort((a, b) => b.days - a.days);
}

/** How long a client has been waiting on you, or -1 if they are not. */
function waitingDays(key: ClientKey): number {
  return waitingOn().find((w) => w.c.key === key)?.days ?? -1;
}

/**
 * Today's must-dos, in the order to do them.
 *
 * Overdue first — it is already a broken promise. Then anything with a hard
 * deadline today, because that one cannot move. Then work a client is
 * waiting on, longest wait first, because a person is worse to keep waiting
 * than a spreadsheet. Then the rest by due date.
 */
function mustDos(): Task[] {
  const today = startOfDay(nowMs());
  const end = today + DAY_MS;
  const late = (t: Task): number => Number(startOfDay(t.dueMs) < today);
  const hard = (t: Task): number => Number(t.hardMs !== undefined && t.hardMs < end);
  const wait = (t: Task): number => (t.clientKey ? waitingDays(t.clientKey) : -1);
  return tasks()
    .filter((t) => !t.done && t.dueMs < end)
    .sort((a, b) => late(b) - late(a) || hard(b) - hard(a) || wait(b) - wait(a) || a.dueMs - b.dueMs);
}

/** Everything due today, done or not — the denominator of "3 of 5 done". */
function todayTotal(): { done: number; total: number } {
  const today = startOfDay(nowMs());
  const due = tasks().filter((t) => startOfDay(t.dueMs) === today || (!t.done && t.dueMs < today));
  return { done: due.filter((t) => t.done).length, total: due.length };
}

/** The single most valuable thing to do next. */
type NextMove = { kind: "task"; t: Task } | { kind: "reply"; w: Waiting };
function nextMove(): NextMove | null {
  const t = mustDos()[0];
  if (t) return { kind: "task", t };
  const w = waitingOn()[0];
  return w ? { kind: "reply", w } : null;
}

/** The control that carries out a next move, as data attributes. */
function moveAct(m: NextMove): string {
  if (m.kind === "reply") return `data-act="open-client" data-client="${e(m.w.c.key)}"`;
  return `data-act="task-ref" data-task="${e(m.t.id)}"`;
}
const moveTitle = (m: NextMove): string =>
  m.kind === "task" ? m.t.title : `Reply to ${m.w.c.name.split(" ")[0]!}`;

/**
 * Where today's must-dos fit between today's commitments.
 *
 * Free time is the gaps between booked blocks from now until 18:00, and the
 * tasks are poured into them in order, each going into the first gap it fits
 * whole. `clearBy` is when the last one lands — the moment the advisor is on
 * top of it — or null when the day cannot hold them all, which is shown as
 * "tonight" rather than pretended away.
 */
interface Fit {
  slots: Array<{ at: number; end: number; ev?: CalendarEvent; put: Task[] }>;
  clearBy: number | null;
}
function fitToday(): Fit {
  const now = nowMs();
  const day = startOfDay(now);
  const close = day + 18 * 3_600_000;
  const events = calendarDay()
    .filter((ev) => ev.booking !== "cancelled" && startOfDay(Date.parse(ev.at)) === day)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const slots: Fit["slots"] = [];
  let cursor = Math.max(now, day + 9 * 3_600_000);
  for (const ev of events) {
    const s = Date.parse(ev.at);
    const en = s + ev.minutes * 60_000;
    if (s > cursor) slots.push({ at: cursor, end: Math.min(s, close), put: [] });
    slots.push({ at: s, end: en, ev, put: [] });
    cursor = Math.max(cursor, en);
  }
  if (cursor < close) slots.push({ at: cursor, end: close, put: [] });

  const queue = mustDos();
  let clearBy: number | null = queue.length === 0 ? now : null;
  for (const gap of slots) {
    if (gap.ev || gap.end <= now) continue;
    let at = Math.max(gap.at, now);
    while (queue.length > 0 && at + estMin(queue[0]!) * 60_000 <= gap.end) {
      const t = queue.shift()!;
      gap.put.push(t);
      at += estMin(t) * 60_000;
      if (queue.length === 0) clearBy = at;
    }
  }
  return { slots, clearBy };
}

const clearByText = (f: Fit = fitToday()): string =>
  f.clearBy === null ? "tonight" : hhmmOf(Math.ceil(f.clearBy / 300_000) * 300_000);

/** The next working day that has dated work on it, for "free until …". */
function nextDueDay(): string {
  const day = startOfDay(nowMs());
  const ahead = tasks()
    .filter((t) => !t.done && startOfDay(t.dueMs) > day)
    .sort((a, b) => a.dueMs - b.dueMs)[0];
  return ahead ? weekdayFmt.format(ahead.dueMs) : "next week";
}

/**
 * The resting pill: the next most valuable thing, one at a time.
 *
 * A pill that always said "3 tasks" was a to-do count, and a count is the
 * least useful thing to glance at — it never says who, or what first. The
 * pill now rotates through the few answers that are worth a glance from
 * across the desk: the next move, the person waiting longest, how much of
 * today is done (a ring that fills as you go), and the next commitment. A
 * meeting inside 15 minutes stops the rotation — that is the only thing
 * worth knowing then.
 */
let pillSig = 0;
interface Signal { dot: string; ring?: number; b: string; m: string; label: string }
function signals(): Signal[] {
  const now = nowMs();
  const out: Signal[] = [];
  const todayNext = nextUp && !nextUp.past ? nextUp : null;
  const mins = todayNext ? (todayNext.start - now) / 60_000 : null;
  const who = todayNext
    ? todayNext.withClient
      ? clientById(todayNext.withClient.toLowerCase()).name.split(" ")[0]!
      : todayNext.title
    : "";
  if (todayNext && mins !== null && mins <= 15) {
    return [{ dot: "late", b: who, m: untilText(mins), label: `${who} ${untilText(mins)}` }];
  }
  const move = nextMove();
  if (move) {
    const t = moveTitle(move);
    out.push({ dot: "late", b: "Next", m: t.length > 34 ? `${t.slice(0, 33)}…` : t, label: `Next: ${t}` });
  }
  const w = waitingOn()[0];
  if (w) {
    const first = w.c.name.split(" ")[0]!;
    out.push({ dot: "late", b: first, m: w.days > 0 ? `waiting ${w.days}d` : "waiting on you", label: `${w.c.name} is waiting on you` });
  }
  const { done, total } = todayTotal();
  const left = mustDos().length;
  if (total > 0 && left > 0) {
    out.push({ dot: "", ring: Math.round((done / total) * 100), b: `${done} of ${total} done`, m: `· clear by ${clearByText()}`, label: `${done} of ${total} done today` });
  } else if (left === 0) {
    out.push({ dot: "clear", b: "On top of it", m: `free until ${nextDueDay()}`, label: "You are on top of everything today" });
  }
  if (todayNext && mins !== null) {
    out.push({ dot: "", b: who, m: untilText(mins), label: `Next: ${todayNext.title} ${untilText(mins)}` });
  }
  return out;
}

function idleLayer(): string {
  const list = signals();
  const s = list[pillSig % Math.max(1, list.length)] ?? { dot: "clear", b: "All steady", m: "", label: "All steady" };
  const lead =
    s.ring !== undefined
      ? `<span class="p-ring" style="--p:${s.ring}" aria-hidden="true"></span>`
      : `<span class="p-dot ${s.dot}" aria-hidden="true"></span>`;
  return `
    <button class="row p-pill" data-act="open" aria-label="Open Warmline. ${e(s.label)}">
      <span class="p-sig" data-sig="${pillSig}">${lead}<b>${e(s.b)}</b>${s.m ? ` <span class="m">${e(s.m)}</span>` : ""}</span>
    </button>`;
}

/* Rotate the pill every few seconds while it is resting — and only then: a
   pill that changes under a pointer, or behind an open dashboard, is noise. */
window.setInterval(() => {
  if (state.st !== "idle" || document.hidden) return;
  if (signals().length < 2) return;
  pillSig++;
  setIdle(idleLayer());
}, 4500);

let idleHtml = "";
function setIdle(html: string): void {
  if (html === idleHtml) return;
  idleHtml = html;
  need("l-idle").innerHTML = html;
}

/* ── notifications ───────────────────────────────────────────────
   Two kinds of automatic enlargement, both fed by real data:

   · message — a client's latest Telegram message replays as an incoming
     alert: the pill grows to 360px with the butter sweep and a NEW tag,
     dwells 7 seconds, and returns to idle.
   · reminder — the agent surfaces a pending item from the approval queue
     at 376px with the breathing dot. Urgent ones (something owed) stay
     until acted on; the rest dwell 9 seconds.

   A notification only ever fires from idle — never over the open
   dashboard, and never while the cursor is on the island. Hovering a
   visible notification pauses its dwell so it can be read. */

interface Notif {
  kind: "message" | "reminder";
  client: ClientKey | null;
  title: string;
  body: string;
  meta: string;
  tag: string;
  tone: "butter" | "critical";
  initials?: string;
  mode?: Mode;
  /** ms on screen; null = stays until clicked or dismissed. */
  dwell: number | null;
}

const notifs: Notif[] = (() => {
  // Each client's most recent message, newest first — what "a customer
  // messaged you" means against a fixed seed set.
  const messages = clients
    .map((c) => {
      const msgs = c.thread.messages;
      let i = msgs.length - 1;
      while (i >= 0 && msgs[i]!.from !== "client") i--;
      const m = msgs[i]!;
      const prev = i > 0 ? msgs[i - 1] : undefined;
      return {
        kind: "message" as const,
        client: c.key,
        title: c.name.split(" ")[0] ?? c.name,
        body: m.text.length > 30 ? `${m.text.slice(0, 29)}…` : m.text,
        meta: prev ? humanGap(Date.parse(m.at) - Date.parse(prev.at)) : "",
        tag: "NEW",
        tone: "butter" as const,
        initials: c.initials,
        mode: "record" as Mode,
        dwell: 7000,
        ts: Date.parse(m.at),
      };
    })
    .sort((a, b) => b.ts - a.ts);

  const STYLE: Record<string, { tag: string; tone: "butter" | "critical"; dwell: number | null }> = {
    "→": { tag: "SEND", tone: "butter", dwell: 9000 },
    /* Owed items used to sit here until acted on — dwell: null — on the
       reasoning that a 104-day promise should not be dismissable by waiting.
       In practice it meant the island parked over whatever the advisor was
       working in and stayed there, which is not urgency, it is an obstruction:
       the one notification you cannot dismiss is the one you learn to ignore.

       Nine seconds like the rest. The urgency is not lost — the item stays in
       the approval queue and the overview keeps counting it. */
    "!": { tag: "OWED", tone: "critical", dwell: 9000 },
    "☏": { tag: "CALL", tone: "critical", dwell: 9000 },
    "◇": { tag: "HELD", tone: "butter", dwell: 9000 },
  };
  const reminders = approvals
    .filter((a) => !a.done)
    .map((a) => {
      const st = STYLE[a.glyph] ?? STYLE["→"]!;
      return {
        kind: "reminder" as const,
        client: a.go?.client ?? null,
        title: a.title,
        body: "",
        meta: a.meta,
        tag: st.tag,
        tone: st.tone,
        mode: a.go?.mode,
        dwell: st.dwell,
      };
    });

  // Interleave so the demo alternates: a customer message, then a reminder.
  const out: Notif[] = [];
  for (let i = 0; i < Math.max(messages.length, reminders.length); i++) {
    const m = messages[i];
    if (m) out.push(m);
    const r = reminders[i];
    if (r) out.push(r);
  }
  return out;
})();

function messageLayer(n: Notif): string {
  return `
    <button class="row pad" data-act="notif-open" aria-label="Open ${e(n.title)}'s message">
      <span class="ava-sq" aria-hidden="true">${e(n.initials ?? "")}</span>
      <span class="txt">${e(n.title)}: “${e(n.body)}”</span>
      <span class="ago">${e(n.meta)}</span>
      <span class="tag new">${e(n.tag)}</span>
    </button>`;
}

function reminderLayer(n: Notif): string {
  const dot = n.tone === "butter" ? ' style="background:var(--butter)"' : "";
  return `
    <button class="row pad" data-act="notif-open" aria-label="${e(n.title)}">
      <span class="dot live"${dot} aria-hidden="true"></span>
      <span class="txt grow">${e(n.title)}</span>
      <span class="tag ${n.tone === "butter" ? "new" : "call"}">${e(n.tag)}</span>
    </button>`;
}

let notifIdx = 0;
let dwellTimer: number | undefined;
let current: Notif | null = null;

/** When the notification on screen began, so its remaining dwell is knowable. */
let shownAt = 0;

/**
 * A notification set aside while the pointer is on the island.
 *
 * Hovering expands to the summary card from any compact state, which means a
 * hover can interrupt a notification that had seconds left to run. Discarding
 * it there would make a passing cursor silently eat an alert. Parking it keeps
 * the two behaviours from fighting: the hover wins while it lasts, and what
 * was underneath comes back afterwards if it has not expired in the meantime.
 */
let parked: { notif: Notif; left: number | null } | null = null;

/**
 * Feedback while the dashboard is open: a toast at the bottom of the plane.
 * The pill states are for the desk across the room; collapsing an open
 * dashboard to show "Sent" was the bug, not the feature.
 */
function toast(n: Notif, action?: { label: string; run: () => void }): void {
  let holder = document.getElementById("toasts");
  if (!holder) {
    holder = document.createElement("div");
    holder.id = "toasts";
    island.append(holder);
  }
  const el = document.createElement("div");
  el.className = `toast${n.tone === "critical" ? " bad" : ""}`;
  el.setAttribute("role", n.tone === "critical" ? "alert" : "status");
  el.insertAdjacentHTML(
    "afterbegin",
    n.tone === "critical"
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  );
  const b = document.createElement("b");
  b.textContent = n.title;
  const sp = document.createElement("span");
  sp.textContent = n.body;
  el.append(b, sp);
  /* An Undo rides the confirmation itself — the place the eye already is —
     and the toast stays a little longer so there is time to reach it. */
  if (action) {
    const btn = document.createElement("button");
    btn.className = "tact";
    btn.textContent = action.label;
    btn.addEventListener("click", () => {
      el.remove();
      action.run();
    });
    el.append(btn);
  }
  holder.append(el);
  window.setTimeout(() => {
    el.classList.add("out");
    window.setTimeout(() => el.remove(), 200);
  }, action ? 8000 : 5200);
}

function showNotif(n: Notif): void {
  if (state.st === "open") {
    toast(n);
    return;
  }
  current = n;
  shownAt = Date.now();
  if (n.kind === "message") {
    need("l-alert").innerHTML = messageLayer(n);
    setState("alert");
  } else {
    need("l-call").innerHTML = reminderLayer(n);
    island.dataset.tone = n.tone;
    setState("call");
  }
  window.clearTimeout(dwellTimer);
  arm(n.dwell);
}

/** Start the retirement clock. `null` means this one waits to be acted on. */
function arm(ms: number | null): void {
  window.clearTimeout(dwellTimer);
  if (ms === null) return;
  dwellTimer = window.setTimeout(() => {
    if (state.st === "alert" || state.st === "call") setState("idle");
  }, ms);
}

/** Put a parked notification back with the time it had left. */
function resumeParked(): boolean {
  const p = parked;
  parked = null;
  if (!p) return false;

  current = p.notif;
  if (p.notif.kind === "message") {
    need("l-alert").innerHTML = messageLayer(p.notif);
    setState("alert");
  } else {
    need("l-call").innerHTML = reminderLayer(p.notif);
    island.dataset.tone = p.notif.tone;
    setState("call");
  }
  // Resumed, not restarted: a notification interrupted with two seconds left
  // gets two seconds, not a fresh nine.
  arm(p.left);
  return true;
}

function nextNotif(): void {
  if (state.st !== "idle" || notifs.length === 0) return;
  // A reminder whose approval has since been ticked is not news any more —
  // skip it at pick time, so the rotation always reflects the live queue.
  for (let i = 0; i < notifs.length; i++) {
    const n = notifs[(notifIdx + i) % notifs.length]!;
    if (n.kind === "reminder") {
      const row = approvals.find((a) => a.title === n.title);
      if (row && apDone(row)) continue;
    }
    notifIdx = notifIdx + i + 1;
    showNotif(n);
    return;
  }
}

/**
 * The hover card is a "what do I still owe" glance: tasks not done yet,
 * threads where the client spoke last, missed calls never returned, and the
 * commitments still ahead of now. Every number is something the advisor can
 * clear before the day ends — book-health lives on the overview page. The
 * strip underneath is one band per client in their status colour, so the
 * shape of the whole book still reads in a quarter of a second.
 */
/**
 * The peek: three rows, three doors.
 *
 * Each row is an answer and the way to act on it at once — the next move
 * opens the thing itself, "waiting on you" opens exactly those people, and
 * "today" opens the plan. Four numbers in a row used to sit here, and a
 * number that cannot be acted on from where it is shown is a statistic.
 */
function peekLayer(): string {
  const move = nextMove();
  const waiting = waitingOn();
  const { done, total } = todayTotal();
  const left = mustDos().length;
  const stack = waiting
    .slice(0, 4)
    .map((w) => `<i>${e(w.c.initials)}</i>`)
    .join("");
  const now = new Date(nowMs());
  const clock = hhmmOf(now.getTime());

  return `
    <div class="peek p-peek">
      <button class="top" data-act="open" aria-label="Open Warmline">
        <b>${e(dayTitleFmt.format(now))}</b><span class="num">${e(clock)} · Open →</span>
      </button>
      ${
        move
          ? `<button class="p-prow" ${moveAct(move)}>
              <span class="pk">Next move</span>
              <span class="pv">${e(moveTitle(move))}</span>
              <span class="pgo">${move.kind === "task" ? `${estMin(move.t)} min →` : "Reply →"}</span>
            </button>`
          : ""
      }
      <button class="p-prow" data-act="go-lens" data-lens="needs">
        <span class="pk">Waiting on you</span>
        <span class="pv">${
          waiting.length
            ? `<span class="p-stack" aria-hidden="true">${stack}</span>${waiting.length} ${waiting.length === 1 ? "person" : "people"} · ${e(waiting[0]!.c.name.split(" ")[0]!)} longest`
            : "Nobody — all answered"
        }</span>
        <span class="pgo">See →</span>
      </button>
      <button class="p-prow" data-act="peek-go" data-page="calendar">
        <span class="pk">Today</span>
        <span class="pv">${
          left > 0
            ? `${done} of ${total} done · on top of it by ${e(clearByText())}`
            : `On top of it · free until ${e(nextDueDay())}`
        }</span>
        <span class="pgo">Plan →</span>
      </button>
    </div>`;
}

/* ── shared fragments ────────────────────────────────────────────── */

function citeChips(ids: string[], client: ClientKey): string {
  return ids
    .map((id) => `<button class="cite" data-act="cite" data-client="${client}" data-id="${e(id)}">${e(id)} →</button>`)
    .join("");
}

/* ── open: chrome ────────────────────────────────────────────────── */

/* Computed per render — as a module constant every badge froze at boot,
   the same staleness the idle pill had. Each badge mirrors its page:
   day = what is left today (slots and open tasks), clients = the book,
   calls = calls to return plus open proposals. */
function navItems(): Array<{ page: Page; label: string; count: number }> {
  /* One badge, one meaning: what is waiting on you. Six tabs each carrying a
     differently-defined number (tasks left, overdue, headlines, clients…)
     read as six competing to-do counts, and none could be trusted at a
     glance. The per-tab figures are still on each page. */
  /* The one badge now sits on Plan and counts today's must-dos: the thing the
     advisor can actually clear before the day ends. */
  return [
    { page: "home", label: "Today", count: 0 },
    { page: "calendar", label: "Plan", count: mustDos().length },
    { page: "clients", label: "Clients", count: 0 },
    { page: "desk", label: "Market", count: 0 },
    { page: "calls", label: "Meetings", count: 0 },
  ];
}

/**
 * The mark: a squircle with two bars cut out of it.
 *
 * The bars are the product in one glyph. The top one runs the full width, the
 * one under it reaches barely half as far — a message, and the reply that came
 * back shorter. That is not decorative shorthand, it is the signal the engine
 * actually measures: across the seed threads a decaying client's average
 * message falls from 105 characters to 20 while everything else stays polite.
 *
 * Drawn as negative space rather than as two strokes on a plate, so the mark
 * stays one solid silhouette and survives being set at 14px next to the
 * wordmark. One path, one `currentColor` fill, no gradients and no ids — it
 * inherits whatever colour the brand pill is using and cannot collide with
 * another copy of itself on the page.
 */
const BRAND_MARK = `
  <svg class="mk" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path fill="currentColor" fill-rule="evenodd" d="M7.6 0h8.8C20.6 0 24 3.4 24 7.6v8.8c0 4.2-3.4 7.6-7.6 7.6H7.6C3.4 24 0 20.6 0 16.4V7.6C0 3.4 3.4 0 7.6 0Z M7.55 8.05a1.3 1.3 0 0 0 0 2.6h8.9a1.3 1.3 0 0 0 0-2.6Z M7.55 13.35a1.3 1.3 0 0 0 0 2.6h3.8a1.3 1.3 0 0 0 0-2.6Z"/>
  </svg>`;

/**
 * Is each app actually connected — visibility of system status.
 *
 * Before this the only way to know whether WhatsApp was reaching Warmline
 * was to read the terminal. One quiet dot per app: green when the bridge is
 * up and reporting, amber while it is logging in, grey when it is not
 * running. "Not running" is decided by the heartbeat's age, because a bridge
 * that was killed never gets to say so. The tooltip says what it means for
 * the advisor, not what the process is doing.
 */
const CONN_STALE_MS = 3 * 60_000;
function connState(c: { state: string; updatedAt: number }): "ok" | "wait" | "off" {
  if (c.state === "open") return nowMs() - c.updatedAt < CONN_STALE_MS ? "ok" : "off";
  if (c.state === "connecting" || c.state === "qr" || c.state === "needs-login") return "wait";
  return "off";
}
function connStatus(): string {
  const rows = (isLive ? liveConnections() : null) ?? [];
  const words = { ok: "connected — new messages arrive here", wait: "logging in", off: "not running — new messages won't arrive until Warmline is open" };
  const vault = enclaveView();
  const pills = rows.map((c) => {
    const st = connState(c);
    return `<span class="cn" data-st="${st}" title="${e(c.app)}: ${e(words[st])}"><i aria-hidden="true"></i>${e(c.app)}</span>`;
  });
  if (vault) pills.unshift(`<button class="cn enc" data-act="enclave" data-st="${vault.st}" title="${e(vault.title)}" aria-haspopup="dialog"><i aria-hidden="true"></i>${e(vault.label)}</button>`);
  if (pills.length === 0) return "";
  return `<span class="conn" role="status">${pills.join("")}</span>${enclavePanel()}`;
}
watchEnclave(() => {
  if (state.st === "open") render();
});
/** Re-draw when a connection goes stale between data updates. */
let connSig = "";
window.setInterval(() => {
  const rows = isLive ? liveConnections() : null;
  const sig = (rows ?? []).map(connState).join();
  if (sig !== connSig) {
    connSig = sig;
    if (state.st === "open") render();
  }
}, 30_000);

function header(): string {
  const nav = navItems().map((n, i) => {
    // The day view lives under Calendar now, so Calendar stays lit on it.
    const on = n.page === state.page || (n.page === "calendar" && state.page === "agenda");
    const count = n.count;
    const badge = count > 0 ? `<span class="badge" data-tick="nav-${n.page}">${count}</span>` : "";
    return `<button data-act="page" data-page="${n.page}" title="${e(n.label)}  ·  ${i + 1}"${on ? ' aria-current="page"' : ""}>
              <span>${e(n.label)}</span>${badge}
            </button>`;
  }).join("");

  /* The latest emotional read across the book, or the hatch when the
     extraction pass has not run — an explicit absence, never a guess. Every
     shown label carries its evidence in the tooltip: the client, the verbatim
     span it was read from, and the message id, because a feeling with no
     quote behind it is exactly what this dashboard refuses to display. */
  const latest = latestEmotion();
  const emo = latest
    ? (() => {
        const c = clients.find((x) => x.key === latest.key);
        const tone = emotionTone(latest.span.label);
        return `<span class="orb emo" style="color:${inkOf(tone)};box-shadow:inset 0 0 0 1px ${tint(markOf(tone), 40)};background:${tint(markOf(tone), 10)}"
                      title="${e(c?.name ?? latest.key)}: “${e(latest.span.quote)}” — ${e(latest.span.sourceId)}"
                >${e(latest.span.label)}</span>`;
      })()
    : ""; // no reading yet: show nothing rather than an empty hatched circle

  return `
    <div class="hdr">
      <span class="brand" title="${e(provenance())}">${BRAND_MARK}<span class="wm">Warmline</span></span>
      <nav class="nav" aria-label="Sections">${nav}</nav>
      <div class="orbs">
        ${connStatus()}
        ${emo}
        ${isTauri ? `<button class="orb" data-act="quit" title="Quit Warmline" aria-label="Quit"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v8"/><path d="M6.6 6.8a7.5 7.5 0 1 0 10.8 0"/></svg></button>` : ""}
        ${isTauri
          ? `<button class="orb${state.hidden ? " on" : ""}" data-act="protect"
                     aria-pressed="${state.hidden}"
                     aria-label="${state.hidden ? "Show during screen sharing" : "Hide during screen sharing"}"
                     title="${state.hidden
                       ? "Hidden from screen capture — Zoom, Teams, OBS and PrintScreen see the desktop behind. Not proof against a camera pointed at the screen."
                       : "Visible to screen capture. Click to hide the island while sharing your screen."}"
             >${state.hidden ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"/><path d="M4 4l16 16"/></svg>` : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>`}</button>`
          : ""}
        ${(() => {
          const light = document.documentElement.dataset.theme === "light";
          return `<button class="orb" data-act="theme" aria-pressed="${light}"
                     aria-label="${light ? "Switch to dark mode" : "Switch to light mode"}"
                     title="${light ? "Light mode — click for dark" : "Dark mode — click for light"}">${light ? `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></svg>` : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/></svg>`}</button>`;
        })()}
        ${/* Settings, "open items" and the initials avatar were here. None did
             anything on click, so they were furniture that looked like
             controls. The awaiting count lives on the overview tab's badge. */ ""}
      </div>
    </div>`;
}

/**
 * The status strip — shown only when there is something to act on.
 *
 * It used to sit on every page restating the same housekeeping ("ledger
 * verbatim-checked, 0 discarded · scores provisional"), which an advisor reads
 * once and then has to skip forever. The facts are still one hover away on
 * the brand mark (see header()); the strip itself appears only when chats are
 * tracked but unread, or the gate threw claims away — the two states where
 * the counts on screen would otherwise quietly disagree with what was picked.
 */
function footer(): string {
  const notes = [
    totals.unmeasured > 0 ? `${totals.unmeasured} tracked chat${totals.unmeasured === 1 ? "" : "s"} with nothing read yet` : "",
    totals.discarded > 0 ? `${totals.discarded} claim${totals.discarded === 1 ? "" : "s"} discarded by the verbatim check` : "",
  ].filter((n) => n !== "");
  if (notes.length === 0) return "";
  return `<div class="foot"><span class="prov"><i aria-hidden="true"></i>${notes.join(" · ")}</span></div>`;
}

/** What the strip used to say on every page, kept as the brand's tooltip. */
function provenance(): string {
  return `${totals.clients} clients · ${totals.messages} messages · every claim verbatim-checked against the thread. Scores are provisional — the stage 2 engine is pending.`;
}

/* ── page: overview ──────────────────────────────────────────────── */

function greeting(): string {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hour12: false, timeZone: "Asia/Kuala_Lumpur" }).format(NOW));
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}



/* Computed per render inside overviewPage — as module constants they froze
   the seed before live ideas arrived, and the pills lied all day. */

/* Approval verdicts live in src/copy.ts now, beside the queue they judge,
   so the inbox, the overview and the island read the same truth. */

/* ── the day ─────────────────────────────────────────────────────
   The top-left tile used to name the most urgent client. That is a fact the
   clients page already leads with — it sorts silent churn first — so the most
   valuable slot on the dashboard was spending itself on a repeat. What it did
   not answer is the question actually being asked at noon on a Monday: where
   do I have to be next, and what do I need to know when I walk in. */

/** A glyph per kind, so a row is never colour alone. */
const SLOT_GLYPH: Record<string, string> = {
  meeting: "◍", call: "☏", travel: "→", break: "◔", focus: "✦", admin: "▤",
};

const hhmmFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kuala_Lumpur" });
const hhmmOf = (ms: number): string => hhmmFmt.format(ms);


/** A slot borrows its client's status colour; the advisor's own time stays quiet. */
function slotTone(s: AgendaSlot): Tone {
  if (s.kind === "break" || s.kind === "travel") return "good";
  const c = s.withClient ? clientById(s.withClient.toLowerCase()) : null;
  return c ? c.tone : "butter";
}

/**
 * The next commitment, counted down — and steppable.
 *
 * Travel and breaks are left out on purpose: "next up: drive to Bangsar" is
 * true and useless. What is wanted from across the room is the next thing a
 * person is waiting for you at, which is why the arrows walk `bigSlots` rather
 * than the whole day.
 *
 * The arrows are siblings of the face rather than children of it, because a
 * button inside a button is invalid and the delegated click handler would have
 * had to guess which one was meant. `closest("[data-act]")` then resolves an
 * arrow to the arrow and everything else to the face, with no stopPropagation
 * anywhere.
 *
 * Whatever the face is showing is what the face opens — `data-slot` is written
 * from the same slot the countdown describes, so stepping to Ms Tan and
 * clicking lands on Ms Tan.
 */
const weekdayFmt = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "Asia/Kuala_Lumpur" });

/**
 * The first commitment or dated task after today, looked for over the
 * coming week. What the tile shows once today is spent — a finished day
 * should hand you tomorrow, never a countdown into the past.
 */
function nextAhead(): { when: number; title: string; who: string; kind: "event" | "task"; day: number } | null {
  const endOfToday = startOfDay(nowMs()) + DAY_MS;
  const horizon = endOfToday + 7 * DAY_MS;

  const ev = allCalEvents()
    .filter((x) => BIG.has(x.kind) && x.booking !== "cancelled")
    .map((x) => ({ x, t: Date.parse(x.at) }))
    .filter(({ t }) => t >= endOfToday && t < horizon)
    .sort((a, b) => a.t - b.t)[0];
  const task = tasks()
    .filter((t) => !t.done && t.dueMs >= endOfToday && t.dueMs < horizon)
    .sort((a, b) => a.dueMs - b.dueMs)[0];

  const evAt = ev ? ev.t : Infinity;
  const taskAt = task ? task.dueMs : Infinity;
  if (evAt === Infinity && taskAt === Infinity) return null;

  if (evAt <= taskAt && ev) {
    const who = ev.x.withClient ? clientById(ev.x.withClient.toLowerCase()).name : (ev.x.withName ?? ev.x.title);
    return { when: evAt, title: ev.x.title, who, kind: "event", day: startOfDay(evAt) };
  }
  const t = task!;
  const who = t.clientKey ? clientById(t.clientKey.toLowerCase()).name : "Dated work";
  return { when: t.dueMs, title: t.title, who, kind: "task", day: startOfDay(t.dueMs) };
}



/** One row in the day list. */
function slotRow(s: AgendaSlot, on: boolean): string {
  const tone = slotTone(s);
  const who = s.withClient ? clientById(s.withClient.toLowerCase()).name : s.withName;
  return `
    <button class="slot${on ? " on" : ""}${s.past ? " past" : ""}" data-act="open-slot" data-slot="${e(s.id)}">
      <span class="tm">${e(s.clock)}</span>
      <span class="gl" style="color:${inkOf(tone)};background:${tint(markOf(tone), 14)}">${e(SLOT_GLYPH[s.kind] ?? "◍")}</span>
      <span class="col">
        <span class="ttl">${e(s.title)}</span>
        <span class="mt">${who ? `${e(who)} · ` : ""}${s.minutes} min${s.live ? " · now" : ""}</span>
      </span>
    </button>`;
}



/**
 * The context panel.
 *
 * Purpose is the advisor's own framing, so it is allowed to be prose. Nothing
 * under it is: the citations came through the same verbatim gate the ledger
 * uses, and "where the purpose stands" is that client's measured state rather
 * than a sentence about how the relationship feels.
 */
/**
 * Running over, and who that lands on.
 *
 * A calendar records intentions; it has no idea whether the 13:15 actually
 * finished. The advisor does, and one tap here is the only signal that is
 * never wrong — the assistant's own two routes (somebody mentioning a delay,
 * a check that goes unanswered for ten minutes) exist because this tap will
 * often not happen, not because they are better.
 *
 * The consequences are shown before the tap rather than after. Anyone about
 * to tell three clients they are late should see which three first.
 */
function overrunBlock(s: AgendaSlot): string {
  const event = calendarDay().find((x) => x.id === s.id);
  if (!event) return "";

  const over = overrunFor(s.id);
  const now = nowMs();
  const ended = Date.parse(event.at) + event.minutes * 60_000;
  // Nothing to say about a block that has not started.
  if (now < Date.parse(event.at)) return "";

  const affected = over ? conflictsFrom(over, laterToday(calendarDay(), now), now) : [];

  const who = affected.length
    ? `<div class="told">${affected
        .map((x) => {
          const cc = clientById(x.client.toLowerCase());
          return `<span class="t1">${e(cc.name)}<em>${e(delayText(x))}</em></span>`;
        })
        .join("")}</div>`
    : over
      ? `<span class="none">Under ${NOTIFY_THRESHOLD_MIN} minutes, or nobody close enough to affect — no messages sent.</span>`
      : "";

  return `
    <div class="sect over" data-on="${over ? "yes" : "no"}">
      <span class="lbl">running over</span>
      ${over
        ? `<span class="state">${over.minutes} minutes past ${e(
             over.by === "tapped"
               ? "— you said so"
               : over.by === "mentioned"
                 ? "— someone mentioned it in a thread"
                 : "— the check went unanswered for ten minutes",
           )}</span>`
        : now > ended
          ? `<span class="state">Scheduled to end at ${e(hhmmOf(ended))}. Did it?</span>`
          : `<span class="state">Ends at ${e(hhmmOf(ended))}.</span>`}
      ${who}
      <div class="ctxacts">
        <button class="btn${over ? "" : " acc"}" data-act="running-over" data-slot="${e(s.id)}">
          ${over ? "Still running" : "Running over"}</button>
      </div>
    </div>`;
}

/**
 * A block this app booked from something it read.
 *
 * The whole reason inferring a time from a message is safe is that the result
 * arrives here rather than in the client's inbox: pencilled in, attributed to
 * the message it came from, and one tap from gone. A tentative block with no
 * way to resolve it would be worse than not booking at all — it would leave the
 * advisor with a diary they cannot trust and no way to fix it.
 */
function tentativeBlock(s: AgendaSlot): string {
  const event = calendarDay().find((x) => x.id === s.id);
  if (!event || event.booking !== "tentative") return "";

  const from = event.inferredFrom;
  return `
    <div class="sect tent">
      <span class="lbl">pencilled in</span>
      <span class="state">Nobody confirmed this to you — it was read out of a ${e(
        from?.source ?? "message",
      )} thread, so check it before you rely on it.</span>
      ${from && s.withClient ? `<div class="citerow">${citeChips([from.cite], s.withClient)}</div>` : ""}
      <div class="ctxacts">
        <button class="btn acc" data-act="confirm-slot" data-slot="${e(s.id)}">That is right</button>
        <button class="btn" data-act="drop-slot" data-slot="${e(s.id)}">Remove it</button>
      </div>
    </div>`;
}

function slotContext(s: AgendaSlot): string {
  const c = s.withClient ? clientById(s.withClient.toLowerCase()) : null;
  const tone = slotTone(s);
  const lat = c?.score.signals.find((x) => x.name === "latency");
  const qs = c?.score.signals.find((x) => x.name === "questions");

  const progress = c
    ? `
      <div class="sect">
        <span class="lbl">where the purpose stands</span>
        <div class="fact"><span class="g">◆</span><span class="k">Open items</span><span class="d"></span>
          <span class="v" style="color:${c.open.length ? inkOf(c.ledgerTone) : "var(--t1)"}">${e(c.ledgerLabel)}</span></div>
        <div class="fact"><span class="g">◷</span><span class="k">Median reply</span><span class="d"></span>
          <span class="v">${e(lat ? lat.recent : "—")}</span></div>
        <div class="fact"><span class="g">?</span><span class="k">Questions, 30d</span><span class="d"></span>
          <span class="v">${e(qs ? qs.recent : "—")}</span></div>
        <div class="fact"><span class="g">✦</span><span class="k">Status</span><span class="d"></span>
          <span class="v" style="color:${inkOf(c.tone)}">${e(c.statusWord)}</span></div>
      </div>
      ${c.open.length ? `<div class="owe">${c.open.map((x) => `<span class="ow">${e(x.text)}<em> · ${openDays(x)} days, owed by ${e(x.owedBy)}</em></span>`).join("")}</div>` : ""}`
    : "";

  return `
    <div class="ctx">
      <div class="ctxhead">
        <span class="kind" style="color:${inkOf(tone)};background:${tint(markOf(tone), 16)}">${e(SLOT_GLYPH[s.kind] ?? "◍")} ${e(s.kind)}</span>
        <span class="when">${e(s.clock)} · ${s.minutes} min · ${e(untilText(s.inMinutes))}</span>
      </div>
      <span class="hero-h d" style="font-size:27px">${e(s.title)}</span>
      <span class="whereline">${e(s.where)}${s.withName ? ` · ${e(s.withName)}` : ""}</span>

      ${s.purpose ? `<div class="sect"><span class="lbl">why this is in the diary</span>
        <p class="prose">${e(s.purpose)}</p>
        ${s.cites.length && s.withClient ? `<div class="citerow">${citeChips(s.cites, s.withClient)}</div>` : ""}</div>` : ""}

      ${progress}

      ${s.prep.length ? `<div class="sect"><span class="lbl">have ready</span>
        ${s.prep.map((p) => `<span class="prep">▢ ${e(p)}</span>`).join("")}</div>` : ""}

      ${tentativeBlock(s)}

      ${overrunBlock(s)}

      ${c ? `<div class="ctxacts"><button class="btn acc" data-act="open-client" data-client="${c.key}">Open ${e(c.name.split(" ")[0]!)}</button></div>` : ""}
    </div>`;
}

function agendaPage(): string {
  const today = startOfDay(nowMs());
  const day = state.agendaDay ?? today;
  const nav = `
        <span class="dnav">
          <button class="ico" data-act="agenda-step" data-by="-1" aria-label="Previous day">‹</button>
          <button class="btn" data-act="agenda-step" data-by="0">Today</button>
          <button class="ico" data-act="agenda-step" data-by="1" aria-label="Next day">›</button>
        </span>`;

  /* Another day has no authored agenda — it shows the calendar's own truth
     for that day: the drawn-to-scale track, the plan, the meeting cards. */
  if (day !== today) {
    const events = allCalEvents();
    return `
    <div class="page fixed">
      <div class="qhead" style="flex-direction:row;align-items:baseline;gap:14px">
        <span class="hero-h d">${e(dayTitleFmt.format(day))}</span>
        ${nav}
        ${calSegment("day")}
      </div>
      <div class="daycols2">
        <div class="dayside sc">${dayBlocks(day, events)}</div>
        <div class="dayslots sc">
          ${state.taskSel !== null ? taskContext(state.taskSel) : ""}
          ${dayPlan(day)}
          ${daySlotCards(day, events)}
        </div>
      </div>
    </div>`;
  }

  const sel = slotById(state.slot ?? "") ?? nextUp ?? agenda[0]!;
  return `
    <div class="page fixed">
      <div class="qhead" style="flex-direction:row;align-items:baseline;gap:14px;flex-wrap:wrap">
        <span class="hero-h d">${e(dayTitleFmt.format(day))}</span>
        ${nav}
        ${calSegment("day")}
        <span class="mt" style="flex-basis:100%">${dayTotals.meetings} commitments · ${dayTotals.travelMinutes} min on the road ·
          ${dayTotals.breakMinutes} min break protected</span>
      </div>
      ${agendaPlanStrip()}
      <div class="daycols3">
        <div class="daylist sc" id="daylist">${agenda.map((x) => slotRow(x, x.id === sel.id)).join("")}</div>
        <div class="dayctx sc" id="dayctx">${state.taskSel !== null ? taskContext(state.taskSel) : slotContext(sel)}</div>
        <div class="dayledger sc" id="dayledger">${autoLedger()}</div>
      </div>
    </div>`;
}

/* ── the autopilot ledger — the day page's right column ───────────── */

const alClock = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kuala_Lumpur",
});
const alDay = new Intl.DateTimeFormat("en-GB", {
  weekday: "short", day: "numeric", month: "short", timeZone: "Asia/Kuala_Lumpur",
});

/**
 * Every action Warmline took on its own, newest first, each row wearing
 * its receipt — the cite chip jumps to the exact message it acted on, and
 * anything waiting on the advisor keeps its approve buttons right here.
 */
function autoLedger(): string {
  const rows = autopilotRows(40);
  const today = startOfDay(nowMs());
  const line = (r: AutoRow): string => `
    <div class="alrow k-${r.kind}${r.pending ? " alpend" : ""}${r.done ? " aldone" : ""}">
      <span class="altime">${r.ts >= today ? e(alClock.format(r.ts)) : e(alDay.format(r.ts))}</span>
      <span class="alico">${e(r.glyph)}</span>
      <div class="albody">
        <span class="allbl">${e(r.label)}</span>
        <span class="altx">${e(r.text.length > 150 ? r.text.slice(0, 150) + "…" : r.text)}</span>
        ${r.cite && r.clientKey ? `<div class="citerow">${citeChips([r.cite], r.clientKey)}</div>` : ""}
        ${
          r.pending === "suggestion" && r.refId
            ? `<div class="alacts">
            <button class="btn acc sm" data-act="sugg-accept" data-sugg="${e(r.refId)}">✓ Add to plan</button>
            <button class="btn sm" data-act="sugg-dismiss" data-sugg="${e(r.refId)}">✕ No</button>
          </div>`
            : ""
        }
        ${
          r.pending === "proposal" && r.refId
            ? `<div class="alacts">
            <button class="btn acc sm" data-act="proposal-book" data-pid="${e(r.refId)}">Book &amp; reply</button>
            <button class="btn sm" data-act="proposal-decline" data-pid="${e(r.refId)}">Decline</button>
          </div>`
            : ""
        }
      </div>
    </div>`;
  return `
    <span class="lbl" title="What Warmline did or suggested, each with the message it came from">handled for you</span>
    ${rows.length ? rows.map(line).join("") : `<span class="sempty">Nothing yet — rows appear here the moment Warmline acts on a chat, call, or email.</span>`}`;
}

/**
 * One task, opened: what it is for, the message that created it, the
 * client's standing key points, the meeting it prepares — and every action
 * in reach. This is what a click on a task chip summons on the day pages.
 */
function taskContext(id: string): string {
  const t = tasks().find((x) => x.id === id);
  if (!t) return "";
  const c = t.clientKey ? findClient(t.clientKey.toLowerCase()) : undefined;
  const quote = t.cite && c ? c.thread.messages.find((x) => x.externalId === t.cite)?.text : undefined;
  const iso = new Date(startOfDay(t.dueMs) + 12 * 3_600_000).toISOString().slice(0, 10);
  const late = t.hardMs !== undefined && startOfDay(t.dueMs) > startOfDay(t.hardMs);

  const notes = c ? (liveNotes(c.key) ?? []) : [];
  const points =
    notes.length > 0
      ? notes.slice(0, 3).map((n) => `<span class="tcp">✎ ${e(n.text)}</span>`).join("")
      : (c?.facts ?? []).slice(0, 3).map((f) => `<span class="tcp">${e(f.glyph)} ${e(f.k)} — ${e(f.v)}</span>`).join("");

  const prepEv = t.ref?.startsWith("prep:") ? findCalEvent(t.ref.slice(5)) : undefined;

  return `
    <div class="tctx${t.done ? " tdone" : ""}">
      <span class="lbl">the task, opened</span>
      <span class="tt2">${e(t.title)}</span>
      <span class="trow2">due ${e(shortDayFmt.format(t.dueMs))}${
        t.hardMs !== undefined ? ` · hard deadline ${e(shortDayFmt.format(t.hardMs))}${late ? " — PLANNED AFTER IT" : ""}` : ""
      }${t.kind ? ` · ${e(t.kind)}` : ""} · ${t.source === "chadbuddy" ? "suggested by warmline" : "yours"}</span>
      ${prepEv ? `<span class="trow2">prepares: ${e(prepEv.title)} · ${e(railWhenFmt.format(Date.parse(prepEv.at)))}</span>` : ""}
      ${quote ? `<span class="tq">“${e(quote.length > 220 ? quote.slice(0, 220) + "…" : quote)}”</span>` : ""}
      ${t.cite && t.clientKey ? `<div class="citerow">${citeChips([t.cite], t.clientKey)}</div>` : ""}
      ${points ? `<span class="lbl">their key points</span>${points}` : ""}
      <div class="ctxacts">
        <button class="btn acc" data-act="task-done" data-task="${e(t.id)}">${t.done ? "○ Reopen" : "✓ Mark done"}</button>
        ${c ? `<button class="btn" data-act="open-client" data-client="${c.key}">Open ${e(c.name.split(" ")[0]!)}</button>` : ""}
        <button class="btn" data-act="task-remove" data-task="${e(t.id)}">✕ Remove</button>
      </div>
      <div class="tmrow">
        <input class="tdate" type="date" id="tmove-${e(t.id)}" value="${iso}" aria-label="New deadline for ${e(t.title)}">
        <button class="btn sm" data-act="task-move-to" data-task="${e(t.id)}">Move deadline</button>
      </div>
    </div>`;
}

/**
 * Today's dated work on the day page — checkable and clearable where the
 * advisor is already looking. Overdue rides along: it is today's load too.
 */
function agendaPlanStrip(): string {
  const today = startOfDay(nowMs());
  const overdue = tasks().filter((t) => !t.done && startOfDay(t.dueMs) < today);
  const due = tasksOn(today);
  const rows = [...overdue, ...due];
  if (rows.length === 0) return "";
  const open = rows.filter((t) => !t.done).length;
  return `
    <div class="aplan">
      <span class="lbl">today's work · ${open} open</span>
      ${rows
        .map(
          (t) => `
        <span class="apitem">
          ${taskChip(t, "task-sel")}
          <button class="trm" data-act="task-remove" data-task="${e(t.id)}" title="Remove task" aria-label="Remove task: ${e(t.title)}">✕</button>
        </span>`,
        )
        .join("")}
    </div>`;
}

/* ── the month ───────────────────────────────────────────────────
   A calendar the advisor can step through, shaded by how committed each day
   is. The day tab answers "where am I going next"; this answers the question
   that comes before booking anything — "what does that week already look
   like". */

/* The density machinery that used to live here — load minutes, hour steps,
   the four-step fill — is gone with the question it answered. The desk keeps
   its own copy in src/desk.ts, where "how much committed time" is still the
   right question to ask. */

const monthFmt = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" });

/** Monday-first, which is how a working week is read here. */
const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** How many entries fit in a cell before the rest become a count. */
const CHIPS_PER_CELL = 3;

const startOfDay = (ms: number): number => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/* ── importance, drawn ──────────────────────────────────────────────
   The heatmap changed its question. Density asked "how packed"; importance
   asks "how heavy" — and a day with one meeting with the biggest client on
   the book outranks four routine check-ins. The shade of a day is the weight
   of its heaviest meeting, never a sum, and *unrated* is shown as unrated:
   silently treating it as routine would make the map lie exactly where it
   matters most. */

const IMP_RANK: Record<Importance, number> = { routine: 1, important: 2, key: 3 };

/* One calm hue deepening. Key does not wear gold or red on purpose —
   importance is not alarm, and a heavy week must not read as an incident. */
const IMP_FILL: Record<Importance, string> = { routine: "8%", important: "19%", key: "32%" };

const impTint = (imp: Importance | null): string =>
  imp === null ? "transparent" : `color-mix(in oklab, var(--foam) ${IMP_FILL[imp]}, transparent)`;

/** A day's weight: its heaviest rated meeting, and whether any await rating. */
function dayImportance(list: CalendarEvent[]): { imp: Importance | null; unrated: boolean } {
  let imp: Importance | null = null;
  let unrated = false;
  for (const ev of list) {
    if (!BIG.has(ev.kind)) continue;
    if (ev.importance === undefined) {
      unrated = true;
      continue;
    }
    if (imp === null || IMP_RANK[ev.importance] > IMP_RANK[imp]) imp = ev.importance;
  }
  return { imp, unrated };
}

/**
 * What the book says this meeting is probably worth.
 *
 * The council review's decisive fix: an advisor with hundreds of clients will
 * not hand-rate every meeting, and a heatmap built on sparse voluntary tags
 * looks authoritative while lying. So the rating arrives pre-filled from data
 * the app already holds — how much the client has with you, whether anything
 * of theirs matures inside the window, how long their holdings have gone
 * without an update — and confirming accepts it in one click. The advisor
 * always outranks the suggestion; the suggestion only outranks silence.
 */
function suggestImportance(ev: CalendarEvent): Importance {
  if (!ev.withClient) return "routine";
  const book = (liveHoldings() as typeof holdings | null) ?? holdings;
  const theirs = book.filter((h) => h.client === ev.withClient);
  if (theirs.length === 0) return "routine";

  const total = theirs.reduce((n, h) => n + h.value, 0);
  const soonDays = (h: (typeof theirs)[number]): number | undefined =>
    h.maturesInDays !== undefined
      ? h.maturesInDays
      : h.maturesAtIso
        ? Math.ceil((Date.parse(h.maturesAtIso) - nowMs()) / 86_400_000)
        : undefined;
  const maturingSoon = theirs.some((h) => {
    const d = soonDays(h);
    return d !== undefined && d >= 0 && d <= 14;
  });
  const stale = theirs.some((h) => h.lastUpdateDaysAgo >= 90);

  if (maturingSoon || total >= 150_000) return "key";
  if (stale || total >= 50_000) return "important";
  return "routine";
}

/**
 * The three-way control. `cur` is what the advisor set; `suggested` is what
 * the book proposes when they have not — drawn dashed, never solid, because a
 * suggestion wearing the same ink as a decision would erase the difference.
 */
function impSeg(id: string, cur?: Importance, suggested?: Importance): string {
  return `<span class="impseg" role="group" aria-label="Importance">${IMPORTANCE.map(
    (v) =>
      `<button class="isb${cur === v ? " on" : cur === undefined && suggested === v ? " sug" : ""}" data-act="cal-set" data-ev="${e(id)}" data-imp="${v}">${v}</button>`,
  ).join("")}</span>`;
}

const IMP_LEGEND = `
  <div class="ramp">
    <span class="lbl">importance</span>
    <span class="sw" style="--fill:${impTint("routine")}"></span>
    <span class="sw" style="--fill:${impTint("important")}"></span>
    <span class="sw" style="--fill:${impTint("key")}"></span>
    <span class="rt">routine · important · key — meeting importance</span>
    <span class="lbl" style="margin-left:14px">tasks</span>
    <span class="sw" style="--fill:color-mix(in oklab, var(--mint) 16%, transparent)"></span>
    <span class="sw" style="--fill:color-mix(in oklab, var(--gold) 18%, transparent)"></span>
    <span class="sw" style="--fill:color-mix(in oklab, var(--love) 18%, transparent)"></span>
    <span class="rt">on track · due within a day · overdue — deeper = more tasks · ? = unrated</span>
  </div>`;

/**
 * The month, shaded by weight.
 *
 * Grid mechanics unchanged from the density era: lead/tail days of the
 * neighbouring months are holes, chips carry what is on the day, counts stay
 * as text. Only the meaning of the fill changed.
 */
function monthGrid(anchorMs: number, events: CalendarEvent[]): string {
  const first = new Date(anchorMs);
  first.setDate(1);
  first.setHours(0, 0, 0, 0);

  const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  // getDay() is Sunday-first; shift so Monday is column 0.
  const lead = (first.getDay() + 6) % 7;

  const today = startOfDay(nowMs());

  const byDay = new Map<number, CalendarEvent[]>();
  for (const ev of events) {
    const k = startOfDay(Date.parse(ev.at));
    const list = byDay.get(k);
    if (list) list.push(ev);
    else byDay.set(k, [ev]);
  }

  const cells: string[] = [];

  for (let i = 0; i < lead; i++) cells.push(`<span class="cell out" aria-hidden="true"></span>`);

  for (let d = 1; d <= daysInMonth; d++) {
    const at = new Date(first.getFullYear(), first.getMonth(), d).getTime();
    const list = (byDay.get(at) ?? []).filter(
      (ev) => state.calFilters.meetings || !BIG.has(ev.kind),
    );
    const { imp, unrated } = dayImportance(list);
    const isToday = at === today;
    const weekend = [5, 6].includes((new Date(at).getDay() + 6) % 7);

    const n = list.length;

    const chips = list
      .slice(0, CHIPS_PER_CELL)
      .map((x) => {
        const start = Date.parse(x.at);
        const heavy = x.kind === "meeting" || x.kind === "call";
        const who = x.withClient ? clientById(x.withClient.toLowerCase()).name.split(" ")[0] : "";
        return `<span class="chip${heavy ? " hv" : ""}${x.booking === "tentative" ? " tent" : ""}">
          <i>${e(hhmmOf(start))}</i>${e(who || x.title)}</span>`;
      })
      .join("");

    const over = n - CHIPS_PER_CELL;

    const cellTasks = tasksOn(at)
      .filter((t) => !t.done)
      .filter((t) =>
        t.kind === "email"
          ? state.calFilters.emails
          : t.kind === "outreach"
            ? state.calFilters.outreach
            : true,
      );

    const URG_RANK = { over: 4, today: 3, soon: 2, week: 1, far: 0 } as const;
    const worst = cellTasks.reduce<keyof typeof URG_RANK | null>((acc, t) => {
      const u = urgencyOf(t);
      return acc === null || URG_RANK[u] > URG_RANK[acc] ? u : acc;
    }, null);
    const taskTint =
      worst === null
        ? null
        : `color-mix(in oklab, ${
            worst === "over" ? "var(--love)" : worst === "today" || worst === "soon" ? "var(--gold)" : "var(--mint)"
          } ${Math.min(9 + cellTasks.length * 5, 26)}%, transparent)`;

    cells.push(`
      <button class="cell${isToday ? " today" : ""}${state.calDay === at ? " on" : ""}${weekend ? " wk" : ""}"
        data-act="cal-day" data-day="${at}" data-drop-day="${at}"
        style="--fill:${taskTint ?? impTint(imp)}"
        aria-current="${isToday ? "date" : "false"}"
        aria-label="${e(new Date(at).toDateString())}, ${n} ${n === 1 ? "entry" : "entries"}, ${cellTasks.length} task${cellTasks.length === 1 ? "" : "s"}">
        <span class="top">
          <span class="dn">${d}</span>
          ${unrated ? `<span class="unm" title="Has unrated meetings">?</span>` : ""}
          ${n ? `<span class="cn">${n}</span>` : ""}
        </span>
        <span class="chips">
          ${cellTasks.slice(0, 2).map(miniTask).join("")}
          ${cellTasks.length > 2 ? `<span class="more">+${cellTasks.length - 2} tasks</span>` : ""}
          ${chips}${over > 0 ? `<span class="more">+${over} more</span>` : ""}
        </span>
      </button>`);
  }

  const tail = (7 - ((lead + daysInMonth) % 7)) % 7;
  for (let i = 0; i < tail; i++) cells.push(`<span class="cell out" aria-hidden="true"></span>`);

  return `
    <div class="dow">${DOW.map((x) => `<span>${x}</span>`).join("")}</div>
    <div class="grid">${cells.join("")}</div>`;
}

/**
 * One day, drawn to scale.
 *
 * Blocks are positioned and sized by real time rather than listed, because the
 * thing worth seeing is the shape of the day — where the gaps are, and whether
 * two commitments are back to back. A list of five rows makes an hour and a
 * ten-minute call look the same size.
 */
function dayBlocks(dayMs: number, events: CalendarEvent[]): string {
  const day = startOfDay(dayMs);
  const list = events
    .filter((x) => startOfDay(Date.parse(x.at)) === day)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  if (list.length === 0) {
    return `
      <div class="empty">
        <span class="hero-h d" style="font-size:21px">Nothing booked</span>
        <span class="mt">No commitments on this day. Worth keeping some of it.</span>
      </div>`;
  }

  /* The window fits the day rather than assuming office hours: a 07:00 airport
     run and a 20:00 call both have to be inside it, and a fixed 09–18 scale
     would quietly clip them off the top or bottom of the column. */
  const starts = list.map((x) => Date.parse(x.at));
  const ends = list.map((x, i) => starts[i]! + x.minutes * 60_000);
  const from = Math.min(...starts, day + 8 * 3_600_000);
  const to = Math.max(...ends, day + 18 * 3_600_000);
  const span = to - from;

  const hours: string[] = [];
  for (let h = new Date(from).getHours(); h * 3_600_000 + day <= to; h++) {
    const at = day + h * 3_600_000;
    if (at < from) continue;
    hours.push(`<span class="hr" style="top:${((at - from) / span) * 100}%">${String(h).padStart(2, "0")}</span>`);
  }

  /**
   * Side by side when they overlap.
   *
   * A real calendar has a call inside a travel block and a meeting that runs
   * into the next one; drawn full width they cover each other and the one
   * underneath simply is not there. Lanes are assigned greedily in start order
   * — the first lane whose last block has already ended — which is what every
   * calendar does and is right for the handful of overlaps a day can hold.
   */
  const laneEnds: number[] = [];
  const lane = starts.map((start, i) => {
    const free = laneEnds.findIndex((endsAt) => endsAt <= start);
    const at = free === -1 ? laneEnds.length : free;
    laneEnds[at] = ends[i]!;
    return at;
  });
  const lanes = Math.max(1, laneEnds.length);

  const blocks = list
    .map((x, i) => {
      const top = ((starts[i]! - from) / span) * 100;
      const height = ((ends[i]! - starts[i]!) / span) * 100;
      const width = 100 / lanes;
      const left = lane[i]! * width;
      const c = x.withClient ? clientById(x.withClient.toLowerCase()) : null;
      const heavy = x.kind === "meeting" || x.kind === "call";

      return `
        <button class="blk${heavy ? " hv" : ""}${x.booking === "tentative" ? " tent" : ""}"
          style="top:${top}%;height:${Math.max(height, 4)}%;left:${left}%;width:calc(${width}% - 3px)"
          ${c ? `data-act="open-client" data-client="${c.key}"` : `data-act="noop"`}
          aria-label="${e(x.title)} at ${e(hhmmOf(starts[i]!))}">
          <span class="bt">${e(hhmmOf(starts[i]!))}</span>
          <span class="bn">${e(SLOT_GLYPH[x.kind] ?? "◍")} ${e(x.title)}</span>
          ${x.where ? `<span class="bw">${e(x.where)}</span>` : ""}
        </button>`;
    })
    .join("");

  return `<div class="track">${hours.join("")}<div class="blocks">${blocks}</div></div>`;
}

/* ── the calendar page: one main view, the other summoned ──────────
   Week and month never share the row. Whichever the advisor made main takes
   the page; the other slides over it on demand and gets out. Clicking any
   day — a week column head or a month cell — becomes the single-day page.
   To the right, the confirm rail: every meeting Warmline created from a
   thread, and every meeting that arrived from Google sync unrated, queues
   there until a person has decided what it is. Nothing reaches the heatmap
   unrated without having been asked about once. */

const DAY_MS = 86_400_000;

/**
 * "Prepare a day before", made mechanical.
 *
 * Rating a meeting key is the advisor saying this one deserves preparation —
 * so the preparation appears as a dated task the day before, with the meeting
 * itself as the hard deadline underneath. One per meeting, ref-deduped; done
 * or dragged, it is theirs from then on.
 */
function prepTaskFor(eventId: string): void {
  const ev = findCalEvent(eventId);
  if (!ev || !BIG.has(ev.kind)) return;
  const start = Date.parse(ev.at);
  if (start <= nowMs()) return;
  const dayBefore = Math.max(startOfDay(nowMs()), startOfDay(start) - 86_400_000);
  void taskCreate({
    title: `Prep — ${ev.title}`,
    dueMs: dayBefore + 12 * 3_600_000,
    hardMs: start,
    ...(ev.withClient ? { clientKey: ev.withClient } : {}),
    ref: `prep:${ev.id}`,
    source: "chadbuddy",
  }).then(() => render());
}

function findCalEvent(id: string): CalendarEvent | undefined {
  return (
    calendarWeek().find((x) => x.id === id) ??
    calendarMonth().find((x) => x.id === id) ??
    calendarDay().find((x) => x.id === id)
  );
}

const dayTitleFmt = new Intl.DateTimeFormat("en-GB", {
  weekday: "long", day: "numeric", month: "long", timeZone: "Asia/Kuala_Lumpur",
});
const shortDayFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", timeZone: "Asia/Kuala_Lumpur",
});
const railWhenFmt = new Intl.DateTimeFormat("en-GB", {
  weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  hour12: false, timeZone: "Asia/Kuala_Lumpur",
});

/**
 * A task, wherever the calendar draws one.
 *
 * The chip is the drag handle; the circle is the done toggle. Urgency is the
 * chip's own colour — closer to the deadline, darker gold; overdue wears the
 * alarm red nothing else on the calendar is allowed to. Day fills keep
 * meaning importance: two signals, two surfaces, no fight.
 */
/**
 * The month-cell variant: same look, no controls. A cell is a <button>, and
 * a button inside a button is where the HTML parser closes the outer one
 * early and the grid falls apart — so in cells the chip is spans only,
 * still draggable, and the day page carries the toggles.
 */
/**
 * The words the chip colours stand for. Overdue, today and soon used to differ
 * by fill alone, which a screen reader cannot hear and some eyes cannot tell
 * apart (WCAG 1.4.1). The name always carries the word; the full chip also
 * shows the two words that change what to do next.
 */
const DUE_WORD: Record<Urgency, string> = { over: "overdue", today: "due today", soon: "due tomorrow", week: "", far: "" };
function chipName(t: Task): string {
  const due = t.done ? "done" : DUE_WORD[urgencyOf(t)];
  return `${t.title}${due ? `, ${due}` : ""}`;
}

function miniTask(t: Task): string {
  const late = t.hardMs !== undefined && startOfDay(t.dueMs) > startOfDay(t.hardMs);
  return `
    <span class="tchip mini urg-${urgencyOf(t)}${t.done ? " tdone" : ""}" draggable="true"
      data-task="${e(t.id)}" data-act="task-ref" title="${e(chipName(t))}"
      role="button" tabindex="0" aria-label="${e(chipName(t))}">
      <span class="tt">${e(t.title)}</span>
      ${late ? `<span class="tlate">!</span>` : ""}
    </span>`;
}

function taskChip(t: Task, act: "task-ref" | "task-sel" = "task-ref"): string {
  const late = t.hardMs !== undefined && startOfDay(t.dueMs) > startOfDay(t.hardMs);
  return `
    <div class="tchip urg-${urgencyOf(t)}${t.done ? " tdone" : ""}" draggable="true"
      data-task="${e(t.id)}" data-act="${act}" role="button" tabindex="0" aria-label="${e(chipName(t))}"
      title="${e(t.title)}${late ? " — planned AFTER the hard deadline" : ""}${t.cite ? " — click for the message behind it" : ""}">
      <button class="tk" data-act="task-done" data-task="${e(t.id)}"
        aria-label="${t.done ? "Reopen" : "Mark done"}">${t.done ? "✓" : "○"}</button>
      <span class="tt">${e(t.title)}</span>
      ${!t.done && (urgencyOf(t) === "over" || urgencyOf(t) === "today")
        ? `<span class="tdue" aria-hidden="true">${urgencyOf(t) === "over" ? "overdue" : "today"}</span>`
        : ""}
      ${late ? `<span class="tlate" title="Past the hard deadline underneath">!</span>` : ""}
    </div>`;
}



function weekTitle(anchor: number): string {
  return `${shortDayFmt.format(anchor)} – ${shortDayFmt.format(anchor + 6 * DAY_MS)}`;
}

/**
 * The week: Mon–Sun in a line, hours down the side, blocks to real time.
 *
 * One shared hour window across all seven days, fitted to the events rather
 * than assumed — a 07:00 flight and a 20:00 call must both be inside it, and
 * a fixed 9-to-6 would clip them silently.
 */
function weekGrid(anchor: number): string {
  const events = calendarWeek().filter((ev) => state.calFilters.meetings || !BIG.has(ev.kind));
  const today = startOfDay(nowMs());

  let from = 8 * 60;
  let to = 18 * 60;
  for (const ev of events) {
    const start = Date.parse(ev.at);
    const m0 = Math.round((start - startOfDay(start)) / 60_000);
    from = Math.min(from, Math.floor(m0 / 60) * 60);
    to = Math.max(to, Math.ceil((m0 + ev.minutes) / 60) * 60);
  }
  const span = to - from;

  const hours: string[] = [];
  for (let h = from; h <= to; h += 60) {
    hours.push(`<span class="whr" style="top:${(((h - from) / span) * 100).toFixed(2)}%">${String(Math.floor(h / 60)).padStart(2, "0")}</span>`);
  }

  const cols = Array.from({ length: 7 }, (_, i) => {
    // Malaysia has no DST, so day arithmetic in plain milliseconds is exact.
    const day = anchor + i * DAY_MS;
    const list = events
      .filter((x) => startOfDay(Date.parse(x.at)) === day)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

    /* Same greedy lanes as the day view: first lane whose last block ended. */
    const starts = list.map((x) => Date.parse(x.at));
    const ends = list.map((x, j) => starts[j]! + x.minutes * 60_000);
    const laneEnds: number[] = [];
    const lane = starts.map((start, j) => {
      const free = laneEnds.findIndex((endsAt) => endsAt <= start);
      const at = free === -1 ? laneEnds.length : free;
      laneEnds[at] = ends[j]!;
      return at;
    });
    const lanes = Math.max(1, laneEnds.length);

    const blocks = list
      .map((x, j) => {
        const m0 = Math.round((starts[j]! - day) / 60_000);
        const top = ((m0 - from) / span) * 100;
        const height = Math.max((x.minutes / span) * 100, 3.4);
        const width = 100 / lanes;
        const big = BIG.has(x.kind);
        const impClass = !big ? " own" : x.importance ? ` imp-${x.importance[0]}` : " imp-u";

        /* The dot is the weekly adjust control: tap to cycle the rating in
           place. Everything else on the block opens the day. */
        const dot = big
          ? `<button class="impdot" data-act="cal-rate" data-ev="${e(x.id)}"
               title="${x.importance ?? "unrated"} — tap to change">${x.importance ? "●" : "?"}</button>`
          : "";

        return `
          <div class="wblk${impClass}${x.booking === "tentative" ? " tent" : ""}"
            data-act="cal-day" data-day="${day}"
            style="top:${top.toFixed(2)}%;height:${height.toFixed(2)}%;left:${(lane[j]! * width).toFixed(2)}%;width:calc(${width.toFixed(2)}% - 2px)">
            ${dot}
            <span class="bt">${e(hhmmOf(starts[j]!))}</span>
            <span class="bn">${e(x.title)}</span>
          </div>`;
      })
      .join("");

    const dayTasks = tasksOn(day).filter((t) =>
      t.kind === "email"
        ? state.calFilters.emails
        : t.kind === "outreach"
          ? state.calFilters.outreach
          : true,
    );
    return `
      <div class="wcol${day === today ? " today" : ""}" data-drop-day="${day}">
        <button class="whead" data-act="cal-day" data-day="${day}">
          <span class="wd">${DOW[i]}</span><span class="wn">${new Date(day).getDate()}</span>
          ${dayTasks.filter((t) => !t.done).length ? `<span class="wtc">${dayTasks.filter((t) => !t.done).length}</span>` : ""}
        </button>
        <div class="wtasks">${dayTasks.map((t) => taskChip(t)).join("")}</div>
        <div class="wtrack">${blocks}</div>
      </div>`;
  }).join("");

  return `
    <div class="wgrid">
      <div class="wrail">${hours.join("")}</div>
      ${cols}
    </div>`;
}

/**
 * Day · Week · Month — one switch, the way Apple Calendar does it.
 *
 * Hick's law: "day" used to be its own tab and month a pop-over with a "Make
 * main" button, so seeing time meant choosing between three different
 * mechanisms in two places. Now it is one tab and one control, a pattern
 * every calendar user already knows (consistency and standards). The day
 * segment is the old day page, unchanged.
 */
function calSegment(on: "today" | "day" | "week" | "month"): string {
  const cur = on === "day" ? "today" : on;
  const seg = (v: "today" | "week" | "month", label: string) =>
    `<button data-act="cal-seg" data-seg="${v}" aria-current="${cur === v}">${label}</button>`;
  return `<div class="seg2" role="group" aria-label="Plan view">${seg("today", "Today")}${seg("week", "Week")}${seg("month", "Month")}</div>`;
}

function weekMain(): string {
  const anchor = state.wk ?? mondayOf(nowMs());
  return `
    <div class="mnav">
      <span class="hero-h d" style="font-size:21px">${e(weekTitle(anchor))}</span>
      <button class="ico" data-act="wk-step" data-by="-1" aria-label="Previous week">‹</button>
      <button class="btn" data-act="wk-step" data-by="0">Today</button>
      <button class="ico" data-act="wk-step" data-by="1" aria-label="Next week">›</button>
      ${calSegment("week")}
    </div>
    ${weekGrid(anchor)}
    ${IMP_LEGEND}`;
}

function monthMain(): string {
  const anchor = state.month ?? nowMs();
  const events = calendarMonth();
  return `
    <div class="mnav">
      <span class="hero-h d" style="font-size:21px">${e(monthFmt.format(anchor))}</span>
      <button class="ico" data-act="month-step" data-by="-1" aria-label="Previous month">‹</button>
      <button class="btn" data-act="month-step" data-by="0">Today</button>
      <button class="ico" data-act="month-step" data-by="1" aria-label="Next month">›</button>
      ${calSegment("month")}
    </div>
    ${monthGrid(anchor, events)}
    ${IMP_LEGEND}`;
}

/**
 * The other view, summoned over the main one.
 *
 * Escape stays sacred — one press still exits the dashboard, a rule fought
 * for and kept. The overlay closes on the backdrop or the ✕ instead.
 */
function calOverlay(): string {
  const other = state.calView === "month" ? "week" : "month";
  const inner =
    other === "month"
      ? `<div class="mnav">
          <span class="hero-h d" style="font-size:17px">${e(monthFmt.format(state.month ?? nowMs()))}</span>
          <button class="ico" data-act="month-step" data-by="-1" aria-label="Previous month">‹</button>
          <button class="btn" data-act="month-step" data-by="0">Today</button>
          <button class="ico" data-act="month-step" data-by="1" aria-label="Next month">›</button>
          <button class="btn" data-act="cal-view" data-view="month">Make main</button>
          <button class="ico" data-act="cal-over" style="margin-left:auto" aria-label="Close">✕</button>
        </div>
        <div class="covrow">
          <div class="covmain">${monthGrid(state.month ?? nowMs(), calendarMonth())}</div>
          <div class="covside sc">${calFilterCard()}${calAdviceCard()}${needsReviewCard()}</div>
        </div>`
      : `<div class="mnav">
          <span class="hero-h d" style="font-size:17px">${e(weekTitle(state.wk ?? mondayOf(nowMs())))}</span>
          <button class="ico" data-act="wk-step" data-by="-1" aria-label="Previous week">‹</button>
          <button class="btn" data-act="wk-step" data-by="0">Today</button>
          <button class="ico" data-act="wk-step" data-by="1" aria-label="Next week">›</button>
          <button class="btn" data-act="cal-view" data-view="week">Make main</button>
          <button class="ico" data-act="cal-over" style="margin-left:auto" aria-label="Close">✕</button>
        </div>
        ${weekGrid(state.wk ?? mondayOf(nowMs()))}`;

  return `
    <div class="calover">
      <div class="covback" data-act="cal-over"></div>
      <div class="covpanel">${inner}</div>
    </div>`;
}

/* ── the confirm rail ─────────────────────────────────────────────── */

/** What still needs a person: tentative bookings, and unrated meetings. */
function pendingEvents(): CalendarEvent[] {
  const seen = new Map<string, CalendarEvent>();
  for (const ev of [...calendarWeek(), ...calendarMonth(), ...calendarDay()]) seen.set(ev.id, ev);
  const now = nowMs();
  return [...seen.values()]
    .filter((ev) => BIG.has(ev.kind))
    .filter(
      (ev) =>
        ev.booking === "tentative" ||
        (ev.importance === undefined && Date.parse(ev.at) + ev.minutes * 60_000 > now),
    )
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

const RAIL_CAP = 4;

/**
 * One card per decision. Two sources, one queue: a block Warmline read out
 * of a thread (tentative, cited), and a meeting that arrived from Google sync
 * without a rating — booked on the phone, added by hand, either way nobody
 * has said how much it matters yet.
 *
 * The prep field lives here because the confirm moment is when the advisor
 * knows why the meeting exists. A note typed later is a chore; the same note
 * typed now is just finishing the thought.
 */
function railCard(ev: CalendarEvent): string {
  const tent = ev.booking === "tentative";
  const who = ev.withClient ? clientById(ev.withClient.toLowerCase()).name : ev.withName;
  const ai = ev.prepAi ?? [];

  return `
    <div class="ccard${tent ? " tent" : ""}">
      <span class="lbl" style="color:${tent ? "var(--iris)" : "var(--t3)"}">${tent ? "pencilled in — confirm it" : "new — rate it"}</span>
      <span class="ct">${e(ev.title)}</span>
      <span class="cw">${e(railWhenFmt.format(Date.parse(ev.at)))} · ${ev.minutes} min${who ? ` · ${e(who)}` : ""}</span>
      ${
        tent && ev.inferredFrom && ev.withClient
          ? `<div class="citerow">${citeChips([ev.inferredFrom.cite], ev.withClient)}</div>`
          : ""
      }
      ${impSeg(ev.id, ev.importance, suggestImportance(ev))}
      ${
        ev.importance === undefined
          ? `<span class="sughint">suggested from their book — tap to change</span>`
          : ""
      }
      ${railPrep(ev, ai)}
      <textarea class="prepin" id="prep-${e(ev.id)}" rows="2" data-keep aria-label="Your prep note"
        placeholder="Your prep note — what to have ready">${e(ev.prepUser ?? "")}</textarea>
      <div class="ctxacts">
        ${
          tent
            ? `<button class="btn acc" data-act="rail-confirm" data-ev="${e(ev.id)}">Confirm</button>
               <button class="btn" data-act="rail-drop" data-ev="${e(ev.id)}">Remove</button>`
            : `<button class="btn acc" data-act="rail-save" data-ev="${e(ev.id)}">Save</button>`
        }
      </div>
    </div>`;
}

/**
 * The prep bullets on a rail card: the model's, when live — it reads the
 * client's actual recent messages server-side — with whatever the event
 * already carried as the instant fallback.
 */
function railPrep(ev: CalendarEvent, carried: string[]): string {
  let lines = carried;
  let label = "warmline suggests";
  const req = {
    kind: "prep",
    facts: `Meeting: ${ev.title}, ${new Date(Date.parse(ev.at)).toString().slice(0, 21)}, ${ev.minutes} minutes.`,
    ask: "2-3 prep bullets for this meeting, one short line each, grounded in what the client has actually said recently.",
    ...(ev.withClient ? { key: ev.withClient } : {}),
  };
  const aiRes = aiText(`prep:${ev.id}`, req);
  if (aiRes.status === "ready" && aiRes.text) {
    lines = aiRes.text.split("\n").map((x) => x.replace(/^[-•▢\s]+/, "").trim()).filter(Boolean).slice(0, 3);
    label = "warmline suggests · from their messages";
  } else if (aiRes.status === "pending" && lines.length === 0) {
    return `<div class="aiprep"><span class="lbl" style="color:var(--iris)">Warmline is reading the thread…</span></div>`;
  }
  if (lines.length === 0) return "";
  return `<div class="aiprep"><span class="lbl" style="color:var(--iris)">${e(label)}</span>
    ${lines.map((p) => `<span class="prep">▢ ${e(p)}</span>`).join("")}</div>`;
}

/* ── the calendar sidebar ─────────────────────────────────────────
   Three cards in the order a glance wants them: what the month is showing
   (the filters), what Warmline makes of the load (advice that recomputes
   from the real calendar and task book every render), and what waits for a
   verdict — the model's suggested tasks, the next deadlines, and then the
   meetings nobody has rated yet. */

const FILTER_META: Array<{ f: "meetings" | "emails" | "outreach"; glyph: string; label: string }> = [
  { f: "meetings", glyph: "◍", label: "meetings & appointments" },
  { f: "emails", glyph: "✉", label: "email work" },
  { f: "outreach", glyph: "☏", label: "client outreach" },
];

function calFilterCard(): string {
  return `
    <div class="scard">
      <span class="lbl">show on the calendar</span>
      ${FILTER_META.map(({ f, glyph, label }) => {
        const on = state.calFilters[f];
        return `
          <button class="frow" data-act="cal-filter" data-f="${f}" aria-pressed="${on}">
            <span class="fg">${glyph}</span>
            <span class="fl">${label}</span>
            <span class="fpill${on ? " on" : ""}">${on ? "on" : "off"}</span>
          </button>`;
      }).join("")}
    </div>`;
}

/**
 * Warmline on the load. Every clause of the fallback sentence is a computed
 * fact; when live, the model rephrases those same facts — the digit-guard in
 * convex/agent.ts refuses any figure the facts block does not contain, so
 * the polish can never smuggle in a number.
 */
function calAdviceCard(): string {
  const today = startOfDay(nowMs());
  const seen = new Map<string, CalendarEvent>();
  for (const ev of [...calendarWeek(), ...calendarMonth(), ...calendarDay()]) seen.set(ev.id, ev);
  const events = [...seen.values()].filter((ev) => BIG.has(ev.kind) && ev.booking !== "cancelled");

  const todays = events.filter((ev) => startOfDay(Date.parse(ev.at)) === today);
  const bookedMin = todays.reduce((n, ev) => n + ev.minutes, 0);
  const undone = tasks().filter((t) => !t.done);
  const overdue = undone.filter((t) => startOfDay(t.dueMs) < today).length;
  const dueToday = undone.filter((t) => startOfDay(t.dueMs) === today).length;
  const week = undone.filter((t) => {
    const d = startOfDay(t.dueMs);
    return d > today && d <= today + 7 * DAY_MS;
  }).length;

  // The heaviest day ahead, by real committed minutes — not by row count.
  const load = new Map<number, number>();
  for (const ev of events) {
    const d = startOfDay(Date.parse(ev.at));
    if (d > today && d <= today + 7 * DAY_MS) load.set(d, (load.get(d) ?? 0) + ev.minutes);
  }
  const busiest = [...load.entries()].sort((a, b) => b[1] - a[1])[0];

  const hard = undone
    .filter((t) => t.hardMs !== undefined && t.hardMs >= today)
    .sort((a, b) => (a.hardMs ?? 0) - (b.hardMs ?? 0))[0];

  const bits: string[] = [
    todays.length === 0
      ? "No meetings booked today"
      : `${todays.length} meeting${todays.length === 1 ? "" : "s"} today, ${bookedMin} min committed`,
  ];
  if (dueToday > 0) bits.push(`${dueToday} task${dueToday === 1 ? "" : "s"} due today`);
  if (overdue > 0) bits.push(`${overdue} overdue`);
  if (week > 0) bits.push(`${week} due this week`);
  let tail = "";
  if (busiest) tail += ` Heaviest day ahead: ${shortDayFmt.format(busiest[0])}, ${busiest[1]} min booked.`;
  if (hard?.hardMs !== undefined) tail += ` Nearest hard deadline: ${shortDayFmt.format(hard.hardMs)} — ${hard.title}.`;
  const template = `${bits.join(" · ")}.${tail}`;

  const facts =
    `meetings_today=${todays.length}; minutes_committed_today=${bookedMin}; tasks_due_today=${dueToday}; ` +
    `tasks_overdue=${overdue}; tasks_due_within_7_days=${week}` +
    (busiest ? `; heaviest_day_ahead=${shortDayFmt.format(busiest[0])} with ${busiest[1]} minutes booked` : "") +
    (hard?.hardMs !== undefined ? `; nearest_hard_deadline=${shortDayFmt.format(hard.hardMs)} for "${hard.title}"` : "");

  const ai = aiText(`calads:${today}:${todays.length}:${bookedMin}:${dueToday}:${overdue}:${week}`, {
    kind: "calendar",
    facts,
    ask: "In two short sentences, tell the advisor how loaded today and the coming week are and what to protect or move first. Plain speech, no list, no greeting.",
  });

  const text = ai.status === "ready" && ai.text ? ai.text : template;
  const label =
    ai.status === "ready"
      ? "Warmline · from your calendar & plan"
      : ai.status === "pending"
        ? "Warmline is reading your calendar…"
        : "from your calendar & plan";

  return `
    <div class="scard aicard">
      <span class="lbl" style="color:var(--iris)">${e(label)}</span>
      <p class="advice">${e(text)}</p>
    </div>`;
}

/**
 * The review queue: dated work the model read out of the chats, waiting for
 * a person — then the next deadlines regardless of source. Accept files the
 * task; dismiss is remembered so the same reading cannot come back.
 */
function needsReviewCard(): string {
  const suggs = suggestions();
  const today = startOfDay(nowMs());
  const next = tasks()
    .filter((t) => !t.done)
    .sort((a, b) => a.dueMs - b.dueMs)
    .slice(0, 5);

  const sRows = suggs
    .slice(0, 4)
    .map((s) => {
      const who = clientById(s.clientKey.toLowerCase()).name.split(" ")[0]!;
      return `
      <div class="srow">
        <span class="st2">${e(s.title)}</span>
        <span class="sw2">${e(who)} · due ${e(shortDayFmt.format(s.dueMs))}${s.kind ? ` · ${e(s.kind)}` : ""}</span>
        <span class="swhy">${e(s.why)}</span>
        ${s.cite ? `<div class="citerow">${citeChips([s.cite], s.clientKey)}</div>` : ""}
        <div class="ctxacts">
          <button class="btn acc sm" data-act="sugg-accept" data-sugg="${e(s.id)}">✓ Add to plan</button>
          <button class="btn sm" data-act="sugg-dismiss" data-sugg="${e(s.id)}">✕ No</button>
          ${
            s.kind === "email"
              ? `<button class="btn sm" data-act="ext-gmail" data-client="${s.clientKey}">↗ Gmail</button>`
              : s.clientKey && chatLink(s.clientKey)
                ? `<button class="btn sm" data-act="ext-tg" data-client="${s.clientKey}">↗ ${e(chatAppOf(s.clientKey))}</button>`
                : ""
          }
        </div>
      </div>`;
    })
    .join("");

  const nRows = next
    .map((t) => {
      const d = startOfDay(t.dueMs);
      const when =
        d < today
          ? `<b class="odue">${e(shortDayFmt.format(t.dueMs))} — overdue</b>`
          : e(shortDayFmt.format(t.dueMs));
      const who = t.clientKey ? ` · ${e(clientById(t.clientKey.toLowerCase()).name.split(" ")[0]!)}` : "";
      return `
      <div class="nxrow">
        <button class="tk2" data-act="task-done" data-task="${e(t.id)}" aria-label="Mark done">○</button>
        <button class="nxgo" data-act="cal-day" data-day="${d}">
          <span class="nxt">${e(t.title)}</span>
          <span class="nxw">${when}${who}</span>
        </button>
        <button class="trm" data-act="task-remove" data-task="${e(t.id)}" title="Remove task" aria-label="Remove task: ${e(t.title)}">✕</button>
      </div>`;
    })
    .join("");

  return `
    <div class="scard">
      <div class="rhead">
        <span class="lbl">needs review</span>
        ${suggs.length ? `<span class="fig">${suggs.length}</span>` : ""}
        <button class="btn sm" data-act="sugg-run" style="margin-left:auto" title="Read the chats for new dated work">⟳ re-read</button>
      </div>
      ${sRows || `<span class="sempty">Nothing suggested right now — Warmline reads the chats every half hour and only proposes work the client's own words call for.</span>`}
      ${suggs.length > 4 ? `<span class="dmore">+${suggs.length - 4} more suggested</span>` : ""}
      <span class="lbl" style="margin-top:8px">next due</span>
      ${nRows || `<span class="sempty">No open dated work. Genuinely clear.</span>`}
    </div>`;
}

function calSide(): string {
  const pending = pendingEvents();
  const more = pending.length - RAIL_CAP;
  return `
    <div class="crail sc">
      ${calFilterCard()}
      ${calAdviceCard()}
      ${needsReviewCard()}
      ${
        pending.length > 0
          ? `<span class="lbl">needs deciding · ${pending.length}</span>
      ${pending.slice(0, RAIL_CAP).map(railCard).join("")}
      ${more > 0 ? `<span class="dmore">+${more} more, oldest first</span>` : ""}`
          : ""
      }
    </div>`;
}

/* ── the single-day page ──────────────────────────────────────────── */

/** Every event any view has fetched, one per id. */
function allCalEvents(): CalendarEvent[] {
  const seen = new Map<string, CalendarEvent>();
  for (const ev of [...calendarMonth(), ...calendarWeek(), ...calendarDay()]) seen.set(ev.id, ev);
  return [...seen.values()];
}

function daySlotCards(dayMs: number, events: CalendarEvent[]): string {
  const list = events
    .filter((x) => startOfDay(Date.parse(x.at)) === startOfDay(dayMs))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  return list
    .filter((x) => BIG.has(x.kind))
    .map((x) => {
      const tent = x.booking === "tentative";
      const ai = x.prepAi ?? [];
      return `
        <div class="dslot${tent ? " tent" : ""}">
          <div class="dsl">
            <span class="kind">${e(SLOT_GLYPH[x.kind] ?? "◍")} ${e(x.kind)}</span>
            <span class="dst">${e(x.title)}</span>
            <span class="dsw">${e(hhmmOf(Date.parse(x.at)))} · ${x.minutes} min${x.where ? ` · ${e(x.where)}` : ""}</span>
          </div>
          ${impSeg(x.id, x.importance)}
          ${
            ai.length
              ? `<div class="aiprep"><span class="lbl" style="color:var(--iris)">Warmline suggests</span>
                  ${ai.map((p) => `<span class="prep">▢ ${e(p)}</span>`).join("")}</div>`
              : ""
          }
          <textarea class="prepin" id="prep-${e(x.id)}" rows="2" data-keep aria-label="Your prep note"
            placeholder="Your prep note">${e(x.prepUser ?? "")}</textarea>
          <div class="ctxacts">
            ${
              tent
                ? `<button class="btn acc" data-act="rail-confirm" data-ev="${e(x.id)}">Confirm</button>
                   <button class="btn" data-act="rail-drop" data-ev="${e(x.id)}">Remove</button>`
                : `<button class="btn" data-act="rail-save" data-ev="${e(x.id)}">Save note</button>`
            }
            ${x.withClient ? `<button class="btn" data-act="open-client" data-client="${x.withClient}">Open ${e(clientById(x.withClient.toLowerCase()).name.split(" ")[0]!)}</button>` : ""}
          </div>
        </div>`;
    })
    .join("");
}

function dayPage(dayMs: number): string {
  const events = allCalEvents();
  const slots = daySlotCards(dayMs, events);

  return `
    <div class="page fixed">
      <div class="qhead" style="flex-direction:row;align-items:baseline;gap:14px">
        <button class="btn" data-act="cal-back">‹ ${state.calView === "month" ? "Month" : "Week"}</button>
        <span class="hero-h d">${e(dayTitleFmt.format(dayMs))}</span>
      </div>
      <div class="daycols2">
        <div class="dayside sc">${dayBlocks(dayMs, events)}</div>
        <div class="dayslots sc">
          ${state.taskSel !== null ? taskContext(state.taskSel) : ""}
          ${dayPlan(dayMs)}
          ${slots || `<div class="empty"><span class="hero-h d" style="font-size:21px">No meetings</span><span class="mt">Own time only. Worth protecting.</span></div>`}
        </div>
      </div>
    </div>`;
}

/**
 * The day's dated work, checkable and extendable in place.
 *
 * The quick-add asks for exactly two things — what, and by when — because a
 * task here is only legal with a date. Anything undated belongs on the desk,
 * and the desk already has it.
 */
function dayPlan(dayMs: number): string {
  const today0 = startOfDay(nowMs());
  const base = tasksOn(dayMs);
  // On today's page the overdue rides along — it is today's load too, and
  // hiding it on the one page the contract links to would strand it.
  const list =
    startOfDay(dayMs) === today0
      ? [...tasks().filter((t) => !t.done && startOfDay(t.dueMs) < today0), ...base]
      : base;
  const iso = new Date(startOfDay(dayMs) + 12 * 3_600_000).toISOString().slice(0, 10);
  return `
    <div class="dtasks" data-drop-day="${startOfDay(dayMs)}">
      <span class="lbl">the plan — finish these and the day is clear</span>
      ${list.map((t) => `
        <div class="trow${t.done ? " tdone" : ""}">
          ${taskChip(t, "task-sel")}
          ${t.hardMs !== undefined ? `<span class="thard">hard: ${e(shortDayFmt.format(t.hardMs))}</span>` : ""}
          ${t.clientKey ? `<button class="btn sm" data-act="open-client" data-client="${t.clientKey}">${e(clientById(t.clientKey.toLowerCase()).name.split(" ")[0]!)}</button>` : ""}
          <button class="trm" data-act="task-remove" data-task="${e(t.id)}" title="Remove task" aria-label="Remove task: ${e(t.title)}">✕</button>
        </div>`).join("")}
      <div class="taddrow">
        <input class="tadd" id="taskbox" type="text" data-keep aria-label="New dated task" placeholder="Add dated work — what must be done…">
        <input class="tdate" id="taskdate" type="date" value="${iso}" aria-label="Due date">
        <button class="btn acc sm" data-act="task-add">Add</button>
      </div>
    </div>`;
}

/* ── Plan · Today: the day contract ─────────────────────────────────
   An advisor always has thirty things in flight; the calendar's job is to say
   which few are today's, in what order, what it costs to leave each one, and
   when they will be on top of it. Finish these and the day is genuinely done
   — not "done until you remember something". */

let planWasClear: boolean | null = null;

function planToday(): string {
  const today = startOfDay(nowMs());
  const dos = mustDos();
  const { done, total } = todayTotal();
  const mins = dos.reduce((n, t) => n + estMin(t), 0);
  const fit = fitToday();
  const clear = dos.length === 0;
  /* The one earned moment: the burst plays on the render where the day
     becomes clear, never on every repaint of an already-clear day. */
  const burstNow = clear && planWasClear === false;
  planWasClear = clear;

  const firstOf = (k?: ClientKey): string => (k ? (findClient(k.toLowerCase())?.name.split(" ")[0] ?? "") : "");
  const waitingNames = [...new Set(dos.map((t) => firstOf(t.clientKey)).filter((n) => n !== ""))];
  const loadOn = (day: number): number =>
    day === today ? mins : tasks().filter((t) => !t.done && startOfDay(t.dueMs) === day).reduce((n, t) => n + estMin(t), 0);
  const tomorrow = loadOn(today + DAY_MS);

  const burst = burstNow
    ? `<span class="p-burst" aria-hidden="true">${Array.from({ length: 14 }, (_, i) => {
        const a = (i / 14) * Math.PI * 2;
        return `<i style="--x:${Math.round(Math.cos(a) * 90)}px;--y:${Math.round(Math.sin(a) * 70)}px;animation-delay:${i * 12}ms"></i>`;
      }).join("")}</span>`
    : "";

  const verdict = `
    <section class="p-verdict${clear ? " clear" : ""}" aria-live="polite">${burst}
      <span class="say">${
        clear
          ? `You’re on top of everything until ${e(nextDueDay())}.`
          : `${dos.length} thing${dos.length === 1 ? "" : "s"} and nobody’s left waiting on you today.`
      }</span>
      <span class="meta">${
        clear
          ? "Nothing slips if you stop now. Warmline will tap you if a client needs you."
          : `About ${fmtMin(mins)} · done by ${e(clearByText(fit))} in today’s free time · then free until ${e(nextDueDay())}`
      }</span>
      <span class="p-track" role="img" aria-label="${done} of ${total} done"><i style="width:${total ? (done / total) * 100 : 100}%"></i></span>
    </section>`;

  const ifs = `
    <div class="p-ifs">
      <div class="p-if ${clear ? "go" : "stop"}"><span class="k">If you stop now</span><span class="v">${
        clear
          ? "Nothing carries over."
          : `Tomorrow starts ${dos.length} behind${waitingNames.length ? ` · ${e(waitingNames.slice(0, 2).join(" and "))} still waiting` : ""}`
      }</span></div>
      <div class="p-if go"><span class="k">If you finish ${clear ? "" : `these ${dos.length}`}</span><span class="v">${
        tomorrow > 0 ? `Tomorrow is ${tomorrow > 90 ? "full" : "light"} · about ${fmtMin(tomorrow)}` : "Tomorrow is free"
      }</span></div>
    </div>`;

  const horizon = `<div class="p-horizon">${[0, 1, 2, 3]
    .map((i) => {
      const day = today + i * DAY_MS;
      const m = loadOn(day);
      const cls = m === 0 ? "free" : m > 90 ? "heavy" : m <= 30 ? "light" : "";
      return `<button class="p-hday ${cls}" data-act="cal-seg" data-seg="week">
        <span class="d"><b>${i === 0 ? "Today" : e(weekdayFmt.format(day).slice(0, 3))} ${new Date(day).getDate()}</b><span class="num">${m ? fmtMin(m) : "free"}</span></span>
        <span class="load"><i style="width:${Math.min(100, (m / 120) * 100)}%"></i></span>
        <span class="w">${m === 0 ? "Free" : cls === "heavy" ? "Heavy" : cls === "light" ? "Light" : "Okay"}</span>
      </button>`;
    })
    .join("")}</div>`;

  const order = dos
    .map((t, i) => {
      const c = t.clientKey ? findClient(t.clientKey.toLowerCase()) : undefined;
      const lateBy = Math.round((today - startOfDay(t.dueMs)) / DAY_MS);
      const hardToday = t.hardMs !== undefined && t.hardMs < today + DAY_MS;
      const wait = t.clientKey ? waitingDays(t.clientKey) : -1;
      const why = [
        lateBy > 0 ? `${lateBy} day${lateBy === 1 ? "" : "s"} overdue` : hardToday && t.hardMs ? `due ${hhmmOf(t.hardMs)}` : "due today",
        `about ${estMin(t)} min`,
      ].join(" · ");
      const cost = hardToday
        ? `It’s due ${t.hardMs ? hhmmOf(t.hardMs) : "today"} and can’t move.`
        : wait > 0 && c
          ? `${c.name.split(" ")[0]} has already waited ${wait} day${wait === 1 ? "" : "s"}.`
          : lateBy > 0
            ? `It’s already ${lateBy} day${lateBy === 1 ? "" : "s"} late.`
            : "";
      return `
      <div class="p-todo${i === 0 ? " first" : ""}" data-row="${e(t.id)}">
        <span class="p-rank num" aria-hidden="true">${i + 1}</span>
        <span class="p-body">
          ${c ? `<button class="p-who2" data-act="open-client" data-client="${e(c.key)}">${pav(c)}${e(c.name)} · open chat</button>` : ""}
          <button class="p-t" data-act="task-ref" data-task="${e(t.id)}" title="Open the message behind it">${e(t.title)}</button>
          <span class="p-why">${e(why)}${t.cite && t.clientKey ? ` · ${citeChips([t.cite], t.clientKey)}` : ""}</span>
          ${cost ? `<span class="p-cost">Not today? ${e(cost)}</span>` : ""}
        </span>
        <span class="p-acts2">
          <button class="btn acc sm" data-act="task-done" data-task="${e(t.id)}">✓ Done</button>
          <button class="btn ghost sm" data-act="task-push" data-task="${e(t.id)}"${hardToday ? ` disabled title="Due today — it can’t move"` : ""}>${hardToday ? "Can’t push" : "Tomorrow"}</button>
          <button class="trm" data-act="task-remove" data-task="${e(t.id)}" title="Remove task" aria-label="Remove task: ${e(t.title)}">✕</button>
        </span>
      </div>`;
    })
    .join("");

  const iso = new Date(today + 12 * 3_600_000).toISOString().slice(0, 10);
  const add = `
    <div class="p-add">
      <input class="tadd" id="taskbox" type="text" data-keep aria-label="New dated task" placeholder="Add something that must be done…">
      <input class="tdate" id="taskdate" type="date" value="${iso}" aria-label="Due date">
      <button class="btn acc sm" data-act="task-add">Add</button>
    </div>`;

  const later = tasks()
    .filter((t) => !t.done && startOfDay(t.dueMs) > today && startOfDay(t.dueMs) <= today + 7 * DAY_MS)
    .sort((a, b) => a.dueMs - b.dueMs);
  const laterList = later.length
    ? later
        .slice(0, 6)
        .map(
          (t) => `<div class="p-li"><button class="p-lt" data-act="task-ref" data-task="${e(t.id)}">${e(t.title)}<span class="p-sub">${e(weekdayFmt.format(t.dueMs))} · about ${estMin(t)} min</span></button>
            <button class="btn ghost sm" data-act="task-pull" data-task="${e(t.id)}">Do today</button></div>`,
        )
        .join("") + (later.length > 6 ? `<button class="p-more" data-act="cal-seg" data-seg="week">${later.length - 6} more this week →</button>` : "")
    : `<p class="p-empty">Nothing else this week.</p>`;

  const now = nowMs();
  const fitRows = fit.slots
    .filter((s) => s.end > today + 8 * 3_600_000)
    .map((s) => {
      const isNow = s.at <= now && now < s.end;
      if (s.ev) {
        const ev = s.ev;
        const act = slotById(ev.id)
          ? `data-act="open-slot" data-slot="${e(ev.id)}"`
          : ev.withClient
            ? `data-act="open-client" data-client="${e(ev.withClient)}"`
            : `data-act="cal-day" data-day="${today}"`;
        return `<button class="p-fslot meet${s.end <= now ? " past" : ""}${isNow ? " now" : ""}" ${act}>
          <span class="tm num">${e(hhmmOf(s.at))}</span>
          <span><span class="what">${e(ev.title)}${isNow ? " · now" : ""}</span>${ev.booking === "tentative" ? `<span class="p-sub"> · pencilled in</span>` : ""}</span></button>`;
      }
      if (s.end <= now) return "";
      const chips = s.put.length
        ? `<span class="chips">${s.put.map((t) => `<button class="p-chip" data-act="task-flash" data-task="${e(t.id)}">${e(t.title.length > 30 ? `${t.title.slice(0, 29)}…` : t.title)}</button>`).join("")}</span>`
        : "";
      const free = Math.round((s.end - Math.max(s.at, now)) / 60_000);
      return `<div class="p-fslot gap${isNow ? " now" : ""}"><span class="tm num">${e(hhmmOf(Math.max(s.at, now)))}</span>
        <span><span class="what">Free · ${fmtMin(free)}${isNow ? " · now" : ""}</span>${chips}</span></div>`;
    })
    .join("");

  const pending = pendingEvents();

  return `
    <div class="page p-page">
      <div class="p-planhd"><h1 class="hero-h p-h1">${e(dayTitleFmt.format(today))}</h1>${calSegment("today")}</div>
      <div class="p-contract">${verdict}${ifs}</div>
      ${horizon}
      <div class="p-two">
        <div class="p-col">
          <div class="p-hd"><h2 class="p-h2">${clear ? "Done today" : "Do these, in this order"}</h2><span class="p-sub">${done} done</span></div>
          <div class="p-order" data-drop-day="${today}">${order || `<div class="p-card p-cleared"><b>${total} done today.</b> Well played.</div>`}</div>
          ${add}
          <div class="p-hd" style="margin-top:6px"><h2 class="p-h2">Can wait</h2><span class="p-sub">${later.length} this week</span></div>
          <div class="p-later">${laterList}</div>
        </div>
        <div class="p-col">
          <section class="p-card"><div class="p-hd"><h2 class="p-h2">Where it fits today</h2><span class="p-sub">placed for you</span></div>
            <div class="p-fit">${fitRows || `<p class="p-empty">Nothing booked today — it’s all yours.</p>`}</div></section>
          ${
            pending.length
              ? `<section class="p-card"><div class="p-hd"><h2 class="p-h2">Needs deciding</h2><span class="p-sub num">${pending.length}</span></div>
                  ${pending.slice(0, 2).map(railCard).join("")}
                  ${pending.length > 2 ? `<button class="p-more" data-act="cal-seg" data-seg="week">${pending.length - 2} more in the week →</button>` : ""}</section>`
              : ""
          }
          <button class="p-more" data-act="page" data-page="agenda">What Warmline handled for you today →</button>
        </div>
      </div>
    </div>`;
}

function calendarPage(): string {
  if (state.calDay !== null) return dayPage(state.calDay);
  if (state.planToday) return planToday();

  return `
    <div class="page fixed">
      <div class="calwrap withrail">
        <div class="calmain">${state.calView === "month" ? monthMain() : weekMain()}</div>
        ${calSide()}
      </div>
      ${state.calOverlay ? calOverlay() : ""}
    </div>`;
}

/* ── the book, by stage ──────────────────────────────────────────
   What used to sit here was a week grid with two hand-written events on it —
   the only block on the dashboard that showed something no message supported,
   on the screen whose whole claim is the opposite. The day tab already owns
   time, and owns it better as a list, so the slot went to the question the
   advisor cannot answer by scrolling: where is my book. */




/**
 * The decision log.
 *
 * Every message the assistant considered, what it did, and which rule made it
 * do that. With no outbox and no recall, this is the only recourse after the
 * fact — so it records the gates by name rather than a verdict, and it records
 * the ones that fired on messages that still went out.
 *
 * The refusals are the part worth reading. A T4 is not the assistant failing to
 * produce something; it is the assistant declining to write a message that
 * would have cost more than silence, and handing over a question instead.
 */
function assistPage(): string {
  const it = inboxTotals();
  const rows = decisions
    .map((a) => {
      const c = clientById(a.reply.client.toLowerCase());
      const d = a.decision;

      const gates = d.gates.length
        ? `<div class="gates">${d.gates
            .map((g) => `<span class="gate" title="${e(GATE_REASON[g])}">${e(g)}</span>`)
            .join("")}</div>`
        : "";

      const prompt = a.prompt
        ? `<div class="ask">
             <span class="lbl">ask her instead</span>
             <span class="tx">${e(a.prompt.text)}</span>
             <span class="from">from her meeting notes · ${e(a.prompt.cite)}</span>
           </div>`
        : "";

      return `
        <div class="drow" data-outcome="${e(d.outcome)}">
          <div class="dhd">
            <span class="tier" data-tier="${e(d.tier)}">${e(d.tier)}</span>
            <button class="who" data-act="open-client" data-client="${e(a.reply.client)}">${e(c.name)}</button>
            <span class="act">${e(TIER_ACTION[d.tier])}</span>
            <span class="when">${e(stamp.format(Date.parse(a.reply.at)))}</span>
          </div>
          <span class="q">“${e(a.reply.asked)}”</span>
          <span class="rz">${e(d.reason)}</span>
          ${gates}
          ${d.outcome === "refused" ? "" : `<p class="body">${e(a.reply.sent)}</p>`}
          ${a.reply.source ? `<span class="src">source · ${e(a.reply.source.ref)}</span>` : ""}
          ${prompt}
        </div>`;
    })
    .join("");

  return `
    <div class="page fixed">
      <div class="qhead">
        <span class="hero-h d">What the assistant decided</span>
        <span class="mt">${it.handled} sent · ${it.held} held for you ·
          ${it.refused} it would not write. Nine gates run before anything goes out, and
          any one of them forces a person. Every decision below records which fired — with no
          recall on a sent message, the log is the only recourse there is.</span>
      </div>
      <div class="dlist sc" id="dlist">${rows}</div>
    </div>`;
}



/**
 * A relationship's temperature — the one colour a client wears everywhere.
 *
 * Warm is in touch, cooling is starting to drift, cold has gone quiet, and
 * red means this one needs you: decaying, or kept waiting more than a week.
 */
type Temp = "late" | "warm" | "cool" | "cold";
function tempOf(c: ClientView): Temp {
  if (c.score.status === "decaying" || waitingDays(c.key) > 7) return "late";
  if (c.score.silent) return "cold";
  if (c.score.status === "watch") return "cool";
  return "warm";
}
const TEMP_WORD: Record<Temp, string> = { late: "needs you", warm: "warm", cool: "cooling", cold: "gone quiet" };

const pav = (c: ClientView): string =>
  `<span class="p-av ${tempOf(c)}" aria-hidden="true">${e(c.initials)}</span>`;

/** What one client holds with you, across the book. */
function moneyOf(key: ClientKey): number {
  const book = (liveHoldings() as Holding[] | null) ?? holdings;
  return book.filter((h) => h.client === key).reduce((n, h) => n + h.value, 0);
}
const rmShort = (n: number): string =>
  n >= 1e6 ? `RM ${(n / 1e6).toFixed(2)}M` : n >= 1000 ? `RM ${Math.round(n / 1000)}k` : n > 0 ? `RM ${n}` : "—";

/**
 * Today: what do I do first?
 *
 * One sentence that answers the day from real counts, the single next move
 * with the button that does it, the people waiting longest, what Warmline
 * read out of the chats, and the next commitment. The stage funnel, the
 * counts and the tiles that restated each other are gone — the book's shape
 * lives on Clients, where it can be acted on.
 */
function overviewPage(): string {
  const demo = !isLive;
  const move = nextMove();
  const waiting = waitingOn();
  const dos = mustDos();
  const mins = dos.reduce((n, t) => n + estMin(t), 0);
  const fit = fitToday();
  const people = (n: number): string => `${n} ${n === 1 ? "person is" : "people are"}`;

  const lede =
    dos.length === 0 && waiting.length === 0
      ? "You’re on top of everything. Nobody is waiting on you."
      : dos.length === 0
        ? `${people(waiting.length)} waiting on a reply. Nothing else is due today.`
        : `${waiting.length ? `${people(waiting.length)} waiting on you. ` : ""}${dos.length} thing${dos.length === 1 ? "" : "s"} today keep${dos.length === 1 ? "s" : ""} you on top of it — about ${fmtMin(mins)}, done by ${clearByText(fit)}.`;

  /* The next move, and the one button that does it. */
  const first = move?.kind === "task" && move.t.clientKey ? findClient(move.t.clientKey.toLowerCase()) : move?.kind === "reply" ? move.w.c : undefined;
  const firstName = first?.name.split(" ")[0] ?? "";
  const moveCard = move
    ? `<section class="p-card p-first">
        <span class="p-sub">Your next move</span>
        <span class="p-big">${e(moveTitle(move))}</span>
        <span class="p-sub">${
          move.kind === "task"
            ? `${first ? `${e(first.name)} · ` : ""}${move.t.cite ? `from ${e(move.t.cite)} · ` : ""}about ${estMin(move.t)} min`
            : e(move.w.why)
        }</span>
        <span class="p-acts">
          ${first ? `<button class="btn acc" ${moveAct(move)}>Open ${e(firstName)}’s chat</button>` : ""}
          ${move.kind === "task" ? `<button class="btn${first ? "" : " acc"}" data-act="task-done" data-task="${e(move.t.id)}">✓ Mark done</button>` : ""}
          <button class="btn ghost" data-act="page" data-page="calendar">See the whole day</button>
        </span>
      </section>`
    : `<section class="p-card p-first clear">
        <span class="p-big">All clear for today.</span>
        <span class="p-sub">Nobody is waiting on a reply and nothing is due. Next work is due ${e(nextDueDay())}.</span>
      </section>`;

  const waitCard = `
    <section class="p-card">
      <div class="p-hd"><h2 class="p-h2">People waiting on you</h2>${
        waiting.length > 4 ? `<button class="p-more" data-act="go-lens" data-lens="needs">All ${waiting.length}</button>` : ""
      }</div>
      ${
        waiting.length
          ? `<div>${waiting
              .slice(0, 4)
              .map(
                (w) => `<button class="p-rowbtn" data-act="open-client" data-client="${e(w.c.key)}">${pav(w.c)}
                  <span class="p-who"><b>${e(w.c.name)}</b><span>${e(w.why)}</span></span>
                  <span class="p-tag ${w.days > 7 ? "late" : tempOf(w.c)}">${w.days > 0 ? `${w.days}d` : "today"}</span></button>`,
              )
              .join("")}</div>`
          : `<p class="p-empty"><b>Nobody is waiting.</b> Every message has an answer.</p>`
      }
    </section>`;

  const suggs = suggestions();
  const suggCard = `
    <section class="p-card">
      <div class="p-hd"><h2 class="p-h2">Picked up from your chats</h2>
        <button class="p-more" data-act="sugg-run" title="Read the chats again for dated work">Re-read</button></div>
      ${
        suggs.length
          ? suggs
              .slice(0, 3)
              .map((s) => {
                const c = findClient(s.clientKey.toLowerCase());
                return `<div class="p-sg srow">
                  <b>${e(s.title)}</b>
                  <span class="p-meta"><span class="p-tag">${e(shortDayFmt.format(s.dueMs))}</span>${c ? `${e(c.name.split(" ")[0]!)}` : ""}${s.cite ? ` · ${citeChips([s.cite], s.clientKey)}` : ""}</span>
                  <span class="p-sub">${e(s.why)}</span>
                  <span class="p-acts"><button class="btn acc sm" data-act="sugg-accept" data-sugg="${e(s.id)}">Add to plan</button>
                    <button class="btn ghost sm" data-act="sugg-dismiss" data-sugg="${e(s.id)}">Not now</button></span>
                </div>`;
              })
              .join("") + (suggs.length > 3 ? `<button class="p-more" data-act="page" data-page="calendar">${suggs.length - 3} more on the plan</button>` : "")
          : `<p class="p-empty">Nothing new. Warmline reads your chats and only suggests work a client’s own words call for.</p>`
      }
    </section>`;

  /* Times a client offered, answerable here — book and reply in one press. */
  const props = openProposals();
  const propCard = props.length
    ? `<section class="p-card">
        <div class="p-hd"><h2 class="p-h2">Times clients offered</h2><span class="p-sub num">${props.length}</span></div>
        ${props
          .slice(0, 3)
          .map(
            (p) => `<div class="p-sg">
              <b>${e(p.name)} · ${e(proposalWhen(p))}</b>
              <span class="p-sub">“${e(p.text.length > 110 ? `${p.text.slice(0, 110)}…` : p.text)}”${p.conflict ? ` — clashes with ${e(p.conflict)}` : ""}</span>
              <span class="p-acts"><button class="btn acc sm" data-act="proposal-book" data-pid="${e(p.id)}">Book &amp; reply</button>
                <button class="btn ghost sm" data-act="proposal-decline" data-pid="${e(p.id)}">Decline</button></span>
            </div>`,
          )
          .join("")}
      </section>`
    : "";

  /* The next commitment: today's, or the first one after today. */
  const up = nextUp && !nextUp.past ? nextUp : null;
  const ahead = up ? null : nextAhead();
  const nextCard = up
    ? (() => {
        const who = up.withClient ? clientById(up.withClient.toLowerCase()).name : (up.withName ?? up.where);
        return `<button class="p-card p-next" data-act="open-slot" data-slot="${e(up.id)}">
          <span class="p-hd"><span class="p-h2">Next up</span><span class="p-sub">${e(untilText(up.inMinutes))} →</span></span>
          <span class="p-nextrow"><span class="p-who"><b>${e(up.title)}</b><span>${e(who)}${up.prep.length ? ` · ${up.prep.length} thing${up.prep.length === 1 ? "" : "s"} to have ready` : ""}</span></span>
          <span class="p-clock num">${e(up.clock)}</span></span>
        </button>`;
      })()
    : ahead
      ? `<button class="p-card p-next" data-act="goto-day" data-day="${ahead.day}">
          <span class="p-hd"><span class="p-h2">Next up</span><span class="p-sub">${e(weekdayFmt.format(ahead.when))} →</span></span>
          <span class="p-nextrow"><span class="p-who"><b>${e(ahead.title)}</b><span>${e(ahead.who)}</span></span>
          <span class="p-clock num">${ahead.kind === "event" ? e(hhmmOf(ahead.when)) : "due"}</span></span>
        </button>`
      : `<section class="p-card p-next"><span class="p-h2">Next up</span><span class="p-sub">Nothing booked this week.</span></section>`;

  /* The demo's authored approval queue — seed mode only, where it is the story. */
  const queueCard = demo
    ? (() => {
        const pending = pendingApprovals();
        const rows = approvals
          .map((a) => {
            const done = apDone(a);
            const cite = /([A-D]-\d{3})/.exec(a.meta)?.[1];
            const metaText = cite ? a.meta.replace(` · ${cite}`, "").replace(cite, "").trim() : a.meta;
            return `
            <div class="p-qrow${done ? " done" : ""}">
              <button class="p-tick" data-act="approve-toggle" data-apid="${e(a.title)}" role="checkbox" aria-checked="${done}"
                aria-label="${done ? "Undo" : "Mark handled"}: ${e(a.title)}">${done ? "✓" : ""}</button>
              <button class="p-qbody"${a.go ? ` data-act="open-record" data-client="${a.go.client}" data-mode="${a.go.mode}"` : ' data-act="noop"'}>
                <b>${e(a.title)}</b><span class="p-sub">${e(metaText)}</span>
              </button>
              ${cite && a.go ? citeChips([cite], a.go.client) : ""}
            </div>`;
          })
          .join("");
        return `<section class="p-card">
          <div class="p-hd"><h2 class="p-h2">Waiting for your OK</h2><span class="p-sub num">${approvals.length - pending.length} of ${approvals.length}</span></div>
          ${rows}
          <button class="p-more" data-act="page" data-page="assist">See what Warmline sent on its own →</button>
        </section>`;
      })()
    : "";

  return `
    <div class="page p-page">
      <h1 class="hero-h p-h1">${greeting()}, ${e(ADVISOR)}</h1>
      <p class="p-lede">${e(lede)}</p>
      <div class="p-two">
        <div class="p-col">${moveCard}${waitCard}${queueCard}</div>
        <div class="p-col">${propCard}${suggCard}${nextCard}</div>
      </div>
    </div>`;
}

/* ── the desk ────────────────────────────────────────────────────────
   Warmline's own section, scrolled to below the dashboard grid. Three
   ranked queues — maturing, market, stale — derived in src/desk.ts. This
   file only draws them; the shapes arrive capped, so nothing here can
   accidentally render one row per client when the book grows. */

function deskPage(): string {
  return newsDesk();
}

/* ── the News Impact Center ─────────────────────────────────────────
   The desk's whole story, left to right: what broke → whose money it
   touches → a message that shows the client they are remembered. The feed
   lists EVERY scraped headline (breadth is the proof of scraping); the
   ones touching the book lead with exposure, the rest trail dimmed. */

/** Stable draft-cache key: the hourly sweep re-mints event ids. */
function newsHash(headline: string): string {
  return headline.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 28);
}

const LEAN_META: Record<string, { glyph: string; word: string; ink: string }> = {
  pressure: { glyph: "▼", word: "pressure", ink: "var(--alarm-hi)" },
  relief: { glyph: "▲", word: "relief", ink: "var(--foam)" },
  watch: { glyph: "●", word: "watch", ink: "var(--t3)" },
};

/**
 * How hard this news lands on THIS client — deterministic, from their own
 * mined facts, so the triage is the same every render and every demo run:
 * pressure news + a dated cash need = action; pressure without one, or a
 * dated need under mere watch = keep an eye; relief or no nearby stakes =
 * explicitly fine. The tier is handed to the model as a FACT, never
 * invented by it.
 */
function impactTier(
  key: ClientKey,
  lean: string,
): { tier: "action" | "watch" | "fine"; risk: "high" | "moderate" | "low"; because: string } {
  const pts = keyPointsFor(key);
  const dated = pts.find((p) => p.kind === "deadline" || p.kind === "constraint");
  if (lean === "pressure" && dated) {
    return { tier: "action", risk: "high", because: dated.point };
  }
  if (lean === "pressure") {
    return { tier: "watch", risk: "moderate", because: "no dated cash need on file — time absorbs the swing" };
  }
  if (dated && lean === "watch") {
    return { tier: "watch", risk: "moderate", because: dated.point };
  }
  return {
    tier: "fine",
    risk: "low",
    because: lean === "relief" ? "the news leans in their favour" : "no dated stakes near this",
  };
}

/**
 * Can a message actually reach this person?
 *
 * Only the chats bridged to a real Telegram account can be written to —
 * `outbox.queueSend` refuses a seeded client outright, because delivering a
 * fictional client's message to a real one is the one mistake there is no
 * apology for. The book still shows everyone (a desk with four clients on
 * it demonstrates nothing), but the work sorts to whoever can be answered,
 * and the rest say plainly that they cannot.
 */
function canTelegram(key: ClientKey): boolean {
  const m = clientMeta(key);
  return m !== null && m.sourceId !== "" && !m.sourceId.startsWith("seed:");
}

/** A web chat to open for this client, if their app has one (Telegram Web does). */
function chatLink(key: ClientKey): { https?: string } | undefined {
  return clientMeta(key)?.links.find((l) => l.kind === "chat");
}

/** The app this client's chat is on, as the bridge labelled it. Shown, never compared. */
function chatAppOf(key: ClientKey): string {
  return clientMeta(key)?.chatApp ?? "Telegram";
}

/**
 * "Open in WhatsApp" / "Open in Telegram": one button per app that can reach
 * this person, from links the bridge built. Each opens that app on the chat
 * with the draft typed in, and the advisor presses send there — the way out
 * of WhatsApp's 24h window, since the app's own messages have none. The page
 * reads `app` as a label and nothing else; which apps appear is the bridge's
 * call, not a platform check here.
 */
function handoffButtons(key: ClientKey, from: "reply" | "room" | "idea", rank?: string, disabled = false): string {
  const own = chatAppOf(key);
  return (clientMeta(key)?.links ?? [])
    .filter((l) => l.kind === "draft")
    .map((l) => {
      const elsewhere =
        l.app === own ? "" : " Their reply there arrives as a separate client until the two accounts are linked.";
      return `<button class="btn ghost" data-act="handoff" data-client="${e(key)}" data-from="${from}"${
        rank === undefined ? "" : ` data-rank="${e(rank)}"`
      } data-app="${e(l.app)}"${disabled ? " disabled" : ""}
        title="Opens ${e(l.app)} on this chat with the draft typed in. You press send there.${e(elsewhere)}">Open in ${e(l.app)}</button>`;
    })
    .join("");
}

/**
 * Where "WhatsApp" opens for this client: the bridge's own link when their
 * chat is on WhatsApp or the bridge found their number, otherwise one built
 * from a number the advisor saved. Opening only — the advisor sends there.
 */
function whatsappLink(key: ClientKey): ContactLink | undefined {
  const m = clientMeta(key);
  const own = m?.links.find((l) => l.kind === "draft" && l.app === "WhatsApp");
  if (own) return own;
  const phone = m?.phone ?? "";
  if (!/^\d{7,15}$/.test(phone)) return undefined;
  return {
    app: "WhatsApp",
    kind: "draft",
    protocol: `whatsapp://send?phone=${phone}&text={text}`,
    https: `https://wa.me/${phone}?text={text}`,
    web: `https://web.whatsapp.com/send?phone=${phone}&text={text}`,
  } as ContactLink;
}

/** A WhatsApp tab joins the channel switch when the client's own chat is not already WhatsApp. */
function waTab(key: ClientKey, style: "cv" | "seg"): string {
  if (chatAppOf(key) === "WhatsApp") return "";
  return style === "cv"
    ? `<button class="cv${state.replyVia === "wa" ? " on" : ""}" data-act="reply-via" data-via="wa">WhatsApp</button>`
    : `<button aria-current="${state.replyVia === "wa"}" data-act="reply-via" data-via="wa">WhatsApp</button>`;
}

/** The WhatsApp channel's action: open it on the chat, or ask for the number once. */
function waAction(key: ClientKey): string {
  const link = whatsappLink(key);
  if (link) {
    return `<button class="btn acc" data-act="wa-open" data-client="${key}" title="Opens WhatsApp on this chat with your draft typed in. You press send there.">Open in WhatsApp</button>`;
  }
  return `<span style="display:inline-flex;gap:5px;align-items:center">
      <input class="emailbox" id="phonebox" type="tel" inputmode="tel" placeholder="WhatsApp number, e.g. 60123456789" aria-label="Client WhatsApp number">
      <button class="btn sm" data-act="phone-save" data-client="${key}">Save</button></span>`;
}

/** An address on file is all email needs — no chat has to exist behind it. */
function canEmail(key: ClientKey): boolean {
  return (clientMeta(key)?.email ?? "") !== "";
}

/** Reachable at all, by either road. */
function reachable(key: ClientKey): boolean {
  return canTelegram(key) || canEmail(key);
}

/**
 * The send button, gated on the channel actually selected.
 *
 * A client with an address but no chat can be emailed and not messaged, so a
 * single "can this person be reached" flag would either disable a send that
 * would have worked or offer one that cannot. The button says which road is
 * closed rather than failing at the server.
 */
/**
 * Can Warmline still send in this chat — error prevention.
 *
 * Some apps only accept a reply for a while after the client's last message
 * (WhatsApp's Cloud API: 24 hours, then error 131047). The adapter publishes
 * that window as data; this compares it with their last message, so Send is
 * switched off with the reason BEFORE the platform refuses it, and the
 * advisor is pointed at the hand-off, which has no limit. Null when the app
 * sets no window. Only typed client messages count — a call log is not them
 * writing.
 */
function replyWindow(key: ClientKey): { open: boolean; hoursLeft: number; app: string } | null {
  const m = clientMeta(key);
  if (!m?.replyWindowMs) return null;
  const msgs = findClient(key.toLowerCase())?.thread.messages ?? [];
  let last = 0;
  for (const x of msgs) if (x.from === "client" && x.via !== "call") last = Math.max(last, Date.parse(x.at));
  const left = last + m.replyWindowMs - nowMs();
  return { open: last > 0 && left > 0, hoursLeft: Math.max(0, Math.floor(left / 3_600_000)), app: m.chatApp };
}
function windowClosedWhy(w: { app: string }): string {
  return `${w.app} only lets Warmline reply within 24 hours of their last message. Use Open in ${w.app} — sending from the app has no time limit.`;
}

function sendButton(key: ClientKey): string {
  if (state.replyVia === "wa") return waAction(key);
  const em = state.replyVia === "em";
  const win = em ? null : replyWindow(key);
  const closed = win !== null && !win.open;
  const ok = (em ? canEmail(key) : canTelegram(key)) && !closed;
  const why = em
    ? "No email address on file for this client"
    : closed
      ? windowClosedWhy(win)
      : "No chat behind this client — seeded book data";
  return `<button class="btn acc" data-act="room-send" data-client="${key}"${
    ok ? "" : ` disabled title="${e(why)}"`
  }>${ok ? "Approve &amp; send" : em ? "No address to send to" : closed ? "Reply window closed" : "No chat to send to"}</button>`;
}

/**
 * Their last word was a question, and it is still sitting there.
 *
 * Kept separate from the market tier on purpose: the tier says how hard the
 * news lands on their money, and that must stay honest — an unanswered
 * question does not make a bond move riskier. What it does make urgent is
 * the reply, so it sorts the panel and steers the draft's opening line
 * without ever inflating the risk word the message quotes.
 */
function owedAnswer(key: ClientKey): { quote: string; cite: string } | null {
  const c = findClient(key.toLowerCase());
  const msgs = c?.thread.messages ?? [];
  const last = msgs[msgs.length - 1];
  if (!last || last.from !== "client" || !last.text.includes("?")) return null;
  return { quote: last.text.trim(), cite: last.externalId };
}

const TIER_META: Record<string, { label: string; cls: string }> = {
  action: { label: "needs action · high risk", cls: "t-action" },
  watch: { label: "watch · moderate", cls: "t-watch" },
  fine: { label: "steady · low — say so", cls: "t-fine" },
};

/** The slim maturing strip — the one non-news thing the desk keeps. */

/** Everyone a story touches, in the order worth writing to them. */
function impactOrder(card: NewsCard): Array<{
  h: NewsCard["hits"][number];
  t: ReturnType<typeof impactTier>;
  live: boolean;
  owed: ReturnType<typeof owedAnswer>;
}> {
  const rank = { action: 0, watch: 1, fine: 2 } as const;
  /* Whoever can actually be written to comes first — an urgent client with
     no chat behind them is a dead end, however large the holding. Then
     whoever is owed a reply, then the tier, then the money. */
  return [...card.hits]
    .map((h) => ({ h, t: impactTier(h.client, card.event.lean), live: reachable(h.client), owed: owedAnswer(h.client) }))
    .sort(
      (a, b) =>
        Number(b.live) - Number(a.live) ||
        Number(b.owed !== null) - Number(a.owed !== null) ||
        rank[a.t.tier] - rank[b.t.tier] ||
        b.h.holding.value - a.h.holding.value,
    );
}

const LEAN_TAG: Record<string, string> = { pressure: "late", relief: "clear", watch: "cool" };

function newsFeed(board: NewsCard[], selId: string | undefined): string {
  const touched = board.filter((c) => c.hits.length > 0);
  const quiet = board.filter((c) => c.hits.length === 0);
  const maxE = Math.max(1, ...touched.map((c) => c.exposure));
  const story = (c: NewsCard): string => {
    const lm = LEAN_META[c.event.lean] ?? LEAN_META["watch"]!;
    return `
      <button class="p-card p-story" data-act="news-sel" data-ev="${e(c.event.id)}" aria-expanded="${selId === c.event.id}">
        <span class="p-srow"><span class="p-tag ${LEAN_TAG[c.event.lean] ?? "cool"}">${e(lm.word)}</span>${e(c.event.source.name)} · ${e(c.agoText)}</span>
        <span class="hl">${e(c.event.headline)}</span>
        <span class="p-expo" aria-hidden="true"><i style="width:${((c.exposure / maxE) * 100).toFixed(1)}%"></i></span>
        <span class="p-srow"><b>${c.clientCount} client${c.clientCount === 1 ? "" : "s"}</b> · ${e(c.exposureText)}</span>
      </button>`;
  };
  return `
    ${touched.map(story).join("") || `<p class="p-empty">No headline touches the book right now.</p>`}
    ${
      quiet.length
        ? `<details class="p-quiet"><summary>${quiet.length} more headline${quiet.length === 1 ? "" : "s"} with no exposure on your book</summary>
            ${quiet
              .map(
                (c) => `<button class="p-qrowx" data-act="news-sel" data-ev="${e(c.event.id)}"><b>${e(c.event.headline)}</b><span class="p-sub">${e(c.event.source.name)} · ${e(c.agoText)}</span></button>`,
              )
              .join("")}
          </details>`
        : ""
    }`;
}

function newsImpact(card: NewsCard): string {
  const lm = LEAN_META[card.event.lean] ?? LEAN_META["watch"]!;
  const host = ((): string => {
    try {
      return new URL(card.event.source.url).hostname;
    } catch {
      return card.event.source.name;
    }
  })();
  const order = impactOrder(card);
  const rows = order
    .map(({ h, t, live, owed }, i) => {
      const c = findClient(h.client.toLowerCase());
      const av = c ? pav(c) : `<span class="p-av" aria-hidden="true">${e(h.clientName.slice(0, 2).toUpperCase())}</span>`;
      const go = live ? (t.tier === "action" ? "Book the talk" : t.tier === "watch" ? "Keep them posted" : "Reassure them") : "Open the draft";
      return `
        <button class="p-rp ${TIER_META[t.tier]!.cls}${live ? "" : " nofly"}" style="animation-delay:${i * 50}ms" data-act="news-client" data-client="${h.client}">
          ${av}
          <span class="p-who"><b>${e(h.clientName)}${
            canTelegram(h.client) ? "" : canEmail(h.client) ? ` <span class="demotag">email only</span>` : ` <span class="demotag">no chat</span>`
          }${owed ? ` <span class="owechip">owed an answer</span>` : ""}</b>
            <span class="note">${e(TIER_META[t.tier]!.label)} · ${e(h.holding.name)} — ${e(t.because)}</span></span>
          <span class="p-rpside"><span class="num">RM ${h.holding.value.toLocaleString("en-MY")}</span><span class="p-go">${go} →</span></span>
        </button>`;
    })
    .join("");
  const touched = new Set(card.hits.map((h) => h.client));
  const untouched = clients.filter((c) => !touched.has(c.key)).map((c) => c.name.split(" ")[0]!);
  return `
    <div class="nimpact">
      <span class="p-row"><span class="p-tag ${LEAN_TAG[card.event.lean] ?? "cool"}">${e(lm.word)}</span><span class="p-sub">${e(card.event.source.name)} · ${e(host)} · ${e(card.agoText)}</span></span>
      <h2 class="p-h2 big">${e(card.event.headline)}</h2>
      <p class="p-lede sm">${e(card.event.summary)} ${e(card.event.impactNote)}</p>
      <div class="p-hd"><h3 class="p-h2">Who this touches</h3><span class="p-sub">${card.clientCount} client${card.clientCount === 1 ? "" : "s"} · ${e(card.exposureText)}</span></div>
      ${
        card.hits.length === 0
          ? `<p class="p-empty">Nobody on the book holds these classes above the RM 25,000 floor.</p>`
          : `<span class="p-sub">Tap someone to open a note written for them — it waits for your OK.</span><div class="p-ripple">${rows}</div>`
      }
      ${untouched.length > 0 && card.hits.length > 0 ? `<span class="p-sub">Not touched: ${e(untouched.join(", "))}</span>` : ""}
    </div>`;
}

/** The outreach room: the draft that proves the client is remembered. */
function newsOutreach(card: NewsCard, key: ClientKey): string {
  const c = findClient(key.toLowerCase());
  const mine = card.hits.filter((h) => h.client === key);
  const top = mine[0];
  if (!c || !top) return newsImpact(card);

  const points = keyPointsFor(c.key).slice(-6);
  const notes = (liveNotes(c.key) ?? []).slice(0, 4);
  const dg = digestFor(c.key);
  const outcome = statedOutcome(c);
  const others = mine.slice(1).map((h) => h.holding.name);

  const personal = [
    ...points.map((p) => `[${p.kind}] ${p.point} ("${p.quote}" ${p.sourceId})`),
    ...notes.map((n) => `[note] ${n.text} (${n.cite})`),
  ].join("; ");

  const tier = impactTier(c.key, card.event.lean);
  const owed = owedAnswer(c.key);
  const facts =
    `Client: ${c.name}. Holding: ${top.holding.name}, current value RM ${top.holding.value}, invested RM ${top.holding.invested}, classes: ${top.holding.classes.join("/")}.` +
    (others.length > 0 ? ` Also affected: ${others.join(", ")}.` : "") +
    ` News (${card.event.source.name}): ${card.event.headline}. Meaning: ${card.event.impactNote} Lean: ${card.event.lean}.` +
    (personal !== "" ? ` Personal notes: ${personal}.` : "") +
    (dg ? ` They feel: ${dg.feel} They want: ${dg.want}` : "") +
    (outcome ? ` Stated horizon: ${outcome.horizon} ("${outcome.quote}" ${outcome.cite}).` : "") +
    ` RISK LEVEL for this client: ${tier.risk} — ${tier.because}. Required stance: ${tier.tier === "action" ? "propose a meeting this week" : tier.tier === "watch" ? "offer availability" : "no action needed, say why"}.` +
    (owed ? ` STILL UNANSWERED — they asked "${owed.quote}" (${owed.cite}) and nobody has replied. Answer that first, in their own terms.` : "");

  const ask =
    (owed ? "Their own question is still unanswered: open by answering it directly in one plain sentence — no apology paragraph, no preamble — and only then go on. " : "") +
    (tier.tier === "action"
      ? "Write the message with this arc, in this order: (1) what just happened, one plain line; (2) how it lands on THEIR holding by name, tied to the personal situation they told you about — name it; (3) state the risk level to their specific plan using the RISK LEVEL word given in FACTS, and one line of why; (4) close by proposing a short call or meeting this week to go through the options together — offer two weekday choices by name and ask which suits. The situation requires their decision; say so plainly without alarm."
      : tier.tier === "watch"
        ? "Write the message with this arc: what happened; how it touches their holding and their stated situation; the RISK LEVEL word from FACTS with one line of why nothing needs changing TODAY; close with an open appointment offer — if they want to go through it properly, you are available this week, just say when."
        : "Write the message with this arc: what happened; then say plainly this one does NOT require anything from them and WHY — their timeline or the direction of the news protects them, named from their own words; risk level from FACTS; close warmly, door open if they ever want to talk it through. The point is they hear it from you first.") +
    " 4-6 sentences, no figures beyond FACTS, never invent a risk level." +
    ROOM_VOICE;

  const first = c.name.split(" ")[0]!;
  const anchor = points.find((p) => p.kind === "deadline" || p.kind === "constraint") ?? points[points.length - 1];
  const factBit = anchor ? `Given ${anchor.point.replace(/\.$/, "").toLowerCase()}, ` : "";
  /* When their own question is still hanging, the message opens by answering
     it in their words rather than with the headline — being written to about
     the market by someone who never replied is worse than silence. */
  const shortQ = owed ? (owed.quote.length > 90 ? `${owed.quote.slice(0, 90)}…` : owed.quote) : "";
  const opener = owed
    ? `Hi ${first} — you asked me: "${shortQ}" Here's the straight answer. ${card.event.impactNote}`
    : `Hi ${first} — ${card.event.impactNote}`;
  const template =
    tier.tier === "action"
      ? `${opener} ${factBit}this lands right where your plan is most exposed: your ${top.holding.name} (RM ${top.holding.value.toLocaleString("en-MY")}) sits in ${top.holding.classes.join(" and ")}. I'd put the risk to that plan at ${tier.risk} until we adjust for it. Worth twenty minutes this week to go through the options together — would Tuesday or Thursday suit you?`
      : tier.tier === "watch"
        ? `${opener} Your ${top.holding.name} (RM ${top.holding.value.toLocaleString("en-MY")}) is touched, but ${tier.because.replace(/\.$/, "").toLowerCase()} — I'd call the risk ${tier.risk}, nothing to change today. If you'd like to go through it properly I'm available this week, just say when.`
        : `${opener} For you specifically this one asks nothing: ${tier.because.replace(/\.$/, "").toLowerCase()}, so the risk to your plan is ${tier.risk}. ${factBit ? `${factBit}nothing here changes that. ` : ""}Wanted you to hear it from me first — door's open anytime you want to talk it through.`;

  const ai = aiText(`news:${c.key}:${newsHash(card.event.headline)}:${top.holding.id}:n${state.roomNonce}`, {
    kind: "news-outreach",
    facts,
    ask,
    key: c.key,
  });
  const draft = ai.status === "ready" && ai.text ? ai.text : template;
  const draftLabel =
    ai.status === "ready"
      ? "drafted by Warmline · woven from the news and their own words"
      : ai.status === "pending"
        ? "warmline is weaving the news into their story… meanwhile, the honest template"
        : "template — the model is off; the impact line is the classifier's";

  const draftWords = new Set(keyWords(draft));
  const noteRows = [
    ...points.map((p) => ({ kind: p.kind, text: p.point, cite: p.sourceId })),
    ...notes.map((n) => ({ kind: "note", text: n.text, cite: n.cite })),
  ]
    .map((n) => {
      const hot = keyWords(n.text).filter((w) => draftWords.has(w)).length >= 2;
      return `
      <div class="nrw${hot ? " hot" : ""}">
        <span class="kchip">${e(n.kind.replace(/_/g, " "))}</span>
        <span class="ntx">${e(n.text)}</span>
        <div class="citerow">${citeChips([n.cite], c.key)}</div>
      </div>`;
    })
    .join("");

  return `
    <div class="noutreach">
      <div class="rmhead">
        <button class="btn ghost" data-act="news-back">‹ Everyone</button>
        <span class="p-roomname">${e(c.name)}</span>
        <span class="rmclock">${e(top.holding.name)}</span>
        <span class="p-sp"></span>
        ${(() => {
          /* Work through everyone the story touches, one at a time, without
             going back to the list between each — and always knowing how
             far through you are. */
          const order = impactOrder(card).map((x) => x.h.client).filter((k, i, a) => a.indexOf(k) === i);
          const at = order.indexOf(c.key);
          const next = order[at + 1];
          const nextName = next ? (findClient(next.toLowerCase())?.name.split(" ")[0] ?? "next") : "";
          return `<span class="p-sub num">${at + 1} of ${order.length}</span>${
            next ? `<button class="btn" data-act="news-client" data-client="${e(next)}">Next: ${e(nextName)} →</button>` : ""
          }`;
        })()}
        <button class="btn ghost" data-act="open-client" data-client="${c.key}">Full profile</button>
      </div>
      <div class="rmfacts">
        <span class="rf"><span class="rk">holding</span><span class="rv">${e(top.holding.name)}</span></span>
        <span class="rf"><span class="rk">worth now</span><span class="rv">RM ${top.holding.value.toLocaleString("en-MY")}</span></span>
        <span class="rf"><span class="rk">invested</span><span class="rv">RM ${top.holding.invested.toLocaleString("en-MY")}</span></span>
        <span class="rf"><span class="rk">exposed via</span><span class="rv">${e(top.holding.classes.join(" / "))}</span></span>
        ${others.length > 0 ? `<span class="rf"><span class="rk">also affected</span><span class="rv">${e(others.join(", "))}</span></span>` : ""}
      </div>
      <div class="rmgrid">
        <div class="rmnotes sc">
          <span class="lbl">what they told you — lit when the draft uses it</span>
          ${noteRows || `<span class="sempty">Nothing mined yet — the agent reads every 15 minutes.</span>`}
        </div>
        <div class="rmright">
          <div class="rmdraft">
            <span class="lbl" style="color:var(--iris)">${e(draftLabel)}</span>
            <textarea id="roomdraft" data-keep aria-label="Draft to ${e(c.name)}">${e(state.roomText ?? draft)}</textarea>
            <div class="ctxacts">
              <span class="seg2" style="display:inline-flex">
                <button aria-current="${state.replyVia === "tg"}" data-act="reply-via" data-via="tg">${e(chatAppOf(c.key))}</button>
                ${waTab(c.key, "seg")}<button aria-current="${state.replyVia === "em"}" data-act="reply-via" data-via="em">Email</button>
              </span>
              ${sendButton(c.key)}
              ${handoffButtons(c.key, "room")}
              <button class="btn" data-act="room-attach">⊕ Attach file</button>
              <button class="btn" data-act="room-regen">↻ Regenerate</button>
              <input type="file" id="roomfile" style="display:none">
            </div>
            ${state.roomFile ? `<span class="attchip">${e(state.roomFile.fileName)} <button class="trm" data-act="room-detach" aria-label="Remove attachment ${e(state.roomFile.fileName)}">✕</button></span>` : ""}
            <span class="m" style="font-size:11px;color:var(--t4)">nothing sends without this button — figures come from the book or the draft is refused</span>
          </div>
        </div>
      </div>
    </div>`;
}

function newsDesk(): string {
  const board = newsBoard();
  const d = deskView();
  const touched = board.filter((c) => c.hits.length > 0);
  /* Never an empty right-hand side: with nothing picked, the story touching
     the most money is already open. */
  const sel = (state.newsSel !== null ? board.find((x) => x.event.id === state.newsSel) : undefined) ?? touched[0];
  const people = new Set(touched.flatMap((c) => c.hits.map((h) => h.client)));
  const held = new Map<string, number>();
  for (const c of touched) for (const h of c.hits) held.set(h.holding.id, h.holding.value);
  const money = [...held.values()].reduce((n, v) => n + v, 0);
  return `
    <div class="page fixed p-page p-market">
      <div class="p-pulse">
        <span class="n num">${people.size}</span>
        <span><span class="say">${people.size === 1 ? "client is" : "clients are"} touched by today’s news</span><br>
          <span class="sub">${e(rmShort(money))} of their money · tap a story to see who, and what to tell them · checked ${e(d.checkedText)}</span></span>
      </div>
      <div class="p-stories">
        <div class="p-feed sc" id="pfeed">${newsFeed(board, sel?.event.id)}</div>
        <section class="p-card p-impact sc" id="pimpact">${
          sel === undefined
            ? `<p class="p-empty">No news in the crop yet — the sweep runs hourly.</p>`
            : state.newsClient !== null
              ? newsOutreach(sel, state.newsClient)
              : newsImpact(sel)
        }</section>
      </div>
    </div>`;
}

/* ── page: clients ───────────────────────────────────────────────── */

/**
 * How long since anyone said anything, and whether that counts as quiet.
 *
 * "Silent" is a scored judgement, not a stopwatch: score.ts decides it from a
 * client's own baseline, so a client who was always slow does not get called
 * silent for being slow again. The day count here is only the caption.
 */



/**
 * Clients: who needs me?
 *
 * The orbit. You sit in the middle; every client is a dot, and the longer it
 * has been since you spoke the further out they drift — the rings are a
 * week, a month, three months and six. A bigger dot holds more with you, and
 * the colour is the relationship's temperature. A grid of cards stopped
 * working somewhere past a dozen clients; this still reads at several hundred,
 * because the question is answered by position, not by reading.
 *
 * Lenses and the stage row narrow it (everyone else dims, nobody disappears),
 * search finds one person, and the list beside it carries the top three of
 * each group so the page is usable without the picture too.
 */
function clientsGrid(): string {
  const now = nowMs();
  const q = state.cq.trim().toLowerCase();
  const daysOf = (c: ClientView): number => Math.max(0, Math.round((now - c.lastContact) / DAY_MS));
  const money = new Map(clients.map((c) => [c.key, moneyOf(c.key)] as const));
  const maxMoney = Math.max(1, ...money.values());
  const ranked = [...money.values()].filter((v) => v > 0).sort((a, b) => b - a);
  const topCut = ranked[Math.max(0, Math.ceil(ranked.length * 0.2) - 1)] ?? Infinity;
  const book = (liveHoldings() as Holding[] | null) ?? holdings;
  const matures = (k: ClientKey): boolean =>
    stageOf(k) === "maturing" ||
    book.some((h) => {
      if (h.client !== k) return false;
      const d = matDays(h);
      return d !== undefined && d >= 0 && d <= 90;
    });
  const needs = (c: ClientView): boolean => tempOf(c) === "late" || waitingDays(c.key) >= 0;
  const lensOk = (c: ClientView): boolean =>
    state.lens === "all" ||
    (state.lens === "needs" && needs(c)) ||
    (state.lens === "quiet" && !needs(c) && (tempOf(c) === "cold" || tempOf(c) === "cool")) ||
    (state.lens === "top" && (money.get(c.key) ?? 0) >= topCut) ||
    (state.lens === "maturing" && matures(c.key));
  const show = (c: ClientView): boolean =>
    lensOk(c) && (!state.stage || stageOf(c.key) === state.stage) && (!q || c.name.toLowerCase().includes(q));

  /* Distance on a log scale, so a client from yesterday and one from last
     week are not drawn on top of each other while six months still fits. */
  const R = (d: number): number => 9 + Math.min(1, Math.log(d + 1) / Math.log(220)) * 40;
  const dots = clients
    .map((c, i) => {
      const ang = (i * 137.508 * Math.PI) / 180;
      const r = R(daysOf(c));
      const x = 50 + Math.cos(ang) * r;
      const y = 50 + Math.sin(ang) * r;
      const sz = 9 + Math.sqrt((money.get(c.key) ?? 0) / maxMoney) * 15;
      const tip = `${c.name} · ${daysOf(c)}d · ${rmShort(money.get(c.key) ?? 0)}`;
      return `<button class="p-dotc ${tempOf(c)}${show(c) ? "" : " dim"}${state.pick === c.key ? " hit" : ""}"
        style="left:${x.toFixed(2)}%;top:${y.toFixed(2)}%;width:${sz.toFixed(1)}px;height:${sz.toFixed(1)}px"
        data-act="pick" data-client="${e(c.key)}" tabindex="-1" aria-label="${e(tip)}" data-tip="${e(tip)}"></button>`;
    })
    .join("");
  const rings = (
    [
      [7, "1 week"],
      [30, "1 month"],
      [90, "3 months"],
      [180, "6 months"],
    ] as const
  )
    .map(
      ([d, l]) =>
        `<span class="rg" style="width:${R(d) * 2}%;height:${R(d) * 2}%"></span><span class="rl" style="top:calc(${50 - R(d)}% - 8px)">${l}</span>`,
    )
    .join("");

  const shown = clients.filter(show);
  const groups = (
    [
      ["late", "Needs you", (c: ClientView) => needs(c)],
      ["quiet", "Going quiet", (c: ClientView) => !needs(c) && (tempOf(c) === "cold" || tempOf(c) === "cool")],
      ["warm", "In touch", (c: ClientView) => !needs(c) && tempOf(c) === "warm"],
    ] as const
  )
    .map(([g, label, test]) => {
      const list = shown
        .filter(test)
        .sort((a, b) => waitingDays(b.key) - waitingDays(a.key) || (money.get(b.key) ?? 0) - (money.get(a.key) ?? 0));
      if (list.length === 0) return "";
      const open = state.expand[g] === true;
      return `<div class="p-group"><div class="p-ghead"><h2 class="p-h2">${label}</h2><span class="p-sub num">${list.length}</span></div>
        <div class="${open ? "p-glist sc" : ""}">${(open ? list : list.slice(0, 3))
          .map(
            (c) => `<button class="p-rowbtn" data-act="pick" data-client="${e(c.key)}" aria-pressed="${state.pick === c.key}">${pav(c)}
              <span class="p-who"><b>${e(c.name)}</b><span>${e(c.headline)}</span></span><span class="p-sub num">${rmShort(money.get(c.key) ?? 0)}</span></button>`,
          )
          .join("")}</div>
        ${list.length > 3 ? `<button class="p-more" data-act="cgroup-all" data-g="${g}">${open ? "Show fewer" : `Show all ${list.length}`}</button>` : ""}
      </div>`;
    })
    .join("");

  const p = state.pick ? findClient(state.pick.toLowerCase()) : undefined;
  const pst = p ? stageOf(p.key) : null;
  const pw = p ? waitingDays(p.key) : -1;
  const pick = p
    ? `<section class="p-card p-pickcard">
        <div class="p-pickhd">${pav(p)}<span class="p-who"><b>${e(p.name)}</b><span>${e(chatAppOf(p.key))} · ${rmShort(money.get(p.key) ?? 0)}${pst ? ` · ${e(pst)}` : ""}</span></span></div>
        <span class="p-tags"><span class="p-tag ${tempOf(p)}">${daysOf(p)} days since you spoke</span>${pw >= 0 ? `<span class="p-tag late">waiting on you</span>` : ""}<span class="p-tag">${e(TEMP_WORD[tempOf(p)])}</span></span>
        <span class="p-sub">${e(p.headline)}</span>
        <span class="p-acts"><button class="btn acc" data-act="open-client" data-client="${e(p.key)}">Open conversation</button>${
          pst ? `<button class="btn" data-act="open-stage-room" data-client="${e(p.key)}" data-stage="${e(pst)}">Write the ${e(pst)} message</button>` : ""
        }</span>
      </section>`
    : "";

  const lenses = (
    [
      ["all", "Everyone"],
      ["needs", "Needs you"],
      ["quiet", "Going quiet"],
      ["top", "Top value"],
      ["maturing", "Maturing soon"],
    ] as const
  )
    .map(([k, l]) => `<button class="p-lens" data-act="lens" data-lens="${k}" aria-pressed="${state.lens === k}">${l}</button>`)
    .join("");
  const stages = buckets
    .map(
      (b) =>
        `<button class="p-lens" data-act="stage" data-stage="${e(b.stage)}" aria-pressed="${state.stage === b.stage}" title="${e(STAGE_NOTE[b.stage])}">${e(b.stage)} <span class="num">${b.count}</span></button>`,
    )
    .join("");

  return `
    <div class="page p-page">
      <h1 class="hero-h p-h1">Your ${clients.length} client${clients.length === 1 ? "" : "s"}</h1>
      <p class="p-lede">You’re in the middle. The longer someone goes quiet, the further out they drift. Bigger dots hold more with you.</p>
      <div class="p-orbitwrap">
        <div>
          <div class="p-orbit" role="img" aria-label="Clients by time since you last spoke">${rings}${dots}<span class="me" aria-hidden="true">You</span></div>
          <div class="p-legend" aria-hidden="true"><span><i class="warm"></i>In touch</span><span><i class="cool"></i>Cooling</span><span><i class="cold"></i>Gone quiet</span><span><i class="late"></i>Needs you</span></div>
        </div>
        <div class="p-pick">
          <label class="p-find"><span aria-hidden="true">⌕</span><input id="cq" data-act="csearch" type="text" value="${e(state.cq)}" placeholder="Find a client" aria-label="Find a client"></label>
          <div class="p-lenses" role="group" aria-label="Show">${lenses}</div>
          <div class="p-lenses" role="group" aria-label="Stage"><span class="p-sub">Stage</span>${stages}</div>
          ${pick}
          ${groups || `<p class="p-empty">No one matches. Try another lens.</p>`}
        </div>
      </div>
    </div>`;
}

/* ── the ask-the-agent box ───────────────────────────────────────── */

/**
 * The agent reads this client's thread and answers out of it.
 *
 * There is no model behind this and the UI does not pretend there is: the
 * intents below map a question onto a derivation that already exists — the
 * score, the ledger, the turning point, the ranked ideas in copy.ts — and the
 * answer carries the message ids it was built from. An agent that cannot cite
 * is an agent that can be wrong quietly, which is the failure this product is
 * built to avoid.
 */
type AskIntent = "suggest" | "why" | "owed" | "history" | "help";

const ASK_PRESETS: Array<[string, AskIntent]> = [
  ["What should I say?", "suggest"],
  ["Why have they gone quiet?", "why"],
  ["What do I owe them?", "owed"],
  ["Summarise the thread", "history"],
];

function classify(q: string): AskIntent {
  const s = q.toLowerCase();
  const has = (...w: string[]): boolean => w.some((x) => s.includes(x));

  if (has("owe", "owed", "promise", "open item", "outstanding", "pending", "waiting on me")) return "owed";
  if (has("quiet", "silent", "why", "decay", "stopped", "ghost", "gone cold", "not repl")) return "why";
  if (has("summar", "history", "recap", "background", "context", "how long", "when did", "last spoke")) return "history";
  if (has("say", "talk", "message", "send", "write", "draft", "suggest", "topic", "next", "do", "reach out", "follow up")) {
    return "suggest";
  }
  return "help";
}

function answer(c: ClientView, intent: AskIntent): AskTurn {
  const lat = c.score.signals.find((s) => s.name === "latency")!;
  const q = c.score.signals.find((s) => s.name === "questions")!;
  const init = c.score.signals.find((s) => s.name === "initiation")!;
  const list = ideas[c.key] ?? [];
  const days = Math.max(0, Math.round((NOW - c.lastContact) / 86_400_000));

  switch (intent) {
    case "suggest":
      return {
        from: "agent",
        text: list.length
          ? `<b>${e(c.name.split(" ")[0]!)}</b> is ${e(c.statusWord)}. ${list.length} thing${list.length === 1 ? "" : "s"} worth opening with, ranked — the first is what I would send today.`
          : `Nothing to suggest for <b>${e(c.name)}</b>: the thread is current and nothing is owed either way.`,
        sug: list.map((_, n) => n),
      };

    /* Silence here means "stopped asking", not "stopped replying" — that
       distinction is the product's whole thesis, so the answer has to lead
       with it rather than quote a days-since-last-message count that would
       say the opposite. The quote already carries its own quotation marks. */
    case "why":
      return {
        from: "agent",
        text: c.score.silent
          ? `Not a complaint — a fade. Median reply is still <b>${e(lat.recent)}</b>, so they are answering. What stopped is the asking: <b>${e(q.recent)}</b> questions, and they start <b>${e(init.recent)}</b> of the conversations. The turning point reads: <em>${e(c.turn.quote)}</em>`
          : `${e(c.headline)} Median reply <b>${e(lat.recent)}</b>, questions <b>${e(q.recent)}</b>. Last exchange ${e(dateShort.format(c.lastContact))}, ${days} days ago.`,
        cites: c.turn.cite !== "—" ? [c.turn.cite] : [],
      };

    case "owed":
      return {
        from: "agent",
        text: c.open.length === 0
          ? `Nothing open. ${c.settledCount} item${c.settledCount === 1 ? "" : "s"} settled and verbatim-checked against the thread.`
          // ledgerLabel already reads "3 open · yours" — do not count it twice
          : `<b>${e(c.ledgerLabel)}</b>.<br>${c.open
              .map((x) => `· ${e(x.kind)} — ${e(x.text)} <em>(${openDays(x)} days, owed by ${e(x.owedBy)})</em>`)
              .join("<br>")}`,
        cites: c.open.map((x) => x.sourceMessageId),
      };

    case "history":
      return {
        from: "agent",
        text: `<b>${c.messageCount}</b> messages since ${e(dateShort.format(c.firstContact))}, ${c.clientMessageCount} of them theirs. Last contact ${e(dateShort.format(c.lastContact))} — ${days} days ago. ${e(chatAppOf(c.key))}, the phone log and meeting notes — nothing else was read.<br>${e(c.headline)}`,
      };

    default:
      return {
        from: "agent",
        text: `I only read <b>${e(c.name)}</b>'s thread — ${c.messageCount} messages, nothing else. Ask me what to say, why they have gone quiet, what is owed, or for a summary.`,
      };
  }
}

function askTurn(t: AskTurn, c: ClientView): string {
  const sug = (t.sug ?? [])
    .map((n) => {
      const i = ideas[c.key]?.[n];
      if (!i) return "";
      return `
        <div class="sug${i.primary ? " primary" : ""}">
          <div class="hd">
            <span class="rank">${e(i.rank)}</span>
            <span class="t">${e(i.title)}</span>
          </div>
          <span class="why">${e(i.why)}</span>
          <div class="draft">
            <span class="lb">${e(i.draftLabel)}${isEditing(c.key, i.rank) ? " · editing" : ""}</span>
            ${
              isEditing(c.key, i.rank)
                ? /* Styled inline rather than in index.html: that file is being
                     edited in parallel and a textarea is one element. Tokens,
                     not literals, so it tracks the palette either way. */
                  `<textarea class="tx edit" data-act="edit-draft" rows="4"
                     aria-label="Edit the draft before sending"
                     style="width:100%;resize:vertical;font:inherit;color:var(--t1);
                            background:color-mix(in oklab, var(--background) 55%, transparent);
                            border:1px solid color-mix(in oklab, var(--primary) 45%, transparent);
                            border-radius:.5rem;padding:.5rem .6rem;outline:none"
                   >${e(state.editText)}</textarea>`
                : `<span class="tx">${e(i.draft)}</span>`
            }
          </div>
          <div class="acts">
            <button class="btn${i.primary ? " acc" : ""}" data-act="send-idea"
              data-key="${e(c.key)}" data-rank="${e(i.rank)}"
              ${i.intent === "send" ? "" : "disabled"}
              title="${i.intent === "send" ? "Send this draft to the client as you" : "Not a send — this recommendation is to " + e(i.intent)}"
            >${e(i.btn)}</button>
            ${handoffButtons(c.key, "idea", i.rank, i.intent !== "send")}
            ${
              isEditing(c.key, i.rank)
                ? `<button class="btn ghost" data-act="edit-cancel">Revert</button>`
                : `<button class="btn ghost" data-act="edit-idea"
                     data-key="${e(c.key)}" data-rank="${e(i.rank)}">Edit</button>`
            }
            ${i.cites.length ? citeChips(i.cites, c.key) : ""}
          </div>
        </div>`;
    })
    .join("");

  const cites = (t.cites ?? []).length ? `<div class="citerow">${citeChips(t.cites!, c.key)}</div>` : "";

  return `
    <div class="at" data-from="${t.from}">
      <span class="b">${t.text}</span>
      ${sug}
      ${cites}
    </div>`;
}

function askBox(c: ClientView): string {
  const log = state.ask[c.key] ?? [];
  const opening: AskTurn = {
    from: "agent",
    text: `I have read all <b>${c.messageCount}</b> of ${e(c.name.split(" ")[0]!)}'s messages. Ask me what to say next — or pick one below.`,
  };

  return `
    <div class="ask">
      <div class="hd">
        <span class="t">Ask Warmline</span>
        <span class="tag">reads this thread only</span>
      </div>
      <div class="log sc" id="asklog">
        ${[opening, ...log].map((t) => askTurn(t, c)).join("")}
      </div>
      <div class="chips">
        ${ASK_PRESETS.map(([label]) => `<button data-act="ask-preset" data-q="${e(label)}">${e(label)}</button>`).join("")}
      </div>
      <div class="composer">
        <input data-act="draft" type="text" value="${e(state.draft)}" placeholder="Ask about ${e(c.name.split(" ")[0]!)}…" aria-label="Ask the agent about ${e(c.name)}">
        <button class="send" data-act="ask" title="Ask" aria-label="Ask"${state.draft.trim() ? "" : " disabled"}>→</button>
      </div>
      <span class="note" title="Answers are derived from this thread and cite the messages they came from. Nothing is sent to ${e(c.name)} without your click.">Derived from this thread · cited · nothing sends without your click</span>
    </div>`;
}

/* ── one client, opened ──────────────────────────────────────────── */

/** Wrap the run of characters the search matched, so the hit is visible. */
function mark(text: string, q: string): string {
  if (!q) return e(text);
  const at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return e(text);
  return `${e(text.slice(0, at))}<span class="hit">${e(text.slice(at, at + q.length))}</span>${e(text.slice(at + q.length))}`;
}

function searchKeeps(m: RecMessage): boolean {
  if (!keeps(m)) return false;
  const q = state.q.trim().toLowerCase();
  if (!q) return true;
  return m.text.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || m.time.toLowerCase().includes(q);
}

/**
 * What was actually said, and when.
 *
 * This replaces the activity heatmap that used to sit here. The heatmap showed
 * *that* there had been contact — thirty-five squares, darker where there were
 * more messages — which is a shape the four signals already measure, and
 * measure better. What no view showed was the thing an advisor with three
 * hundred clients genuinely cannot hold: what this particular person said about
 * their own life, in a meeting, four months ago.
 *
 * That is what personalised retention is made of. Michelle turned down the
 * Singapore role because of the travel, not the money; her brother lost money
 * on a Johor property in 2019 and she will not touch a five-year lock-in. Ask
 * her the wrong question and the relationship costs nothing to lose. Neither
 * sentence appears anywhere in her chat export.
 *
 * ── every note carries its moment ────────────────────────────────────
 * Date and time to the minute, and a relative age beside it. The timestamp is
 * not decoration: it is what lets someone find the passage again in a
 * recording, and what makes a note from June read differently from one from
 * last week.
 *
 * ── silence is shown, not hidden ─────────────────────────────────────
 * A meeting that produced no notes still appears, with the reason. "He declined
 * recording" is a fact about the relationship; "nobody asked" is a fact about
 * the advisor, and collapsing both into an empty list would conceal the second
 * — which is the one that can be fixed.
 */
function keyInfoTile(c: ClientView): string {
  /* Live mode: the agent's own notes, verbatim-gated server-side. Null means
     no live data yet (seed renders); an empty array is a real answer. */
  const live = liveNotes(c.key);
  if (live !== null) {
    const rows = live
      .map(
        (n) => `
        <div class="kp" data-kind="fact">
          <span class="g" title="Noted by Warmline">✎</span>
          <span class="col">
            <span class="tx">${e(n.text)}</span>
            <span class="mt">noted by Warmline · ${citeChips([n.cite], c.key)}</span>
          </span>
        </div>`,
      )
      .join("");
    return `
      <div class="tile keyinfo" style="gap:9px">
        <div class="kihead">
          <span class="t" style="font-size:14px;font-weight:500">Key information</span>
          <span class="lbl">${live.length} noted</span>
        </div>
        ${rows || `<p class="empty" style="font-size:11px">Nothing noted yet — the agent reads every 15 minutes once a thread has a few messages.</p>`}
      </div>`;
  }

  const notes = notesFor(c.key);

  const rows = notes.moments
    .map(
      (m) => `
      <div class="kp" data-kind="${e(m.kind)}">
        <span class="g" title="${e(POINT_LABEL[m.kind])}">${e(POINT_GLYPH[m.kind])}</span>
        <span class="col">
          <span class="tx">${e(m.text)}</span>
          <span class="mt">${e(stamp.format(Date.parse(m.at)))} · ${m.daysAgo}d ago · ${e(m.where)}</span>
        </span>
      </div>`,
    )
    .join("");

  const quiet = notes.silent
    .map(
      (s) => `
      <div class="kp quiet">
        <span class="g">○</span>
        <span class="col">
          <span class="tx">${e(s.meeting.where)} · ${s.meeting.minutes} min</span>
          <span class="mt">${e(dateShort.format(Date.parse(s.meeting.at)))} · ${
            s.reason === "declined"
              ? "no notes — they declined recording"
              : "no notes — consent was never asked for"
          }</span>
        </span>
      </div>`,
    )
    .join("");

  const empty = !rows && !quiet;

  return `
    <div class="tile keyinfo" style="gap:9px">
      <div class="kihead">
        <span class="t" style="font-size:14px;font-weight:500">Key information</span>
        <span class="lbl">${notes.moments.length} noted</span>
      </div>
      ${
        empty
          ? `<p class="kempty">No meetings recorded with this client yet. Notes appear here once a
             conversation is captured with their consent.</p>`
          : `<div class="klist sc" id="keynotes">${rows}${quiet}</div>`
      }
    </div>`;
}

/**
 * The sentence, written down once so it is the same sentence every time.
 *
 * Kept short and in the first person because it has to be said out loud, on a
 * call, by someone who is about to talk about money. An advisor reading a
 * paragraph off a screen sounds like they are reading a paragraph off a
 * screen, and the client hears a legal notice rather than a colleague being
 * straight with them.
 */
const CONSENT_LINE =
  "I take notes with an assistant — it records our calls so I don’t miss anything. Is that OK?";

/** The longest a capture is allowed to be assumed live. See state.capture. */
const CAPTURE_MAX_MS = 45 * 60_000;

let captureTimer = 0;

/**
 * Mark a capture as running, and arrange for that belief to expire.
 *
 * An earlier version of this comment claimed nothing tells the page a call
 * ended. That was wrong, and the bug it caused was the worst kind: the first
 * recorded call left this flag set forever, every Call button went dead, and
 * the only way out was a button the advisor had no reason to know about.
 *
 * Two real end-signals exist and `endCaptureIfOver` below listens to both —
 * the bridge's ringEnd, and the call-log line the bridge writes into the
 * thread when the call's service message arrives. The timer stayed, but only
 * as the last of three, because a wrong "recording" is recoverable and a Call
 * button that stopped working for no visible reason is how an advisor decides
 * the product is broken.
 *
 * 45 minutes matches the hard cap the capture script itself honours, so the
 * two beliefs cannot drift apart in the direction that loses audio.
 */
function beginCapture(key: ClientKey): void {
  state.capture = { key, since: Date.now() };
  window.clearTimeout(captureTimer);
  captureTimer = window.setTimeout(() => {
    state.capture = null;
    render();
  }, CAPTURE_MAX_MS);
}

/**
 * The call ended somewhere else, and we found out about it.
 *
 * Called from the ring subscription and from message arrival. Guarded on
 * `since` so a call-log row for an OLDER call — the backfill files plenty —
 * cannot end a capture that just started.
 */
function endCaptureIfOver(key: ClientKey | null, ts: number): void {
  const cap = state.capture;
  if (!cap) return;
  if (key !== null && key !== cap.key) return;
  if (ts < cap.since) return;
  endCapture();
  render();
}

function endCapture(): void {
  window.clearTimeout(captureTimer);
  state.capture = null;
}

/**
 * Open the Telegram window on a client, with the recorder armed or not.
 *
 * One function so the four ways into a call — the button, the two answers to
 * the prompt, and the ring — cannot disagree about what gets recorded. The OS
 * deep link stays the fallback for a window that will not open; it carries no
 * record flag because there is nothing of ours running inside the Telegram
 * desktop app to carry one.
 */
function dialClient(key: ClientKey, record: boolean, dial = true): void {
  const meta = clientMeta(key);
  if (!meta || meta.sourceId === "" || meta.sourceId.startsWith("seed:")) return;
  const id = meta.sourceId;
  if (record) beginCapture(key);
  void openTelegram(id, dial, record, key).catch((err: unknown) => {
    /* Say what went wrong. This catch used to discard the error and fall
       straight through to the deep link, which made every possible failure —
       a stale binary that does not know the `record` argument, a window that
       was never created, a peer the validator rejected — look identical from
       the outside: the Call button doing nothing at all.

       The commonest cause by far is a shell built before the arguments
       changed, because `tauri dev` only rebuilds Rust when it notices the
       crate change. It costs one line to name that rather than have someone
       re-debug the frontend. */
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[warmline] open_telegram failed: ${msg}`);

    // The window never opened, so nothing is recording — say so before
    // falling back, or the pill claims a capture that does not exist.
    if (record) endCapture();

    showNotif({
      kind: "message",
      client: key,
      title: "Telegram window",
      body: msg.includes("not in tauri")
        ? "Only the desktop app can place calls."
        : `Could not open it — ${msg.slice(0, 60)}`,
      meta: "opening Telegram directly instead",
      tag: "CALL",
      tone: "critical",
      initials: "!",
      mode: "record",
      dwell: 7000,
    });

    openExternal(`tg://user?id=${id}`);
    render();
  });
}

/**
 * The client behind a Telegram peer id, or null for a stranger.
 *
 * An inbound ring arrives as a source id and a name, because the bridge sees
 * signalling and nothing else — but consent is filed per client key, so the
 * answer path has to walk back. Linear over the book on purpose: it runs once
 * per ring, and a second index would be a second thing to keep in step with
 * live.ts's meta map for no measurable gain.
 */
function keyForSource(src: string): ClientKey | null {
  if (src === "") return null;
  for (const c of clients) {
    if (clientMeta(c.key)?.sourceId === src) return c.key;
  }
  return null;
}

/**
 * Consent, visible without being asked for.
 *
 * A small chip next to the Call button, because the advisor needs to know what
 * the button is about to do *before* they press it — and because a permission
 * you cannot see is a permission you cannot withdraw. Revoking is one click
 * from the same place, on purpose.
 */
function consentChip(c: ClientView): string {
  const row = consentFor(c.key);
  if (row?.granted === true) {
    return `<button class="viachip vv" data-act="consent-revoke" data-client="${c.key}" style="margin:0;cursor:pointer"
      title="Recorded with their consent since ${e(dateShort.format(row.grantedTs))} — click to withdraw it"
      >● recording ok · revoke</button>`;
  }
  return `<span class="viachip vc" style="margin:0" title="Calls to this client are not recorded">○ not recorded</span>`;
}

/**
 * Call them, without leaving to find them.
 *
 * Honest about what it is: Telegram voice runs on MTProto's own call stack,
 * which a webview cannot host — so this opens Telegram Web in Warmline's own
 * window, on this exact person's chat. The button only exists when there is a
 * real Telegram peer behind the card: seeded clients have nobody to ring.
 *
 * Two things gate it now. Consent decides whether the recorder is armed — no
 * row means the click opens the prompt first, not the call. And a capture
 * already running disables it outright: there is one tgweb window, so dialling
 * anyone re-navigates the document the recorders live in and the audio of the
 * call in progress is gone with no error anywhere. That is the one failure in
 * this feature with no recovery, so it is the one the UI refuses to allow.
 */
function callButton(c: ClientView): string {
  const meta = clientMeta(c.key);
  if (!isTauri || !meta || meta.sourceId === "" || meta.sourceId.startsWith("seed:")) return "";
  // Only an app that can ring this person built a call link; WhatsApp's Cloud API cannot.
  if (!meta.links.some((l) => l.kind === "call")) return "";

  const busy = state.capture !== null;
  const armed = hasConsent(c.key);

  /* The Call button is NEVER disabled, and that is a deliberate reversal.
     It used to grey out while a capture was believed live, to stop a second
     call navigating over the document the recorders live in. The protection
     was real and the cost was not worth it: every signal that would have
     cleared the flag turned out to be unreachable — call-log rows are minted
     as `sender:"advisor"` and live.ts drops those before they reach onArrive,
     and an outgoing call never creates a ring row, so the ring subscription
     never changes either. One recorded call therefore killed calling until
     restart.

     A lost recording is an annoyance the advisor can see and redo. A Call
     button that stopped working for no stated reason is how someone decides
     the product is broken. So the flag is now information, not a gate: the
     chip says a recording is running, the button still calls, and starting a
     second call abandons the first recording loudly rather than being
     forbidden quietly. */
  const control =
    `<button class="btn" data-act="${armed ? "call-tg" : "consent-ask"}" data-client="${c.key}"
        title="${armed ? "Opens the call screen in Telegram and records it" : "Opens the call screen in Telegram — asks about recording first"}"
        >☏ Call${armed ? " & record" : ""}</button>` +
    (busy
      ? `<button class="btn sm" data-act="capture-done"
          title="Clears the recording indicator. It also clears itself when the call ends.">Call ended</button>`
      : "");

  /* Whose call is being recorded matters: one tgweb window means one capture
     at a time, so a chip reading "recording" on every client's page would be
     telling most of them a lie. `mine` separates the page that is actually
     being recorded from the pages that merely know a call is up. */
  const mine = state.capture?.key === c.key;
  // Matched on key, not id: findClient indexes by id and falls back to a
  // stranger, and naming the wrong person on a recording chip is worse than
  // naming nobody.
  const other = clients.find((x) => x.key === state.capture?.key)?.name ?? "another client";
  const badge = busy
    ? `<span class="viachip ${mine ? "vv" : "vc"}" style="margin:0"
        title="Started ${e(stamp.format(state.capture?.since ?? Date.now()))}${mine ? "" : ` with ${e(other)}`}"
        >● ${mine ? "recording" : "call in progress"}</span>`
    : consentChip(c);

  return `<span class="callbtn" style="display:flex;align-items:center;gap:7px">
    ${badge}
    ${control}
  </span>`;
}

/**
 * The ask, with the words already written.
 *
 * Deliberately not a modal. It sits in the flow of the page under the header,
 * so it can be ignored — and so the advisor can read the sentence off it while
 * the client is already on the line, which is when this actually gets used.
 *
 * "Not now" still dials. That is the whole design of this panel: declining to
 * be recorded is not declining the call, and a consent prompt that quietly
 * takes the call hostage teaches advisors to click whichever button makes it
 * go away. The only thing the two buttons change is whether a recorder starts.
 */
function consentPrompt(c: ClientView): string {
  if (state.consentAsk !== c.key) return "";
  return `
    <div class="tile consentask" style="gap:8px;flex:none">
      <div style="display:flex;align-items:center;gap:8px">
        <span class="lbl">Before recording</span>
        <span class="mt" style="margin-left:auto">Say this to ${e(c.name.split(" ")[0]!)}, then answer below</span>
      </div>
      <p class="cite" style="font-family:inherit;font-size:12.5px;line-height:1.55;letter-spacing:0">${e(CONSENT_LINE)}</p>
      <div style="display:flex;align-items:center;gap:7px">
        <button class="btn acc" data-act="consent-grant" data-client="${c.key}">They agreed — start recording</button>
        <button class="btn" data-act="consent-decline" data-client="${c.key}">Not now</button>
        <span class="mt" style="margin-left:auto;font-size:11px">Either way the call goes through — “Not now” just doesn’t record it.</span>
      </div>
    </div>`;
}

/**
 * The email on file, editable in place.
 *
 * Advisor-entered because no platform we read carries it. An empty save
 * clears it — a wrong address is worse than none.
 */
function emailRow(c: ClientView): string {
  const meta = clientMeta(c.key);
  const email = meta?.email ?? "";
  return `
    <div class="fact emailrow">
      <span class="g">✉</span><span class="k">Email</span><span class="d"></span>
      <span class="v" style="display:flex;gap:5px;align-items:center">
        <input class="emailbox" id="emailbox" type="email" value="${e(email)}" placeholder="none on file" aria-label="Client email address">
        <button class="btn sm" data-act="email-save" data-client="${c.key}">Save</button>
      </span>
    </div>`;
}

/**
 * Replying without leaving.
 *
 * Telegram goes through the outbox — the bridge holds the socket and its
 * echo puts the sent message straight back into this thread. Email goes
 * through the deployment's Gmail action. Both paths end at a human pressing
 * this one button; nothing composes itself.
 */
function composer(c: ClientView): string {
  const meta = clientMeta(c.key);
  const emailReady = (meta?.email ?? "") !== "";
  const via = state.replyVia;
  const win = via === "tg" ? replyWindow(c.key) : null;
  return `
    <div class="composer">
      <div class="cvia">
        <button class="cv${via === "tg" ? " on" : ""}" data-act="reply-via" data-via="tg">${e(chatAppOf(c.key))}</button>
        ${waTab(c.key, "cv")}
        <button class="cv${via === "em" ? " on" : ""}" data-act="reply-via" data-via="em"
          ${emailReady ? "" : `title="No email on file — add one in Basic information"`}>Email${emailReady ? "" : " ·?"}</button>
      </div>
      <textarea class="replybox" data-act="reply-input" rows="2" aria-label="Reply to ${e(c.name)}"
        placeholder="${via === "tg" ? `Message ${e(c.name.split(" ")[0]!)} on ${e(chatAppOf(c.key))}…` : via === "wa" ? `WhatsApp ${e(c.name.split(" ")[0]!)}…` : `Email ${e(c.name.split(" ")[0]!)}…`}">${e(state.replyDraft)}</textarea>
      <div class="crow">
        <span class="mt">${
          via === "wa"
            ? whatsappLink(c.key) ? "opens WhatsApp with this typed in — you press send there" : "add their WhatsApp number once"
            : via !== "tg"
            ? emailReady ? `to ${e(meta?.email ?? "")}` : "add an email first"
            : win && !win.open
              ? `Reply window closed — use Open in ${e(win.app)}`
              : win && win.hoursLeft < 6
                ? `sends as you · ${win.hoursLeft === 0 ? "under an hour" : `${win.hoursLeft}h`} left to reply here`
                : "sends as you, lands in this thread"
        }</span>
        ${via === "wa" ? waAction(c.key) : `<button class="btn acc" data-act="reply-send" data-client="${c.key}"${
          win && !win.open ? ` disabled title="${e(windowClosedWhy(win))}"` : ""
        }>Send</button>`}
        ${via === "tg" ? handoffButtons(c.key, "reply") : ""}
      </div>
    </div>`;
}

function clientDetail(c: ClientView): string {
  const shown = c.messages.filter(searchKeeps);
  const filters: Array<[Filter, string]> = [["all", "All"], ["client", "From them"], ["flagged", "Flagged"]];
  const wait = waitingDays(c.key);

  /* Two columns, the way a conversation is held: what was said on the left
     with the reply under it, and everything you need to answer well on the
     right — the moment it turned, Warmline's suggestion, what they told you,
     what you owe, and the facts. Nothing to the left of the thread competes
     with it any more. */
  return `
    <div class="page fixed p-roompage">
      <div class="p-roomhd">
        <button class="btn ghost" data-act="clients-back" title="Back to all clients">‹ Clients</button>
        ${pav(c)}
        <span class="p-who"><b>${e(c.name)}</b><span>${e(c.headline)}</span></span>
        <span class="chip" data-tone="${c.chipTone}">${e(c.statusWord)}</span>
        ${wait >= 0 ? `<span class="p-tag late">waiting on you${wait > 0 ? ` · ${wait}d` : ""}</span>` : ""}
        <span class="p-sp"></span>
        ${callButton(c)}
      </div>

      ${consentPrompt(c)}

      <div class="p-room">
        <div class="thread sm">
          <div class="bar">
            <span class="qwrap">
              <span class="mag" aria-hidden="true">⌕</span>
              <input class="qbox" data-act="search" type="text" value="${e(state.q)}"
                     placeholder="Search ${c.messageCount} messages…" aria-label="Search this thread">
              ${state.q ? `<button class="clr" data-act="search-clear" title="Clear" aria-label="Clear search">✕</button>` : ""}
            </span>
            <div class="filters">
              ${filters.map(([f, label]) => `<button data-act="filter" data-f="${f}" aria-pressed="${state.filter === f}">${e(label)}</button>`).join("")}
            </div>
            <span class="count">${shown.length}/${c.messageCount}</span>
          </div>
          <div class="msgs sc" id="msgs">
            ${shown.length
              ? shown.map((m) => messageRow(m, state.q.trim())).join("")
              : `<p class="empty">No message matches “${e(state.q)}”.<br>Search runs over the text, the id and the timestamp.</p>`}
          </div>
          ${composer(c)}
        </div>

        <aside class="p-aside sc" id="aside" aria-label="About ${e(c.name)}">
          <div class="turn">
            <span class="hd">${e(c.turn.head)}</span>
            <div class="q"><i aria-hidden="true"></i><p>${e(c.turn.quote)}</p></div>
            <span class="nt">${e(c.turn.note)}</span>
            ${c.turn.cite !== "—" ? `<span>${citeChips([c.turn.cite], c.key)}</span>` : ""}
          </div>
          ${askBox(c)}
          ${keyInfoTile(c)}
          ${keyPointsTile(c)}
          ${c.open.length ? openLedgerTile(c) : ""}
          <div class="tile" style="gap:11px">
            <span class="t" style="font-size:14px;font-weight:600">About them</span>
            <div class="sect">
              ${c.facts
                .map((f) => `<div class="fact"><span class="g">${e(f.glyph)}</span><span class="k">${e(f.k)}</span><span class="d"></span><span class="v">${e(f.v)}</span></div>`)
                .join("")}
              <div class="fact"><span class="g">◷</span><span class="k">Last spoke</span><span class="d"></span><span class="v">${e(dateShort.format(c.lastContact))}</span></div>
              <div class="fact"><span class="g">RM</span><span class="k">Holds with you</span><span class="d"></span><span class="v">${e(rmShort(moneyOf(c.key)))}</span></div>
              ${stageOf(c.key) ? `<div class="fact"><span class="g">◆</span><span class="k">Stage</span><span class="d"></span><span class="v">${e(stageOf(c.key)!)}</span></div>` : ""}
              ${emailRow(c)}
            </div>
          </div>
        </aside>
      </div>
    </div>`;
}


function keeps(m: RecMessage): boolean {
  if (state.filter === "client") return m.who === "client";
  if (state.filter === "flagged") return m.flag !== "" || m.chips.length > 0;
  return true;
}

function messageRow(m: RecMessage, hit = ""): string {
  const chips = m.chips
    .map(
      (ch) => `<span class="ec" style="color:${inkOf(ch.tone)};border:1px ${ch.dashed ? "dashed" : "solid"} ${tint(markOf(ch.tone), 40)}">${e(ch.label)}</span>`,
    )
    .join("");

  return `
    <div class="msg${state.lit === m.id ? " lit" : ""}" data-who="${m.who}" data-mid="${e(m.id)}"${m.via ? ` data-via="${m.via}"` : ""}>
      ${m.gap ? `<span class="gap"><i></i><span style="color:${inkOf(m.gapTone)}">${e(m.gap)}</span><i></i></span>` : ""}
      <div class="bub">
        ${
          m.via === "voice"
            ? `<span class="viachip vv">♪ voice note · transcribed</span>`
            : m.via === "call"
              ? `<span class="viachip vc">☏ only you see this</span>`
              : m.via === "email"
                ? `<span class="viachip ve">✉ email</span>`
                : ""
        }
        <span class="tx">${mark(m.text, hit)}</span>
        <span class="meta">${chips}<span class="id">${e(m.time)} · ${e(m.id)}</span></span>
      </div>
      ${m.flag ? `<span class="flag" style="color:${inkOf(m.flagTone)}">◆ ${e(m.flag)}</span>` : ""}
    </div>`;
}

/**
 * What the client actually told you — one reading, then the recent facts.
 *
 * The digest leads: two model-written sentences (how they feel, what they
 * want), rendered as prose with the cites they rest on, which the server
 * verified against gate-surviving spans before storing. Under it, only the
 * five most recent raw points — Faizal produced thirty-seven, and a tile
 * that long buries the column it lives in. The full history is one cite
 * click away; each row's quote lives in the message it lights up.
 */
function keyPointsTile(c: ClientView): string {
  const points = keyPointsFor(c.key);
  const digest = digestFor(c.key);
  if (points.length === 0 && !digest) return "";

  const lead = digest
    ? `
      <div style="display:flex;flex-direction:column;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--hair)">
        <div style="display:flex;gap:8px;font-size:12.5px;line-height:1.5">
          <span class="lbl" style="flex:none;width:38px;padding-top:2px">feels</span>
          <span>${e(digest.feel)}</span>
        </div>
        <div style="display:flex;gap:8px;font-size:12.5px;line-height:1.5">
          <span class="lbl" style="flex:none;width:38px;padding-top:2px">wants</span>
          <span>${e(digest.want)}</span>
        </div>
        <span>${citeChips(digest.cites, c.key)}</span>
      </div>`
    : "";

  const recent = points.slice(-5).reverse();
  const earlier = points.length - recent.length;

  const row = (p: KeyPoint) => `
    <div style="display:flex;align-items:baseline;gap:8px;padding:7px 0;border-bottom:1px solid var(--hair)">
      <span class="ec" style="flex:none;color:var(--iris);border:1px dashed color-mix(in oklab, var(--iris) 55%, transparent)">${e(p.kind.replace(/_/g, " "))}</span>
      <span style="font-size:12.5px;flex:1;min-width:0">${e(p.point)}</span>
      <span style="flex:none">${citeChips([p.sourceId], c.key)}</span>
    </div>`;

  return `
    <div class="tile" style="gap:6px;flex:none">
      <div style="display:flex;align-items:baseline;gap:9px;padding-bottom:6px">
        <span class="t" style="font-size:14px;font-weight:500">Key points</span>
        <span class="lbl" style="margin-left:auto">${points.length} noted · gate-checked</span>
      </div>
      ${lead}
      <div class="sect" style="gap:0">${recent.map(row).join("")}</div>
      ${earlier > 0 ? `<span class="lbl" style="padding-top:4px">+ ${earlier} earlier — cites in the thread</span>` : ""}
    </div>`;
}

function openLedgerTile(c: ClientView): string {
  const row = (x: LedgerEntry) => `
    <div style="display:flex;flex-direction:column;gap:6px;padding:9px 0;border-bottom:1px solid var(--hair)">
      <div style="display:flex;align-items:baseline;gap:8px">
        <span class="ec" style="color:var(--butter);border:1px dashed color-mix(in oklab, var(--primary) 50%, transparent)">${e(x.kind)}</span>
        <span style="font-size:12.5px">${e(x.text)}</span>
      </div>
      <span class="m" style="font-size:11px;color:var(--t4)">owed by ${e(x.owedBy)} · open ${openDays(x)} days · since ${e(dateShort.format(x.openedAt))}</span>
      <blockquote style="margin:0;padding:6px 9px;border-left:2px solid color-mix(in oklab, var(--foreground) 18%, transparent);background:color-mix(in oklab, var(--foreground) 3.5%, transparent);font-size:11px;font-style:italic;color:var(--t3)">“${e(x.quote)}”</blockquote>
      <span>${citeChips([x.sourceMessageId], c.key)}</span>
    </div>`;

  return `
    <div class="tile" style="gap:6px;flex:none">
      <div style="display:flex;align-items:baseline;gap:9px;padding-bottom:6px">
        <span class="t" style="font-size:14px;font-weight:500">Open ledger</span>
        <span class="lbl" style="margin-left:auto">${c.open.length} open · ${c.settledCount} settled</span>
      </div>
      ${c.open.map(row).join("")}
    </div>`;
}

/* ── page: queues ────────────────────────────────────────────────── */



/* The calls tab is the meeting workspace. QueueKind has exactly one member,
   so the generic queue renderer that used to live here had one caller and one
   case; it is gone rather than kept as a shape nothing else fills. The
   proposal cards it used to show moved onto the day page, where a time a
   client offered is already being answered. */
function queuePage(_kind: QueueKind): string {
  return meetingPage();
}

/* ── render ──────────────────────────────────────────────────────── */

/** Filter the clients page to a stage, or clear it if it is already on. */
/* ── the stage workroom ────────────────────────────────────────────
   A card clicked inside a stage-filtered grid opens here instead of the
   plain client page: the hard facts for this client AT THIS STAGE on top,
   their personalised notes on the left — lit when the draft leans on them —
   and a ready outreach message on the right, approve-and-send only. Every
   figure in a live draft passes the digit-guard; the template is the
   fallback and the whole answer in seed mode. */

interface RoomOpt {
  name: string;
  purpose: string;
  fit: string;
  rec: boolean;
  why: string;
}

interface RoomKit {
  clock: string;
  details: Array<[string, string]>;
  report: string | null;
  options: RoomOpt[] | null;
  facts: string;
  ask: string;
  template: string;
}

const RM = (n: number): string => `RM ${Math.round(n).toLocaleString("en-MY")}`;

/** Appended to every room ask: the house voice, and its one hard rule. */
const ROOM_VOICE =
  " Voice: a helpful, professional, detailed relationship manager, personal to this client. Never offer your own opinion — recommend only what the client's own words support, and name which of their words the recommendation rests on.";

/** Days until a holding matures, however the book states it. */
function matDays(h: Holding): number | undefined {
  if (h.maturesInDays !== undefined) return h.maturesInDays;
  if (h.maturesAtIso) return Math.ceil((Date.parse(h.maturesAtIso) - nowMs()) / DAY_MS);
  return undefined;
}

/* Purpose-only option sheet — no invented performance numbers, ever. The
   recommendation is picked from the client's own words, quoted and cited. */
const ROOM_OPTIONS: Array<{ name: string; purpose: string; horizon: "short" | "mid" | "long" }> = [
  { name: "Capital-Guarded Deposit", purpose: "Protects the amount first. For money with a near date on it — a house, a fee, a wedding.", horizon: "short" },
  { name: "Balanced Income Fund", purpose: "The steady middle path — regular income, moderate movement. For 2–4 year money.", horizon: "mid" },
  { name: "Growth Equity Plan", purpose: "Aims highest and swings hardest. For 5+ year money that can sit through a bad year.", horizon: "long" },
];

/** The client's stated outcome, read from their own messages. */
function statedOutcome(c: ClientView): { horizon: "short" | "mid" | "long"; quote: string; cite: string } | null {
  const mine = [...c.thread.messages].reverse().filter((x) => x.from === "client");
  const SHORT = /house|home|deposit|wedding|next year|1-2 year|soon|down ?payment/i;
  const LONG = /long term|long-term|5 year|ten year|10 year|retire|aggressive|can take risk|growth/i;
  for (const msg of mine) {
    if (SHORT.test(msg.text)) return { horizon: "short", quote: msg.text, cite: msg.externalId };
    if (LONG.test(msg.text)) return { horizon: "long", quote: msg.text, cite: msg.externalId };
  }
  return null;
}

function roomKit(c: ClientView, stage: Stage, book: Holding[]): RoomKit {
  const first = c.name.split(" ")[0]!;
  const noteTexts = (liveNotes(c.key) ?? []).map((n) => n.text);
  const noteFacts = noteTexts.length > 0 ? ` Client notes: ${noteTexts.join(" · ")}` : "";

  if (stage === "maturing") {
    const timed = book
      .map((h) => ({ h, d: matDays(h) }))
      .filter((x): x is { h: Holding; d: number } => x.d !== undefined && x.d >= 0)
      .sort((a, b) => a.d - b.d);
    const pick = timed[0] ?? (book[0] ? { h: book[0], d: undefined as number | undefined } : null);
    if (!pick) {
      return {
        clock: "no holdings on the book",
        details: [],
        report: null,
        options: null,
        facts: `Client: ${c.name}.`,
        ask: "Write a short check-in asking to review their maturing product together.",
        template: `Hi ${first} — one of your products is coming up to maturity. Worth a quick word this week on what happens next. When suits you?`,
      };
    }
    const h = pick.h;
    const days = pick.d;
    const matISO = h.maturesAtIso ?? (days !== undefined ? new Date(nowMs() + days * DAY_MS).toISOString() : null);
    const matStr = matISO ? shortDayFmt.format(Date.parse(matISO)) : "—";
    const grew = h.value >= h.invested;
    const pct1y = h.series.length >= 2 && h.series[0]! > 0 ? Math.round((h.series[h.series.length - 1]! / h.series[0]! - 1) * 100) : 0;

    const details: Array<[string, string]> = [
      ["product", h.name],
      ["invested", RM(h.invested)],
      ["worth now", RM(h.value)],
      ...(h.startIso ? [["started", shortDayFmt.format(Date.parse(h.startIso))] as [string, string]] : []),
      ["matures", `${matStr}${days !== undefined ? ` · in ${days} day${days === 1 ? "" : "s"}` : ""}`],
      ["last update sent", `${h.lastUpdateDaysAgo} days ago`],
    ];

    const report =
      `${h.name} stands at ${RM(h.value)} against ${RM(h.invested)} put in — ` +
      `${grew ? "ahead" : "behind"} by ${RM(Math.abs(h.value - h.invested))}, and ${pct1y >= 0 ? "up" : "down"} ${Math.abs(pct1y)}% on a year ago. ` +
      (h.kind === "structured" || h.kind === "plan"
        ? "A dated product: the outcome was mostly set by its terms, not the market's mood."
        : "A market-priced holding: the year's movement is the market's, the position sized so it could ride it.") +
      (days !== undefined && days <= 30 ? ` The clock matters now — ${days} days to decide what the money does next.` : "");

    return {
      clock: days !== undefined ? `matures in ${days} day${days === 1 ? "" : "s"} · ${matStr}` : "maturity date not on file",
      details,
      report,
      options: null,
      facts:
        `Client: ${c.name}. Product: ${h.name}. Invested: ${h.invested}. Current value: ${h.value}. ` +
        `Matures: ${matStr}${days !== undefined ? ` (in ${days} days)` : ""}. Change vs a year ago: ${pct1y}%.` +
        noteFacts,
      ask:
        "Write the maturity outreach: open with the client's first name, name the product, its maturity date and days remaining, the current value with the 12-month change and the change since inception, then propose taking 15 minutes before the date to decide what the money should do next rather than letting it roll by default — and close with a short agenda drawn from the facts and their notes (safety, income, anything specific they hold). 4-6 sentences, concrete, no jargon, no pressure." +
        ROOM_VOICE,
      template:
        `Hi ${first}, your ${h.name} matures on ${matStr}${days !== undefined ? ` — ${days} day${days === 1 ? "" : "s"} from now` : ""}. ` +
        `Current value is ${RM(h.value)}, ${pct1y >= 0 ? "up" : "down"} ${Math.abs(pct1y)}% over 12 months and ${grew ? "+" : "−"}${RM(Math.abs(h.value - h.invested))} since inception. ` +
        `Worth taking 15 minutes before then to decide what the money should do next, rather than letting it sit by default. ` +
        `We can cover safety, income, and whether the current mix still fits your plans — when suits you this week?`,
    };
  }

  if (stage === "proposing") {
    const outcome = statedOutcome(c);
    const options: RoomOpt[] = ROOM_OPTIONS.map((o) => {
      const rec = outcome ? o.horizon === outcome.horizon : o.horizon === "mid";
      return {
        name: o.name,
        purpose: o.purpose,
        fit:
          o.horizon === "short"
            ? "fits: money needed within ~2 years"
            : o.horizon === "mid"
              ? "fits: 2–4 year goals, steady temperament"
              : "fits: 5+ years, can bear a rough year",
        rec,
        why: rec
          ? outcome
            ? `matches what they said: “${outcome.quote.length > 90 ? `${outcome.quote.slice(0, 90)}…` : outcome.quote}”`
            : "the default middle until they state a goal — ask, then re-anchor"
          : "",
      };
    });
    const days = Math.max(0, Math.floor((nowMs() - c.lastContact) / DAY_MS));
    const q = c.turn.quote;
    const recName = options.find((o) => o.rec)?.name ?? "";

    const lines = options
      .map((o) => `${o.name} — ${o.purpose}`)
      .join(" `` `` ``````````".slice(0, 0) + "\n");

    return {
      clock: `their last word · ${days} day${days === 1 ? "" : "s"} ago`,
      details: [
        ["they asked", q.length > 60 ? `${q.slice(0, 60)}…` : q || "—"],
        ["options on the table", String(options.length)],
        ["their stated outcome", outcome ? `${outcome.horizon}-horizon — ${outcome.cite}` : "not stated yet — worth asking"],
      ],
      report: null,
      options,
      facts:
        `Client: ${c.name}. Options: ${options.map((o) => `${o.name} (${o.purpose})`).join("; ")}. ` +
        `Recommended: ${recName}.` +
        (outcome ? ` Client said: "${outcome.quote}" [${outcome.cite}].` : "") +
        noteFacts,
      ask:
        (options.length <= 3
          ? "Write the options message: lay out each option in one plain line (purpose, who it suits), recommend exactly one and tie the reason strictly to what the client themselves said — quote their words back to them. End by inviting questions. No pressure language."
          : "Too many options to list — write a short message asking one or two guiding questions (timeline, purpose of the money) to narrow the set. Do not list products yet.") +
        ROOM_VOICE,
      template:
        options.length <= 3
          ? `Hi ${first}, as promised — the choices side by side:\n\n${lines}\n\n${outcome ? `Going by your own words — “${outcome.quote.length > 70 ? `${outcome.quote.slice(0, 70)}…` : outcome.quote}” — ${recName} lines up best with what you're aiming for.` : `Once you tell me what this money is for and when you'd want it back, I can say which of these actually fits — that answer should come from your plans, not my preference.`} Happy to walk through any of them, no rush.`
          : `Hi ${first}, before I put every option in front of you, two quick questions so I only show you what actually fits: when would you want this money back in your hands, and what is it working towards? With those answered I can narrow it to two or three genuinely worth your time — matched against your own words, not anyone's opinion.`,
    };
  }

  if (stage === "inquiring") {
    const q = c.turn.quote;
    return {
      clock: `asked · ${c.turn.cite || "—"}`,
      details: [
        ["they asked", q.length > 70 ? `${q.slice(0, 70)}…` : q || "—"],
        ["messages so far", String(c.messageCount)],
        ["known goal", statedOutcome(c) ? `${statedOutcome(c)!.horizon}-horizon` : "unknown — qualify first"],
      ],
      report: null,
      options: null,
      facts: `Client: ${c.name}. Their question: "${q}".` + noteFacts,
      ask:
        "Answer their question in detail from the thread — their words, their situation — then ask ONE qualifying question: what the money is for and roughly when they need it back. Never pitch a product yet." +
        ROOM_VOICE,
      template: `Hi ${first}, good question — and the honest answer depends on two things I don't know yet: what this money is working towards, and when you'd want it back in your hands. A fund that suits a house deposit in two years is the wrong home for retirement money, and vice versa. Tell me those two and I'll point you somewhere specific rather than somewhere general — with the actual numbers side by side.`,
    };
  }

  if (stage === "renewing") {
    const open = c.open.length;
    const timed = book.map((h) => ({ h, d: matDays(h) })).filter((x) => x.d !== undefined).sort((a, b) => a.d! - b.d!)[0];
    return {
      clock: timed?.d !== undefined ? `renewal window · ${timed.d} days` : "renewal in progress",
      details: [
        ["open items", String(open)],
        ...(timed ? [["product", timed.h.name] as [string, string]] : []),
        ...(open > 0 ? [["oldest owed by", c.open[0]!.owedBy] as [string, string]] : []),
      ],
      report: null,
      options: null,
      facts: `Client: ${c.name}. Open items: ${c.open.map((o) => o.text).join("; ") || "none"}.` + noteFacts,
      ask: "Write a detailed, warm nudge to finish the renewal — name each outstanding item and exactly what it needs, offer to make it easy (a call, a pre-filled form), and say what happens once it's done. Deadline-aware, never pushy." + ROOM_VOICE,
      template: `Hi ${first}, the renewal is nearly across the line — ${open > 0 ? `just ${open} item${open === 1 ? "" : "s"} outstanding on the paperwork` : "nothing outstanding on my side"}. I can call and walk it through with you, or send the form pre-filled so it's one signature and done. Either way it's two minutes, and then it's off your desk — which would you prefer?`,
    };
  }

  // completed
  const biggest = [...book].sort((a, b) => b.value - a.value)[0];
  return {
    clock: "aftercare",
    details: [
      ...(biggest ? ([["product", biggest.name], ["value", RM(biggest.value)]] as Array<[string, string]>) : []),
      ["open items", String(c.open.length)],
    ],
    report: null,
    options: null,
    facts: `Client: ${c.name}.${biggest ? ` Product: ${biggest.name}, value ${biggest.value}.` : ""}` + noteFacts,
    ask: "Write the aftercare message: confirm everything is in place, say precisely what happens next (first statement date, when you'll check in, who to call if anything looks off), and thank them plainly. No selling." + ROOM_VOICE,
    template: `Hi ${first} — everything's in place on my side. You'll see the first statement next month, and I'll check in each quarter regardless. Thank you for the trust — and if anything changes on your end, I'm one message away.`,
  };
}

/** Words worth matching when deciding whether a note fed the draft. */
function keyWords(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9%]+/).filter((w) => w.length > 4);
}

function stageRoom(key: ClientKey, stage: Stage): string {
  const c = findClient(key.toLowerCase());
  if (!c) {
    state.room = null;
    return clientsGrid();
  }
  const book = ((liveHoldings() as Holding[] | null) ?? holdings).filter((h) => h.client === key);
  const kit = roomKit(c, stage, book);

  const ai = aiText(`room:${stage}:${c.key}:n${state.roomNonce}`, {
    kind: `room-${stage}`,
    facts: kit.facts,
    ask: kit.ask,
    key: c.key,
  });
  const draft = ai.status === "ready" && ai.text ? ai.text : kit.template;
  const draftLabel =
    ai.status === "ready"
      ? "drafted by Warmline · model, figures table-checked — review, then send"
      : ai.status === "pending"
        ? "warmline is writing from their thread… meanwhile, the honest template"
        : "template — the model is off, every figure is from the book";

  // The left box: live notes first, profile facts as the floor. A note is
  // hot when the draft visibly leans on it — shared words, not vibes.
  const draftWords = new Set(keyWords(draft));
  const notes = (liveNotes(c.key) ?? []).map((n) => ({ text: n.text, cite: n.cite as string | undefined }));
  const rows = (notes.length > 0 ? notes : c.facts.map((f) => ({ text: `${f.k} — ${f.v}`, cite: undefined as string | undefined })))
    .map((n) => {
      const hot = keyWords(n.text).filter((w) => draftWords.has(w)).length >= 2;
      return `
      <div class="nrw${hot ? " hot" : ""}">
        <span class="ntx">${e(n.text)}</span>
        ${n.cite ? `<div class="citerow">${citeChips([n.cite], c.key)}</div>` : ""}
      </div>`;
    })
    .join("");

  const optCards = kit.options
    ? `<div class="ropts">${kit.options
        .map(
          (o) => `
        <div class="ropt${o.rec ? " rec" : ""}">
          ${o.rec ? `<span class="rb">recommended</span>` : ""}
          <span class="on2">${e(o.name)}</span>
          <span class="op2">${e(o.purpose)}</span>
          <span class="of2">${e(o.fit)}</span>
          ${o.why ? `<span class="of2" style="color:var(--foam)">${e(o.why)}</span>` : ""}
        </div>`,
        )
        .join("")}</div>`
    : "";

  return `
    <div class="page fixed">
      <div class="room">
        <div class="rmhead">
          <button class="btn" data-act="room-back">‹ ${e(stage)}</button>
          <span class="hero-h d">${e(c.name)}</span>
          <span class="rmclock">${e(kit.clock)}</span>
          <button class="btn" data-act="open-client" data-client="${c.key}" style="margin-left:auto">Full profile →</button>
        </div>
        ${
          kit.details.length > 0
            ? `<div class="rmfacts">${kit.details
                .map(([k, v]) => `<span class="rf"><span class="rk">${e(k)}</span><span class="rv">${e(v)}</span></span>`)
                .join("")}</div>`
            : ""
        }
        ${kit.report ? `<p class="rmreport">${e(kit.report)}</p>` : ""}
        ${optCards}
        <div class="rmgrid">
          <div class="rmnotes sc">
            <span class="lbl">their key points — lit when the draft uses them</span>
            ${rows || `<span class="sempty">Nothing noted yet — the agent reads every 15 minutes.</span>`}
          </div>
          <div class="rmright">
            <div class="rmdraft">
              <span class="lbl" style="color:var(--iris)">${e(draftLabel)}</span>
              <textarea id="roomdraft" data-keep aria-label="Draft to ${e(c.name)}">${e(state.roomText ?? draft)}</textarea>
              <div class="ctxacts">
                <span class="seg2" style="display:inline-flex">
                  <button aria-current="${state.replyVia === "tg"}" data-act="reply-via" data-via="tg">${e(chatAppOf(c.key))}</button>
                  ${waTab(c.key, "seg")}<button aria-current="${state.replyVia === "em"}" data-act="reply-via" data-via="em">Email</button>
                </span>
                ${sendButton(c.key)}
                ${handoffButtons(c.key, "room")}
                <button class="btn" data-act="room-regen">↻ Regenerate</button>
                <button class="btn" data-act="room-attach">⊕ Attach file</button>
                <input type="file" id="roomfile" style="display:none" aria-hidden="true">
                ${
                  state.roomFile
                    ? `<span class="attchip">${e(state.roomFile.fileName)}<button class="trm" data-act="room-detach" title="Remove attachment">✕</button></span>`
                    : ""
                }
              </div>
              <span class="m" style="font-size:11px;color:var(--t4)">nothing sends without this button — figures come from the book or the draft is refused</span>
            </div>
          </div>
        </div>
      </div>
    </div>`;
}

/**
 * Demo-grade receipts: after a human-approved send, pull the channel up in
 * the OS browser so the message can be seen landing — Telegram Web on the
 * chat, Gmail on the sent thread. Human sends only; nothing automatic
 * opens windows.
 */
function showSendExternally(who: ClientKey, via: "tg" | "em"): void {
  if (via === "tg") {
    // Only an app with a web chat to watch built a chat link.
    const chat = clientMeta(who)?.links.find((l) => l.kind === "chat");
    if (chat?.https) openExternal(chat.https);
  } else {
    const em = clientMeta(who)?.email ?? "";
    openExternal(`https://mail.google.com/mail/u/0/#search/${encodeURIComponent(em !== "" ? `in:sent to:${em}` : "in:sent")}`);
  }
}

function openStage(stage: Stage): void {
  state.stage = state.stage === stage ? null : stage;
  state.room = null;
  state.page = "clients";
  state.cview = "grid";
  setState("open");
}

function body(): string {
  if (state.page === "home") return overviewPage();
  if (state.page === "agenda") return agendaPage();
  if (state.page === "calendar") return calendarPage();
  if (state.page === "desk") return deskPage();
  if (state.page === "assist") return assistPage();
  if (state.page === "clients") {
    if (state.cview === "grid") {
      return state.room !== null ? stageRoom(state.room.key, state.room.stage) : clientsGrid();
    }
    // The selection can go stale under the render: live mode swaps the book
    // after connect, and a seed client open at that moment no longer exists.
    // Falling back to clients[0] here is how a page changed people mid-look.
    const sel = findClient(state.sel.toLowerCase());
    return sel ? clientDetail(sel) : clientsGrid();
  }
  return queuePage(state.page);
}

/* Rendering is a full innerHTML swap, which throws away the focused element —
   fine for a screen you click, fatal for one you type into. Any handler that
   fires per keystroke names the input it wants back and render() restores it,
   caret at the end, after the swap. Scroll offsets in the ask log and the
   message list are preserved the same way, so the view does not jump under the
   cursor while a search narrows. */
let refocus: string | null = null;

/* In-progress edits survive the render storm. Every input/textarea carrying
   data-keep mirrors its live value here on each keystroke, and render() puts
   the value back after the innerHTML swap — the minute ticker and every
   subscription re-render, and an edit that reverts under the advisor's
   hands is how trust dies. Handlers that consume a value call dropKeep so a
   deliberate clear stays cleared. */
const keepEdits = new Map<string, string>();
function dropKeep(id: string): void {
  keepEdits.delete(id);
}

function render(): void {
  // The compact layers are rebuilt every render: the idle pill carries a live
  // countdown and the peek card live counts, and both are cheap strings with
  // no focus or inputs inside. Alert and call layers stay per-notification,
  // written by showNotif.
  /* The pill is only rewritten when what it says has changed, so its arrival
     motion plays for a new signal and not for every data refresh. */
  setIdle(idleLayer());
  need("l-peek").innerHTML = peekLayer();
  if (state.st === "open") {
    /* Whatever the advisor is typing in survives the swap: the focused
       editable's id and caret are captured here and restored below. */
    const active = document.activeElement as HTMLElement | null;
    const activeId =
      active && active.id !== "" && (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement)
        ? active.id
        : null;
    const caret =
      activeId && (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement)
        ? ((active as HTMLTextAreaElement).selectionStart ?? 0)
        : 0;
    /* Any other focused control — a tab, a tile, a chip — is found again by
       what it does, not by identity: the swap below replaces every element,
       and without this a live data refresh dropped keyboard focus to the
       page (WCAG 2.4.3), so a keyboard user could not get down a page that
       kept refreshing. */
    const focusSel = ((): string | null => {
      if (activeId || !active || !island.contains(active)) return null;
      const a = active.closest<HTMLElement>("[data-act]");
      if (!a) return null;
      const parts = ["act", "page", "client", "task", "id", "seg", "sugg", "stage", "day", "by", "rank", "app", "from", "lens", "g", "ev"]
        .map((k) => (a.dataset[k] ? `[data-${k}="${CSS.escape(a.dataset[k]!)}"]` : ""))
        .join("");
      return parts === "" ? null : parts;
    })();

    const keep = new Map<string, number>();
    /* dashbody is the page scroll itself. It joined this list with the desk —
       the first page that scrolls — because a full innerHTML swap resets
       scrollTop to 0, and expanding a row three screens down must not
       teleport anyone back to the greeting. */
    for (const id of ["dashbody", "msgs", "asklog", "daylist", "dayctx", "dayledger", "keynotes", "dlist", "aside", "pfeed", "pimpact"]) {
      const el = document.getElementById(id);
      if (el) keep.set(id, el.scrollTop);
    }

    need("l-open").innerHTML = `<div class="dash">${header()}<main id="dashbody" class="body sc">${body()}</main>${footer()}</div>`;

    afterRender(state.page, need("l-open"));
    /* Structure a screen reader can jump through: the page's title is its
       heading, each tile's title a heading under it. Applied here, once per
       render, rather than re-tagging forty templates. */
    const dash = need("l-open");
    dash.querySelector("#dashbody .hero-h")?.setAttribute("role", "heading");
    dash.querySelector("#dashbody .hero-h")?.setAttribute("aria-level", "1");
    dash.querySelectorAll("#dashbody .tile-h .t, #dashbody .nhead .lbl, #dashbody .rhead .lbl, #dashbody .book .t").forEach((h) => {
      h.setAttribute("role", "heading");
      h.setAttribute("aria-level", "2");
    });
    const tab = navItems().find((n) => n.page === state.page || (n.page === "calendar" && state.page === "agenda"));
    document.title = `${tab?.label ?? "Warmline"} · Warmline`;

    for (const [id, y] of keep) {
      const el = document.getElementById(id);
      if (el) el.scrollTop = y;
    }
    for (const [id, v] of keepEdits) {
      const el = document.getElementById(id);
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) el.value = v;
    }
    if (refocus) {
      const el = island.querySelector<HTMLInputElement>(refocus);
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
      refocus = null;
    } else if (activeId) {
      const el = document.getElementById(activeId);
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        el.focus();
        const at = Math.min(caret, el.value.length);
        el.setSelectionRange(at, at);
      }
    } else if (focusSel && (document.activeElement === document.body || !island.contains(document.activeElement))) {
      need("l-open").querySelector<HTMLElement>(focusSel)?.focus({ preventScroll: true });
    }
  }
  reportHotRect(island);
}

/**
 * Open one client's detail screen.
 *
 * The search box and the filter are cleared on the way in: they belong to the
 * thread being read, and carrying "flagged only" from one client into the next
 * makes the new thread look emptier than it is. The ask-the-agent transcript is
 * deliberately *not* cleared — it is keyed by client, so going back and forth
 * keeps each conversation where you left it.
 */
function openClient(key: ClientKey): void {
  /* Authored copy — approvals, queues, agenda notes — still references seed
     clients, and in live mode the book holds different people. clientById's
     fallback made that click silently open the first client instead; the
     grid is the honest landing when the person a row names is not in the
     book. */
  if (!findClient(key.toLowerCase())) {
    state.page = "clients";
    state.cview = "grid";
    return;
  }
  if (key !== state.sel) {
    state.q = "";
    state.filter = "all";
    state.draft = "";
    // Park this client's reply and pick up the other's: never carry one over.
    saveDraft(state.sel, state.replyDraft);
    state.replyDraft = drafts[key] ?? "";
  }
  state.sel = key;
  state.page = "clients";
  state.cview = "detail";
}

/** Put a question to the agent and append both halves of the exchange. */
function ask(c: ClientView, q: string): void {
  const text = q.trim();
  if (!text) return;
  const log = (state.ask[c.key] ??= []);
  log.push({ from: "you", text: e(text) });

  /* Live mode asks the actual model, which reads the actual thread — the
     canned classifier below is only the seed demo's stand-in now. The reply
     lands as a placeholder that swaps when the answer arrives, claims
     verbatim-gated server-side; an answer whose evidence all died says so to
     the advisor's face instead of dressing up. */
  if (clientMeta(c.key) !== null) {
    const turn: AskTurn = { from: "agent", text: "Reading the thread…" };
    log.push(turn);
    void askAgent(c.key, text)
      .then((r) => {
        turn.text = e(r.uncited ? `${r.answer}\n\n(No verbatim evidence survived the gate — treat this one as the model's guess.)` : r.answer);
        turn.cites = r.cites;
        render();
      })
      .catch((err) => {
        turn.text = e(`The model is unreachable: ${err instanceof Error ? err.message : String(err)}`);
        render();
      });
    state.draft = "";
    render();
    requestAnimationFrame(() => {
      const el = document.getElementById("asklog");
      if (el) el.scrollTop = el.scrollHeight;
    });
    return;
  }

  log.push(answer(c, classify(text)));
  state.draft = "";
  render();
  // The reply lands below the fold on anything but the first exchange.
  requestAnimationFrame(() => {
    const el = document.getElementById("asklog");
    if (el) el.scrollTop = el.scrollHeight;
  });
}

/**
 * Move the island to a state, and render it.
 *
 * Wrapped because of what the failure looks like otherwise. `data-state` is
 * set before render() runs, and the shell reads that attribute to decide how
 * much of the screen to make interactive — so a render that throws on the way
 * to `open` leaves a full-screen, fully transparent, always-on-top window that
 * captures every click and draws nothing. That is not a broken dashboard, it
 * is a laptop that has stopped responding.
 *
 * On a throw the island is put back to idle, which is always renderable, and
 * the shell is told the small rectangle rather than the whole screen.
 */
function setState(st: IslandState): void {
  state.st = st;
  island.dataset.state = st;
  if (st !== "call") delete island.dataset.tone;
  if (st !== "alert" && st !== "call") {
    window.clearTimeout(dwellTimer);
    current = null;
  }
  /* Anything that is not the hover taking over discards the parked
     notification. Resuming an alert minutes later, because it happened to be
     interrupted before the dashboard was opened, would be a message arriving
     out of nowhere. */
  if (st === "open" || st === "idle") parked = null;
  if (st !== "open") state.lit = null;
  /* Focus is taken on open and never on the compact states: a pill that
     steals the caret from whatever is being typed behind it is a pill nobody
     keeps running, but a dashboard that cannot be closed with Escape because
     the keystroke went to the editor behind is just as bad. */
  if (st === "open") focusWindow();

  try {
    render();
  } catch (err) {
    console.error("[warmline] render failed — falling back to idle", err);
    if (st !== "idle") {
      state.st = "idle";
      island.dataset.state = "idle";
      try {
        render();
      } catch (fatal) {
        console.error("[warmline] idle render failed too", fatal);
      }
    }
    reportHotRect(island);
  }
}

/** Scroll the cited message into view and light it up. */
function focusCite(id: string): void {
  requestAnimationFrame(() => {
    const host = document.getElementById("msgs");
    const target = host?.querySelector<HTMLElement>(`[data-mid="${id}"]`);
    if (!host || !target) return;
    host.scrollTop = target.offsetTop - host.clientHeight / 2 + target.clientHeight / 2;
  });
}



/* Bound once to the island rather than to the names themselves, because
   render() replaces those on every state change. */
initScramble(island);


/* Hover-with-intent. A deliberate hover expands to the summary card; a
   cursor merely passing through does not — the 160ms delay filters the
   drive-bys that made the earlier version feel like it was dodging the
   pointer. The island grows around a fixed top-centre anchor, so nothing
   slides. Hovering a visible notification pauses its dwell so it can
   actually be read; leaving gives it 2.5s more, then it retires. */
let hoverTimer: number | undefined;
/**
 * Grace before a hover is believed to be over.
 *
 * The shell can hand the page a spurious pointerleave: it samples the cursor
 * on a 60ms timer and flips the window between capturing and ignoring, so a
 * pointer resting near the edge produces leave/enter pairs it never asked for.
 * Collapsing on the first of those is what made the island flutter. Waiting a
 * beat and cancelling on re-entry absorbs the noise while still feeling
 * immediate — 140ms is under the threshold where a deliberate exit starts to
 * feel sticky.
 */
let leaveTimer: number | undefined;
const LEAVE_GRACE = 140;

/**
 * Hover intent, measured in stillness rather than in elapsed time.
 *
 * A plain delay cannot tell a hover from a pass. The pill is 232px wide and a
 * cursor crossing it on the way somewhere else is inside it for longer than any
 * delay short enough to still feel responsive — so it expanded mid-sweep and
 * collapsed again the moment the pointer left. From the outside that reads as
 * the island flinching at passing traffic.
 *
 * Stillness separates the two cleanly. The timer restarts on every real
 * movement, so it only ever elapses once the pointer has come to rest: a sweep
 * never expands the island at all, and a deliberate hover — which always ends
 * in stopping — still does.
 */
const HOVER_DWELL = 260;

/**
 * Movement below this is not movement.
 *
 * A hand resting on a mouse still emits pointermove; without a floor the timer
 * would be restarted by tremor forever and the island would never open.
 */
const JITTER = 4;

let lastPoint: { x: number; y: number } | null = null;

/* The last pointer sighting over this window, and how fast it was moving.
   Presence checks read THIS, not :hover — see pointerIsOnIsland. */
const lastSeen = { x: 0, y: 0, t: 0, v: 0 };

/** The states a deliberate hover may expand out of. */
const COMPACT = new Set<IslandState>(["idle", "alert", "call"]);

/**
 * Is the pointer genuinely on the island right now?
 *
 * Asked rather than assumed, because pointerleave cannot be relied on here.
 * The shell flips this window between capturing the cursor and ignoring it on
 * a 60ms timer, and when it flips to ignoring the page simply stops receiving
 * pointer events — with no leave to mark the moment. A hover armed on the way
 * in then fires after the cursor has already swept past and gone, expanding an
 * island nobody is pointing at, with no matching leave to collapse it again.
 * Sweeping across repeatedly is exactly the gesture that produces it.
 *
 * :hover turned out to share the failure: with no leave delivered it stays
 * stale-true and the phantom expand fires anyway. Recency is the honest
 * answer — a departed cursor stops producing events the moment the shell
 * resumes ignoring the window, so a fresh sighting inside the pill's real
 * box is the only state that counts as "on it".
 */
function pointerIsOnIsland(): boolean {
  const r = island.getBoundingClientRect();
  const inside =
    lastSeen.x >= r.left && lastSeen.x <= r.right && lastSeen.y >= r.top && lastSeen.y <= r.bottom;
  if (!inside) return false;
  // Fresh sighting: present. Stale sighting: a resting hand produces no
  // events either — only a FAST last movement means the cursor outran its
  // pointerleave and is genuinely gone.
  if (performance.now() - lastSeen.t < 150) return true;
  return lastSeen.v < 0.35;
}

function armHover(): void {
  window.clearTimeout(hoverTimer);
  hoverTimer = window.setTimeout(() => {
    if (!COMPACT.has(state.st)) return;
    // The gesture that armed this may have finished long ago.
    if (!pointerIsOnIsland()) return;
    setState("peek");
  }, HOVER_DWELL);
}

/**
 * Collapse a summary card the pointer has left without saying so.
 *
 * The same missing-leave problem, one step later: expanded correctly, then the
 * cursor goes without the page hearing about it, and the card stays open. The
 * poll is cheap and only ever acts when the DOM already disagrees with the
 * state, so it corrects that case and does nothing the rest of the time.
 */
window.setInterval(() => {
  if (state.st !== "peek") return;
  if (pointerIsOnIsland()) return;
  window.clearTimeout(leaveTimer);
  if (!resumeParked()) setState("idle");
}, 120);

island.addEventListener("pointerenter", (ev) => {
  // Back before the grace ran out: the leave never really happened.
  window.clearTimeout(leaveTimer);
  /* A notification pauses while the pointer is on it, so it can be read
     rather than snatched away mid-sentence — and is set aside with whatever
     time it had left, in case the hover expands past it. */
  if ((state.st === "alert" || state.st === "call") && current) {
    window.clearTimeout(dwellTimer);
    const left = current.dwell === null ? null : Math.max(0, current.dwell - (Date.now() - shownAt));
    parked = left === null || left > 0 ? { notif: current, left } : null;
  }

  // Resting expands from any compact state. Restricting this to idle meant a
  // notification made the island stop responding to the pointer entirely.
  if (!COMPACT.has(state.st)) return;
  lastSeen.x = ev.clientX;
  lastSeen.y = ev.clientY;
  lastSeen.t = performance.now();
  lastSeen.v = 0;
  lastPoint = { x: ev.clientX, y: ev.clientY };
  armHover();
});

/* Every real movement restarts the clock, so it can only elapse where the
   pointer has stopped. This is what makes a sweep cost nothing. */
island.addEventListener("pointermove", (ev) => {
  const now = performance.now();
  const dt = now - lastSeen.t;
  if (dt > 0 && dt < 200) {
    lastSeen.v = Math.hypot(ev.clientX - lastSeen.x, ev.clientY - lastSeen.y) / dt;
  }
  lastSeen.x = ev.clientX;
  lastSeen.y = ev.clientY;
  lastSeen.t = now;
  if (!COMPACT.has(state.st)) return;
  if (lastPoint && Math.hypot(ev.clientX - lastPoint.x, ev.clientY - lastPoint.y) < JITTER) return;
  lastPoint = { x: ev.clientX, y: ev.clientY };
  armHover();
});

island.addEventListener("pointerleave", () => {
  window.clearTimeout(hoverTimer);
  lastPoint = null;
  lastSeen.t = 0;
  lastSeen.v = 99;
  if (state.st === "peek") {
    window.clearTimeout(leaveTimer);
    leaveTimer = window.setTimeout(() => {
      if (state.st !== "peek") return;
      // Whatever the hover interrupted gets the rest of its time back; if it
      // ran out while being read, the island simply returns to the pill.
      if (!resumeParked()) setState("idle");
    }, LEAVE_GRACE);
  } else if (state.st === "alert" || state.st === "call") {
    if (current?.dwell !== null) {
      window.clearTimeout(dwellTimer);
      dwellTimer = window.setTimeout(() => {
        if (state.st === "alert" || state.st === "call") setState("idle");
      }, 2500);
    }
  }
});

island.addEventListener("click", (ev) => {
  const hit = (ev.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!hit) return;
  const act = hit.dataset.act;
  const key = hit.dataset.client as ClientKey | undefined;

  switch (act) {
    case "open":
      setState("open");
      return;
    case "enclave":
      toggleEnclavePanel();
      return;
    case "enclave-check":
      void recheckEnclave();
      return;
    case "enclave-on":
      void startEnclaveJob("on");
      return;
    case "enclave-off":
      void startEnclaveJob("off");
      return;
    case "enclave-chain": {
      // Only the explorer URL tee/chain.ts built; the shell allowlists it too.
      const url = hit.dataset.url ?? "";
      if (!url.startsWith("https://sepolia.etherscan.io/")) return;
      if (isTauri) openExternal(url);
      else window.open(url, "_blank", "noopener");
      return;
    }
    case "quit":
      quit();
      return;
    /* The toggle waits for the shell's answer before it moves. If the OS
       declines — the capture-exclusion flag needs Windows 10 2004 or newer —
       the control stays off rather than telling the advisor they are hidden
       when they are not. */
    case "theme": {
      // The tokens in index.html do the work; this only flips the attribute
      // and remembers it. Storage can throw, and the switch still applies.
      const root = document.documentElement;
      themeFade();
      const light = root.dataset.theme !== "light";
      if (light) root.dataset.theme = "light";
      else delete root.dataset.theme;
      try {
        localStorage.setItem("chadbuddy:theme", light ? "light" : "dark");
      } catch {
        /* this session only */
      }
      render();
      return;
    }
    case "protect": {
      const want = !state.hidden;
      void setContentProtected(want).then((applied) => {
        state.hidden = applied;
        if (want && !applied) {
          console.warn("[warmline] the shell declined to hide the window from capture");
        }
        render();
      });
      return;
    }
    case "page":
      state.page = (hit.dataset.page ?? "home") as Page;
      // The up-next tile browses temporarily; landing on the overview snaps
      // it back to the actual next thing, so "ago" can never greet you.
      if (state.page === "home") state.up = null;
      // A section tab goes to the section, so clicking "clients" from inside a
      // client returns to the grid rather than looking like a dead button.
      if (state.page === "clients") state.cview = "grid";
      setState("open");
      return;
    /* Answering a proposal. Book first, reply second, in that order on
       purpose: a booked slot with the reply still unsent is a card the
       advisor can see and finish; a sent "6pm works" with the booking failed
       is a promise the diary doesn't hold. The card leaves the page by
       subscription when the status flips, not by anything here. */
    case "proposal-book": {
      const pid = hit.dataset.pid;
      const p = openProposals().find((x) => x.id === pid);
      if (!p) return;
      const btn = hit as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "Booking…";
      void acceptProposal(p.id)
        .then(async (res) => {
          if (!res.booked) {
            btn.textContent = res.reason ?? "not booked";
            return;
          }
          btn.textContent = "Replying…";
          await queueSend(p.key as ClientKey, proposalReply(p));
          showSendExternally(p.key as ClientKey, "tg");
        })
        .catch((err: unknown) => {
          btn.disabled = false;
          btn.textContent = "Book & reply";
          console.error("[warmline] proposal failed", err);
        });
      return;
    }
    case "proposal-decline": {
      const pid = hit.dataset.pid;
      if (!pid) return;
      (hit as HTMLButtonElement).disabled = true;
      void declineProposal(pid).catch((err: unknown) => {
        (hit as HTMLButtonElement).disabled = false;
        console.error("[warmline] decline failed", err);
      });
      return;
    }
    /* Every route into a client — a card, an overview tile, a queue row, a
       notification, a citation — lands on the same detail screen. There is no
       longer a profile/record split to choose between. */
    case "open-client":
    case "open-profile":
    case "open-record":
      if (key) openClient(key);
      setState("open");
      return;
    /* Stepping only changes what the tile is describing, so it re-renders
       where it stands rather than routing anywhere. */
    case "up-step": {
      const dir = Number(hit.dataset.dir ?? 0);
      const at = state.up ?? nextUpIndex;
      const to = at + dir;
      // Stepping past the end of today hands the tile back to the look-ahead.
      state.up = to > bigSlots.length - 1 ? null : Math.max(0, to);
      render();
      return;
    }
    /* The strip is a filter, not a chart with a tooltip. A stage is only
       useful once it resolves to the names inside it, so the click carries
       straight through to the list rather than expanding in place. */
    case "stage": {
      const want = hit.dataset.stage as Stage | undefined;
      if (want) openStage(want);
      return;
    }
    /* The advisor saying the meeting has not finished. Everything downstream
       — who is told, and how late they are told they are — follows from this
       one fact, which is why it is a tap and not an inference. */
    /* Resolving a pencilled-in block. Both write to the real calendar, which
       is the point: a block the advisor confirmed here has to be confirmed on
       the phone they will actually check. */
    case "confirm-slot":
    case "drop-slot": {
      const id = hit.dataset.slot;
      if (id) {
        void calendarSource()
          .settle(id, act === "confirm-slot" ? "confirmed" : "cancelled")
          .then(refreshCalendar)
          .then(render)
          .catch((err) => console.error("[warmline] could not settle", id, err));
      }
      return;
    }
    case "month-step": {
      const by = Number(hit.dataset.by ?? "0");
      const base = new Date(state.month ?? nowMs());
      base.setDate(1);
      base.setHours(0, 0, 0, 0);

      if (by === 0) state.month = null;
      else {
        base.setMonth(base.getMonth() + by);
        state.month = base.getTime();
      }

      void refreshMonth(state.month ?? nowMs()).then(render);
      render();
      return;
    }

    case "wk-step": {
      const by = Number(hit.dataset.by ?? "0");
      if (by === 0) state.wk = null;
      else state.wk = mondayOf(state.wk ?? nowMs()) + by * 7 * 86_400_000;
      void refreshWeek(state.wk ?? nowMs()).then(render);
      render();
      return;
    }

    /* A day, from either view. Closing the overlay here is what makes the
       month usable as a jump: summon it, click the day, land on the day. */
    case "cal-day": {
      const at = Number(hit.dataset.day ?? "");
      if (Number.isFinite(at)) {
        state.calDay = at;
        state.calOverlay = false;
        void refreshMonth(at).then(render);
      }
      render();
      return;
    }

    case "cal-back":
      state.calDay = null;
      render();
      return;

    case "cal-over":
      state.calOverlay = !state.calOverlay;
      render();
      return;

    case "cal-seg": {
      const seg = hit.dataset.seg;
      state.calOverlay = false;
      state.calDay = null;
      if (seg === "today") {
        state.page = "calendar";
        state.planToday = true;
      } else if (seg === "day") {
        state.page = "agenda";
      } else {
        state.planToday = false;
        const v = seg === "month" ? "month" : "week";
        state.page = "calendar";
        state.calView = v;
        try {
          localStorage.setItem("cb-calview", v);
        } catch {
          /* private mode: the choice lasts the session */
        }
      }
      render();
      return;
    }

    case "cal-view": {
      const v = hit.dataset.view === "month" ? "month" : "week";
      state.calView = v;
      state.calOverlay = false;
      try {
        localStorage.setItem("cb-calview", v);
      } catch {
        /* private mode: the choice lasts the session */
      }
      render();
      return;
    }

    /* The weekly dot: cycle the rating in place. An unrated meeting jumps
       straight to "important" — that is the likeliest intent of the tap. */
    case "cal-rate": {
      const id = hit.dataset.ev;
      const ev = id ? findCalEvent(id) : undefined;
      if (id && ev) {
        const next: Importance =
          ev.importance === undefined || ev.importance === "routine"
            ? ev.importance === undefined
              ? "important"
              : "important"
            : ev.importance === "important"
              ? "key"
              : "routine";
        void calendarSource()
          .annotate(id, { importance: next })
          .then(refreshCalendar)
          .then(() => {
            if (next === "key") prepTaskFor(id);
            render();
          })
          .catch((err) => console.error("[warmline] could not rate", id, err));
      }
      return;
    }

    /* The explicit three-way control, on rail cards and the day page. */
    case "cal-set": {
      const id = hit.dataset.ev;
      const imp = hit.dataset.imp as Importance | undefined;
      if (id && imp) {
        void calendarSource()
          .annotate(id, { importance: imp })
          .then(refreshCalendar)
          .then(() => {
            if (imp === "key") prepTaskFor(id);
            render();
          })
          .catch((err) => console.error("[warmline] could not rate", id, err));
      }
      return;
    }

    /* Confirming from the rail writes everything at once: the rating chosen
       (routine if none was), the prep note as typed, and the booking itself.
       All three land on the real Google event, because the calendar on the
       advisor's phone is the real one. */
    case "rail-confirm":
    case "rail-save":
    case "rail-drop": {
      const id = hit.dataset.ev;
      if (!id) return;
      const ev = findCalEvent(id);
      const ta = document.getElementById(`prep-${id}`) as HTMLTextAreaElement | null;
      const prepUser = ta?.value.trim() ?? "";

      dropKeep(`prep-${id}`);
      const run = async (): Promise<void> => {
        if (act === "rail-drop") {
          await calendarSource().settle(id, "cancelled");
        } else {
          await calendarSource().annotate(id, {
            importance: ev?.importance ?? (ev ? suggestImportance(ev) : "routine"),
            ...(prepUser !== "" || ev?.prepUser ? { prepUser } : {}),
          });
          if (act === "rail-confirm") {
            await calendarSource().settle(id, "confirmed");
            if ((ev?.importance ?? (ev ? suggestImportance(ev) : "routine")) === "key") prepTaskFor(id);
          }
        }
        await refreshCalendar();
        render();
      };
      void run().catch((err) => console.error("[warmline] rail action failed", id, err));
      return;
    }

    /* The call: Telegram Web in Warmline's own window, on this client's
       chat — no desktop app needed, first use links the device by QR. The
       OS deep link survives only as the fallback for when the window cannot
       be created. */
    case "call-tg": {
      // Only reachable when consent is already on file — without it the button
      // carries consent-ask instead, and the recorder is never armed by
      // accident.
      if (!key) return;
      /* Calling while one capture is believed live is allowed, and says so.
         Navigating the Telegram window does end whatever was recording, but
         refusing the call was the worse failure — see callButton. */
      if (state.capture !== null && state.capture.key !== key) {
        console.warn("[warmline] starting a new call — any recording still running is abandoned");
      }
      dialClient(key, hasConsent(key));
      state.consentAsk = null;
      render();
      return;
    }

    /* Nobody has asked this client yet. The click opens the sentence rather
       than the call: the prompt is the thing that makes the recording a
       decision the other person took part in, and a prompt shown after the
       recorder starts is a recording taken without asking. */
    case "consent-ask":
      if (key) state.consentAsk = key;
      render();
      return;

    /* They said yes, out loud, on the line. Written down before the window
       opens — the httpAction re-reads this table when the audio arrives, so a
       recording armed ahead of the row is a recording thrown away on landing.
       If the write fails the call still happens, unrecorded: losing a call
       because the consent ledger was unreachable would be the wrong trade. */
    case "consent-grant": {
      if (!key) return;
      const btn = hit as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "Saving…";
      void grantConsent(key, "spoken-on-call")
        .then(() => {
          state.consentAsk = null;
          dialClient(key, true);
          render();
        })
        .catch((err: unknown) => {
          console.error("[warmline] consent not recorded", err);
          btn.disabled = false;
          btn.textContent = "They agreed — start recording";
          showNotif({
            kind: "reminder", client: null, title: "Consent not saved",
            body: "The call will go through without recording.",
            meta: "", tag: "CALL", tone: "critical", dwell: 6000,
          });
          state.consentAsk = null;
          dialClient(key, false);
          render();
        });
      return;
    }

    /* "Not now" still dials. A declined consent is a declined recording, not a
       declined call — and the moment this button starts blocking calls is the
       moment advisors learn to press the other one regardless of the answer
       they actually got. */
    case "consent-decline":
      if (!key) return;
      state.consentAsk = null;
      dialClient(key, false);
      render();
      return;

    /* Withdrawing it. A tombstone server-side rather than a delete, so the
       record still shows that consent existed and when it stopped. */
    case "consent-revoke": {
      if (!key) return;
      const btn = hit as HTMLButtonElement;
      btn.disabled = true;
      void revokeConsent(key)
        .then(() => render())
        .catch((err: unknown) => {
          btn.disabled = false;
          console.error("[warmline] consent not revoked", err);
        });
      return;
    }

    /* The advisor telling us the recorded call is over. Rust cannot know — the
       recorders are in the tgweb window's renderer — so this is the only
       signal that exists, short of the 45-minute expiry that backs it up. */
    case "capture-done":
      endCapture();
      render();
      return;

    /* ── the meeting workspace ─────────────────────────────────────────
       Recording is started from a calendar row or ad hoc, and in both cases
       consent is checked before the microphone is asked for. The page refuses
       rather than asking and then discarding, because a client who has not
       agreed should not have their voice captured and then deleted on
       principle — they should not have it captured. */
    case "meet-start": {
      const who = hit.dataset.client as ClientKey | undefined;
      const title = hit.dataset.title ?? "Meeting";
      if (!who) return;
      if (!hasConsent(who)) {
        /* Asked on this page. Diverting to the client page lost the meeting
           the advisor was in the middle of starting, which is the one thing
           they were doing. */
        setAskingConsent(who, title);
        render();
        return;
      }
      void startMeeting(who, title).then(() => render());
      return;
    }

    case "meet-adhoc": {
      /* No calendar row, so somebody has to say who this is with. The
         currently selected client is the obvious candidate and is still
         confirmed rather than assumed — filing one client's words under
         another is the one unrecoverable error here, and the verbatim gate
         cannot catch it because the quote would be real. */
      const who = state.sel;
      if (!who) return;
      const title = `Meeting with ${clients.find((c) => c.key === who)?.name ?? who}`;
      if (!hasConsent(who)) {
        setAskingConsent(who, title);
        render();
        return;
      }
      void startMeeting(who, title).then(() => render());
      return;
    }

    case "meet-consent-yes": {
      const who = hit.dataset.client as ClientKey | undefined;
      const title = hit.dataset.title ?? "Meeting";
      if (!who) return;
      void grantConsent(who, "spoken-on-call")
        .then(() => {
          setAskingConsent(null);
          return startMeeting(who, title);
        })
        .then(() => render())
        .catch(() => render());
      return;
    }

    /* Declining still opens the meeting, unrecorded. The advisor was about to
       have it either way, and refusing to proceed would be answering a
       question nobody asked. */
    case "meet-consent-no": {
      setAskingConsent(null);
      render();
      return;
    }

    case "meet-consent-cancel":
      setAskingConsent(null);
      render();
      return;

    case "meet-stop": {
      /* Read from the DOM rather than state: the textarea is the truth while
         it has focus, and a keystroke may not have reached the store yet. */
      const box = document.getElementById("mynotes") as HTMLTextAreaElement | null;
      void stopMeeting(box?.value ?? "").then(() => render());
      return;
    }

    case "meet-open":
      setOpenMeeting(hit.dataset.meeting ?? null);
      render();
      return;

    case "meet-close":
      setOpenMeeting(null);
      render();
      return;

    case "meet-view":
      setNoteView(hit.dataset.meeting ?? "", hit.dataset.view === "mine" ? "mine" : "enhanced");
      render();
      return;

    /* Approve and send. The summary goes through the same outbox every other
       message uses, and the button holds its result for a few seconds — the
       news desk taught that lesson: a send button that snaps back looks like
       it did nothing, and the natural response is to press it again. */
    case "meet-send": {
      const id = hit.dataset.meeting ?? "";
      const m = meetingRows.find((x) => x.meetingId === id);
      if (!m || !m.summary || m.sentTs) return;
      const btn = hit as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "Sending…";
      void queueSend(m.clientKey as ClientKey, m.summary)
        .then(async () => {
          await markSummarySent(id);
          btn.textContent = "Sent ✓";
          showNotif({
            kind: "reminder",
            client: m.clientKey as ClientKey,
            title: "Summary queued",
            body: "It appears in the thread once the app confirms it.",
            meta: "meeting write-up",
            tag: "SENT",
            tone: "butter",
            dwell: 6000,
          });
        })
        .catch((err: unknown) => {
          btn.disabled = false;
          btn.textContent = "Approve & send to client";
          console.error("[warmline] write-up send failed", err);
          showNotif({
            kind: "reminder",
            client: m.clientKey as ClientKey,
            title: "Summary not sent — the write-up is kept",
            body: "Check the connection dot in the header, then press Approve & send again.",
            meta: "meeting write-up",
            tag: "FAILED",
            tone: "critical",
            dwell: 7000,
          });
        });
      return;
    }

    /* Take the draft to the app: record it, then open the app on the chat
       with the text typed in. The advisor sends it there; the message comes
       back into the thread when the app reports it. */
    case "handoff": {
      const who = hit.dataset.client as ClientKey | undefined;
      const app = hit.dataset.app ?? "";
      const link = who ? clientMeta(who)?.links.find((l) => l.kind === "draft" && l.app === app) : undefined;
      if (!who || !link) return;
      let text = "";
      let rank: string | undefined;
      if (hit.dataset.from === "reply") text = state.replyDraft;
      else if (hit.dataset.from === "room")
        text = (document.getElementById("roomdraft") as HTMLTextAreaElement | null)?.value ?? "";
      else {
        rank = hit.dataset.rank;
        const idea = rank === undefined ? undefined : (ideas[who] ?? []).find((x) => x.rank === rank);
        text = rank !== undefined && isEditing(who, rank) ? state.editText : (idea?.draft ?? "");
      }
      text = text.trim();
      /* An empty box still opens the chat: the press asked for the app, and
         doing nothing read as a broken button. Only a real draft is recorded
         as a hand-off, since there is nothing to attribute otherwise. */
      if (text !== "") {
        void recordHandoff(who, text, app, rank).catch((err) =>
          console.error("[warmline] hand-off not recorded", err instanceof Error ? err.message : err),
        );
      }
      void openLink(link, text);
      return;
    }

    /* WhatsApp for a client whose chat is elsewhere (or on WhatsApp but
       outside its reply window): open the app's WhatsApp window on them with
       the draft typed in. Nothing sends from here; an empty box still opens
       the chat. Only a real draft is recorded as a hand-off. */
    case "wa-open": {
      const who = hit.dataset.client as ClientKey | undefined;
      const link = who ? whatsappLink(who) : undefined;
      if (!who || !link) return;
      const box = (document.getElementById("roomdraft") as HTMLTextAreaElement | null) ?? null;
      const text = (box && box.closest(".rmdraft") && hit.closest(".rmdraft") ? box.value : state.replyDraft).trim();
      if (text !== "") {
        void recordHandoff(who, text, "WhatsApp").catch((err) =>
          console.error("[warmline] hand-off not recorded", err instanceof Error ? err.message : err),
        );
      }
      void openLink(link, text);
      return;
    }

    case "phone-save": {
      const who = hit.dataset.client;
      const box = document.getElementById("phonebox") as HTMLInputElement | null;
      if (who && box) {
        void setClientPhone(who, box.value)
          .then(() => render())
          .catch((err) => {
            const why = err instanceof Error ? err.message : String(err);
            console.error("[warmline] phone save failed", why);
            showNotif({ kind: "reminder", client: null, title: "Number not saved", body: "Use the full number with country code, e.g. 60123456789.", meta: "", tag: "WHATSAPP", tone: "critical", dwell: 6000 });
          });
      }
      return;
    }

    case "email-save": {
      const who = hit.dataset.client;
      const box = document.getElementById("emailbox") as HTMLInputElement | null;
      if (who && box) {
        void setClientEmail(who, box.value)
          .then(() => render())
          .catch((err) => {
            console.error("[warmline] email save failed", err);
            showNotif({ kind: "reminder", client: null, title: "Email not saved", body: "Check the address, then press Save again.", meta: "", tag: "EMAIL", tone: "critical", dwell: 6000 });
          });
      }
      return;
    }

    case "reply-via": {
      state.replyVia = hit.dataset.via === "em" ? "em" : hit.dataset.via === "wa" ? "wa" : "tg";
      // The room draft is being edited in place — a channel change must not
      // throw the advisor's words away with the re-render.
      const box = document.getElementById("roomdraft") as HTMLTextAreaElement | null;
      if (box) state.roomText = box.value;
      render();
      return;
    }

    /* The send. Both channels end here, at a person pressing a button on a
       message they wrote — nothing about this path is autonomous. Telegram
       rides the outbox and comes back into the thread through the bridge's
       echo; email is fire-and-notify because it is not part of the citation
       record. */
    case "reply-send": {
      const who = hit.dataset.client;
      if (state.replyVia === "wa") {
        document.querySelector<HTMLButtonElement>('.composer [data-act="wa-open"]')?.click();
        return;
      }
      const text = state.replyDraft.trim();
      if (!who) return;
      /* Nothing to send: say so where the eye is, instead of a silent press. */
      if (text === "") {
        shakeOn('[data-act="reply-send"]');
        (document.querySelector('[data-act="reply-input"]') as HTMLTextAreaElement | null)?.focus();
        return;
      }
      const mailTo = clientMeta(who as ClientKey)?.email ?? "";
      if (state.replyVia === "em" && mailTo === "") {
        shakeOn('[data-act="reply-send"]');
        document.getElementById("emailbox")?.focus();
        showNotif({ kind: "reminder", client: who, title: "No email address yet", body: "Add their address in the side panel and press Save, then Send.", meta: "", tag: "EMAIL", tone: "critical", dwell: 6000 });
        return;
      }

      const done = (title: string, body: string, tone: "butter" | "critical"): void => {
        showNotif({ kind: "reminder", client: who, title, body: body.slice(0, 110), meta: "", tag: tone === "critical" ? "FAILED" : "SENT", tone, dwell: 6000 });
      };
      /* An error names what failed and how to recover (impeccable clarify):
         the draft stays in the box, and the hand-off is always the way round.
         A short server reason is shown; a long one stays in the console. */
      const app = chatAppOf(who as ClientKey);
      const failed = (err: unknown): void => {
        const why = err instanceof Error ? err.message : String(err);
        console.error("[warmline] send failed", why);
        shakeOn('[data-act="reply-send"]');
        done(
          "Not sent — your draft is kept",
          `${why.length <= 60 ? `${why}. ` : ""}Try again in a moment${state.replyVia === "tg" ? `, or use Open in ${app}` : ""}.`,
          "critical",
        );
      };

      if (state.replyVia === "tg") {
        void queueSend(who, text)
          .then(() => {
            state.replyDraft = "";
            saveDraft(who, "");
            render();
            // Queued is not delivered: the button says only what is true.
            confirmOn('[data-act="reply-send"]', "✓ Queued");
            done("Queued", `It appears in the thread once ${app} confirms it.`, "butter");
            showSendExternally(who, "tg");
          })
          .catch(failed);
      } else {
        void sendEmail(who, `Message from ${ADVISOR}`, text)
          .then(() => {
            state.replyDraft = "";
            saveDraft(who, "");
            render();
            confirmOn('[data-act="reply-send"]', "✓ Sent");
            done("Email sent", `to ${clientMeta(who)?.email ?? "their address"}`, "butter");
            showSendExternally(who, "em");
          })
          .catch((err: unknown) => {
            /* No mailbox on the deployment yet: hand the email to the
               advisor's own mail app, written and addressed, rather than
               stopping at an error. They press send there. */
            const why = err instanceof Error ? err.message : String(err);
            if (!/not connected/i.test(why)) return failed(err);
            openMailDraft(mailTo, `Message from ${ADVISOR}`, text);
            done("Opened in your mail app", `To ${mailTo} — press send there. Connect Gmail to send from here.`, "butter");
          });
      }
      return;
    }

    /* A task chip on the day pages opens its detail panel in place. */
    case "task-sel": {
      const id = hit.dataset.task;
      if (id) {
        state.taskSel = state.taskSel === id ? null : id;
        render();
      }
      return;
    }

    case "agenda-step": {
      const by = Number(hit.dataset.by ?? "0");
      const today = startOfDay(nowMs());
      if (by === 0) state.agendaDay = null;
      else {
        const next = startOfDay((state.agendaDay ?? today) + by * DAY_MS);
        state.agendaDay = next === today ? null : next;
      }
      state.taskSel = null;
      void refreshMonth(state.agendaDay ?? today).then(render);
      render();
      return;
    }

    case "task-move-to": {
      const id = hit.dataset.task;
      const inp = id ? (document.getElementById(`tmove-${id}`) as HTMLInputElement | null) : null;
      const when = inp?.value ? Date.parse(`${inp.value}T12:00:00`) : NaN;
      if (id && Number.isFinite(when)) void taskMove(id, when).then(() => render());
      return;
    }

    /* A peek stat opens the page that can clear it. */
    case "peek-go": {
      const page = (hit.dataset.page ?? "home") as Page;
      state.page = page;
      if (page === "clients") state.cview = "grid";
      if (page === "calendar") {
        state.calDay = null;
        state.planToday = true;
      }
      setState("open");
      return;
    }

    case "contract-open": {
      const seg = hit.dataset.seg as "meetings" | "due" | "done" | "overdue" | undefined;
      if (seg) {
        state.contractOpen = state.contractOpen === seg ? null : seg;
        render();
      }
      return;
    }

    case "cal-filter": {
      const f = hit.dataset.f as "meetings" | "emails" | "outreach" | undefined;
      if (f) {
        state.calFilters[f] = !state.calFilters[f];
        try {
          localStorage.setItem("cb-calfilters", JSON.stringify(state.calFilters));
        } catch {
          /* private mode: the choice lasts the session */
        }
        render();
      }
      return;
    }

    /* The person's verdict on a suggestion. Accept files the task with the
       suggestion's cite riding along; dismiss is remembered so the same
       reading cannot come back tomorrow wearing a fresh id. */
    case "sugg-accept":
    case "sugg-dismiss": {
      const id = hit.dataset.sugg;
      if (!id) return;
      const s = suggestions().find((x) => x.id === id);
      const accepted = act === "sugg-accept";
      (hit as HTMLButtonElement).disabled = true;
      void foldAway(hit.closest<HTMLElement>(".srow, .alrow"));
      void resolveSuggestion(id, accepted)
        .then(() => {
          if (s) {
            const n: Notif = {
              kind: "reminder", client: s.clientKey, title: accepted ? "On the plan" : "Dismissed",
              body: s.title.slice(0, 60), meta: `due ${shortDayFmt.format(s.dueMs)}`,
              tag: "TASK", tone: "butter", dwell: 4500,
            };
            if (state.st === "open" && canUndo(accepted)) {
              toast(n, {
                label: "Undo",
                run: () => {
                  void reopenSuggestion(s)
                    .then((ok) => {
                      if (!ok) toast({ ...n, title: "Can't undo", body: "That task was already done." });
                      render();
                    })
                    .catch((err: unknown) => console.error("[warmline] undo failed", err));
                },
              });
            } else if (accepted) {
              showNotif(n);
            }
          }
          render();
        })
        .catch((err: unknown) => {
          (hit as HTMLButtonElement).disabled = false;
          console.error("[warmline] suggestion resolve failed", err);
        });
      return;
    }

    case "sugg-run": {
      const btn = hit as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "reading…";
      void runSuggest()
        .then((n) => {
          showNotif({
            kind: "reminder",
            client: null,
            title: n === null ? "Seed mode" : n === 0 ? "Nothing new" : `${n} new suggestion${n === 1 ? "" : "s"}`,
            body:
              n === null
                ? "No live backend to read from"
                : n === 0
                  ? "The chats hold no dated work that is not already suggested"
                  : "Waiting in needs review",
            meta: "task suggestions",
            tag: "AI",
            tone: "butter",
            dwell: 4500,
          });
          render();
        })
        .catch((err: unknown) => {
          btn.disabled = false;
          btn.textContent = "⟳ re-read";
          console.error("[warmline] suggestion pass failed", err);
        });
      return;
    }

    /* A task chip opens its evidence: the cited message, highlighted in
       the client's thread — telegram and email alike land there. No cite
       but a client: the client. Neither: the day it lives on. */
    case "task-ref": {
      const id = hit.dataset.task;
      const t = id ? tasks().find((x) => x.id === id) : undefined;
      if (!t) return;
      if (t.cite && t.clientKey) {
        openClient(t.clientKey);
        state.lit = t.cite;
        setState("open");
        focusCite(t.cite);
      } else if (t.clientKey) {
        openClient(t.clientKey);
        setState("open");
      } else {
        state.page = "calendar";
        state.calDay = startOfDay(t.dueMs);
        setState("open");
      }
      return;
    }

    case "approve-toggle": {
      const id = hit.dataset.apid;
      if (id) {
        toggleApproval(id);
        render();
      }
      return;
    }

    /* The conversation, where it actually lives: the OS browser on Gmail or
       Telegram Web, searched to the client. */
    case "ext-gmail": {
      if (!key) return;
      const who = clientMeta(key)?.email ?? clientById(key.toLowerCase()).name.split(" ")[0] ?? "";
      openExternal(`https://mail.google.com/mail/u/0/#search/${encodeURIComponent(who)}`);
      return;
    }
    case "ext-tg": {
      if (!key) return;
      const chat = chatLink(key);
      if (chat?.https) openExternal(chat.https);
      return;
    }

    case "open-room": {
      if (key && state.stage !== null) {
        state.room = { key, stage: state.stage };
        state.roomText = null;
        render();
      } else if (key) {
        openClient(key);
      }
      return;
    }

    case "room-back": {
      state.room = null;
      state.roomText = null;
      dropKeep("roomdraft");
      render();
      return;
    }

    case "room-attach": {
      (document.getElementById("roomfile") as HTMLInputElement | null)?.click();
      return;
    }

    case "room-detach": {
      state.roomFile = null;
      render();
      return;
    }

    case "room-regen": {
      state.roomNonce++;
      state.roomText = null;
      dropKeep("roomdraft");
      render();
      return;
    }

    /* Approve & send: the edited text in the box is what goes, via the same
       paths every other send uses. The room stays open to show the result. */
    case "room-send": {
      const who = hit.dataset.client;
      if (state.replyVia === "wa") {
        document.querySelector<HTMLButtonElement>('.rmdraft [data-act="wa-open"]')?.click();
        return;
      }
      const box = document.getElementById("roomdraft") as HTMLTextAreaElement | null;
      const text = box?.value.trim() ?? "";
      if (!who || text === "") return;
      const btn = hit as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "Sending…";
      /* The button holds the outcome instead of snapping back.
         It used to reset to "Approve & send" the instant the queue accepted
         the draft, and the only confirmation was a toast. On the open
         dashboard a toast is easy to miss entirely, so the one control the
         advisor is looking at appeared untouched — and the natural response to
         a button that looks like it did nothing is to press it again. Measured:
         three presses, three outbox rows, three deliveries, and a client who
         received the same message about the Fed three times.
         So a success sticks for a few seconds and stays disabled while it
         does, which both SAYS it worked and makes the repeat press impossible.
         A failure re-enables immediately — that one does want pressing again. */
      const finish = (title: string, body: string, tone: "butter" | "critical"): void => {
        if (tone === "critical") {
          btn.disabled = false;
          btn.textContent = "Approve & send";
        } else {
          btn.textContent = "Sent ✓";
          window.setTimeout(() => {
            btn.disabled = false;
            btn.textContent = "Approve & send";
          }, 4000);
        }
        showNotif({ kind: "reminder", client: who, title, body: body.slice(0, 110), meta: "stage outreach", tag: tone === "critical" ? "FAILED" : "SENT", tone, dwell: 6000 });
      };
      const attachment = state.roomFile ?? undefined;
      const sent = (): void => {
        state.roomFile = null;
        dropKeep("roomdraft");
        state.roomText = null;
      };
      if (state.replyVia === "tg") {
        void queueSend(who, text, undefined, attachment)
          .then(() => {
            sent();
            finish("Queued", `It appears in the thread${attachment ? " with the file" : ""} once ${chatAppOf(who as ClientKey)} confirms it.`, "butter");
            showSendExternally(who, "tg");
          })
          .catch((err) => {
            console.error("[warmline] room send failed", err);
            finish("Not sent — your draft is kept", `Try again in a moment, or use Open in ${chatAppOf(who as ClientKey)}.`, "critical");
          });
      } else {
        void sendEmailWithFile(who, `Message from ${ADVISOR}`, text, attachment)
          .then(() => {
            sent();
            finish("Email sent", `to ${clientMeta(who)?.email ?? "their address"}`, "butter");
            showSendExternally(who, "em");
          })
          .catch((err) => {
            const why = err instanceof Error ? err.message : String(err);
            const to = clientMeta(who as ClientKey)?.email ?? "";
            /* No mailbox connected on the deployment: the advisor's own mail
               app instead, written and addressed. An attachment cannot ride a
               mailto link, so that case still stops and says so. */
            if (/not connected/i.test(why) && to !== "" && !attachment) {
              openMailDraft(to, `Message from ${ADVISOR}`, text);
              finish("Opened in your mail app", `To ${to} — press send there. Connect Gmail to send from here.`, "butter");
              return;
            }
            console.error("[warmline] room email failed", err);
            finish("Email not sent — your draft is kept", "Check the address in Basic information, then send again.", "critical");
          });
      }
      return;
    }

    /* The look-ahead tile: open the calendar on that day. */
    case "goto-day": {
      const day = Number(hit.dataset.day ?? "");
      if (Number.isFinite(day)) {
        state.page = "calendar";
        state.calDay = day;
        setState("open");
        void refreshMonth(day).then(render);
      }
      return;
    }

    case "news-sel": {
      const id = hit.dataset.ev ?? null;
      state.newsSel = state.newsSel === id ? null : id;
      state.newsClient = null;
      state.roomText = null;
      dropKeep("roomdraft");
      render();
      return;
    }

    case "news-client": {
      if (key) {
        state.newsClient = key;
        state.roomText = null;
        state.roomFile = null;
        dropKeep("roomdraft");
        render();
      }
      return;
    }

    /* A churn chip lands on the client's news card when the market touches
       them, and on their record when it doesn't — either way, one click from
       "they're going quiet" to "here's what to do about it". */
    case "churn-chip": {
      if (!key) return;
      const card = newsBoard().find((b) => b.hits.some((h) => h.client === key));
      if (card) {
        state.page = "desk";
        state.newsSel = card.event.id;
        state.newsClient = key;
        state.roomText = null;
        state.roomFile = null;
        dropKeep("roomdraft");
        render();
      } else {
        openClient(key);
        setState("open");
      }
      return;
    }

    case "news-back": {
      state.newsClient = null;
      state.roomText = null;
      dropKeep("roomdraft");
      render();
      return;
    }

    /* The maturing strip jumps straight into that client's maturing room. */
    case "mat-room": {
      if (key) {
        state.page = "clients";
        state.cview = "grid";
        state.stage = "maturing";
        state.room = { key, stage: "maturing" };
        state.roomText = null;
        setState("open");
      }
      return;
    }

    /* Done: the row folds away, the count moves, and Undo rides the toast —
       recovery is one press, so there is no "are you sure". */
    case "task-done": {
      const id = hit.dataset.task;
      const t = id ? tasks().find((x) => x.id === id) : undefined;
      if (!id || !t) return;
      const was = t.done;
      const row = was ? null : hit.closest<HTMLElement>(".p-todo");
      void foldAway(row)
        .then(() => taskDone(id, !was))
        .then(() => {
          render();
          if (was || state.st !== "open") return;
          const left = mustDos().length;
          toast(
            { kind: "reminder", client: t.clientKey ?? null, title: left ? `Done · ${left} to go` : "That’s everyone looked after today", body: t.title.slice(0, 60), meta: "", tag: "TASK", tone: "butter", dwell: 8000 },
            { label: "Undo", run: () => void taskDone(id, false).then(render) },
          );
        });
      return;
    }

    /* Moving a must-do to tomorrow, or pulling tomorrow's into today. Each
       keeps its old date for the Undo, because "I meant the other one" is the
       common mistake here. */
    case "task-push":
    case "task-pull": {
      const id = hit.dataset.task;
      const t = id ? tasks().find((x) => x.id === id) : undefined;
      if (!id || !t) return;
      const was = t.dueMs;
      const today = startOfDay(nowMs());
      const to = act === "task-push" ? today + DAY_MS + 12 * 3_600_000 : today + 12 * 3_600_000;
      void taskMove(id, to).then(() => {
        render();
        toast(
          { kind: "reminder", client: t.clientKey ?? null, title: act === "task-push" ? "Moved to tomorrow" : "Added to today", body: t.title.slice(0, 60), meta: "", tag: "TASK", tone: "butter", dwell: 8000 },
          { label: "Undo", run: () => void taskMove(id, was).then(render) },
        );
      });
      return;
    }

    /* A task chip in "where it fits" points at its row in the list. */
    case "task-flash": {
      const row = need("l-open").querySelector<HTMLElement>(`[data-row="${CSS.escape(hit.dataset.task ?? "")}"]`);
      if (!row) return;
      row.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      row.classList.add("lit");
      window.setTimeout(() => row.classList.remove("lit"), 1400);
      return;
    }

    /* Straight to the people a lens names — "waiting on you" from the peek. */
    case "go-lens": {
      state.lens = (hit.dataset.lens as State["lens"] | undefined) ?? "all";
      state.stage = null;
      state.room = null;
      state.pick = null;
      state.page = "clients";
      state.cview = "grid";
      setState("open");
      return;
    }
    case "lens":
      state.lens = (hit.dataset.lens as State["lens"] | undefined) ?? "all";
      render();
      return;
    case "pick":
      if (key) state.pick = state.pick === key ? null : key;
      render();
      return;
    case "cgroup-all": {
      const g = hit.dataset.g ?? "";
      state.expand[g] = !state.expand[g];
      render();
      return;
    }
    case "open-stage-room": {
      const st = hit.dataset.stage as Stage | undefined;
      if (key && st) {
        state.stage = st;
        state.room = { key, stage: st };
        state.roomText = null;
        render();
      }
      return;
    }

    /* A dated commitment, gone from one ✕ beside every chip: removal keeps
       an Undo for eight seconds rather than asking first (impeccable clarify:
       prefer undo over confirmation when recovery is safe). */
    case "task-remove": {
      const id = hit.dataset.task;
      if (!id) return;
      const t = tasks().find((x) => x.id === id);
      void taskRemove(id).then(() => {
        render();
        if (!t) return;
        toast(
          { kind: "reminder", client: t.clientKey ?? null, title: "Task removed", body: t.title.slice(0, 60), meta: "", tag: "TASK", tone: "butter", dwell: 8000 },
          {
            label: "Undo",
            run: () =>
              void taskCreate({
                title: t.title, dueMs: t.dueMs, source: t.source,
                ...(t.clientKey ? { clientKey: t.clientKey } : {}),
                ...(t.hardMs !== undefined ? { hardMs: t.hardMs } : {}),
                ...(t.ref ? { ref: t.ref } : {}),
                ...(t.cite ? { cite: t.cite } : {}),
                ...(t.kind ? { kind: t.kind } : {}),
              }).then(render),
          },
        );
      });
      return;
    }

    /* The quick-add: what, and by when. Undated work is refused by shape —
       the date input always has a value. */
    case "task-add": {
      const box = document.getElementById("taskbox") as HTMLInputElement | null;
      const date = document.getElementById("taskdate") as HTMLInputElement | null;
      const title = box?.value.trim() ?? "";
      const when = date?.value ? Date.parse(`${date.value}T12:00:00`) : NaN;
      if (title === "" || !Number.isFinite(when)) return;
      dropKeep("taskbox");
      if (box) box.value = "";
      void taskCreate({ title, dueMs: when, source: "advisor" }).then(() => render());
      return;
    }

    /* The desk handing dated work to the calendar. */
    case "task-plan": {
      const title = hit.dataset.title ?? "";
      const due = Number(hit.dataset.due ?? "");
      if (title === "" || !Number.isFinite(due)) return;
      void taskCreate({
        title,
        dueMs: due,
        ...(hit.dataset.client ? { clientKey: hit.dataset.client as ClientKey } : {}),
        ...(hit.dataset.hard ? { hardMs: Number(hit.dataset.hard) } : {}),
        ...(hit.dataset.ref ? { ref: hit.dataset.ref } : {}),
        source: "chadbuddy",
      }).then(() => {
        showNotif({ kind: "reminder", client: (hit.dataset.client as ClientKey) ?? null, title: "Planned", body: title.slice(0, 50), meta: "on the calendar", tag: "TASK", tone: "butter", dwell: 5000 });
        render();
      });
      return;
    }

    /* A block with nobody on the other side.    /* A block with nobody on the other side. The button still exists so the
       whole row is one hit target rather than a mix of live and dead pixels. */
    case "noop":
      return;

    /* Desk rows expand in place, one at a time — the queue stays scannable
       with a detail open, which matters more as the book grows. */
    case "desk-open": {
      const id = hit.dataset.brief ?? null;
      state.desk = state.desk === id ? null : id;
      state.deskHit = null;
      render();
      return;
    }

    case "desk-hit": {
      const id = hit.dataset.brief ?? null;
      state.deskHit = state.deskHit === id ? null : id;
      render();
      return;
    }

    case "desk-dismiss":
    case "desk-snooze": {
      const id = hit.dataset.brief;
      if (id) {
        if (act === "desk-dismiss") dismissBrief(id);
        else snoozeBrief(id);
        if (state.desk === id) state.desk = null;
        if (state.deskHit === id) state.deskHit = null;
      }
      render();
      return;
    }

    case "running-over": {
      const id = hit.dataset.slot;
      const ev = id ? calendarDay().find((x) => x.id === id) : undefined;
      if (ev) {
        markRunningOver(ev, nowMs());
        /* The consequences were on screen before the tap — that is the
           consent. Each affected client with a real chat behind them now
           actually hears; seeded ones are refused by the outbox and logged. */
        const over = overrunFor(ev.id);
        if (over) {
          for (const c of conflictsFrom(over, laterToday(calendarDay(), nowMs()), nowMs())) {
            void queueSend(c.client, delayText(c)).catch((err) =>
              console.warn(`[warmline] delay note to ${c.client} not sent: ${err instanceof Error ? err.message : err}`),
            );
          }
        }
      }
      render();
      return;
    }
    case "open-slot":
      state.slot = hit.dataset.slot ?? null;
      state.page = "agenda";
      setState("open");
      return;
    case "stage-clear":
      state.stage = null;
      render();
      return;
    case "clients-back":
      state.cview = "grid";
      render();
      return;
    case "filter":
      state.filter = (hit.dataset.f ?? "all") as Filter;
      render();
      return;
    case "search-clear":
      state.q = "";
      refocus = ".qbox";
      render();
      return;
    case "ask":
      ask(clientById(state.sel.toLowerCase()), state.draft);
      return;
    case "ask-preset":
      ask(clientById(state.sel.toLowerCase()), hit.dataset.q ?? "");
      return;
    /* Answer: open the owned Telegram window on the caller, no dial intent.
       An inbound call is recorded on exactly the same terms as an outbound
       one — consent already on file, or nothing. There is no prompt here on
       purpose: the phone is ringing, the pill is one button, and a consent
       question the advisor answers on the client's behalf while trying to pick
       up is not consent. An unknown caller records nothing. */
    case "ring-answer": {
      const src = hit.dataset.source ?? "";
      if (src !== "") {
        const who = keyForSource(src);
        const rec = who !== null && hasConsent(who) && state.capture === null;
        if (who !== null) {
          dialClient(who, rec, false);
        } else {
          void openTelegram(src, false).catch(() => openExternal(`tg://user?id=${src}`));
        }
      }
      setState("idle");
      return;
    }

    case "notif-open": {
      // Read before setState — leaving alert/call clears the current notif.
      const n = current;
      if (n?.client) openClient(n.client);
      else if (n?.kind === "reminder") state.page = "calls";
      setState("open");
      return;
    }
    /* Sending is the only irreversible thing the dashboard can do, so it
       confirms, names the recipient, and reports what actually happened.
       The agent cannot reach this path: it queues nothing and clicks nothing. */
    case "edit-idea": {
      const k = hit.dataset.key;
      const r = hit.dataset.rank;
      if (!k || !r) break;
      const target = (ideas[k] ?? []).find((x) => x.rank === r);
      if (!target) break;
      state.editing = `${k}:${r}`;
      state.editText = target.draft;
      refocus = '[data-act="edit-draft"]';
      render();
      break;
    }

    /* "Revert", not "Cancel": what the advisor is choosing between is their
       edit and the agent's original, and the label should say so. */
    case "edit-cancel":
      state.editing = null;
      state.editText = "";
      render();
      break;

    case "send-idea": {
      const btn = hit as HTMLButtonElement;
      const sendKey = hit.dataset.key;
      const rank = hit.dataset.rank;
      if (!sendKey || !rank) break;
      const idea = (ideas[sendKey] ?? []).find((x) => x.rank === rank);
      const who = clients.find((c) => c.key === sendKey);
      if (!idea || !who) break;

      /* What was edited is what gets sent. queueSend takes the text as given
         rather than re-reading the idea, for exactly this reason: the advisor
         signs their name to what is on screen, not to what the model wrote. */
      const outgoing = isEditing(sendKey, rank) ? state.editText.trim() : idea.draft;
      if (outgoing === "") {
        window.alert("Nothing to send — the draft is empty.");
        break;
      }

      const ok = window.confirm(
        `Send this to ${who.name} as you?\n\n${outgoing}\n\nThis cannot be undone.`,
      );
      if (!ok) break;

      btn.disabled = true;
      btn.textContent = "Sending…";
      queueSend(sendKey, outgoing, rank)
        .then((to) => {
          btn.textContent = `Sent to ${to}`;
        })
        .catch((err: unknown) => {
          btn.disabled = false;
          btn.textContent = idea.btn;
          window.alert(`Could not send: ${err instanceof Error ? err.message : String(err)}`);
        });
      break;
    }

    case "cite": {
      const id = hit.dataset.id;
      if (!id || !key) return;
      openClient(key);
      state.lit = id;
      setState("open");
      focusCite(id);
      return;
    }
    default:
      return;
  }
});

/* The two live inputs. Both re-render on every keystroke — the search because
   it filters as you type, the composer because the send button enables on the
   first non-space character — and both name themselves for refocus so the
   caret survives the swap. */
/* ── drag and drop for tasks ─────────────────────────────────────────
   Native HTML5 DnD, delegated from the island so it survives every render.
   No render fires during a drag — hover feedback is a class toggled on the
   real DOM, and the one render happens after the drop commits. */
let dragTaskId: string | null = null;
let dropHover: Element | null = null;

island.addEventListener("dragstart", (ev) => {
  const chip = (ev.target as HTMLElement).closest?.("[data-task]");
  if (!chip) return;
  dragTaskId = (chip as HTMLElement).dataset["task"] ?? null;
  if (ev.dataTransfer) {
    ev.dataTransfer.setData("text/plain", dragTaskId ?? "");
    ev.dataTransfer.effectAllowed = "move";
  }
});

island.addEventListener("dragover", (ev) => {
  if (dragTaskId === null) return;
  const zone = (ev.target as HTMLElement).closest?.("[data-drop-day]");
  if (!zone) return;
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
  if (dropHover !== zone) {
    dropHover?.classList.remove("dropok");
    zone.classList.add("dropok");
    dropHover = zone;
  }
});

island.addEventListener("drop", (ev) => {
  const zone = (ev.target as HTMLElement).closest?.("[data-drop-day]");
  dropHover?.classList.remove("dropok");
  dropHover = null;
  if (!zone || dragTaskId === null) return;
  ev.preventDefault();
  const day = Number((zone as HTMLElement).dataset["dropDay"]);
  const id = dragTaskId;
  dragTaskId = null;
  // Noon, not midnight: day-granular, and immune to timezone edges.
  if (Number.isFinite(day)) void taskMove(id, day + 12 * 3_600_000).then(() => render());
});

island.addEventListener("dragend", () => {
  dropHover?.classList.remove("dropok");
  dropHover = null;
  dragTaskId = null;
});

island.addEventListener("change", (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.id !== "roomfile" || !el.files || el.files.length === 0) return;
  const f = el.files[0]!;
  el.value = "";
  void uploadFile(f)
    .then((att) => {
      state.roomFile = att;
      render();
      showNotif({ kind: "reminder", client: null, title: "Attached", body: att.fileName.slice(0, 50), meta: "rides the next send", tag: "FILE", tone: "butter", dwell: 4000 });
    })
    .catch((err: unknown) => {
      console.error("[warmline] attach failed", err);
      showNotif({ kind: "reminder", client: null, title: "File not attached", body: "Try again, or choose another file.", meta: "", tag: "FAILED", tone: "critical", dwell: 6000 });
    });
});

island.addEventListener("input", (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.dataset["keep"] !== undefined && el.id !== "") keepEdits.set(el.id, el.value);
  const act = el.dataset.act;
  if (act === "search") {
    state.q = el.value;
    refocus = ".qbox";
    render();
  } else if (act === "csearch") {
    state.cq = el.value;
    refocus = "#cq";
    render();
  } else if (el.dataset.act === "meet-room") {
    setCaptureRoom((el as HTMLInputElement).checked);
    render();
  } else if (el.id === "mynotes") {
    /* No render, for the reason reply-input gives below: nothing on screen
       depends on the draft, and re-rendering per keystroke fights the caret.
       The notes are kept per meeting so switching to Enhanced and back does
       not lose what was typed. */
    if (meeting.live) setMyNotes(meeting.live.meetingId, el.value);
  } else if (act === "reply-input") {
    /* No render: nothing on screen depends on the draft, and re-rendering
       per keystroke would fight the caret. State is only the lifeboat for
       when something ELSE re-renders mid-thought. */
    state.replyDraft = el.value;
    saveDraft(state.sel, el.value);
  } else if (act === "edit-draft") {
    /* Held in state rather than read off the DOM at send time, because the
       island re-renders by swapping innerHTML — the textarea the advisor typed
       into is gone by then. `refocus` puts the caret back afterwards. */
    state.editText = el.value;
    refocus = '[data-act="edit-draft"]';
    render();
  } else if (act === "draft") {
    state.draft = el.value;
    refocus = '[data-act="draft"]';
    render();
  }
});

/* Enter sends the question. Escape inside a text field clears that field
   rather than closing the island — closing the whole dashboard because someone
   wanted to abandon a search is a hostile amount of undo. */
island.addEventListener("keydown", (ev) => {
  const el = ev.target as HTMLElement;
  const act = el.dataset?.act;
  if (act !== "draft" && act !== "search") return;

  if (ev.key === "Enter" && act === "draft") {
    ev.preventDefault();
    ask(clientById(state.sel.toLowerCase()), state.draft);
    return;
  }
  if (ev.key === "Escape") {
    ev.stopPropagation();
    if (act === "search") state.q = "";
    else state.draft = "";
    refocus = act === "search" ? ".qbox" : '[data-act="draft"]';
    render();
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  if (state.st === "alert" || state.st === "call") {
    setState("idle");
    return;
  }
  /* One press, one exit. Clearing a lit citation used to come first, which
     meant Escape did nothing visible the first time you pressed it whenever a
     citation happened to be open — so the dashboard now closes on the first
     press and takes the highlight with it. */
  if (state.st === "open") {
    state.lit = null;
    setState("idle");
    return;
  }
  if (state.lit !== null) {
    state.lit = null;
    render();
  }
});

/* Enter and Space press the custom controls (task chips) the way they press a
   button: a control the pointer can use and the keyboard cannot is a
   blocker, not a polish item (better-interface). Native controls already do
   this, so they are left alone. */
island.addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" && ev.key !== " ") return;
  const t = ev.target as HTMLElement | null;
  if (!t || !t.dataset?.act || t.getAttribute("role") !== "button") return;
  if (/^(BUTTON|A|INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
  ev.preventDefault();
  t.click();
});

/* 1–5 jump between the tabs, in tab order — the accelerator a regular uses
   and a newcomer never has to know about (flexibility and efficiency of use).
   Shown in each tab's tooltip, the way a Mac menu shows its shortcut. Never
   while typing: a "1" in a draft is a "1". */
document.addEventListener("keydown", (ev) => {
  if (state.st !== "open" || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  const t = ev.target as HTMLElement | null;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  const n = Number(ev.key);
  const item = Number.isInteger(n) && n >= 1 ? navItems()[n - 1] : undefined;
  if (!item) return;
  ev.preventDefault();
  state.page = item.page;
  if (state.page === "home") state.up = null;
  if (state.page === "clients") state.cview = "grid";
  render();
});

document.addEventListener("pointerdown", (ev) => {
  if (state.st !== "open") return;
  if (!island.contains(ev.target as Node)) setState("idle");
});

/* Clicking the taskbar closes the dashboard too.

   The window covers the work area, which stops short of the taskbar — so a
   click down there never reaches the page and the handler above cannot see it.
   The dashboard stayed open, and because focus had gone with the click, it had
   also stopped receiving Escape: open, unclosable from the keyboard, and only
   dismissable by clicking back into it first.

   Losing focus is the one signal that does arrive, and treating it as dismissal
   is what an overlay should do anyway — it is how Spotlight and Alfred behave.
   Only the dashboard closes; the compact states never take focus, so they are
   never affected by this. */
window.addEventListener("blur", () => {
  if (state.st !== "open") return;
  /* Confirmed a beat later rather than acted on immediately. Toggling
     click-through restyles the window, and a restyle can produce a blur the
     user never caused — closing the dashboard the moment the cursor wandered
     over the taskbar. Re-checking means only a focus change that actually
     stuck counts as walking away. */
  window.setTimeout(() => {
    if (state.st === "open" && !document.hasFocus()) setState("idle");
  }, 180);
});

/* ── boot ────────────────────────────────────────────────────────── */

/* Last resort, and deliberately a light touch.

   This used to force the island back to idle on any error, which turned every
   stray warning into the dashboard closing itself under the user — and one of
   those warnings, 'ResizeObserver loop completed with undelivered
   notifications', is raised as a window error on ordinary frames of the morph.
   The dashboard collapsed while being hovered, repeatedly, for no reason the
   user could see.

   Re-reporting the rectangle is enough on its own. reportHotRect already
   refuses to claim the screen for an open state that has not drawn, so the
   dangerous case is covered without touching what is on screen. */
window.addEventListener("error", () => {
  reportHotRect(island);
});

/* The calendar is async by design — a Google-backed source cannot be
   anything else — so the day is fetched once here and re-read after
   anything that changes it. render() stays synchronous. */
void refreshCalendar().then(render);

/* The month the calendar page opens on. Fetched at boot rather than on first
   visit, so stepping onto the tab shows a filled grid rather than an empty one
   that populates a frame later — an empty calendar reads as a free month. */
void refreshMonth(nowMs()).then(render);
void refreshWeek(nowMs()).then(render);

render();
watchHotRect(island);

/* The island parks where the browser keeps its tabs, so it has to be movable.
   Reporting on every move rather than on drop: the shell polls the cursor at
   60ms and a stale rectangle mid-drag drops the pill out from under the
   pointer holding it. */
initDrag(need("stage"), island, () => reportHotRect(island));

/**
 * Demo hooks. `?state=alert` fires the new-message island with the 7s dwell the
 * design specifies; `?open` lands on the dashboard so the interesting screen is
 * one URL away rather than three interactions.
 */
const qs = new URLSearchParams(location.search);
const wanted = qs.get("state") as IslandState | null;

if (wanted === "alert" || wanted === "call") {
  const n = notifs.find((x) => (wanted === "alert" ? x.kind === "message" : x.kind === "reminder"));
  if (n) showNotif(n);
} else if (wanted === "idle" || wanted === "peek" || wanted === "open") {
  setState(wanted);
} else if (qs.has("open")) {
  const page = qs.get("page");
  if (page) state.page = page as Page;
  const who = qs.get("client");
  if (who) openClient(who.toUpperCase() as ClientKey);
  setState("open");
}

/* The live feed. First notification lands 6s after boot, then one every 22s,
   cycling through the real events — each fires only if the island is idle, so
   nothing ever barges in over the dashboard or a hover. */
const demoFirst = window.setTimeout(nextNotif, 6_000);
const demoLoop = window.setInterval(nextNotif, 22_000);

/* Live mode, off unless `?live` is in the URL.
   `clients`, `totals` and `ideas` are imported bindings, and ES modules make
   imports live views — so live.ts reassigns them at their source and a plain
   render() picks everything up. Nothing above this line had to change. */
/* ── the phone, ringing in the pill ──────────────────────────────
   While a ring row is live the island becomes an answer button: the caller's
   name, tap to open the owned Telegram window on their chat — WITHOUT the
   dial intent, because Telegram's own accept overlay is already up there.
   The open dashboard is never barged: whoever is already looking will see
   the call on their phone and in the window regardless. */
let ringingSrc: string | null = null;

function showRinging(r: { sourceId: string; name: string }): void {
  ringingSrc = r.sourceId;
  if (state.st === "open") return;
  need("l-call").innerHTML = `
    <button class="row pad" data-act="ring-answer" data-source="${e(r.sourceId)}"
      aria-label="${e(r.name)} is calling — answer">
      <span class="dot live" style="background:var(--m-good)" aria-hidden="true"></span>
      <span class="txt grow">${e(r.name)} is calling — tap to answer</span>
      <span class="tag call">CALL</span>
    </button>`;
  island.dataset.tone = "butter";
  setState("call");
}

function clearRinging(): void {
  if (ringingSrc !== null && state.st === "call") setState("idle");
  ringingSrc = null;
}

/* The recorder redraws the page when it starts, stops or fails, and ticks the
   clock once a second while it is running. A separate interval rather than the
   day ticker because that one runs on wall-clock minute boundaries, and a
   recording timer that only moved at :00 would look broken. */
onMeetingChange(() => render());
window.setInterval(() => {
  if (meeting.live) render();
}, 1000);

const live = initLive(
  () => {
    /* Pick a client only when the current one is GONE, never on every update.
       This used to reassign on every live tick, and since the book is sorted
       worst-first that meant reading one client's page and being thrown back
       to the most decayed one the instant any subscription fired — a message
       arriving, a note being written, the minute ticking over. It looked
       random because the trigger was invisible.
       A selection the advisor made outranks anything this callback thinks. */
    const stillThere = clients.some((c) => c.key === state.sel);
    if (!stillThere) state.sel = clients[0]?.key ?? state.sel;
    render();
  },
  /* A real message arriving is exactly what the alert state was built for:
     the pill grows to 360px, the gold ring spins, and it returns to idle.
     showNotif already refuses to fire unless the island is idle, so this can
     never barge over the open dashboard or a hover. */
  (a) => {
    showNotif({
      kind: "message",
      client: a.key,
      title: a.clientName.split(" ")[0] ?? a.clientName,
      body: a.text.length > 30 ? `${a.text.slice(0, 29)}…` : a.text,
      meta: `${a.via === "email" ? "email · " : a.via === "voice" ? "voice · " : ""}${a.gapMs === null ? "just now" : humanGap(a.gapMs)}`,
      tag: a.via === "email" ? "EMAIL" : a.via === "voice" ? "VOICE" : "NEW",
      tone: "butter",
      initials: a.initials,
      mode: "record",
      dwell: 9000,
    });

    /* Reading this message for an agreed time is the backend's job now —
       convex/scheduling.ts runs on ingest, so it works when the app is shut.
       Doing it here as well would put two writers on the same sentence. The
       block it creates arrives back through the calendar subscription. */

    /* A call-log line would be a fine end-of-call signal and it is NOT usable
       here: live.ts drops every message whose sender is the advisor before it
       reaches this callback, and call logs are minted as advisor rows. The
       working signal is the onCallEnded callback below, which reads the call
       row itself. Written down because this looked like the obvious hook and
       cost a debugging round to rule out. */
  },
  (r) => {
    if (r) showRinging(r);
    else {
      clearRinging();
      /* ringEnd fires on PhoneCallDiscarded — the earliest word that an
         INCOMING call is over. Outgoing calls never create a ring row, so
         this never fires for them; onCallEnded below is what covers those. */
      endCaptureIfOver(null, Date.now());
    }
  },
  /* The call row landed, which means the call is finished. This is the signal
     that actually works for a call the advisor placed. */
  (key, ts) => endCaptureIfOver(key as ClientKey, ts),
);

/* Tasks after live is decided: the seam subscribes to Convex when there is
   a client to subscribe to, and falls back to localStorage when there is not
   — the browser demo needs no backend. */
if (location.port === "4321") {
  const beacon = (msg: string): void => {
    try {
      void fetch("/__diag?m=" + encodeURIComponent(msg)).catch(() => undefined);
    } catch {
      /* diagnostics must never take the page down */
    }
  };
  window.addEventListener("error", (ev) => beacon(`pageerr: ${ev.message} @${ev.filename ?? ""}:${ev.lineno ?? 0}`));
  window.addEventListener("unhandledrejection", (ev) => beacon(`pagerej: ${String(ev.reason).slice(0, 160)}`));
  document.addEventListener(
    "click",
    (ev) => {
      const t = ev.target as HTMLElement;
      const hit = t.closest?.("[data-act]") as HTMLElement | null;
      beacon(`click ${t.tagName.toLowerCase()}.${String(t.className).split(" ")[0] ?? ""} → ${hit?.dataset["act"] ?? "NO-ACT"}`);
    },
    true,
  );
  document.addEventListener("dragstart", () => beacon("dragstart fired"), true);
}

initTasks(render);
initSuggest(render);
initTrail();
initDeskAi(render);

if (live) {
  /* The day, from Google rather than the seed file.
     After initLive because it needs the connected client, and re-fetching
     immediately because the seeded day is on screen by now and the live one
     replaces it wholesale. Nothing below the swap knows which source answered
     — see src/daysource.ts. */
  if (connectCalendar(() => void refreshCalendar().then(render))) {
    void refreshCalendar().then(render);
  }

  /* The seed replay loop is a stand-in for events that have not happened yet.
     Once real ones do, it stops — two sources competing for the same island
     would show a months-old seed message over a live one. */
  window.clearTimeout(demoFirst);
  window.clearInterval(demoLoop);
}
