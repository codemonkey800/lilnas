# lilnas-gpu

Gaming PC repurposed as a GPU box (Arch, headless, RTX 4090). LAN address
`192.168.1.97`, fixed by a UniFi DHCP reservation for MAC `c8:7f:54:09:90:40`.
It is not on Tailscale; lilnas reaches it over the LAN.

## Wake and sleep

- **Wake:** `scripts/wake-gpu.sh` broadcasts a Wake-on-LAN magic packet and waits
  for SSH. Run it from lilnas (or any LAN host). The NIC (`eno1`, igc) has
  `WakeOnLan=magic` in `/etc/systemd/network/10-wired.link`.
- **Sleep:** `lilnas-gpu-idle-suspend.timer` runs `idle-suspend.sh` every minute
  and suspends (S3) after `IDLE_MINUTES` (default 30, set in
  `/etc/default/lilnas-gpu-idle-suspend`) with none of these holding:

  | Busy reason (`lilnas_gpu_busy{reason}`) | Holds while                                                                                               |
  | --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
  | `keep_awake`                            | `/run/lilnas-gpu-keep-awake` exists (`sudo touch` it to stay up until the next reboot)                    |
  | `logged_in`                             | `who` lists someone (SSH with a terminal, console)                                                        |
  | `job_lock`                              | A file in `/run/lilnas-gpu-jobs/` names a live pid (see Job locks)                                        |
  | `comfy_queue`                           | ComfyUI's `/prompt` reports `queue_remaining` above 0: a prompt is running or queued                      |
  | `gpu_process`                           | `nvidia-smi --query-compute-apps` lists a process outside the ComfyUI container (Ollama, NVENC, Blender). |
  | `gpu_util`                              | GPU utilisation is above `GPU_UTIL_MAX` (5%)                                                              |
  | `load`                                  | The 1-minute load average is above `LOAD_MAX` (1.0)                                                       |

  An idle ComfyUI holds a CUDA context from the moment it starts, so it always
  shows in `--query-compute-apps`; the check tells its processes apart through
  `/proc/<pid>/cgroup` and the container label `io.lilnas.gpu.role=comfyui`, and
  counts only the others. If docker cannot be asked, nothing is excluded and the
  context counts as busy (fails closed). If ComfyUI does not answer on
  `127.0.0.1:8188` the queue check is skipped, and a generation that runs anyway
  shows as `gpu_util`. ComfyUI sitting idle never keeps the box up.

- Only wake from suspend is tested. Waking from a full power-off needs the BIOS
  wake-on-PCIe/LAN option on and ErP off.

## Install on the box

From `infra/gpu/` on lilnas:

```bash
scp idle-suspend.sh job-lock.sh lilnas-gpu-jobs.tmpfiles.conf lilnas-gpu-idle-suspend.* 192.168.1.97:/tmp/
ssh 192.168.1.97 'sudo install -m755 /tmp/idle-suspend.sh /usr/local/bin/lilnas-gpu-idle-suspend &&
  sudo install -m755 /tmp/job-lock.sh /usr/local/bin/lilnas-gpu-job &&
  sudo install -m644 /tmp/lilnas-gpu-jobs.tmpfiles.conf /etc/tmpfiles.d/lilnas-gpu-jobs.conf &&
  sudo systemd-tmpfiles --create /etc/tmpfiles.d/lilnas-gpu-jobs.conf &&
  sudo install -m644 /tmp/lilnas-gpu-idle-suspend.{service,timer} /etc/systemd/system/ &&
  sudo install -d -m755 /var/lib/node_exporter/textfile &&
  printf "IDLE_MINUTES=30\n" | sudo tee /etc/default/lilnas-gpu-idle-suspend &&
  sudo systemctl daemon-reload && sudo systemctl enable --now lilnas-gpu-idle-suspend.timer'
```

The textfile directory receives the script's metrics (see Monitoring). Without
it the script still works and just skips them. Test a run without suspending:
`sudo DRY_RUN=1 /usr/local/bin/lilnas-gpu-idle-suspend` prints the decision and
the metrics it would write. The keep-awake file hides every later check, so use
`sudo DRY_RUN=1 KEEP_AWAKE_FILE=/nonexistent ...` to see the rest.

## Job locks

`ssh host cmd` leaves no login record, so `who` cannot see a CLI job and the box
would suspend 30 minutes after the last GPU activity. A job says it is running
with a lock, `lilnas-gpu-job` (`job-lock.sh`):

```bash
ssh 192.168.1.97 lilnas-gpu-job hold <name> [max_seconds]   # until stdin closes (default 4 h)
ssh 192.168.1.97 lilnas-gpu-job run <name> -- <command...>  # around a command on the box
ssh 192.168.1.97 lilnas-gpu-job list
```

