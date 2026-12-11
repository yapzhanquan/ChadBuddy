# Blockchain proof

Public, on-chain evidence that the private enclave's code is approved and that
each check is recorded. Anyone can confirm every line below on Etherscan,
without an account and without trusting us.

Network: **Ethereum Sepolia** (public test network, chain id 11155111).

## The contract

| | |
|---|---|
| Registry contract | [`0x210c423e7d7b0a1c7f770cee2e2f80fd4fb2ac15`](https://sepolia.etherscan.io/address/0x210c423e7d7b0a1c7f770cee2e2f80fd4fb2ac15) |
| Source | [`tee/EnclaveRegistry.sol`](tee/EnclaveRegistry.sol) (solc 0.8.24, optimizer 200 runs) |
| Owner (the only wallet that can approve or record) | `0xaC0797bF6Cdc0fF1396fD16A0F03594f03b98109` |

## The proofs

### 1. The registry was deployed from this repo's source

- **Transaction:** [`0xf546d7d8…1609405`](https://sepolia.etherscan.io/tx/0xf546d7d809a455840ced2af465b525d607e3f01a614c7a4aa29385cec1609405)
- **When:** block 12314581, 2026-12-11 08:36:00 UTC
- **What it proves:** the deployed bytes are identical to
  `REGISTRY_BYTECODE` in [`tee/registry.ts`](tee/registry.ts), which is
  compiled from `tee/EnclaveRegistry.sol`. The contract on-chain runs exactly
  the published source, with no hidden functions.

### 2. This version of the enclave code was approved

- **Transaction:** [`0x37412a90…ae37fa58`](https://sepolia.etherscan.io/tx/0x37412a908e411f66607e93aeba0635730f7288b67cdd51138f74f3a2ae37fa58)
- **When:** block 12314583, 2026-12-11 08:36:24 UTC
- **Event:** `Approved(composeHash = 0x64fcff830059762438624f07bc037b7c464b7363c0e4ea039bd670f53a47e8ed, note = "Warmline enclave, 2026-12-11")`
- **What it proves:** the owner publicly approved this exact enclave code
  fingerprint, at this time. The app refuses any enclave whose fingerprint
  isn't approved here. Any later change to the code changes the fingerprint,
  so it would need a new public approval to be trusted.

### 3. A verification was recorded

- **Transaction:** [`0x86d3887d…219c70bb`](https://sepolia.etherscan.io/tx/0x86d3887d5b1cdfc41f7cae364df602277138548597fce38b74806177219c70bb)
- **When:** block 12314590, 2026-12-11 08:37:48 UTC
- **Event:** `Verified(composeHash = 0x64fcff83…3a47e8ed, evidenceHash = 0x1b261255af3b4f6176cba864640f40bed502479f97aa33e4450f76cc5bddc0bf, simulated = true)`
- **What it proves:**
  - The app checked the enclave's hardware proof, and the code it found
    matched the approved fingerprint.
  - It wrote a permanent receipt: the code fingerprint and a hash of the
    evidence.
  - `simulated = true` honestly marks this check as the laptop rehearsal; a
    real Intel TDX enclave records `false`.

Every later check (at startup, every 15 minutes, and on "Check again") adds
another `Verified` event to the same contract. See its **Events** tab on
Etherscan.

## What is NOT on-chain

No client data, no messages, no names: only 32-byte hashes. A hash can't be
turned back into the data it came from.

## Check it yourself

1. **On Etherscan.** Open each link above. Proofs 2 and 3 show the event
   values under **Logs**.
2. **From this repo.** This reads the contract, compares it with the enclave
   code fingerprint, and shows whether it is approved:

   ```
   bun run tee:chain status
   ```

3. **The fingerprint.** `0x64fcff83…` is the sha256 of the enclave's app
   configuration, built from
   [`tee/docker-compose.tee.yml`](tee/docker-compose.tee.yml). The app
   recomputes it from the enclave's own signed evidence on every check, and
   checks it byte for byte against this repo.

## How the two halves fit

| | TEE (the chip) | Blockchain (the registry) |
|---|---|---|
| Proves | *what* code is running, right now | that this code was *approved*, and *when* |
| Trust comes from | Intel's signing key in the CPU | a public ledger nobody can rewrite |
| If it fails | the app sends nothing | the app sends nothing |

The enclave is trusted only when both agree.
