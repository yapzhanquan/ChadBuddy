/**
 * Check an advisor's enclave from this machine.
 *
 *   bun run tee:verify                  verify, print the verdict
 *   bun run tee:verify --show-scripts   also print any launch script to review
 *
 * Steps (Phala's verify-attestation guide, adapted):
 *   1. a fresh 32-byte challenge, made here
 *   2. GET <enclave>/__tee/attest?nonce=…  -> hardware evidence + app config
 *   3. the official dstack verifier, run HERE, pinned by digest, checks the
 *      Intel signature chain, the boot measurements and the OS image
 *   4. tee/policy.ts checks what only we can: our challenge, our app, our
 *      compose file, logs private, nothing injected
 *
 * Fail closed: any error is a failed verification, never a pass.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { checkEvidence, scriptsOf, sha256Hex, type Policy, type Verdict, type VerifierResult } from "./policy.ts";
import { teeEnv } from "./env.ts";
import { chainEnv, chainGuard, type ChainInfo } from "./chain.ts";

/** dstack-verifier 0.6.1, the digest Phala's own verify-attestation skill pins. */
export const VERIFIER_IMAGE =
  "ghcr.io/dstack-tee/dstack-verifier@sha256:9f2c07a94efd3d8a1a89268e5faa35e91e3cb345b9c4ab859c86d35142f4f788";

export type RunVerifier = (attestation: string) => Promise<VerifierResult>;

