/**
 * The seam between "where messages come from" and "what ChadBuddy stores".
 *
 * The app measures relationships, not protocols. Nothing downstream of this
 * file — not the Convex schema, not the Hermes pass, not the dashboard — has
 * any business knowing whether a message arrived over WhatsApp or Telegram.
 * So each platform gets an adapter, and every adapter produces exactly these
 * shapes. Adding a third source should mean writing one file, not editing ten.
 *
 * This boundary is the reason a mid-project platform switch cost a directory
 * rather than a rewrite.
 *
 * Deliberately NOT here:
 *   · externalId — the "A-042" citation key. Minted by Convex inside the
 *     ingest transaction, because it has to be unique and monotonic per
 *     client, and an adapter has no way to guarantee either.
 *   · Any notion of who is a "client". Adapters report chats; the advisor
 *     decides which of them matter.
 */

export type Platform = "whatsapp" | "telegram";

/** Matches SeedMessage.from in data/types.ts — the dashboard's only distinction. */
export type Sender = "advisor" | "client";

export interface BridgeVoice {
  /** The platform's own message id, for dedupe. */
  sourceId: string;
  ts: number;
  durationSec: number;
  mime: string;
  bytes: Uint8Array;
}

export interface BridgeMessage {
  /**
   * The source platform's own id, stable across restarts and re-syncs.
   * Convex dedupes on (chat, sourceId), so re-reading history is idempotent
   * rather than duplicating a thread.
   */
  sourceId: string;
  from: Sender;
  /** Epoch ms. Every platform reports something else; adapters normalise here. */
  ts: number;
  /**
   * Plain text only, and never a placeholder.
   *
   * Stickers, calls, deleted messages and media without a caption are dropped
   * by the adapter rather than represented as "[image]". The ledger's verbatim
   * gate matches quotes against message text, and a synthetic string is a
   * quote surface that no human ever wrote.
   */
  text: string;
}

/**
 * A voice call, as the platform reported it.
 *
 * Telegram writes calls into the chat history as service messages — which is
 * what makes call tracking possible on an iPhone at all: the phone's own call
 * log is sealed, but the Telegram socket the bridge already holds sees every
 * Telegram call, ended or missed, on any device.
 */
export interface BridgeCall {
  outgoing: boolean;
  missed: boolean;
  durationSec: number;
  ts: number;
}

export interface BridgeChat {
  /** Platform-native chat id: a WhatsApp jid, a Telegram peer id. */
  sourceId: string;
  /** Display name, as the advisor's own phone would show it. */
  name: string;
  /** Handle shown in the UI — masked number, @username, whatever the platform gives. */
  handle: string;
  /** Group chats are offered but not tracked by default: a group is not a client. */
  isGroup: boolean;
  /**
   * Bots and platform service accounts.
   *
   * Not cosmetic. Profiling a real account, three of five DMs were bots —
   * BotFather, a service notifier, and Telegram itself — and the busiest of
   * them looked like an excellent client by message count alone. A bot is not
   * a relationship, and anything that scores relationships has to know that.
   * Surfaced rather than hidden, so the advisor can see what was excluded.
   */
  isBot: boolean;
  lastTs: number;
  msgCount: number;
  /**
   * Age in days of the chat's oldest message.
   *
   * The dashboard scores *change* — a 30-day recent window against a 90-day
   * baseline — so a chat that started three weeks ago cannot be scored, however
   * busy it is. Span is a first-class property of a chat for that reason.
   */
  spanDays: number;
}

/**
 * A way to reach a person in an app, built by the adapter that knows the app.
 *
 * The page renders these as buttons and fills `{text}`; it never learns a URL
 * format or which platform a client is on. That is what lets "Open in
 * WhatsApp" and "Open in Telegram" sit side by side without a platform check
 * anywhere in src/.
 */
export interface ContactLink {
  /** The button's name for the app: "WhatsApp", "Telegram". */
  app: string;
  /**
   * draft — the chat, with `{text}` already typed in, for the advisor to send;
   * call  — the app's call screen for this person;
   * chat  — just the chat, e.g. to watch a sent message land.
   */
  kind: "draft" | "call" | "chat";
  /** Opens the installed app; handed to the running copy if there is one. */
  protocol?: string;
  /** Opens through the browser, for when the app is not installed. */
  https?: string;
  /**
   * The app's own web client on this chat, for the desktop shell to open in
   * ONE reused window when the app is not installed — instead of a new
   * browser tab per click. Optional: only apps whose web client can open a
   * chat with a draft by URL have one.
   */
  web?: string;
}

