"""Small shared helpers: colors, bounding boxes, linking objects."""

import math

import bpy
from mathutils import Vector


def _srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def color(value, alpha=1.0):
    """An RGBA tuple in Blender's linear space. Accepts a '#rrggbb' hex string
    (sRGB, as in a design tool or CSS), or a 3/4-tuple used as given."""
    if isinstance(value, str):
        text = value.lstrip("#")
        if len(text) != 6:
            raise ValueError(f"expected '#rrggbb', got {value!r}")
        r, g, b = (int(text[i : i + 2], 16) / 255 for i in (0, 2, 4))
        return (_srgb_to_linear(r), _srgb_to_linear(g), _srgb_to_linear(b), alpha)
    if len(value) == 3:
        return (*value, alpha)
    return tuple(value)


def hierarchy(objects):
    """The given object(s) plus all their descendants."""
    if isinstance(objects, bpy.types.Object):
        objects = [objects]
    seen, stack = [], list(objects)
    while stack:
        obj = stack.pop()
        if obj not in seen:
            seen.append(obj)
            stack.extend(obj.children)
    return seen


def bounds(objects):
    """World-space (min, max) corners of the objects' geometry, children
    included. Empties and cameras without geometry are ignored."""
    bpy.context.view_layer.update()  # matrix_world is stale until this runs
    points = []
    for obj in hierarchy(objects):
        if obj.type in {"MESH", "CURVE", "SURFACE", "FONT", "META"}:
            points += [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    if not points:
        raise ValueError("no geometry to measure")
    low = Vector(min(p[i] for p in points) for i in range(3))
    high = Vector(max(p[i] for p in points) for i in range(3))
    return low, high


def center_and_radius(objects):
    low, high = bounds(objects)
    return (low + high) / 2, (high - low).length / 2


def vec(value):
    return value if isinstance(value, Vector) else Vector(value)


def target_point(target):
    """A point from an object (its world position) or a 3-tuple."""
    if isinstance(target, bpy.types.Object):
        bpy.context.view_layer.update()
        return target.matrix_world.translation.copy()
    return Vector(target)


def aim(obj, target):
    """Rotates an object so its -Z axis points at the target, up along +Z
    (the convention for cameras and spot/area lights)."""
    point = target_point(target)
    bpy.context.view_layer.update()
    direction = point - obj.matrix_world.translation
    obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def deg(*angles):
    return tuple(math.radians(a) for a in angles)