/** The verifier as a one-shot container: nothing to install, nothing left running. */
export const dockerVerifier: RunVerifier = async (attestation) => {
  const dir = await mkdtemp(join(tmpdir(), "warmline-attest-"));
  try {
    await writeFile(join(dir, "evidence.json"), JSON.stringify({ attestation }));
    const proc = Bun.spawn({
      cmd: ["docker", "run", "--rm", "--mount", `type=bind,src=${dir},dst=/evidence,readonly`, VERIFIER_IMAGE, "--verify", "/evidence/evidence.json"],
      stdout: "pipe",
      stderr: "pipe",
    });
    const killer = setTimeout(() => proc.kill(), 180_000);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    clearTimeout(killer);
    const start = out.indexOf("{");
    if (start === -1) return { is_valid: false, reason: (err.trim().split("\n").pop() ?? "verifier produced no result").slice(0, 300) };
    return JSON.parse(out.slice(start)) as VerifierResult;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** A verifier already running as a service (TEE_VERIFIER_URL=http://127.0.0.1:8080). */
export function httpVerifier(base: string): RunVerifier {
  return async (attestation) => {
    const res = await fetch(`${base.replace(/\/+$/, "")}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attestation }),
      signal: AbortSignal.timeout(120_000),
    });
    return (await res.json()) as VerifierResult;
  };
}

export type VerifyOptions = {
  url: string;
  appId: string;
  policy: Policy;
  composeFile: string;
  verifier: RunVerifier;
  /** Sees the app config before the verifier runs (simulated mode only). */
  onCompose?: (appCompose: string) => void;
};

/** evidenceHash: sha256 of the hardware evidence, the only part that goes on-chain. */
export type Outcome = Verdict & { appCompose?: string; simulated?: boolean; evidenceHash?: string; chain?: ChainInfo };

/** What tee/sim-dstack.ts calls itself. Never accepted outside simulated mode. */
export const SIM_APP_ID = "5100000000000000000000000000000000000001";
const SIM_OS = "0".repeat(64);

/**
 * Simulated mode's verifier. There is no Intel signature to check, so it
 * only decodes the stand-in evidence; every Warmline rule in policy.ts still
 * runs on it unchanged (freshness, app id, compose bytes, logs, env).
 */
export function simVerifier(appCompose: () => string): RunVerifier {
  return async (attestation) => {
    const e = JSON.parse(Buffer.from(attestation, "hex").toString("utf8")) as { simulated?: boolean; report_data?: string; app_id?: string };
    if (e.simulated !== true) return { is_valid: false, reason: "not simulated evidence" };
    return {
      is_valid: true,
      details: {
        quote_verified: true,
        event_log_verified: true,
        os_image_hash_verified: true,
        os_image_is_dev: false,
        tee_variant: "simulated",
        report_data: e.report_data,
        tcb_status: "UpToDate",
        advisory_ids: [],
        key_provider: { name: "kms" },
        app_info: { app_id: e.app_id, compose_hash: sha256Hex(appCompose()), os_image_hash: SIM_OS },
      },
    };
  };
}

export function simPolicy(p: Policy): Policy {
  return { ...p, teeVariants: ["simulated"], osImageHashes: [SIM_OS], initScriptHashes: [], bindHostToApp: false };
}

export async function verifyEnclave(o: VerifyOptions): Promise<Outcome> {
  const nonce = randomBytes(32).toString("hex");
  let attestation: string;
  let appCompose: string;
  try {
    const res = await fetch(`${o.url.replace(/\/+$/, "")}/__tee/attest?nonce=${nonce}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return { ok: false, failures: [`enclave answered ${res.status} to the attestation request`] };
    const body = (await res.json()) as { attestation?: unknown; app_compose?: unknown };
    if (typeof body.attestation !== "string" || typeof body.app_compose !== "string") {
      return { ok: false, failures: ["enclave sent no evidence"] };
    }
    attestation = body.attestation;
    appCompose = body.app_compose;
  } catch (err) {
    return { ok: false, failures: [`enclave unreachable: ${(err as Error).message}`] };
  }

  o.onCompose?.(appCompose);
  let result: VerifierResult;
  try {
    result = await o.verifier(attestation);
  } catch (err) {
    return { ok: false, failures: [`verifier failed to run: ${(err as Error).message}`], appCompose };
  }

  const verdict = checkEvidence({ nonce, result, appCompose, appId: o.appId, url: o.url, composeFile: o.composeFile }, o.policy);
  return verdict.ok ? { ...verdict, appCompose, evidenceHash: sha256Hex(attestation) } : { ...verdict, appCompose };
}

export async function loadPolicy(): Promise<Policy> {
  return (await Bun.file(new URL("./policy.json", import.meta.url)).json()) as Policy;
}

export async function loadComposeFile(): Promise<string> {
  return Bun.file(new URL("./docker-compose.tee.yml", import.meta.url)).text();
}

/**
 * Verify using this machine's .env.tee.local. Used by the CLI and link.ts.
 * When .env.chain.local turns the blockchain on, a passing enclave must also
 * be approved on-chain (tee/chain.ts). { chain: false } skips that, for
 * `tee:chain approve`, which needs the hash before it is approved.
 */
export async function verifyConfigured(opts: { chain?: boolean } = {}): Promise<Outcome> {
  const outcome = await verifyHardware();
  if (opts.chain === false || !outcome.ok) return outcome;
  return chainGuard(outcome, chainEnv());
}

async function verifyHardware(): Promise<Outcome> {
  const env = teeEnv();
  if (!env.url || !env.appId) {
    return { ok: false, failures: ["WARMLINE_TEE_URL and WARMLINE_TEE_APP_ID must be set in .env.tee.local"] };
  }
  if (env.simulated) {
    if (env.appId !== SIM_APP_ID) return { ok: false, failures: ["simulated mode is only for the local stand-in enclave"] };
    let seen = "";
    const run = simVerifier(() => seen);
    const outcome = await verifyEnclave({
      url: env.url,
      appId: env.appId,
      policy: simPolicy(await loadPolicy()),
      composeFile: await loadComposeFile(),
      verifier: run,
      onCompose: (c) => (seen = c),
    });
    return { ...outcome, simulated: true };
  }
  const verifierUrl = process.env["TEE_VERIFIER_URL"] ?? "";
  return verifyEnclave({
    url: env.url,
    appId: env.appId,
    policy: await loadPolicy(),
    composeFile: await loadComposeFile(),
    verifier: verifierUrl !== "" ? httpVerifier(verifierUrl) : dockerVerifier,
  });
}

/**
 * --approve-os: record this enclave's OS image in tee/policy.json, but only
 * when that is the ONE thing still failing. Compare the printed hash with the
 * dstack release Phala reports (bunx phala os-images) before committing it.
 */
async function approveOs(outcome: Outcome): Promise<boolean> {
  if (outcome.ok) return false;
  const pending = outcome.failures.filter((f) => !f.startsWith("no OS image approved yet") && !f.includes("is not in tee/policy.json"));
  const hash = outcome.failures.join(" ").match(/\b([0-9a-f]{64})\b/)?.[1];
  if (pending.length > 0 || !hash) {
    console.log("not approving: other checks fail too, so this enclave is not trusted yet.");
    return false;
  }
  const policy = await loadPolicy();
  policy.osImageHashes = [...new Set([...policy.osImageHashes, hash])];
  await Bun.write(new URL("./policy.json", import.meta.url), JSON.stringify(policy, null, 2) + "\n");
  console.log(`approved OS image ${hash} in tee/policy.json. Commit it so every checkout trusts the same image.`);
  return true;
}

if (import.meta.main) {
  let outcome = await verifyConfigured();
  if (process.argv.includes("--approve-os") && (await approveOs(outcome))) outcome = await verifyConfigured();
  if (outcome.ok && outcome.simulated) {
    console.log("~ SIMULATED enclave passed every Warmline check (no TDX hardware, no Intel signature)");
  } else if (outcome.ok) {
    console.log("✓ enclave verified");
    console.log(`  app        ${outcome.appId}`);
    console.log(`  compose    ${outcome.composeHash}  (= tee/docker-compose.tee.yml)`);
    console.log(`  OS image   ${outcome.osImageHash}`);
  } else {
    console.log("✗ enclave NOT verified. Warmline will not send it any data.");
    for (const f of outcome.failures) console.log(`  - ${f}`);
  }
  if (process.argv.includes("--show-scripts") && outcome.appCompose) {
    for (const s of scriptsOf(outcome.appCompose)) {
      console.log(`\n--- launch script ${sha256Hex(s)} ---\n${s}\n--- end ---`);
    }
  }
  process.exit(outcome.ok ? 0 : 1);
}
