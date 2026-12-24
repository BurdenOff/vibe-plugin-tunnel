/**
 * CLI commands for the tunnel manager. Registered via onCliSetup. Calls
 * the local agent REST API rather than touching providers directly so the
 * same flow works whether the agent is in-process or on localhost.
 */
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import {
  runMultimode,
  pickOutputMode,
  maybePrintJson,
  type OutputFlags,
} from "@vibecontrols/plugin-sdk";
import {
  interactiveTable,
  interactiveDetail,
  type TableRow,
} from "./utils/interactive.js";
import {
  resolveAgentTarget,
  tunnelRequest,
  type TargetFlags,
} from "./agent-client.js";

const AGENT_URL_HELP =
  "Agent to talk to (default: AGENT_URL, else the running agent of this profile, else http://localhost:3005)";

/** Host services of the CLI that registered the commands. */
let cliHost: HostServices | undefined;

async function api<T>(
  flags: TargetFlags,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const target = await resolveAgentTarget(flags, cliHost);
  return tunnelRequest<T>(target, method, path, body);
}

function apiGet<T = unknown>(flags: TargetFlags, path: string): Promise<T> {
  return api<T>(flags, "GET", path);
}

function apiPost<T = unknown>(
  flags: TargetFlags,
  path: string,
  body?: unknown,
): Promise<T> {
  return api<T>(flags, "POST", path, body ?? {});
}

function apiDelete<T = unknown>(flags: TargetFlags, path: string): Promise<T> {
  return api<T>(flags, "DELETE", path);
}

/** Redact obvious secret-shaped fields recursively for JSON output. */
function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(token|secret|password|apikey|api_key)/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return value;
}

interface CommonFlags extends OutputFlags, TargetFlags {
  provider?: string;
}

type TargetOutputFlags = OutputFlags & TargetFlags;

interface TunnelRow {
  id?: string | number;
  providerName?: string;
  status?: string;
  url?: string;
  protocol?: string;
  localPort?: number;
  domains?: string[];
}

interface ProviderRow {
  name: string;
  isDefault?: boolean;
  health: { ok: boolean; message?: string };
}

interface SessionRow {
  id?: string | number;
  status?: string;
}

interface HealthShape {
  manager: string;
  providers: Array<{ name: string; ok: boolean; message?: string }>;
}

/**
 * Minimal commander-shaped surface — keeps the plugin free of a hard
 * dependency on the `commander` package while still type-checking the
 * builder chain.
 */
/**
 * Minimal commander-shaped surface. We type `.action` as a generic so the
 * concrete handler signature for each subcommand is preserved without
 * needing `any` or eslint-disable comments. Mirrors commander.js's runtime
 * contract where each positional `<arg>` becomes a leading parameter and
 * trailing parameters carry the parsed flags.
 */
interface CommanderLike {
  command(name: string): CommanderLike;
  description(text: string): CommanderLike;
  option(flag: string, description?: string): CommanderLike;
  action<H extends (...args: never[]) => unknown>(handler: H): CommanderLike;
}

interface CreateFlags extends CommonFlags {
  port?: string;
  protocol?: string;
  host?: string;
  subdomain?: string;
  /** false with --no-start. */
  start?: boolean;
}

interface IssuedSession {
  tunnelId: string;
  provider: string;
}

const PROTOCOLS = ["http", "https", "tcp", "udp"] as const;
type Protocol = (typeof PROTOCOLS)[number];

/** The body of POST /issue-session for `vibe tunnel create`, validated. */
export function parseCreateRequest(opts: CreateFlags): {
  protocol: Protocol;
  localPort: number;
  localHost?: string;
  provider?: string;
  subdomain?: string;
} {
  const port = Number(opts.port);
  if (!opts.port || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      "Pass the local port to expose with --port <1-65535>, for example: vibe tunnel create --port 3000",
    );
  }
  const requested = (opts.protocol ?? "http").toLowerCase();
  const protocol = PROTOCOLS.find((p) => p === requested);
  if (!protocol) {
    throw new Error(
      `--protocol must be one of ${PROTOCOLS.join(", ")} (got '${opts.protocol}').`,
    );
  }
  return {
    protocol,
    localPort: port,
    ...(opts.host ? { localHost: opts.host } : {}),
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.subdomain ? { subdomain: opts.subdomain } : {}),
  };
}

