/**
 * The bridge: a Telegram session in one hand, Convex in the other.
 *
 *   bun run wa          (name kept: "the message bridge", not the platform)
 *
 * It owns exactly one thing the rest of the system cannot — a long-lived
 * connection. Convex actions time out after ten minutes and hold no sockets,
 * so something local has to sit on the wire. That is the whole reason this
 * process exists, and it deliberately does nothing else: no scoring, no agent,
 * no citation minting. It moves messages and gets out of the way.
 *
 * Talks to Convex over the HTTP client with `anyApi`, so the bridge needs none
 * of the generated types and stays typecheckable without a running backend.
 */

import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import type { FunctionReference } from "convex/server";

import { TelegramSource, telegramDraftLinks } from "./telegram/source.ts";
import { whatsappSources } from "./whatsapp/index.ts";
import { whatsappDraftLinks } from "./whatsapp/source.ts";
import {
  DAY,
  WANTED_DAYS,
  type BridgeChat,
  type BridgeMessage,
  type Contact,
  type ContactLink,
  type Platform,
  type Source,
} from "./types.ts";
import { readHoldingsCsv } from "../shared/holdingsCsv.ts";
import { MISSING_CONVEX, convexUrl as resolveConvexUrl } from "../scripts/convex-url.ts";

/** Must match BATCH_LIMIT in convex/ingest.ts — mutations get one second. */
const BATCH = 200;

/**
 * Refresh the picker's chat list this often. Zero turns the refresh off.
 *
 * This is not a cheap poll: listing chats scans recent history per dialog, so
 * a sweep across a busy account is thousands of `messages.GetHistory` calls.
 * At five minutes it was earning flood waits, and a flood-limited connection
 * stalls the update loop — the picker being slightly stale is a far smaller
 * problem than the bridge losing its socket. The list is always fetched once
 * at startup; this only governs how often it is refetched.
 */
const CHAT_REFRESH_MS = Number(process.env["BRIDGE_CHAT_REFRESH_MIN"] ?? 30) * 60_000;

/**
 * How far back to pull history on start. **Zero by default — live only.**
 *
 * The dashboard measures decay against a 90-day baseline, so old history is
 * normally the whole point. On this account it isn't: profiling found 0 of 50
 * chats scorable — every DM is a bot, too short, or dormant. Backfilling that
 * fills the dashboard with conversations that cannot be scored and buries the
 * messages the advisor actually wants to watch.
 *
 * So the default is to start blank and accumulate from the first live message.
 * Set BRIDGE_BACKFILL_DAYS=120 to pull history once a chat is worth it.
 */
const BACKFILL_DAYS = Number(process.env["BRIDGE_BACKFILL_DAYS"] ?? "0");

/* Resolved the same way the page resolves it, so a backend the dashboard can
   reach is a backend this can reach. It covers both deployments: self-hosted on
   loopback, and Convex Cloud, where `convex dev` writes only CONVEX_DEPLOYMENT
   and the hostname is derived from it. */
const convexUrl = resolveConvexUrl();

if (convexUrl === "") {
  console.error(MISSING_CONVEX);
  process.exit(1);
}

/**
 * Every platform this bridge can run, decided by what is configured.
 *
 * A platform with no credentials is simply absent rather than an error, so a
 * Telegram-only machine runs exactly as it did before there was a choice. Only
 * when nothing at all is configured does the bridge refuse to start — the same
 * refusal, in the same words, that a missing Telegram config always got.
 */
function configuredSources(): Source[] {
  const sources: Source[] = [];

  const apiId = Number(process.env["TELEGRAM_API_ID"] ?? "");
  const apiHash = process.env["TELEGRAM_API_HASH"] ?? "";
  if (Number.isInteger(apiId) && apiId > 0 && apiHash !== "") {
    sources.push(new TelegramSource(apiId, apiHash));
  }

  // On only when every required WHATSAPP_* variable is set; see bridge/whatsapp/config.ts.
  sources.push(...whatsappSources());

  return sources;
}

const configured = configuredSources();
if (configured.length === 0) {
  console.error(
    "Missing TELEGRAM_API_ID / TELEGRAM_API_HASH in .env.local. See `bun run tg:check`.\n" +
      "(or the WHATSAPP_* variables for WhatsApp — see `bun run wa:check`)",
  );
  process.exit(1);
}

