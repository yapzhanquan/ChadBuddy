/**
 * A public HTTPS address for the webhook receiver — `bun run wa:tunnel`.
 *
 * Runs a cloudflared quick tunnel to the receiver's port and prints the exact
 * callback URL to paste into the Meta app. Development only:
 *
 *   · A quick tunnel gets a NEW random address every time it starts, so the
 *     Meta callback has to be updated after every restart, and anything Meta
 *     retries to the old address is lost. A named tunnel on your own domain
 *     fixes both; production needs an always-on server (docs/WHATSAPP.md §8).
 *   · Changing the callback moves the Meta app's webhooks away from whatever
 *     else it was pointing at.
 *
 * The bridge must be running for the tunnel to have anything to reach.
 */

import { DEFAULT_WEBHOOK_PORT, WEBHOOK_PATH } from "./config.ts";
import { metaEnvFrom, pointMetaAt, waitUntilReachable } from "./metaCallback.ts";

const port = Number(process.env["WHATSAPP_WEBHOOK_PORT"] || DEFAULT_WEBHOOK_PORT);

/* http2, not cloudflared's default QUIC: QUIC rides UDP, and on home and
   mobile networks it timed out ("no recent network activity") and took the
   tunnel down for good. TCP survives the same blips. */
const proc = Bun.spawn(
  ["cloudflared", "tunnel", "--no-autoupdate", "--protocol", "http2", "--url", `http://127.0.0.1:${port}`],
  {
    stdout: "pipe",
    stderr: "pipe",
  },
);

let announced = false;
async function watch(stream: ReadableStream<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    const text = decoder.decode(chunk);
    const found = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
    if (found && !announced) {
      announced = true;
      const callback = `${found[0]}${WEBHOOK_PATH}`;
      const meta = process.env["WA_AUTO_CALLBACK"] === "0" ? null : metaEnvFrom();
      if (meta) {
        /* Hands the new address to Meta itself, so nobody has to paste it.
           Waits for the tunnel to answer first: Meta verifies on the spot. */
        console.log(`[wa] tunnel up at ${callback}`);
        void (async () => {
          if (!(await waitUntilReachable(callback, meta.verifyToken))) {
            console.log("[wa] tunnel not reachable yet — Meta not updated; restart the tunnel to retry");
            return;
          }
          const r = await pointMetaAt(callback, meta);
          console.log(`[wa] ${r.line}`);
        })();
      } else {
        console.log(`\n  Callback URL:  ${callback}`);
        console.log("  Verify token:  the WHATSAPP_VERIFY_TOKEN in .env.local\n");
        console.log("  This address changes every time the tunnel restarts. Ctrl+C to stop.\n");
      }
    }
    if (/ERR|error/i.test(text) && !/INF/.test(text)) process.stderr.write(text);
  }
}

process.on("SIGINT", () => {
  proc.kill();
  process.exit(0);
});

await Promise.all([watch(proc.stdout), watch(proc.stderr), proc.exited]);
