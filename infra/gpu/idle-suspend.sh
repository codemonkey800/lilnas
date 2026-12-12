#!/bin/bash
set -u

# Suspends lilnas-gpu after it has been idle for IDLE_MINUTES. Run once a
# minute by lilnas-gpu-idle-suspend.timer; wake it with scripts/wake-gpu.sh.
#
# The box counts as busy when any of these hold:
#   - the file KEEP_AWAKE_FILE exists (manual override: `touch` it to stay up)
#   - someone is logged in (SSH or console)
#   - a CLI job holds a lock: a file in JOB_LOCK_DIR whose first line is the pid
#     of a live process (see job-lock.sh; `ssh host cmd` leaves no utmp entry,
#     so `who` cannot see those jobs). Files of dead pids are ignored.
#   - ComfyUI's queue is not empty (a running or pending prompt)
#   - a process other than ComfyUI is using the GPU (loaded Ollama model,
#     NVENC...). An idle ComfyUI holds a CUDA context from startup, so it shows
#     in --query-compute-apps for good; its pids are told apart by cgroup (see
#     comfyui_pids). ComfyUI's own work is covered by the queue and util checks.
#   - GPU utilisation is above GPU_UTIL_MAX percent
#   - the 1-minute load average is above LOAD_MAX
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
JOB_LOCK_DIR="${JOB_LOCK_DIR:-/run/lilnas-gpu-jobs}"
COMFY_URL="${COMFY_URL:-http://127.0.0.1:8188}"
# Containers carrying this label are ComfyUI: their GPU context is not "busy".
COMFY_LABEL="${COMFY_LABEL:-io.lilnas.gpu.role=comfyui}"
STATE_FILE="${STATE_FILE:-/run/lilnas-gpu-idle-suspend.state}"
TEXTFILE_DIR="${TEXTFILE_DIR:-/var/lib/node_exporter/textfile}"
DRY_RUN="${DRY_RUN:-0}"

# Values of the reason label on lilnas_gpu_busy, in the order they are checked.
BUSY_REASONS="keep_awake logged_in job_lock comfy_queue gpu_process gpu_util load"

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

# job_lock_holders: prints the pid of every live job lock. A lock whose pid is
# gone (the job crashed or the box rebooted) is skipped.
job_lock_holders() {
    local f pid
    [ -d "$JOB_LOCK_DIR" ] || return 0
    for f in "$JOB_LOCK_DIR"/*; do
        [ -f "$f" ] || continue
        pid=$(head -n1 "$f" 2>/dev/null)
        case "$pid" in '' | *[!0-9]*) continue ;; esac
        [ -d "/proc/$pid" ] && echo "$pid"
    done
    return 0
}

# comfy_queue_remaining: prints ComfyUI's running + pending prompt count, or
# nothing when ComfyUI does not answer (starting up, stopped), which counts as
# not busy: a generation that runs anyway still shows as GPU utilisation.
comfy_queue_remaining() {
    curl -fsS -m 3 "${COMFY_URL}/prompt" 2>/dev/null |
        grep -o '"queue_remaining": *[0-9]*' | head -n1 | grep -o '[0-9]*$'
    return 0
}

# comfyui_pids: prints the host pids of every process in a ComfyUI container,
# found through the container id in /proc/<pid>/cgroup. nvidia-smi on the
# host reports host pids, so this is matched against its output. Fails closed:
# if docker cannot be asked, nothing is excluded and a ComfyUI context counts
# as a busy GPU process.
comfyui_pids() {
    local ids id pid
    ids=$(timeout 5 docker ps -q --no-trunc --filter "label=${COMFY_LABEL}" 2>/dev/null) || return 0
    [ -n "$ids" ] || return 0
    for pid in $(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null); do
        for id in $ids; do
            if grep -q "$id" "/proc/$pid/cgroup" 2>/dev/null; then
                echo "$pid"
                break
            fi
        done
    done
    return 0
}

# other_gpu_pids: GPU compute pids that are not ComfyUI.
other_gpu_pids() {
    local comfy pid
    comfy=" $(comfyui_pids | tr '\n' ' ') "
    for pid in $(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null); do
        case "$comfy" in *" $pid "*) ;; *) echo "$pid" ;; esac
    done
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
elif [ -n "$(job_lock_holders)" ]; then
    busy_reason="job lock held by pid $(job_lock_holders | head -n1)"
    busy_key=job_lock
else
    queue=$(comfy_queue_remaining)
    gpu_pids=$(other_gpu_pids | tr '\n' ' ')
    if [ "${queue:-0}" -gt 0 ]; then
        busy_reason="ComfyUI queue has ${queue} prompt(s)"
        busy_key=comfy_queue
    elif [ -n "${gpu_pids// /}" ]; then
        busy_reason="process using the GPU (pid ${gpu_pids% })"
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
