/**
 * The link: the advisor's machine's side of the enclave connection.
 *
 * Listens on 127.0.0.1:3220 (Convex API + live sync) and :3221 (HTTP actions)
 * and forwards both to the enclave's gate with the access token added. The
 * page, the bridge and `convex dev` all keep talking to loopback, the same
 * trust boundary as local Docker Convex, so none of them change.
 *
 * Nothing is forwarded until the enclave passes verification (tee/verify.ts).
 * It is re-verified every 15 minutes. A failure closes every open connection
 * and refuses new ones until a check passes again. The token is only ever
 * sent to an enclave that has just proven what it is.
 *
 *   GET http://127.0.0.1:3220/__warmline_tee   status, for the launcher
 */

import type { Server, ServerWebSocket } from "bun";
import { forwardHttp, isUpgrade, upgrade, websocket, type Pipe } from "./proxy.ts";
import { TOKEN_HEADER } from "./gate.ts";
import type { Outcome } from "./verify.ts";
import type { ChainInfo } from "./chain.ts";

export type LinkState =
  | { state: "verifying" }
  | { state: "verified"; appId: string; at: string; simulated: boolean; composeHash: string; checks: string[]; chain?: ChainInfo }
  | { state: "blocked"; failures: string[]; at: string };

export type LinkConfig = {
  remote: string;
  token: string;
  port: number;
  sitePort: number;
  verify: () => Promise<Outcome>;
  reverifyMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
};

export type Link = { status(): LinkState; check(): Promise<LinkState>; stop(): void; servers: Server<Pipe>[] };

export function startLink(cfg: LinkConfig): Link {
  const log = cfg.log ?? ((l: string) => console.log(l));
  let current: LinkState = { state: "verifying" };
  const open = new Set<ServerWebSocket<Pipe>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const tracked = {
    ...websocket,
    open(ws: ServerWebSocket<Pipe>) {
      open.add(ws);
      websocket.open(ws);
    },
    close(ws: ServerWebSocket<Pipe>, code: number, reason: string) {
      open.delete(ws);
      websocket.close(ws, code, reason);
    },
  };

  function serve(port: number, prefix: string): Server<Pipe> {
    return Bun.serve<Pipe>({
      port,
      hostname: "127.0.0.1",
      fetch(req, server) {
        const url = new URL(req.url);
        // Readable by the page (any origin): it carries status, never secrets.
        if (url.pathname === "/__warmline_tee") {
          const headers = { "cache-control": "no-store", "access-control-allow-origin": "*" };
          // POST = check again now (the app's "Check again" button, tee:demo).
          // It can only re-verify, never skip a check, so any caller is fine.
          if (req.method === "POST") return check().then((s) => Response.json(s, { headers }));
          return Response.json(current, { headers });
        }
        if (current.state !== "verified") {
          return new Response(`Warmline's private enclave is not verified (${current.state}); nothing was sent.`, { status: 503 });
        }
        const target = { base: cfg.remote.replace(/\/+$/, "") + prefix, headers: { [TOKEN_HEADER]: cfg.token } };
        if (isUpgrade(req)) return upgrade(req, server, target, url.pathname, url.search);
        return forwardHttp(req, target, url.pathname, url.search);
      },
      websocket: tracked,
    });
  }

  const servers = [serve(cfg.port, ""), serve(cfg.sitePort, "/__site")];

  async function check(): Promise<LinkState> {
    let outcome: Outcome;
    try {
      outcome = await cfg.verify();
    } catch (err) {
      outcome = { ok: false, failures: [(err as Error).message] };
    }
    const at = new Date().toISOString();
    if (outcome.ok) {
      if (current.state !== "verified") {
        log(`enclave ${outcome.simulated ? "SIMULATED (no TDX hardware)" : "verified"} (app ${outcome.appId}), the link is open`);
      }
      current = { state: "verified", appId: outcome.appId, at, simulated: outcome.simulated === true, composeHash: outcome.composeHash, checks: outcome.checks, chain: outcome.chain };
    } else {
      const was = current.state;
      current = { state: "blocked", failures: outcome.failures, at };
      for (const ws of open) ws.close(1011, "enclave not verified");
      open.clear();
      log(`enclave NOT verified${was === "verified" ? ", link closed" : ""}:`);
      for (const f of outcome.failures) log(`  - ${f}`);
    }
    return current;
  }

  function schedule(): void {
    if (stopped) return;
    const wait = current.state === "verified" ? (cfg.reverifyMs ?? 15 * 60_000) : (cfg.retryMs ?? 60_000);
    timer = setTimeout(() => void check().then(schedule), wait);
  }

  void check().then(schedule);

  return {
    status: () => current,
    check,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      for (const s of servers) s.stop(true);
    },
    servers,
  };
}

if (import.meta.main) {
  const { teeEnv, LINK_PORT, LINK_SITE_PORT } = await import("./env.ts");
  const { verifyConfigured } = await import("./verify.ts");
  const env = teeEnv();
  if (!env.configured || env.token === "") {
    console.error("No enclave configured (.env.tee.local). See docs/TEE.md.");
    process.exit(1);
  }
  startLink({ remote: env.url, token: env.token, port: LINK_PORT, sitePort: LINK_SITE_PORT, verify: verifyConfigured });
  console.log(`link on 127.0.0.1:${LINK_PORT} (+${LINK_SITE_PORT}) -> ${new URL(env.url).host}, verifying first…`);
}
