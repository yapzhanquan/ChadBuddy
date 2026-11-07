/**
 * WhatsApp, behind the Source interface — official Cloud API only.
 *
 * Everything WhatsApp-specific stops at this directory. No Baileys, no
 * whatsapp-web.js, no WhatsApp Web session of any kind: the telegram adapter
 * records that an unofficial route already cost this project a WhatsApp
 * account, and the Cloud API is the only route that cannot.
 *
 * The shape differs from Telegram in one way that matters. Telegram holds a
 * socket and can be asked for chats and history whenever. WhatsApp pushes
 * webhooks and answers no such questions, so this adapter keeps everything it
 * receives in a local store (store.ts) and answers listChats and history from
 * there. Events arrive through `receive`, which the webhook receiver calls
 * after it has checked the signature.
 *
 * One instance per phone_number_id. Today that is one number; it is also the
 * seam multi-advisor support would widen (docs/WHATSAPP.md §8).
 */

import {
  type BridgeCall,
  type BridgeChat,
  type BridgeMessage,
  type BridgeVoice,
  type Contact,
  type ContactLink,
  type Source,
} from "../types.ts";
import { Graph, WhatsAppError, reasonFor, type Fetch } from "./graph.ts";
import { WaStore } from "./store.ts";
import type { WaEvent } from "./webhook.ts";

/** Where events come from. The real one is the HTTP receiver; tests feed events directly. */
export interface Receiver {
  /** Start delivering this number's events to `handle`. Returns the unregister function. */
  register(phoneNumberId: string, handle: (events: WaEvent[]) => void): () => void;
}

export interface WhatsAppConfig {
  phoneNumberId: string;
  accessToken: string;
  apiVersion: string;
  /** Defaults to .wa/<phoneNumberId>/store.sqlite. ":memory:" in tests. */
  storePath?: string;
  fetch?: Fetch;
  receiver?: Receiver;
  /** Defaults to Date.now; injected so tests are deterministic. */
  now?: () => number;
}

/**
 * WhatsApp's click-to-chat draft link — pure, no connection needed, so a
 * Telegram client with a phone number gets "Open in WhatsApp" too.
 */
export function whatsappDraftLinks(contact: Contact): ContactLink[] {
  const phone = contact.phone ?? "";
  if (!/^\d{7,15}$/.test(phone)) return [];
  return [
    {
      app: "WhatsApp",
      kind: "draft",
      protocol: `whatsapp://send?phone=${phone}&text={text}`,
      https: `https://wa.me/${phone}?text={text}`,
      // WhatsApp Web's own click-to-chat route: no wa.me landing page in
      // between, and the shell can keep reusing one window for it.
      web: `https://web.whatsapp.com/send?phone=${phone}&text={text}`,
    },
  ];
}

export class WhatsAppSource implements Source {
  readonly platform = "whatsapp" as const;
  /** The Cloud API's customer-service window. Past it, only templates send. */
  readonly replyWindowMs = 24 * 60 * 60 * 1000;

  readonly #graph: Graph;
  readonly #now: () => number;
  #store: WaStore | undefined;
  #unregister: (() => void) | undefined;

  /*
   * Callbacks are registered after connect() — the bridge connects every
   * source before it wires any handlers — but the receiver may already be
   * delivering. Anything that arrives in between waits here and is replayed
   * the moment its handler exists. It is already in the store regardless.
   */
  #onMessage: ((chatId: string, m: BridgeMessage) => void) | undefined;
  #onVoice: ((chatId: string, v: BridgeVoice) => void) | undefined;
  #onHistory: ((chatId: string) => void) | undefined;
  #onSendFailed: ((platformMessageId: string, reason: string) => void) | undefined;
  #waitingFailures: Array<[string, string]> = [];
  #waitingMessages: Array<[string, BridgeMessage]> = [];
  #waitingVoices: Array<[string, BridgeVoice]> = [];
  #waitingHistory = new Set<string>();

