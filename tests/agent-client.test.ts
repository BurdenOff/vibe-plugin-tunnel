import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import {
  DEFAULT_AGENT_URL,
  isLocalAgentUrl,
  resolveAgentBaseUrl,
  resolveAgentTarget,
  resolveApiKey,
  resolveProfile,
  tunnelRequest,
  tunnelsUrl,
  type AgentTarget,
} from "../src/agent-client.js";
import { parseCreateRequest } from "../src/commands.js";

/** BOFF-33848: `vibe tunnel ...` must reach the agent on its own port. */

const host = (url?: string, key?: string): HostServices => ({
  getAgentBaseUrl: url ? () => url : undefined,
  getConfig: async (k: string) => (k === "static-api-key" ? key : undefined),
});

describe("resolveAgentBaseUrl", () => {
  it("prefers --agent-url, then AGENT_BASE_URL, AGENT_URL, the host, then 3005", () => {
    expect(
      resolveAgentBaseUrl(
        { agentUrl: "http://localhost:4000/" },
        host("http://localhost:3205"),
        { AGENT_URL: "http://localhost:1" },
      ),
    ).toBe("http://localhost:4000");
    expect(
      resolveAgentBaseUrl({}, host("http://localhost:3205"), {
        AGENT_BASE_URL: "http://localhost:2",
        AGENT_URL: "http://localhost:1",
      }),
    ).toBe("http://localhost:2");
    expect(
      resolveAgentBaseUrl({}, host("http://localhost:3205"), {
        AGENT_URL: "http://localhost:1",
      }),
    ).toBe("http://localhost:1");
    expect(resolveAgentBaseUrl({}, host("http://localhost:3205"), {})).toBe(
      "http://localhost:3205",
    );
    expect(resolveAgentBaseUrl({}, undefined, {})).toBe(DEFAULT_AGENT_URL);
  });
});

describe("resolveProfile", () => {
  it("uses VIBECONTROLS_PROFILE or default, and rejects a bad name", () => {
    expect(resolveProfile({})).toBe("default");
    expect(resolveProfile({ VIBECONTROLS_PROFILE: "work" })).toBe("work");
    expect(() => resolveProfile({ VIBECONTROLS_PROFILE: "../x" })).toThrow(
      "not a valid profile name",
    );
  });
});

describe("resolveApiKey", () => {
  let home = "";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tunnel-key-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("takes the environment, then the host, then a legacy config.json", async () => {
    expect(
      await resolveApiKey(host(undefined, "from-host"), "default", {
        AGENT_API_KEY: "from-env",
      }),
    ).toBe("from-env");
    expect(
      await resolveApiKey(host(undefined, "from-host"), "default", {
        VIBECONTROLS_HOME: home,
      }),
    ).toBe("from-host");

    mkdirSync(join(home, "agents", "default"), { recursive: true });
    writeFileSync(
      join(home, "agents", "default", "config.json"),
      JSON.stringify({ "static-api-key": "from-file" }),
    );
    expect(
      await resolveApiKey(host(), "default", { VIBECONTROLS_HOME: home }),
    ).toBe("from-file");
    expect(
      await resolveApiKey(
        {
          getConfig: async () => {
            throw new Error("no host config");
          },
        },
        "other",
        { VIBECONTROLS_HOME: home },
      ),
    ).toBeUndefined();
  });
});