/* ── the wrong-deployment guard ──────────────────────────────────────
   Two developers, two deployments, one repo — and one override variable
   (CONVEX_URL) that exists so a PAGE can read a teammate's deployment
   during a demo. The hazard is that the bridge resolves through the same
   variable: set it, forget it, run the bridge, and your entire Telegram
   account auto-promotes into someone else's client list. So when the
   override disagrees with your own CONVEX_DEPLOYMENT, the bridge refuses
   to start rather than writes. Self-hosted is exempt — pointing there is
   always deliberate — and BRIDGE_ALLOW_REMOTE=1 exists for the rare day
   the cross-write is actually intended. */
{
  const dep = process.env["CONVEX_DEPLOYMENT"] ?? "";
  const selfHosted = (process.env["CONVEX_SELF_HOSTED_URL"] ?? "") !== "";
  if (dep !== "" && !selfHosted && process.env["BRIDGE_ALLOW_REMOTE"] !== "1") {
    const own = `https://${dep.includes(":") ? dep.split(":").pop() : dep}.convex.cloud`;
    if (convexUrl.replace(new RegExp("/+$"), "") !== own) {
      console.error(
        `The bridge is about to WRITE to ${convexUrl}
` +
          `but your own deployment (CONVEX_DEPLOYMENT) is ${own}.

` +
          `This usually means CONVEX_URL is set as a demo override for the page.
` +
          `Running the bridge like this would pour YOUR Telegram account into a
` +
          `TEAMMATE'S database. If that is genuinely what you want:
` +
          `  BRIDGE_ALLOW_REMOTE=1 bun run bridge
`,
      );
      process.exit(1);
    }
  }
}

const convex = new ConvexHttpClient(convexUrl);

/**
 * Every Convex function this process depends on, named once.
 *
 * The bridge uses `anyApi` rather than convex/_generated on purpose: generated
 * types only exist after `convex dev` has run against a live backend, and the
 * bridge should typecheck without one. The cost is that `anyApi` is typed with
 * index signatures, which `noUncheckedIndexedAccess` makes optional at every
 * lookup — so the narrowing happens here, in one table, instead of behind a
 * dozen non-null assertions scattered through the file.
 *
 * The table doubles as the dependency list: if a name here stops existing in
 * convex/, this is the only place that needs changing.
 */
const lookup = anyApi as unknown as Record<string, Record<string, unknown>>;
const q = (module: string, name: string): FunctionReference<"query"> =>
  lookup[module]?.[name] as FunctionReference<"query">;
const m = (module: string, name: string): FunctionReference<"mutation"> =>
  lookup[module]?.[name] as FunctionReference<"mutation">;
const act = (module: string, name: string): FunctionReference<"action"> =>
  lookup[module]?.[name] as FunctionReference<"action">;

const API = {
  pickClients: m("ingest", "pickClients"),
  telegramCall: m("calls", "fromTelegram"),
  voiceIngest: act("voice", "ingest"),
  ringStart: m("calls", "ringStart"),
  ringEnd: m("calls", "ringEnd"),
  replaceHoldings: m("holdings", "replaceAll"),
  setEmail: m("ingest", "setEmail"),
  pendingSends: q("outbox", "pending"),
  markSent: m("outbox", "markSent"),
  markFailed: m("outbox", "markFailed"),
  deliveryFailed: m("outbox", "deliveryFailed"),
  setPairing: m("ingest", "setPairing"),
  upsertChats: m("ingest", "upsertChats"),
  ingestBatch: m("ingest", "ingestBatch"),
  demoWork: m("seed", "demoWork"),
  demoStory: m("seed", "demoStory"),
  recentChats: q("chats", "recent"),
} as const;

/** One picker row, as chats.recent returns it. */
type ChatRow = { platform: Platform; sourceId: string; name: string; tracked: boolean };

/*
 * Everything below takes the source it acts for. A chat id only means
 * something next to its platform — a Telegram peer id and a WhatsApp number
 * are both strings of digits — so every Convex call carries `platform`, and
 * nothing downstream of these calls ever has to ask which app a row came from.
 */

const say = (source: Source, state: string, detail?: string): Promise<unknown> =>
  convex.mutation(API.setPairing, {
    platform: source.platform,
    state,
    ...(detail === undefined ? {} : { detail }),
  });

