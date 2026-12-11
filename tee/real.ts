/**
 * A real enclave on Phala Cloud (Intel TDX). Phala's free sign-up credit
 * covers a demo; see docs/TEE.md for what it costs after that.
 *
 *   bun run tee:real up        deploy + use, in one step (the day before a demo)
 *   bun run tee:real down      delete it and go back to local (after the demo)
 *
 *   bun run tee:real secrets   make this advisor's two secrets (once)
 *   bun run tee:real deploy    create the enclave on Phala (asks Phala to log in)
 *   bun run tee:real use       point `bun run dev` at it
 *   bun run tee:real local     back to local Docker Convex (enclave keeps running)
 *   bun run tee:real stop      pause the enclave
 *   bun run tee:real delete    delete the enclave and its data on Phala
 *
 * Files (all gitignored, never printed):
 *   .env.tee.sealed  INSTANCE_SECRET, WARMLINE_GATE_TOKEN; encrypted by the
 *                    phala CLI before upload, decrypted only inside the enclave
 *   .env.tee.real    this machine's side: token, admin key, address, app id
 *   .env.tee.local   whichever enclave `bun run dev` uses right now
 */

import { copyFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { CONVEX_IMAGE, checkCompose } from "./compose.ts";
import { LOCAL_FILE, SEALED_FILE, readEnvFile, teeEnv } from "./env.ts";
import { loadComposeFile, loadPolicy } from "./verify.ts";

const REAL_FILE = ".env.tee.real";
const NAME = process.env["WARMLINE_ENCLAVE_NAME"] ?? "warmline-enclave";

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

async function run(cmd: string[], opts: { capture?: boolean } = {}): Promise<{ code: number; out: string }> {
  const p = Bun.spawn({ cmd, stdout: opts.capture ? "pipe" : "inherit", stderr: opts.capture ? "pipe" : "inherit", stdin: "inherit" });
  const out = opts.capture ? (await new Response(p.stdout).text()) + (await new Response(p.stderr as ReadableStream).text()) : "";
  return { code: await p.exited, out };
}

function writeReal(values: Record<string, string>): void {
  const lines = [
    "# This machine's side of the REAL enclave. Written by tee/real.ts. Never commit.",
    ...Object.entries(values).map(([k, v]) => `${k}=${v}`),
    "",
  ];
  writeFileSync(REAL_FILE, lines.join("\n"));
}

async function secrets(): Promise<void> {
  if (existsSync(SEALED_FILE)) die(`${SEALED_FILE} already exists; not replacing it (its secret unlocks the enclave's data).`);
  const secret = randomBytes(32).toString("hex");
  const token = randomBytes(32).toString("hex");
  writeFileSync(SEALED_FILE, `INSTANCE_SECRET=${secret}\nWARMLINE_GATE_TOKEN=${token}\n`);

  // The admin key derives from the secret alone, so it is made here, offline,
  // with the exact image the enclave runs.
  const gen = await run(["docker", "run", "--rm", "--env-file", SEALED_FILE, "-e", "INSTANCE_NAME=warmline", "--entrypoint", "./generate_admin_key.sh", CONVEX_IMAGE], { capture: true });
  const adminKey = gen.out.match(/warmline\|[0-9a-f]+/)?.[0] ?? "";
  if (adminKey === "") die("could not generate the Convex admin key (is Docker running?)");
  writeReal({ WARMLINE_TEE_MODE: "real", WARMLINE_TEE_URL: "", WARMLINE_TEE_APP_ID: "", WARMLINE_GATE_TOKEN: token, CONVEX_TEE_ADMIN_KEY: adminKey });
  console.log(`wrote ${SEALED_FILE} and ${REAL_FILE} (values not shown). Next: bun run tee:real deploy`);
}

async function deploy(): Promise<void> {
  if (!existsSync(SEALED_FILE) || !existsSync(REAL_FILE)) die("run bun run tee:real secrets first");
  const problems = checkCompose(await loadComposeFile(), (await loadPolicy()).allowedEnvs);
  if (problems.length > 0) die("compose check failed:\n  - " + problems.join("\n  - "));

  console.log(`creating "${NAME}" on Phala: tdx.small, private logs, sealed secrets…`);
  const deployed = await run([
    "bunx", "phala", "deploy",
    "-n", NAME,
    "-c", "tee/docker-compose.tee.yml",
    "-e", SEALED_FILE,
    "-t", "tdx.small", // the smallest, cheapest size; enough for one advisor
    "--kms", "phala",
    "--no-public-logs", // Phala's default is PUBLIC logs; ours carry client data
    "--no-public-sysinfo",
    "--no-listed",
    "--wait",
  ]);
  if (deployed.code !== 0) die("phala deploy failed (see above). Not logged in? bunx phala login");

  const info = await run(["bunx", "phala", "cvms", "get", NAME, "--json"], { capture: true });
  const appId = info.out.match(/"app_id"\s*:\s*"(?:0x)?([0-9a-f]{40})"/i)?.[1]?.toLowerCase() ?? "";
  const url = appId ? (info.out.match(new RegExp(`https://${appId}-[0-9]+[a-z]*\\.[a-z0-9.-]+`, "i"))?.[0] ?? "") : "";
  const gateUrl = url.replace(new RegExp(`(https://${appId})-[0-9]+`, "i"), "$1-8000");

  const real = readEnvFile(REAL_FILE) ?? {};
  writeReal({ ...real, WARMLINE_TEE_URL: gateUrl, WARMLINE_TEE_APP_ID: appId });
  if (appId === "" || gateUrl === "") {
    console.log(`deployed, but could not read its address. Copy the app id and the "-8000" URL from the Phala dashboard into ${REAL_FILE}.`);
  } else {
    console.log(`deployed: app ${appId}\n  gate ${gateUrl}`);
  }
  console.log("Next: bun run tee:real use   (the first check will ask you to approve the OS image; see docs/TEE.md)");
}

function use(): void {
  const real = readEnvFile(REAL_FILE);
  if (!real || !real["WARMLINE_TEE_URL"] || !real["WARMLINE_TEE_APP_ID"]) die(`no deployed enclave in ${REAL_FILE}; run bun run tee:real deploy`);
  if (teeEnv().simulated) die("the simulated enclave is active: bun run tee:sim down first");
  copyFileSync(REAL_FILE, LOCAL_FILE);
  console.log("bun run dev now verifies and uses the real enclave. Check it first: bun run tee:verify");
}

function local(): void {
  const cur = teeEnv();
  if (existsSync(LOCAL_FILE) && !cur.simulated) unlinkSync(LOCAL_FILE);
  console.log("bun run dev is back on local Docker Convex. (The enclave is still running: bun run tee:real stop)");
}

async function remove(): Promise<number> {
  const r = await run(["bunx", "phala", "cvms", "delete", NAME, "--yes"]);
  if (r.code === 0) {
    if (existsSync(LOCAL_FILE) && !teeEnv().simulated) unlinkSync(LOCAL_FILE);
    const real = readEnvFile(REAL_FILE) ?? {};
    writeReal({ ...real, WARMLINE_TEE_URL: "", WARMLINE_TEE_APP_ID: "" });
    console.log("enclave deleted; no more credit is used. bun run dev is on local Docker Convex.");
  }
  return r.code;
}

if (import.meta.main) {
  const cmd = process.argv[2] ?? "";
  if (cmd === "up") {
    if (!existsSync(SEALED_FILE)) await secrets();
    await deploy();
    if (teeEnv().simulated) await run(["bun", "run", "tee/sim.ts", "down"]);
    use();
  } else if (cmd === "down") process.exit(await remove());
  else if (cmd === "secrets") await secrets();
  else if (cmd === "deploy") await deploy();
  else if (cmd === "use") use();
  else if (cmd === "local") local();
  else if (cmd === "stop") process.exit((await run(["bunx", "phala", "cvms", "stop", NAME])).code);
  else if (cmd === "delete") process.exit(await remove());
  else die("usage: bun run tee:real up | down | secrets | deploy | use | local | stop | delete");
}
