/**
 * Set up and run the enclave's on-chain registry (tee/chain.ts).
 *
 *   bun run tee:chain status              network, wallet, balance, approvals
 *   bun run tee:chain use-key <file>      take a TESTNET wallet key from a file
 *                                         (raw hex, KEY=0x…, or "private key: 0x…")
 *   bun run tee:chain deploy              deploy tee/EnclaveRegistry.sol
 *   bun run tee:chain approve             approve the current enclave code
 *   bun run tee:chain revoke              withdraw that approval
 *   bun run tee:chain on | off            use the chain, or don't (nothing deleted)
 *
 * Everything lives in .env.chain.local (gitignored). The key is never printed.
 * Ethereum Sepolia only (or a local test chain): no real money can move.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, formatEther, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAIN_FILE, NETWORKS, chainEnv, explorerUrl, type ChainEnv } from "./chain.ts";
import { readEnvFile, teeEnv } from "./env.ts";
import { REGISTRY_ABI, REGISTRY_BYTECODE } from "./registry.ts";
import { sha256Hex } from "./policy.ts";
import { loadComposeFile, verifyConfigured } from "./verify.ts";
import { simAppCompose } from "./sim.ts";

const HEADER = "# Warmline on-chain registry (tee/chain-cli.ts). TESTNET ONLY. Never commit.\n";

function save(patch: Record<string, string>): void {
  const now = { ...(readEnvFile(CHAIN_FILE) ?? {}), ...patch };
  writeFileSync(CHAIN_FILE, HEADER + Object.entries(now).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
}

function clients(env: ChainEnv) {
  const net = NETWORKS[env.network];
  const transport = http(env.rpc, { timeout: 30_000 });
  const pub = createPublicClient({ chain: net.chain, transport });
  if (!env.key) return { pub, wallet: null, account: null };
  const account = privateKeyToAccount(env.key);
  return { pub, wallet: createWalletClient({ account, chain: net.chain, transport }), account };
}

function need<T>(v: T | null | undefined, msg: string): T {
  if (v === null || v === undefined) {
    console.error(msg);
    process.exit(1);
  }
  return v;
}

/** The hash an approval is for: the running enclave's, else the simulated one's. */
async function currentHash(): Promise<{ hash: string; from: string }> {
  if (teeEnv().configured) {
    const o = await verifyConfigured({ chain: false });
    if (!o.ok) need(null, `the enclave failed its hardware checks, so it can't be approved:\n  - ${o.failures.join("\n  - ")}`);
    if (!o.ok) throw new Error("unreachable");
    return { hash: o.composeHash, from: o.simulated ? "the running simulated enclave" : "the running enclave" };
  }
  return { hash: sha256Hex(simAppCompose(await loadComposeFile())), from: "the simulated enclave's config (none running)" };
}

async function waitFor(pub: ReturnType<typeof clients>["pub"], tx: Hex, env: ChainEnv): Promise<void> {
  console.log(`  tx ${tx}`);
  const link = explorerUrl(env, "tx", tx);
  if (link) console.log(`  ${link}`);
  const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
  if (r.status !== "success") need(null, "  the transaction reverted");
  console.log(`  confirmed in block ${r.blockNumber}`);
}

const [cmd = "status", arg] = process.argv.slice(2);
const env = chainEnv();
const net = NETWORKS[env.network];

