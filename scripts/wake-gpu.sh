#!/bin/bash
set -e

# Wakes lilnas-gpu from suspend by broadcasting a Wake-on-LAN magic packet on
# the LAN, then (unless --no-wait) waits for it to answer ping and SSH.
# Magic packets are LAN broadcasts, so this has to run on a host in
# 192.168.1.0/24 -- lilnas itself, or any other machine on the LAN.

GPU_MAC="c8:7f:54:09:90:40"
GPU_HOST="192.168.1.97"
BROADCAST="192.168.1.255"
TIMEOUT=90
WAIT=1

usage() {
    echo "Usage: $0 [--no-wait] [--timeout <seconds>]"
    echo ""
    echo "  --no-wait   Send the packet and return immediately"
    echo "  --timeout   Seconds to wait for the box to come back (default: ${TIMEOUT})"
    exit 1
}

while [ $# -gt 0 ]; do
    case "$1" in
        --no-wait) WAIT=0; shift ;;
        --timeout) TIMEOUT="${2:?--timeout needs a value}"; shift 2 ;;
        *) usage ;;
    esac
done

# Already up: nothing to do.
if ping -c1 -W1 "$GPU_HOST" >/dev/null 2>&1; then
    echo "lilnas-gpu is already up"
    exit 0
fi

python3 -I - "$GPU_MAC" "$BROADCAST" <<'PY'
import socket, sys
mac = bytes.fromhex(sys.argv[1].replace(":", ""))
packet = b"\xff" * 6 + mac * 16
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
sock.sendto(packet, (sys.argv[2], 9))
PY
echo "Sent magic packet to ${GPU_MAC}"

[ "$WAIT" -eq 1 ] || exit 0

for ((i = 1; i <= TIMEOUT; i++)); do
    if ping -c1 -W1 "$GPU_HOST" >/dev/null 2>&1; then
        # Ping answers before sshd and the NIC are fully back; wait for port 22.
        for ((j = i; j <= TIMEOUT; j++)); do
            if timeout 1 bash -c "exec 3<>/dev/tcp/${GPU_HOST}/22" 2>/dev/null; then
                echo "lilnas-gpu is up (~${j}s)"
                exit 0
            fi
            sleep 1
        done
        break
    fi
    sleep 1
done

echo "lilnas-gpu did not come back within ${TIMEOUT}s" >&2
exit 1
