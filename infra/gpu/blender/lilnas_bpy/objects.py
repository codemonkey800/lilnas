"""Primitives, Poly Haven models and the camera."""

import bpy
from mathutils import Vector

from . import util
from .materials import assign
from .scene import log

_PRIMITIVES = {
    "cube": lambda: bpy.ops.mesh.primitive_cube_add(),
    "sphere": lambda: bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32),
    "ico_sphere": lambda: bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=4),
    "cylinder": lambda: bpy.ops.mesh.primitive_cylinder_add(vertices=64),
    "cone": lambda: bpy.ops.mesh.primitive_cone_add(vertices=64),
    "torus": lambda: bpy.ops.mesh.primitive_torus_add(
        major_segments=64, minor_segments=24
    ),
    "plane": lambda: bpy.ops.mesh.primitive_plane_add(),
    "monkey": lambda: bpy.ops.mesh.primitive_monkey_add(),
}


def primitive(
    kind,
    size=1.0,
    location=(0, 0, 0),
    rotation=(0, 0, 0),
    material=None,
    name=None,
    smooth=True,
):
    """A mesh primitive sized in meters: `size` is its extent along each axis
    (a float, or an (x, y, z) tuple), so a sphere of size 1 is 1 m across.
    kind: cube, sphere, ico_sphere, cylinder, cone, torus, plane, monkey.
    `location` is the center; `rotation` is in radians (see `util.deg`)."""
    if kind not in _PRIMITIVES:
        raise ValueError(
            f"unknown primitive '{kind}'; use one of {sorted(_PRIMITIVES)}"
        )
    _PRIMITIVES[kind]()
    obj = bpy.context.active_object
    obj.name = name or kind.title()
    obj.dimensions = (size,) * 3 if isinstance(size, (int, float)) else size
    if kind == "plane":
        obj.dimensions[2] = 0
    obj.location, obj.rotation_euler = location, rotation
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    if smooth and kind not in {"cube", "plane"}:
        bpy.ops.object.shade_smooth()
    if material is not None:
        assign(obj, material)
    return obj


def import_model(slug, res="2k", location=(0, 0, 0), height=None, rotation_z=0.0):
    """A Poly Haven model from the cache (fetch it first with `gpu-blender
    asset fetch model <slug>`), appended with its materials and parented to an
    empty. It is dropped so its lowest point sits at z of `location`, and
    scaled to `height` meters when given (Poly Haven models are in real-world
    sizes already, so only pass this to resize). Returns the empty."""
    import lilnas_assets

    path = lilnas_assets.find("model", slug, res)["blend"]
    with bpy.data.libraries.load(path, link=False) as (src, dst):
        dst.objects = list(src.objects)
    root = bpy.data.objects.new(slug, None)
    bpy.context.scene.collection.objects.link(root)
    imported = [o for o in dst.objects if o is not None]
    for obj in imported:
        bpy.context.scene.collection.objects.link(obj)
    for obj in imported:
        if obj.parent is None:
            obj.parent = root
    bpy.context.view_layer.update()
    if height is not None:
        low, high = util.bounds(root)
        factor = height / (high - low).z
        root.scale = (factor,) * 3
        bpy.context.view_layer.update()
    low, _high = util.bounds(root)
    root.location = Vector(location) - Vector((0, 0, low.z))
    root.rotation_euler[2] = rotation_z
    bpy.context.view_layer.update()
    log(f"model {slug} {res}: {len(imported)} objects")
    return root


def camera(location=(6, -6, 4), look_at=(0, 0, 0), lens=50.0, name="Camera"):
    """Adds a camera aimed at `look_at` (a point or an object) and makes it
    the scene's camera. `lens` is the focal length in mm (35 wide, 50 normal,
    85 portrait)."""
    data = bpy.data.cameras.new(name)
    data.lens = lens
    data.clip_end = 1000
    cam = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(cam)
    cam.location = location
    util.aim(cam, look_at)
    bpy.context.scene.camera = cam
    return cam


def frame(objects, cam=None, direction=(1, -1, 0.6), margin=1.1):
    """Places the camera so `objects` fill the shot, looking along
    `-direction` at their center, and returns it. The fit is exact for the
    objects' bounding box; `margin` > 1 leaves room around it. It uses the
    scene's resolution and the camera's lens, so set those first."""
    scene = bpy.context.scene
    cam = cam or scene.camera or camera()
    low, high = util.bounds(objects)
    center = (low + high) / 2
    render = scene.render
    aspect = render.resolution_x / render.resolution_y
    data = cam.data
    # tan of the half field of view across and up the frame; the sensor spans
    # the longer side (sensor fit "auto")
    t_long = data.sensor_width / (2 * data.lens)
    t_x, t_y = (t_long, t_long / aspect) if aspect >= 1 else (t_long * aspect, t_long)
    forward = -Vector(direction).normalized()
    right = forward.cross(Vector((0, 0, 1)))
    if right.length < 1e-6:  # looking straight down or up
        right = Vector((1, 0, 0))
    right.normalize()
    up = right.cross(forward)
    distance = 0.0
    for i in range(8):
        corner = (
            Vector(
                (
                    high.x if i & 1 else low.x,
                    high.y if i & 2 else low.y,
                    high.z if i & 4 else low.z,
                )
            )
            - center
        )
        depth = corner.dot(forward)
        distance = max(
            distance,
            abs(corner.dot(right)) / t_x - depth,
            abs(corner.dot(up)) / t_y - depth,
        )
    cam.location = center - forward * distance * margin
    util.aim(cam, center)
    scene.camera = cam
    return cam


def depth_of_field(cam, focus_on, fstop=2.8):
    """Focuses the camera on an object (or a distance in meters) with the
    given aperture; lower f-stop means a blurrier background."""
    data = cam.data
    data.dof.use_dof = True
    data.dof.aperture_fstop = fstop
    if isinstance(focus_on, bpy.types.Object):
        data.dof.focus_object = focus_on
    else:
        data.dof.focus_distance = focus_on
