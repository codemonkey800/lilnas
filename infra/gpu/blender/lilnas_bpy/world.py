"""World (background lighting), light presets and a ground plane."""

import math

import bpy
from mathutils import Vector

from . import util
from .materials import material
from .scene import log


def _new_world(name):
    world = bpy.data.worlds.new(name)
    bpy.context.scene.world = world
    nodes = world.node_tree.nodes
    nodes.clear()
    return world, nodes, world.node_tree.links


def world_color(color="#101010", strength=1.0):
    """A solid-color world: the simplest light, and a flat background."""
    world, nodes, links = _new_world("World")
    bg = nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = util.color(color)
    bg.inputs["Strength"].default_value = strength
    out = nodes.new("ShaderNodeOutputWorld")
    links.new(bg.outputs["Background"], out.inputs["Surface"])
    return world


def sky(
    sun_elevation=35, sun_rotation=0, strength=1.0, sun_disc=True, air=1.0, aerosol=1.0
):
    """Procedural daylight sky with a sun (Blender's physical sky). Degrees;
    elevation is the sun's height above the horizon, rotation its compass
    direction. The sky is a complete daylight setup on its own: its sun disc
    lights and shadows the scene. To control the sun separately, pass
    `sun_disc=False` and add `sun` (otherwise the two add up and overexpose)."""
    world, nodes, links = _new_world("Sky")
    tex = nodes.new("ShaderNodeTexSky")
    tex.sky_type = "MULTIPLE_SCATTERING"  # called NISHITA before Blender 5
    tex.sun_elevation = math.radians(sun_elevation)
    tex.sun_rotation = math.radians(sun_rotation)
    tex.sun_disc = sun_disc
    tex.air_density, tex.aerosol_density = air, aerosol
    bg = nodes.new("ShaderNodeBackground")
    bg.inputs["Strength"].default_value = strength
    out = nodes.new("ShaderNodeOutputWorld")
    links.new(tex.outputs["Color"], bg.inputs["Color"])
    links.new(bg.outputs["Background"], out.inputs["Surface"])
    return world


def hdri(slug, res="2k", strength=1.0, rotation=0, background=None):
    """A Poly Haven HDRI as the world, from the box's cache (fetch it first
    with `gpu-blender asset fetch hdri <slug>`). `rotation` turns it around
    the vertical axis, in degrees. `background` (a color) replaces what the
    camera sees while the HDRI still lights the scene: a studio look."""
    import lilnas_assets

    path = lilnas_assets.find("hdri", slug, res)["hdri"]
    world, nodes, links = _new_world(f"HDRI {slug}")
    coords = nodes.new("ShaderNodeTexCoord")
    mapping = nodes.new("ShaderNodeMapping")
    mapping.inputs["Rotation"].default_value[2] = math.radians(rotation)
    env = nodes.new("ShaderNodeTexEnvironment")
    env.image = bpy.data.images.load(path, check_existing=True)
    bg = nodes.new("ShaderNodeBackground")
    bg.inputs["Strength"].default_value = strength
    out = nodes.new("ShaderNodeOutputWorld")
    links.new(coords.outputs["Generated"], mapping.inputs["Vector"])
    links.new(mapping.outputs["Vector"], env.inputs["Vector"])
    links.new(env.outputs["Color"], bg.inputs["Color"])
    if background is None:
        links.new(bg.outputs["Background"], out.inputs["Surface"])
    else:
        flat = nodes.new("ShaderNodeBackground")
        flat.inputs["Color"].default_value = util.color(background)
        path_node = nodes.new("ShaderNodeLightPath")
        mix = nodes.new("ShaderNodeMixShader")
        links.new(path_node.outputs["Is Camera Ray"], mix.inputs["Fac"])
        links.new(bg.outputs["Background"], mix.inputs[1])
        links.new(flat.outputs["Background"], mix.inputs[2])
        links.new(mix.outputs["Shader"], out.inputs["Surface"])
    log(f"world: hdri {slug} {res}")
    return world


def light(
    kind="AREA",
    location=(0, 0, 5),
    target=(0, 0, 0),
    energy=500,
    size=2.0,
    color="#ffffff",
    name=None,
):
    """A light aimed at `target` (a point or an object). `kind` is AREA, SUN,
    POINT or SPOT. Energy is watts (strength for SUN); `size` is the area
    width, the sun's angular size in degrees, or the point/spot radius."""
    data = bpy.data.lights.new(name or kind.title(), kind.upper())
    data.energy = energy
    data.color = util.color(color)[:3]
    if kind.upper() == "AREA":
        data.shape = "SQUARE"
        data.size = size
    elif kind.upper() == "SUN":
        data.angle = math.radians(size)
    else:
        data.shadow_soft_size = size
    obj = bpy.data.objects.new(data.name, data)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    util.aim(obj, target)
    return obj


def three_point(target=(0, 0, 1), distance=6.0, scale=1.0, key=1000, color="#ffffff"):
    """Classic key, fill and rim lights around `target`. `scale` grows the
    softboxes with the subject (1.0 suits something about 2 m across); `key`
    is the key light's power in watts, the fill is a quarter, the rim half."""
    target = util.target_point(target)
    d = distance
    return [
        light(
            "AREA",
            target + Vector((d * 0.7, -d * 0.7, d * 0.6)),
            target,
            key,
            3 * scale,
            color,
            "Key",
        ),
        light(
            "AREA",
            target + Vector((-d * 0.9, -d * 0.4, d * 0.2)),
            target,
            key * 0.25,
            4 * scale,
            color,
            "Fill",
        ),
        light(
            "AREA",
            target + Vector((-d * 0.2, d * 0.9, d * 0.5)),
            target,
            key * 0.5,
            2 * scale,
            color,
            "Rim",
        ),
    ]


def studio(target=(0, 0, 1), distance=6.0, scale=1.0, power=1500, color="#ffffff"):
    """Soft overhead light with two side strips: even, product-shot lighting."""
    target = util.target_point(target)
    d = distance
    return [
        light(
            "AREA", target + Vector((0, 0, d)), target, power, 5 * scale, color, "Top"
        ),
        light(
            "AREA",
            target + Vector((d, 0, d * 0.3)),
            target,
            power * 0.3,
            2.5 * scale,
            color,
            "SideR",
        ),
        light(
            "AREA",
            target + Vector((-d, 0, d * 0.3)),
            target,
            power * 0.3,
            2.5 * scale,
            color,
            "SideL",
        ),
    ]


def sun(elevation=35, azimuth=40, strength=3.0, size=1.0, color="#fff4e0"):
    """A sun lamp. Elevation is its height above the horizon, azimuth its
    direction around Z, both in degrees. Pair it with `sky` or a dim world."""
    e, a = math.radians(elevation), math.radians(azimuth)
    direction = Vector(
        (math.cos(e) * math.sin(a), -math.cos(e) * math.cos(a), math.sin(e))
    )
    return light("SUN", direction * 20, (0, 0, 0), strength, size, color, "Sun")


def ground(size=40.0, color="#808080", roughness=0.8, shadow_catcher=False, z=0.0):
    """A big floor plane at height `z`. `shadow_catcher` makes it invisible
    except for the shadows it receives (use with a transparent film)."""
    bpy.ops.mesh.primitive_plane_add(size=size, location=(0, 0, z))
    plane = bpy.context.active_object
    plane.name = "Ground"
    if shadow_catcher:
        plane.is_shadow_catcher = True
    else:
        plane.data.materials.append(
            material("Ground", color=color, roughness=roughness)
        )
    return plane
