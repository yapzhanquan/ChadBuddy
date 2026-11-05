/**
 * The receiver over real HTTP on a loopback port: the order of checks, the
 * status codes Meta acts on, and routing by number.
 *
 *   bun test bridge/whatsapp
 */

import { createHmac } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";

import { WEBHOOK_PATH } from "./config.ts";
import { PHONE_ID, incoming, otherNumber } from "./fixtures.ts";
import { createReceiver, type WebhookReceiver } from "./server.ts";
import type { WaEvent } from "./webhook.ts";

const SECRET = "test-app-secret";
let receiver: WebhookReceiver | null = null;

afterEach(() => {
  receiver?.stop();
  receiver = null;
});

function start(handle: (events: WaEvent[]) => void = () => {}) {
  receiver = createReceiver({ port: 0, appSecret: SECRET, verifyToken: "verify-me" });
  receiver.register(PHONE_ID, handle);
  return `http://127.0.0.1:${receiver.port}${WEBHOOK_PATH}`;
}

const post = (url: string, payload: unknown, signature?: string) => {
  const body = JSON.stringify(payload);
  const sig = signature ?? `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  return fetch(url, { method: "POST", headers: { "x-hub-signature-256": sig }, body });
};

describe("receiver", () => {
  test("refuses to exist without an app secret", () => {
    expect(() => createReceiver({ port: 0, appSecret: "", verifyToken: "v" })).toThrow("WHATSAPP_APP_SECRET");
  });

  test("handshake: 200 + challenge for the right token, 403 otherwise", async () => {
    const url = start();
    const ok = await fetch(`${url}?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=99`);
    expect([ok.status, await ok.text()]).toEqual([200, "99"]);
    expect((await fetch(`${url}?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=99`)).status).toBe(403);
  });

  test("a bad signature is 401 and reaches no handler", async () => {
    let calls = 0;
    const url = start(() => calls++);
    expect((await post(url, incoming, "sha256=deadbeef")).status).toBe(401);
    expect(calls).toBe(0);
  });

  test("a signed payload is handed to its number before the 200", async () => {
    const got: WaEvent[] = [];
    const url = start((e) => got.push(...e));
    const res = await post(url, incoming);
    expect(res.status).toBe(200);
    expect(got.filter((e) => e.kind === "message")).toHaveLength(2);
  });

  test("a handler that cannot keep the events makes it a 500, so Meta redelivers", async () => {
    const url = start(() => {
      throw new Error("disk full");
    });
    expect((await post(url, incoming)).status).toBe(500);
  });

  test("another number's webhook is acknowledged but not delivered", async () => {
    let calls = 0;
    const url = start(() => calls++);
    expect((await post(url, otherNumber)).status).toBe(200);
    expect(calls).toBe(0);
  });

  test("other paths and methods are refused", async () => {
    const url = start();
    expect((await fetch(url.replace(WEBHOOK_PATH, "/"))).status).toBe(404);
    expect((await fetch(url, { method: "PUT" })).status).toBe(405);
  });

  test("the last unregister stops the server", async () => {
    receiver = createReceiver({ port: 0, appSecret: SECRET, verifyToken: "v" });
    const off = receiver.register(PHONE_ID, () => {});
    expect(receiver.port).not.toBeNull();
    off();
    expect(receiver.port).toBeNull();
  });
});
