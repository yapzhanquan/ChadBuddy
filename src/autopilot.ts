/**
 * The autopilot ledger — every action ChadBuddy took on its own, one
 * timestamped row each, every row carrying its receipt.
 *
 * This is assembly, not intelligence: rows are read straight from the same
 * live stores the rest of the page renders from (outbox history, tasks,
 * key points, proposals, thread receipts), merged and sorted at render
 * time so the feed can never go stale. Nothing here is minted for display —
 * if a row has no underlying database row, it does not exist.
 */

import type { ClientKey } from "../data/types.ts";
import { tsOf } from "../data/types.ts";
import { clients } from "./derive.ts";
import { keyPointsFor } from "./emotions.ts";
import { proposals } from "./proposals.ts";
import { suggestions } from "./suggest.ts";
import { tasks } from "./tasks.ts";

/* ── the outbox record, live ──────────────────────────────────────── */

export interface OutboxRow {
  id: string;
  key: string;
  name: string;
  text: string;
  kind: string | null;
  ideaRank: string | null;
  fileName: string | null;
  state: "queued" | "sent" | "failed" | "handed";
  /** For "handed": the app the advisor took the draft to. */
  handedTo?: string | null;
  queuedTs: number;
  sentTs: number | null;
  error: string | null;
}

export let outboxHistory: OutboxRow[] = [];

export function setOutboxHistory(next: OutboxRow[]): void {
  outboxHistory = next;
}

/* Rows queued before the discriminator existed are recognised by the one
   sentence the presence dispatcher has ever sent. */
const PRESENCE_RE = /is (?:in a meeting|away from his desk) until about/;

export function isPresenceRow(r: OutboxRow): boolean {
  return r.kind === "presence" || PRESENCE_RE.test(r.text);
}

/* ── the ledger row ───────────────────────────────────────────────── */

export type AutoKind =
  | "auto-reply"
  | "sent"
  | "queued"
  | "handed"
  | "failed"
  | "task"
  | "suggestion"
  | "voice"
  | "call"
  /* A turn of a recorded call, transcribed. The union entry and its glyph land
     now so the ledger can render these rows the moment they exist; the merge
     loop below deliberately does not mint them yet — that belongs to another
     workstream, and a kind with no producer is safer than a producer with no
     kind. */
  | "spoken"
  | "email-capture"
  | "key-fact"
  | "proposal";

export interface AutoRow {
  ts: number;
  kind: AutoKind;
  glyph: string;
  /** "Auto-replied · Michelle" — who and what, five words. */
  label: string;
  /** The receipt: the actual text that exists in the database. */
  text: string;
  clientKey?: ClientKey;
  cite?: string;
  /** Waiting on the advisor — renders with its approve/decline buttons. */
  pending?: "suggestion" | "proposal";
  /** The row id those buttons act on. */
  refId?: string;
  done?: boolean;
}

const GLYPH: Record<AutoKind, string> = {
  "auto-reply": "⟳",
  sent: "✓",
  queued: "…",
  handed: "↗",
  failed: "✕",
  task: "▸",
  suggestion: "?",
  voice: "♪",
  call: "☎",
  /* Open quote: these rows are somebody's actual words, not a log line. */
  spoken: "❝",
  "email-capture": "@",
  "key-fact": "✎",
  proposal: "◔",
};

function firstName(name: string): string {
  return name.split(" ")[0] ?? name;
}

/**
 * Everything the autopilot did, newest first. Recomputed per render from
 * the live stores — the same staleness rule as every other number on the
 * page.
 */
