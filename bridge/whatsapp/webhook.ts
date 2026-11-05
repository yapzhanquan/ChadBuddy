/**
 * WhatsApp Cloud API webhooks: the handshake, the signature, and the payload.
 *
 * Pure functions, no I/O, so every rule here is tested against fixtures with
 * no network. Ported from the reference integration in the aesthetic clinic
 * project, with three deliberate differences that come from what ChadBuddy is
 * (a reader of the advisor's own account, not a bot):
 *
 *   · The signature is never optional. A missing app secret disables
 *     WhatsApp; it does not downgrade to unverified.
 *   · Button and interactive replies are dropped. Their text is a label the
 *     business wrote, not the client's words, and the verbatim gate would
 *     accept it as a quote no client typed.
 *   · Everything parses to platform-neutral events keyed by phone_number_id,
 *     so one callback URL can serve many numbers later.
 *
 * Shapes follow Meta's webhook reference (messages, smb_message_echoes,
 * smb_app_state_sync, history), read 2026-11-05. See docs/WHATSAPP.md.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import type { BridgeMessage } from "../types.ts";

/** Meta's GET handshake. The challenge to echo back, or null for a 403. */
export function verifySubscription(params: URLSearchParams, verifyToken: string): string | null {
  if (verifyToken === "") return null;
  const ok = params.get("hub.mode") === "subscribe" && params.get("hub.verify_token") === verifyToken;
  return ok ? params.get("hub.challenge") : null;
}

/**
 * `X-Hub-Signature-256: sha256=<hex>` — HMAC-SHA256 of the raw body, keyed with
 * the app secret. Computed over the bytes exactly as received: re-serialised
 * JSON would differ in whitespace and key order, and fail.
 */