/** Chunked because a mutation that runs long is a mutation that fails. */
async function ingest(source: Source, sourceId: string, messages: BridgeMessage[]): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < messages.length; i += BATCH) {
    const res = (await convex.mutation(API.ingestBatch, {
      platform: source.platform,
      sourceId,
      messages: messages.slice(i, i + BATCH),
    })) as { inserted: number };
    inserted += res.inserted;
  }
  return inserted;
}

/**
 * What a chat's handle says about the person: "@name" is a username, a run of
 * digits is a phone number. Telegram writes phones bare, WhatsApp with a +.
 */
function contactOf(chat: BridgeChat): Contact {
  if (chat.handle.startsWith("@")) return { username: chat.handle.slice(1) };
  const phone = chat.handle.replace(/\D/g, "");
  return phone.length >= 7 ? { phone } : {};
}

/**
 * Every app's draft link, connected or not. A draft link is just a URL the
 * app on the advisor's machine opens — it needs no session — so Telegram and
 * WhatsApp both stay on offer even when only one of them is bridged here.
 */
const DRAFT_LINKS: Record<Platform, (contact: Contact) => ContactLink[]> = {
  telegram: telegramDraftLinks,
  whatsapp: whatsappDraftLinks,
};

/**
 * Attach every app's links to each chat: the chat's own platform first (with
 * its id, for links only it can build — Telegram's call screen), then every
 * other app's draft link. A person with a phone number gets "Open in
 * Telegram" and "Open in WhatsApp" — decided by data, not by the page.
 */
function withLinks(
  source: Source,
  chats: BridgeChat[],
): Array<BridgeChat & { links: ContactLink[]; replyWindowMs?: number }> {
  return chats.map((chat) => {
    const contact = contactOf(chat);
    const own = source.contactLinks?.({ ...contact, ownId: chat.sourceId }) ?? [];
    const others = (Object.keys(DRAFT_LINKS) as Platform[])
      .filter((p) => p !== source.platform)
      .flatMap((p) => DRAFT_LINKS[p](contact));
    return {
      ...chat,
      links: [...own, ...others],
      ...(source.replyWindowMs === undefined ? {} : { replyWindowMs: source.replyWindowMs }),
    };
  });
}

async function publishChats(source: Source): Promise<BridgeChat[]> {
  const chats = await source.listChats(50);
  await convex.mutation(API.upsertChats, { platform: source.platform, chats: withLinks(source, chats) });
  console.log(`[bridge] published ${chats.length} ${source.platform} chats to the picker`);
  return chats;
}

/** The picker rows that belong to this source. */
async function chatRows(source: Source): Promise<ChatRow[]> {
  const rows = (await convex.query(API.recentChats, { limit: 200 })) as ChatRow[];
  return rows.filter((r) => r.platform === source.platform);
}

/**
 * The book, synced at startup.
 *
 * The import used to be a command someone ran before each demo, which is a
 * step that gets forgotten exactly once, on stage. The bridge already has to
 * be running for a demo, so its startup is the import: the advisor's real
 * file if data/import/holdings.csv exists, the sample otherwise. replaceAll
 * is idempotent — nine rows re-imported on every start cost nothing.
 */
async function syncHoldings(): Promise<void> {
  const real = "data/import/holdings.csv";
  const sample = "data/import/holdings.sample.csv";
  const file = (await Bun.file(real).exists()) ? real : sample;

  try {
    const { rows, emails, problems } = readHoldingsCsv(await Bun.file(file).text());
    if (rows.length === 0) {
      console.log(`[book] nothing importable in ${file}`);
      for (const p of problems) console.log(`  ! ${p}`);
      return;
    }
    await convex.mutation(API.replaceHoldings, { rows });
    let set = 0;
    for (const [key, email] of emails) {
      try {
        await convex.mutation(API.setEmail, { key, email });
        set++;
      } catch {
        /* a key with no tracked client yet — the row still imported */
      }
    }
    console.log(`[book] ${rows.length} holdings synced from ${file} · ${set} emails set`);
    for (const p of problems) console.log(`  ! ${p}`);
  } catch (err) {
    // A broken book file must not stop messages flowing.
    console.error(`[book] sync failed: ${err instanceof Error ? err.message : err}`);
  }
}

