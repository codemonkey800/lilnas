# Monitoring

Metrics go to Prometheus (kept 90 days), logs go to Loki (see `docs/logging.md`), and both are read in Grafana at `https://grafana.lilnas.io`. Twelve dashboards are provisioned from files in the repo; the Overview is the home page. The GPU box `lilnas-gpu` (`192.168.1.97`) is scraped over the LAN and pushes its logs to the same Loki; it sleeps when idle, so its data has gaps by design (see GPU box). Five security alert rules post to the Discord channel `#tdr-alerts` (see Alerting).

```mermaid
flowchart LR
  host["Host and containers<br/>node-exporter, cAdvisor, smartctl"] --> prom["Prometheus<br/>90 days"]
  apps["App /metrics<br/>tdr-bot, download, equations, me-token-tracker"] --> prom
  edge["Traefik, MinIO, Immich"] --> prom
  media["Sonarr, Radarr, SABnzbd<br/>via exportarr"] --> prom
  pg["Postgres x3<br/>via postgres_exporter"] --> prom
  gpu["lilnas-gpu over the LAN<br/>node-exporter, nvidia_gpu_exporter"] --> prom
  logs["Container output, Traefik access log,<br/>host journal (Alloy)"] --> loki["Loki<br/>90 days"]
  gpulogs["lilnas-gpu Alloy<br/>push via Traefik"] --> loki
  prom --> grafana["Grafana<br/>12 dashboards"]
  loki --> grafana
  grafana -->|"alert rules"| discord["Discord #tdr-alerts"]
```

## Dashboards

Files are in `infra/monitoring/grafana/provisioning/dashboards/json/`. Data source uids are `prometheus` and `loki`.

| Title          | uid                     | File                  | Answers                                                                                                           | Data sources     |
| -------------- | ----------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------- |
| Overview       | `lilnas-overview`       | `overview.json`       | Does anything need attention? Each panel links to its detail page                                                 | Prometheus, Loki |
| Infrastructure | `lilnas-infrastructure` | `infrastructure.json` | Host CPU, memory, load, network, and per-container resource use                                                   | Prometheus       |
| Storage        | `lilnas-storage`        | `storage.json`        | Filesystem fill per mount, disk I/O, MinIO capacity and buckets                                                   | Prometheus       |
| Disk Health    | `lilnas-disk-health`    | `disk-health.json`    | SMART health of the SATA HDDs and NVMe drives, btrfs device errors, temperatures, kernel SATA/NVMe errors         | Prometheus, Loki |
| Traefik        | `lilnas-traefik`        | `traefik.json`        | Request rate, errors and latency per entrypoint and service, TLS expiry                                           | Prometheus       |
| App Detail     | `lilnas-app-detail`     | `app-detail.json`     | One app's Node.js runtime, real HTTP traffic, jobs and logs (variable `app`)                                      | Prometheus, Loki |
| TDR Bot        | `lilnas-tdr-bot`        | `tdr-bot.json`        | LLM cost, tokens, latency and errors for the Discord bot                                                          | Prometheus, Loki |
| Media Stack    | `lilnas-media`          | `media.json`          | Sonarr, Radarr, SABnzbd, Emby and Immich health, queues, libraries, download speed and logs                       | Prometheus, Loki |
| Postgres       | `lilnas-postgres`       | `postgres.json`       | Connections, cache, locks, size, vacuum, WAL/checkpoints and per-server error logs for the three Postgres servers | Prometheus, Loki |
| Security       | `lilnas-security`       | `security.json`       | SSH, sshguard and sudo activity, web errors and probes, sign-ins (variable `ip`)                                  | Loki             |
| Logs           | `lilnas-logs`           | `logs.json`           | Log volume and a searchable stream per service                                                                    | Loki             |
| GPU Box        | `lilnas-gpu`            | `gpu.json`            | Is lilnas-gpu awake, how often it wakes, what keeps it up; GPU and CPU load, power, temperatures, its logs        | Prometheus, Loki |

The home page is set by `GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH` on the Grafana service. Grafana redirects `/` to `/d/default-home-dashboard/overview`, which is expected.

## Scrape jobs and exporters

Jobs are in `infra/monitoring/prometheus.yml`; the containers are in `infra/monitoring.yml`. None of the lilnas exporters publish a port: Prometheus reaches them on the compose network. The two `gpu-*` jobs scrape the GPU box over the LAN instead.

