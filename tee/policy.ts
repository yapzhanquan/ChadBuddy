/**
 * Warmline's trust policy: what a verified enclave must also BE before the
 * advisor's machine hands it the access token.
 *
 * The official dstack verifier answers "is this genuine TDX hardware running a
 * genuine dstack image, and what did it measure?". It deliberately does not
 * answer "is that what I approved?" (its README: "is_valid does not apply your
 * release allowlist or TCB policy"). This file does, following Phala's
 * verify-attestation guide field by field, plus the checks only Warmline can
 * make: the measured compose file is byte-for-byte the one in this repo, logs
 * are not public, and the host cannot inject configuration.
 *
 * Pure: no I/O, so every rule is unit-tested in policy.test.ts.
 */

import { createHash } from "node:crypto";

export type Policy = {
  /** dstack-tdx on Phala; dstack-gcp-tdx if dstack runs on Google Cloud. */
  teeVariants: string[];
  requireTcbUpToDate: boolean;
  allowedAdvisories: string[];
  /** Approved dstack OS images (sha256, hex). Empty = nothing approved yet. */
  osImageHashes: string[];
  /** Approved pre-launch / init scripts (sha256 of each, hex). */
  initScriptHashes: string[];
  /** The only variables the host may inject: the two sealed secrets. */
  allowedEnvs: string[];
  /** Require the address to name the app (<app_id>-<port>.…). Off only when simulated. */
  bindHostToApp?: boolean;
};

/** The subset of dstack-verifier's output this policy reads. */
export type VerifierResult = {
  is_valid?: boolean;
  reason?: string | null;
  details?: {
    quote_verified?: boolean;
    event_log_verified?: boolean;
    os_image_hash_verified?: boolean;
    os_image_is_dev?: boolean | null;
    tee_variant?: string;
    report_data?: string;
    tcb_status?: string;
    advisory_ids?: string[];
    key_provider?: { name?: string; id?: string } | null;
    app_info?: {
      app_id?: string;
      compose_hash?: string;
      os_image_hash?: string;
    };
  };
};

export type Evidence = {
  nonce: string;
  result: VerifierResult;
  /** The verbatim app_compose.json the enclave reported. */
  appCompose: string;
  /** What this machine expects. */
  appId: string;
  url: string;
  composeFile: string;
};

export type Verdict =
  | { ok: true; appId: string; composeHash: string; osImageHash: string; checks: string[] }
  | { ok: false; failures: string[] };

const hex = (v: string | undefined): string => (v ?? "").toLowerCase().replace(/^0x/, "");
const lf = (s: string): string => s.replace(/\r\n/g, "\n");

export function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function scripts(compose: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["init_script", "pre_launch_script"]) {
    const v = compose[key];
    if (typeof v === "string" && v.trim() !== "") out.push(v);
    if (Array.isArray(v)) for (const s of v) if (typeof s === "string" && s.trim() !== "") out.push(s);
  }
  return out;
}

