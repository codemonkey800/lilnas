# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

### Core Build & Development

```bash
# Install all dependencies
pnpm install

# Build all packages (uses Turbo for caching)
pnpm run build

# Run linting across all packages
pnpm run lint
pnpm run lint:fix

# Type check all packages
pnpm run type-check

# Clean all build artifacts
pnpm run clean

# Run tests for a package
pnpm test

# Run tests in watch mode
pnpm test:watch

# Clean all node_modules (useful for troubleshooting)
pnpm run clean:modules
```

### Testing

```bash
# Run tests in packages that have test suites
pnpm test

# Run tests in watch mode for development
pnpm test:watch

# Test files are located in __tests__ directories
# Packages with test coverage:
# - @lilnas/utils - Utility functions testing with Jest
# - @lilnas/tdr-bot - Message handler and service tests
# Tests are automatically run in CI for changed packages
# Coverage reports are generated in coverage/ directories
```

### Monitoring & Observability

The monitoring stack (Prometheus, Grafana, Loki, Alloy, Node Exporter, cAdvisor, and the smartctl, exportarr and postgres exporters) is defined in `infra/monitoring.yml` and deployed as part of the production `docker-compose.yml`. The GPU box (`lilnas-gpu`, 192.168.1.97) runs its own exporters and Alloy from `infra/gpu/monitoring/`, installed by hand on the box (`infra/gpu/README.md`). The box also runs ComfyUI (https://comfy.lilnas.io, behind lilnas-auth, wakes the box on demand): drive it from lilnas with the `gpu-comfy` CLI (`scripts/gpu/`, skill `plugins/lilnas/skills/comfyui/`); outputs land in `/storage/files/gpu/` (served at files.lilnas.io). The wake gateway is `infra/comfy.yml`; what keeps the box awake is in `infra/gpu/README.md`. It also renders Blender scenes headless (Cycles/OptiX): write a bpy script and run it with the `gpu-blender` CLI (`scripts/gpu/gpu-blender.mjs`, image in `infra/gpu/blender/`, skill `plugins/lilnas/skills/blender/`); results land in `/storage/files/gpu/blender/`, and install/upgrade is in `infra/gpu/README.md` (Blender).

```bash
# Start the monitoring stack
docker-compose up -d prometheus grafana loki alloy node-exporter cadvisor

# View Grafana dashboards (production)
# https://grafana.lilnas.io

# Check Prometheus targets and scrape status
# https://prometheus.lilnas.io/targets

# View logs for a specific service in Loki via Grafana Explore:
# Data source: Loki, Label filter: service = <service-name>

# Check Prometheus metrics directly (from within Docker network)
curl http://prometheus:9090/api/v1/targets

# Query logs from a running container
docker-compose logs -f <service-name>

# Check NestJS app metrics endpoint (production, internal only)
# curl http://<service-name>:8080/metrics
```

**Logs:** container output, the Traefik access log and the host journal (sshd, sudo, sshguard, kernel) are shipped to Loki by Alloy. `docs/logging.md` covers the labels, what is masked, and ready-made queries for checking SSH logins and web probes.

**Dashboards:** twelve dashboards are provisioned from `infra/monitoring/grafana/provisioning/dashboards/json/*.json` (uid `lilnas-*`, tag `lilnas`); Grafana re-reads them when a push recreates it, and `node infra/monitoring/scripts/check-dashboards.mjs lint|live` validates them offline and against production data. Dashboards, scrape jobs, secrets and how to add a dashboard are in `docs/monitoring.md`.

**Storage paths:**

- Prometheus data: `/storage/app-data/prometheus`
- Grafana data: `/storage/app-data/grafana`
- Loki data: `/storage/app-data/loki`
- Alloy positions: `/storage/app-data/alloy`

### Service Management

```bash
# Start services in development mode
docker-compose -f docker-compose.dev.yml up -d

# Start specific service
docker-compose -f docker-compose.dev.yml up -d <service-name>

# View service logs
docker-compose -f docker-compose.dev.yml logs -f <service-name>

# Show status of services
docker-compose -f docker-compose.dev.yml ps

# Start a shell within a container
docker-compose -f docker-compose.dev.yml exec <service-name> sh

# Stop services
docker-compose -f docker-compose.dev.yml down

# Production deployment commands
docker-compose up -d [services...]      # Deploy services
docker-compose down [services...]       # Bring down services
```

### Individual Package Development

```bash
# Work in a specific app
cd apps/<app-name>

# Work in a specific library package
cd packages/<package-name>

# For NestJS backends (equations, me-token-tracker)
pnpm run dev      # Hot-reload development server
pnpm run build    # Production build
pnpm run start    # Run production build

# For Next.js frontends (portal)
pnpm run dev      # Development server
pnpm run build    # Production build
pnpm run start    # Production server

# For Vite-based frontends (dashcam)
pnpm run dev      # Development server (port 8080)
pnpm run build    # Production build
pnpm run preview  # Preview production build

# For hybrid apps (tdr-bot, download)
pnpm run dev              # Both backend + frontend
pnpm run dev:backend      # Backend only
pnpm run dev:frontend     # Frontend only
pnpm run dev:graph-test   # Special mode for tdr-bot AI testing (GRAPH_TEST=true)

# Testing (where available)
pnpm test                 # Run tests for the package
pnpm test:watch          # Run tests in watch mode
```

## CI/CD and GitHub Actions

The project uses GitHub Actions for continuous integration and AI-powered development assistance.

### Automated Testing Workflow

The `test.yml` workflow automatically:

- Detects changed packages in PRs
- Runs tests only for affected packages
- Executes lint and type-check for changed code
- Uploads test results and coverage reports
- Uses pnpm caching for fast builds

## Architecture Overview

### Monorepo Structure

lilnas is a TypeScript monorepo using pnpm workspaces with Turbo build orchestration. It's a self-hosted NAS system with multiple integrated services.

The monorepo is split into two top-level directories:

- `apps/` — Deployable applications (NestJS services, Next.js frontends, Vite apps, Discord bots)
- `packages/` — Shared libraries consumed by apps

### Package Categories

**Applications (`apps/`):**

_Frontend Applications:_

- `@lilnas/portal` - Next.js application portal/dashboard (`apps/portal/`)
- `@lilnas/dashcam` - Vite+React dashcam video viewer (`apps/dashcam/`)

_Full-Stack Applications (NestJS + Next.js):_

- `@lilnas/tdr-bot` - Discord bot with AI (LangChain, OpenAI) + admin interface (`apps/tdr-bot/`)
- `@lilnas/download` - Video download service with web UI (yt-dlp, ffmpeg) (`apps/download/`)
- `@lilnas/dev` - Dev server dashboard at dev.lilnas.io: lists, starts/stops and tails logs of dev stacks (`apps/dev/`)
- `@lilnas/icloud-backup` - Family iCloud photo backup (icloudpd) with Immich user/library setup; backend :8081 and frontend :8080 in two containers (`apps/icloud-backup/`)

_Backend Services (NestJS):_

- `@lilnas/equations` - LaTeX equation rendering with Docker sandbox security (`apps/equations/`)
- `@lilnas/me-token-tracker` - Cryptocurrency tracking Discord bot (`apps/me-token-tracker/`)

**Shared Libraries (`packages/`):**

- `@lilnas/utils` - Shared utilities and types
- `@lilnas/ui` - Design system: Tailwind theme (`theme.css`) and React components (`packages/ui`)
- `@lilnas/media` - Radarr/Sonarr API clients
- `@lilnas/eslint` - Shared ESLint config
- `@lilnas/prettier` - Shared Prettier config

### Infrastructure Stack

- **Reverse Proxy:** Traefik with Let's Encrypt SSL
- **Storage:** MinIO (S3-compatible object storage)
- **Authentication:** Forward Auth with OAuth
- **Development:** Docker Compose with volume mounts
- **Production:** Multi-stage Docker builds

### Storage Architecture

The server uses a semantic directory structure for organizing different types of data. See `docs/semantic-storage.md` for comprehensive documentation about:

- Storage directory purposes and usage patterns
- Volume mapping configurations
- Backup tier strategy
- Best practices for storage planning

### Archived Planning Docs

`docs/archive/` — historical brainstorms, ideation, plans, PRDs, solutions, and runbooks from the retired compound-engineering workflow. Frozen historical record, not active guidance — do not read proactively; only look there if explicitly asked to check repo history.

### Key Docker Compose Files

**Root-level orchestration:**

- `docker-compose.yml` / `docker-compose.dev.yml` - Main orchestration files

**Infrastructure services in `infra/`:**

- `proxy.yml` / `proxy.dev.yml` - Traefik and authentication
- `shared.yml` / `shared.dev.yml` - Storage and shared services
- `media.yml` - Media stack (Sonarr, Radarr, Emby)
- `immich.yml` - Photo management
- `monitoring.yml` - System monitoring
- `minecraft.yml` - Minecraft server deployment
- `palworld.yml` - Palworld game server deployment

**App-specific deployment:**

- `apps/*/deploy.yml` - Production deployment for each app
- `apps/*/deploy.dev.yml` - Development deployment for each app

### Dev servers

The dev server dashboard at `https://dev.lilnas.io` (`apps/dev`) lists every dev stack on this host: the lilnas apps' `apps/*/deploy.dev.yml` (`download`, `icloud-backup`, `tdr-bot`, `theater`) and the compose projects under `~/dev/*` (`docker-compose*.yml`). It shows state and last visit, and can start/stop each stack and stream its logs. Idle stacks are still stopped by `apps/dev-idle-reaper`. To start a lilnas dev stack by hand, use the dev project name and the app's own file, since the root dev compose fails on missing env files:

```bash
docker compose -p lilnas-dev -f apps/<x>/deploy.dev.yml up -d
```

`icloud-backup`'s dev stack is the built image, not hot reload (its sign-in form needs port 8080, so the backend/frontend split runs as deployed): start it with `up -d --build`. See `apps/icloud-backup/README.md` for its dry-run variables.

### Exposing External Dev Services

To expose a Docker Compose project running outside this repo at `https://<name>.dev.lilnas.io`:

- **Guided path:** `/lilnas:expose` — the `lilnas` plugin skill walks through the convention, safety guards, and HMR config. Install once per machine: `/plugin marketplace add ~/dev/lilnas` then `/plugin install lilnas@lilnas-marketplace`.
- **Manual path + full docs:** `docs/lilnas-expose.md`
- **Runnable example:** `plugins/lilnas/skills/expose/examples/docker-compose.yml`
- **Convention reference:** `plugins/lilnas/skills/expose/reference/`

The production Traefik (`infra/proxy.yml`) is already attached to the `lilnas-proxy` external network. The one-time host setup is `docker network create lilnas-proxy`.

## Security Considerations

### LaTeX Equations Service Security

The equations service implements comprehensive security measures:

- **Input Validation:** Zod schemas block dangerous LaTeX commands
- **Command Injection Prevention:** Uses secure spawn without shell
- **Docker Sandbox:** Isolated LaTeX compilation with resource limits
- **Rate Limiting:** Multi-tier throttling (3/min, 20/15min, 50/hour)
- **Resource Monitoring:** Memory, CPU, and file size limits

Critical security files:

- `apps/equations/src/validation/equation.schema.ts` - Input validation
- `apps/equations/src/utils/secure-exec.ts` - Safe command execution
- `apps/equations/latex-sandbox.dockerfile` - Docker sandbox
- `apps/equations/SECURITY.md` - Complete security documentation

### Development vs Production

- **Development:** Single container, volume mounts, localhost domains
- **Production:** Multi-stage builds, SSL certificates, lilnas.io domains

## AI/LLM Integration

### TDR-Bot Architecture

The `@lilnas/tdr-bot` package includes sophisticated AI capabilities:

- **LangChain Integration:** `@langchain/core`, `@langchain/openai`, `@langchain/langgraph`
- **AI Workflows:** LangGraph for complex conversation flows
- **Tool Integration:** Tavily search, Discord.js, Docker management
- **Graph Testing Mode:** `pnpm run dev:graph-test` for AI workflow development
- **End-to-end testing in Discord:** `pnpm ai-test "<message>"` in `apps/tdr-bot` posts as the dev-only TDR Bot Tester bot and prints tdr-bot's replies as JSON (setup and loop in `apps/tdr-bot/README.md`, "AI end-to-end testing"; agent workflow, including testing a branch or a run's trial checkout, in skill `plugins/lilnas/skills/tdr-bot-test/`)

