#!/bin/bash
set -eu

# Limits the published ComfyUI port (8188) to lilnas. ComfyUI has no login and
# can be told to run code (custom nodes), so nothing else on the LAN may reach
# it. Installed as /usr/local/bin/lilnas-gpu-firewall and run by
# lilnas-gpu-firewall.service after docker.service starts.
#
# A published port is DNATed, so its packets are forwarded, not delivered to
# the host: Docker's own rules never see an INPUT chain and the right hook is
# DOCKER-USER, which runs first in FORWARD and is left alone by Docker. The
# match is on the original destination port (conntrack), because by then the
# address is already the container's. Traffic from the box itself to
# 127.0.0.1:8188 is not forwarded and never reaches this chain, so
# idle-suspend.sh is unaffected. The monitoring containers use host
# networking, which this does not touch either.
#
# Idempotent: it removes its own rules (tagged with a comment) before adding one.

PORT="${PORT:-8188}"
ALLOW="${ALLOW:-192.168.1.117}"
TAG="lilnas-gpu-comfyui"

iptables -N DOCKER-USER 2>/dev/null || true

# Drop every earlier rule of ours, whatever source it allowed.
iptables -S DOCKER-USER | grep -F -- "--comment ${TAG}" | sed 's/^-A /-D /' |
    while read -r -a rule; do iptables "${rule[@]}"; done

iptables -I DOCKER-USER 1 -p tcp -m conntrack --ctorigdstport "$PORT" --ctdir ORIGINAL \
    ! -s "$ALLOW" -m comment --comment "$TAG" -j DROP
echo "lilnas-gpu-firewall: tcp/${PORT} limited to ${ALLOW}"
