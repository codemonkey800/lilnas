"""Scene setup: reset, resolution, frame range, quality, and the job context."""

import os

import bpy

# Filled by runner.py from /job/job.json; empty when a script runs by hand.
job = {}

INPUT_DIR = os.environ.get(
    "LILNAS_INPUT", os.path.join(os.environ.get("LILNAS_JOB", "/job"), "input")
)


def log(message):
    """Prints a line the gpu-blender CLI passes through to the caller."""
    print(f"LILNAS: {message}", flush=True)


def mode():
    """'preview' or 'final' (what `gpu-blender render` was asked for)."""
    return job.get("mode", "final")


def is_preview():
    return mode() == "preview"


def input_path(name):
    """Absolute path of a local file sent with `--assets` (or next to the script)."""
    path = os.path.join(INPUT_DIR, name)
    if not os.path.exists(path):
        have = sorted(os.listdir(INPUT_DIR)) if os.path.isdir(INPUT_DIR) else []
        raise FileNotFoundError(
            f"'{name}' was not sent with the job; send it with --assets "
            f"(files in the job's input directory: {have})"
        )
    return path


def reset_scene(width=1920, height=1080, fps=24, frames=(1, 1)):
    """Starts from an empty scene on Cycles. Call this first: it invalidates
    any scene, object or data reference taken before it."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    set_resolution(width, height)
    set_frames(frames[0], frames[1], fps)
    scene.render.image_settings.file_format = "PNG"
    return scene


def set_resolution(width, height):
    """The *final* size; a preview renders at half of it."""
    render = bpy.context.scene.render
    render.resolution_x, render.resolution_y = int(width), int(height)
    render.resolution_percentage = 100


def set_frames(start, end, fps=None):
    scene = bpy.context.scene
    scene.frame_start, scene.frame_end = int(start), int(end)
    scene.frame_set(int(start))
    if fps is not None:
        scene.render.fps = int(fps)
        scene.render.fps_base = 1.0


def quality(preview_samples=32, final_samples=256):
    """Per-scene sample counts; `--samples` on the command line still wins."""
    job["scene_samples"] = {"preview": preview_samples, "final": final_samples}


def film_transparent(enabled=True):
    """Transparent background (PNG with alpha) instead of the world."""
    scene = bpy.context.scene
    scene.render.film_transparent = enabled
    scene.render.image_settings.color_mode = "RGBA" if enabled else "RGB"


def color_management(view="AgX", look="None", exposure=0.0):
    """View transform: 'AgX' (default, filmic-like), 'Standard' (flat, for
    graphics and unlit colors) or 'Khronos PBR Neutral' (true product colors)."""
    settings = bpy.context.scene.view_settings
    settings.view_transform = view
    try:
        settings.look = look
    except TypeError:
        pass  # looks are named per view transform ("AgX - Punchy")
    settings.exposure = exposure