### Message Handling

- Message processing pipeline in `src/message-handler/`
- LLM service integration with OpenAI
- Tools and function calling capabilities
- Discord command system via Necord

## Important Development Notes

### Dependency Management

- Uses pnpm workspaces with workspace protocol (`workspace:*`)
- Shared configs ensure consistency across packages
- Turbo handles build caching and dependency order

### Docker Development Workflow

1. Start services with `docker-compose -f docker-compose.dev.yml up -d <service>`
2. View logs with `docker-compose -f docker-compose.dev.yml logs -f <service>`
3. Services auto-reload with volume mounts

### Docker Base Images

The project uses a layered Docker base image system for consistent environments:

**Image Hierarchy** (published to `ghcr.io/codemonkey800/lilnas-<x>`):

- `lilnas-node-base` - Base Node.js environment with common dependencies
- `lilnas-monorepo-builder` - Build environment with pnpm and turbo
- `lilnas-node-runtime` - Lightweight runtime for Node.js services
- `lilnas-nextjs-runtime` - Specialized runtime for Next.js applications
- `lilnas-dev` - Dev container image, local-only, never pushed

**Building Base Images:**

CI (`.github/workflows/ci.yml`, job `base-images`) rebuilds and pushes the four production images whenever `infra/base-images/**` changes. Locally:

