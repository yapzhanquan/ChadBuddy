/**
 * The adapter end to end, with a fake Graph API and an in-memory store: what
 * reaches the bridge, what is kept, what is dropped, what a send does and how
 * it fails. No network, no disk.
 *
 *   bun test bridge/whatsapp
 */

import { describe, expect, test } from "bun:test";

import type { BridgeMessage, BridgeVoice } from "../types.ts";
import { CLIENT, PHONE_ID, T0, contacts, echo, failedStatus, historyDeclined, historyEarly, historyLate, incoming, otherNumber } from "./fixtures.ts";
import { WhatsAppError, WhatsAppSource } from "./source.ts";
import { parseWebhook } from "./webhook.ts";

const TOKEN = "EAAG-test-token-never-logged";
const NOW = (T0 + 3_600) * 1000;

type Call = { url: string; method: string; auth: string | null; body: unknown };

/** A Graph API stand-in. `send` decides what POST /messages answers. */
function fakeGraph(send: () => Response = () => Response.json({ messages: [{ id: "wamid.SENT1" }] })) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? "GET",
      auth: headers.get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    if (url.includes(`/${PHONE_ID}?fields=`)) return Response.json({ display_phone_number: "+1 555-078-3881", verified_name: "Wei Han" });
    if (url.endsWith(`/${PHONE_ID}/messages`)) return send();
    if (url.includes("/media.VOICE?")) return Response.json({ url: "https://lookaside.example/voice", mime_type: "audio/ogg", file_size: 3 });
    if (url === "https://lookaside.example/voice") return new Response(new Uint8Array([1, 2, 3]));
    return new Response("not found", { status: 404 });
  };
  return { calls, fetch };
}

async function connected(send?: () => Response) {
  const graph = fakeGraph(send);
  const source = new WhatsAppSource({
    phoneNumberId: PHONE_ID,
    accessToken: TOKEN,
    apiVersion: "v27.0",
    storePath: ":memory:",
    fetch: graph.fetch,
    now: () => NOW,
  });
  await source.connect();
  const messages: Array<[string, BridgeMessage]> = [];
  const voices: Array<[string, BridgeVoice]> = [];
  const histories: string[] = [];
  return {
    source,
    graph,
    messages,
    voices,
    histories,
    listen() {
      source.onMessage((c, m) => messages.push([c, m]));
      source.onVoice((c, v) => voices.push([c, v]));
      source.onHistory((c) => histories.push(c));
    },
  };
}

const graphError = (code: number, message: string, status = 400) => () =>
  Response.json({ error: { code, message, type: "OAuthException" } }, { status });

describe("connect", () => {
  test("proves the token against the phone number, with the token only in the header", async () => {
    const { graph } = await connected();
    expect(graph.calls).toHaveLength(1);
    expect(graph.calls[0]?.url).toBe(`https://graph.facebook.com/v27.0/${PHONE_ID}?fields=display_phone_number,verified_name`);
    expect(graph.calls[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(graph.calls[0]?.url).not.toContain(TOKEN);
  });

  test("an expired token fails with a plain reason that never contains the token", async () => {
    const source = new WhatsAppSource({
      phoneNumberId: PHONE_ID,
      accessToken: TOKEN,
      apiVersion: "v27.0",
      storePath: ":memory:",
      fetch: async () => Response.json({ error: { code: 190, message: "Error validating access token" } }, { status: 401 }),
    });
    const err = await source.connect().then(() => null, (e: unknown) => e as Error);
    expect(err?.message).toContain("WhatsApp token expired or revoked.");
    expect(err?.message).not.toContain(TOKEN);
  });
});

describe("receiving", () => {
  test("client text and captions reach the bridge; everything else does not", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(incoming));
    expect(s.messages.map(([c, m]) => [c, m.sourceId, m.from])).toEqual([
      [CLIENT, "wamid.TEXT", "client"],
      [CLIENT, "wamid.CAPTION", "client"],
    ]);
  });

  test("events that arrive before handlers exist are kept and replayed, not lost", async () => {
    const s = await connected();
    s.source.receive(parseWebhook(incoming));
    expect(s.messages).toHaveLength(0);
    s.listen();
    expect(s.messages.map(([, m]) => m.sourceId)).toEqual(["wamid.TEXT", "wamid.CAPTION"]);
  });

  test("a redelivered webhook produces nothing the second time", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(incoming));
    s.source.receive(parseWebhook(incoming));
    s.source.receive(parseWebhook(echo));
    s.source.receive(parseWebhook(echo));
    expect(s.messages.map(([, m]) => m.sourceId)).toEqual(["wamid.TEXT", "wamid.CAPTION", "wamid.ECHO"]);
  });

  test("an echo is the advisor speaking, in the client's thread", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(echo));
    expect(s.messages).toEqual([[CLIENT, { sourceId: "wamid.ECHO", from: "advisor", ts: (T0 + 120) * 1000, text: "Sure, Thursday works" }]]);
  });

  test("delivery statuses are never ingested", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(failedStatus));
    expect(s.messages).toHaveLength(0);
  });

  test("another number's traffic is ignored", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(otherNumber));
    expect(s.messages).toHaveLength(0);
    expect(await s.source.listChats(10)).toHaveLength(0);
  });

  test("a voice note is downloaded once and handed over, however often it is delivered", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(incoming));
    s.source.receive(parseWebhook(incoming));
    await Bun.sleep(5);
    expect(s.voices).toHaveLength(1);
    expect(s.voices[0]?.[1]).toMatchObject({ sourceId: "wamid.VOICE", mime: "audio/ogg", bytes: new Uint8Array([1, 2, 3]) });
    expect(s.graph.calls.filter((c) => c.url.includes("media.VOICE"))).toHaveLength(1);
  });

  test("onCall exists and never fires: the Cloud API reports no calls", async () => {
    const s = await connected();
    let fired = false;
    s.source.onCall(() => (fired = true));
    s.source.receive(parseWebhook(incoming));
    expect(fired).toBe(false);
  });
});

