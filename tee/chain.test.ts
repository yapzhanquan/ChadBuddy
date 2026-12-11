import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainEnv, chainGuard, type ChainEnv, type ChainIO } from "./chain.ts";

const REG = "0x1111111111111111111111111111111111111111";
const ON: ChainEnv = { on: true, network: "sepolia", rpc: "http://x", registry: REG, key: `0x${"ab".repeat(32)}` };
const PASSED = { ok: true as const, appId: "a", composeHash: "c".repeat(64), osImageHash: "0", checks: ["hardware ok"], evidenceHash: "e".repeat(64) };

const io = (approved: boolean | Error, record: string | Error = "0xfeed"): ChainIO & { recorded: unknown[] } => {
  const recorded: unknown[] = [];
  return {
    recorded,
    isApproved: async () => {
      if (approved instanceof Error) throw approved;
      return approved;
    },
    record: async (...args) => {
      recorded.push(args);
      if (record instanceof Error) throw record;
      return record as `0x${string}`;
    },
  };
};

function envFile(text: string): string {
  const p = join(mkdtempSync(join(tmpdir(), "warmline-chain-")), ".env.chain.local");
  writeFileSync(p, text);
  return p;
}

describe("chainEnv", () => {
  test("no file: off, so a fresh checkout behaves exactly as before", () => {
    expect(chainEnv(join(tmpdir(), "does-not-exist")).on).toBe(false);
  });
  test("a registry turns it on; CHAIN_ENABLED=false turns it off", () => {
    expect(chainEnv(envFile(`CHAIN_REGISTRY=${REG}`)).on).toBe(true);
    expect(chainEnv(envFile(`CHAIN_REGISTRY=${REG}\nCHAIN_ENABLED=false`)).on).toBe(false);
  });
  test("an unknown network is refused (test networks only)", () => {
    expect(chainEnv(envFile(`CHAIN_REGISTRY=${REG}\nCHAIN_NETWORK=mainnet`)).on).toBe(false);
  });
  test("a malformed key is ignored, never half-used", () => {
    expect(chainEnv(envFile(`CHAIN_PRIVATE_KEY=0x1234`)).key).toBeNull();
  });
});

describe("chainGuard", () => {
  test("off: the outcome passes through untouched", async () => {
    const out = await chainGuard(PASSED, { ...ON, on: false }, io(false));
    expect(out).toBe(PASSED);
  });

  test("approved: adds the on-chain checks and a receipt", async () => {
    const fake = io(true);
    const out = await chainGuard(PASSED, ON, fake);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.checks.length).toBe(3);
    expect((out as { chain?: { tx?: string } }).chain?.tx).toBe("0xfeed");
    expect(fake.recorded[0]).toEqual([`0x${"c".repeat(64)}`, `0x${"e".repeat(64)}`, false]);
  });

  test("not approved: fails closed, nothing recorded", async () => {
    const fake = io(false);
    const out = await chainGuard(PASSED, ON, fake);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.failures[0]).toContain("not approved");
    expect(fake.recorded.length).toBe(0);
  });

  test("chain unreachable: fails closed", async () => {
    const out = await chainGuard(PASSED, ON, io(new Error("timeout")));
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.failures[0]).toContain("couldn't reach");
  });

  test("receipt fails to write: still trusted (approval holds), and says so", async () => {
    const out = await chainGuard(PASSED, ON, io(true, new Error("insufficient funds")));
    expect(out.ok).toBe(true);
    expect((out as { chain?: { note?: string } }).chain?.note).toContain("insufficient funds");
  });
});
