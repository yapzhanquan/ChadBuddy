/**
 * bun run dev — every long-running process, in one terminal.
 *
 *   bun run dev         convex watch + bridge + the Tauri window
 *   bun run dev --web   the same, but a browser tab instead of Tauri
 *   bun run dev --no-bridge --no-convex   any part can be dropped
 *
 * There are three things that have to be running at once and no reason for
 * three terminals: `convex dev` pushes convex/ on save, the bridge holds the
 * Telegram socket, and the shell renders. Started separately they also stop
 * separately, which is how you end up with a bridge still ingesting into a
 * deployment the window in front of you is no longer reading.
 *
 * The web server is deliberately absent from that list. `tauri dev` runs
 * `bun run web` itself via beforeDevCommand in src-tauri/tauri.conf.json, so
 * starting it here too would put two servers on port 4321. `--web` swaps the
 * Tauri child for that same server rather than adding one. And beforeDevCommand
 * MUST stay `web`, not `dev`: this script is `dev` now, and a Tauri that calls
 * back into it would spawn another Tauri, forever.
 *
 * Output is prefixed rather than interleaved raw, because three processes
 * writing to one terminal is unreadable otherwise — and the prefix is the only
 * way to tell which of them is the one that failed.
 */

import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import type { FunctionReference } from "convex/server";
import { browserConvexUrl, convexUrl } from "./convex-url.ts";
import { whatsappEnv } from "../bridge/whatsapp/config.ts";
import { LINK_PORT, LINK_SITE_PORT, teeEnv } from "../tee/env.ts";
import { newJob, turnOff, turnOn, type Job } from "../tee/onboard.ts";
import { chainSummary } from "../tee/chain.ts";

type Spec = {
  tag: string;
  colour: string;
  cmd: string[];
  /** When this exits, bring everything down. The window is the session. */
  primary?: boolean;
};

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";

const flags = new Set(process.argv.slice(2));
/* The environment as Bun loaded it (.env.local included), before the enclave
   block below points anything at the link. Onboarding and restarts start
   from this, so turning the enclave off really returns to local. */
const baseEnv: Record<string, string | undefined> = { ...process.env };
const web = flags.has("--web");

/* ── preflight: the command decides what this machine can run ─────────
   One command for two developers and any machine state, so the command has
   to look before it leaps: install if never installed, say if git is
   behind, skip children whose prerequisites are missing (with the exact
   fix printed), and know when a demo override is active. Everything here
   degrades to a note, never a crash — the page with seed data is the
   floor, and the floor always runs. */

const say = (line: string): void => console.log(`${DIM}${line}${RESET}`);
const warn = (line: string): void => console.log(`[33m!${RESET} ${line}`);

async function run(cmd: string[], timeoutMs: number): Promise<{ out: string; code: number }> {
  const proc = Bun.spawn({ cmd, stdout: "pipe", stderr: "pipe", env: process.env });
  const killer = setTimeout(() => proc.kill(), timeoutMs);
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  clearTimeout(killer);
  return { out, code };
}

// First clone: node_modules missing means nothing below can even import.
if (!(await Bun.file("node_modules/convex/package.json").exists())) {
  say("first run — installing dependencies…");
  await run(["bun", "install"], 300_000);
}

// Behind origin? Say so; --pull acts on it (ff-only, so a diverged branch
// refuses cleanly instead of surprise-merging under uncommitted work).
try {
  await run(["git", "fetch", "--quiet"], 8_000);
  const behind = (await run(["git", "rev-list", "--count", "HEAD..@{upstream}"], 4_000)).out.trim();
  if (behind !== "" && behind !== "0") {
    if (flags.has("--pull")) {
      say(`${behind} commit(s) behind — pulling (ff-only)…`);
      const pulled = await run(["git", "pull", "--ff-only"], 30_000);
      if (pulled.code !== 0) warn("pull needs a merge — do it by hand, then restart");
    } else {
      warn(`${behind} commit(s) behind origin — git pull when convenient (or: bun run dev --pull)`);
    }
  }
} catch {
  /* offline, detached, or no upstream: none are dev-blocking */
}

