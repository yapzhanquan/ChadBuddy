/**
 * The one thing the bridge imports from this directory: WhatsApp sources,
 * built from the environment, or none.
 */

import type { Source } from "../types.ts";
import { whatsappEnv } from "./config.ts";
import { createReceiver } from "./server.ts";
import { WhatsAppSource } from "./source.ts";

export function whatsappSources(env: Record<string, string | undefined> = process.env): Source[] {
  const cfg = whatsappEnv(env);
  if (cfg.state === "off") return [];
  if (cfg.state === "partial") {
    console.warn(`[wa] WhatsApp is OFF — missing ${cfg.missing.join(", ")} in .env.local`);
    return [];
  }
  const { env: e } = cfg;
  const receiver = createReceiver({ port: e.webhookPort, appSecret: e.appSecret, verifyToken: e.verifyToken });
  return [
    new WhatsAppSource({
      phoneNumberId: e.phoneNumberId,
      accessToken: e.accessToken,
      apiVersion: e.apiVersion,
      receiver,
    }),
  ];
}
