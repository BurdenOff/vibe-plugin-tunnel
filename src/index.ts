import { readFileSync } from "node:fs";
/**
 * @vibecontrols/vibe-plugin-tunnel
 *
 * Tunnel manager / facade plugin. Owns /api/tunnels/* on the agent and
 * dispatches to concrete providers registered in the service registry
 * under type "tunnel" (e.g. tunnel-vibetunnels, tunnel-cloudflare).
 *
 * This plugin does NOT export providers.tunnel — it is not itself a
 * provider. It delegates to whichever provider the caller chooses, or
 * to the default configured via `vibe tunnel providers set-default`.
 */
import {
  createLifecycleHooks,
  provisionMetaProviders,
  ProviderRegistry,
  TelemetryEmitter,
} from "@vibecontrols/plugin-sdk";
import type {
  HostServices,
  MetaProviderRef,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";

/**
 * Provider packages this meta routes to + per-platform defaults. The agent
 * reads this to know nothing more than "the tunnel meta exists"; the meta
 * drives install/elect of its own providers via `provisionProviders`.
 */
const TUNNEL_PROVIDERS: ReadonlyArray<MetaProviderRef> = [
  {
    packageName: "@vibecontrols/vibe-plugin-tunnel-cloudflare",
    pluginName: "tunnel-cloudflare",
    defaultOn: ["linux", "darwin", "win32"],
    providerType: "tunnel",
  },
  {
    packageName: "@vibecontrols/vibe-plugin-tunnel-vibetunnels",
    pluginName: "tunnel-vibetunnels",
    providerType: "tunnel",
  },
];

import { registerTunnelCommands } from "./commands.js";
import { TunnelManager } from "./manager.js";
import { createTunnelManagerRoutes } from "./routes.js";
import type {
  CliContributorContext,
  TunnelDoctorCheck,
  TunnelStatusSection,
} from "./types.js";

const PLUGIN_NAME = "tunnel";
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

/**
 * Plugin Contract v2 factory. Per-profile state (the TunnelManager
 * instance) lives in this closure so concurrent profiles cannot share
 * a manager across ProfileContexts.
 */
export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  const manager = new TunnelManager();
  const telemetry = new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION);

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "tunnel.meta.ready",
    onInit: (hostServices: HostServices) => {
      manager.init(hostServices);
      telemetry.emit("tunnel.manager.ready");
    },
  });

  return {
    capabilities: {
      storage: "rw",
      subprocess: true,
      broadcast: true,
      audit: true,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "VibeTunnels manager — dispatches to registered tunnel providers",
    tags: ["backend", "cli", "integration"],
    cliCommand: "tunnel",
    apiPrefix: "/api/tunnels",

    metaProviders: TUNNEL_PROVIDERS,

    createRoutes: () => createTunnelManagerRoutes(manager),

    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,

    // The meta — not the agent — installs/loads/prereqs/elects its providers.
    provisionProviders: (hostServices: HostServices) =>
      provisionMetaProviders(hostServices, TUNNEL_PROVIDERS),

    onCliSetup: (program: unknown, hostServices: HostServices) => {
      // Commander-shaped surface — typed locally in commands.ts.
      registerTunnelCommands(
        program as Parameters<typeof registerTunnelCommands>[0],
        hostServices,
      );
      registerCliContributors(hostServices);
    },
  };
};

/**
 * Call the agent's API from a CLI contributor: through `agentFetch` when the
 * agent provides it (it carries the agent key), else a plain request as
 * before. Without the key the agent answers 401 (BOFF-33912).
 */
export function callAgent(
  ctx: CliContributorContext | undefined,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  if (ctx?.agentFetch) return ctx.agentFetch(path, init);
  const base = (
    ctx?.agentUrl ??
    process.env.AGENT_URL ??
    "http://localhost:3005"
  ).replace(/\/+$/, "");
  return fetch(`${base}${path}`, init);
}

/** What the agent's `/agent/tunnel` route answers. */
export interface AgentTunnelAnswer {
  tunnelUrl?: string | null;
  /** Older agents named the address `publicUrl` or `url`. */
  publicUrl?: string | null;
  url?: string | null;
  status?: string;
  provider?: string;
  message?: string;
  hint?: string;
  pid?: number;
}

/** One `vibe doctor` line for the agent tunnel. */
export interface TunnelDoctorLine {
  name: string;
  ok: boolean;
  grade?: "warn";
  message: string;
  hint?: string;
}

