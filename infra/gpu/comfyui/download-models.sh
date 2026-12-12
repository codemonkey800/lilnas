#!/bin/bash
set -eu

# Downloads the models in models.tsv into ComfyUI's models directory on the
# box. Run it ON THE BOX:
#
#   lilnas-gpu-job run models -- ./download-models.sh [group...]
#
# The job lock keeps idle-suspend.sh from suspending the box mid-download (a
# download is neither a GPU nor a CPU load). With no group argument it fetches
# every row; groups are the first column of models.tsv.
#
# A file that is already the expected size is skipped, a shorter one resumes
# (curl -C -), and a download lands in <name>.part before it is renamed, so ComfyUI
# never sees a half file. If HF_TOKEN_FILE exists (a file holding one line,
# `Authorization: Bearer <token>`, mode 600) it is sent to huggingface.co; it
# is passed to curl as a header file, so it never shows up in argv or logs.
# None of the current rows needs it.

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST="${MANIFEST:-${HERE}/models.tsv}"
MODELS_DIR="${MODELS_DIR:-/opt/lilnas-gpu/comfyui/basedir/models}"
HF_TOKEN_FILE="${HF_TOKEN_FILE:-/opt/lilnas-gpu/comfyui/hf-token}"

groups=("$@")

wanted() {
    local g
    [ ${#groups[@]} -eq 0 ] && return 0
    for g in "${groups[@]}"; do [ "$g" = "$1" ] && return 0; done
    return 1
}

auth=()
if [ -r "$HF_TOKEN_FILE" ]; then
    auth=(-H "@${HF_TOKEN_FILE}")
fi

status=0
while IFS=$'\t' read -r group path size url; do
    case "$group" in '' | '#'*) continue ;; esac
    wanted "$group" || continue
    dest="${MODELS_DIR}/${path}"
    mkdir -p "$(dirname "$dest")"
    if [ -f "$dest" ] && [ "$(stat -c %s "$dest")" = "$size" ]; then
        echo "have   ${path}"
        continue
    fi
    if [ -f "${dest}.part" ] && [ "$(stat -c %s "${dest}.part")" = "$size" ]; then
        mv -f "${dest}.part" "$dest"
        echo "have   ${path}"
        continue
    fi
    echo "fetch  ${path} ($((size / 1000000)) MB)"
    if curl -fL --retry 5 --retry-delay 5 -C - -sS "${auth[@]}" -o "${dest}.part" "$url" &&
        [ "$(stat -c %s "${dest}.part")" = "$size" ]; then
        mv -f "${dest}.part" "$dest"
    else
        echo "FAILED ${path}" >&2
        status=1
    fi
done <"$MANIFEST"
exit "$status"