/* ── private enclave (docs/TEE.md) ──────────────────────────────────────
   Only when .env.tee.local exists, which no fresh clone has, so a plain
   `git pull` keeps running on local Docker Convex exactly as before. When it
   does exist, tee/link.ts verifies the enclave first and everything (page,
   bridge, convex dev, seeding) is pointed at the link on 127.0.0.1:3220. If
   verification fails, nothing is sent: the link answers 503 until it passes.
   `--local` ignores the enclave for one run. */
let enclave: { proc: ReturnType<typeof Bun.spawn>; spec: Spec } | null = null;
const tee = teeEnv();
if (tee.configured && !flags.has("--local")) {
  const spec: Spec = { tag: "enclave", colour: "\x1b[92m", cmd: ["bun", "run", "tee/link.ts"] };
  const proc = Bun.spawn({ cmd: spec.cmd, stdout: "pipe", stderr: "pipe", env: process.env });
  enclave = { proc, spec };
  say(`private enclave ${tee.simulated ? "(SIMULATED) " : ""}configured, verifying before anything is sent…`);

  let state = "";
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline && state !== "verified" && state !== "blocked") {
    await Bun.sleep(1000);
    try {
      const res = await fetch(`http://127.0.0.1:${LINK_PORT}/__warmline_tee`);
      state = ((await res.json()) as { state: string }).state;
    } catch {
      /* link still starting */
    }
  }

  const link = `http://127.0.0.1:${LINK_PORT}`;
  process.env["CONVEX_SELF_HOSTED_URL"] = link;
  process.env["CONVEX_URL"] = link;
  process.env["CONVEX_SITE_URL"] = `http://127.0.0.1:${LINK_SITE_PORT}`;
  process.env["CONVEX_SELF_HOSTED_ADMIN_KEY"] = tee.adminKey;
  delete process.env["CONVEX_DEPLOYMENT"];

  if (state === "verified") {
    say(`enclave ${tee.simulated ? "SIMULATED (no TDX hardware)" : "verified"}: all data goes to it through the link`);
  } else {
    warn("the enclave did not verify, so nothing will be sent to it (details in the enclave lines below).");
    warn("the window opens without live data; the link keeps checking and opens by itself once it passes.");
    flags.add("--no-convex");
    flags.add("--no-bridge");
  }
}

const deployment = process.env["CONVEX_DEPLOYMENT"] ?? "";
const selfHosted = (process.env["CONVEX_SELF_HOSTED_URL"] ?? "") !== "";
const hasBackend = deployment !== "" || selfHosted;

const ownUrl =
  deployment !== ""
    ? `https://${deployment.includes(":") ? deployment.split(":").pop() : deployment}.convex.cloud`
    : "";
const demoOverride =
  !selfHosted &&
  ownUrl !== "" &&
  (process.env["CONVEX_URL"] ?? "") !== "" &&
  (process.env["CONVEX_URL"] ?? "").replace(new RegExp("/+$"), "") !== ownUrl;

if (!hasBackend) {
  warn("no Convex deployment configured — running seed-only.");
  warn("one-time setup: bunx convex dev   (interactive login, then Ctrl+C and rerun this)");
  flags.add("--no-convex");
  flags.add("--no-bridge");
}

if (demoOverride) {
  warn(`DEMO OVERRIDE: the page reads ${process.env["CONVEX_URL"]}`);
  warn("the bridge stays OFF so your Telegram cannot write into a teammate's database");
  flags.add("--no-convex"); // convex dev would push YOUR code at THEIR deployment
  flags.add("--no-bridge");
}

// The bridge needs at least one platform it can actually start. Telegram
// without a session would crash-loop asking for a login; WhatsApp needs its
// four required variables. Either one is enough.
if (!flags.has("--no-bridge")) {
  const telegram = await Bun.file(".tg/session.txt").exists();
  const whatsapp = whatsappEnv().state === "on";
  if (!telegram && !whatsapp) {
    warn("no Telegram session and no WhatsApp config — bridge skipped.");
    warn("one-time: bun run tg:spike   or set the WHATSAPP_* variables (bun run wa:check)");
    flags.add("--no-bridge");
  } else if (!telegram) {
    warn("no Telegram session — the bridge runs WhatsApp only. Telegram: bun run tg:spike");
  }
}

