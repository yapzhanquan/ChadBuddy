/**
 * The "Export chat" parser, against hand-written samples of both layouts.
 * Malaysia (+08:00) unless a test says otherwise.
 *
 *   bun test bridge/whatsapp
 */

import { describe, expect, test } from "bun:test";

import { detectDateOrder, exportId, parseExport, senders, toMessages } from "./export.ts";

const MY = { tzOffsetMinutes: 480 };
const at = (iso: string) => Date.parse(iso);

const ANDROID = [
  "12/03/2026, 09:14 - Messages and calls are end-to-end encrypted. No one outside of this chat can read them.",
  "12/03/2026, 09:15 - Mei Ling: Hi Wei Han, is my bond fund still on track?",
  "12/03/2026, 09:20 - Wei Han: Yes. I'll send the quarterly summary",
  "by Friday, with the new allocation.",
  "12/03/2026, 09:21 - Mei Ling: <Media omitted>",
  "13/03/2026, 18:02 - Mei Ling: This message was deleted",
  "13/03/2026, 18:03 - Mei Ling: Thanks! <This message was edited>",
  "14/03/2026, 08:00 - Mei Ling: Missed voice call",
  "",
].join("\n");

// iOS: brackets, seconds, 12-hour with a narrow no-break space, and LRM marks.
const IOS = [
  "‎[03/12/26, 9:15:02 AM] Mei Ling: Hi, quick question on my fund",
  "[03/12/26, 9:15:40 AM] Mei Ling: ‎image omitted",
  "[03/12/26, 12:05:00 PM] Wei Han: Sure, call at 3?",
  "[03/13/26, 12:01:00 AM] Mei Ling: ‎<attached: 00000012-PHOTO.jpg>",
  "[03/13/26, 7:30:00 PM] Mei Ling: Works for me",
].join("\r\n");

describe("Android layout", () => {
  const { lines, dropped } = parseExport(ANDROID, MY);

  test("keeps people's words, as they were typed, in Malaysian time", () => {
    expect(lines).toEqual([
      { ts: at("2026-03-12T09:15:00+08:00"), sender: "Mei Ling", text: "Hi Wei Han, is my bond fund still on track?" },
      { ts: at("2026-03-12T09:20:00+08:00"), sender: "Wei Han", text: "Yes. I'll send the quarterly summary\nby Friday, with the new allocation." },
      { ts: at("2026-03-13T18:03:00+08:00"), sender: "Mei Ling", text: "Thanks!" },
    ]);
  });

  test("drops the encryption notice, media, deletions and calls — and counts them", () => {
    expect(dropped).toBe(4);
  });

  test("lists who wrote", () => {
    expect([...senders(lines)]).toEqual([["Mei Ling", 2], ["Wei Han", 1]]);
  });
});

describe("iOS layout", () => {
  const { lines, dropped } = parseExport(IOS, MY);

  test("reads month-first dates, 12-hour times and invisible marks", () => {
    expect(lines.map((l) => [new Date(l.ts).toISOString(), l.sender, l.text])).toEqual([
      ["2026-03-12T01:15:02.000Z", "Mei Ling", "Hi, quick question on my fund"],
      ["2026-03-12T04:05:00.000Z", "Wei Han", "Sure, call at 3?"],
      ["2026-03-13T11:30:00.000Z", "Mei Ling", "Works for me"],
    ]);
    expect(dropped).toBe(2);
  });

  test("12 AM is midnight, 12 PM is noon", () => {
    const t = parseExport("[01/02/26, 12:00:00 AM] A: x\n[01/02/26, 12:00:00 PM] A: y", { tzOffsetMinutes: 0, order: "mdy" });
    expect(t.lines.map((l) => new Date(l.ts).toISOString())).toEqual(["2026-01-02T00:00:00.000Z", "2026-01-02T12:00:00.000Z"]);
  });
});

describe("date order", () => {
  test("is read from the file when it can be", () => {
    expect(detectDateOrder(ANDROID)).toBe("dmy");
    expect(detectDateOrder(IOS)).toBe("mdy");
  });

  test("falls back when every date is ambiguous", () => {
    const amb = "01/02/2026, 10:00 - A: hi";
    expect(detectDateOrder(amb)).toBe("dmy");
    expect(detectDateOrder(amb, "mdy")).toBe("mdy");
  });

  test("Android 12-hour and two-digit years", () => {
    const { lines } = parseExport("25/12/25, 2:05 pm - A: merry christmas", MY);
    expect(lines[0]?.ts).toBe(at("2025-12-25T14:05:00+08:00"));
  });
});

describe("into the thread", () => {
  const { lines } = parseExport(ANDROID, MY);

  test("the advisor is whoever the caller says; everyone else is the client", () => {
    expect(toMessages(lines, "Wei Han", null).map((m) => m.from)).toEqual(["client", "advisor", "client"]);
  });

  test("ids are stable across re-imports, and distinct per message", () => {
    const a = toMessages(lines, "Wei Han", null).map((m) => m.sourceId);
    const b = toMessages(parseExport(ANDROID, MY).lines, "Wei Han", null).map((m) => m.sourceId);
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(3);
    expect(a.every((id) => id.startsWith("export:"))).toBe(true);
  });

  test("an export that starts earlier produces the same ids for the overlap", () => {
    const longer = `11/03/2026, 08:00 - Mei Ling: Earlier message\n${ANDROID}`;
    const ids = new Set(toMessages(parseExport(longer, MY).lines, "Wei Han", null).map((m) => m.sourceId));
    for (const m of toMessages(lines, "Wei Han", null)) expect(ids.has(m.sourceId)).toBe(true);
  });

  test("stops at the first live message: from that minute on, the record already has it", () => {
    const live = at("2026-03-12T09:20:30+08:00");
    expect(toMessages(lines, "Wei Han", live).map((m) => m.text)).toEqual(["Hi Wei Han, is my bond fund still on track?"]);
  });

  test("the same words twice in one minute collapse to one", () => {
    const twice = "12/03/2026, 09:15 - A: ok\n12/03/2026, 09:15 - A: ok";
    expect(toMessages(parseExport(twice, MY).lines, "B", null)).toHaveLength(1);
    expect(exportId({ ts: 0, sender: "A", text: "ok" })).not.toBe(exportId({ ts: 0, sender: "B", text: "ok" }));
  });
});