A lock is a file `/run/lilnas-gpu-jobs/<name>.<pid>` whose first line is the
owner's pid; `idle-suspend.sh` ignores files whose pid is gone, so a crash or a
reboot never leaves the box awake. `hold` is meant to run over SSH for as long
as its client lives: when the client exits or is killed the connection drops,
`read` sees EOF and the lock is removed. `scripts/gpu/lib/gpu.mjs`
(`takeJobLock`, `withJobLock`) wraps this for CLIs on lilnas, and `gpu-comfy`
and `gpu-blender` use it.

## Monitoring

Three containers in `monitoring/docker-compose.yml`, compose project
`lilnas-gpu`, installed by hand in `/opt/lilnas-gpu/monitoring` on the box. CI
never deploys them. Metrics and logs end up in lilnas's Prometheus and Loki and
show on the GPU Box dashboard (`https://grafana.lilnas.io/d/lilnas-gpu`).

| Service               | Image                                   | Port | What it does                                                                                    |
| --------------------- | --------------------------------------- | ---- | ----------------------------------------------------------------------------------------------- |
| `node-exporter`       | `prom/node-exporter:v1.12.1`            | 9100 | Host metrics, RAPL and hwmon (CPU socket power, CPU/VRM/board temps), the idle textfile metrics |
| `nvidia-gpu-exporter` | `utkuozdemir/nvidia_gpu_exporter:1.4.1` | 9835 | `nvidia-smi` per scrape: utilisation, VRAM, power, temperature, clocks, P-state                 |
| `alloy`               | `grafana/alloy:v1.21.0`                 | none | Pushes container output and the journal to `https://loki.lilnas.io/loki/api/v1/push` on lilnas  |

- **Scraping:** lilnas's Prometheus scrapes jobs `gpu-node` and `gpu-nvidia`
  over the LAN (`infra/monitoring/prometheus.yml`). Both ports are open to the
  LAN; there is no firewall on the box.
- **Logs:** every stream carries `host="lilnas-gpu"`; the journal is
  `service="gpu-host"`. Alloy reaches lilnas at `192.168.1.117` directly
  (`extra_hosts`), because the push route only admits `192.168.1.97` and the
  public hostname would arrive through the router's NAT as `192.168.1.1`. See
  `docs/logging.md`.
- **node-exporter runs as root:** the RAPL collector silently fails as the
  image's default `nobody` user.
- **Idle metrics:** each run of `idle-suspend.sh` writes
  `/var/lib/node_exporter/textfile/lilnas-gpu-idle.prom`
  (`lilnas_gpu_idle_seconds`, `lilnas_gpu_idle_limit_seconds`,
  `lilnas_gpu_busy{reason}` for the reasons in the table above, and `lilnas_gpu_idle_check_timestamp_seconds`). Just
  before a suspend it writes `lilnas-gpu-suspend.prom`
  (`lilnas_gpu_last_suspend_timestamp_seconds`), which survives reboots.
- **Sleep is unaffected:** none of the three is a GPU compute process
  (`nvidia-smi --query-compute-apps` shows only ComfyUI, which is ignored) and GPU utilisation stays at
  0, so they never count as busy. Scrapes and pushes never wake the box, since
  the NIC wakes on magic packets only.
- **While it sleeps:** both scrape jobs are `up == 0`, which is expected; the
  Overview's down count leaves the box out. Alloy's pending batch survives the
  suspend and is sent within a minute of waking; it retries forever while
  lilnas cannot be reached.

Install or upgrade, from the repo root on lilnas (running compose on the box is
fine; the rule against running compose by hand only covers the `lilnas`
project on lilnas):

```bash
ssh 192.168.1.97 'sudo install -d -m755 /var/lib/node_exporter/textfile /var/lib/alloy &&
  sudo install -d -o jeremy -g jeremy /opt/lilnas-gpu/monitoring'
scp infra/gpu/monitoring/docker-compose.yml infra/gpu/monitoring/config.alloy \
  192.168.1.97:/opt/lilnas-gpu/monitoring/
ssh 192.168.1.97 'cd /opt/lilnas-gpu/monitoring && docker compose -p lilnas-gpu up -d'
```

Check it from lilnas:

```bash
docker exec lilnas-prometheus-1 wget -qO- -T5 http://192.168.1.97:9100/metrics | grep '^lilnas_gpu'
docker exec lilnas-prometheus-1 wget -qO- -T5 http://192.168.1.97:9835/metrics | grep '^nvidia_smi_power_draw_watts'
ssh 192.168.1.97 'docker logs --since 5m lilnas-gpu-alloy-1 2>&1 | grep -c level=error'
```

## ComfyUI

