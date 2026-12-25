/**
 * How the `vibe tunnel ...` commands reach the local agent's tunnel API.
 *
 * The commands used to ask `http://localhost:3005/api/tunnels` with the API
 * key read from `config.json`. An agent on any other port (a named instance,
 * an autostart task, a second profile) was unreachable ("Fatal:
 * ECONNREFUSED"), there was no `--agent-url`, and the key no longer lives in
 * `config.json`, so a reachable agent answered 401 (BOFF-33848).
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

export const DEFAULT_AGENT_URL = "http://localhost:3005";

/** The config key under which the agent CLI hands out its API key. */
export const AGENT_API_KEY_CONFIG = "static-api-key";

/** Flags every tunnel command accepts to pick its agent. */
export interface TargetFlags {
  agentUrl?: string;
}

/** Where the commands send their requests, and how they sign in. */
export interface AgentTarget {
  baseUrl: string;
  profile: string;
  headers: Record<string, string>;
}

/** The agent the commands talk to, in priority order. */
export function resolveAgentBaseUrl(
  flags: TargetFlags,
  host: Pick<HostServices, "getAgentBaseUrl"> | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  const raw =
    flags.agentUrl ||
    env.AGENT_BASE_URL ||
    env.AGENT_URL ||
    host?.getAgentBaseUrl?.() ||
    DEFAULT_AGENT_URL;
  return raw.trim().replace(/\/+$/, "");
}

/** The profile whose tunnels the commands manage. */
export function resolveProfile(
  env: Record<string, string | undefined> = process.env,
): string {
  const profile = env.VIBECONTROLS_PROFILE || "default";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) {
    throw new Error(
      `VIBECONTROLS_PROFILE '${profile}' is not a valid profile name.`,
    );
  }
  return profile;
}

/** The key from a `config.json` written by agents before the secret store. */
function legacyConfigKey(
  env: Record<string, string | undefined>,
  profile: string,
): string | undefined {
  try {
    const dir =
      env.VIBECONTROLS_HOME ?? join(process.cwd(), ".boff", "vibecontrols");
    const configPath = join(resolve(dir), "agents", profile, "config.json");
    if (!existsSync(configPath)) return undefined;
    const cfg = JSON.parse(readFileSync(configPath, "utf-8")) as {
      "static-api-key"?: string;
    };
    return cfg["static-api-key"] || undefined;
  } catch {
    return undefined;
  }
}

const LOCAL_AGENT_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

/**
 * True when the URL points at this machine. Only then may the commands attach
 * the local agent's key on their own, like the agent CLI (`isLocalAgentUrl`
 * in vibecontrols-agent src/cli/utils/api-client.ts).
 */
export function isLocalAgentUrl(agentUrl: string): boolean {
  try {
    const hostname = new URL(agentUrl).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    return LOCAL_AGENT_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

/**
 * The agent API key for `baseUrl`.
 *
 * For an agent on this machine: the environment, else the key the agent CLI
 * hands to plugin commands, else a legacy `config.json`.
 *
 * For a remote URL the local agent's key is never sent. AGENT_API_KEY is sent
 * only when VIBECONTROLS_SEND_API_KEY_TO_REMOTE=1 says the target is trusted;
 * otherwise the command stops and says which variables to set.
 */
export async function resolveApiKey(
  host: Pick<HostServices, "getConfig"> | undefined,
  profile: string,
  env: Record<string, string | undefined> = process.env,
  baseUrl: string = DEFAULT_AGENT_URL,
): Promise<string | undefined> {
  const local = isLocalAgentUrl(baseUrl);
  const fromEnv = env.AGENT_API_KEY ?? env.X_AGENT_API_KEY;
  if (fromEnv) {
    if (local || env.VIBECONTROLS_SEND_API_KEY_TO_REMOTE === "1") {
      return fromEnv;
    }
    throw new Error(
      `Refusing to send AGENT_API_KEY to ${baseUrl}, which is not this machine. Set VIBECONTROLS_SEND_API_KEY_TO_REMOTE=1 only if you trust that agent, or unset AGENT_API_KEY.`,
    );
  }
  if (!local) return undefined;
  try {
    const fromHost = await host?.getConfig?.(AGENT_API_KEY_CONFIG);
    if (fromHost) return fromHost;
  } catch {
    /* fall back to the legacy file */
  }
  return legacyConfigKey(env, profile);
}

export async function resolveAgentTarget(
  flags: TargetFlags,
  host: HostServices | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<AgentTarget> {
  const profile = resolveProfile(env);
  const baseUrl = resolveAgentBaseUrl(flags, host, env);
  const key = await resolveApiKey(host, profile, env, baseUrl);
  return {
    baseUrl,
    profile,
    headers: key ? { "x-agent-api-key": key } : {},
  };
}

/** The profile-scoped URL of a tunnel API path such as `/` or `/abc/stop`. */
export function tunnelsUrl(target: AgentTarget, path: string): string {
  return `${target.baseUrl}/api/profiles/${encodeURIComponent(target.profile)}/tunnels${path}`;
}

function isConnectionRefused(err: unknown): boolean {
  const code =
    err && typeof err === "object"
      ? (err as { code?: unknown }).code
      : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return (
    code === "ECONNREFUSED" ||
    code === "ConnectionRefused" ||
    /ECONNREFUSED|ConnectionRefused|Unable to connect/i.test(message)
  );
}

/**
 * One request to the agent's tunnel API. Failures say what to do next: an
 * agent that does not answer, a missing or wrong key, or the agent's own
 * error message.
 */
export async function tunnelRequest<T>(
  target: AgentTarget,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(tunnelsUrl(target, path), {
      method,
      headers:
        body === undefined
          ? target.headers
          : { "Content-Type": "application/json", ...target.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    if (isConnectionRefused(err)) {
      throw new Error(
        `No agent answered at ${target.baseUrl}. See which agents run and on which port with \`vibe list\`, then pass --agent-url http://localhost:<port>, or start the agent with \`vibe start\`.`,
        { cause: err },
      );
    }
    throw err;
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `The agent at ${target.baseUrl} refused the request (${res.status}). Run the command on the agent's machine as the user who started it, or set AGENT_API_KEY to the key shown by \`vibe key show --show-secret\`.`,
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { error?: string; details?: string };
      detail =
        [parsed.error, parsed.details].filter(Boolean).join(": ") || text;
    } catch {
      /* not JSON: show the text */
    }
    throw new Error(
      `${method} ${path} failed (${res.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  return (await res.json()) as T;
}
