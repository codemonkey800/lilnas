"""Turns an animation's frames into an mp4 and a contact sheet (ffmpeg).

Runs after the render, in the container. Reads /job/out/result.json; for a
still there is nothing to do. The sheet exists so a model that can look at one
PNG but not play a video can still judge motion: up to 12 frames, evenly
spaced, first and last included, row by row.
"""

import json
import math
import os
import subprocess
import sys

OUT = os.path.join(os.environ.get("LILNAS_JOB", "/job"), "out")
SHEET_FRAMES = 12
TMP = os.environ.get("TMPDIR", "/tmp")


def run(args):
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=False
    )
    if proc.returncode != 0:
        print("LILNAS-ERROR: ffmpeg failed", flush=True)
        sys.exit(1)


def write_list(path, frames, seconds_each):
    """An ffmpeg concat list; copes with frame numbers that skip (--step)."""
    with open(path, "w") as f:
        f.writelines(
            f"file '{os.path.join(OUT, 'frames', name)}'\nduration {seconds_each}\n"
            for name in frames
        )
        f.write(f"file '{os.path.join(OUT, 'frames', frames[-1])}'\n")


def main():
    with open(os.path.join(OUT, "result.json")) as f:
        result = json.load(f)
    if not result["animation"]:
        return
    frames = sorted(
        n for n in os.listdir(os.path.join(OUT, "frames")) if n.endswith(".png")
    )
    if not frames:
        print("LILNAS-ERROR: the render wrote no frames", flush=True)
        sys.exit(1)
    fps = result["fps"]
    name = result["name"]

    listing = os.path.join(TMP, "frames.txt")
    write_list(listing, frames, result["step"] / fps)
    run([
        "-f", "concat", "-safe", "0", "-i", listing,
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
        "-r", f"{fps:g}", "-t", f"{len(frames) * result['step'] / fps:.4f}", "-c:v", "libx264", "-crf", "18", "-preset", "medium",
        "-movflags", "+faststart", os.path.join(OUT, f"{name}.mp4"),
    ])  # fmt: skip

    count = min(SHEET_FRAMES, len(frames))
    picks = sorted(
        {round(i * (len(frames) - 1) / max(count - 1, 1)) for i in range(count)}
    )
    columns = min(4, len(picks))
    rows = math.ceil(len(picks) / columns)
    sheet_list = os.path.join(TMP, "sheet.txt")
    write_list(sheet_list, [frames[i] for i in picks], 1)
    run([
        "-f", "concat", "-safe", "0", "-i", sheet_list,
        "-vf", f"fps=1,scale=480:-2,tile={columns}x{rows}:padding=4:margin=4:color=black",
        "-frames:v", "1", os.path.join(OUT, f"{name}_contact.png"),
    ])  # fmt: skip
    numbers = [int(os.path.splitext(frames[i])[0]) for i in picks]
    result.update(frame_count=len(frames), sheet_frames=numbers, sheet_columns=columns)
    with open(os.path.join(OUT, "result.json"), "w") as f:
        json.dump(result, f, indent=2)


main()
