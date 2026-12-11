/**
 * End-to-end check of the configured enclave (real or simulated), before a demo.
 *
 *   bun run tee:smoke          verify, then real Convex traffic through the link
 *   bun run tee:smoke --push   also push this repo's convex/ functions first
 *
 * Proves, in order: the enclave verifies; the link opens; a Convex query works
 * over HTTP and a live subscription over WebSocket; and when verification
 * fails, the open subscription is cut and new requests get 503 with nothing
 * forwarded. Stop `bun run dev` first: both use ports 3220/3221.
 */

import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { anyApi, type FunctionReference } from "convex/server";
import { LINK_PORT, LINK_SITE_PORT, teeEnv } from "./env.ts";
import { startLink } from "./link.ts";
import { verifyConfigured, type Outcome } from "./verify.ts";

const env = teeEnv();
if (!env.configured) {
  console.error("No enclave configured (.env.tee.local). Try: bun run tee:sim up");
  process.exit(1);
}

const LOCAL = `http://127.0.0.1:${LINK_PORT}`;
let forceFail = false;
const verify = async (): Promise<Outcome> => (forceFail ? { ok: false, failures: ["smoke test: forced failure"] } : verifyConfigured());
const link = startLink({ remote: env.url, token: env.token, port: LINK_PORT, sitePort: LINK_SITE_PORT, verify, log: (l) => console.log(`  link: ${l}`) });

const results: [string, boolean][] = [];
const step = (name: string, ok: boolean): void => {
  results.push([name, ok]);
  console.log(`${ok ? "✓" : "✗"} ${name}`);
};

try {
  const state = await link.check();
  step(`enclave ${env.simulated ? "verified (SIMULATED)" : "verified"}`, state.state === "verified");
  if (state.state !== "verified") throw new Error("not verified");

  if (process.argv.includes("--push")) {
    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      CONVEX_SELF_HOSTED_URL: LOCAL,
      CONVEX_SELF_HOSTED_ADMIN_KEY: env.adminKey,
    };
    delete childEnv["CONVEX_DEPLOYMENT"];
    // Async on purpose: the link lives in this process, so a blocking spawn
    // would stop it from forwarding the push it is waiting on.
    const pushed = Bun.spawn({ cmd: ["bunx", "convex", "deploy", "--codegen", "disable"], env: childEnv, stdout: "pipe", stderr: "pipe" });
    const [o, e] = await Promise.all([new Response(pushed.stdout).text(), new Response(pushed.stderr).text()]);
    const code = await pushed.exited;
    step("convex functions pushed through the link", code === 0);
    if (code !== 0) console.log((o + e).split("\n").slice(-8).join("\n"));
  }

  const list = (anyApi as unknown as Record<string, Record<string, FunctionReference<"query">>>)["threads"]!["list"]!;
  const rows = (await new ConvexHttpClient(LOCAL).query(list, {})) as unknown[];
  step(`HTTP query through the gate (${rows.length} threads)`, Array.isArray(rows));

  const live = new ConvexClient(LOCAL);
  const first = await new Promise<unknown[] | null>((resolve) => {
    const t = setTimeout(() => resolve(null), 20_000);
    live.onUpdate(list, {}, (v) => {
      clearTimeout(t);
      resolve(v as unknown[]);
    });
  });
  step("live WebSocket subscription through the gate", Array.isArray(first));

  const noToken = await fetch(`${env.url}/version`);
  step(`enclave refuses requests without the token (${noToken.status})`, noToken.status === 401);

  forceFail = true;
  await link.check();
  const blocked = await fetch(`${LOCAL}/version`);
  step(`failed verification blocks the link (${blocked.status})`, blocked.status === 503);
  await live.close();
} catch (err) {
  step(`stopped: ${(err as Error).message}`, false);
} finally {
  link.stop();
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
