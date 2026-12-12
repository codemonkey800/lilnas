"""Materials: a plain Principled BSDF, Poly Haven PBR sets and image textures."""

import bpy

from . import util


def _principled(name):
    mat = bpy.data.materials.new(name)
    if not mat.use_nodes:  # always on from Blender 5.0; setting it is deprecated
        mat.use_nodes = True
    tree = mat.node_tree
    bsdf = next(n for n in tree.nodes if n.type == "BSDF_PRINCIPLED")
    out = next(n for n in tree.nodes if n.type == "OUTPUT_MATERIAL")
    return mat, tree, bsdf, out


def material(
    name="Material",
    color="#cccccc",
    roughness=0.5,
    metallic=0.0,
    emission=None,
    emission_strength=1.0,
    alpha=1.0,
    transmission=0.0,
    ior=1.5,
):
    """A Principled BSDF. `color` is '#rrggbb' or a linear RGB tuple;
    `emission` makes it glow (a lamp panel, a screen); `transmission` > 0 is
    glass, with `ior` 1.5 for glass or 1.33 for water."""
    mat, _tree, bsdf, _out = _principled(name)
    bsdf.inputs["Base Color"].default_value = util.color(color)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Alpha"].default_value = alpha
    bsdf.inputs["IOR"].default_value = ior
    bsdf.inputs["Transmission Weight"].default_value = transmission
    if emission is not None:
        bsdf.inputs["Emission Color"].default_value = util.color(emission)
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def assign(obj, mat):
    """Makes `mat` the object's only material (children untouched)."""
    obj.data.materials.clear()
    obj.data.materials.append(mat)
    return obj


def _image(tree, path, colorspace):
    node = tree.nodes.new("ShaderNodeTexImage")
    node.image = bpy.data.images.load(path, check_existing=True)
    node.image.colorspace_settings.name = colorspace
    return node


def _mapped(tree, scale, projection, nodes):
    """Texture coordinates through a Mapping node; every image node in `nodes`
    shares it. `projection` is 'UV' (the mesh's UVs) or 'BOX' (object-space
    triplanar, for meshes without usable UVs)."""
    coords = tree.nodes.new("ShaderNodeTexCoord")
    mapping = tree.nodes.new("ShaderNodeMapping")
    scale = (scale,) * 3 if isinstance(scale, (int, float)) else tuple(scale)
    mapping.inputs["Scale"].default_value = scale
    source = "Object" if projection == "BOX" else "UV"
    tree.links.new(coords.outputs[source], mapping.inputs["Vector"])
    for node in nodes:
        tree.links.new(mapping.outputs["Vector"], node.inputs["Vector"])
        if projection == "BOX":
            node.projection, node.projection_blend = "BOX", 0.2
    return mapping


def polyhaven_material(slug, res="2k", scale=1.0, projection="UV", bump=0.0, name=None):
    """A PBR material from a cached Poly Haven texture set (fetch it first
    with `gpu-blender asset fetch texture <slug>`). `scale` tiles it: 1 is one
    repeat across a UV island, 4 repeats four times. `bump` > 0 adds the
    displacement map as a bump (0.05 to 0.3); real displacement needs a
    subdivided mesh."""
    import lilnas_assets

    files = lilnas_assets.find("texture", slug, res)
    mat, tree, bsdf, _out = _principled(name or slug)
    links = tree.links
    images = {}
    for role, space in (
        ("diff", "sRGB"),
        ("rough", "Non-Color"),
        ("arm", "Non-Color"),
        ("nor_gl", "Non-Color"),
        ("disp", "Non-Color"),
    ):
        if role in files:
            images[role] = _image(tree, files[role], space)
    _mapped(tree, scale, projection, images.values())

    if "diff" in images:
        links.new(images["diff"].outputs["Color"], bsdf.inputs["Base Color"])
    if "arm" in images:  # packed: R = ambient occlusion, G = roughness, B = metallic
        split = tree.nodes.new("ShaderNodeSeparateColor")
        links.new(images["arm"].outputs["Color"], split.inputs["Color"])
        links.new(split.outputs["Green"], bsdf.inputs["Roughness"])
        links.new(split.outputs["Blue"], bsdf.inputs["Metallic"])
    elif "rough" in images:
        links.new(images["rough"].outputs["Color"], bsdf.inputs["Roughness"])
    normal_link = None
    if "nor_gl" in images:
        normal = tree.nodes.new("ShaderNodeNormalMap")
        links.new(images["nor_gl"].outputs["Color"], normal.inputs["Color"])
        normal_link = normal.outputs["Normal"]
    if bump > 0 and "disp" in images:
        node = tree.nodes.new("ShaderNodeBump")
        node.inputs["Strength"].default_value = bump
        links.new(images["disp"].outputs["Color"], node.inputs["Height"])
        if normal_link is not None:
            links.new(normal_link, node.inputs["Normal"])
        normal_link = node.outputs["Normal"]
    if normal_link is not None:
        links.new(normal_link, bsdf.inputs["Normal"])
    return mat


def image_material(path, name=None, roughness=0.6, scale=1.0, projection="UV"):
    """A material from any image file: a ComfyUI texture or reference sent
    with `--assets`, found with `input_path`. The image is the base color."""
    mat, tree, bsdf, _out = _principled(name or path.rsplit("/", 1)[-1])
    tex = _image(tree, path, "sRGB")
    _mapped(tree, scale, projection, [tex])
    tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = roughness
    return mat
