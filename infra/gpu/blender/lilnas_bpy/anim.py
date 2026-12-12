"""Keyframes, turntables and camera orbits."""

import math

import bpy

from . import util


def _frame_range(frames):
    scene = bpy.context.scene
    return frames if frames else (scene.frame_start, scene.frame_end)


def keyframe(obj, prop, values, interpolation="BEZIER"):
    """Animates a property: `values` maps frame -> value, e.g.
    `keyframe(cube, "location", {1: (0, 0, 0), 48: (0, 0, 3)})`.
    `prop` is any animatable path ("location", "rotation_euler", "scale",
    "data.energy" for a light). interpolation: BEZIER (eases), LINEAR
    (constant speed), CONSTANT (steps)."""
    # `data.energy` crosses from the object into its light datablock, and
    # keyframes belong to the nearest datablock: find it, and the path from it.
    parts = prop.split(".")
    holder, owner, start = obj, obj, 0
    for i, part in enumerate(parts[:-1]):
        holder = getattr(holder, part)
        if isinstance(holder, bpy.types.ID):
            owner, start = holder, i + 1
    path = ".".join(parts[start:])
    edit = bpy.context.preferences.edit
    previous = edit.keyframe_new_interpolation_type
    edit.keyframe_new_interpolation_type = interpolation
    try:
        for frame, value in sorted(values.items()):
            setattr(holder, parts[-1], value)
            owner.keyframe_insert(data_path=path, frame=frame)
    finally:
        edit.keyframe_new_interpolation_type = previous
    return obj


def turntable(obj, frames=None, revolutions=1.0, axis=2):
    """Spins an object around its own origin at constant speed. With `frames`
    omitted it spans the scene's frame range, and the last frame stops one step
    short of a full turn so the loop has no repeated frame."""
    start, end = _frame_range(frames)
    turn = 2 * math.pi * revolutions
    base = list(obj.rotation_euler)
    for frame, angle in ((start, 0.0), (end + 1, turn)):
        rotation = base.copy()
        rotation[axis] = base[axis] + angle
        keyframe(obj, "rotation_euler", {frame: rotation}, "LINEAR")
    return obj


def orbit_camera(cam, target=(0, 0, 0), frames=None, revolutions=1.0):
    """Circles the camera around `target` (a point or an object) at constant
    speed, keeping it aimed at the subject. Aim the camera first (`camera`
    or `frame`), then call this; it spans the scene's frames by default."""
    start, end = _frame_range(frames)
    pivot = bpy.data.objects.new("Orbit", None)
    bpy.context.scene.collection.objects.link(pivot)
    pivot.location = util.target_point(target)
    bpy.context.view_layer.update()
    world = cam.matrix_world.copy()
    cam.parent = pivot
    cam.matrix_world = world  # keep the camera where it is, now inside the pivot
    turn = 2 * math.pi * revolutions
    for frame, angle in ((start, 0.0), (end + 1, turn)):
        keyframe(pivot, "rotation_euler", {frame: (0, 0, angle)}, "LINEAR")
    return pivot
