import { describe, expect, test } from "bun:test";
import { checkCompose, gateBundle, renderCompose } from "./compose.ts";
import { loadComposeFile, loadPolicy } from "./verify.ts";

describe("measured compose file", () => {
  test("is up to date with tee/gate.ts (else: bun run tee:compose)", async () => {
    expect(await loadComposeFile()).toBe(renderCompose(await gateBundle()));
  });

  test("passes Phala's compose-check and Warmline's rules", async () => {
    expect(checkCompose(await loadComposeFile(), (await loadPolicy()).allowedEnvs)).toEqual([]);
  });

  test("the checks catch what they claim to", async () => {
    const envs = (await loadPolicy()).allowedEnvs;
    const good = await loadComposeFile();
    expect(checkCompose(good.replace(/@sha256:[0-9a-f]{64}/, ":latest"), envs).join()).toContain("not pinned");
    expect(checkCompose(good.replace("restart: unless-stopped\n    stop_grace", "stop_grace"), envs).join()).toContain("restart policy");
    expect(checkCompose(good.replace("    volumes:\n      - data:/convex/data", "    ports:\n      - \"3210:3210\"\n    volumes:\n      - data:/convex/data"), envs).join()).toContain("only the gate");
    expect(checkCompose(good.replace("INSTANCE_SECRET=${INSTANCE_SECRET}", "INSTANCE_SECRET=abc123"), envs).join()).toContain("literal value");
    expect(checkCompose(good.replace("- data:/convex/data", "- ./db:/convex/data"), envs).join()).toContain("host bind mount");
  });
});