```bash
# Local tags only (also creates the ghcr.io-named tags so app Dockerfiles build offline)
./infra/base-images/build-base-images.sh

# One-time GHCR bootstrap (needs `docker login ghcr.io`)
./infra/base-images/build-base-images.sh --push
```

**Important: Production Is Not This Checkout**

`/home/jeremy/lilnas` is dev-only. Production runs the `lilnas` compose project from `/opt/lilnas` (owned by the `deploy` user) and is deployed by pushing to `main`: CI builds the affected images on GitHub runners, pushes them to GHCR, and SSHes over Tailscale to run `docker compose pull`/`up -d` for the affected services. Never run `docker compose up/down/restart/pull/--build` against the `lilnas` project from a dev checkout except as the emergency path in `docs/deploy.md`. Rollback: `LILNAS_TAG=<sha> docker compose up -d <svc>` in `/opt/lilnas`. See `docs/deploy.md` for the change → action table, manual deploys, secrets, and host setup.

### Build Process

- Turbo orchestrates builds with dependency awareness
- Multi-stage Docker builds separate build and runtime
- TypeScript compilation uses SWC for performance
- Next.js apps use standalone output for Docker optimization

### Turbo Build System

Turbo (v2.11.10) provides intelligent build orchestration with caching:

**Configuration (`turbo.json`):**

