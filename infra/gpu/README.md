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
  `/etc/default/lilnas-gpu-idle-suspend`) with no login, no GPU process, GPU
  utilisation under 5% and load under 1.0. `touch /run/lilnas-gpu-keep-awake`
  keeps it up until the next reboot.
- Only wake from suspend is tested. Waking from a full power-off needs the BIOS
  wake-on-PCIe/LAN option on and ErP off.

## Install on the box

```bash
scp idle-suspend.sh lilnas-gpu-idle-suspend.* 192.168.1.97:/tmp/
ssh 192.168.1.97 'sudo install -m755 /tmp/idle-suspend.sh /usr/local/bin/lilnas-gpu-idle-suspend &&
  sudo install -m644 /tmp/lilnas-gpu-idle-suspend.{service,timer} /etc/systemd/system/ &&
  sudo install -d -m755 /var/lib/node_exporter/textfile &&
  printf "IDLE_MINUTES=30\n" | sudo tee /etc/default/lilnas-gpu-idle-suspend &&
  sudo systemctl daemon-reload && sudo systemctl enable --now lilnas-gpu-idle-suspend.timer'
```

The textfile directory receives the script's metrics (see Monitoring). Without
it the script still works and just skips them. Test a run without suspending:
`sudo DRY_RUN=1 /usr/local/bin/lilnas-gpu-idle-suspend` prints the decision and
the metrics it would write.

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
  `lilnas_gpu_busy{reason}` for `keep_awake`, `logged_in`, `gpu_process`,
  `gpu_util`, `load`, and `lilnas_gpu_idle_check_timestamp_seconds`). Just
  before a suspend it writes `lilnas-gpu-suspend.prom`
  (`lilnas_gpu_last_suspend_timestamp_seconds`), which survives reboots.
- **Sleep is unaffected:** none of the three is a GPU compute process
  (`nvidia-smi --query-compute-apps` stays empty) and GPU utilisation stays at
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
