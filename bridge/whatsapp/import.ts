/**
 * Import one WhatsApp "Export chat" .txt — `bun run wa:import`.
 *
 *   bun run wa:import "WhatsApp Chat with Mei Ling.txt" --phone 60123456789 --me "Wei Han"
 *   … same, plus --write to actually import
 *
 * A dry run by default: it prints what it found and what it would import,
 * and writes nothing. With --write the messages go into the WhatsApp store
 * (so the bridge's chat list sees the longer span) and into Convex through the
 * same ingest path as live messages, as a promoted WhatsApp client.
 *
 * --phone  the client's WhatsApp number, digits with country code. An export
 *          carries names only, and the number is what ties these messages to
 *          the chat that live messages arrive on.
 * --me     your name as it appears in the export; everyone else is the client.
 * --tz     the offset the phone was on, default +08:00 (Malaysia).
 * --order  dmy | mdy, only when the file's dates are ambiguous.
 *
 * Real conversations are written only to the self-hosted Convex: without
 * CONVEX_SELF_HOSTED_URL this refuses to --write.
 */

import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import type { FunctionReference } from "convex/server";

import { DAY } from "../types.ts";
import { whatsappEnv } from "./config.ts";
import { detectDateOrder, parseExport, senders, toMessages, type DateOrder } from "./export.ts";
import { WaStore } from "./store.ts";

/** Must match BATCH_LIMIT in convex/ingest.ts. */
const BATCH = 200;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const fail = (msg: string): never => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

const file = process.argv[2];
if (!file || file.startsWith("--")) fail('usage: bun run wa:import <export.txt> --phone <digits> --me "<your name>" [--write]');
const phone = (arg("phone") ?? "").replace(/\D/g, "");
if (!/^\d{7,15}$/.test(phone)) fail("--phone must be the client's WhatsApp number with country code, e.g. 60123456789");
const write = process.argv.includes("--write");

const tz = arg("tz") ?? "+08:00";
const tzm = /^([+-])(\d{2}):?(\d{2})$/.exec(tz);
if (!tzm) fail("--tz must look like +08:00");
const tzOffsetMinutes = (tzm![1] === "-" ? -1 : 1) * (Number(tzm![2]) * 60 + Number(tzm![3]));

const orderArg = arg("order");
if (orderArg !== undefined && orderArg !== "dmy" && orderArg !== "mdy") fail("--order must be dmy or mdy");

const raw = await Bun.file(file!).text().catch(() => fail(`cannot read ${file}`));
const order = detectDateOrder(raw, (orderArg as DateOrder | undefined) ?? "dmy");
const { lines, dropped } = parseExport(raw, { tzOffsetMinutes, order });
if (lines.length === 0) fail("no messages found — is this a WhatsApp 'Export chat' .txt?");

const who = senders(lines);
const day = (ms: number) => new Date(ms + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
console.log(`${file}`);
console.log(`  ${lines.length} messages · ${day(lines[0]!.ts)} → ${day(lines[lines.length - 1]!.ts)} · dates read as ${order} · ${tz}`);
console.log(`  dropped ${dropped} (media, deletions, calls, system notices)`);
for (const [name, n] of who) console.log(`  ${n.toString().padStart(5)}  ${name}`);

const me = arg("me");
if (!me) fail(`say which of these is you with --me "<name>"`);
if (!who.has(me!)) fail(`"${me}" never wrote in this export — the names are: ${[...who.keys()].join(", ")}`);
const clientNames = [...who.keys()].filter((n) => n !== me);
if (clientNames.length > 1) fail(`more than one other person wrote (${clientNames.join(", ")}) — group chats are not clients`);
const clientName = clientNames[0] ?? `+${phone}`;

const wa = whatsappEnv();
if (wa.state !== "on") fail("WhatsApp is not configured (bun run wa:check) — the import needs its store");
const env = (wa as Extract<typeof wa, { state: "on" }>).env;
const store = new WaStore(`.wa/${env.phoneNumberId}/store.sqlite`);

try {
  const cutoff = store.earliestLive(phone);
  const messages = toMessages(lines, me!, cutoff);
  const skipped = lines.length - messages.length;
  console.log(
    `  → ${messages.length} to import as ${clientName}` +
      (cutoff === null ? "" : ` · ${skipped} at or after ${day(cutoff)}, already arriving live`),
  );
  const span = messages.length > 0 ? Math.floor((Date.now() - messages[0]!.ts) / DAY) : 0;
  console.log(`  span after import: ${span} days${span < 120 ? "  ⚠ under the 120 the baseline wants" : ""}`);

  if (!write) {
    console.log("\ndry run — nothing written. Add --write to import.");
    process.exit(0);
  }

  const selfHosted = (process.env["CONVEX_SELF_HOSTED_URL"] ?? "").replace(/\/+$/, "");
  if (selfHosted === "") fail("refusing to write: real conversations go only to the self-hosted Convex (CONVEX_SELF_HOSTED_URL)");

  const added = store.addMessages(phone, messages);
  if (store.listChats(500).find((c) => c.sourceId === phone)?.name === `+${phone}`) store.setContact(phone, clientName);

  const convex = new ConvexHttpClient(selfHosted);
  const api = anyApi as unknown as Record<string, Record<string, FunctionReference<"mutation">>>;
  const chat = store.listChats(500).find((c) => c.sourceId === phone);
  if (!chat) fail("the chat did not appear in the store after writing");
  await convex.mutation(api["ingest"]!["upsertChats"]!, { platform: "whatsapp", chats: [chat] });
  const picked = (await convex.mutation(api["ingest"]!["pickClients"]!, { platform: "whatsapp", sourceIds: [phone] })) as Array<{ key: string }>;
  let inserted = 0;
  for (let i = 0; i < messages.length; i += BATCH) {
    const res = (await convex.mutation(api["ingest"]!["ingestBatch"]!, {
      platform: "whatsapp",
      sourceId: phone,
      messages: messages.slice(i, i + BATCH),
    })) as { inserted: number };
    inserted += res.inserted;
  }
  console.log(`\n✓ client ${picked[0]?.key ?? "?"} · ${added.length} new in the store · ${inserted} new in Convex`);
} finally {
  store.close();
}
