# @vibecontrols/vibe-plugin-tunnel

Unified tunnel manager plugin for VibeControls Agent. Facade over registered
concrete tunnel providers such as `@vibecontrols/vibe-plugin-tunnel-vibetunnels`
(frp) and `@vibecontrols/vibe-plugin-tunnel-cloudflare` (cloudflared).

This plugin owns the `/api/tunnels/*` REST surface on the agent and dispatches
each request to the correct provider based on an explicit `provider` field
or the configured default.

## Install

```
bun install -g @vibecontrols/vibe-plugin-tunnel
```

Installed automatically by `vibe start` as part of the default tunnel
plugin set.

## Usage

```
# List all tunnels across every provider
vibe tunnel list

# List registered providers with capabilities
vibe tunnel providers

# Set the default provider
vibe tunnel providers set-default tunnel-vibetunnels

# Open a tunnel to a local port and start it (prints the public URL)
vibe tunnel create --port 3000
vibe tunnel create --port 22 --protocol tcp --provider tunnel-cloudflare

# Prepare one without starting it, then start or stop it by id
vibe tunnel create --port 3000 --no-start
vibe tunnel start <tunnelId>
vibe tunnel stop <tunnelId>
```

Every command talks to the agent of the current profile on the port it
runs on. Pass `--agent-url http://localhost:<port>` (or set `AGENT_URL`)
to pick another agent; `vibe list` shows which agents run and where. The
commands sign in with the agent's API key from `AGENT_API_KEY`, else the
key the agent keeps for the signed-in user, so run them on the agent's
machine as the user who started it.

The local key is only sent to an agent on this machine (`localhost`,
`127.0.0.1`, `::1`). For an `--agent-url` on another host the commands send
no key unless you set both `AGENT_API_KEY` and
`VIBECONTROLS_SEND_API_KEY_TO_REMOTE=1`; with `AGENT_API_KEY` alone they stop
and tell you so.

## Design

The manager does not implement the `TunnelProvider` interface itself. It
uses the agent's service registry to look up concrete providers by name:

```ts
const provider = serviceRegistry.getProviderByName<TunnelProvider>(
  "tunnel",
  "tunnel-vibetunnels",
);
```

Each operation accepts an optional `provider` argument. If omitted the
manager resolves the default from agent config
(`db:provider:default:tunnel`).

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->