describe("history", () => {
  test("out-of-order chunks come back oldest first, media placeholders dropped", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(historyLate));
    s.source.receive(parseWebhook(historyEarly));
    const all = await s.source.history(CLIENT, 0);
    expect(all.map((m) => [m.sourceId, m.from])).toEqual([
      ["wamid.H1", "advisor"],
      ["wamid.H2", "client"],
      ["wamid.H3", "client"],
      ["wamid.H4", "advisor"],
    ]);
  });

  test("history signals the bridge, does not go through onMessage, and a repeat chunk is silent", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(historyEarly));
    s.source.receive(parseWebhook(historyEarly));
    expect(s.histories).toEqual([CLIENT]);
    expect(s.messages).toHaveLength(0);
  });

  test("history respects the floor it is given", async () => {
    const s = await connected();
    s.source.receive(parseWebhook(historyEarly));
    s.source.receive(parseWebhook(historyLate));
    const recent = await s.source.history(CLIENT, (T0 - 10 * 86_400) * 1000);
    expect(recent.map((m) => m.sourceId)).toEqual(["wamid.H3", "wamid.H4"]);
  });

  test("declined history leaves live messages working", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(historyDeclined));
    s.source.receive(parseWebhook(incoming));
    expect(s.messages).toHaveLength(2);
  });
});

describe("the picker", () => {
  test("names come from the advisor's contacts first, then the client's profile, then the number", async () => {
    const s = await connected();
    s.source.receive(parseWebhook(incoming));
    expect((await s.source.listChats(10))[0]?.name).toBe("Mei Ling");
    s.source.receive(parseWebhook(contacts));
    expect((await s.source.listChats(10))[0]?.name).toBe("Mei Ling Tan");
  });

  test("span and density use the same definitions as Telegram; never a group, never a bot", async () => {
    const s = await connected();
    s.source.receive(parseWebhook(historyEarly));
    s.source.receive(parseWebhook(incoming));
    expect(await s.source.listChats(10)).toEqual([
      {
        sourceId: CLIENT,
        name: "Mei Ling",
        handle: `+${CLIENT}`,
        isGroup: false,
        isBot: false,
        lastTs: (T0 + 60) * 1000,
        msgCount: 4,
        spanDays: 60,
      },
    ]);
  });
});

/** A status webhook for something the API sent. */
const status = (id: string, state: string, code?: number) => ({
  object: "whatsapp_business_account",
  entry: [
    {
      id: "w",
      changes: [
        {
          field: "messages",
          value: {
            metadata: { display_phone_number: "15550783881", phone_number_id: PHONE_ID },
            statuses: [
              {
                id,
                status: state,
                timestamp: String(T0),
                recipient_id: CLIENT,
                ...(code === undefined ? {} : { errors: [{ code, title: "x", message: "x" }] }),
              },
            ],
          },
        },
      ],
    },
  ],
});