| Job                                                    | Target                                                                     | Image                                                   | Needs                                                                                                        |
| ------------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `prometheus`                                           | `localhost:9090`                                                           | `prom/prometheus:v3.15.0`                               |                                                                                                              |
| `node-exporter`                                        | `node-exporter:9100`                                                       | `prom/node-exporter:v1.12.1`                            | Host `/proc`, `/sys` and `/`; the `storage-volumes` sidecar writes the mount names it labels with            |
| `cadvisor`                                             | `cadvisor:8080`                                                            | `gcr.io/cadvisor/cadvisor:v0.55.1`                      | Privileged                                                                                                   |
| `traefik`                                              | `traefik:8082`                                                             | Traefik (`infra/proxy.yml`)                             |                                                                                                              |
| `minio`, `minio-bucket`                                | `storage:9000` (cluster and bucket metrics)                                | MinIO (`infra/shared.yml`)                              | Public metrics on the MinIO service                                                                          |
| `tdr-bot`, `equations`, `download`, `me-token-tracker` | each app's `/metrics` (8081, 8080, 8081, 8080)                             | the app's own image                                     |                                                                                                              |
| `smartctl` (60s)                                       | `smartctl-exporter:9633`                                                   | `prometheuscommunity/smartctl-exporter:v0.15.0`         | **Privileged**, `/dev` mounted read-only. Standby disks are not woken (`--smartctl.powermode-check=standby`) |
| `sonarr` (60s)                                         | `exportarr-sonarr:9707`                                                    | `ghcr.io/onedr0p/exportarr:v2.3.0`                      | API key file `infra/.env.exportarr-sonarr`                                                                   |
| `radarr` (60s)                                         | `exportarr-radarr:9708`                                                    | `ghcr.io/onedr0p/exportarr:v2.3.0`                      | API key file `infra/.env.exportarr-radarr`                                                                   |
| `sabnzbd` (60s)                                        | `exportarr-sabnzbd:9709`                                                   | `ghcr.io/onedr0p/exportarr:v2.3.0`                      | API key file `infra/.env.exportarr-sabnzbd`                                                                  |
| `immich`                                               | `immich:8081` (`component=api`), `immich:8082` (`component=microservices`) | Immich (`infra/immich.yml`)                             | `IMMICH_TELEMETRY_INCLUDE: all` and `IMMICH_HOST: 0.0.0.0` (v3.4.x answers scrapes with 400 without it)      |
| `postgres`                                             | `postgres-exporter-<server>:9187`, label `server`                          | `quay.io/prometheuscommunity/postgres-exporter:v0.21.1` | The `lilnas_monitor` role on each server; `.env.postgres-exporter`                                           |
| `gpu-node` (5s timeout)                                | `192.168.1.97:9100`, label `host=lilnas-gpu`                               | `prom/node-exporter:v1.12.1`, on the box                | Runs as root for RAPL; `idle-suspend.sh` writes the `lilnas_gpu_*` textfile metrics                          |
| `gpu-nvidia` (5s timeout)                              | `192.168.1.97:9835`, label `host=lilnas-gpu`                               | `utkuozdemir/nvidia_gpu_exporter:1.4.1`, on the box     | The NVIDIA container toolkit on the box                                                                      |

- **Postgres servers:** `tdr-bot-db`, `icloud-backup-db` and `immich-database`, one exporter each. Download and auth use SQLite, so they have none. `pg_up` is `0` until the role exists.
- **Exportarr:** `ENABLE_ADDITIONAL_METRICS` stays off. For Sonarr it makes scrapes about 8x slower, and for Radarr it adds nothing.
- **`node_*` on lilnas dashboards:** every lilnas query selects `job="node-exporter"`, because the box's node-exporter exports the same metric names (its btrfs root would otherwise be added to the Storage totals). Keep that matcher on new panels.
- **Immich:** the exposed business metric is `immich_users_total`, plus per-repository duration histograms and the `system_*` and `process_*` OpenTelemetry metrics. There are no `http_server_*` series.

## GPU box

`lilnas-gpu` suspends itself after 30 idle minutes and is woken on demand (`infra/gpu/README.md`). Its exporters and Alloy run on the box as compose project `lilnas-gpu` (`infra/gpu/monitoring/`), installed by hand over SSH; a push to `main` never deploys them.

