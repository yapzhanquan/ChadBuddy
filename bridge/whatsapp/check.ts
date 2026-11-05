/**
 * Credentials check — `bun run wa:check`.
 *
 * Says which WhatsApp variables are set (by name), then makes the one
 * read-only call the bridge makes at connect: who is this phone number. That
 * proves the token and the number id belong together without sending
 * anything, subscribing anything or changing any setting. Values are never
 * printed.
 */

import { Graph } from "./graph.ts";
import { DEFAULT_WEBHOOK_PORT, REQUIRED, WEBHOOK_PATH, whatsappEnv } from "./config.ts";

for (const name of [...REQUIRED, "WHATSAPP_BUSINESS_ACCOUNT_ID", "WHATSAPP_API_VERSION", "WHATSAPP_WEBHOOK_PORT"]) {
  console.log(`${(process.env[name] ?? "").trim() === "" ? "·" : "✓"} ${name}`);
}

const cfg = whatsappEnv();
if (cfg.state !== "on") {
  console.error(cfg.state === "off" ? "✗ WhatsApp is not configured." : `✗ missing: ${cfg.missing.join(", ")}`);
  process.exit(1);
}

const graph = new Graph({
  phoneNumberId: cfg.env.phoneNumberId,
  accessToken: cfg.env.accessToken,
  apiVersion: cfg.env.apiVersion,
});
try {
  const me = await graph.phoneNumber();
  console.log(`✓ token works for ${me.verifiedName || "(unnamed)"} · ${me.displayPhoneNumber} · Graph ${cfg.env.apiVersion}`);
  console.log(`  webhook receiver: http://127.0.0.1:${cfg.env.webhookPort || DEFAULT_WEBHOOK_PORT}${WEBHOOK_PATH}`);
} catch (err) {
  console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