describe("sending", () => {
  test("posts a text to +<digits>, returns the wamid, and enters the thread only once WhatsApp says sent", async () => {
    const s = await connected();
    s.listen();
    const wamid = await s.source.sendMessage(CLIENT, "  Thursday 4pm works  ");
    expect(wamid).toBe("wamid.SENT1");
    const post = s.graph.calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: `+${CLIENT}`,
      type: "text",
      text: { preview_url: false, body: "Thursday 4pm works" },
    });
    expect(s.messages).toHaveLength(0);

    s.source.receive(parseWebhook(status("wamid.SENT1", "sent")));
    s.source.receive(parseWebhook(status("wamid.SENT1", "delivered")));
    expect(s.messages).toEqual([[CLIENT, { sourceId: "wamid.SENT1", from: "advisor", ts: NOW, text: "Thursday 4pm works" }]]);
    expect((await s.source.history(CLIENT, 0)).map((m) => m.sourceId)).toEqual(["wamid.SENT1"]);
  });

  test("accepted then failed: the outbox is told why, and the message never enters the thread", async () => {
    const s = await connected();
    s.listen();
    const failures: Array<[string, string]> = [];
    s.source.onSendFailed((id, reason) => failures.push([id, reason]));
    await s.source.sendMessage(CLIENT, "Checking in");
    s.source.receive(parseWebhook(status("wamid.SENT1", "failed", 131047)));
    s.source.receive(parseWebhook(status("wamid.SENT1", "failed", 131047)));
    expect(failures).toEqual([["wamid.SENT1", "Outside WhatsApp's 24h window, so reply from the app or use a template."]]);
    expect(s.messages).toHaveLength(0);
    expect(await s.source.history(CLIENT, 0)).toHaveLength(0);
  });

  test("a status that beats the send's own response back is still honoured", async () => {
    const s = await connected();
    s.listen();
    s.source.receive(parseWebhook(status("wamid.SENT1", "sent")));
    await s.source.sendMessage(CLIENT, "Fast network");
    expect(s.messages.map(([, m]) => m.sourceId)).toEqual(["wamid.SENT1"]);
  });

  test("an early failure status makes the send itself throw, with the reason", async () => {
    const s = await connected();
    s.source.receive(parseWebhook(status("wamid.SENT1", "failed", 131026)));
    await expect(s.source.sendMessage(CLIENT, "hi")).rejects.toThrow("Not a WhatsApp number");
  });

  test("statuses for messages this source never sent change nothing", async () => {
    const s = await connected();
    s.listen();
    const failures: string[] = [];
    s.source.onSendFailed((id) => failures.push(id));
    s.source.receive(parseWebhook(status("wamid.FROMAPP", "failed", 131000)));
    s.source.receive(parseWebhook(status("wamid.FROMAPP2", "read")));
    expect(failures).toHaveLength(0);
    expect(s.messages).toHaveLength(0);
  });

  test("outside the 24h window: a clear reason, one attempt, nothing stored", async () => {
    const s = await connected(graphError(131047, "Re-engagement message"));
    s.listen();
    const err = await s.source.sendMessage(CLIENT, "Checking in").then(() => null, (e: unknown) => e as WhatsAppError);
    expect(err).toBeInstanceOf(WhatsAppError);
    expect(err?.message).toBe("Outside WhatsApp's 24h window, so reply from the app or use a template.");
    expect(err?.code).toBe(131047);
    expect(s.graph.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(s.messages).toHaveLength(0);
    expect(await s.source.history(CLIENT, 0)).toHaveLength(0);
  });

  test("an expired token says so and is flagged as an auth failure", async () => {
    const s = await connected(graphError(190, "Error validating access token", 401));
    const err = await s.source.sendMessage(CLIENT, "hi").then(() => null, (e: unknown) => e as WhatsAppError);
    expect(err?.authFailed).toBe(true);
    expect(err?.message).not.toContain(TOKEN);
  });

  test("rate limits are reported, not retried", async () => {
    const s = await connected(graphError(131056, "Pair rate limit hit"));
    const err = await s.source.sendMessage(CLIENT, "hi").then(() => null, (e: unknown) => e as WhatsAppError);
    expect(err?.message).toBe("WhatsApp rate limit. Try again in a minute.");
    expect(s.graph.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  test("an unknown error keeps Meta's own words and code", async () => {
    const s = await connected(graphError(131000, "Something went wrong"));
    const err = await s.source.sendMessage(CLIENT, "hi").then(() => null, (e: unknown) => e as WhatsAppError);
    expect(err?.message).toBe("WhatsApp send failed (code 131000): Something went wrong");
  });

  test("an empty message is refused before anything is sent", async () => {
    const s = await connected();
    await expect(s.source.sendMessage(CLIENT, "   ")).rejects.toThrow("empty");
    expect(s.graph.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });
});

describe("contact links", () => {
  test("a phone number gets a WhatsApp draft link: the app first, then its web client, the browser as fallback", async () => {
    const s = await connected();
    expect(s.source.contactLinks({ phone: CLIENT })).toEqual([
      {
        app: "WhatsApp",
        kind: "draft",
        protocol: `whatsapp://send?phone=${CLIENT}&text={text}`,
        https: `https://wa.me/${CLIENT}?text={text}`,
        web: `https://web.whatsapp.com/send?phone=${CLIENT}&text={text}`,
      },
    ]);
  });

  test("no phone, or something that is not one, gets no link", async () => {
    const s = await connected();
    expect(s.source.contactLinks({ username: "someone" })).toEqual([]);
    expect(s.source.contactLinks({ phone: "12" })).toEqual([]);
    expect(s.source.contactLinks({ phone: "6012&x=1" })).toEqual([]);
  });
});