- **Asleep is not down.** While it sleeps both `gpu-*` jobs are `up == 0` and every box series goes stale. The Overview's "Scrape targets" panels leave out `host="lilnas-gpu"` and show the box in its own Awake/Asleep tile instead. No alert covers it.
- **Event-driven panels.** Every GPU Box panel except the state row is empty for stretches the box slept, and `check-dashboards.mjs live` reports them `EMPTY (event-driven)` when it slept through the whole range.
- **Reasons it stays awake** (`lilnas_gpu_busy{reason}`, the first that holds): `keep_awake`, `logged_in`, `job_lock` (a CLI job holds a lock in `/run/lilnas-gpu-jobs/`), `comfy_queue` (ComfyUI has a prompt running or queued), `gpu_process` (a GPU process that is not ComfyUI, such as a Blender render), `gpu_util` and `load`. An idle ComfyUI holds a CUDA context but is recognised by its container's cgroup and ignored; the table is in `infra/gpu/README.md`.
- **ComfyUI** runs on the box (`infra/gpu/comfyui/`) and shows in the GPU Box dashboard only through the above: VRAM, power and temperature panels fill while it works, and `comfy_queue` or `job_lock` appears in "Kept awake by" during a job.
- **Blender** renders (`gpu-blender`, `infra/gpu/blender/`) are one container per job and show the same way: `job_lock` for the whole run, VRAM and GPU utilisation while it renders. Nothing changed in the dashboards, rules or scrape jobs.
- **Monitoring does not keep it awake.** Neither exporter is a GPU compute process and GPU utilisation stays at 0, so the idle check ignores them; scrapes and log pushes do not wake it (magic-packet WoL only).
- **Wakes** count the times `up{job="gpu-node"}` went from 0 to 1. `lilnas_gpu_last_suspend_timestamp_seconds` only records suspends by the idle timer.

## Alerting

Grafana evaluates the rules itself (there is no Alertmanager or Loki ruler) and posts to the Discord channel `#tdr-alerts` through a channel webhook. Everything is provisioned from `infra/monitoring/grafana/provisioning/alerting/` and is read-only in the Grafana UI.

| File                 | Holds                                                        |
| -------------------- | ------------------------------------------------------------ |
| `contact-points.yml` | The Discord message template, two contact points, the policy |
| `security-rules.yml` | The five rules below, in the Grafana folder Security         |

### Rules

All query Loki. "History" is what the rule would have done from 2026-11-16 (when the host journal reached Loki) to 2026-12-02.

| Rule                         | Fires when                                                                                                                                                                        | Evaluated                 | History                                                        |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------- |
| SSH login from a new address | A successful SSH login whose source /24 (IPv4) or address (IPv6) had no login in the previous 30 days. CI's `deploy` logins from Tailscale (100.64.0.0/10) are left out           | Every minute, last 10 min | Once: 99.131.35.101 on 2026-11-22, the owner's first login     |
| Failed web sign-ins          | 5 or more in 15 minutes on one hostname: Emby `AuthenticateByName` or Immich `/api/auth/login` answering 4xx, or `auth.lilnas.io` sending a sign-in to `/login?error=`            | Every minute, last 15 min | Never; the most in 15 minutes was 2 (Immich, from the LAN)     |
| SSH failed-login burst       | More than 100 failed SSH attempts in an hour (invalid user, failed password, disallowed user, known user with a wrong key; local `::1` retries excluded)                          | Every 5 min, last hour    | Never; 48 to 362 a day, busiest hour 31                        |
| Scanner probe spike          | More than 1,000 scanner probes (`.env`, `.git`, `.aws`, `wp-login`, `phpmyadmin`, `/@fs/`) in an hour                                                                             | Every 5 min, last hour    | 2026-11-18, -19 and -20; the median hour has 77                |
| Scanner probe answered       | A scanner probe the app itself answered with 2xx. Leaves out `lilnas-auth` redirects, dashcam, Immich, Emby `/dashboard/` and nexus-code `/@fs/` (see `docs/logging.md`, Queries) | Every 5 min, last 10 min  | Never (one Emby `/dashboard/.env` bookmark page, now excluded) |

- **Events and conditions:** "SSH login from a new address" and "Scanner probe answered" are labelled `kind=event` and go to the `tdr-alerts-events` contact point, which sends no RESOLVED message. The other three go to `tdr-alerts`, which sends FIRING and RESOLVED.
- **Timing:** grouped by rule, the first message after 30 seconds, changes every 5 minutes, and a repeat every 12 hours (24 for events) while still firing.
- **Errors:** a failing query fires a `DatasourceError` alert to the same channel, so a broken Loki is noticed. An empty result is normal and counts as OK.
- **New-address memory:** the first 30 days after the deploy can alert once for each of the owner's usual addresses that has not logged in since 2026-11-16.
- **`$` in rules:** Grafana does not expand environment variables inside rule fields, so LogQL's `${1}` and templates' `$labels` are written as-is. Contact point settings do expand `$__env{NAME}`.

