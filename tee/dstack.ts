/**
 * The dstack guest agent, as the gate sees it: two calls on the v1 API.
 *
 * Inside a confidential VM the agent listens on /var/run/dstack.sock, which
 * only containers that mount it can reach. Spec:
 * https://github.com/Dstack-TEE/dstack/blob/next/docs/guest-api-v1.md
 *
 * DSTACK_SIMULATOR_ENDPOINT is the name dstack's own SDKs use for their
 * simulator. Tests set it. In a real deployment it cannot be set: the measured
 * compose file does not set it, and the verifier rejects any deployment that
 * lets the host inject environment variables beyond the two secrets.
 */

export type AttestResponse = { attestation: string };
export type InfoResponse = { app_compose?: string; app_id?: string };

export type Dstack = {
  attest(reportDataHex: string): Promise<AttestResponse>;
  info(): Promise<InfoResponse>;
};

const SOCKET = "/var/run/dstack.sock";

export function dstackClient(env: Record<string, string | undefined> = process.env): Dstack {
  const sim = (env["DSTACK_SIMULATOR_ENDPOINT"] ?? "").replace(/\/+$/, "");

  async function call<T>(method: string, body: object): Promise<T> {
    const url = sim !== "" ? `${sim}/v1/${method}` : `http://dstack/v1/${method}`;
    const init: RequestInit & { unix?: string } = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    };
    if (sim === "") init.unix = SOCKET;
    const res = await fetch(url, init);
    const text = await res.text();
    if (!res.ok) throw new Error(`dstack ${method} answered ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  }

  return {
    attest: (reportDataHex) => call<AttestResponse>("Attest", { report_data: reportDataHex }),
    info: () => call<InfoResponse>("Info", {}),
  };
}