// What this deployment is armed with, so a missing key is a line here and
// not a mystery three features deep.
if (hasBackend && !demoOverride) {
  try {
    const { out } = await run(["bunx", "convex", "env", "list"], 10_000);
    const has = (name: string): boolean => out.includes(name);
    const bit = (label: string, on: boolean): string => `${label} ${on ? "✓" : "✗"}`;
    say(
      `armed: ${bit("agent", has("OPENAI_API_KEY") || has("AGENT_API_KEY"))} · ` +
        `${bit("calendar", has("GOOGLE_CLIENT_ID"))} · ` +
        `${bit("email", has("GMAIL_APP_PASSWORD"))} · ` +
        `${bit("phone", has("PHONE_WEBHOOK_TOKEN"))} · ` +
        `${bit("calls", has("CALL_INGEST_TOKEN"))}`,
    );
    if (!has("OPENAI_API_KEY") && !has("AGENT_API_KEY")) {
      warn("the AI is off — bunx convex env set OPENAI_API_KEY <key>  (ask a teammate for it)");
    }
  } catch {
    /* dashboard unreachable: the children will complain if it matters */
  }
}

if (flags.has("--preflight-only")) {
  say("preflight only — not starting anything.");
  process.exit(0);
}

/**
 * Seed the book if the deployment is empty — after convex has had a moment
 * to push the schema, retried because first-ever runs race the push. The
 * loader dedupes, so the worst cost of a retry is a fast no-op. Never runs
 * under a demo override: seeding a teammate's database is not this
 * machine's call.
 */
function autoSeedSoon(): void {
  if (!hasBackend || demoOverride) return;
  const target = convexUrl();
  if (target === "") return;
  void (async () => {
    const lookup = anyApi as unknown as Record<string, Record<string, unknown>>;
    const client = new ConvexHttpClient(target);
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 6_000 : 5_000));
      try {
        const rows = (await client.query(
          lookup["threads"]?.["list"] as FunctionReference<"query">,
          {},
        )) as unknown[];
        if (rows.length === 0) {
          say("backend is empty — loading the seeded threads…");
          await run(["bun", "run", "bridge/seed-load.ts"], 120_000);
          say("seeded.");
        }
        return;
      } catch {
        /* schema not pushed yet — try again */
      }
    }
  })();
}

const specs: Spec[] = [];

if (!flags.has("--no-convex")) {
  specs.push({ tag: "convex", colour: "\x1b[35m", cmd: ["bunx", "convex", "dev"] });
}

if (!flags.has("--no-bridge")) {
  specs.push({ tag: "bridge", colour: "\x1b[36m", cmd: ["bun", "run", "bridge/main.ts"] });
  /* WhatsApp's webhook needs a public address, and the tunnel hands each new
     one to Meta itself — so starting the app is the whole setup. */
  if (whatsappEnv().state === "on" && !flags.has("--no-tunnel")) {
    specs.push({ tag: "tunnel", colour: "\x1b[34m", cmd: ["bun", "run", "bridge/whatsapp/tunnel.ts"] });
  }
}

specs.push(
  web
    ? { tag: "web", colour: "\x1b[32m", cmd: ["bun", "run", "server.ts"], primary: true }
    : { tag: "tauri", colour: "\x1b[33m", cmd: ["bun", "run", "tauri:dev"], primary: true },
);

if (enclave) specs.unshift(enclave.spec);
const width = Math.max(...specs.map((s) => s.tag.length));

function write(spec: Spec, line: string): void {
  console.log(`${spec.colour}${spec.tag.padEnd(width)}${RESET} ${DIM}│${RESET} ${line}`);
}

/**
 * Prefix every line of a child's output.
 *
 * Buffered across chunks because a read boundary lands mid-line often enough to
 * matter — split naively and a stack trace arrives with its indentation and its
 * prefixes in the wrong places.
 */
async function pump(spec: Spec, stream: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!stream) return;
  const decoder = new TextDecoder();
  // A reader loop rather than `for await`: Bun iterates these fine at runtime,
  // but the DOM lib this project typechecks against declares no asyncIterator.
  const reader = stream.getReader();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) write(spec, line.replace(/\r$/, ""));
  }

  if (buffer !== "") write(spec, buffer);
}

const backend = browserConvexUrl();
console.log(`${DIM}warmline dev — ${specs.map((s) => s.tag).join(", ")}${RESET}`);
console.log(`${DIM}backend: ${backend === "" ? "none configured (seed only)" : backend}${RESET}`);
if (!web) console.log(`${DIM}the web server starts with tauri, via beforeDevCommand${RESET}`);
console.log("");