/* ── auto-promotion ──────────────────────────────────────────────────
   The original rule was "nothing is a client until the advisor picks it",
   and it produced exactly the failure it was guarding against, seen from the
   other side: a real person messaged, the bridge shrugged, and the advisor
   heard about it a day later from the person. So the rule narrows: a HUMAN
   DIRECT MESSAGE promotes itself. Groups stay manual — a group is not a
   client — and bots stay out entirely; both were the actual noise the old
   rule existed for. Every promotion is logged loudly, because an automatic
   client the advisor cannot see being created is how trust in the list dies. */

/** How much history a self-promoted chat pulls, so the agent has context. */
const PROMOTE_BACKFILL_DAYS = 45;

/** A person who messaged while the bridge was down is caught this far back. */
const SWEEP_HOURS = 48;

/** Keyed by platform and chat, because the same digits can name two chats. */
const promoting = new Set<string>();
const promotionKey = (source: Source, sourceId: string): string => `${source.platform}:${sourceId}`;

async function promoteChat(source: Source, chat: BridgeChat, why: string): Promise<void> {
  const key = promotionKey(source, chat.sourceId);
  if (promoting.has(key)) return;
  promoting.add(key);

  await convex.mutation(API.upsertChats, { platform: source.platform, chats: withLinks(source, [chat]) });
  const picked = (await convex.mutation(API.pickClients, {
    platform: source.platform,
    sourceIds: [chat.sourceId],
  })) as Array<{ key: string }>;

  const history = await source.history(chat.sourceId, Date.now() - PROMOTE_BACKFILL_DAYS * DAY);
  const inserted = await ingest(source, chat.sourceId, history);

  console.log(
    `[auto] ${chat.name} promoted to client ${picked[0]?.key ?? "?"} (${why}) — ` +
      `${history.length} messages read, ${inserted} new`,
  );
}

/** Human DM: not a group, not a bot, not the service account. */
const promotable = (c: BridgeChat): boolean => !c.isGroup && !c.isBot;

/**
 * Startup sweep: whoever messaged while nothing was listening.
 *
 * The bridge holds the only socket, so its downtime is a hole in the record.
 * On start, any untracked human DM whose last message landed inside the sweep
 * window is promoted and backfilled — the "someone messaged me yesterday and
 * nothing happened" failure, repaired at the next start rather than
 * discovered in person. Capped, so a first run against a busy account cannot
 * promote half an address book in one go.
 */
async function sweepMissed(source: Source, chats: BridgeChat[]): Promise<void> {
  const rows = await chatRows(source);
  const trackedIds = new Set(rows.filter((r) => r.tracked).map((r) => r.sourceId));

  const missed = chats
    .filter(promotable)
    .filter((c) => !trackedIds.has(c.sourceId))
    .filter((c) => c.lastTs > Date.now() - SWEEP_HOURS * 3_600_000)
    .sort((a, b) => b.lastTs - a.lastTs);

  const CAP = 10;
  for (const chat of missed.slice(0, CAP)) {
    try {
      await promoteChat(source, chat, "messaged while the bridge was down");
    } catch (err) {
      console.error(`[auto] could not promote ${chat.name}: ${err instanceof Error ? err.message : err}`);
    }
  }
  if (missed.length > CAP) {
    console.log(`[auto] ${missed.length - CAP} more recent DMs left unpromoted (cap ${CAP}) — pick them manually`);
  }
}

/**
 * Pull history for every tracked client.
 *
 * Idempotent end to end: ingestBatch dedupes on (client, sourceId), so running
 * this on every start costs requests but never duplicates a thread and never
 * burns an externalId. That property is worth more than the requests saved by
 * tracking a watermark, because a wrong watermark corrupts citations silently.
 */
async function backfill(source: Source): Promise<void> {
  if (BACKFILL_DAYS <= 0) {
    console.log(
      "[bridge] live-only: no history pulled. The dashboard starts blank and fills\n" +
        "         from your next message. Set BRIDGE_BACKFILL_DAYS=120 to pull history.",
    );
    return;
  }

  const tracked = (await chatRows(source)).filter((c) => c.tracked);
  if (tracked.length === 0) {
    console.log(`[bridge] no ${source.platform} clients picked yet — nothing to backfill`);
    return;
  }

  const since = Date.now() - BACKFILL_DAYS * DAY;

  for (const chat of tracked) {
    const history = await source.history(chat.sourceId, since);
    const inserted = await ingest(source, chat.sourceId, history);
    const span = history.length > 0 ? Math.floor((Date.now() - history[0]!.ts) / DAY) : 0;
    console.log(
      `[bridge] ${chat.name}: ${history.length} messages read, ${inserted} new, ${span}d span` +
        (span < WANTED_DAYS ? `  ⚠ under the ${WANTED_DAYS}d the baseline needs` : ""),
    );
  }
}

