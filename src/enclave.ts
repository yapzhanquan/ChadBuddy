/**
 * The header's "Private enclave" pill: is this advisor's data inside a
 * verified hardware enclave right now?
 *
 * Shown only when the page was built against the enclave link (tee/link.ts
 * on 127.0.0.1:3220). In local mode nothing renders, because there is no
 * enclave to report on. The link does the verifying; this only reads its
 * verdict, so the page can never claim more than the link checked.
 */

declare const __CONVEX_URL__: string;
const BUILT = typeof __CONVEX_URL__ === "string" ? __CONVEX_URL__ : "";
const LINK = /^http:\/\/127\.0\.0\.1:3220\/?$/;

type LinkState =
  | { state: "verifying" }
  | { state: "verified"; appId: string; at: string; simulated: boolean; composeHash: string }
  | { state: "blocked"; failures: string[]; at: string };

export type EnclaveView = { st: "ok" | "wait" | "off"; label: string; title: string };

let view: EnclaveView | null = null;

export function enclaveView(): EnclaveView | null {
  return view;
}

const when = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function describe(s: LinkState | null): EnclaveView {
  if (s === null) return { st: "off", label: "Enclave offline", title: "Warmline can't reach its enclave link, so nothing is being sent." };
  if (s.state === "verifying") return { st: "wait", label: "Checking enclave", title: "Verifying the enclave before any data is sent." };
  if (s.state === "blocked") {
    return {
      st: "off",
      label: "Enclave unverified",
      title: `The enclave failed verification at ${when(s.at)}, so Warmline is sending it nothing. ${s.failures[0] ?? ""}`,
    };
  }
  if (s.simulated) {
    return {
      st: "wait",
      label: "Enclave (simulated)",
      title: `Rehearsal mode: the same code and checks as the real enclave, but on this laptop with no TDX hardware, so there is no hardware guarantee. Checked ${when(s.at)}.`,
    };
  }
  return {
    st: "ok",
    label: "Private enclave",
    title: `Your clients' data lives inside a hardware-sealed Intel TDX enclave. Verified ${when(s.at)}: genuine hardware, this exact build (${s.composeHash.slice(0, 12)}…), logs private. Not even the cloud host can read it.`,
  };
}

/** Poll the link's status; call `onChange` when what the pill says changes. */
export function watchEnclave(onChange: () => void): void {
  if (!LINK.test(BUILT)) return;
  const url = `${BUILT.replace(/\/+$/, "")}/__warmline_tee`;
  let sig = "";
  const tick = async (): Promise<void> => {
    let s: LinkState | null = null;
    try {
      s = (await (await fetch(url, { cache: "no-store" })).json()) as LinkState;
    } catch {
      s = null;
    }
    view = describe(s);
    const next = `${view.st}|${view.label}`;
    if (next !== sig) {
      sig = next;
      onChange();
    }
  };
  void tick();
  window.setInterval(() => void tick(), 20_000);
}
