#!/bin/bash
set -u

# Job locks for lilnas-gpu, installed as /usr/local/bin/lilnas-gpu-job.
#
# idle-suspend.sh treats the box as busy while a live lock exists in
# JOB_LOCK_DIR. `ssh host cmd` leaves no utmp entry, so `who` cannot see CLI
# jobs; a lock is how a job says "I am running, do not suspend".
#
#   lilnas-gpu-job hold <name> [max_seconds]
#       Takes a lock and holds it until stdin closes (the SSH connection
#       dropped, the caller exited or was killed) or max_seconds pass
#       (default 14400). Prints "locked <file>" once it is taken. Meant to be
#       run over SSH by a client that wants the lock for as long as its own
#       process lives:  ssh host lilnas-gpu-job hold comfy
#   lilnas-gpu-job run <name> -- <command...>
#       Holds a lock around a command that runs on the box, and exits with its
#       status.
#   lilnas-gpu-job list
#       Prints each live lock as "<file> <pid>".
#
# A lock file's first line is the pid that owns it; idle-suspend.sh ignores
# files whose pid is gone, so a crash or reboot never leaves the box awake.

JOB_LOCK_DIR="${JOB_LOCK_DIR:-/run/lilnas-gpu-jobs}"
DEFAULT_MAX_SECONDS=14400

die() {
    echo "lilnas-gpu-job: $*" >&2
    exit 1
}

usage() {
    echo "Usage: lilnas-gpu-job hold <name> [max_seconds] | run <name> -- <command...> | list" >&2
    exit 2
}

lock_file=""

take_lock() {
    local name="$1"
    case "$name" in '' | *[!A-Za-z0-9._-]*) die "invalid lock name '${name}'" ;; esac
    [ -d "$JOB_LOCK_DIR" ] || die "${JOB_LOCK_DIR} does not exist (install infra/gpu/lilnas-gpu-jobs.tmpfiles.conf)"
    lock_file="${JOB_LOCK_DIR}/${name}.$$"
    printf '%s\n' "$$" >"$lock_file" || die "cannot write ${lock_file}"
    trap 'rm -f "$lock_file"' EXIT
    trap 'exit 143' HUP INT TERM
}

[ $# -ge 1 ] || usage
cmd="$1"
shift

case "$cmd" in
hold)
    [ $# -ge 1 ] || usage
    name="$1"
    max="${2:-$DEFAULT_MAX_SECONDS}"
    case "$max" in '' | *[!0-9]*) die "invalid max_seconds '${max}'" ;; esac
    take_lock "$name"
    echo "locked ${lock_file}"
    deadline=$((SECONDS + max))
    while [ "$SECONDS" -lt "$deadline" ]; do
        # read returns 1 on EOF (caller gone) and >128 on timeout (keep going).
        read -r -t 2 _line
        rc=$?
        if [ "$rc" -ne 0 ] && [ "$rc" -le 128 ]; then
            break
        fi
    done
    ;;
run)
    [ $# -ge 3 ] && [ "$2" = "--" ] || usage
    name="$1"
    shift 2
    take_lock "$name"
    # Not exec: the trap has to remove the lock after the command ends.
    "$@"
    exit $?
    ;;
list)
    [ -d "$JOB_LOCK_DIR" ] || exit 0
    for f in "$JOB_LOCK_DIR"/*; do
        [ -f "$f" ] || continue
        pid=$(head -n1 "$f" 2>/dev/null)
        case "$pid" in '' | *[!0-9]*) continue ;; esac
        [ -d "/proc/$pid" ] && echo "$f $pid"
    done
    exit 0
    ;;
*)
    usage
    ;;
esac
