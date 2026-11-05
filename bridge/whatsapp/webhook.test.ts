/**
 * The webhook is the only door real client conversations come in through, and
 * the signature is the only thing that tells Meta apart from anyone who finds
 * the URL. Both are tested against fixtures; nothing here touches a network.
 *
 *   bun test bridge/whatsapp
 */

import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";

import { CLIENT, PHONE_ID, T0, contacts, echo, failedStatus, historyDeclined, historyEarly, incoming, otherNumber } from "./fixtures.ts";
import { parseWebhook, textOf, verifySignature, verifySubscription, type WaEvent } from "./webhook.ts";

const sign = (body: string, secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const kinds = (events: WaEvent[]) => events.map((e) => e.kind);

describe("subscription handshake", () => {
  const params = (token: string, mode = "subscribe") =>
    new URLSearchParams({ "hub.mode": mode, "hub.verify_token": token, "hub.challenge": "1158201444" });

  test("echoes the challenge only for the right token", () => {
    expect(verifySubscription(params("secret"), "secret")).toBe("1158201444");
    expect(verifySubscription(params("wrong"), "secret")).toBeNull();
  });

  test("refuses a non-subscribe mode, and refuses everything when no token is configured", () => {
    expect(verifySubscription(params("secret", "unsubscribe"), "secret")).toBeNull();
    expect(verifySubscription(params(""), "")).toBeNull();
  });
});

describe("X-Hub-Signature-256", () => {
  const body = JSON.stringify(incoming);

  test("accepts a correct signature over the raw bytes", () => {
    expect(verifySignature(body, sign(body, "app-secret"), "app-secret")).toBe(true);
    expect(verifySignature(new TextEncoder().encode(body), sign(body, "app-secret"), "app-secret")).toBe(true);
  });

  test("rejects a tampered body, a wrong secret, a missing or malformed header", () => {
    expect(verifySignature(body + " ", sign(body, "app-secret"), "app-secret")).toBe(false);
    expect(verifySignature(body, sign(body, "other"), "app-secret")).toBe(false);
    expect(verifySignature(body, undefined, "app-secret")).toBe(false);
    expect(verifySignature(body, null, "app-secret")).toBe(false);
    expect(verifySignature(body, "sha1=abc", "app-secret")).toBe(false);
    expect(verifySignature(body, "sha256=00", "app-secret")).toBe(false);
  });

  test("never verifies when no app secret is configured — unsigned is not a mode", () => {
    expect(verifySignature(body, sign(body, ""), "")).toBe(false);
  });

  test("re-serialised JSON fails: it has to be the bytes as received", () => {
    const pretty = JSON.stringify(incoming, null, 2);
    expect(verifySignature(pretty, sign(body, "app-secret"), "app-secret")).toBe(false);
  });
});

describe("messages", () => {
  const events = parseWebhook(incoming);
  const messages = events.filter((e) => e.kind === "message");

  test("keeps text (trimmed) and media captions, as the client's words", () => {
    expect(messages.map((e) => (e.kind === "message" ? [e.message.sourceId, e.message.text, e.message.from] : []))).toEqual([
      ["wamid.TEXT", "Can we review my bond fund?", "client"],
      ["wamid.CAPTION", "This statement", "client"],
    ]);
  });

  test("normalises the chat id, the profile name and seconds to milliseconds", () => {
    const first = messages[0];
    expect(first?.kind === "message" && first).toMatchObject({
      phoneNumberId: PHONE_ID,
      chatId: CLIENT,
      profileName: "Mei Ling",
      message: { ts: T0 * 1000 },
    });
  });

  test("drops bare media, stickers, reactions, button and list replies, unsupported types", () => {
    const ids = messages.map((e) => (e.kind === "message" ? e.message.sourceId : ""));
    for (const dropped of ["wamid.BAREIMG", "wamid.STICKER", "wamid.REACT", "wamid.BUTTON", "wamid.LIST", "wamid.UNSUP", "wamid.AUDIOFILE"]) {
      expect(ids).not.toContain(dropped);
    }
  });

  test("a voice note becomes a voice event; an audio file does not", () => {
    const voices = events.filter((e) => e.kind === "voice");
    expect(voices).toEqual([
      { kind: "voice", phoneNumberId: PHONE_ID, chatId: CLIENT, sourceId: "wamid.VOICE", ts: (T0 + 67) * 1000, mediaId: "media.VOICE", mime: "audio/ogg; codecs=opus" },
    ]);
  });

  test("textOf never invents text", () => {
    expect(textOf({ type: "image", image: { caption: "   " } })).toBeNull();
    expect(textOf({ type: "text", text: { body: "" } })).toBeNull();
    expect(textOf({ type: "location" })).toBeNull();
  });
});

describe("statuses", () => {
  test("parse as status events with the error code, never as messages", () => {
    expect(parseWebhook(failedStatus)).toEqual([
      { kind: "status", phoneNumberId: PHONE_ID, messageId: "wamid.OUT", recipient: CLIENT, status: "failed", errorCode: 131047, error: "Re-engagement message" },
    ]);
  });
});

describe("Coexistence", () => {
  test("an echo is the advisor's message, filed under the client it went TO", () => {
    expect(parseWebhook(echo)).toEqual([
      { kind: "echo", phoneNumberId: PHONE_ID, chatId: CLIENT, message: { sourceId: "wamid.ECHO", from: "advisor", ts: (T0 + 120) * 1000, text: "Sure, Thursday works" } },
    ]);
  });

  test("contact sync gives names; a remove carries none", () => {
    expect(parseWebhook(contacts)).toEqual([
      { kind: "contact", phoneNumberId: PHONE_ID, contactDigits: CLIENT, name: "Mei Ling Tan" },
      { kind: "contact", phoneNumberId: PHONE_ID, contactDigits: "60199999999", name: null },
    ]);
  });

  test("history tells the advisor from the client by the business's own number", () => {
    const [h] = parseWebhook(historyEarly);
    expect(h).toMatchObject({ kind: "history", chatId: CLIENT, phase: 1, chunkOrder: 1, progress: 40 });
    expect(h?.kind === "history" && h.messages.map((m) => [m.sourceId, m.from])).toEqual([
      ["wamid.H1", "advisor"],
      ["wamid.H2", "client"],
    ]);
  });

  test("declined history is reported, not mistaken for an empty thread", () => {
    expect(kinds(parseWebhook(historyDeclined))).toEqual(["history-declined"]);
  });
});

describe("robustness", () => {
  test("anything unrecognisable parses to nothing rather than throwing", () => {
    for (const junk of [null, undefined, 42, "x", {}, { entry: "no" }, { entry: [{ changes: [{ field: "messages" }] }] }]) {
      expect(parseWebhook(junk)).toEqual([]);
    }
  });

  test("events keep the number they were for, so another number's traffic can be refused", () => {
    expect(parseWebhook(otherNumber).map((e) => e.phoneNumberId)).toEqual(["999"]);
  });

  test("account_update with no number applies to every number", () => {
    const body = { entry: [{ changes: [{ field: "account_update", value: { event: "PARTNER_REMOVED" } }] }] };
    expect(parseWebhook(body)).toEqual([{ kind: "account", phoneNumberId: "", event: "PARTNER_REMOVED" }]);
  });
});
