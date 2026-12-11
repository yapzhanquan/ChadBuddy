/**
 * The blockchain half of the private enclave. Optional: off unless this
 * machine has a .env.chain.local with a registry in it (see docs/TEE.md).
 *
 * The TEE proves WHAT code the enclave runs (its compose hash, signed by the
 * chip). tee/EnclaveRegistry.sol, on a public test network, proves the
 * advisor APPROVED that exact code, and keeps a receipt of every check. So:
 *
 *   - Warmline refuses an enclave whose code isn't approved on-chain, even if
 *     the hardware proof is perfect: nobody can swap in new code quietly.
 *   - Every successful check leaves a public, timestamped receipt that nobody,
 *     the advisor included, can edit or delete afterwards.
 *
 * Only hashes go on-chain, never client data. Test networks only: the code
 * refuses any network that could hold real money.
 */

import { createPublicClient, createWalletClient, http, isAddress, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry, sepolia } from "viem/chains";
import { readEnvFile } from "./env.ts";
import { REGISTRY_ABI } from "./registry.ts";

export const CHAIN_FILE = process.env["WARMLINE_CHAIN_FILE"] ?? ".env.chain.local";

/** The only networks Warmline will talk to. All are test networks: no real money. */
export const NETWORKS = {
  sepolia: { chain: sepolia as Chain, rpc: "https://ethereum-sepolia-rpc.publicnode.com", explorer: "https://sepolia.etherscan.io", label: "Ethereum Sepolia" },
  local: { chain: foundry as Chain, rpc: "http://127.0.0.1:8545", explorer: "", label: "local test chain" },
} as const;
export type NetworkName = keyof typeof NETWORKS;

export type ChainEnv = {
  /** Registry set and not switched off: the guard runs. */
  on: boolean;
  network: NetworkName;
  rpc: string;
  registry: Address | null;
  key: Hex | null;
};

export function chainEnv(path = CHAIN_FILE): ChainEnv {
  const f = readEnvFile(path) ?? {};
  const name = (f["CHAIN_NETWORK"] ?? "sepolia") as NetworkName;
  const network: NetworkName = name in NETWORKS ? name : "sepolia";
  const registry = isAddress(f["CHAIN_REGISTRY"] ?? "") ? (f["CHAIN_REGISTRY"] as Address) : null;
  const rawKey = (f["CHAIN_PRIVATE_KEY"] ?? "").trim();
  const key = /^(0x)?[0-9a-fA-F]{64}$/.test(rawKey) ? ((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex) : null;
  return {
    on: registry !== null && (f["CHAIN_ENABLED"] ?? "true") !== "false" && name in NETWORKS,
    network,
    rpc: f["CHAIN_RPC"] || NETWORKS[network].rpc,
    registry,
    key,
  };
}

/** What the proof panel shows. Never contains the key. */
export type ChainInfo = { network: string; registry: string; explorer: string; tx?: string; note?: string };

export function explorerUrl(env: ChainEnv, kind: "tx" | "address", id: string): string {
  const base = NETWORKS[env.network].explorer;
  return base ? `${base}/${kind}/${id}` : "";
}

/** The two things the guard needs from the chain; tests pass fakes. */
export type ChainIO = {
  isApproved(composeHash: Hex): Promise<boolean>;
  record(composeHash: Hex, evidenceHash: Hex, simulated: boolean): Promise<Hex>;
};

/** Above this the network is congested; skip the receipt rather than spend. */
const MAX_GAS_GWEI = 50n;

export function chainIO(env: ChainEnv): ChainIO {
  const net = NETWORKS[env.network];
  const transport = http(env.rpc, { timeout: 20_000, retryCount: 1 });
  const pub = createPublicClient({ chain: net.chain, transport });
  const registry = env.registry as Address;
  return {
    isApproved: (h) => pub.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "approved", args: [h] }),
    async record(h, evidence, simulated) {
      if (!env.key) throw new Error("no wallet key on this machine (read-only)");
      const actual = await pub.getChainId();
      if (actual !== net.chain.id) throw new Error(`RPC is chain ${actual}, expected ${net.chain.id}`);
      const gas = await pub.getGasPrice();
      if (gas > MAX_GAS_GWEI * 1_000_000_000n) throw new Error(`gas is ${gas / 1_000_000_000n} gwei, skipped`);
      const account = privateKeyToAccount(env.key);
      const wallet = createWalletClient({ account, chain: net.chain, transport });
      const send = () => wallet.writeContract({ address: registry, abi: REGISTRY_ABI, functionName: "recordCheck", args: [h, evidence, simulated] });
      try {
        return await send();
      } catch {
        // Two checks at once (turning the enclave on verifies twice, from two
        // processes) can race for the same nonce. Wait, then once more.
        await new Promise((r) => setTimeout(r, 4_000 + Math.random() * 4_000));
        return send();
      }
    },
  };
}

type Passed = { ok: true; composeHash: string; checks: string[]; simulated?: boolean; evidenceHash?: string };
type Failed = { ok: false; failures: string[] };

/**
 * Run after the hardware proof passed. Fail closed: if the chain can't be
 * read, or this code isn't approved, the enclave is not trusted. A receipt
 * that fails to write is reported, not fatal: the approval is the guarantee,
 * the receipt is the audit trail.
 */
export async function chainGuard<T extends Passed>(outcome: T, env: ChainEnv, io: ChainIO = chainIO(env)): Promise<T | Failed> {
  if (!env.on || !env.registry) return outcome;
  const label = NETWORKS[env.network].label;
  const hash = `0x${outcome.composeHash}` as Hex;
  let approved: boolean;
  try {
    approved = await io.isApproved(hash);
  } catch (err) {
    return { ok: false, failures: [`couldn't reach ${label} to confirm this code is approved (${firstLine(err)})`] };
  }
  if (!approved) {
    return { ok: false, failures: [`this enclave's code (${outcome.composeHash.slice(0, 12)}…) is not approved on ${label}. Approve it: bun run tee:chain approve`] };
  }

  const info: ChainInfo = { network: label, registry: env.registry, explorer: explorerUrl(env, "address", env.registry) };
  const checks = [...outcome.checks, `Code version approved on the ${label} blockchain`];
  if (outcome.evidenceHash) {
    try {
      const tx = await io.record(hash, `0x${outcome.evidenceHash}` as Hex, outcome.simulated === true);
      info.tx = tx;
      info.explorer = explorerUrl(env, "tx", tx) || info.explorer;
      checks.push(`This check recorded on-chain, permanently`);
    } catch (err) {
      info.note = `receipt not written: ${firstLine(err)}`;
    }
  }
  return { ...outcome, checks, chain: info };
}

function firstLine(err: unknown): string {
  const e = err as { shortMessage?: string; message?: string };
  return (e.shortMessage ?? e.message ?? String(err)).split("\n")[0]!.slice(0, 200);
}

/** For the launcher's control endpoint: what the page may show in local mode. */
export function chainSummary(env = chainEnv()): { on: boolean; network: string } {
  return { on: env.on, network: NETWORKS[env.network].label };
}
