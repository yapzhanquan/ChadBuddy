/**
 * A stand-in for the dstack guest agent, for machines with no TDX hardware.
 *
 * Used only by `bun run tee:sim` (rehearsals and tests). It answers the same
 * two v1 calls the gate makes, but its "attestation" is plain JSON with no
 * Intel signature behind it, so the real dstack verifier rejects it. Warmline
 * labels this mode "simulated" everywhere it shows the enclave's status.
 *
 * APP_COMPOSE_B64 is the app config a real deployment would measure: the
 * compose file from this repo plus the settings docs/TEE.md deploys with.
 */

const appCompose = Buffer.from(process.env["APP_COMPOSE_B64"] ?? "", "base64").toString("utf8");
const appId = process.env["SIM_APP_ID"] ?? "";

Bun.serve({
  port: 8090,
  hostname: "0.0.0.0",
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/v1/Attest") {
      const body = (await req.json()) as { report_data?: string };
      const evidence = { simulated: true, report_data: (body.report_data ?? "").padEnd(128, "0"), app_id: appId };
      return Response.json({ attestation: Buffer.from(JSON.stringify(evidence)).toString("hex") });
    }
    if (path === "/v1/Info") return Response.json({ app_id: appId, app_compose: appCompose });
    return Response.json({ error: "Service not found" }, { status: 404 });
  },
});
console.log("simulated dstack agent on :8090 (NOT a TEE)");