export function checkEvidence(e: Evidence, policy: Policy): Verdict {
  const fail: string[] = [];
  const d = e.result.details ?? {};
  const app = d.app_info ?? {};

  // 1. The hardware and dstack said yes.
  if (e.result.is_valid !== true) fail.push(`verifier rejected the evidence${e.result.reason ? `: ${e.result.reason}` : ""}`);
  if (d.quote_verified !== true) fail.push("hardware quote not verified");
  if (d.event_log_verified !== true) fail.push("event log not verified, so the app identity is unproven");
  if (d.os_image_hash_verified !== true) fail.push("OS image hash not bound to the boot measurement");

  // 2. Fresh: answers OUR challenge, not a recording of an old one.
  if (hex(d.report_data) !== hex(e.nonce) + "0".repeat(64)) fail.push("report_data does not carry this challenge (stale or replayed evidence)");

  // 3. The right kind of machine, patched.
  if (!policy.teeVariants.includes(d.tee_variant ?? "")) fail.push(`TEE type ${d.tee_variant ?? "unknown"} is not approved`);
  if (policy.requireTcbUpToDate && d.tcb_status !== "UpToDate") fail.push(`platform security patches: ${d.tcb_status ?? "unknown"} (UpToDate required)`);
  const advisories = (d.advisory_ids ?? []).filter((a) => !policy.allowedAdvisories.includes(a));
  if (advisories.length > 0) fail.push(`unapproved security advisories: ${advisories.join(", ")}`);

  // 4. Keys come from the KMS, so the disk key is bound to this app.
  if ((d.key_provider?.name ?? "").toLowerCase() !== "kms") fail.push(`key provider is ${d.key_provider?.name ?? "none"}, not kms (disk keys would not be sealed to this app)`);

  // 5. An OS image we approved.
  const os = hex(app.os_image_hash);
  if (d.os_image_is_dev === true) fail.push("development OS image (not hardened)");
  if (policy.osImageHashes.length === 0) fail.push(`no OS image approved yet; this one is ${os || "unknown"} (see docs/TEE.md, "Approve the OS image")`);
  else if (!policy.osImageHashes.map(hex).includes(os)) fail.push(`OS image ${os || "unknown"} is not in tee/policy.json`);

  // 6. The advisor's own enclave, at the address we are about to use.
  const appId = hex(app.app_id);
  if (appId === "" || appId !== hex(e.appId)) fail.push(`app id ${appId || "unknown"} is not this advisor's (${hex(e.appId)})`);
  let host = "";
  try {
    host = new URL(e.url).hostname.toLowerCase();
  } catch {
    fail.push(`WARMLINE_TEE_URL is not a URL: ${e.url}`);
  }
  // dstack's gateway routes <app_id>-<port>.<domain> to that app only, so the
  // address itself names the attested app.
  if (policy.bindHostToApp !== false && host !== "" && !host.startsWith(`${hex(e.appId)}-`)) fail.push(`the address ${host} does not route to app ${hex(e.appId)}`);

  // 7. Exactly the code in this repo.
  if (sha256Hex(e.appCompose) !== hex(app.compose_hash)) fail.push("the app config the enclave sent is not the one it measured");
  let compose: Record<string, unknown> = {};
  try {
    compose = JSON.parse(e.appCompose) as Record<string, unknown>;
  } catch {
    fail.push("app config is not JSON");
  }
  if (compose["runner"] !== "docker-compose") fail.push(`runner is ${String(compose["runner"])}, not docker-compose`);
  if (typeof compose["docker_compose_file"] !== "string" || lf(compose["docker_compose_file"]) !== lf(e.composeFile)) {
    fail.push("the running compose file differs from tee/docker-compose.tee.yml in this repo");
  }

  // 8. Nothing leaks and nothing is injected.
  if (compose["public_logs"] === true) fail.push("container logs are public (redeploy with --no-public-logs)");
  if (compose["kms_enabled"] !== true) fail.push("KMS is off, so the disk is not sealed to this app");
  if (compose["local_key_provider_enabled"] === true) fail.push("local key provider enabled (dev posture)");
  const kp = compose["key_provider"];
  if (typeof kp === "string" && kp.toLowerCase() !== "kms") fail.push(`app config key_provider is ${kp}`);
  const envs = Array.isArray(compose["allowed_envs"]) ? (compose["allowed_envs"] as unknown[]).map(String) : [];
  const extra = envs.filter((v) => !policy.allowedEnvs.includes(v));
  if (extra.length > 0) fail.push(`the host may inject unapproved variables: ${extra.join(", ")}`);
  for (const s of scripts(compose)) {
    const h = sha256Hex(s);
    if (!policy.initScriptHashes.map(hex).includes(h)) fail.push(`unreviewed launch script ${h} (bun run tee:verify --show-scripts, then approve in tee/policy.json)`);
  }

  if (fail.length > 0) return { ok: false, failures: fail };
  const simulated = d.tee_variant === "simulated";
  // What passed, in words an audience can follow. The panel in the app shows these.
  const checks = [
    simulated
      ? "Hardware signature: SIMULATED (this laptop has no TDX chip)"
      : `Genuine hardware: Intel's signature chain verified (${d.tee_variant})`,
    "Fresh: answered this app's own random challenge, not a recording",
    simulated ? "Platform patches: assumed up to date (simulated)" : `Platform patches: ${d.tcb_status}`,
    "Disk sealed: keys come from the KMS, bound to this exact app",
    simulated ? "OS image: simulated" : `OS image approved: ${os.slice(0, 12)}…`,
    `This advisor's own enclave: app ${appId.slice(0, 12)}…`,
    `Exact code: the running setup is this repo's, byte for byte (${hex(app.compose_hash).slice(0, 12)}…)`,
    "Logs private, and the host can't inject settings or scripts",
  ];
  return { ok: true, appId, composeHash: hex(app.compose_hash), osImageHash: os, checks };
}

export function scriptsOf(appCompose: string): string[] {
  try {
    return scripts(JSON.parse(appCompose) as Record<string, unknown>);
  } catch {
    return [];
  }
}