- Build outputs: `.next/**` and `dist/**` directories
- Dependency-aware builds: `dependsOn: ["^build"]` ensures dependencies build first
- Automatic caching prevents unnecessary rebuilds

**Cache Management:**

```bash
# Clear turbo cache (included in pnpm run clean)
rm -rf .turbo

# Force rebuild without cache
pnpm run build --force

# See what would be built
pnpm run build --dry-run
```

### Environment Configuration

- Development: `docker-compose.dev.yml` with localhost
- Production: `docker-compose.yml` with SSL and domains
- Service discovery via Traefik labels
- Environment variables defined in Docker Compose files

### Production Deployment

Commands can be run directly on the production server via `ssh lilnas.io`.

Production deploys happen by pushing to `main` (see `docs/deploy.md`). Manual equivalents:

```bash
# Everything, from GitHub (dry_run defaults to true)
gh workflow run ci.yml -f dry_run=false -f full=true

# Read-only checks on the host
docker compose ls
docker compose -p lilnas ps
docker compose -p lilnas logs -f <service-name>
```

**Always deploy from the root `docker-compose.yml`. Never run the individual `apps/*/deploy.yml` or `infra/*.yml` files standalone** (e.g. `cd apps/<app-name> && docker-compose -f deploy.yml up -d`). The root compose file `include`s every app and infra file; invoking one directly isolates it from the `lilnas-proxy` network and other shared config.

