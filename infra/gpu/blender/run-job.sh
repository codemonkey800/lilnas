#!/bin/bash
# lilnas-job: the container's entrypoint, run once per `gpu-blender render`.
#
# /job/job.json describes the job (written by gpu-blender), /job/input holds
# the scene script and any local assets, /assets is the Poly Haven cache
# (read-only here). Blender runs the scene through runner.py, which also does
# the rendering; post.py then makes the mp4 and the contact sheet. Everything
# the caller wants back is left in /job/out. The full Blender log goes to
# /job/out/blender.log; the container's own output (what the CLI streams, and
# what the box's Alloy ships to Loki) drops the render category's per-frame
# housekeeping ("Updating Shaders", "Synchronizing object", ...), which is
# thousands of lines for an animation, and keeps the Sample progress lines.
set -u -o pipefail
cd /job || exit 2
mkdir -p out

limit=$(python3 -c 'import json; print(int(json.load(open("/job/job.json")).get("timeout", 3600)))') || exit 2

# stdbuf: Blender's progress lines are block-buffered when stdout is a pipe,
# which would hide them until the end. `--log render` is what makes Blender 5
# print the "Fra: 1 | Remaining: ... | Sample 48/96" progress lines at all.
timeout -k 20 "$limit" stdbuf -oL -eL \
    blender -b --factory-startup -noaudio --python-exit-code 1 \
    --log render --log-level info \
    --python /opt/lilnas/runner.py -- /job/job.json 2>&1 \
    | tee /job/out/blender.log \
    | awk '!/ render +\| Fra: / || /Sample [0-9]+\/[0-9]+/ { print; fflush() }'
status=${PIPESTATUS[0]}

if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    echo "LILNAS-ERROR: render exceeded the ${limit}s limit and was stopped"
    exit 1
fi
[ "$status" -eq 0 ] || exit "$status"

python3 /opt/lilnas/post.py /job/job.json