### Webhook

The contact points read `DISCORD_ALERTS_WEBHOOK_URL`. `infra/monitoring/grafana/grafana-defaults.env` sets a placeholder on an `.invalid` host, because Grafana refuses to start when a Discord contact point has no URL; the optional `infra/.env.grafana.decrypted`, listed after it, overrides it. Until that file exists, alerts appear at `https://grafana.lilnas.io/alerting/list` and every send fails with a DNS error in Grafana's log.

Setting it up, once:

1. In Discord, on `#tdr-alerts`: Edit Channel, Integrations, Webhooks, New Webhook, then Copy Webhook URL.
2. In `/home/jeremy/lilnas`, create `infra/.env.grafana` with one line, `DISCORD_ALERTS_WEBHOOK_URL=<the URL>` (template: `infra/.env.grafana.example`).
3. `pnpm exec dotenvx encrypt -fk .env.keys -f infra/.env.grafana`. This encrypts the file in place and adds `DOTENV_PRIVATE_KEY_GRAFANA` to `.env.keys`.
4. `pnpm lilnas secrets verify && pnpm lilnas secrets decrypt`.
5. Copy the key to the host and the backup: `sudo install -o deploy -g deploy -m 0600 /home/jeremy/lilnas/.env.keys /opt/lilnas/.env.keys`, then refresh `/storage/backups/lilnas-secrets/`. Without this the next deploy stops at the decrypt step.
6. Commit `infra/.env.grafana` and push. The deploy decrypts it and recreates Grafana.

To change the URL later: `pnpm exec dotenvx set DISCORD_ALERTS_WEBHOOK_URL '<url>' -fk .env.keys -f infra/.env.grafana`, commit, push.

### Changing a rule

Edit `security-rules.yml`. Each query runs as-is in Grafana Explore (Loki), which is the place to try a threshold against past data. Check that Grafana accepts the files with a throwaway container, which has no Traefik labels and is not on the lilnas network, so its rules only log query errors:

```bash
docker run -d --name grafana-check -e DISCORD_ALERTS_WEBHOOK_URL=https://x.invalid/ \
  -v "$PWD/infra/monitoring/grafana/provisioning:/etc/grafana/provisioning:ro" grafana/grafana:13.2.4
until docker logs grafana-check 2>&1 | grep -qE 'HTTP Server Listen|Failed to provision'; do sleep 2; done
docker logs grafana-check 2>&1 | grep 'Failed to provision'; docker rm -f grafana-check
```

No output means the files were accepted (Grafana provisions before it starts listening). A rejected file stops Grafana from starting, so always run this before pushing.

## Secrets

Each is an encrypted env file (see `docs/deploy.md`, Secrets). The container loads the `.decrypted` sibling through `env_file:`.

| File                           | Variables                              | Loaded by                                |
| ------------------------------ | -------------------------------------- | ---------------------------------------- |
| `infra/.env.exportarr-sonarr`  | `APIKEY`                               | `exportarr-sonarr`                       |
| `infra/.env.exportarr-radarr`  | `APIKEY`                               | `exportarr-radarr`                       |
| `infra/.env.exportarr-sabnzbd` | `APIKEY`                               | `exportarr-sabnzbd`                      |
| `infra/.env.postgres-exporter` | `DATA_SOURCE_USER`, `DATA_SOURCE_PASS` | the three `postgres-exporter-*` services |
| `infra/.env.grafana`           | `DISCORD_ALERTS_WEBHOOK_URL`           | `grafana` (optional; see Alerting)       |

- **A new Postgres server** needs a `postgres-exporter-<name>` service, a target in the `postgres` job, and the `lilnas_monitor` role on that server. Create the role with `infra/monitoring/scripts/postgres-monitor-roles.sh` (add the container name to its `CONTAINERS` list first). It reads the password from the decrypted env file and is safe to re-run. `--drop` removes the role and `--dry-run` prints the SQL.
- **The role** has `LOGIN`, `pg_monitor` and `CONNECT` on its own database. It is not a superuser and has no table grants.
- **Never** write `${VAR}` in `infra/*.yml`: Compose would fill it from the encrypted `infra/.env`. Secrets reach a container through `env_file:` only.

