/**
 * The webhook receiver: one small HTTP server inside the bridge process.
 *
 * It runs here rather than in convex/http.ts on purpose. The self-hosted
 * Convex binds to loopback and Meta cannot reach it, and the Cloud deployment
 * is the shared one that must never hold real conversations. In development a
 * cloudflared tunnel (`bun run wa:tunnel`) gives this port a public HTTPS URL.
 *
 * Order of work on a POST, and why:
 *   1. read the raw bytes            — the signature is over these, exactly
 *   2. verify X-Hub-Signature-256    — 401 before anything is parsed or logged
 *   3. parse, hand each number its events, which stores them synchronously
 *   4. 200                           — only now, so a 200 means "kept"
 * A failure in step 3 answers 500 and Meta redelivers (for up to 7 days);
 * the wamid dedupe makes the redelivery harmless.
 *
 * One server for every registered number, keyed by phone_number_id, because
 * Meta sends every number's webhooks to the app's single callback URL.
 */

import { WEBHOOK_PATH } from "./config.ts";
import type { Receiver } from "./source.ts";
import { parseWebhook, verifySignature, verifySubscription, type WaEvent } from "./webhook.ts";

/** Meta caps payloads at 3 MB; anything much bigger is not Meta. */
const MAX_BODY_BYTES = 5_000_000;

export interface ReceiverOptions {
  port: number;
  appSecret: string;
  verifyToken: string;
  /** Loopback by default: the tunnel connects locally, nothing else needs to. */
  hostname?: string;
}

export interface WebhookReceiver extends Receiver {
  /** The port actually bound, once listening. */
  readonly port: number | null;
  stop(): void;
}

export function createReceiver(opts: ReceiverOptions): WebhookReceiver {
  if (opts.appSecret === "") throw new Error("Refusing to receive WhatsApp webhooks without WHATSAPP_APP_SECRET.");

  const handlers = new Map<string, (events: WaEvent[]) => void>();
  const unknown = new Set<string>();
  let server: ReturnType<typeof Bun.serve> | null = null;

  /** Hand events to their numbers. Throws if a store write fails. */
  function dispatch(events: WaEvent[]): void {
    const byNumber = new Map<string, WaEvent[]>();
    for (const e of events) {
      const list = byNumber.get(e.phoneNumberId) ?? [];
      list.push(e);
      byNumber.set(e.phoneNumberId, list);
    }
    for (const [number, list] of byNumber) {
      // "" is account-level: every number hears it.
      const targets = number === "" ? [...handlers.values()] : [handlers.get(number)].filter((h) => h !== undefined);
      if (targets.length === 0 && !unknown.has(number)) {
        unknown.add(number);
        console.warn(`[wa] webhook for number ${number}, which this bridge does not serve — acknowledged and ignored`);
      }
      for (const handle of targets) handle(list);
    }
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== WEBHOOK_PATH) return new Response("not found", { status: 404 });

    if (req.method === "GET") {
      const challenge = verifySubscription(url.searchParams, opts.verifyToken);
      console.log(challenge === null ? "[wa] webhook handshake REFUSED (verify token mismatch)" : "[wa] webhook handshake accepted");
      return challenge === null ? new Response("forbidden", { status: 403 }) : new Response(challenge, { status: 200 });
    }
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY_BYTES) return new Response("too large", { status: 413 });
    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.length > MAX_BODY_BYTES) return new Response("too large", { status: 413 });

    if (!verifySignature(raw, req.headers.get("x-hub-signature-256"), opts.appSecret)) {
      console.warn("[wa] rejected a webhook with a bad or missing signature");
      return new Response("bad signature", { status: 401 });
    }

    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      // Signed by Meta but not JSON: nothing to keep, and redelivery won't fix it.
      console.warn("[wa] signed webhook body was not JSON — acknowledged and ignored");
      return new Response("ok", { status: 200 });
    }

    try {
      dispatch(parseWebhook(body));
    } catch (err) {
      console.error(`[wa] could not keep webhook events, asking Meta to redeliver: ${err instanceof Error ? err.message : err}`);
      return new Response("retry", { status: 500 });
    }
    return new Response("ok", { status: 200 });
  }

  const receiver: WebhookReceiver = {
    get port() {
      return server?.port ?? null;
    },
    register(phoneNumberId, h) {
      handlers.set(phoneNumberId, h);
      if (!server) {
        server = Bun.serve({ port: opts.port, hostname: opts.hostname ?? "127.0.0.1", fetch: handle });
        console.log(`[wa] webhook receiver on http://127.0.0.1:${server.port}${WEBHOOK_PATH}`);
      }
      return () => {
        handlers.delete(phoneNumberId);
        if (handlers.size === 0) receiver.stop();
      };
    },
    stop() {
      server?.stop(true);
      server = null;
    },
  };
  return receiver;
}
