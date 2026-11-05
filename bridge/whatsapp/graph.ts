/**
 * The handful of Graph API calls the adapter makes, and what their errors mean.
 *
 * `fetch` is injected so the tests run with no network. The access token is a
 * permanent System User token — a password in all but name — so it goes in the
 * Authorization header and nowhere else: not in a URL, not in an error, not in
 * a log line.
 */

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface GraphConfig {
  phoneNumberId: string;
  accessToken: string;
  /** e.g. "v27.0". */
  apiVersion: string;
  fetch?: Fetch;
}

/**
 * A send that WhatsApp refused, with a reason an advisor can act on.
 *
 * The outbox marks the row failed with `message` and never re-queues it, so
 * none of these is retried automatically — including rate limits, where the
 * advisor re-queueing after a minute is safer than a loop nobody is watching.
 */
export class WhatsAppError extends Error {
  constructor(
    readonly code: number | null,
    message: string,
    /** Token expired or revoked: the source can no longer act at all. */
    readonly authFailed = false,
  ) {
    super(message);
    this.name = "WhatsAppError";
  }
}

/** Meta's error codes, per the Cloud API error reference (read 2026-11-05). */
export function reasonFor(code: number | null, metaMessage: string): { reason: string; authFailed: boolean } {
  switch (code) {
    case 131047:
      return { reason: "Outside WhatsApp's 24h window, so reply from the app or use a template.", authFailed: false };
    case 131026:
      return { reason: "Not a WhatsApp number, or it can't receive messages.", authFailed: false };
    case 130403:
    case 131050:
      return { reason: "This contact can't be messaged from this number.", authFailed: false };
    case 131048:
      return { reason: "WhatsApp is limiting this number (quality). Check WhatsApp Manager.", authFailed: false };
    case 190:
    case 0:
      return { reason: "WhatsApp token expired or revoked.", authFailed: true };
    case 130429:
    case 131056:
    case 80007:
    case 4:
      return { reason: "WhatsApp rate limit. Try again in a minute.", authFailed: false };
    default:
      return {
        reason: `WhatsApp send failed${code === null ? "" : ` (code ${code})`}: ${metaMessage || "unknown error"}`,
        authFailed: false,
      };
  }
}

/** Largest voice note downloaded, matching Telegram's cap. */
const MAX_MEDIA_BYTES = 15_000_000;

export class Graph {
  readonly #base: string;
  readonly #fetch: Fetch;

  constructor(private readonly cfg: GraphConfig) {
    this.#base = `https://graph.facebook.com/${cfg.apiVersion}`;
    this.#fetch = cfg.fetch ?? ((input, init) => fetch(input, init));
  }

  #headers(json = false): Record<string, string> {
    return {
      Authorization: `Bearer ${this.cfg.accessToken}`,
      ...(json ? { "Content-Type": "application/json" } : {}),
    };
  }

  /** Turn a Graph error body into a WhatsAppError. Never includes the request. */
  async #fail(res: Response): Promise<never> {
    let code: number | null = null;
    let msg = "";
    try {
      const body = (await res.json()) as { error?: { code?: number; message?: string } };
      code = typeof body.error?.code === "number" ? body.error.code : null;
      msg = body.error?.message ?? "";
    } catch {
      msg = `HTTP ${res.status}`;
    }
    const { reason, authFailed } = reasonFor(code, msg);
    throw new WhatsAppError(code, reason, authFailed);
  }

  /**
   * Who this number is. Used at connect to prove the token works and to learn
   * the business's own number, which is how history tells the advisor's
   * messages from the client's.
   */
  async phoneNumber(): Promise<{ displayPhoneNumber: string; verifiedName: string }> {
    const res = await this.#fetch(
      `${this.#base}/${this.cfg.phoneNumberId}?fields=display_phone_number,verified_name`,
      { headers: this.#headers() },
    );
    if (!res.ok) return this.#fail(res);
    const body = (await res.json()) as { display_phone_number?: string; verified_name?: string };
    return { displayPhoneNumber: body.display_phone_number ?? "", verifiedName: body.verified_name ?? "" };
  }

  /** Send a text. Returns the wamid. `to` is digits; the + is added here, as Meta recommends. */
  async sendText(to: string, body: string): Promise<string> {
    const res = await this.#fetch(`${this.#base}/${this.cfg.phoneNumberId}/messages`, {
      method: "POST",
      headers: this.#headers(true),
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: `+${to}`,
        type: "text",
        text: { preview_url: false, body },
      }),
    });
    if (!res.ok) return this.#fail(res);
    const json = (await res.json()) as { messages?: Array<{ id?: string }>; error?: { code?: number; message?: string } };
    if (json.error) {
      const { reason, authFailed } = reasonFor(json.error.code ?? null, json.error.message ?? "");
      throw new WhatsAppError(json.error.code ?? null, reason, authFailed);
    }
    const id = json.messages?.[0]?.id;
    if (!id) throw new WhatsAppError(null, "WhatsApp accepted the send but returned no message id.");
    return id;
  }

  /**
   * A media file's bytes: look up its short-lived URL, then download it with
   * the same token. The URL expires five minutes after the lookup, so the two
   * steps run back to back.
   */
  async media(mediaId: string): Promise<{ bytes: Uint8Array; mime: string }> {
    const meta = await this.#fetch(`${this.#base}/${mediaId}?phone_number_id=${this.cfg.phoneNumberId}`, {
      headers: this.#headers(),
    });
    if (!meta.ok) return this.#fail(meta);
    const info = (await meta.json()) as { url?: string; mime_type?: string; file_size?: string | number };
    if (!info.url) throw new WhatsAppError(null, "WhatsApp returned no URL for that media.");
    if (Number(info.file_size ?? 0) > MAX_MEDIA_BYTES) throw new WhatsAppError(null, "Media too large to fetch.");

    const file = await this.#fetch(info.url, { headers: this.#headers() });
    if (!file.ok) throw new WhatsAppError(null, `Media download failed (HTTP ${file.status}).`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > MAX_MEDIA_BYTES) throw new WhatsAppError(null, "Media too large to fetch.");
    return { bytes, mime: info.mime_type ?? "application/octet-stream" };
  }
}
