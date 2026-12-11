/**
 * The header's "Private enclave" pill and its panel.
 *
 *   local mode    pill "Private enclave: Off". Click, then "Move my data into
 *                 the enclave": two clicks. scripts/dev.ts does the work
 *                 (tee/onboard.ts), the panel shows each step, and Warmline
 *                 restarts in private mode.
 *   enclave mode  pill shows the link's verdict; the panel lists every check
 *                 that passed, with "Check again" and "Turn off".
 *
 * The page never judges the enclave itself: it only shows what tee/link.ts
 * verified, so it can never claim more than was checked.
 */

declare const __CONVEX_URL__: string;
const BUILT = typeof __CONVEX_URL__ === "string" ? __CONVEX_URL__ : "";
const IN_ENCLAVE = /^http:\/\/127\.0\.0\.1:3220\/?$/.test(BUILT);
const LINK_STATUS = "http://127.0.0.1:3220/__warmline_tee";
const CONTROL = "http://127.0.0.1:4398/enclave";

type LinkState =
  | { state: "verifying" }
  | { state: "verified"; appId: string; at: string; simulated: boolean; composeHash: string; checks?: string[]; chain?: ChainInfo }
  | { state: "blocked"; failures: string[]; at: string };
type ChainInfo = { network: string; registry: string; explorer: string; tx?: string; note?: string };
type Step = { label: string; state: "todo" | "doing" | "done" | "failed" };
type Job = { kind: "on" | "off"; steps: Step[]; error: string | null; done: boolean };
type Control = { mode: "local" | "simulated" | "real"; job: Job | null; chain?: { on: boolean; network: string } };

export type EnclaveView = { st: "ok" | "wait" | "off" | "idle"; label: string; title: string };

let link: LinkState | null = null;
let control: Control | null = null;
let open = false;
let checking = false;
let restarting = false;
let changed: () => void = () => {};
let sig = "";

const esc = (v: string): string =>
  v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
const when = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
const running = (): boolean => control?.job != null && !(control.job.done && control.job.error !== null) && !control.job.done;
const busy = (): boolean => running() || restarting || (control?.job?.done === true && control.job.error === null);

export function enclaveView(): EnclaveView | null {
  if (busy()) return { st: "wait", label: control?.job?.kind === "off" ? "Leaving enclave…" : "Moving into enclave…", title: "Warmline is moving your data. It restarts when done." };
  if (!IN_ENCLAVE) {
    if (!control) return null; // no launcher to ask (e.g. a plain web build): nothing to offer
    return { st: "idle", label: "Private enclave: Off", title: "Your data is in Convex on this computer. Click to move it into a private enclave." };
  }
  const s = link;
  if (s === null) return { st: "off", label: "Enclave offline", title: "Warmline can't reach its enclave link, so nothing is being sent." };
  if (s.state === "verifying") return { st: "wait", label: "Checking enclave", title: "Verifying the enclave before any data is sent." };
  if (s.state === "blocked") return { st: "off", label: "Enclave unverified", title: `Nothing is being sent: ${s.failures[0] ?? ""}` };
  if (s.simulated) return { st: "wait", label: "Enclave (simulated)", title: "Rehearsal: the real enclave design, on this laptop with no TDX hardware. Click for the proof." };
  return { st: "ok", label: "Private enclave", title: "Hardware-sealed (Intel TDX) and verified. Click for the proof." };
}

async function poll(): Promise<void> {
  const ctl = fetch(CONTROL, { headers: { "x-warmline": "1" }, cache: "no-store" })
    .then((r) => (r.ok ? (r.json() as Promise<Control>) : null))
    .catch(() => null);
  const lnk = IN_ENCLAVE && !checking
    ? fetch(LINK_STATUS, { cache: "no-store" }).then((r) => r.json() as Promise<LinkState>).catch(() => null)
    : Promise.resolve(link);
  const [c, l] = await Promise.all([ctl, lnk]);

  // The launcher went away mid-restart: reload once it's back (web mode; the
  // Tauri window is replaced by the restart anyway).
  if (c === null && restarting) {
    for (;;) {
      await new Promise((r) => setTimeout(r, 2000));
      const back = await fetch(CONTROL, { headers: { "x-warmline": "1" } }).then((r) => r.ok).catch(() => false);
      if (back) return window.location.reload();
    }
  }
  if (c?.job?.done && c.job.error === null) restarting = true;
  control = c ?? control;
  if (!checking) link = l;
  const next = JSON.stringify([enclaveView(), control?.job, link?.state === "verified" ? link.at : link, open]);
  if (next !== sig) {
    sig = next;
    changed();
  }
}

