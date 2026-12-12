"""Runs inside Blender (`blender -b --python runner.py -- job.json`): executes
the scene script, applies the job's quality settings and renders.

The scene script only builds the scene (see lilnas_bpy). Doing the render here
is what makes preview/final, the device and the output paths the CLI's
business rather than every script's.

job.json (written by gpu-blender):
    scene     script name under /job/input
    name      output base name
    mode      "preview" | "final"
    frames    [first, last] or null (the script's own range)
    step      render every Nth frame (animations)
    res       [w, h] or null; the final size, a preview renders half of it
    samples   Cycles samples or null
    device    "auto" | "optix" | "cuda" | "cpu"
    keep_blend  also save the scene as <name>.blend (packed, self-contained)
"""

import json
import os
import runpy
import sys
import time
import traceback

import bpy

# Blender's Python ignores PYTHONPATH, so the helpers are put on the path here.
sys.path.insert(0, os.environ.get("LILNAS_LIB", "/opt/lilnas"))

import lilnas_bpy as lb
from lilnas_bpy import devices

JOB = os.environ.get("LILNAS_JOB", "/job")
OUT = os.path.join(JOB, "out")
INPUT = os.path.join(JOB, "input")


def fail(message):
    sys.stdout.flush()
    print(f"LILNAS-ERROR: {message}", flush=True)
    sys.exit(1)


def run_scene(job):
    script = os.path.join(INPUT, job["scene"])
    sys.path.insert(0, os.path.dirname(script))
    try:
        runpy.run_path(script, run_name="__main__")
    except Exception as err:  # noqa: BLE001 - any scene error is reported the same way
        sys.stdout.flush()
        # Only the scene's own frames: runpy and this file are noise to the author.
        frames = [
            f
            for f in traceback.extract_tb(err.__traceback__)
            if not f.filename.startswith("<frozen") and f.filename != __file__
        ]
        print("Traceback (most recent call last):")
        print("".join(traceback.format_list(frames)), end="")
        print(
            "".join(traceback.format_exception_only(type(err), err)), end="", flush=True
        )
        fail(f"{job['scene']} raised an exception (traceback above)")


def check_scene(scene):
    if scene.camera is None:
        cams = [o for o in scene.objects if o.type == "CAMERA"]
        if not cams:
            fail(
                "the scene has no camera: add one with lb.camera(...) or lb.frame(...)"
            )
        scene.camera = cams[0]
    if not any(
        o.type in {"MESH", "CURVE", "SURFACE", "FONT", "META"} for o in scene.objects
    ):
        fail("the scene has no geometry to render")


def main():
    with open(sys.argv[sys.argv.index("--") + 1]) as f:
        job = json.load(f)
    lb.job.update(job)
    started = time.time()
    run_scene(job)

    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    check_scene(scene)
    if job.get("frames"):
        scene.frame_start, scene.frame_end = job["frames"]
    scene.frame_step = max(1, int(job.get("step") or 1))
    animation = scene.frame_end > scene.frame_start
    if animation:
        lb.log(f"frames {scene.frame_start}-{scene.frame_end} step {scene.frame_step}")
    else:
        scene.frame_set(scene.frame_start)

    try:
        device = devices.configure_device(scene, job.get("device", "auto"))
    except RuntimeError as err:
        fail(str(err))
    devices.apply_quality(scene, lb.job, device)

    os.makedirs(OUT, exist_ok=True)
    render = scene.render
    render.image_settings.file_format = "PNG"
    if job.get("keep_blend"):
        bpy.ops.file.pack_all()
        bpy.ops.wm.save_as_mainfile(
            filepath=os.path.join(OUT, f"{job['name']}.blend"), copy=True
        )

    lb.log(f"scene ready in {time.time() - started:.1f}s; rendering")
    rendering = time.time()
    if animation:
        os.makedirs(os.path.join(OUT, "frames"), exist_ok=True)
        render.filepath = os.path.join(OUT, "frames", "####")
        bpy.ops.render.render(animation=True)
    else:
        render.filepath = os.path.join(OUT, job["name"])
        bpy.ops.render.render(write_still=True)
    seconds = time.time() - rendering

    result = {
        "name": job["name"],
        "animation": animation,
        "first": scene.frame_start,
        "last": scene.frame_end,
        "step": scene.frame_step,
        "fps": scene.render.fps / scene.render.fps_base,
        "width": render.resolution_x * render.resolution_percentage // 100,
        "height": render.resolution_y * render.resolution_percentage // 100,
        "samples": scene.cycles.samples,
        "device": device,
        "render_seconds": round(seconds, 1),
    }
    with open(os.path.join(OUT, "result.json"), "w") as f:
        json.dump(result, f, indent=2)
    lb.log(f"rendered in {seconds:.1f}s")


main()