Image and video generation, in `comfyui/docker-compose.yml`: compose project
`lilnas-gpu-comfyui` (a sibling of `monitoring/`'s `lilnas-gpu`, so neither sees
the other's containers as orphans), container `lilnas-gpu-comfyui`, installed by
hand in `/opt/lilnas-gpu/comfyui`. CI never deploys it. The whole path:

```mermaid
flowchart LR
  browser["browser"] -->|"https"| traefik["Traefik + lilnas-auth"]
  traefik --> gateway["comfy (nginx) on lilnas"]
  gateway -->|"192.168.1.97:8188"| comfyui["ComfyUI on lilnas-gpu"]
  gateway -.->|"asleep: /_gpu/wake"| waker["comfy-waker (host network)"]
  waker -.->|"Wake-on-LAN"| comfyui
  waker -->|"polls /history, copies /view"| files["/storage/files/gpu/comfy/date/"]
  cli["gpu-comfy (Claude)"] -->|"192.168.1.97:8188"| comfyui
  cli --> files
```

| Piece                                  | Where                        | Does                                                                                                                  |
| -------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `comfyui` container                    | the box, `192.168.1.97:8188` | ComfyUI + the built-in Manager. Image `mmartial/comfyui-nvidia-docker:ubuntu24_cuda13.0-20261129`, runs as uid 1000   |
| `lilnas-gpu-firewall.service`          | the box                      | `DOCKER-USER` rule: port 8188 answers only `192.168.1.117` (lilnas). Re-applied after every docker start              |
| `comfy` + `comfy-waker`                | lilnas, `infra/comfy.yml`    | `comfy.lilnas.io` gateway behind lilnas-auth; waker sends Wake-on-LAN and syncs outputs. Deployed by a push to `main` |
| `gpu-comfy`, `scripts/gpu/`            | lilnas                       | The CLI Claude uses, and the shared helper (`lib/gpu.mjs`)                                                            |
| Skill `plugins/lilnas/skills/comfyui/` | lilnas                       | Teaches Claude the CLI, the templates and how to view results                                                         |

### Install

From the repo root on lilnas. Install the box side first, then push `main` to
deploy the gateway (`docs/deploy.md`).

```bash
# 1. Firewall unit, job-lock helper and idle check v2 (see Install on the box above)
scp infra/gpu/comfyui/lilnas-gpu-firewall.sh infra/gpu/comfyui/lilnas-gpu-firewall.service 192.168.1.97:/tmp/
ssh 192.168.1.97 'sudo install -m755 /tmp/lilnas-gpu-firewall.sh /usr/local/bin/lilnas-gpu-firewall &&
  sudo install -m644 /tmp/lilnas-gpu-firewall.service /etc/systemd/system/ &&
  sudo systemctl daemon-reload && sudo systemctl enable --now lilnas-gpu-firewall.service'

# 2. Directories. basedir is a btrfs subvolume marked No_COW (see Models below)
ssh 192.168.1.97 'mkdir -p /opt/lilnas-gpu/comfyui/run &&
  sudo btrfs subvolume create /opt/lilnas-gpu/comfyui/basedir &&
  sudo chown jeremy:jeremy /opt/lilnas-gpu/comfyui/basedir &&
  chattr +C /opt/lilnas-gpu/comfyui/basedir'

# 3. Start it. The first start pulls the 4.7 GB image, then installs torch and
#    ComfyUI into ./run (about 15 GB, a few minutes)
scp infra/gpu/comfyui/{docker-compose.yml,download-models.sh,models.tsv} 192.168.1.97:/opt/lilnas-gpu/comfyui/
ssh 192.168.1.97 'cd /opt/lilnas-gpu/comfyui && docker compose up -d'

# 4. Once it answers, stop upgrades at every container start (the image clones
#    and pip-upgrades the latest ComfyUI on every start otherwise)
ssh 192.168.1.97 'cd /opt/lilnas-gpu/comfyui && echo DISABLE_UPGRADES=true > .env && docker compose up -d'

# 5. Models (a few minutes per 10 GB; holds a job lock so the box stays awake)
ssh 192.168.1.97 'cd /opt/lilnas-gpu/comfyui && nohup lilnas-gpu-job run models -- ./download-models.sh >download.log 2>&1 </dev/null &'

# 6. On lilnas, once: the directories the gateway's waker mounts, and the CLI
mkdir -p /storage/files/gpu /storage/app-data/comfy-waker
ln -s "$PWD/scripts/gpu/gpu-comfy.mjs" ~/.local/bin/gpu-comfy
```

A first-run `docker compose up -d` needs no Hugging Face token: every row of
`models.tsv` is public. For a gated model, put one line `Authorization: Bearer
<token>` in `/opt/lilnas-gpu/comfyui/hf-token` (mode 600); `download-models.sh`
hands it to curl as a header file, so it never shows in argv or logs. It is never
passed to the ComfyUI container.

### MuAPI

[`muapi-comfyui`](https://github.com/SamurAIGPT/muapi-comfyui) adds 12 nodes
(category `MuAPI`) that run cloud models from muapi.ai (Seedance, Kling, Veo,
Flux, Suno...) with one paid key. Generation happens on muapi's servers, not the 4090. Installed by hand and pinned to a reviewed commit (2026-12-11:
`9fcbb1e`; no `subprocess`/`eval`/`exec`, talks only to `api.muapi.ai` and
downloads only from `cdn.muapi.ai`):

```bash
ssh 192.168.1.97 'cd /opt/lilnas-gpu/comfyui/basedir/custom_nodes &&
  git clone https://github.com/SamurAIGPT/muapi-comfyui &&
  git -C muapi-comfyui checkout 9fcbb1ebf29313a280322343e9f17fe18f23fda7 &&
  docker exec -u 1000 lilnas-gpu-comfyui /comfy/mnt/venv/bin/uv pip install \
    --python /comfy/mnt/venv/bin/python opencv-python-headless'
```

Skip its `requirements.txt`: the venv already has everything but OpenCV, and
the GUI `opencv-python` it lists conflicts with the headless build. Review the
diff before moving the pin.

**The key** lives in `/opt/lilnas-gpu/comfyui/muapi.json` (`{"api_key": "..."}`,
mode 600, owner uid 1000), mounted at the container's `~/.muapi/config.json`
(read-write: the entrypoint chowns all of `/home/comfy` at start and exits on a
read-only mount). The nodes fall back to that file when their `api_key`
field is empty. **Leave the field empty and do not use the "MuAPI API Key"
node**: ComfyUI writes the whole workflow, inputs included, into every output,
and `comfy-waker` publishes outputs at files.lilnas.io. Create the file before
`docker compose up`, or Docker mounts a directory in its place. To set or
rotate the key without it touching argv or shell history:

```bash
ssh -t 192.168.1.97 'read -rsp "MuAPI key: " k && echo &&
  umask 077 && printf "{\"api_key\": \"%s\"}\n" "$k" > /opt/lilnas-gpu/comfyui/muapi.json'
```

The nodes read the file on every run, so a rotation needs no restart.

### YTDL nodes

[`ComfyUI-ytdl_nodes`](https://github.com/Saganaki22/ComfyUI-ytdl_nodes) adds
yt-dlp download and preview nodes (`YTDLLinksInput`, `YTDLDownloader`,
`YTDLPreview`). Installed by hand and pinned to a reviewed commit (2026-12-11:
`fe735ca`; no network code of its own, only `yt-dlp` and `ffmpeg` calls):

```bash
ssh 192.168.1.97 'cd /opt/lilnas-gpu/comfyui/basedir/custom_nodes &&
  git clone https://github.com/Saganaki22/ComfyUI-ytdl_nodes &&
  git -C ComfyUI-ytdl_nodes checkout fe735cab69bd640796d4de5bc867b8189574f3f0 &&
  docker exec -u 1000 lilnas-gpu-comfyui /comfy/mnt/venv/bin/uv pip install \
    --python /comfy/mnt/venv/bin/python yt-dlp ffmpeg-python &&
  docker restart lilnas-gpu-comfyui'
```

The container already has `ffmpeg`. The node's `__init__.py` also runs `pip
install` of its requirements on every start; that is a no-op once the two
packages above are in the venv. Update yt-dlp with the same `uv pip install -U
yt-dlp` when a site breaks. Downloads land in ComfyUI's output directory unless
the node's path is changed, so they are published at files.lilnas.io like any
other output.

### Models

`models.tsv` lists every file with its size and URL; `download-models.sh
[group...]` fetches what is missing, resumes partial files and renames a file
into place only at its full size. About 135 GB, all in `basedir/models/`:

| Group    | Files                                                                                                        | Size    | Used by                 |
| -------- | ------------------------------------------------------------------------------------------------------------ | ------- | ----------------------- |
| `sdxl`   | `sd_xl_base_1.0`                                                                                             | 6.9 GB  | `sdxl`                  |
| `flux`   | `flux1-dev-fp8` (all-in-one checkpoint from the ungated Comfy-Org repack)                                    | 17.2 GB | `flux-dev`              |
| `qwen`   | Qwen-Image fp8, its Qwen2.5-VL text encoder, VAE                                                             | 30.1 GB | `qwen-image`            |
| `wan`    | `umt5_xxl_fp8` text encoder, shared by all Wan templates                                                     | 6.7 GB  | all `wan22-*`           |
| `wan5b`  | Wan 2.2 TI2V 5B fp16, Wan 2.2 VAE                                                                            | 11.4 GB | `wan22-5b`              |
| `wan14b` | Wan 2.2 14B fp8 text-to-video and image-to-video (high + low noise), Wan 2.1 VAE, four 4-step LightX2V LoRAs | 59.9 GB | `wan22-14b-t2v`, `-i2v` |

`basedir` is a separate btrfs subvolume with `chattr +C` (No_COW). The box mounts
its root with `compress-force=zstd:3`, and btrfs compression options are
per-filesystem, not per-subvolume, so a subvolume alone cannot opt out; and
`compress-force` also overrides the per-file "no compress" property. A No_COW
file is never compressed. Checked with `filefrag -v`: a 256 MB file of zeros is
one plain extent in `basedir` and many `encoded` (compressed) extents in `run`.
The cost is no data checksums and no reflink-sharing for those files, which is
acceptable for re-downloadable models. `run/` (venv, source, caches, about 15 GB)
stays on the compressed filesystem. The subvolume also keeps the models out of
snapshots of `@`.

### Security

- **Port 8188 has no login** and ComfyUI can be told to run code through custom
  nodes, so only lilnas may reach it: `lilnas-gpu-firewall` adds one rule to
  `DOCKER-USER` matching the _original_ destination port (a published port is
  DNATed and forwarded, so Docker's own input rules never see it) and dropping
  any source but `192.168.1.117`. Loopback traffic on the box is not forwarded, so
  the idle check's `127.0.0.1:8188` still works, and the exporters use host
  networking, which the rule does not touch. The port is published on
  `192.168.1.97` and `127.0.0.1` only, never `0.0.0.0`, so docker-proxy cannot
  also expose it on IPv6.
- The unit runs `After=docker.service`, so for a few seconds after a boot
  Docker's containers can be up before the rule is. Nothing else on the LAN is
  expected to scan 8188 in that window.
- **ComfyUI-Manager** is the integrated one (`comfyui-manager` 4.6, past the
  CVE-2025-67303 fix in 3.38) with `security_level = normal`,
  `allow_git_url_install = False` and `allow_pip_install = False`, set by the
  `SECURITY_LEVEL`, `ALLOW_GIT_URL_INSTALL`, `ALLOW_PIP_INSTALL` variables. Check
  `basedir/user/__manager/config.ini` after any upgrade. Custom nodes have carried
  malware: install none without reading them.
- **Comfy's own API nodes are off** (`--disable-api-nodes`): no Comfy account
  sign-in. The one paid cloud path is the `muapi-comfyui` custom node pack (see
  MuAPI below), with its key in a file mount, never in the environment.
- The container gets `mem_limit: 50g` so a runaway workflow cannot take the
  whole 62 GB box. It runs ComfyUI as uid/gid 1000 (`WANTED_UID`/`WANTED_GID`),
  after the entrypoint's sudo-capable first step.

### Suspend and resume

Tested 2026-12-11 with ComfyUI running and 16.9 GB of models resident in VRAM
(SDXL and Flux.1 dev fp8 had just run): `sudo systemctl suspend`, Wake-on-LAN
from lilnas, and the box and ComfyUI answered again about 16 s after the packet.

- **The CUDA context and VRAM survive S3.** The container kept running (same
  start time, `restarts=0`, healthy), `nvidia-smi` showed the same 16.9 GB in
  use, and the two images generated afterwards with the same seed are
  pixel-identical to the ones made before the suspend (`ffmpeg -lavfi psnr`
  reports `inf`; only the PNG metadata differs, because it embeds the output
  prefix). The journal has `nvidia-suspend.service`, `PM: suspend entry (deep)`,
  `PM: suspend exit` and `nvidia-resume.service` in that order, and neither the
  kernel log nor ComfyUI's log has an `NVRM`/`Xid` line or a CUDA error.
- **Why it works without extra setup:** `nvidia-suspend.service` and
  `nvidia-resume.service` are enabled (Arch's `nvidia-utils`) and the driver
  reports `NVreg_PreserveVideoMemoryAllocations: 2` in `/proc/driver/nvidia/params`,
  so video memory is saved and restored across the sleep (the box has 1.7 TB
  free on the root filesystem that `/var/tmp` lives on). No `modprobe.d` file is
  needed.
- **So no systemd sleep hook is installed.** If a later driver update breaks it,
  the symptom is ComfyUI answering but failing every prompt with a CUDA error
  after a wake; the fix is a hook that restarts the container on resume, e.g.
  an executable `/usr/lib/systemd/system-sleep/lilnas-gpu-comfyui` containing
  `[ "$1" = post ] && docker restart lilnas-gpu-comfyui`. Rerun the test above
  after any NVIDIA driver update.

### Upgrade

The image does not pin ComfyUI: on a first start it clones the latest ComfyUI
into `run/ComfyUI` and pip-installs the rest. `DISABLE_UPGRADES=true` (set in
`.env` at install) stops that on every later start, so the running version is the
one installed: **ComfyUI v0.48.0 (+20 commits, `35415aed1`), frontend 1.61.17,
comfyui-manager 4.6, torch 2.14.1+cu130**.

```bash
# New image tag: edit the tag in comfyui/docker-compose.yml, then
scp infra/gpu/comfyui/docker-compose.yml 192.168.1.97:/opt/lilnas-gpu/comfyui/
ssh 192.168.1.97 'cd /opt/lilnas-gpu/comfyui && docker compose pull && docker compose up -d'

# New ComfyUI: run one start with upgrades on, test, then pin again
ssh 192.168.1.97 'cd /opt/lilnas-gpu/comfyui && echo DISABLE_UPGRADES=false > .env && docker compose up -d'
# ...check it answers and a template still runs, then:
ssh 192.168.1.97 'cd /opt/lilnas-gpu/comfyui && echo DISABLE_UPGRADES=true > .env && docker compose up -d'
```

After either, run the idle check once to confirm the idle ComfyUI is still
ignored (`sudo DRY_RUN=1 KEEP_AWAKE_FILE=/nonexistent lilnas-gpu-idle-suspend`
should say `idle for ...`) and `gpu-comfy run sdxl --set prompt=test`. If the
upgrade breaks, remove `run/` and `.env`; the next start reinstalls (`basedir/`
and the models stay).

### Wake gateway, output sync and the CLI

On lilnas, `infra/comfy.yml` (included from the root `docker-compose.yml`):

- **`comfy`** (nginx, behind `lilnas-auth`) proxies `comfy.lilnas.io` to
  `192.168.1.97:8188` with websockets (`/ws`), the original `Host` (ComfyUI
  rejects a request whose `Origin` and `Host` differ) and a 2 s connect timeout.
  When the box or ComfyUI does not answer: a browser page load gets
  `infra/comfy/waking.html` (it posts to `/_gpu/wake`, polls `/_gpu/status` and
  reloads when ComfyUI answers) and everything else, including the websocket,
  gets a `503` with a JSON body. lilnas-auth's cookies are not forwarded.
- **`comfy-waker`** (`infra/comfy/waker.mjs`, a stock `node` image running the
  mounted script) uses host networking, because a Wake-on-LAN broadcast cannot
  leave a bridged container (`net.ipv4.conf.all.bc_forwarding=0` on lilnas). It
  listens on the docker0 gateway `172.17.0.1:8189` only, answers `GET /status`
  and `POST /wake` (no packet when the box is already up; at most one per 20 s
  and 30 an hour), and while ComfyUI answers it polls `/history` every 20 s and
  downloads each finished prompt's `output` files over `/view` into
  `/storage/files/gpu/comfy/<date>/`. No SSH key is in a container. The ids it
  has handled are in `/storage/app-data/comfy-waker/state.json`.
- **`gpu-comfy`** (`scripts/gpu/gpu-comfy.mjs`) wakes the box itself (the CLI runs
  on the host), takes a job lock, queues a template from
  `scripts/gpu/comfy-templates/`, downloads the outputs into the same directory
  and prints their paths. Both downloaders skip a file that is already there with
  the same size, so a job done through the CLI is not fetched twice. The skill
  `plugins/lilnas/skills/comfyui/` teaches it.

`scripts/gpu/lib/gpu.mjs` is the part `gpu-comfy` and `gpu-blender` share: `ensureAwake`,
`takeJobLock`/`withJobLock`, `outputDir(app)` for
`/storage/files/gpu/<app>/<date>/`, `copyFromBox` (scp) and `publicUrl`.

Check it:

```bash
gpu-comfy status
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.1.97:8188/system_stats   # 200 from lilnas, a timeout from anywhere else
docker logs --since 10m lilnas-comfy-waker-1                                      # sync: <prompt> -> <path>
```

## Blender

Headless 3D rendering, driven by Claude from lilnas through the `gpu-blender` CLI:
a scene script (Blender Python, `bpy`) goes in, a still or an animation (frames,
mp4 and a contact-sheet PNG) comes out. There is no GUI, remote desktop, Flamenco
or Blender server. Blender is **5.2 LTS (5.2.5, supported to July 2028)** in a
container that exists for one render (`docker run --rm`); nothing runs between
renders and no port is open, so the firewall is untouched. Installed by hand;
CI never deploys it. The skill is `plugins/lilnas/skills/blender/`.

```mermaid
flowchart LR
  claude["Claude on lilnas"] -->|"writes scene.py"| cli["gpu-blender"]
  cli -->|"wake, job lock"| box["lilnas-gpu"]
  cli -->|"ComfyUI /free"| comfy["ComfyUI (192.168.1.97:8188)"]
  cli -->|"tar over ssh: scene, assets"| job["jobs/id on the box"]
  job --> run["docker run --rm: Blender + OptiX"]
  cache["assets/: Poly Haven cache"] -.->|"read-only"| run
  run -->|"tar over ssh: frames, mp4, contact sheet"| out["/storage/files/gpu/blender/date/job/"]
```

| Piece                                | Where                         | Does                                                                                                                                                                |
| ------------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/gpu/blender/Dockerfile`       | built on the box              | Official Blender 5.2.5 tarball (sha256-checked) on `debian:13-slim` plus ffmpeg and python3. Image `lilnas-gpu-blender:5.2.5`, 1.8 GB                               |
| `lilnas_bpy/`, `lilnas_assets.py`    | in the image, `/opt/lilnas`   | The helper module scene scripts import, and the Poly Haven cache layout and downloader                                                                              |
| `run-job.sh`, `runner.py`, `post.py` | in the image                  | Entrypoint; runs the script and renders; makes the mp4 and the contact sheet                                                                                        |
| `fetch.py`                           | in the image (`lilnas-fetch`) | Downloads a planned Poly Haven asset into the cache, md5-checked. The only container with network                                                                   |
| `scripts/gpu/gpu-blender.mjs`        | lilnas                        | The CLI. Shared helper `lib/gpu.mjs`; pure parts in `lib/blender.mjs` and `lib/polyhaven.mjs`                                                                       |
| `/opt/lilnas-gpu/blender/`           | the box                       | `build/` (image context), `jobs/<id>/` (one render, removed after copy-back, pruned after 3 days), `assets/` (Poly Haven cache), `cache/` (OptiX and kernel caches) |

### Install and upgrade

From the repo root on lilnas. One command does all of it; it holds a job lock so the
box does not suspend during the build (about 2.5 minutes, 1 GB of downloads):

```bash
gpu-blender install     # mkdir /opt/lilnas-gpu/blender/{assets,cache,jobs,build}; tar the
                        # build context over; docker build -t lilnas-gpu-blender:5.2.5
gpu-blender selftest    # a small still on OptiX; prints "device OPTIX NVIDIA GeForce RTX 4090"
ln -s "$PWD/scripts/gpu/gpu-blender.mjs" ~/.local/bin/gpu-blender   # once
```

It needs no sudo, no systemd unit and no firewall rule: everything lives under the
already jeremy-owned `/opt/lilnas-gpu`. Re-running `install` after editing
`lilnas_bpy/` or the scripts rebuilds only the last layers (seconds).

**Upgrade Blender:** pick the new 5.2.x (or later LTS) tarball and its sha256 from
`https://download.blender.org/release/Blender<x.y>/blender-<version>.sha256`, change
`BLENDER_VERSION` and `BLENDER_SHA256` in the Dockerfile and `BLENDER_VERSION` in
`scripts/gpu/lib/blender.mjs` (the image tag), `gpu-blender install`, then render
`scripts/gpu/blender-examples/tour.py` (it uses every helper and all three asset
kinds) and look at the contact sheet. A new feature release can rename bpy
properties (5.0 changed actions, `use_nodes` and the sky types): the tour fails with
a traceback where a helper needs updating. Old images stay on the box until
`docker image prune`.

### How a render runs

1. `gpu-blender render` wakes the box if needed, takes a job lock (`blender`) for the
   whole run, and checks the image exists.
2. **GPU sharing with ComfyUI.** ComfyUI keeps models in VRAM (about 17 GB after a
   Flux job). If its queue is empty the CLI posts `/free {unload_models, free_memory}`
   and waits for the VRAM to come back; if it is busy it waits up to 15 minutes
   (`--comfy-wait`) and then fails with a clear message (`--no-free` skips this). The
   next ComfyUI job reloads its models. Checked 2026-12-11: after a Flux job (VRAM
   16.9 GB used), a 1080p 120-frame render ran at 92 to 99% GPU utilisation using
   2.7 GB.
3. The scene and any `--assets` are tarred into `jobs/<id>/input/`, with a `job.json` (the
   box has no rsync; ssh plus tar needs nothing installed).
4. `docker run --rm` starts the container. It has: the nvidia runtime with
   `NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics` (OptiX's libnvoptix and
   libnvidia-rtcore are in the toolkit's graphics group; compute alone gives
   `OPTIX_ERROR_UNKNOWN`), `--network none`, `--read-only` with a 2 GB tmpfs `/tmp`,
   `--cap-drop ALL`, `no-new-privileges`, `--memory 32g`, `--pids-limit 2048`, the box
   user's uid, and three mounts: the job (rw), `assets/` (ro), `cache/` (rw). A scene
   script is arbitrary Python: this is what contains it.
5. Blender runs `runner.py`, which executes the script, applies the mode (preview:
   32 samples, half resolution; final: 256 samples, full) and OptiX with the OptiX
   denoiser, then renders. `post.py` makes `<name>.mp4` and `<name>_contact.png` (12
   evenly spaced frames in a 4-wide grid) from an animation's frames.
6. The results are tarred back into `/storage/files/gpu/blender/<date>/<HHMMSS>-<name>/`
   (with the scene script and `blender.log`), the job directory is removed, and the
   paths and `files.lilnas.io` links are printed. Ctrl-C or a kill removes the
   container and the job directory; a hard kill of the CLI leaves a container that the
   in-container `timeout` (`--timeout`, default 3600 s) stops.

Notes: the container prints `ERROR: init 254 result=11` once at start (the NVIDIA
runtime hook, on any container, exit status 0); the CLI hides it. Blender 5 logs its
progress only with `--log render --log-level info`, which `run-job.sh` passes. The full
log is `blender.log` in the output folder; the container's stdout (what Alloy ships to
Loki as `{host="lilnas-gpu", container=~"lilnas-blender-.*"}`) leaves out the per-frame
housekeeping lines.

### Poly Haven assets

`gpu-blender asset search|fetch|list`. Search and planning run on lilnas against
`api.polyhaven.com` (User-Agent `lilnas-gpu-blender/1.0`, generic on purpose; the API
requires a unique one); the box downloads the planned files in a container with network
and md5-checks them into `assets/<kind>/<slug>/<res>/` (`manifest.json` is written last,
so a partial download is never used). Sizes are printed first and anything over 100 MB
needs `--yes`. Assets are **CC0**; Poly Haven asks that commercial users of the API
contact them first, so this is for personal use. Scenes read the cache through
`lb.hdri`, `lb.polyhaven_material` and `lb.import_model`; renders have no network.

### Checks (2026-12-11)

Offline: `node --test scripts/gpu` (arguments, the container's flags, progress
parsing, ComfyUI sharing against a fake API, Poly Haven planning, the downloader against
a local server, `post.py` with ffmpeg, and that the skill documents every `lilnas_bpy`
name). On the box, with the examples in `scripts/gpu/blender-examples/`:

| Render                                                                              | Result                                                                       |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `still.py` (procedural), `--device optix`                                           | OptiX on the RTX 4090, 960x540 preview in 0.8 s of rendering, 5 s end to end |
| `turntable.py` 5 s, preview                                                         | 120 frames at 640x360 in 19 s; mp4 plus contact sheet                        |
| `turntable.py` 5 s, `--final --res 1920x1080 --samples 256`, right after a Flux job | 151 s of rendering; ComfyUI's 16.9 GB unloaded first; 233 MB of output       |
| `polyhaven.py` (HDRI, PBR ground, model)                                            | 0.4 s of rendering; the model's own textures resolve                         |
| `tour.py` (every helper), `transparent.py`                                          | animation OK; RGBA PNG with a shadow-catching floor                          |
| Error, `--timeout`, Ctrl-C, `--keep-blend`, `--assets`, `--step`, `--frames N`      | each behaves as documented; no container, job directory or lock left behind  |

After a render the idle check sees no job lock and no GPU process, so the box suspends
after the usual 30 minutes (see Wake and sleep); `gpu-blender status` shows the jobs.

## FigCraft and EffectCraft

The headless CLIs of [ArtCraft](https://getartcraft.com)'s
[FigCraft](https://getartcraft.com/apps/figcraft) and
[EffectCraft](https://getartcraft.com/apps/effectcraft), installed natively on
the box as the AUR packages `figcraft-bin` and `effectcraft-bin`, which repack
the official GitHub release binaries. CI never installs them.

Install or upgrade from lilnas, with the box awake (`scripts/wake-gpu.sh`). The
box has no AUR helper or `base-devel`, so package them on lilnas. `makepkg -d`
only packages: nothing is installed on lilnas. Read each `PKGBUILD` before
running `makepkg`, which executes it:

```bash
d=$(mktemp -d)
for p in figcraft-bin effectcraft-bin; do
  git clone https://aur.archlinux.org/$p.git "$d/$p"
done
less "$d"/*-bin/PKGBUILD
for p in figcraft-bin effectcraft-bin; do (cd "$d/$p" && PKGDEST="$d" makepkg -d); done

B=$(ssh 192.168.1.97 mktemp -d)
scp "$d"/*.pkg.tar.zst 192.168.1.97:"$B"/
ssh 192.168.1.97 "sudo pacman -U --noconfirm $B/*.pkg.tar.zst; rm -rf $B"
rm -rf "$d"
```

Run a job under a lock, or the box can suspend in the middle of it (see Job
locks):

```bash
ssh 192.168.1.97 lilnas-gpu-job run <name> -- effectcraft-cli render --comp <comp> --out <file.mp4>
```

`effectcraft-cli bench --gpu` renders on the 4090 over Vulkan. `effectcraft-cli
render` reports a software compositor and a software H.264 encoder in a CLI
session, so a CLI export does not use the GPU.