/** What is known about a person, for building links in any app. */
export interface Contact {
  /** Digits only, international, no +. */
  phone?: string;
  /** Without the @. */
  username?: string;
  /** This platform's own chat id — present only when asking a chat's own platform. */
  ownId?: string;
}

/**
 * What every platform adapter implements.
 *
 * `history` is the one place the platforms genuinely differ in capability, and
 * the signature admits it: it takes a floor, not a promise. Telegram stores
 * history server-side and can page back arbitrarily far, so it returns
 * everything after `sinceTs`. WhatsApp returns whatever the initial sync
 * happened to deliver, which is not guaranteed to reach that floor. Callers
 * must treat the result as best-effort and check the span they actually got.
 */
export interface Source {
  readonly platform: Platform;
  /**
   * How long after the client's last message this platform lets the bridge
   * send, if it limits it at all. WhatsApp's Cloud API: 24h (error 131047
   * past it). Telegram: no limit, so undefined. Published with each chat so
   * the page can disable Send before the platform refuses it.
   */
  readonly replyWindowMs?: number;

  /** Resolve credentials and open the connection. Throws if auth is needed. */
  connect(): Promise<void>;

  /** Recent conversations, newest first, for the advisor's chat picker. */
  listChats(limit: number): Promise<BridgeChat[]>;

  /** Best-effort history for one chat, oldest first, at or after `sinceTs`. */
  history(chatId: string, sinceTs: number): Promise<BridgeMessage[]>;

  /** Live arrivals. Called once; the adapter owns the subscription. */
  onMessage(cb: (chatId: string, message: BridgeMessage) => void): void;

  /** Deliver a file with an optional caption. Optional per platform. */
  sendFile?(chatId: string, file: { name: string; bytes: Uint8Array; caption: string }): Promise<void>;

  /**
   * The phone ringing, live. ringing=false means whatever was ringing has
   * stopped — Telegram's end event does not say which call, and one at a
   * time is all a phone does anyway.
   */
  onRinging?(cb: (evt: { sourceId: string; ringing: boolean }) => void): void;

  /**
   * Voice notes, as they arrive. Optional: a source without audio simply
   * never calls it. Same chatId convention as onMessage.
   */
  onVoice?(cb: (chatId: string, voice: BridgeVoice) => void): void;

  /** Voice calls, as they end. Same chatId convention as onMessage. */
  onCall(cb: (chatId: string, call: BridgeCall) => void): void;

  /**
   * History for a chat grew after the fact. Optional: Telegram serves history
   * on request and never needs it.
   *
   * A platform that receives history by push — WhatsApp's onboarding sync
   * arrives in chunks, out of order, possibly hours after a chat was promoted —
   * has no other way to say "history() would now return more than it did".
   * The bridge answers by re-running its idempotent backfill for that chat if
   * it is tracked. It is deliberately not delivered through onMessage: that
   * path auto-promotes unknown senders, and months of history would promote an
   * address book.
   */
  onHistory?(cb: (chatId: string) => void): void;

  /**
   * Send a message as the account holder.
   *
   * The only write in this interface, and the only thing here with
   * consequences outside the machine. Everything else can be re-run; this
   * cannot be un-sent. The bridge is the sole holder of the socket, so this is
   * the one path from an approved draft to a real conversation.
   *
   * May return the platform's id for the sent message, when delivery is
   * confirmed later and can still fail (see onSendFailed).
   */
  sendMessage(chatId: string, text: string): Promise<string | void>;

  /**
   * A send that was accepted and then failed to deliver, by the id
   * sendMessage returned. Optional: a platform that fails only synchronously
   * never calls it. `reason` is written for the advisor.
   */
  onSendFailed?(cb: (platformMessageId: string, reason: string) => void): void;

  /** Links into this platform's app for a person. Optional; none means no buttons. */
  contactLinks?(contact: Contact): ContactLink[];

  close(): Promise<void>;
}

/** ChadBuddy compares a 30-day recent window against a 90-day baseline. */
export const WANTED_DAYS = 120;
export const DAY = 86_400_000;
