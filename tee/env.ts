/**
 * Enclave settings live in their own gitignored files, apart from .env.local:
 *
 *   .env.tee.sealed  INSTANCE_SECRET, WARMLINE_GATE_TOKEN
 *                    sent to Phala encrypted (phala deploy -e); decrypted only
 *                    inside the enclave
 *   .env.tee.local   WARMLINE_TEE_URL, WARMLINE_TEE_APP_ID,
 *                    WARMLINE_GATE_TOKEN, CONVEX_TEE_ADMIN_KEY
 *                    stays on this machine
 *
 * Kept separate so a checkout without them, which is every fresh `git pull`,
 * runs exactly as before: local Docker Convex, nothing remote.
 */

import { readFileSync } from "node:fs";

export const LOCAL_FILE = ".env.tee.local";
export const SEALED_FILE = ".env.tee.sealed";

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

export function readEnvFile(path: string): Record<string, string> | null {
  try {
    return parseEnv(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export type TeeEnv = { configured: boolean; simulated: boolean; url: string; appId: string; token: string; adminKey: string };

export function teeEnv(path = LOCAL_FILE): TeeEnv {
  const f = readEnvFile(path) ?? {};
  const url = (f["WARMLINE_TEE_URL"] ?? "").replace(/\/+$/, "");
  return {
    configured: url !== "",
    // WARMLINE_TEE_MODE=simulated is written only by `bun run tee:sim up`.
    simulated: (f["WARMLINE_TEE_MODE"] ?? "") === "simulated",
    url,
    appId: (f["WARMLINE_TEE_APP_ID"] ?? "").toLowerCase().replace(/^0x/, ""),
    token: f["WARMLINE_GATE_TOKEN"] ?? "",
    adminKey: f["CONVEX_TEE_ADMIN_KEY"] ?? "",
  };
}

/** Where link.ts listens. Not 3210/3211, so local Docker Convex can keep running. */
export const LINK_PORT = 3220;
export const LINK_SITE_PORT = 3221;
