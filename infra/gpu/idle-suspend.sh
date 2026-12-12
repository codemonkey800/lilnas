#!/bin/bash
set -u

# Suspends lilnas-gpu after it has been idle for IDLE_MINUTES. Run once a
# minute by lilnas-gpu-idle-suspend.timer; wake it with scripts/wake-gpu.sh.
#
# The box counts as busy when any of these hold:
#   - someone is logged in (SSH or console)
#   - a process is using the GPU (loaded Ollama model, ComfyUI job, NVENC...)
#   - GPU utilisation is above GPU_UTIL_MAX percent
#   - the 1-minute load average is above LOAD_MAX
#   - the file KEEP_AWAKE_FILE exists (manual override: `touch` it to stay up)
#
# State lives in /run, so it resets on every boot. A gap of more than
# GAP_SECONDS between runs means the box slept in between, which also restarts
# the idle clock -- otherwise it would suspend again the moment it woke.
#
# Each run also writes metrics for node-exporter's textfile collector into
# TEXTFILE_DIR (see infra/gpu/monitoring): lilnas-gpu-idle.prom every run, and
# lilnas-gpu-suspend.prom just before each suspend. Both are written to a temp
# file and renamed, so a scrape never reads half a file. A missing directory
# just skips the metrics; DRY_RUN=1 prints them instead.

IDLE_MINUTES="${IDLE_MINUTES:-30}"
GPU_UTIL_MAX="${GPU_UTIL_MAX:-5}"
LOAD_MAX="${LOAD_MAX:-1.0}"
GAP_SECONDS="${GAP_SECONDS:-180}"
KEEP_AWAKE_FILE="${KEEP_AWAKE_FILE:-/run/lilnas-gpu-keep-awake}"
STATE_FILE="${STATE_FILE:-/run/lilnas-gpu-idle-suspend.state}"
TEXTFILE_DIR="${TEXTFILE_DIR:-/var/lib/node_exporter/textfile}"
DRY_RUN="${DRY_RUN:-0}"

# Values of the reason label on lilnas_gpu_busy, in the order they are checked.
BUSY_REASONS="keep_awake logged_in gpu_process gpu_util load"

log() { echo "idle-suspend: $*"; }

# write_textfile <name> <content>: atomically replaces TEXTFILE_DIR/<name>.
write_textfile() {
    local tmp
    if [ "$DRY_RUN" = "1" ]; then
        printf '%s\n' "$2" | sed "s|^|idle-suspend: dry run, ${1}: |"
        return 0
    fi
    [ -d "$TEXTFILE_DIR" ] || return 0
    tmp=$(mktemp "${TEXTFILE_DIR}/.${1}.XXXXXX") || return 0
    if printf '%s\n' "$2" >"$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "${TEXTFILE_DIR}/${1}"; then
        return 0
    fi
    rm -f "$tmp"
    log "could not write ${TEXTFILE_DIR}/${1}"
}

now=$(date +%s)
idle_since=$now
last_check=$now
if [ -r "$STATE_FILE" ]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
fi

if [ $((now - last_check)) -gt "$GAP_SECONDS" ]; then
    log "gap since last check; restarting idle clock"
    idle_since=$now
fi

busy_reason=""
busy_key=""
if [ -e "$KEEP_AWAKE_FILE" ]; then
    busy_reason="keep-awake file present"
    busy_key=keep_awake
elif [ -n "$(who)" ]; then
    busy_reason="user logged in"
    busy_key=logged_in
elif [ -n "$(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null)" ]; then
    busy_reason="process using the GPU"
    busy_key=gpu_process
else
    gpu_util=$(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | head -n1)
    load=$(cut -d' ' -f1 /proc/loadavg)
    if [ "${gpu_util:-0}" -gt "$GPU_UTIL_MAX" ]; then
        busy_reason="GPU utilisation ${gpu_util}%"
        busy_key=gpu_util
    elif awk -v l="$load" -v m="$LOAD_MAX" 'BEGIN { exit !(l > m) }'; then
        busy_reason="load average ${load}"
        busy_key=load
    fi
fi

if [ -n "$busy_reason" ]; then
    idle_since=$now
    log "busy: ${busy_reason}"
else
    idle_for=$(((now - idle_since) / 60))
    log "idle for ${idle_for}/${IDLE_MINUTES} min"
fi

if [ "$DRY_RUN" != "1" ]; then
    printf 'idle_since=%s\nlast_check=%s\n' "$idle_since" "$now" >"$STATE_FILE"
fi

metrics="# HELP lilnas_gpu_idle_seconds Seconds lilnas-gpu has been idle; 0 while busy.
# TYPE lilnas_gpu_idle_seconds gauge
lilnas_gpu_idle_seconds $((now - idle_since))
# HELP lilnas_gpu_idle_limit_seconds Idle seconds after which lilnas-gpu suspends.
# TYPE lilnas_gpu_idle_limit_seconds gauge
lilnas_gpu_idle_limit_seconds $((IDLE_MINUTES * 60))
# HELP lilnas_gpu_busy 1 for the first busy condition that held on the last check.
# TYPE lilnas_gpu_busy gauge"
for reason in $BUSY_REASONS; do
    value=0
    [ "$reason" = "$busy_key" ] && value=1
    metrics+="
lilnas_gpu_busy{reason=\"${reason}\"} ${value}"
done
metrics+="
# HELP lilnas_gpu_idle_check_timestamp_seconds When the idle check last ran.
# TYPE lilnas_gpu_idle_check_timestamp_seconds gauge
lilnas_gpu_idle_check_timestamp_seconds ${now}"
write_textfile lilnas-gpu-idle.prom "$metrics"

if [ -z "$busy_reason" ] && [ $((now - idle_since)) -ge $((IDLE_MINUTES * 60)) ]; then
    log "suspending"
    if [ "$DRY_RUN" != "1" ]; then
        # Reset the clock so the wake-up starts a fresh idle period.
        printf 'idle_since=%s\nlast_check=%s\n' "$now" "$now" >"$STATE_FILE"
        write_textfile lilnas-gpu-suspend.prom "# HELP lilnas_gpu_last_suspend_timestamp_seconds When the idle timer last suspended lilnas-gpu.
# TYPE lilnas_gpu_last_suspend_timestamp_seconds gauge
lilnas_gpu_last_suspend_timestamp_seconds $(date +%s)"
        systemctl suspend
    fi
fi
