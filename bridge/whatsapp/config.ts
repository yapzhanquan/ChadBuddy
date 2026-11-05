/**
 * WhatsApp's settings, read from the environment.
 *
 * WhatsApp is on only when every required variable is set. Partly set is
 * reported by NAME and treated as off — never by value: the access token is a
 * permanent credential and the app secret is what makes a webhook trustworthy,
 * so neither is ever printed, not even a prefix.
 */

export interface WhatsAppEnv {
  phoneNumberId: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  apiVersion: string;
  webhookPort: number;
}

/** The four without which there is no safe WhatsApp at all. */
export const REQUIRED = [
  "WHATSAPP_PHONE_NUMBER_ID",
  "WHATSAPP_ACCESS_TOKEN",
  "WHATSAPP_APP_SECRET",
  "WHATSAPP_VERIFY_TOKEN",
] as const;

export const DEFAULT_API_VERSION = "v27.0";
/** Clear of 3000 (the clinic project), 4321 (web), 4322 (demo), 3210/3211/6791 (docker Convex). */
export const DEFAULT_WEBHOOK_PORT = 4330;
/** The one path the receiver answers on. */
export const WEBHOOK_PATH = "/webhook/whatsapp";

export type WhatsAppConfigResult =
  | { state: "off" }
  | { state: "partial"; missing: string[] }
  | { state: "on"; env: WhatsAppEnv };

export function whatsappEnv(env: Record<string, string | undefined> = process.env): WhatsAppConfigResult {
  const get = (name: string): string => (env[name] ?? "").trim();
  const missing = REQUIRED.filter((name) => get(name) === "");
  if (missing.length === REQUIRED.length) return { state: "off" };
  if (missing.length > 0) return { state: "partial", missing };

  const port = Number(get("WHATSAPP_WEBHOOK_PORT") || DEFAULT_WEBHOOK_PORT);
  return {
    state: "on",
    env: {
      phoneNumberId: get("WHATSAPP_PHONE_NUMBER_ID"),
      accessToken: get("WHATSAPP_ACCESS_TOKEN"),
      appSecret: get("WHATSAPP_APP_SECRET"),
      verifyToken: get("WHATSAPP_VERIFY_TOKEN"),
      apiVersion: get("WHATSAPP_API_VERSION") || DEFAULT_API_VERSION,
      webhookPort: Number.isInteger(port) && port > 0 && port < 65_536 ? port : DEFAULT_WEBHOOK_PORT,
    },
  };
}
