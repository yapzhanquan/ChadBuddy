/**
 * One-click onboarding into (and out of) the private enclave, driven from the
 * app. scripts/dev.ts runs these when the page asks, shows each step's
 * progress in the app, then restarts Warmline in the new mode.
 *
 * Turning on moves the advisor's data from local Docker Convex into the
 * enclave; turning off moves it back. The data lives in one place at a time,
 * and the copy only replaces anything after the export it comes from has
 * succeeded.
 *
 * The one-click path uses the simulated enclave (free, on this machine).
 * A real Phala enclave is set up from the terminal: bun run tee:real up.
 */

import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINK_PORT, LINK_SITE_PORT, teeEnv } from "./env.ts";
import { startLink } from "./link.ts";
import { verifyConfigured } from "./verify.ts";

export type Step = { label: string; state: "todo" | "doing" | "done" | "failed" };
export type Job = { kind: "on" | "off"; steps: Step[]; error: string | null; done: boolean };

type Env = Record<string, string | undefined>;
const LINK = `http://127.0.0.1:${LINK_PORT}`;

export function newJob(kind: "on" | "off"): Job {
  const labels =
    kind === "on"
      ? ["Start a private enclave", "Check its proof", "Install Warmline inside it", "Move your data in", "Restart in private mode"]
      : ["Move your data back to this computer", "Stop the enclave", "Restart on this computer"];
  return { kind, steps: labels.map((label) => ({ label, state: "todo" })), error: null, done: false };
}

async function sh(cmd: string[], env: Env, timeoutMs = 300_000): Promise<{ code: number; tail: string }> {
  const p = Bun.spawn({ cmd, env, stdout: "pipe", stderr: "pipe" });
  const killer = setTimeout(() => p.kill(), timeoutMs);
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  clearTimeout(killer);
  const lines = (o + e).split("\n").map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter((l) => l !== "");
  return { code, tail: lines.slice(-3).join(" · ") };
}

/** Env that points the convex CLI at one deployment and nothing else. */
function target(base: Env, url: string, adminKey: string): Env {
  const env: Env = { ...base, CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey };
  delete env["CONVEX_DEPLOYMENT"];
  delete env["CONVEX_URL"];
  return env;
}

async function step(job: Job, i: number, work: () => Promise<void>): Promise<void> {
  const s = job.steps[i]!;
  s.state = "doing";
  try {
    await work();
    s.state = "done";
  } catch (err) {
    s.state = "failed";
    job.error = (err as Error).message;
    throw err;
  }
}

/** Move data from one deployment to another: export first, replace only after. */
async function moveData(from: Env, to: Env): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "warmline-move-"));
  const zip = join(dir, "snapshot.zip");
  try {
    const out = await sh(["bunx", "convex", "export", "--path", zip], from);
    // On Windows the CLI can crash while exiting (a libuv assertion) AFTER it
    // has written the snapshot, so the file is the proof, not the exit code.
    const saved = existsSync(zip) && statSync(zip).size > 0 && /Downloaded snapshot export/.test(out.tail);
    if (!saved) throw new Error(`couldn't read your data: ${out.tail}`);
    const into = await sh(["bunx", "convex", "import", "--replace-all", "-y", zip], to);
    // Same Windows exit crash as above: a reported import counts as done.
    if (into.code !== 0 && !/(Added|Imported) \d+|import(ed)? .*success/i.test(into.tail)) throw new Error(`couldn't write your data: ${into.tail}`);
  } finally {
    // The snapshot holds client conversations: never leave it on disk.
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Local -> simulated enclave. `base` is the environment from before any enclave override. */
export async function turnOn(job: Job, base: Env): Promise<void> {
  const localUrl = base["CONVEX_SELF_HOSTED_URL"] ?? "";
  const localKey = base["CONVEX_SELF_HOSTED_ADMIN_KEY"] ?? "";
  try {
    await step(job, 0, async () => {
      const up = await sh(["bun", "run", "tee/sim.ts", "up"], base);
      if (up.code !== 0) throw new Error(/docker/i.test(up.tail) ? "Docker isn't running. Start Docker Desktop and try again." : up.tail);
    });

    const tee = teeEnv();
    const link = startLink({ remote: tee.url, token: tee.token, port: LINK_PORT, sitePort: LINK_SITE_PORT, verify: verifyConfigured, log: () => {} });
    try {
      await step(job, 1, async () => {
        const s = await link.check();
        if (s.state !== "verified") throw new Error(`the enclave failed its check: ${s.state === "blocked" ? s.failures[0] : s.state}`);
      });
      await step(job, 2, async () => {
        const push = await sh(["bunx", "convex", "deploy", "--codegen", "disable"], target(base, LINK, tee.adminKey));
        if (push.code !== 0) throw new Error(`couldn't install Warmline in the enclave: ${push.tail}`);
      });
      await step(job, 3, async () => {
        if (localUrl === "" || localKey === "") return; // nothing local to move: the enclave starts empty
        await moveData(target(base, localUrl, localKey), target(base, LINK, tee.adminKey));
      });
    } finally {
      link.stop();
    }
    job.steps[4]!.state = "doing";
    job.done = true;
  } catch {
    job.done = true;
  }
}

/** Enclave -> local. Runs while dev.ts's own link is up on 3220. */
export async function turnOff(job: Job, base: Env): Promise<void> {
  const tee = teeEnv();
  const localUrl = base["CONVEX_SELF_HOSTED_URL"] ?? "";
  const localKey = base["CONVEX_SELF_HOSTED_ADMIN_KEY"] ?? "";
  try {
    await step(job, 0, async () => {
      if (localUrl === "" || localKey === "") throw new Error("no local Convex configured to move the data back into");
      await moveData(target(base, LINK, tee.adminKey), target(base, localUrl, localKey));
    });
    await step(job, 1, async () => {
      const cmd = tee.simulated ? ["bun", "run", "tee/sim.ts", "down"] : ["bun", "run", "tee/real.ts", "local"];
      const r = await sh(cmd, base);
      if (r.code !== 0) throw new Error(r.tail);
    });
    job.steps[2]!.state = "doing";
    job.done = true;
  } catch {
    job.done = true;
  }
}