function tunnelDetail(t: TunnelRow): string {
  const lines = [
    `id:        ${t.id ?? "-"}`,
    `provider:  ${t.providerName ?? "-"}`,
    `status:    ${t.status ?? "-"}`,
    `url:       ${t.url ?? "-"}`,
    `protocol:  ${t.protocol ?? "-"}`,
    `localPort: ${t.localPort ?? "-"}`,
  ];
  if (t.domains && Array.isArray(t.domains) && t.domains.length > 0) {
    lines.push(`domains:   ${t.domains.join(", ")}`);
  }
  return lines.join("\n");
}

export function registerTunnelCommands(
  program: CommanderLike,
  hostServices: HostServices,
): void {
  cliHost = hostServices;
  const cmd = program
    .command("tunnel")
    .description("Manage tunnels across providers");

  cmd
    .command("list")
    .description("List tunnels (optionally filtered by provider)")
    .option("--provider <name>", "Limit to a specific provider")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (opts: CommonFlags) => {
      const qs = opts.provider
        ? `?provider=${encodeURIComponent(opts.provider)}`
        : "";
      await runMultimode<{ tunnels: TunnelRow[] }>({
        mode: pickOutputMode(opts),
        fetchData: () => apiGet<{ tunnels: TunnelRow[] }>(opts, `/${qs}`),
        plain: (result) => {
          if (result.tunnels.length === 0) {
            console.log("No tunnels.");
            return;
          }
          for (const t of result.tunnels) {
            console.log(
              `${t.id}\t${t.providerName}\t${t.status}\t${t.url}\t${t.protocol}:${t.localPort}`,
            );
          }
        },
        interactive: async (result) => {
          if (result.tunnels.length === 0) {
            console.log("No tunnels.");
            return;
          }
          const rows: TableRow[] = result.tunnels.map((t) => ({
            id: String(t.id),
            label: `${t.id} ${t.providerName ?? ""}`.trim(),
            hint: t.status ?? "",
            detail: tunnelDetail(t),
          }));
          await interactiveTable({
            title: `tunnels — ${result.tunnels.length}`,
            rows,
          });
        },
        json: (result) => redactSecrets(result),
      });
    });

  cmd
    .command("create")
    .description(
      "Open a tunnel to a local port and start it (example: vibe tunnel create --port 3000)",
    )
    .option("--port <port>", "Local port to expose (required)")
    .option("--protocol <protocol>", "http, https, tcp or udp (default: http)")
    .option("--host <host>", "Local host to expose (default: localhost)")
    .option(
      "--provider <name>",
      "Tunnel provider (default: the default provider)",
    )
    .option(
      "--subdomain <name>",
      "Requested subdomain, where the provider supports it",
    )
    .option(
      "--no-start",
      "Only prepare the tunnel; start it later with `vibe tunnel start <id>`",
    )
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (opts: CreateFlags) => {
      const request = parseCreateRequest(opts);
      const session = await apiPost<IssuedSession>(
        opts,
        "/issue-session",
        request,
      );
      const started =
        opts.start === false
          ? null
          : await apiPost<TunnelRow>(opts, `/${session.tunnelId}/start`, {
              provider: session.provider,
            });
      if (
        maybePrintJson(opts, {
          ok: true,
          action: "create",
          tunnelId: session.tunnelId,
          provider: session.provider,
          started: started !== null,
          tunnel: started ? redactSecrets(started) : null,
        })
      )
        return;
      console.log(`Tunnel ${session.tunnelId} (${session.provider})`);
      if (started) {
        console.log(
          started.url
            ? `Public URL: ${started.url}`
            : `Status: ${started.status ?? "starting"} (check with: vibe tunnel get ${session.tunnelId})`,
        );
      } else {
        console.log(`Start it with: vibe tunnel start ${session.tunnelId}`);
      }
    });

  cmd
    .command("get <tunnelId>")
    .description("Get tunnel status")
    .option("--provider <name>")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (tunnelId: string, opts: CommonFlags) => {
      const qs = opts.provider
        ? `?provider=${encodeURIComponent(opts.provider)}`
        : "";
      await runMultimode<TunnelRow>({
        mode: pickOutputMode(opts),
        fetchData: () => apiGet<TunnelRow>(opts, `/${tunnelId}${qs}`),
        plain: (result) => {
          console.log(JSON.stringify(result, null, 2));
        },
        interactive: async (result) => {
          await interactiveDetail({
            title: `tunnel ${tunnelId}`,
            body: tunnelDetail(result),
          });
        },
        json: (result) => redactSecrets(result),
      });
    });

  cmd
    .command("start <tunnelId>")
    .description("Start a prepared tunnel session")
    .option("--provider <name>")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (tunnelId: string, opts: CommonFlags) => {
      const result = await apiPost(opts, `/${tunnelId}/start`, {
        provider: opts.provider,
      });
      if (
        maybePrintJson(opts, {
          ok: true,
          action: "start",
          tunnelId,
          result: redactSecrets(result),
        })
      )
        return;
      console.log(JSON.stringify(result, null, 2));
    });

  cmd
    .command("stop <tunnelId>")
    .description("Stop an active tunnel")
    .option("--provider <name>")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (tunnelId: string, opts: CommonFlags) => {
      const result = await apiPost(opts, `/${tunnelId}/stop`, {
        provider: opts.provider,
      });
      if (
        maybePrintJson(opts, {
          ok: true,
          action: "stop",
          tunnelId,
          result: redactSecrets(result),
        })
      )
        return;
      console.log(JSON.stringify(result, null, 2));
    });

  cmd
    .command("delete <tunnelId>")
    .description("Delete a tunnel")
    .option("--provider <name>")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (tunnelId: string, opts: CommonFlags) => {
      const qs = opts.provider
        ? `?provider=${encodeURIComponent(opts.provider)}`
        : "";
      const result = await apiDelete(opts, `/${tunnelId}${qs}`);
      if (
        maybePrintJson(opts, {
          ok: true,
          action: "delete",
          tunnelId,
          result: redactSecrets(result),
        })
      )
        return;
      console.log(JSON.stringify(result, null, 2));
    });

  cmd
    .command("sessions <tunnelId>")
    .description("List sessions for a tunnel")
    .option("--provider <name>")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (tunnelId: string, opts: CommonFlags) => {
      const qs = opts.provider
        ? `?provider=${encodeURIComponent(opts.provider)}`
        : "";
      await runMultimode<unknown>({
        mode: pickOutputMode(opts),
        fetchData: () => apiGet(opts, `/${tunnelId}/sessions${qs}`),
        plain: (result) => {
          console.log(JSON.stringify(result, null, 2));
        },
        interactive: async (result) => {
          const sessions: SessionRow[] = (() => {
            if (
              result &&
              typeof result === "object" &&
              "sessions" in result &&
              Array.isArray((result as { sessions: unknown }).sessions)
            ) {
              return (result as { sessions: SessionRow[] }).sessions;
            }
            return Array.isArray(result) ? (result as SessionRow[]) : [];
          })();
          if (sessions.length === 0) {
            await interactiveDetail({
              title: `sessions — ${tunnelId}`,
              body: "No sessions.",
            });
            return;
          }
          const rows: TableRow[] = sessions.map((s, i) => ({
            id: String(s.id ?? i),
            label: String(s.id ?? `session-${i}`),
            hint: s.status ?? "",
            detail: JSON.stringify(s, null, 2),
          }));
          await interactiveTable({
            title: `sessions — ${tunnelId} (${sessions.length})`,
            rows,
          });
        },
        json: (result) => redactSecrets(result),
      });
    });

  cmd
    .command("status")
    .description("Manager + per-provider health summary")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (opts: TargetOutputFlags) => {
      await runMultimode<unknown>({
        mode: pickOutputMode(opts),
        fetchData: () => apiGet(opts, `/health`),
        plain: (result) => {
          console.log(JSON.stringify(result, null, 2));
        },
        interactive: async (result) => {
          await interactiveDetail({
            title: "tunnel status",
            body: JSON.stringify(result, null, 2),
          });
        },
        json: (result) => redactSecrets(result),
      });
    });

  const providersCmd = cmd
    .command("providers")
    .description("Manage tunnel providers");

  providersCmd
    .command("list")
    .description("List registered tunnel providers and capabilities")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (opts: TargetOutputFlags) => {
      await runMultimode<{ providers: ProviderRow[] }>({
        mode: pickOutputMode(opts),
        fetchData: () =>
          apiGet<{ providers: ProviderRow[] }>(opts, `/providers`),
        plain: (result) => {
          for (const p of result.providers) {
            const star = p.isDefault ? "* " : "  ";
            const ok = p.health.ok ? "ok" : `error (${p.health.message ?? ""})`;
            console.log(`${star}${p.name}\t[${ok}]`);
          }
        },
        interactive: async (result) => {
          if (result.providers.length === 0) {
            await interactiveDetail({
              title: "providers",
              body: "No providers.",
            });
            return;
          }
          const rows: TableRow[] = result.providers.map((p) => ({
            id: String(p.name),
            label: `${p.isDefault ? "* " : "  "}${p.name}`,
            hint: p.health?.ok ? "ok" : "error",
            detail: JSON.stringify(p, null, 2),
          }));
          await interactiveTable({
            title: `providers — ${result.providers.length}`,
            rows,
          });
        },
        json: (result) => redactSecrets(result),
      });
    });

  providersCmd
    .command("set-default <name>")
    .description("Set the default tunnel provider")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (name: string, opts: TargetOutputFlags) => {
      const result = await apiPost(opts, `/default`, { provider: name });
      if (
        maybePrintJson(opts, {
          ok: true,
          action: "set-default",
          provider: name,
          result: redactSecrets(result),
        })
      )
        return;
      console.log(JSON.stringify(result, null, 2));
    });

  const domainsCmd = cmd
    .command("domains")
    .description("Manage custom domains on a tunnel");

  domainsCmd
    .command("add <tunnelId> <domain>")
    .option("--provider <name>")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (tunnelId: string, domain: string, opts: CommonFlags) => {
      const result = await apiPost(opts, `/${tunnelId}/domains`, {
        domain,
        provider: opts.provider,
      });
      if (
        maybePrintJson(opts, {
          ok: true,
          action: "domains-add",
          tunnelId,
          domain,
          result: redactSecrets(result),
        })
      )
        return;
      console.log(JSON.stringify(result, null, 2));
    });

  domainsCmd
    .command("rm <tunnelId> <domain>")
    .option("--provider <name>")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (tunnelId: string, domain: string, opts: CommonFlags) => {
      const qs = opts.provider
        ? `?provider=${encodeURIComponent(opts.provider)}`
        : "";
      const result = await apiDelete(
        opts,
        `/${tunnelId}/domains/${encodeURIComponent(domain)}${qs}`,
      );
      if (
        maybePrintJson(opts, {
          ok: true,
          action: "domains-rm",
          tunnelId,
          domain,
          result: redactSecrets(result),
        })
      )
        return;
      console.log(JSON.stringify(result, null, 2));
    });

  cmd
    .command("doctor")
    .description("Diagnose tunnel providers")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (opts: TargetOutputFlags) => {
      try {
        await runMultimode<HealthShape>({
          mode: pickOutputMode(opts),
          fetchData: () => apiGet<HealthShape>(opts, `/health`),
          plain: (health) => {
            console.log(`manager: ${health.manager}`);
            for (const p of health.providers) {
              console.log(
                `  ${p.name}: ${p.ok ? "ok" : `fail - ${p.message}`}`,
              );
            }
          },
          interactive: async (health) => {
            const lines: string[] = [`manager: ${health.manager}`];
            for (const p of health.providers) {
              lines.push(`  ${p.name}: ${p.ok ? "ok" : `fail - ${p.message}`}`);
            }
            await interactiveDetail({
              title: "tunnel doctor",
              body: lines.join("\n"),
            });
          },
          json: (health) => redactSecrets(health),
        });
      } catch (err) {
        console.error(`Failed to reach agent: ${err}`);
        process.exitCode = 1;
      }
    });
}