export function autopilotRows(limit = 40): AutoRow[] {
  const out: AutoRow[] = [];

  /* Message timestamps by cite, for rows whose tables don't carry one. */
  const when = new Map<string, number>();
  const names = new Map<string, string>();
  for (const c of clients) {
    names.set(c.key, firstName(c.name));
    for (const m of c.thread.messages) when.set(m.externalId, tsOf(m));
  }
  const nameOf = (key: string): string => names.get(key) ?? key.toUpperCase();

  for (const r of outboxHistory) {
    const base = { clientKey: r.key as ClientKey, text: r.text };
    if (isPresenceRow(r)) {
      out.push({
        ...base,
        ts: r.sentTs ?? r.queuedTs,
        kind: "auto-reply",
        glyph: GLYPH["auto-reply"],
        label: `Auto-replied · ${nameOf(r.key)}`,
      });
    } else if (r.state === "sent") {
      out.push({
        ...base,
        ts: r.sentTs ?? r.queuedTs,
        kind: "sent",
        glyph: GLYPH.sent,
        label: `Sent after your approval · ${nameOf(r.key)}`,
      });
    } else if (r.state === "handed") {
      // Nothing was sent from here: the advisor took the draft to the app.
      out.push({
        ...base,
        ts: r.queuedTs,
        kind: "handed",
        glyph: GLYPH.handed,
        label: `Opened in ${r.handedTo ?? "the app"} for you to send · ${nameOf(r.key)}`,
      });
    } else if (r.state === "failed") {
      out.push({
        ...base,
        ts: r.queuedTs,
        kind: "failed",
        glyph: GLYPH.failed,
        label: `Send failed · ${nameOf(r.key)}`,
        text: r.error ?? r.text,
      });
    } else {
      out.push({
        ...base,
        ts: r.queuedTs,
        kind: "queued",
        glyph: GLYPH.queued,
        label: `Approved, delivering · ${nameOf(r.key)}`,
      });
    }
  }

  for (const t of tasks()) {
    if (t.source !== "chadbuddy") continue;
    out.push({
      ts: t.createdTs ?? t.dueMs,
      kind: "task",
      glyph: GLYPH.task,
      label: `Task created${t.clientKey ? ` · ${nameOf(t.clientKey)}` : ""}`,
      text: t.title,
      ...(t.clientKey ? { clientKey: t.clientKey } : {}),
      ...(t.cite ? { cite: t.cite } : {}),
      ...(t.done ? { done: true } : {}),
    });
  }

  for (const s of suggestions()) {
    out.push({
      ts: (s.cite ? when.get(s.cite) : undefined) ?? s.dueMs,
      kind: "suggestion",
      glyph: GLYPH.suggestion,
      label: `Suggested task · ${nameOf(s.clientKey)} — needs you`,
      text: s.title,
      clientKey: s.clientKey,
      ...(s.cite ? { cite: s.cite } : {}),
      pending: "suggestion",
      refId: s.id,
    });
  }

  for (const p of proposals) {
    out.push({
      ts: when.get(p.cite) ?? p.at,
      kind: "proposal",
      glyph: GLYPH.proposal,
      label: `Meeting read from chat · ${nameOf(p.key)} — needs you`,
      text: p.text,
      clientKey: p.key as ClientKey,
      cite: p.cite,
      pending: "proposal",
      refId: p.id,
    });
  }

  for (const c of clients) {
    for (const p of keyPointsFor(c.key)) {
      out.push({
        ts: p.ts || (when.get(p.sourceId) ?? 0),
        kind: "key-fact",
        glyph: GLYPH["key-fact"],
        label: `Key fact saved · ${firstName(c.name)}`,
        text: `${p.kind} — ${p.point}`,
        clientKey: c.key,
        cite: p.sourceId,
      });
    }
    for (const m of c.thread.messages) {
      if (m.via !== "call") continue;
      const kind: AutoKind | null = m.text.startsWith("Voice note,")
        ? "voice"
        : m.text.startsWith("Call log —")
          ? "call"
          : m.text.startsWith("Email on file updated") || m.text.startsWith("Email mentioned (")
            ? "email-capture"
            : null;
      if (!kind) continue;
      const label =
        kind === "voice"
          ? `Voice note transcribed · ${firstName(c.name)}`
          : kind === "call"
            ? `Call logged · ${firstName(c.name)}`
            : m.text.startsWith("Email on file updated")
              ? `Email captured · ${firstName(c.name)}`
              : `Email checked, not saved · ${firstName(c.name)}`;
      out.push({ ts: tsOf(m), kind, glyph: GLYPH[kind], label, text: m.text, clientKey: c.key, cite: m.externalId });
    }
  }

  return out
    .filter((r) => r.ts > 0)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, limit);
}
