# Private enclave (TEE)

Warmline can keep an advisor's client conversations inside a hardware-sealed
**Trusted Execution Environment**: a confidential VM (Intel TDX) whose memory
and disk are encrypted by the CPU. The cloud host, Phala, and Warmline's own
developers cannot read what is inside. The desktop app checks the enclave's
hardware proof before it sends anything, and keeps checking.

## Three modes

| Mode | Where the data lives | Cost | Start it |
|---|---|---|---|
| **Local** (default) | Docker Convex on your own PC | free | `bun run dev`, nothing else |
| **Simulated enclave** | the enclave stack in Docker on your PC, with no TDX hardware | free | `bun run tee:sim up` |
| **Real enclave** | a confidential VM on Phala Cloud, Intel TDX | Phala's sign-up credit covers a demo | `bun run tee:real …` |

A fresh `git pull` is always **local**. Nothing changes until you opt in.
Local mode is already private per person: each person's data stays on their
own machine. The enclave matters once Warmline's backend is hosted for users,
because then each user gets their own enclave.

Your laptop cannot be the enclave. TDX and AMD SEV-SNP exist only on server
CPUs, and the trust comes from a key Intel or AMD put in the chip.

## How it works

```
 Advisor's PC                                    One enclave per advisor (Intel TDX)
 ─────────────                                   ──────────────────────────────────
 page / bridge / convex dev                      gate :8000  ── only published port
        │ loopback, unchanged                     │  /__tee/attest  open: fresh evidence
        ▼                                         │  everything else needs the token
 tee/link.ts 127.0.0.1:3220/3221 ── HTTPS ──────► └► Convex (no port of its own)
   1. sends a fresh 32-byte challenge                  disk sealed by keys from the KMS
   2. official dstack verifier, run HERE,              bound to this app's measurement
      checks Intel's signature chain
   3. tee/policy.ts checks Warmline's rules
   4. only then adds the access token and forwards
   re-checks every 15 min; a failure cuts every connection
```

What `tee:verify` requires (tee/policy.ts, unit-tested in tee/policy.test.ts):

