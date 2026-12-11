/**
 * The gate: the only door into an advisor's enclave.
 *
 * Runs inside the confidential VM, next to Convex, and is the only service in
 * tee/docker-compose.tee.yml with a published port. Convex itself has no auth
 * (see the header of docker-compose.yml), so on a public host it would hand
 * every client conversation to anyone who asked. The gate closes that:
 *
 *   GET /__tee/attest?nonce=<64 hex>   open: fresh hardware evidence + the
 *                                      measured app config, so the advisor's
 *                                      machine can check what runs here
 *                                      BEFORE it sends the access token
 *   GET /__tee/health                  open: liveness only
 *   /__site/*                          token: Convex HTTP actions (:3211)
 *   everything else                    token: Convex API + live sync (:3210)
 *
 * The token is checked in constant time and stripped before forwarding. The
 * gate logs nothing about requests: what passes through is client data.
 *
 * This file is bundled INTO the compose file by `bun run tee:compose`, so its
 * exact bytes are part of the measurement the verifier checks.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "bun";
import { dstackClient } from "./dstack.ts";
import { forwardHttp, isUpgrade, upgrade, websocket, type Pipe, type Target } from "./proxy.ts";

export const TOKEN_HEADER = "x-warmline-gate";
const NONCE = /^[0-9a-f]{64}$/;

export type GateConfig = {
  token: string;
  backend: string;
  site: string;
  port: number;
  hostname?: string;
  env?: Record<string, string | undefined>;
};

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function startGate(cfg: GateConfig): Server<Pipe> {
  if (cfg.token.length < 32) throw new Error("WARMLINE_GATE_TOKEN must be at least 32 characters");
  const expected = digest(cfg.token);
  const dstack = dstackClient(cfg.env);
  let inflight = 0;

  const authorised = (req: Request): boolean => {
    const given = req.headers.get(TOKEN_HEADER) ?? "";
    // Hash both sides so the comparison is constant time whatever the length.
    return given !== "" && timingSafeEqual(digest(given), expected);
  };

  async function attest(url: URL): Promise<Response> {
    const nonce = (url.searchParams.get("nonce") ?? "").toLowerCase();
    if (!NONCE.test(nonce)) return Response.json({ error: "nonce must be 32 bytes of hex" }, { status: 400 });
    // Evidence is cheap but not free; a handful at once is all a real
    // advisor ever needs.
    if (inflight >= 4) return Response.json({ error: "busy" }, { status: 429 });
    inflight++;
    try {
      // report_data = the caller's nonce, then 32 zero bytes: the freshness
      // binding dstack's verifier documents for a nonce-only challenge.
      const [evidence, info] = await Promise.all([dstack.attest(nonce + "0".repeat(64)), dstack.info()]);
      return Response.json(
        { attestation: evidence.attestation, app_compose: info.app_compose ?? null },
        { headers: { "cache-control": "no-store" } },
      );
    } catch {
      return Response.json({ error: "attestation unavailable" }, { status: 503 });
    } finally {
      inflight--;
    }
  }

  return Bun.serve<Pipe>({
    port: cfg.port,
    hostname: cfg.hostname ?? "0.0.0.0",
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/__tee/attest" && req.method === "GET") return attest(url);
      if (url.pathname === "/__tee/health") return new Response("ok");
      if (!authorised(req)) return new Response("unauthorised", { status: 401 });

      const site = url.pathname === "/__site" || url.pathname.startsWith("/__site/");
      const target: Target = { base: site ? cfg.site : cfg.backend, drop: [TOKEN_HEADER] };
      const path = site ? url.pathname.slice("/__site".length) || "/" : url.pathname;
      if (isUpgrade(req)) return upgrade(req, server, target, path, url.search);
      return forwardHttp(req, target, path, url.search);
    },
    websocket,
  });
}

if (import.meta.main) {
  const env = process.env;
  const server = startGate({
    token: env["WARMLINE_GATE_TOKEN"] ?? "",
    backend: "http://backend:3210",
    site: "http://backend:3211",
    port: 8000,
  });
  console.log(`warmline gate listening on :${server.port}`);
}
