# Exposing External Dev Services via lilnas-proxy

This document covers how to expose a Docker Compose project running on the NAS host at `https://<name>.dev.lilnas.io` using the shared `lilnas-proxy` network and the production Traefik proxy.

> **⚠️ Security:** Every exposed route is reachable from anywhere on the internet. Dev servers are typically unhardened — enable `lilnas-auth` gating for any route with data or debug surfaces. The example and skill both ship with gating active by default; to go public, swap `lilnas-auth` for `lilnas-cookie-strip`, never remove the middleware.

The guided path is the **`/lilnas:expose` skill** (recommended — includes safety guards, HMR config, and a live walkthrough). This document covers the manual path and install steps.

---

## Install the skill (one-time per machine)

```bash
# Register the lilnas repo as a local marketplace
/plugin marketplace add ~/dev/lilnas

# Install the lilnas plugin from that marketplace
/plugin install lilnas@lilnas-marketplace
```

After installing, `/lilnas:expose` is available from **any project** on this machine.

> **Note:** The install is a point-in-time snapshot. Changes made to the skill files in this repo do not propagate to your installed copy automatically — run `/plugin update lilnas@lilnas-marketplace` to pick up updates.

### Project-scope auto-enable (inside lilnas)

The plugin auto-enables when working inside the lilnas repo if `.claude/settings.json` is committed with an `enabledPlugins` entry. The per-machine `marketplace add` is still required first — project-scope activation is not zero-setup.

---

## One-time platform setup

```bash
docker network create lilnas-proxy
```

This creates the shared external network that Traefik uses to discover containers from other compose projects. Run this once; it persists across reboots. The production Traefik is already configured to join this network (`infra/proxy.yml`).

---

## Expose a project (manual path)

Add the following to your external project's `docker-compose.yml`:

```yaml
networks:
  lilnas-proxy:
    external: true   # must pre-exist: docker network create lilnas-proxy

services:
  <service>:
    # No `ports:` — Traefik routes via the shared network (no host port needed)
    networks:
      - default        # keep access to sibling services
      - lilnas-proxy   # join the shared proxy network
    labels:
      - traefik.enable=true
      - traefik.docker.network=lilnas-proxy          # REQUIRED — see note below
      - traefik.http.routers.dev-<name>.rule=Host(`<name>.dev.lilnas.io`)
      - traefik.http.routers.dev-<name>.entrypoints=websecure
      - traefik.http.routers.dev-<name>.tls=true
      - traefik.http.services.dev-<name>.loadbalancer.server.port=<port>
      # Swap this label (never remove it) to make the route public:
      - traefik.http.routers.dev-<name>.middlewares=lilnas-auth
      # Public, but without the visitor's lilnas session cookie (depends on auth being up):
      # - traefik.http.routers.dev-<name>.middlewares=lilnas-cookie-strip
```

To make a route public, swap `middlewares=lilnas-auth` for `middlewares=lilnas-cookie-strip`. The cost: the route returns errors while the auth backend is down or restarting, and it is still open to the internet with no login. A route with neither middleware is not part of the convention, because it receives the visitor's lilnas session cookie; see `plugins/lilnas/skills/expose/reference/caveats.md` (Why every route carries a middleware).

Replace `<name>` with your chosen subdomain and `<port>` with the container-internal port.

Then:
```bash
docker compose up -d
```

The route goes live within ~1 second. `docker compose down` removes it.

**Why `traefik.docker.network=lilnas-proxy` is required:** When a container joins two networks, Traefik v3 picks the routing network via non-deterministic Go map iteration — causing intermittent 502s. This label forces a deterministic choice.

---

## Dashboard

Exposed projects appear automatically on the dev server dashboard at `https://dev.lilnas.io`, alongside the lilnas dev stacks. It discovers them from the compose files under `~/dev/*`, so there is nothing to register. From there you can start and stop a project and follow its logs.

---

## Naming rules

- `<name>` must be a valid RFC 1123 DNS label: lowercase alphanumeric + hyphens, no leading/trailing hyphen, ≤63 chars.
- **Reserved names** (will shadow production routes — do not use): `traefik`, `auth`, `portal`, `equations`, `me-token-tracker`, `download`, `yoink`, `dashcam`, `macros`, `tdr-bot`, `prometheus`, `grafana`.
- Use the `dev-<name>` prefix on router names (as shown above) to avoid silent conflicts with production router names.
- If the service also joins `lilnas_default` (to reach production services by name), its **compose service name** must not match any production service (`download`, `tdr-bot`, `storage`, ...). Compose registers every service name as a DNS alias on each network the service joins, so a dev `download` answers alongside production's and production callers randomly reach the dev container. Suffix it instead: `download-dev`, `tdr-dev`.

Traefik does not warn on `Host()` conflicts — a careless `<name>` silently shadows a production route. **No runtime enforcement is provided in the manual path; the operator owns these rules.**

For the full reserved-name list and collision details, see `plugins/lilnas/skills/expose/reference/naming-safety.md`.

---

## HMR / WebSocket (dev servers behind TLS)

When running a Vite or Next.js dev server behind Traefik, HMR WebSockets require additional config. See `plugins/lilnas/skills/expose/reference/hmr-config.md` for per-framework snippets (Vite v7/v8, Next.js v15).

---

## Runnable example

A `traefik/whoami` fixture is bundled at `plugins/lilnas/skills/expose/examples/docker-compose.yml`. It ships with `lilnas-auth` active, shows the `lilnas-cookie-strip` swap as the commented alternative, and demonstrates the full label set.

---

## Caveats

- **Same-host only.** The external project must run on the NAS Docker host.
- **Container must bind `0.0.0.0`.** Traefik cannot reach a service bound only to `localhost`.
- **Shared wildcard TLS cert.** All `*.dev.lilnas.io` routes share one wildcard cert (DNS-01 via the `le` resolver, Namecheap provider), managed by the production Traefik — no per-host cert is issued. Router labels must use `tls=true`, not `tls.certresolver=le`; setting `certresolver` requests a wasteful per-host cert instead of reusing the wildcard and eats into the ~50 new certs/week Let's Encrypt rate limit.
- **Idle reaping.** `apps/dev-idle-reaper` auto-enrolls every `*.dev.lilnas.io` route and stops+removes it (the whole project, for projects under `~/dev`) after 2 hours with no logged-in visitor (judged from the auth service, not network traffic). Tune with `lilnas.idle-reap.max-idle-hours=<n>`; opt out with `lilnas.idle-reap.enabled=false`.
- **DNS interaction.** `*.dev.lilnas.io` resolves via the existing `*.lilnas.io` wildcard. If any explicit DNS record is added under `dev`, the wildcard stops covering `*.dev.lilnas.io`.

See `plugins/lilnas/skills/expose/reference/caveats.md` for the full list.
