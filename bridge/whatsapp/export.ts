/**
 * WhatsApp's own "Export chat" .txt, parsed into messages.
 *
 * The no-API route to a baseline: the Cloud API's history sync is one-shot and
 * needs Coexistence, but any advisor can export a chat from their phone today,
 * and 90+ days of it is exactly what the decay model needs.
 *
 * An export is a lossy format, and this parser is honest about each loss:
 *   · No message ids. The dedupe key is a hash of (minute, sender, text), so
 *     re-importing the same file adds nothing — but it cannot match a message
 *     that also arrived live, which carries a real wamid. Callers stop the
 *     import at the first live/history message instead (see importCutoff).
 *   · No time zone. Times are the phone's local clock; the caller says which
 *     offset that was (Malaysia, +08:00, by default — the seed's own).
 *   · No phone numbers, only display names. The caller says which name is
 *     the advisor.
 *   · Media, stickers, deletions and system notices are dropped, never kept as
 *     "<Media omitted>": the verbatim gate matches quotes against message
 *     text, and a placeholder is a quote surface no human wrote.
 *
 * Both layouts WhatsApp has shipped are handled:
 *   Android  12/03/2026, 14:05 - Mei Ling: text        (also 2:05 pm, 12/03/26)
 *   iOS      [12/03/2026, 14:05:09] Mei Ling: text     (also 2:05:09 PM)
 */

import { createHash } from "node:crypto";

import type { BridgeMessage } from "../types.ts";

export interface ExportLine {
  /** Epoch ms. */
  ts: number;
  sender: string;
  text: string;
}

export type DateOrder = "dmy" | "mdy";

/* Invisible direction marks iOS sprinkles into exports, and the narrow
   no-break space newer exports put before AM/PM. */
const INVISIBLE = /[‎‏‪-‮⁦-⁩﻿]/g;
const NNBSP = /[  ]/g;

const ANDROID = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?\s?m\.?)?\s+-\s+(.*)$/i;
const IOS = /^\[(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?\s?m\.?)?\]\s+(.*)$/i;

/** Lines that are WhatsApp talking, not a person, or a person's media. */
const DROP_TEXT = [
  /^<media omitted>$/i,
  /^(image|video|audio|sticker|gif|document|contact card) omitted$/i,
  /^<attached: .*>$/i,
  /^this message was deleted\.?$/i,
  /^you deleted this message\.?$/i,
  /^(missed )?(voice|video) call(, .*)?$/i,
  /^null$/,
  /^waiting for this message\b/i,
  /^location: https?:\/\//i,
];

/** WhatsApp marks edited messages by appending this. The words are theirs, not the sender's. */
const EDITED = /\s*<this message was edited>\s*$/i;

function clean(line: string): string {
  return line.replace(INVISIBLE, "").replace(NNBSP, " ").replace(/\r$/, "");
}

interface RawStamp {
  a: number;
  b: number;
  year: number;
  hour: number;
  minute: number;
  second: number;
  ampm: string | undefined;
  rest: string;
}

function stampOf(line: string): RawStamp | null {
  const m = ANDROID.exec(line) ?? IOS.exec(line);
  if (!m) return null;
  const year = Number(m[3]);
  return {
    a: Number(m[1]),
    b: Number(m[2]),
    year: year < 100 ? 2000 + year : year,
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: Number(m[6] ?? "0"),
    ampm: m[7]?.replace(/[.\s]/g, "").toLowerCase(),
    rest: m[8] ?? "",
  };
}

/**
 * Day-first or month-first, from the file itself: any first field over 12
 * proves day-first, any second field over 12 proves month-first. Ambiguous
 * files (every date ≤ 12/12) fall back to `fallback`.
 */
