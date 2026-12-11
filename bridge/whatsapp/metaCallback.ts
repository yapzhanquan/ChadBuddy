/**
 * Point the Meta app's WhatsApp webhook at a callback URL, by API.
 *
 * A quick tunnel gets a new address on every start, and the old one dies with
 * the process. Pasting the new one into the Meta dashboard after each restart
 * was the step that kept getting missed, and a missed paste means WhatsApp
 * messages go to an address that no longer exists. The tunnel calls this the
 * moment it has an address, so Meta always holds the current one.
 *
 * It uses only what .env.local already has: the access token (to find the
 * app id), the app secret (the app access token is `appId|appSecret`), the
 * verify token Meta echoes back on its check, and the WABA id (to keep the
 * account subscribed to the app). Nothing here is printed: errors are
 * scrubbed of all three secrets before they reach a log.
 *
 * Meta verifies the new callback with a GET before it accepts it, so the
 * caller must wait until the tunnel answers; `waitUntilReachable` does that.
 */

export type MetaEnv = {
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  apiVersion: string;
  businessAccountId?: string;
};

export function metaEnvFrom(env: Record<string, string | undefined> = process.env): MetaEnv | null {
  const get = (k: string): string => (env[k] ?? "").trim();
  const accessToken = get("WHATSAPP_ACCESS_TOKEN");
  const appSecret = get("WHATSAPP_APP_SECRET");
  const verifyToken = get("WHATSAPP_VERIFY_TOKEN");
  if (!accessToken || !appSecret || !verifyToken) return null;
  const waba = get("WHATSAPP_BUSINESS_ACCOUNT_ID");
  return {
    accessToken,
    appSecret,
    verifyToken,
    apiVersion: get("WHATSAPP_API_VERSION") || "v21.0",
    ...(waba ? { businessAccountId: waba } : {}),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wait until the callback answers Meta's own verification handshake. */
export async function waitUntilReachable(callback: string, verifyToken: string, timeoutMs = 90_000): Promise<boolean> {
  const challenge = `ready${Date.now()}`;
  const url = `${callback}?${new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": verifyToken, "hub.challenge": challenge })}`;
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (r.ok && (await r.text()).trim() === challenge) return true;
    } catch {
      /* DNS for a fresh quick tunnel takes a few seconds to appear */
    }
    await sleep(3_000);
  }
  return false;
}

/** Set the app's whatsapp_business_account callback. Resolves to a log line; never throws. */
export async function pointMetaAt(callback: string, env: MetaEnv): Promise<{ ok: boolean; line: string }> {
  const scrub = (s: string): string =>
    [env.accessToken, env.appSecret, env.verifyToken].reduce((a, x) => a.split(x).join("***"), s).slice(0, 300);
  const G = `https://graph.facebook.com/${env.apiVersion}`;
  const read = async (r: Response): Promise<Record<string, unknown>> => {
    const t = await r.text();
    try {
      return JSON.parse(t) as Record<string, unknown>;
    } catch {
      return { error: { message: t } };
    }
  };
  const why = (x: Record<string, unknown>): string => scrub(JSON.stringify(x["error"] ?? x));

  try {
    const dbg = await read(
      await fetch(`${G}/debug_token?${new URLSearchParams({ input_token: env.accessToken, access_token: env.accessToken })}`),
    );
    const appId = (dbg["data"] as { app_id?: string } | undefined)?.app_id;
    if (!appId) return { ok: false, line: `could not read the Meta app id: ${why(dbg)}` };

    const appToken = `${appId}|${env.appSecret}`;
    // Meta checks the URL while handling this call; a tunnel that is a
    // moment from answering gets a couple more tries.
    let set: Record<string, unknown> = {};
    for (let attempt = 0; attempt < 4; attempt++) {
      set = await read(
        await fetch(`${G}/${appId}/subscriptions`, {
          method: "POST",
          body: new URLSearchParams({
            object: "whatsapp_business_account",
            callback_url: callback,
            verify_token: env.verifyToken,
            fields: "messages",
            access_token: appToken,
          }),
        }),
      );
      if (set["success"] === true) break;
      await sleep(5_000);
    }
    if (set["success"] !== true) return { ok: false, line: `Meta refused the callback: ${why(set)}` };

    if (env.businessAccountId) {
      // Idempotent: keeps the business account subscribed to this app.
      await fetch(`${G}/${env.businessAccountId}/subscribed_apps`, {
        method: "POST",
        body: new URLSearchParams({ access_token: env.accessToken }),
      }).catch(() => undefined);
    }
    return { ok: true, line: `Meta webhook now points at ${callback}` };
  } catch (err) {
    return { ok: false, line: `could not reach Meta: ${scrub(err instanceof Error ? err.message : String(err))}` };
  }
}