describe("remote agent URLs", () => {
  it("knows which URLs are this machine", () => {
    expect(isLocalAgentUrl("http://localhost:3005")).toBe(true);
    expect(isLocalAgentUrl("http://127.0.0.1:3205")).toBe(true);
    expect(isLocalAgentUrl("http://[::1]:3005")).toBe(true);
    expect(isLocalAgentUrl("https://agent.example.com")).toBe(false);
    expect(isLocalAgentUrl("http://localhost.example.com")).toBe(false);
    expect(isLocalAgentUrl("not a url")).toBe(false);
  });

  it("never sends the host's or config.json key to a remote agent", async () => {
    const home = mkdtempSync(join(tmpdir(), "tunnel-remote-"));
    try {
      mkdirSync(join(home, "agents", "default"), { recursive: true });
      writeFileSync(
        join(home, "agents", "default", "config.json"),
        JSON.stringify({ "static-api-key": "from-file" }),
      );
      const viaFlag = await resolveAgentTarget(
        { agentUrl: "https://other.example.com" },
        host("http://localhost:3205", "local-key"),
        { VIBECONTROLS_HOME: home },
      );
      expect(viaFlag.baseUrl).toBe("https://other.example.com");
      expect(viaFlag.headers).toEqual({});
      const viaEnv = await resolveAgentTarget(
        {},
        host(undefined, "local-key"),
        {
          AGENT_BASE_URL: "https://other.example.com",
          VIBECONTROLS_HOME: home,
        },
      );
      expect(viaEnv.headers).toEqual({});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("sends AGENT_API_KEY to a remote agent only when told to", async () => {
    await expect(
      resolveAgentTarget({ agentUrl: "https://other.example.com" }, undefined, {
        AGENT_API_KEY: "env-key",
      }),
    ).rejects.toThrow("VIBECONTROLS_SEND_API_KEY_TO_REMOTE=1");
    const trusted = await resolveAgentTarget(
      { agentUrl: "https://other.example.com" },
      undefined,
      { AGENT_API_KEY: "env-key", VIBECONTROLS_SEND_API_KEY_TO_REMOTE: "1" },
    );
    expect(trusted.headers).toEqual({ "x-agent-api-key": "env-key" });
    const local = await resolveAgentTarget(
      { agentUrl: "http://127.0.0.1:3300" },
      undefined,
      { AGENT_API_KEY: "env-key" },
    );
    expect(local.headers).toEqual({ "x-agent-api-key": "env-key" });
  });
});

describe("tunnelRequest", () => {
  const target: AgentTarget = {
    baseUrl: "http://localhost:3205",
    profile: "default",
    headers: { "x-agent-api-key": "k" },
  };

  it("sends a profile-scoped request with the key and a JSON body", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    expect(
      await tunnelRequest(target, "POST", "/abc/start", { a: 1 }, fake),
    ).toEqual({ ok: true });
    expect(seen[0].url).toBe(
      "http://localhost:3205/api/profiles/default/tunnels/abc/start",
    );
    expect(seen[0].init?.headers).toEqual({
      "Content-Type": "application/json",
      "x-agent-api-key": "k",
    });
    expect(seen[0].init?.body).toBe('{"a":1}');
    expect(tunnelsUrl(target, "/")).toBe(
      "http://localhost:3205/api/profiles/default/tunnels/",
    );
  });

  it("explains a refused connection, a refused key and an agent error", async () => {
    const refused = (async () => {
      throw Object.assign(new Error("Unable to connect"), {
        code: "ConnectionRefused",
      });
    }) as unknown as typeof fetch;
    await expect(
      tunnelRequest(target, "GET", "/", undefined, refused),
    ).rejects.toThrow("No agent answered at http://localhost:3205");

    const unauthorized = (async () =>
      new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(
      tunnelRequest(target, "GET", "/", undefined, unauthorized),
    ).rejects.toThrow("vibe key show --show-secret");

    const failing = (async () =>
      Response.json(
        { error: "Failed to issue session", details: "no provider" },
        { status: 500 },
      )) as unknown as typeof fetch;
    await expect(
      tunnelRequest(target, "POST", "/issue-session", {}, failing),
    ).rejects.toThrow(
      "POST /issue-session failed (500): Failed to issue session: no provider",
    );

    const other = (async () => {
      throw new Error("DNS failure");
    }) as unknown as typeof fetch;
    await expect(
      tunnelRequest(target, "GET", "/", undefined, other),
    ).rejects.toThrow("DNS failure");
  });

  it("builds the whole target", async () => {
    const t = await resolveAgentTarget(
      {},
      host("http://localhost:3300", "kk"),
      {
        VIBECONTROLS_PROFILE: "work",
      },
    );
    expect(t).toEqual({
      baseUrl: "http://localhost:3300",
      profile: "work",
      headers: { "x-agent-api-key": "kk" },
    });
    const anonymous = await resolveAgentTarget({}, undefined, {
      VIBECONTROLS_HOME: "/nonexistent-home",
    });
    expect(anonymous.headers).toEqual({});
  });
});

describe("parseCreateRequest", () => {
  it("builds the issue-session body", () => {
    expect(parseCreateRequest({ port: "3000" })).toEqual({
      protocol: "http",
      localPort: 3000,
    });
    expect(
      parseCreateRequest({
        port: "22",
        protocol: "TCP",
        host: "127.0.0.1",
        provider: "cloudflare",
        subdomain: "dev",
      }),
    ).toEqual({
      protocol: "tcp",
      localPort: 22,
      localHost: "127.0.0.1",
      provider: "cloudflare",
      subdomain: "dev",
    });
  });

  it("says what is missing", () => {
    expect(() => parseCreateRequest({})).toThrow("--port <1-65535>");
    expect(() => parseCreateRequest({ port: "0" })).toThrow("--port");
    expect(() => parseCreateRequest({ port: "80", protocol: "ftp" })).toThrow(
      "--protocol must be one of http, https, tcp, udp",
    );
  });
});