autoSeedSoon();

if (enclave) {
  void pump(enclave.spec, enclave.proc.stdout as ReadableStream<Uint8Array>);
  void pump(enclave.spec, enclave.proc.stderr as ReadableStream<Uint8Array>);
}

const running = specs.filter((spec) => spec !== enclave?.spec).map((spec) => {
  const proc = Bun.spawn({
    cmd: spec.cmd,
    stdout: "pipe",
    stderr: "pipe",
    // Inherited so .env.local, which Bun has already loaded, reaches the
    // children — the bridge reads CONVEX_URL from it and would otherwise have
    // no deployment to write to.
    env: process.env,
  });

  void pump(spec, proc.stdout);
  void pump(spec, proc.stderr);

  return { spec, proc };
});
if (enclave) running.unshift(enclave);

let stopping = false;

/* ── one-click enclave onboarding (the app's "Private enclave" pill) ──────
   The page asks; this process does the work (tee/onboard.ts), reports each
   step, then restarts itself in the new mode. Loopback only, and only
   Warmline's own window may ask: a custom header forces a CORS preflight,
   and the origin must be the app's. */
const CONTROL_PORT = 4398;
const APP_ORIGINS = new Set(["http://localhost:4321", "http://127.0.0.1:4321", "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]);
const mode = enclave ? (tee.simulated ? "simulated" : "real") : "local";
let job: Job | null = null;

/** Windows kills only the direct child; the window and web server are grandchildren. */
function killTree(proc: ReturnType<typeof Bun.spawn>): void {
  if (process.platform === "win32") Bun.spawnSync({ cmd: ["taskkill", "/PID", String(proc.pid), "/T", "/F"], stdout: "ignore", stderr: "ignore" });
  else proc.kill();
}

/** Stop every child, then run this same command again from the base env. */
async function relaunch(): Promise<never> {
  stopping = true;
  say("restarting Warmline in the new mode…");
  for (const { proc } of running) killTree(proc);
  await Promise.all(running.map(({ proc }) => proc.exited));
  control.stop(true);
  const args = process.argv.slice(2).filter((a) => a !== "--local");
  const next = Bun.spawn({ cmd: ["bun", "run", "scripts/dev.ts", ...args], env: baseEnv, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(await next.exited);
}

const control = Bun.serve({
  port: CONTROL_PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const origin = req.headers.get("origin") ?? "";
    const cors: Record<string, string> = APP_ORIGINS.has(origin)
      ? { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "x-warmline" }
      : {};
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!APP_ORIGINS.has(origin) || req.headers.get("x-warmline") !== "1") return new Response("forbidden", { status: 403 });

    const path = new URL(req.url).pathname;
    if (req.method === "POST" && (path === "/enclave/on" || path === "/enclave/off")) {
      const kind = path.endsWith("on") ? "on" : "off";
      const allowed = kind === "on" ? mode === "local" : mode !== "local";
      if (allowed && (job === null || (job.done && job.error !== null))) {
        const j = newJob(kind);
        job = j;
        say(kind === "on" ? "moving into the private enclave…" : "moving back to this computer…");
        void (kind === "on" ? turnOn(j, baseEnv) : turnOff(j, baseEnv)).then(() => {
          if (j.error === null) void relaunch();
          else warn(`enclave ${kind}: ${j.error}`);
        });
      }
    }
    return Response.json({ mode, job, chain: chainSummary() }, { headers: { ...cors, "cache-control": "no-store" } });
  },
});

/**
 * One Ctrl+C stops all of them.
 *
 * Without this the signal reaches this process and the children keep their
 * sockets — a bridge that outlives the terminal that started it is invisible
 * and still writing.
 */
function stop(): void {
  if (stopping) return;
  stopping = true;
  console.log(`\n${DIM}stopping…${RESET}`);
  for (const { proc } of running) proc.kill();
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await Promise.all(
  running.map(async ({ spec, proc }) => {
    const code = await proc.exited;
    if (stopping) return;

    // A non-primary child dying is worth saying loudly and worth surviving:
    // losing the bridge should not close the window someone is working in.
    if (spec.primary === true) {
      write(spec, `exited (${code}) — stopping the rest`);
      stop();
    } else {
      write(spec, `exited (${code}) — the others keep running`);
    }
  }),
);