export function watchEnclave(onChange: () => void): void {
  changed = onChange;
  void poll();
  window.setInterval(() => void poll(), 2_000);
}

export function toggleEnclavePanel(): void {
  open = !open;
  changed();
}

export async function recheckEnclave(): Promise<void> {
  checking = true;
  link = { state: "verifying" };
  changed();
  try {
    link = (await (await fetch(LINK_STATUS, { method: "POST", cache: "no-store" })).json()) as LinkState;
  } catch {
    link = null;
  } finally {
    checking = false;
    changed();
  }
}

/** "Move my data into the enclave" / "Turn off": hand the work to the launcher. */
export async function startEnclaveJob(kind: "on" | "off"): Promise<void> {
  try {
    const r = await fetch(`${CONTROL}/${kind}`, { method: "POST", headers: { "x-warmline": "1" } });
    control = (await r.json()) as Control;
  } catch {
    /* launcher not reachable; the panel keeps showing the button */
  }
  changed();
}

function steps(job: Job): string {
  const mark = { todo: "todo", doing: "doing", done: "yes", failed: "no" } as const;
  return `<ol class="encsteps">${job.steps.map((s) => `<li data-ok="${mark[s.state]}">${esc(s.label)}</li>`).join("")}</ol>
    ${job.error ? `<p class="encstop">${esc(job.error)}</p>` : ""}`;
}

export function enclavePanel(): string {
  const view = enclaveView();
  if (!open || !view) return "";
  const job = control?.job ?? null;
  let body: string;
  let actions = "";

  if (job && (busy() || job.error)) {
    body = steps(job);
    if (job.error) actions = `<button class="btn" data-act="enclave-${job.kind}">Try again</button>`;
    else body += `<p class="encnote">Warmline will restart by itself when this is done.</p>`;
  } else if (!IN_ENCLAVE) {
    body = `<p class="enclead">Keep your clients' data in a private enclave.</p>
      <ul>
        <li data-ok="yes">Sealed by the processor: not even the server's owner can read it</li>
        <li data-ok="yes">Warmline checks the enclave's proof before it sends anything, and every 15 minutes after</li>
        <li data-ok="yes">Your data moves in, and moves back if you turn it off</li>
        ${control?.chain?.on ? `<li data-ok="yes">Only code you approved on the ${esc(control.chain.network)} blockchain is trusted, and every check leaves a public receipt</li>` : ""}
      </ul>
      <p class="encnote">On this computer the enclave is simulated (free, no special hardware). On Intel TDX servers it's the real thing: <code>bun run tee:real up</code>.</p>`;
    actions = `<button class="btn" data-act="enclave-on">Move my data into the enclave</button>`;
  } else if (link?.state === "verified") {
    const chain = link.chain;
    body = `<ul>${(link.checks ?? []).map((c) => `<li data-ok="${/simulated/i.test(c) ? "sim" : "yes"}">${esc(c)}</li>`).join("")}</ul>
      ${chain?.note ? `<p class="encnote">On-chain ${esc(chain.note)}</p>` : ""}
      <p class="encnote">${link.simulated
        ? "Rehearsal: the production design on this laptop. On Intel TDX hardware the first line becomes a verified Intel signature."
        : "Your clients' data is only sent after all of these pass. Re-checked every 15 minutes."}</p>`;
    actions = `<button class="btn ghost" data-act="enclave-check"${checking ? " disabled" : ""}>${checking ? "Checking…" : "Check again"}</button>
      ${chain?.explorer ? `<button class="btn ghost" data-act="enclave-chain" data-url="${esc(chain.explorer)}">${chain.tx ? "View receipt on Etherscan" : "View on Etherscan"}</button>` : ""}
      <button class="btn ghost" data-act="enclave-off">Turn off</button>`;
  } else if (link?.state === "blocked") {
    body = `<p class="encstop">Nothing is being sent. The enclave failed:</p><ul>${link.failures.map((f) => `<li data-ok="no">${esc(f)}</li>`).join("")}</ul>`;
    actions = `<button class="btn ghost" data-act="enclave-check">Check again</button>`;
  } else {
    body = `<p class="encnote">${link ? "Checking the enclave…" : "Can't reach the enclave link."}</p>`;
  }

  const stamp = IN_ENCLAVE && link && link.state !== "verifying" && !busy() ? `<span>checked ${esc(when(link.at))}</span>` : "";
  return `<div class="encpop" role="dialog" aria-label="Private enclave">
      <div class="enchd"><b>${esc(view.label)}</b>${stamp}</div>
      ${body}
      ${actions ? `<div class="encacts">${actions}</div>` : ""}
    </div>`;
}
