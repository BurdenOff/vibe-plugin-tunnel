/**
 * BOFF-33912: `vibe doctor` said "no tunnel currently running" on an agent
 * whose tunnel was up, because the agent answers a running tunnel as
 * `{ tunnelUrl }` without a status.
 */
import { describe, expect, it } from "bun:test";

import { agentTunnelUrl, tunnelDoctorResult } from "../index.js";

describe("tunnelDoctorResult", () => {
  it("reports a running tunnel from the bare { tunnelUrl } answer", () => {
    expect(
      tunnelDoctorResult({ tunnelUrl: "https://a-b.trycloudflare.com" }),
    ).toEqual({
      name: "Tunnel state",
      ok: true,
      message: "tunnel alive → https://a-b.trycloudflare.com",
    });
    expect(
      tunnelDoctorResult({
        tunnelUrl: "https://a-b.trycloudflare.com",
        status: "active",
        provider: "cloudflare",
      }).message,
    ).toBe("cloudflare alive → https://a-b.trycloudflare.com");
  });

  it("passes the agent's cause and next step through for a failed tunnel", () => {
    const r = tunnelDoctorResult({
      tunnelUrl: null,
      status: "failed",
      message: "cloudflared exited with code 1: ERR 429 Too Many Requests",
      hint: "Check that this machine can reach api.trycloudflare.com",
    });
    expect(r.ok).toBe(false);
    expect(r.grade).toBe("warn");
    expect(r.message).toContain("429 Too Many Requests");
    expect(r.hint).toContain("api.trycloudflare.com");
    expect(tunnelDoctorResult({ status: "failed" }).hint).toContain(
      "vibe restart",
    );
  });

  it("treats a turned-off or absent tunnel as fine", () => {
    expect(
      tunnelDoctorResult({ tunnelUrl: null, status: "disabled" }),
    ).toMatchObject({
      ok: true,
      message: expect.stringContaining("AGENT_TUNNEL=false"),
    });
    expect(
      tunnelDoctorResult({
        tunnelUrl: null,
        message: "No tunnel provider registered",
      }),
    ).toMatchObject({ ok: true, message: "no tunnel currently running" });
    expect(tunnelDoctorResult({ status: "stopped" }).ok).toBe(true);
  });

  it("says a tunnel is starting when it has no address yet", () => {
    expect(tunnelDoctorResult({ status: "running" })).toMatchObject({
      ok: true,
      message: "tunnel starting, no address yet",
    });
  });

  it("keeps the clean-up hint for an unknown status", () => {
    const r = tunnelDoctorResult({ status: "error" });
    expect(r.ok).toBe(false);
    expect(r.hint).toContain("vibe kill --all");
  });

  it("reads the address under the older field names too", () => {
    expect(agentTunnelUrl({ publicUrl: "https://p.trycloudflare.com" })).toBe(
      "https://p.trycloudflare.com",
    );
    expect(agentTunnelUrl({ tunnelUrl: null, url: "https://u.example" })).toBe(
      "https://u.example",
    );
    expect(agentTunnelUrl({ tunnelUrl: "" })).toBeNull();
    expect(tunnelDoctorResult({ url: "https://u.example" }).message).toBe(
      "tunnel alive → https://u.example",
    );
  });
});