  constructor(private readonly cfg: WhatsAppConfig) {
    this.#graph = new Graph({
      phoneNumberId: cfg.phoneNumberId,
      accessToken: cfg.accessToken,
      apiVersion: cfg.apiVersion,
      ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
    });
    this.#now = cfg.now ?? Date.now;
  }

  #need(): WaStore {
    if (!this.#store) throw new Error("WhatsAppSource.connect() has not been called");
    return this.#store;
  }

  /**
   * Prove the token works, open the store, start receiving. A bad token
   * throws here with a plain reason, which the bridge shows as needs-login.
   */
  async connect(): Promise<void> {
    if (this.#store) return;
    try {
      await this.#graph.phoneNumber();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(`WhatsApp number ${this.cfg.phoneNumberId} is not reachable: ${why}`);
    }
    this.#store = new WaStore(this.cfg.storePath ?? `.wa/${this.cfg.phoneNumberId}/store.sqlite`);
    this.#unregister = this.cfg.receiver?.register(this.cfg.phoneNumberId, (events) => this.receive(events));
  }

  /**
   * Take a batch of already-verified webhook events for this number.
   *
   * Store writes happen synchronously, before this returns, so the receiver
   * can answer Meta's 200 knowing every message is kept. Handlers run after.
   * Events for another number are ignored.
   */
  receive(events: WaEvent[]): void {
    const store = this.#need();
    for (const e of events) {
      if (e.phoneNumberId !== this.cfg.phoneNumberId && e.phoneNumberId !== "") continue;
      switch (e.kind) {
        case "message":
          if (e.profileName) store.setProfileName(e.chatId, e.profileName);
          for (const m of store.addMessages(e.chatId, [e.message])) this.#emitMessage(e.chatId, m);
          break;
        case "echo":
          for (const m of store.addMessages(e.chatId, [e.message])) this.#emitMessage(e.chatId, m);
          break;
        case "contact":
          store.setContact(e.contactDigits, e.name);
          break;
        case "history":
          if (store.addMessages(e.chatId, e.messages).length > 0) this.#emitHistory(e.chatId);
          store.setMeta("history-progress", `phase ${e.phase} · ${e.progress}%`);
          break;
        case "history-declined":
          store.setMeta("history-progress", `declined: ${e.detail}`);
          console.warn(`[wa] history not shared by the advisor (${e.detail}) — live messages still arrive`);
          break;
        case "voice":
          // Meta redelivers; a voice note transcribed twice is a bill paid twice.
          if (store.getMeta(`voice:${e.sourceId}`) !== null) break;
          store.setMeta(`voice:${e.sourceId}`, String(e.ts));
          void this.#fetchVoice(e);
          break;
        case "status":
          this.#settle(e.messageId, e.status, e.errorCode, e.error);
          break;
        case "account":
          console.warn(`[wa] account update: ${e.event}`);
          break;
      }
    }
  }

  /**
   * A delivery status for something the API sent. Never a message itself:
   * "sent" (or anything later) moves the send into the thread; "failed"
   * drops it and tells the outbox why. Statuses for sends this source does
   * not know about — the app's own messages, a previous install's — are kept
   * in case the send's response is still on its way, and otherwise ignored.
   */
  #settle(wamid: string, status: string, code: number | null, error: string | null): void {
    const store = this.#need();
    const reason = status === "failed" ? reasonFor(code, error ?? "").reason : null;
    store.noteStatus(wamid, status, reason);
    const pending = store.takePending(wamid);
    if (status === "failed") {
      if (pending) this.#emitFailure(wamid, reason ?? "WhatsApp could not deliver it.");
      return;
    }
    if (pending) for (const m of store.addMessages(pending.chat, [pending.message])) this.#emitMessage(pending.chat, m);
  }

  #emitFailure(wamid: string, reason: string): void {
    if (this.#onSendFailed) this.#onSendFailed(wamid, reason);
    else this.#waitingFailures.push([wamid, reason]);
  }

  async #fetchVoice(e: Extract<WaEvent, { kind: "voice" }>): Promise<void> {
    try {
      const { bytes, mime } = await this.#graph.media(e.mediaId);
      this.#emitVoice(e.chatId, { sourceId: e.sourceId, ts: e.ts, durationSec: 0, mime, bytes });
    } catch (err) {
      console.error("[voice] download failed:", err instanceof Error ? err.message : String(err));
    }
  }

  #emitMessage(chatId: string, m: BridgeMessage): void {
    if (this.#onMessage) this.#onMessage(chatId, m);
    else this.#waitingMessages.push([chatId, m]);
  }

  #emitVoice(chatId: string, v: BridgeVoice): void {
    if (this.#onVoice) this.#onVoice(chatId, v);
    else this.#waitingVoices.push([chatId, v]);
  }

  #emitHistory(chatId: string): void {
    if (this.#onHistory) this.#onHistory(chatId);
    else this.#waitingHistory.add(chatId);
  }

  async listChats(limit: number): Promise<BridgeChat[]> {
    return this.#need().listChats(limit, this.#now());
  }

  /** Whatever has been received, not whatever exists: WhatsApp cannot be asked for more. */
  async history(chatId: string, sinceTs: number): Promise<BridgeMessage[]> {
    return this.#need().history(chatId, sinceTs);
  }

  onMessage(cb: (chatId: string, message: BridgeMessage) => void): void {
    this.#onMessage = cb;
    for (const [chatId, m] of this.#waitingMessages.splice(0)) cb(chatId, m);
  }

  onVoice(cb: (chatId: string, voice: BridgeVoice) => void): void {
    this.#onVoice = cb;
    for (const [chatId, v] of this.#waitingVoices.splice(0)) cb(chatId, v);
  }

  onHistory(cb: (chatId: string) => void): void {
    this.#onHistory = cb;
    for (const chatId of this.#waitingHistory) cb(chatId);
    this.#waitingHistory.clear();
  }

  onSendFailed(cb: (platformMessageId: string, reason: string) => void): void {
    this.#onSendFailed = cb;
    for (const [id, reason] of this.#waitingFailures.splice(0)) cb(id, reason);
  }

  /**
   * WhatsApp's click-to-chat link, with the draft typed in for the advisor to
   * send from the app — the route that works outside the 24h window, because
   * the app's own messages have no window. Any person with a phone number
   * gets one, whichever platform their chat is on.
   */
  contactLinks(contact: Contact): ContactLink[] {
    return whatsappDraftLinks(contact);
  }

  /** The Cloud API reports no calls. Required by the interface, so a no-op. */
  onCall(_cb: (chatId: string, call: BridgeCall) => void): void {}

  /**
   * Send as the advisor's number. Returns the wamid.
   *
   * Accepted is not delivered. The message enters the thread when WhatsApp
   * reports it sent — Coexistence never echoes API sends, so this adapter is
   * the only thing that can put it there — and if WhatsApp reports it failed
   * instead, onSendFailed says why and it never enters the thread at all.
   * A refusal at send time throws a WhatsAppError with the advisor-facing
   * reason; there is exactly one attempt either way.
   */
  async sendMessage(chatId: string, text: string): Promise<string> {
    const trimmed = text.trim();
    if (trimmed === "") throw new Error("Refusing to send an empty message.");
    const store = this.#need();
    const wamid = await this.#graph.sendText(chatId, trimmed);
    store.addPending(wamid, chatId, this.#now(), trimmed);

    // The status webhook can beat this response back. If it already did, act on it now.
    const early = store.statusOf(wamid);
    if (early?.status === "failed") {
      store.takePending(wamid);
      throw new WhatsAppError(null, early.reason ?? "WhatsApp could not deliver it.");
    }
    if (early) this.#settle(wamid, early.status, null, null);
    return wamid;
  }

  async close(): Promise<void> {
    this.#unregister?.();
    this.#unregister = undefined;
    this.#store?.close();
    this.#store = undefined;
  }
}

export { WhatsAppError };
