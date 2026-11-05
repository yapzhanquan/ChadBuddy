/**
 * Telegram's contact links. Pure — no connection is opened.
 *
 *   bun test bridge/telegram
 */

import { describe, expect, test } from "bun:test";

import { TelegramSource } from "./source.ts";

const tg = new TelegramSource(1, "0".repeat(32));

describe("Telegram contact links", () => {
  test("a username gets a draft link by name (core.telegram.org/api/links)", () => {
    expect(tg.contactLinks({ username: "mei_ling" })).toEqual([
      { app: "Telegram", kind: "draft", protocol: "tg://resolve?domain=mei_ling&text={text}", https: "https://t.me/mei_ling?text={text}" },
    ]);
  });

  test("with no username, a phone number does", () => {
    expect(tg.contactLinks({ phone: "60123456789" })).toEqual([
      { app: "Telegram", kind: "draft", protocol: "tg://resolve?phone=60123456789&text={text}", https: "https://t.me/+60123456789?text={text}" },
    ]);
  });

  test("its own chats also get the call screen and the web chat", () => {
    expect(tg.contactLinks({ username: "mei_ling", ownId: "777123" }).map((l) => [l.kind, l.protocol ?? l.https])).toEqual([
      ["draft", "tg://resolve?domain=mei_ling&text={text}"],
      ["call", "tg://user?id=777123"],
      ["chat", "https://web.telegram.org/a/#777123"],
    ]);
  });

  test("nothing usable, no links — and nothing that could smuggle a parameter", () => {
    expect(tg.contactLinks({})).toEqual([]);
    expect(tg.contactLinks({ username: "a&text=x" })).toEqual([]);
    expect(tg.contactLinks({ ownId: "1&x" })).toEqual([]);
  });
});