export function detectDateOrder(text: string, fallback: DateOrder = "dmy"): DateOrder {
  let dmy = false;
  let mdy = false;
  for (const raw of text.split("\n")) {
    const s = stampOf(clean(raw));
    if (!s) continue;
    if (s.a > 12) dmy = true;
    if (s.b > 12) mdy = true;
  }
  if (dmy && !mdy) return "dmy";
  if (mdy && !dmy) return "mdy";
  return fallback;
}

/**
 * Parse an export. `tzOffsetMinutes` is the phone's offset from UTC when the
 * chat happened (+480 for Malaysia). Continuation lines join the message above
 * them with a newline, as they were typed.
 */
export function parseExport(
  text: string,
  opts: { tzOffsetMinutes: number; order?: DateOrder },
): { lines: ExportLine[]; dropped: number } {
  const order = opts.order ?? detectDateOrder(text);
  const out: ExportLine[] = [];
  let dropped = 0;
  let current: ExportLine | null = null;
  let currentIsMessage = false;

  const flush = (): void => {
    if (!current) return;
    const t = current.text.replace(EDITED, "").trim();
    if (!currentIsMessage || t === "" || DROP_TEXT.some((re) => re.test(t))) dropped++;
    else out.push({ ...current, text: t });
    current = null;
  };

  for (const raw of text.split("\n")) {
    const line = clean(raw);
    const s = stampOf(line);
    if (!s) {
      // A continuation of the message above — unless there is none yet.
      if (current && line.trim() !== "") current.text += `\n${line}`;
      continue;
    }
    flush();

    const day = order === "dmy" ? s.a : s.b;
    const month = order === "dmy" ? s.b : s.a;
    let hour = s.hour % 24;
    if (s.ampm === "pm" && hour < 12) hour += 12;
    if (s.ampm === "am" && hour === 12) hour = 0;
    const ts = Date.UTC(s.year, month - 1, day, hour, s.minute, s.second) - opts.tzOffsetMinutes * 60_000;

    // "Sender: text". A line with no "name: " is a system notice
    // ("Messages and calls are end-to-end encrypted", "X changed the subject").
    const colon = s.rest.indexOf(": ");
    currentIsMessage = colon > 0;
    current = currentIsMessage
      ? { ts, sender: s.rest.slice(0, colon).trim(), text: s.rest.slice(colon + 2) }
      : { ts, sender: "", text: s.rest };
  }
  flush();
  return { lines: out, dropped };
}

/** Everyone who wrote, with how many messages each. */
export function senders(lines: ExportLine[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of lines) out.set(l.sender, (out.get(l.sender) ?? 0) + 1);
  return out;
}

/**
 * The dedupe key. Stable across re-imports of the same file, and of a newer
 * export of the same chat — minute precision, because that is all Android
 * gives. Two identical messages from the same person in the same minute
 * collapse into one; the alternative, counting occurrences, would shift every
 * later key the moment an export started a minute earlier.
 */
export function exportId(line: ExportLine): string {
  const minute = Math.floor(line.ts / 60_000);
  const h = createHash("sha256").update(`${minute}\u0000${line.sender}\u0000${line.text}`).digest("hex");
  return `export:${h.slice(0, 24)}`;
}

/**
 * Turn parsed lines into thread messages, keeping only those before `cutoff`
 * — the first message that arrived live or by history sync, which has a real
 * wamid that an exported copy could never match. Anything at or after the
 * cutoff's minute is already in the record, or will be.
 */
export function toMessages(lines: ExportLine[], advisor: string, cutoff: number | null): BridgeMessage[] {
  const floor = cutoff === null ? Infinity : Math.floor(cutoff / 60_000) * 60_000;
  const seen = new Set<string>();
  const out: BridgeMessage[] = [];
  for (const l of lines) {
    if (l.ts >= floor) continue;
    const sourceId = exportId(l);
    if (seen.has(sourceId)) continue;
    seen.add(sourceId);
    out.push({ sourceId, from: l.sender === advisor ? "advisor" : "client", ts: l.ts, text: l.text });
  }
  return out;
}
