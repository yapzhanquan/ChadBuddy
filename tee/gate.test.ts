import { afterAll, describe, expect, test } from "bun:test";
import { startGate, TOKEN_HEADER } from "./gate.ts";
import { startLink } from "./link.ts";
import type { Outcome } from "./verify.ts";

const TOKEN = "t".repeat(40);

// Stand-ins: a Convex-like backend (HTTP + WebSocket echo) and a dstack agent.
const backend = Bun.serve<undefined>({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req, server) {
    if (server.upgrade(req, { data: undefined })) return;
    const u = new URL(req.url);
    return Response.json({ path: u.pathname, query: u.search, sawToken: req.headers.has(TOKEN_HEADER) });
  },
  websocket: {
    message(ws, m) {
      ws.send(`echo:${String(m)}`);
    },
  },
});
const dstack = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/v1/Attest") return Response.json({ attestation: (((await req.json()) as { report_data: string }).report_data) });
    if (p === "/v1/Info") return Response.json({ app_compose: "{}" });
    return new Response("no", { status: 404 });
  },
});
const gate = startGate({
  token: TOKEN,
  backend: `http://127.0.0.1:${backend.port}`,
  site: `http://127.0.0.1:${backend.port}/site`,
  port: 0,
  hostname: "127.0.0.1",
  env: { DSTACK_SIMULATOR_ENDPOINT: `http://127.0.0.1:${dstack.port}` },
});
const G = `http://127.0.0.1:${gate.port}`;

afterAll(() => {
  gate.stop(true);
  backend.stop(true);
  dstack.stop(true);
});

describe("gate", () => {
  test("refuses requests without the right token", async () => {
    expect((await fetch(`${G}/api/query`)).status).toBe(401);
    expect((await fetch(`${G}/api/query`, { headers: { [TOKEN_HEADER]: "wrong" } })).status).toBe(401);
  });

  test("forwards with the token, and strips it before Convex sees it", async () => {
    const r = (await (await fetch(`${G}/api/query?x=1`, { headers: { [TOKEN_HEADER]: TOKEN } })).json()) as Record<string, unknown>;
    expect(r).toEqual({ path: "/api/query", query: "?x=1", sawToken: false });
  });

  test("routes /__site to the HTTP-actions origin", async () => {
    const r = (await (await fetch(`${G}/__site/call`, { headers: { [TOKEN_HEADER]: TOKEN } })).json()) as { path: string };
    expect(r.path).toBe("/site/call");
  });

  test("attests to the caller's nonce, padded to 64 bytes, without a token", async () => {
    const nonce = "ab".repeat(32);
    const r = (await (await fetch(`${G}/__tee/attest?nonce=${nonce}`)).json()) as { attestation: string };
    expect(r.attestation).toBe(nonce + "0".repeat(64));
    expect((await fetch(`${G}/__tee/attest?nonce=xyz`)).status).toBe(400);
  });

  test("refuses to start with a weak token", () => {
    expect(() => startGate({ token: "short", backend: "", site: "", port: 0 })).toThrow();
  });
});

describe("link", () => {
  test("forwards nothing until verified, then HTTP and WebSocket work, and a failed check cuts both", async () => {
    let verdict: Outcome = { ok: false, failures: ["not yet"] };
    const link = startLink({ remote: G, token: TOKEN, port: 0, sitePort: 0, verify: async () => verdict, log: () => {} });
    const L = `http://127.0.0.1:${link.servers[0]!.port}`;
    try {
      await link.check();
      expect((await fetch(`${L}/api/x`)).status).toBe(503);

      verdict = { ok: true, appId: "a", composeHash: "c", osImageHash: "o", checks: [] };
      await link.check();
      const r = (await (await fetch(`${L}/api/x`)).json()) as { sawToken: boolean };
      expect(r.sawToken).toBe(false); // gate stripped it; the link added it (else 401)

      const ws = new WebSocket(`ws://127.0.0.1:${link.servers[0]!.port}/api/sync`);
      const reply = await new Promise<string>((resolve, reject) => {
        ws.onopen = () => ws.send("hello");
        ws.onmessage = (e) => resolve(String(e.data));
        ws.onerror = () => reject(new Error("ws error"));
      });
      expect(reply).toBe("echo:hello");

      const closed = new Promise<number>((resolve) => (ws.onclose = (e) => resolve(e.code)));
      verdict = { ok: false, failures: ["revoked"] };
      await link.check();
      expect(await closed).toBe(1011);
      expect((await fetch(`${L}/api/x`)).status).toBe(503);
    } finally {
      link.stop();
    }
  });
});