## Adding or changing a dashboard

Edit the JSON under `infra/monitoring/grafana/provisioning/dashboards/json/`, using `storage.json` as the style reference. The provider reads the whole directory, so a new file needs no registration.

Rules for every dashboard:

- `uid` is `lilnas-<name>`, the tags include `lilnas`, the title is set, and the top-level `id` is `null`.
- It has one dashboard link of type `dashboards` with tag `lilnas` and `asDropdown: true`, so the dashboards link to each other.
- Panels use datasource uid `prometheus` or `loki`, and only metrics and labels seen in live data.
- A panel that can be empty for a legitimate reason has a `description` starting `Event-driven:` that says what makes data appear (for example, a ban, or a failed sign-in).

Check it with the checker (Node standard library only):

```bash
node infra/monitoring/scripts/check-dashboards.mjs lint [file.json ...]
node infra/monitoring/scripts/check-dashboards.mjs live [--range 24h] [--var name=value ...] [file.json ...]
```

| Command | What it does                                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `lint`  | Offline. Checks uid, tag, title, `id`, one datasource uid per panel, non-empty queries and that every `$variable` exists |
| `live`  | Runs every panel query against production, read-only, and reports `OK`, `EMPTY`, `EMPTY (event-driven)` or `ERROR`       |

Both run on this host without arguments for every dashboard. `live` needs the `lilnas-prometheus-1` and `lilnas-grafana-1` containers. `ERROR` is a bug in the dashboard; `EMPTY` without an `Event-driven:` description needs either one or a fix.

### What a push redeploys

| Change                                                                  | Deploy action                                                  |
| ----------------------------------------------------------------------- | -------------------------------------------------------------- |
| A file under `infra/monitoring/grafana/provisioning/`                   | Force-recreates Grafana                                        |
| `infra/monitoring/prometheus.yml`                                       | Force-recreates Prometheus                                     |
| `infra/monitoring/config.alloy`, `loki.yml`                             | Force-recreates Alloy or Loki                                  |
| `infra/gpu/**`                                                          | Nothing: install it on the box by hand (`infra/gpu/README.md`) |
| `infra/monitoring.yml`                                                  | `up -d` for its services; only changed ones restart            |
| An encrypted `infra/.env.exportarr-*` or `.env.postgres-exporter`       | Re-decrypts, then `up -d` for the services that load it        |
| `infra/.env.grafana` or `infra/monitoring/grafana/grafana-defaults.env` | Re-decrypts if needed, then `up -d grafana`                    |

Validate before pushing:

```bash
docker run --rm -v "$PWD/infra/monitoring/prometheus.yml:/p.yml:ro" --entrypoint promtool prom/prometheus:v3.15.0 check config /p.yml
docker compose -f infra/monitoring.yml config -q --no-env-resolution
docker compose -f infra/gpu/monitoring/docker-compose.yml config -q
pnpm exec prettier -c infra/monitoring infra/monitoring.yml infra/gpu docs
```

## Checking a deploy

- **Targets:** `https://prometheus.lilnas.io/targets` lists every job. All should be `UP`, except `gpu-node` and `gpu-nvidia` while the box sleeps. The Overview's "Targets that are down" panel shows the same.
- **Dashboards:** run `node infra/monitoring/scripts/check-dashboards.mjs live`. The summary should show no `ERROR`.
- **Provisioning:** `docker compose -p lilnas logs grafana` shows a rejected dashboard or alerting file with the reason.
- **Alert rules:** `https://grafana.lilnas.io/alerting/list` shows the five rules in folder Security; each should be Normal with health OK, not Error.
- **Exporter logs:** `docker compose -p lilnas logs <service>` for `smartctl-exporter`, `exportarr-sonarr`, `exportarr-radarr`, `exportarr-sabnzbd` and `postgres-exporter-<server>`. The same output is in Loki as `{service="<service>"}`.
- **A job is down:** `pg_up` of `0` means the `lilnas_monitor` role is missing or the password differs from the env file; run the roles script again. A failing exportarr job usually means a wrong `APIKEY`.

## What is not monitored yet

- **Alerting beyond security.** The only rules are the five security ones; disk health, targets down, backups and the like only show on the dashboards.
- **valkey.** Immich's cache has no exporter.
- **Emby's own API.** Emby is only seen through Traefik and its container metrics.