**Deployment Files:**

- `apps/*/deploy.yml` - Production Docker Compose for each app (included by the root `docker-compose.yml`; not meant to be run standalone). Locally built services use `image: ghcr.io/codemonkey800/lilnas-<name>:${LILNAS_TAG:-latest}`
- Uses `*.lilnas.io` domains with automatic SSL via Let's Encrypt
- Traefik authentication middleware (`lilnas-auth@docker`)
- Restart policies: `unless-stopped` for reliability

### Environment Variables

Each app owns its own environment files under `apps/<app>/`:

- **`.env`** — development values (gitignored)
- **`.env.prod`** — production values, **committed encrypted** with dotenvx (`KEY=encrypted:…`); compose reads the gitignored `.env.prod.decrypted` sibling that `pnpm lilnas secrets decrypt` writes
- **`.env.example`** — committed template showing required variables

Infra env files follow the same model: `infra/.env` and `infra/.env.<name>` are committed encrypted and compose reads `infra/.env*.decrypted`. Private keys live in the gitignored `.env.keys` (never commit, never print). Change a value with `pnpm exec dotenvx set KEY value -fk .env.keys -f <file>`, check with `pnpm lilnas secrets verify`, commit and push — the deploy re-decrypts on the host. Full procedure in `docs/deploy.md` (Secrets).

`deploy.dev.yml` loads `.env`; `deploy.yml` loads `.env.prod.decrypted` — both via Docker Compose's `env_file:`, relative to the app's own directory. Each app's `pnpm dev` script runs the dev server directly and does not load `.env` itself, so run it inside the dev container (or export the variables yourself).

Not every app has environment variables — `portal` and `dashcam` have none. `tdr-code` is a special case: its processes run directly on the deploy host rather than in a container, so it uses a single plain `.env` for both dev and prod (see `docs/archive/runbooks/tdr-code-phase-d-forward-auth-cutover.md`).

## Best Practices

### Container and File Management

- Always cleanup docker containers that are created for commands. Always clean up any temporary files too. This happen only after completion in case the temporary files or containers are needed for later.

## Code Quality and Development Guidelines

### Coding Standards

- Follow coding conventions based on the prettier and eslint config
- ESLint configurations use the new flat config format (`eslint.config.cjs`)
- Each package has its own ESLint configuration
- Try to avoid using `any` types
- UI primitives come from `@lilnas/ui`; raw palette utilities are lint errors (see `DESIGN.md`).
- Always write optimal code that follows best practices
- **Whenever writing to a file, ensure that it passes prettier and lint checks for the package you're editing the file in.**

## Domain Configuration

### Local Development Domains

- Local services will be located under the \*.localhost subdomain. For example, traefik.localhost or storage.localhost.
- always use cns() when combining class names or when you need to split up long class names on multiple lines
