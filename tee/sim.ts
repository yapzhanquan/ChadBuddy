/**
 * A simulated enclave on this machine: free, offline, for rehearsals.
 *
 *   bun run tee:sim up      start it; `bun run dev` then uses it
 *   bun run tee:sim down    stop it and go back to local Convex (data kept)
 *   bun run tee:sim wipe    stop it and delete its data
 *
 * It runs the SAME measured tee/docker-compose.tee.yml (Convex behind the gate,
 * only the gate published) plus tee/sim-dstack.ts standing in for the TDX
 * hardware. Everything Warmline checks is checked. Only the Intel signature is
 * missing, because a laptop CPU cannot make one, and the app says "simulated"
 * wherever it shows the enclave's status.
 */

import { existsSync, unlinkSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { BUN_IMAGE, checkCompose } from "./compose.ts";
import { LOCAL_FILE, readEnvFile, teeEnv } from "./env.ts";
import { SIM_APP_ID, loadComposeFile, loadPolicy } from "./verify.ts";

const PROJECT = "warmline-tee-sim";
const SIM_SECRETS = ".env.tee.sim";
const GATE = "http://127.0.0.1:8000";

function sh(cmd: string[], quiet = false): { code: number; out: string } {
  const p = Bun.spawnSync({ cmd, stdout: "pipe", stderr: "pipe" });
  const out = p.stdout.toString() + p.stderr.toString();
  if (!quiet && p.exitCode !== 0) console.error(out.trim());
  return { code: p.exitCode ?? 1, out };
}

/** The app config a real deploy produces (docs/TEE.md's deploy flags). */
export function simAppCompose(composeFile: string): string {
  return JSON.stringify({
    manifest_version: 2,
    name: "warmline-sim",
    runner: "docker-compose",
    docker_compose_file: composeFile,
    kms_enabled: true,
    gateway_enabled: true,
    public_logs: false,
    public_sysinfo: false,
    local_key_provider_enabled: false,
    allowed_envs: ["INSTANCE_SECRET", "WARMLINE_GATE_TOKEN"],
    no_instance_id: false,
    secure_time: true,
  });
}

async function simDstackCode(): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "sim-dstack.ts")], target: "bun", format: "esm" });
  if (!built.success || !built.outputs[0]) throw new Error("could not bundle sim-dstack.ts");
  return (await built.outputs[0].text()).replace(/\r\n/g, "\n");
}

function overrideYaml(code: string, appCompose: string): string {
  const body = code
    .replace(/\$/g, "$$$$")
    .split("\n")
    .map((l) => (l === "" ? "" : `        ${l}`))
    .join("\n");
  return `services:
  gate:
    ports: !override
      - "127.0.0.1:8000:8000"
    environment:
      - DSTACK_SIMULATOR_ENDPOINT=http://dstack-sim:8090
  dstack-sim:
    image: ${BUN_IMAGE}
    restart: unless-stopped
    environment:
      - SIM_APP_ID=${SIM_APP_ID}
      - APP_COMPOSE_B64=${Buffer.from(appCompose).toString("base64")}
    entrypoint: ["bun", "-e"]
    command:
      - |
${body}
`;
}

function compose(overridePath: string | null, args: string[]): string[] {
  const files = ["-f", "tee/docker-compose.tee.yml", ...(overridePath ? ["-f", overridePath] : [])];
  return ["docker", "compose", "-p", PROJECT, ...files, "--env-file", SIM_SECRETS, ...args];
}

async function waitFor(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return true;
    await Bun.sleep(1500);
  }
  return false;
}

async function up(): Promise<void> {
  if (existsSync(LOCAL_FILE) && !teeEnv().simulated) {
    console.error(`${LOCAL_FILE} points at a REAL enclave; run bun run tee:real local first.`);
    process.exit(1);
  }
  const composeFile = await loadComposeFile();
  const problems = checkCompose(composeFile, (await loadPolicy()).allowedEnvs);
  if (problems.length > 0) {
    console.error("compose check failed; run bun run tee:compose first:\n  - " + problems.join("\n  - "));
    process.exit(1);
  }

  // Secrets for the simulated instance, kept so its data survives restarts.
  const sealed = readEnvFile(SIM_SECRETS) ?? {};
  const secret = sealed["INSTANCE_SECRET"] ?? randomBytes(32).toString("hex");
  const token = sealed["WARMLINE_GATE_TOKEN"] ?? randomBytes(32).toString("hex");
  writeFileSync(SIM_SECRETS, `INSTANCE_SECRET=${secret}\nWARMLINE_GATE_TOKEN=${token}\n`);

  const dir = mkdtempSync(join(tmpdir(), "warmline-sim-"));
  try {
    const override = join(dir, "sim.override.yml");
    writeFileSync(override, overrideYaml(await simDstackCode(), simAppCompose(composeFile)));
    console.log("starting the simulated enclave (Convex + gate + stand-in dstack)…");
    if (sh(compose(override, ["up", "-d", "--wait", "--wait-timeout", "120"])).code !== 0) process.exit(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const ready = await waitFor(async () => (await fetch(`${GATE}/version`, { headers: { "x-warmline-gate": token } })).ok, 90_000);
  if (!ready) {
    console.error("the gate did not reach Convex within 90s (docker compose -p warmline-tee-sim logs)");
    process.exit(1);
  }

  const keyOut = sh(compose(null, ["exec", "-T", "backend", "./generate_admin_key.sh"]), true).out;
  const adminKey = keyOut.match(/warmline\|[0-9a-f]+/)?.[0] ?? "";
  if (adminKey === "") {
    console.error("could not generate the Convex admin key for the simulated instance");
    process.exit(1);
  }

  writeFileSync(
    LOCAL_FILE,
    [
      "# Written by `bun run tee:sim up`. SIMULATED enclave: no TDX hardware.",
      "# `bun run tee:sim down` removes this file and returns to local Convex.",
      "WARMLINE_TEE_MODE=simulated",
      `WARMLINE_TEE_URL=${GATE}`,
      `WARMLINE_TEE_APP_ID=${SIM_APP_ID}`,
      `WARMLINE_GATE_TOKEN=${token}`,
      `CONVEX_TEE_ADMIN_KEY=${adminKey}`,
      "",
    ].join("\n"),
  );
  console.log("simulated enclave is up. `bun run dev` will now verify it and use it.");
}

function down(wipe: boolean): void {
  if (existsSync(SIM_SECRETS)) sh(compose(null, ["down", ...(wipe ? ["-v"] : [])]));
  if (teeEnv().simulated && existsSync(LOCAL_FILE)) unlinkSync(LOCAL_FILE);
  if (wipe && existsSync(SIM_SECRETS)) unlinkSync(SIM_SECRETS);
  console.log(wipe ? "simulated enclave stopped and its data deleted." : "simulated enclave stopped (data kept). Back to local Convex.");
}

if (import.meta.main) {
  const cmd = process.argv[2] ?? "";
  if (cmd === "up") await up();
  else if (cmd === "down") down(false);
  else if (cmd === "wipe") down(true);
  else {
    console.log("usage: bun run tee:sim up | down | wipe");
    process.exit(1);
  }
}