switch (cmd) {
  case "use-key": {
    const file = need(arg, "usage: bun run tee:chain use-key <file with a TESTNET private key>");
    const text = readFileSync(file, "utf8");
    const m = text.match(/private[ _-]?key\s*[:=]\s*(0x)?([0-9a-fA-F]{64})\b/i) ?? text.match(/^\s*(?:[A-Z_]+=)?(0x)?([0-9a-fA-F]{64})\s*$/m);
    const key = `0x${need(m?.[2], "no 64-hex private key found in that file")}` as Hex;
    const address = privateKeyToAccount(key).address;
    save({ CHAIN_NETWORK: env.network, CHAIN_PRIVATE_KEY: key });
    console.log(`wallet ${address} saved to ${CHAIN_FILE} (key not shown). Use a testnet-only wallet.`);
    break;
  }

  case "deploy": {
    const { pub, wallet, account } = clients(env);
    need(wallet, `no wallet yet: bun run tee:chain use-key <file>`);
    if (REGISTRY_BYTECODE === "0x") need(null, "tee/registry.ts has no bytecode yet: bun run tee/chain-build.ts");
    const actual = await pub.getChainId();
    if (actual !== net.chain.id) need(null, `RPC ${env.rpc} is chain ${actual}, expected ${net.label} (${net.chain.id})`);
    const balance = await pub.getBalance({ address: account!.address });
    console.log(`deploying EnclaveRegistry to ${net.label} from ${account!.address} (balance ${formatEther(balance)} test ETH)…`);
    const tx = await wallet!.deployContract({ abi: REGISTRY_ABI, bytecode: REGISTRY_BYTECODE });
    await waitFor(pub, tx, env);
    const r = await pub.getTransactionReceipt({ hash: tx });
    const address = need(r.contractAddress, "no contract address in the receipt") as Address;
    save({ CHAIN_REGISTRY: address, CHAIN_ENABLED: "true" });
    console.log(`registry ${address} saved to ${CHAIN_FILE}`);
    const link = explorerUrl(chainEnv(), "address", address);
    if (link) console.log(link);
    console.log("next: bun run tee:chain approve");
    break;
  }

  case "approve":
  case "revoke": {
    const { pub, wallet } = clients(env);
    need(wallet, `no wallet yet: bun run tee:chain use-key <file>`);
    const registry = need(env.registry, "no registry yet: bun run tee:chain deploy");
    const { hash, from } = await currentHash();
    const h = `0x${hash}` as Hex;
    console.log(`${cmd === "approve" ? "approving" : "revoking"} code ${hash.slice(0, 16)}… (from ${from}) on ${net.label}…`);
    const tx =
      cmd === "approve"
        ? await wallet!.writeContract({ address: registry, abi: REGISTRY_ABI, functionName: "approve", args: [h, `Warmline enclave, ${new Date().toISOString().slice(0, 10)}`] })
        : await wallet!.writeContract({ address: registry, abi: REGISTRY_ABI, functionName: "revoke", args: [h] });
    await waitFor(pub, tx, env);
    console.log(cmd === "approve" ? "approved: Warmline will now trust this enclave code." : "revoked: Warmline will refuse this enclave code.");
    break;
  }

  case "on":
  case "off":
    save({ CHAIN_ENABLED: cmd === "on" ? "true" : "false" });
    console.log(`blockchain check ${cmd}. Restart \`bun run dev\` to apply.`);
    break;

  case "status": {
    console.log(`network   ${net.label} (${env.rpc})`);
    console.log(`enabled   ${env.on ? "yes" : "no"}${env.registry ? "" : " (no registry deployed)"}`);
    const { pub, account } = clients(env);
    if (account) {
      const bal = await pub.getBalance({ address: account.address }).then(formatEther).catch((e: Error) => `? (${e.message.split("\n")[0]})`);
      console.log(`wallet    ${account.address}  ${bal} test ETH`);
    } else console.log("wallet    none (read-only)");
    if (env.registry) {
      console.log(`registry  ${env.registry}  ${explorerUrl(env, "address", env.registry)}`);
      const { hash, from } = await currentHash();
      const ok = await pub
        .readContract({ address: env.registry, abi: REGISTRY_ABI, functionName: "approved", args: [`0x${hash}` as Hex] })
        .catch(() => null);
      console.log(`code      ${hash.slice(0, 16)}… (${from}): ${ok === null ? "couldn't read" : ok ? "approved" : "NOT approved"}`);
    }
    break;
  }

  default:
    console.error("usage: bun run tee:chain status | use-key <file> | deploy | approve | revoke | on | off");
    process.exit(1);
}