/** The tunnel address in an agent answer, whatever the agent version named it. */
export function agentTunnelUrl(t: AgentTunnelAnswer): string | null {
  for (const v of [t.tunnelUrl, t.publicUrl, t.url]) {
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/**
 * Grade the agent's tunnel answer for `vibe doctor`. A running tunnel is
 * answered as `{ tunnelUrl }` without a status, which this check used to
 * report as "no tunnel currently running" on an agent with a live tunnel
 * (Linux retest of agent 2026.1225.3, BOFF-33912). A failed tunnel carries
 * the agent's cause and next step, which are passed through.
 */
export function tunnelDoctorResult(t: AgentTunnelAnswer): TunnelDoctorLine {
  const name = "Tunnel state";
  const url = agentTunnelUrl(t);
  if (t.status === "failed") {
    return {
      name,
      ok: false,
      grade: "warn",
      message: `tunnel failed: ${t.message ?? "no cause reported"}`,
      hint: t.hint ?? "Run `vibe restart`, then `vibe url`.",
    };
  }
  if (t.status === "disabled") {
    return {
      name,
      ok: true,
      message: "tunnel turned off (AGENT_TUNNEL=false)",
    };
  }
  if (url && (!t.status || t.status === "active" || t.status === "running")) {
    return {
      name,
      ok: true,
      message: `${t.provider ?? "tunnel"} alive → ${url}`,
    };
  }
  if (!t.status || t.status === "stopped") {
    return { name, ok: true, message: "no tunnel currently running" };
  }
  if (t.status === "active" || t.status === "running") {
    return {
      name,
      ok: true,
      message: `${t.provider ?? "tunnel"} starting, no address yet`,
    };
  }
  return {
    name,
    ok: false,
    grade: "warn",
    message: `tunnel reports status=${t.status}`,
    hint: "Run `vibe kill --all` to clean up.",
  };
}

function registerCliContributors(hostServices: HostServices): void {
  const providers = new ProviderRegistry(hostServices);

  // The agent's bare `/api/*` surface was retired; every data-plane
  // endpoint is profile-scoped. Resolve the running profile the same way
  // path-utils.ts does so this contributor addresses the canonical URL
  // (the bare path returns HTTP 410).
  const tunnelPath = (ctx?: CliContributorContext): string => {
    const profile =
      ctx?.profile || process.env.VIBECONTROLS_PROFILE || "default";
    return `/api/profiles/${encodeURIComponent(profile)}/agent/tunnel`;
  };

  const statusSection: TunnelStatusSection = {
    source: "tunnel",
    title: "Tunnel",
    render: async (ctx) => {
      try {
        const res = await callAgent(ctx, tunnelPath(ctx));
        if (!res.ok) return null;
        const t = (await res.json()) as AgentTunnelAnswer;
        const status = t.status ?? "unknown";
        if (status === "stopping") return "\x1b[33mstopping...\x1b[39m";
        const url = agentTunnelUrl(t);
        if (url) return `\x1b[32m${url}\x1b[39m`;
        if (status === "active" || status === "running")
          return "\x1b[33mstarting...\x1b[39m";
        if (status === "failed")
          return "\x1b[33mfailed (see `vibe url` for the cause)\x1b[39m";
        if (status === "disabled") return "\x1b[2m(turned off)\x1b[22m";
        return "\x1b[2m(not running)\x1b[22m";
      } catch {
        return null;
      }
    },
    json: async (ctx) => {
      try {
        const res = await callAgent(ctx, tunnelPath(ctx));
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    },
    jsonKey: "tunnel",
  };

  const doctorCheck: TunnelDoctorCheck = {
    source: "tunnel",
    run: async (ctx) => {
      // The plugin reads its own state via the agent API rather than
      // touching the agent's filesystem directly. Falls through silently
      // when the route isn't reachable yet.
      try {
        const res = await callAgent(ctx, tunnelPath(ctx));
        if (!res.ok) return [];
        const t = (await res.json()) as AgentTunnelAnswer;
        return [tunnelDoctorResult(t)];
      } catch {
        return [];
      }
    },
  };

  providers.withCliContribution({
    statusSections: [statusSection],
    doctorChecks: [doctorCheck],
  });
}

export default createPlugin;
export { TunnelManager } from "./manager.js";
export type * from "./types.js";
