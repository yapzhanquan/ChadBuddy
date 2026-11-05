/**
 * What WhatsApp has told us, kept on disk.
 *
 * Telegram can be asked for a chat list and for history at any time. WhatsApp
 * can be asked for neither: every message, contact and history chunk arrives
 * once, by webhook, and the onboarding history sync can be triggered exactly
 * once per onboarding. So the adapter keeps everything it receives, and
 * `listChats` and `history` read from here.
 *
 * It lives under .wa/<phone_number_id>/, which is gitignored for the same
 * reason .tg/ is: it holds real client conversations in plaintext. It is the
 * same data the self-hosted Convex holds, on the same machine, and nothing
 * here is ever sent anywhere but that Convex.
 *
 * bun:sqlite is built into Bun, so this costs no dependency. Writes are
 * synchronous and durable when they return, which is what lets the webhook
 * answer Meta's 200 only after a message is safely kept.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { DAY, WANTED_DAYS, type BridgeChat, type BridgeMessage } from "../types.ts";

export class WaStore {
  readonly #db: Database;

  /** `path` is a file, or ":memory:" for tests. */
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new Database(path, { create: true, strict: true });
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        wamid  TEXT PRIMARY KEY,
        chat   TEXT NOT NULL,
        sender TEXT NOT NULL,
        ts     INTEGER NOT NULL,
        text   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages (chat, ts);
      CREATE TABLE IF NOT EXISTS chats (
        chat         TEXT PRIMARY KEY,
        profile_name TEXT
      );
      CREATE TABLE IF NOT EXISTS contacts (
        digits TEXT PRIMARY KEY,
        name   TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending (
        wamid TEXT PRIMARY KEY,
        chat  TEXT NOT NULL,
        ts    INTEGER NOT NULL,
        text  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS statuses (
        wamid  TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        reason TEXT
      );
    `);
  }

  /*
   * Sends in flight. An API send is accepted long before it is delivered, and
   * the thread is a record of what the client actually received — the decay
   * engine reads the advisor's replies — so a sent message waits here until a
   * status says it went, and is dropped if one says it failed. A status can
   * also beat the send's own response back, so statuses are kept too.
   */

  addPending(wamid: string, chat: string, ts: number, text: string): void {
    this.#db
      .prepare("INSERT OR IGNORE INTO pending (wamid, chat, ts, text) VALUES ($w, $c, $ts, $t)")
      .run({ w: wamid, c: chat, ts, t: text });
  }

  /** Remove and return a send in flight, or null if it is not one. */
  takePending(wamid: string): { chat: string; message: BridgeMessage } | null {
    const row = this.#db.prepare("SELECT chat, ts, text FROM pending WHERE wamid = $w").get({ w: wamid }) as
      | { chat: string; ts: number; text: string }
      | null;
    if (!row) return null;
    this.#db.prepare("DELETE FROM pending WHERE wamid = $w").run({ w: wamid });
    return { chat: row.chat, message: { sourceId: wamid, from: "advisor", ts: row.ts, text: row.text } };
  }

  noteStatus(wamid: string, status: string, reason: string | null): void {
    // A failure is final; a later "read" must not paper over it.
    this.#db
      .prepare(
        `INSERT INTO statuses (wamid, status, reason) VALUES ($w, $s, $r)
         ON CONFLICT(wamid) DO UPDATE SET status = $s, reason = $r WHERE statuses.status <> 'failed'`,
      )
      .run({ w: wamid, s: status, r: reason });
  }

  statusOf(wamid: string): { status: string; reason: string | null } | null {
    return (this.#db.prepare("SELECT status, reason FROM statuses WHERE wamid = $w").get({ w: wamid }) as
      | { status: string; reason: string | null }
      | null) ?? null;
  }

  /**
   * Keep messages, ignoring any already kept. Returns the ones that were new,
   * so a redelivered webhook — Meta retries for up to seven days and says
   * duplicates will happen — produces nothing downstream the second time.
   */
  addMessages(chat: string, messages: BridgeMessage[]): BridgeMessage[] {
    const insert = this.#db.prepare(
      "INSERT OR IGNORE INTO messages (wamid, chat, sender, ts, text) VALUES ($wamid, $chat, $sender, $ts, $text)",
    );
    const touch = this.#db.prepare("INSERT OR IGNORE INTO chats (chat) VALUES ($chat)");
    const fresh: BridgeMessage[] = [];
    this.#db.transaction(() => {
      touch.run({ chat });
      for (const m of messages) {
        const res = insert.run({ wamid: m.sourceId, chat, sender: m.from, ts: m.ts, text: m.text });
        if (res.changes > 0) fresh.push(m);
      }
    })();
    return fresh;
  }

  /** The name the client gave themselves on WhatsApp. Last one wins. */
  setProfileName(chat: string, name: string): void {
    this.#db
      .prepare(
        "INSERT INTO chats (chat, profile_name) VALUES ($chat, $name) ON CONFLICT(chat) DO UPDATE SET profile_name = $name",
      )
      .run({ chat, name });
  }

  /** The name the advisor saved them under. `null` removes it. */
  setContact(contactDigits: string, name: string | null): void {
    if (name === null || name.trim() === "") {
      this.#db.prepare("DELETE FROM contacts WHERE digits = $d").run({ d: contactDigits });
    } else {
      this.#db
        .prepare("INSERT INTO contacts (digits, name) VALUES ($d, $n) ON CONFLICT(digits) DO UPDATE SET name = $n")
        .run({ d: contactDigits, n: name.trim() });
    }
  }

  setMeta(key: string, value: string): void {
    this.#db
      .prepare("INSERT INTO meta (key, value) VALUES ($k, $v) ON CONFLICT(key) DO UPDATE SET value = $v")
      .run({ k: key, v: value });
  }

  getMeta(key: string): string | null {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = $k").get({ k: key }) as { value: string } | null;
    return row?.value ?? null;
  }

  /**
   * The first message that arrived live or by history sync — anything with a
   * real wamid rather than an export's hash. An imported export stops here.
   */
  earliestLive(chat: string): number | null {
    const row = this.#db
      .prepare("SELECT MIN(ts) AS ts FROM messages WHERE chat = $chat AND wamid NOT LIKE 'export:%'")
      .get({ chat }) as { ts: number | null } | null;
    return row?.ts ?? null;
  }

  /** Oldest first, at or after `sinceTs`. */
  history(chat: string, sinceTs: number): BridgeMessage[] {
    const rows = this.#db
      .prepare("SELECT wamid, sender, ts, text FROM messages WHERE chat = $chat AND ts >= $since ORDER BY ts, wamid")
      .all({ chat, since: sinceTs }) as Array<{ wamid: string; sender: string; ts: number; text: string }>;
    return rows.map((r) => ({
      sourceId: r.wamid,
      from: r.sender === "advisor" ? "advisor" : "client",
      ts: r.ts,
      text: r.text,
    }));
  }

  /**
   * Newest first. Same definitions as Telegram's picker: `spanDays` is the age
   * of the oldest message kept, `msgCount` counts text messages inside the
   * scoring window. A WhatsApp chat is always a one-to-one with a person —
   * Coexistence carries no groups, and there are no bots in this sense.
   */
  listChats(limit: number, now = Date.now(), windowDays = WANTED_DAYS): BridgeChat[] {
    const rows = this.#db
      .prepare(
        `SELECT c.chat AS chat, c.profile_name AS profile, k.name AS contact,
                MIN(m.ts) AS first, MAX(m.ts) AS last,
                SUM(CASE WHEN m.ts >= $cutoff THEN 1 ELSE 0 END) AS recent
           FROM chats c
           LEFT JOIN messages m ON m.chat = c.chat
           LEFT JOIN contacts k ON k.digits = c.chat
          GROUP BY c.chat
          ORDER BY last DESC
          LIMIT $limit`,
      )
      .all({ cutoff: now - windowDays * DAY, limit }) as Array<{
      chat: string;
      profile: string | null;
      contact: string | null;
      first: number | null;
      last: number | null;
      recent: number | null;
    }>;

    return rows.map((r) => ({
      sourceId: r.chat,
      // The advisor's own name for them first — "as their phone shows it" —
      // then the client's self-chosen profile name, then the number.
      name: r.contact ?? r.profile ?? `+${r.chat}`,
      handle: `+${r.chat}`,
      isGroup: false,
      isBot: false,
      lastTs: r.last ?? 0,
      msgCount: r.recent ?? 0,
      spanDays: r.first === null ? 0 : Math.floor((now - r.first) / DAY),
    }));
  }

  close(): void {
    this.#db.close();
  }
}