/* ── run ─────────────────────────────────────────────────────────── */

/** Open one source. A failure is reported on its own pairing row and returned, not thrown. */
async function connectSource(source: Source): Promise<boolean> {
  await say(source, "connecting");
  try {
    await source.connect();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await say(source, "needs-login", msg);
    console.error(`[bridge] ${msg}`);
    return false;
  }
  await say(source, "open");
  console.log(`[bridge] ${source.platform} connected`);
  return true;
}

/**
 * Everything one source does once it is connected: publish its chats, catch up
 * on whoever wrote while nothing was listening, backfill, then listen.
 */
async function startSource(source: Source): Promise<void> {
  const chats = await publishChats(source);
  await sweepMissed(source, chats);
  await backfill(source);

  // Live arrivals. Only chats already promoted to clients are ingested —
  // everything else is noise until the advisor says otherwise.
  /**
   * Untracked chats are expected to fail here and are not worth logging — most
   * of the account is noise the advisor never picked.
   *
   * But they fail *identically* to a chat id that does not match the one the
   * picker stored, and that is a real hazard: listChats reads the dialog id
   * while live events carry message.chatId, and Telegram's sign conventions for
   * groups and channels are not obviously the same. A silent catch would make
   * "your messages never arrive" indistinguishable from "you didn't pick that
   * chat". So each unknown id is reported once, with the tracked set beside it.
   */
  const warned = new Set<string>();

  source.onMessage((chatId, message) => {
    void (async () => {
      try {
        const n = await ingest(source, chatId, [message]);
        if (n > 0) console.log(`[live] ${chatId} · ${message.from}: ${message.text.slice(0, 60)}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);

        /* An unknown sender. If it is a human DM, this is a prospective
           client introducing themselves — promote, backfill, then ingest the
           message that triggered all of it. A chat with a fresh message is by
           definition near the top of the dialog list, so one listChats call
           finds it. */
        if (msg.includes("No tracked client") && !promoting.has(promotionKey(source, chatId))) {
          try {
            const chat = (await source.listChats(30)).find((c) => c.sourceId === chatId);
            if (chat && promotable(chat)) {
              await promoteChat(source, chat, "new conversation");
              await ingest(source, chatId, [message]);
              return;
            }
          } catch (inner) {
            console.error(`[auto] promotion of ${chatId} failed: ${inner instanceof Error ? inner.message : inner}`);
          }
        }

        if (warned.has(chatId)) return;
        warned.add(chatId);
        if (msg.includes("No tracked client")) {
          console.log(`[skip] ${chatId} — group or bot, not promoted. Pick it manually if it is a client.`);
        } else {
          console.error(`[live] ${chatId} failed: ${msg}`);
        }
      }
    })();
  });
  /* Voice calls, into the same store the phone webhook feeds. This is the
     iPhone answer: the phone's own call log is sealed, but Telegram calls
     ride the socket this process already holds — ended or missed, any
     device, nothing installed anywhere. */
  source.onRinging?.(({ sourceId, ringing }) => {
    if (ringing) {
      console.log(`[ring] incoming call from ${sourceId}`);
      void convex.mutation(API.ringStart, { platform: source.platform, sourceId }).catch((err) =>
        console.error("[ring] start failed:", err instanceof Error ? err.message : String(err)),
      );
    } else {
      void convex.mutation(API.ringEnd, {}).catch((err) =>
        console.error("[ring] end failed:", err instanceof Error ? err.message : String(err)),
      );
    }
  });

  source.onVoice?.((chatId, vmsg) => {
    console.log(`[voice] note from ${chatId} · ${vmsg.durationSec}s — transcribing…`);
    void convex
      .action(API.voiceIngest, {
        platform: source.platform,
        chatSourceId: chatId,
        sourceId: vmsg.sourceId,
        ts: vmsg.ts,
        durationSec: vmsg.durationSec,
        mime: vmsg.mime,
        bytes: vmsg.bytes.buffer.slice(vmsg.bytes.byteOffset, vmsg.bytes.byteOffset + vmsg.bytes.byteLength),
      })
      .then((r) => console.log("[voice]", JSON.stringify(r)))
      .catch((err) =>
        console.error("[voice] ingest failed:", err instanceof Error ? err.message : String(err)),
      );
  });

  /* History that arrived after the fact (WhatsApp's onboarding sync). Only a
     chat the advisor already tracks is backfilled — everything else waits in
     the source's own store until it is promoted, and promotion reads it from
     there. Idempotent like every backfill, so a repeated signal costs reads. */
  source.onHistory?.((chatId) => {
    void (async () => {
      try {
        const row = (await chatRows(source)).find((r) => r.sourceId === chatId);
        if (!row?.tracked) return;
        const history = await source.history(chatId, 0);
        const inserted = await ingest(source, chatId, history);
        if (inserted > 0) console.log(`[history] ${row.name}: ${inserted} older messages added`);
      } catch (err) {
        console.error(`[history] ${chatId} failed: ${err instanceof Error ? err.message : err}`);
      }
    })();
  });

  /* Accepted, then not delivered (WhatsApp says so after the fact). The row
     goes from sent to failed with the reason; nothing is re-sent. */
  source.onSendFailed?.((platformMessageId, reason) => {
    void convex
      .mutation(API.deliveryFailed, { platformMessageId, error: reason })
      .then(() => console.error(`[send failed] ${source.platform} · ${reason}`))
      .catch((err) => console.error(`[send failed] could not record: ${err instanceof Error ? err.message : err}`));
  });

  source.onCall((chatId, call) => {
    void convex
      .mutation(API.telegramCall, {
        platform: source.platform,
        sourceId: chatId,
        outgoing: call.outgoing,
        missed: call.missed,
        durationSec: call.durationSec,
        ts: call.ts,
      })
      .then((r) => {
        const res = r as { matched: boolean };
        console.log(
          `[call] ${call.outgoing ? "outgoing" : call.missed ? "MISSED" : "incoming"} · ${chatId}` +
            ` · ${call.durationSec}s${res.matched ? "" : " · not a tracked client"}`,
        );
      })
      .catch((err) => console.error(`[call] record failed: ${err instanceof Error ? err.message : err}`));
  });
}

async function main(): Promise<void> {
  /* Connect every configured source. One that cannot connect says so on its
     own pairing row and is left out; the bridge stops only when none can,
     which is exactly what a Telegram-only bridge always did. */
  const connected: Source[] = [];
  for (const source of configured) {
    if (await connectSource(source)) connected.push(source);
  }
  if (connected.length === 0) process.exit(1);

  await syncHoldings();
  // Demo book of dated work: idempotent (demo: refs), so every startup is free.
  try {
    const demo = (await convex.mutation(API.demoWork, {})) as { tasks: number; suggs: number };
    if (demo.tasks + demo.suggs > 0) console.log(`[demo] seeded ${demo.tasks} tasks · ${demo.suggs} suggestions`);
    const story = (await convex.mutation(API.demoStory, {})) as { messages: number; keypoints: number; notes: number };
    if (story.messages + story.keypoints + story.notes > 0) {
      console.log(`[demo] story: ${story.messages} messages · ${story.keypoints} keypoints · ${story.notes} notes`);
    }
  } catch (err) {
    console.warn("[demo] task seed skipped:", err instanceof Error ? err.message : String(err));
  }

  /* Each source starts in its own try, so one platform failing to come up
     cannot take another down with it. A source that fails here is closed and
     dropped from routing; its pairing row says why. */
  const running = new Map<Platform, Source>();
  for (const source of connected) {
    try {
      await startSource(source);
      running.set(source.platform, source);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[bridge] ${source.platform} failed to start: ${msg}`);
      await say(source, "closed", msg).catch(() => {});
      await source.close().catch(() => {});
    }
  }
  if (running.size === 0) process.exit(1);

  console.log("[bridge] listening for new messages. Ctrl+C to stop.");

  /**
   * The outbox: approved drafts leaving as real messages.
   *
   * A reactive subscription rather than a poll, so a click in the dashboard
   * lands in the chat in about a second. Its own ConvexClient because the HTTP
   * client cannot subscribe.
   *
   * Every row here was put there by a human pressing a button — convex/outbox.ts
   * is the only writer, and the agent has no path to it. Sending is the one
   * thing this process does that cannot be undone, so it is also the one thing
   * it refuses to do on its own initiative.
   *
   * Each row goes to the source for its platform. A row for a platform this
   * bridge is not running is failed with that reason rather than left queued:
   * a queued row would go out whenever that platform next came up, possibly
   * hours after the advisor approved it, and a stale message is worse than a
   * visible failure the advisor can re-send.
   */
  const live = new ConvexClient(convexUrl);
  const sending = new Set<string>();

  live.onUpdate(API.pendingSends, {}, (value) => {
    const rows = value as Array<{
      _id: string;
      platform: Platform;
      sourceId: string;
      text: string;
      fileUrl?: string | null;
      fileName?: string | null;
    }>;
    for (const row of rows) {
      // onUpdate can fire again before a send resolves; without this the same
      // row goes out twice and the client gets the message twice.
      if (sending.has(row._id)) continue;
      sending.add(row._id);

      void (async () => {
        try {
          const source = running.get(row.platform);
          if (!source) throw new Error(`no ${row.platform} connection on this bridge`);
          // Sending the text alone would quietly drop what the advisor attached.
          if (row.fileUrl && !source.sendFile) throw new Error(`attachments can't be sent on ${row.platform} yet`);
          let platformMessageId: string | void = undefined;
          if (row.fileUrl && source.sendFile) {
            const res = await fetch(row.fileUrl);
            if (!res.ok) throw new Error(`attachment fetch ${res.status}`);
            const bytes = new Uint8Array(await res.arrayBuffer());
            await source.sendFile(row.sourceId, {
              name: row.fileName ?? "attachment",
              bytes,
              caption: row.text,
            });
          } else {
            platformMessageId = await source.sendMessage(row.sourceId, row.text);
          }
          await convex.mutation(API.markSent, {
            id: row._id,
            ...(typeof platformMessageId === "string" ? { platformMessageId } : {}),
          });
          console.log(`[sent] ${row.sourceId}: ${row.text.slice(0, 60)}${row.fileUrl ? " +file" : ""}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await convex.mutation(API.markFailed, { id: row._id, error: msg });
          console.error(`[send failed] ${row.sourceId}: ${msg}`);
        } finally {
          sending.delete(row._id);
        }
      })();
    }
  });

  const refresh =
    CHAT_REFRESH_MS > 0
      ? setInterval(() => {
          for (const source of running.values()) {
            publishChats(source).catch((err) =>
              console.error(`[bridge] ${source.platform} chat refresh failed: ${err instanceof Error ? err.message : err}`),
            );
          }
        }, CHAT_REFRESH_MS)
      : null;

  /* A heartbeat on each open source's pairing row. A bridge that is killed
     (the app quit, the PC slept) never gets to write "closed", so without
     this the page would keep saying "connected" over a dead bridge. The page
     treats a row older than a few minutes as not running. */
  const heartbeat = setInterval(() => {
    for (const source of running.values()) say(source, "open").catch(() => {});
  }, 60_000);

  /**
   * A Telegram hiccup must not take the bridge down with it.
   *
   * GramJS rejects with a bare TIMEOUT from inside its own update loop when the
   * connection stalls — nothing here awaits that promise, so an unhandled
   * rejection was killing the process, and with it the desktop app and every
   * queued send. The library reconnects on its own; the only thing that was
   * missing was surviving long enough to let it. Anything unexpected is still
   * printed in full, because a bridge that swallows errors is worse than one
   * that dies loudly.
   */
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    if (/TIMEOUT|Not connected|disconnect/i.test(msg)) {
      console.warn(`[bridge] telegram stalled (${msg}) — staying up, the client reconnects on its own`);
      return;
    }
    console.error("[bridge] unhandled rejection:", reason);
  });

  const shutdown = async (): Promise<void> => {
    if (refresh) clearInterval(refresh);
    clearInterval(heartbeat);
    await live.close().catch(() => {});
    console.log("\n[bridge] shutting down");
    for (const source of running.values()) {
      await say(source, "closed").catch(() => {});
      await source.close().catch(() => {});
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

await main();