export function verifySignature(raw: Uint8Array | string, header: string | null | undefined, appSecret: string): boolean {
  if (appSecret === "" || !header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Digits only. Meta writes the same number with and without +, spaces, dashes. */
export const digits = (s: string): string => s.replace(/\D/g, "");

/** Meta sends seconds, as a string or a number. */
const ms = (ts: unknown): number => Number(ts) * 1000;

/** Every event the adapter acts on. Anything else in a payload is ignored. */
export type WaEvent =
  /** A client's message: text, or a caption on media. */
  | { kind: "message"; phoneNumberId: string; chatId: string; profileName: string | null; message: BridgeMessage }
  /** The advisor typing in the WhatsApp Business app (Coexistence echo). */
  | { kind: "echo"; phoneNumberId: string; chatId: string; message: BridgeMessage }
  /** A client's voice note. The bytes are fetched separately; the URL expires in five minutes. */
  | { kind: "voice"; phoneNumberId: string; chatId: string; sourceId: string; ts: number; mediaId: string; mime: string }
  /** A contact from the advisor's phone. `name` is null on remove. */
  | { kind: "contact"; phoneNumberId: string; contactDigits: string; name: string | null }
  /** One chunk of the onboarding history sync, for one thread. */
  | {
      kind: "history";
      phoneNumberId: string;
      chatId: string;
      phase: number;
      chunkOrder: number;
      progress: number;
      messages: BridgeMessage[];
    }
  /** The advisor declined to share history (error 2593109). Live messages still work. */
  | { kind: "history-declined"; phoneNumberId: string; detail: string }
  /** Delivery status of a message the API sent. Never ingested; used to correct the outbox. */
  | {
      kind: "status";
      phoneNumberId: string;
      messageId: string;
      recipient: string;
      status: string;
      errorCode: number | null;
      error: string | null;
    }
  /** Account lifecycle (disconnects, offboarding). The event name, as Meta gives it. */
  | { kind: "account"; phoneNumberId: string; event: string };

/* Only the fields read. Everything is optional because a payload is untrusted
   input until it has been looked at, signature or not. */
interface RawMedia {
  id?: string;
  caption?: string;
  mime_type?: string;
  voice?: boolean;
}
interface RawMessage {
  id?: string;
  from?: string;
  to?: string;
  timestamp?: string | number;
  type?: string;
  text?: { body?: string };
  image?: RawMedia;
  video?: RawMedia;
  document?: RawMedia;
  audio?: RawMedia;
}
interface RawError {
  code?: number;
  title?: string;
  message?: string;
}
interface RawValue {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
  messages?: RawMessage[];
  message_echoes?: RawMessage[];
  statuses?: Array<{ id?: string; recipient_id?: string; status?: string; errors?: RawError[] }>;
  state_sync?: Array<{
    type?: string;
    action?: string;
    contact?: { full_name?: string; first_name?: string; phone_number?: string };
  }>;
  history?: Array<{
    metadata?: { phase?: number; chunk_order?: number; progress?: number };
    threads?: Array<{ id?: string; messages?: RawMessage[] }>;
    errors?: RawError[];
  }>;
  event?: string;
}
interface RawBody {
  object?: string;
  entry?: Array<{ id?: string; changes?: Array<{ field?: string; value?: RawValue }> }>;
}

/** Declined history sharing, per Meta's history reference. */
export const HISTORY_DECLINED = 2_593_109;

/**
 * Text only, and never a placeholder: a text body, or the caption on an image,
 * video or document. Everything else — stickers, reactions, locations, button
 * and list replies, history's media_placeholder, edits, revokes, unsupported —
 * returns null and is dropped, because a synthetic string would be a quote
 * surface no human wrote.
 */
export function textOf(m: RawMessage): string | null {
  const raw =
    m.type === "text"
      ? m.text?.body
      : m.type === "image" || m.type === "video" || m.type === "document"
        ? m[m.type]?.caption
        : undefined;
  const text = typeof raw === "string" ? raw.trim() : "";
  return text === "" ? null : text;
}

const toMessage = (m: RawMessage, from: BridgeMessage["from"]): BridgeMessage | null => {
  const text = textOf(m);
  if (text === null || !m.id || m.timestamp === undefined) return null;
  return { sourceId: m.id, from, ts: ms(m.timestamp), text };
};

export function parseWebhook(body: unknown): WaEvent[] {
  const out: WaEvent[] = [];
  const b = body as RawBody | null;
  if (!b || typeof b !== "object" || !Array.isArray(b.entry)) return out;

  for (const entry of b.entry) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      if (!value) continue;
      // Account lifecycle is per business account and may name no number; ""
      // means "every number". Everything else must say which number it is for.
      const phoneNumberId = value.metadata?.phone_number_id ?? "";
      if (!phoneNumberId && change.field !== "account_update") continue;
      const business = digits(value.metadata?.display_phone_number ?? "");

      switch (change.field) {
        case "messages": {
          const names = new Map((value.contacts ?? []).map((c) => [digits(c.wa_id ?? ""), c.profile?.name ?? null]));
          for (const m of value.messages ?? []) {
            const chatId = digits(m.from ?? "");
            if (!chatId) continue;
            if (m.type === "audio" && m.audio?.voice === true && m.audio.id && m.id) {
              out.push({
                kind: "voice",
                phoneNumberId,
                chatId,
                sourceId: m.id,
                ts: ms(m.timestamp),
                mediaId: m.audio.id,
                mime: m.audio.mime_type ?? "audio/ogg",
              });
              continue;
            }
            const message = toMessage(m, "client");
            if (message) out.push({ kind: "message", phoneNumberId, chatId, profileName: names.get(chatId) ?? null, message });
          }
          for (const s of value.statuses ?? []) {
            if (!s.id || !s.status) continue;
            const err = s.errors?.[0];
            out.push({
              kind: "status",
              phoneNumberId,
              messageId: s.id,
              recipient: digits(s.recipient_id ?? ""),
              status: s.status,
              errorCode: typeof err?.code === "number" ? err.code : null,
              error: err ? (err.message ?? err.title ?? "unknown error") : null,
            });
          }
          break;
        }

        case "smb_message_echoes": {
          for (const m of value.message_echoes ?? []) {
            const chatId = digits(m.to ?? "");
            const message = chatId ? toMessage(m, "advisor") : null;
            if (message) out.push({ kind: "echo", phoneNumberId, chatId, message });
          }
          break;
        }

        case "smb_app_state_sync": {
          for (const s of value.state_sync ?? []) {
            if (s.type !== "contact") continue;
            const contactDigits = digits(s.contact?.phone_number ?? "");
            if (!contactDigits) continue;
            const name = s.action === "remove" ? null : (s.contact?.full_name ?? s.contact?.first_name ?? null);
            out.push({ kind: "contact", phoneNumberId, contactDigits, name });
          }
          break;
        }

        case "history": {
          for (const chunk of value.history ?? []) {
            const declined = chunk.errors?.find((e) => e.code === HISTORY_DECLINED);
            if (declined) {
              out.push({
                kind: "history-declined",
                phoneNumberId,
                detail: declined.message ?? declined.title ?? "history sharing declined",
              });
              continue;
            }
            for (const thread of chunk.threads ?? []) {
              const chatId = digits(thread.id ?? "");
              if (!chatId) continue;
              const messages: BridgeMessage[] = [];
              for (const m of thread.messages ?? []) {
                // The business's own messages carry its number in `from`.
                const from = business !== "" && digits(m.from ?? "") === business ? "advisor" : "client";
                const message = toMessage(m, from);
                if (message) messages.push(message);
              }
              out.push({
                kind: "history",
                phoneNumberId,
                chatId,
                phase: chunk.metadata?.phase ?? 0,
                chunkOrder: chunk.metadata?.chunk_order ?? 0,
                progress: chunk.metadata?.progress ?? 0,
                messages,
              });
            }
          }
          break;
        }

        case "account_update": {
          if (value.event) out.push({ kind: "account", phoneNumberId, event: value.event });
          break;
        }
      }
    }
  }
  return out;
}