- the official verifier accepts the hardware quote, event log and OS image
- the evidence answers **this** challenge, so it cannot be a replay
- the TEE type is approved, the platform is fully patched (`UpToDate`), and no advisories are open
- disk keys come from the KMS (`kms`), not a local or dev key provider
- the OS image is one approved in `tee/policy.json`
- it is **this advisor's** app, at an address that routes only to that app
- the measured compose file is byte-for-byte `tee/docker-compose.tee.yml` from this repo
- container logs are **not** public (Phala's default is public)
- the host can inject only the two sealed secrets, and no unreviewed launch scripts run

`tee/docker-compose.tee.yml` is generated (`bun run tee:compose`) with the
gate's code inlined, so the hardware measurement covers the gate too. It also
passes Phala's compose checks: one file, images pinned by digest, no secrets
in it, amd64, under 200KB.

## Blockchain: approved code and public receipts (optional)

The TEE and the blockchain prove two different things:

- **The TEE proves what code is running.** The chip signs the enclave's code
  fingerprint (its compose hash).
- **The blockchain proves you approved that code, and when.**
  [`tee/EnclaveRegistry.sol`](../tee/EnclaveRegistry.sol), deployed on
  Ethereum Sepolia, holds the list of approved fingerprints and a receipt for
  every check.

With the chain on, Warmline trusts an enclave only if both of these hold:

1. its hardware proof passes every check above, and
2. its code fingerprint is approved in the registry.

After each passing check, Warmline writes a receipt to the registry: the code
fingerprint, a hash of the hardware evidence, and whether the enclave was
simulated. Nobody, you included, can quietly swap the code or edit the
history afterwards. **Only hashes go on-chain, never client data.**

It is **off** unless this machine has `.env.chain.local` (gitignored). A fresh
`git pull` never touches a chain. Setting it up uses a **testnet-only**
wallet; the code refuses any network except Sepolia, so no real money can
move. Each receipt costs a tiny amount of free test ETH.

```
bun run tee/chain-build.ts                  # compile the contract (solc 0.8.24; uses Hardhat's cached copy)
bun run tee:chain use-key <key file>        # your Sepolia throwaway wallet (key never printed)
bun run tee:chain deploy                    # deploy the registry, saved to .env.chain.local
bun run tee:chain approve                   # approve the current enclave code
bun run tee:chain status                    # wallet, balance, registry, approved?
bun run tee:chain off | on                  # stop or resume using it (nothing deleted)
```

In the proof panel, the chain adds two lines ("Code version approved on the
Ethereum Sepolia blockchain", "This check recorded on-chain, permanently") and
a **View receipt on Etherscan** button.

If the chain can't be read, or the code isn't approved, the enclave is
refused: the same fail-closed rule as the hardware checks. If only the
receipt fails to write (for example, the wallet is out of test ETH), the
enclave is still trusted, and the panel says the receipt wasn't written.

## Rehearse: simulated enclave (free, offline)

**One click.** Run `bun run dev`, open the island, and click the
**Private enclave: Off** pill → **Move my data into the enclave**. Warmline
starts the enclave, checks its proof, installs itself inside, moves your data
in, and restarts in private mode. The pill then reads "Enclave (simulated)";
click it to see each check, or **Turn off** to move the data back. It needs
only Docker.

The same steps by hand:

```
bun run tee:sim up       # Convex + gate + a stand-in for the TDX agent, in Docker
bun run tee:smoke        # stop `bun run dev` first: end-to-end check through the link
bun run dev              # the app verifies it and uses it; header shows "Enclave (simulated)"
bun run tee:sim down     # back to local (data kept); `wipe` deletes it
```

The first run against an empty enclave needs the sample book:
`CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3220 bun run bridge/seed-load.ts` while `bun run dev` is running.

Everything Warmline checks is checked here. Only Intel's signature is missing,
and the real verifier rejects simulated evidence, so a simulation can never pass
as real.

## Demo: real enclave on Phala

Phala needs a card on the account. It gets a $1 check, which is refunded, and
comes with free credit ($20 at the time of writing). On the default prepaid
plan, Phala stops machines when the balance reaches $0 instead of charging the
card, as long as **Auto-topup stays off** on the Billing page. The enclave
costs about $0.06/hour (about $1.44/day), so create it close to the demo and
delete it right after.

Your Phala login is stored in your user folder, not in this repo, and the
enclave secrets are in gitignored files. Sharing the repo or the zip shares
neither, so nobody else can use your account.

**Once:** sign up at https://cloud.phala.com (Auto-topup off), then `bunx phala login`.

**The day before the demo:**

```
bun run tee:real up      # secrets (first time), deploy (tdx.small, private logs), switch to it
bun run tee:verify       # first time only: stops at "no OS image approved yet"
                         # compare the hash with `bunx phala os-images`, then:
bun run tee:verify --approve-os
bun run dev              # header pill: "Private enclave"
```

Load the **sample** book only (the seed command above), never real client conversations.

**After the demo:** `bun run tee:real down` deletes the enclave and returns to local, so no more credit is used.

For a live presentation, rehearse with `tee:sim` and keep it ready as the
offline fallback.

## What it does not protect

- Anything Warmline deliberately sends out: Claude analysis, email, WhatsApp
  and Telegram replies. Those leave under each provider's terms.
- The advisor's own PC. The bridge, Telegram session and the page stay local, as before.
- The address check trusts dstack's gateway, which runs in a TEE itself, to
  route `<app_id>-8000.…` only to that app. TLS ends at that gateway.

## Sources

Built by combining the official agent skills, adapted to Warmline:

- Phala `phala-cli`, `compose-check`, `verify-attestation`, `agent-deploy`, `cloud-migration` (github.com/Phala-Network/phala-cloud, `skills/`)
- dstack guest API v1 and dstack-verifier (github.com/Dstack-TEE/dstack)
- Microsoft `azure-confidential-computing` and `azure-attestation` (github.com/MicrosoftDocs/Agent-Skills): attestation-before-key-release pattern, policy allowlists
- Chainlink `confidential-ai-attester`: its rule that a response hash is not a TEE proof, so trust comes only from verified attestation
