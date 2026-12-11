import { describe, expect, test } from "bun:test";
import { checkEvidence, sha256Hex, type Evidence, type Policy } from "./policy.ts";

const APP = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const OS = "11".repeat(32);
const NONCE = "ab".repeat(32);
const COMPOSE_FILE = "services:\n  gate:\n    image: x\n";

const policy: Policy = {
  teeVariants: ["dstack-tdx"],
  requireTcbUpToDate: true,
  allowedAdvisories: [],
  osImageHashes: [OS],
  initScriptHashes: [],
  allowedEnvs: ["INSTANCE_SECRET", "WARMLINE_GATE_TOKEN"],
};

function appCompose(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    manifest_version: 2,
    name: "warmline",
    runner: "docker-compose",
    docker_compose_file: COMPOSE_FILE,
    kms_enabled: true,
    public_logs: false,
    local_key_provider_enabled: false,
    allowed_envs: ["INSTANCE_SECRET", "WARMLINE_GATE_TOKEN"],
    ...over,
  });
}

function evidence(over: { compose?: string; details?: Record<string, unknown>; app?: Record<string, unknown>; url?: string; valid?: boolean } = {}): Evidence {
  const compose = over.compose ?? appCompose();
  return {
    nonce: NONCE,
    appId: APP,
    url: over.url ?? `https://${APP}-8000.dstack-prod5.phala.network`,
    composeFile: COMPOSE_FILE,
    appCompose: compose,
    result: {
      is_valid: over.valid ?? true,
      details: {
        quote_verified: true,
        event_log_verified: true,
        os_image_hash_verified: true,
        os_image_is_dev: false,
        tee_variant: "dstack-tdx",
        report_data: NONCE + "0".repeat(64),
        tcb_status: "UpToDate",
        advisory_ids: [],
        key_provider: { name: "kms", id: "00" },
        app_info: { app_id: APP, compose_hash: sha256Hex(compose), os_image_hash: OS, ...over.app },
        ...over.details,
      },
    },
  };
}

const failures = (e: Evidence, p: Policy = policy): string[] => {
  const v = checkEvidence(e, p);
  return v.ok ? [] : v.failures;
};

describe("enclave policy", () => {
  test("a genuine, fresh, approved enclave passes", () => {
    expect(checkEvidence(evidence(), policy).ok).toBe(true);
  });

  test("verifier rejection fails", () => {
    expect(failures(evidence({ valid: false })).join()).toContain("verifier rejected");
  });

  test("replayed evidence (someone else's challenge) fails", () => {
    expect(failures(evidence({ details: { report_data: "cd".repeat(32) + "0".repeat(64) } })).join()).toContain("challenge");
  });

  test("another advisor's enclave fails", () => {
    expect(failures(evidence({ app: { app_id: "ff".repeat(20) } })).join()).toContain("not this advisor's");
  });

  test("an address that routes to a different app fails", () => {
    expect(failures(evidence({ url: "https://evil-8000.example.com" })).join()).toContain("does not route");
  });

  test("a compose file that differs from the repo fails", () => {
    const other = appCompose({ docker_compose_file: COMPOSE_FILE + "  extra:\n    image: y\n" });
    expect(failures(evidence({ compose: other })).join()).toContain("differs from tee/docker-compose.tee.yml");
  });

  test("app config that does not match its measurement fails", () => {
    const e = evidence();
    e.appCompose = appCompose({ name: "tampered" });
    expect(failures(e).join()).toContain("not the one it measured");
  });

  test("public logs fail (Phala's default is ON)", () => {
    expect(failures(evidence({ compose: appCompose({ public_logs: true }) })).join()).toContain("logs are public");
  });

  test("host-injectable variables beyond the two secrets fail", () => {
    const c = appCompose({ allowed_envs: ["INSTANCE_SECRET", "WARMLINE_GATE_TOKEN", "DSTACK_SIMULATOR_ENDPOINT"] });
    expect(failures(evidence({ compose: c })).join()).toContain("DSTACK_SIMULATOR_ENDPOINT");
  });

  test("an unreviewed launch script fails until its hash is approved", () => {
    const c = appCompose({ pre_launch_script: "echo hi" });
    expect(failures(evidence({ compose: c })).join()).toContain("unreviewed launch script");
    expect(failures(evidence({ compose: c }), { ...policy, initScriptHashes: [sha256Hex("echo hi")] })).toEqual([]);
  });

  test("out-of-date platform patches fail", () => {
    expect(failures(evidence({ details: { tcb_status: "OutOfDate" } })).join()).toContain("UpToDate required");
  });

  test("non-KMS keys fail (disk would not be sealed)", () => {
    expect(failures(evidence({ details: { key_provider: { name: "local" } } })).join()).toContain("not kms");
  });

  test("an unapproved or missing OS image fails", () => {
    expect(failures(evidence(), { ...policy, osImageHashes: [] }).join()).toContain("no OS image approved yet");
    expect(failures(evidence({ app: { os_image_hash: "22".repeat(32) } })).join()).toContain("not in tee/policy.json");
  });

  test("a simulated TEE type is rejected by the real policy", () => {
    expect(failures(evidence({ details: { tee_variant: "simulated" } })).join()).toContain("not approved");
  });
});
