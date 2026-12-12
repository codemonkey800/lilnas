"""lilnas_bpy: a small helper layer over bpy for scenes rendered with
`gpu-blender render`. Import it as `import lilnas_bpy as lb`; the reference
is plugins/lilnas/skills/blender/lilnas_bpy.md.

A scene script builds the scene and stops: the runner picks the render
settings (preview or final, OptiX), renders and writes the outputs, so scripts
never call a render operator themselves.
"""

from .anim import keyframe, orbit_camera, turntable
from .materials import (
    assign,
    image_material,
    material,
    polyhaven_material,
)
from .objects import camera, depth_of_field, frame, import_model, primitive
from .scene import (
    color_management,
    film_transparent,
    input_path,
    is_preview,
    job,
    log,
    mode,
    quality,
    reset_scene,
    set_frames,
    set_resolution,
)
from .util import bounds, color, deg
from .world import (
    ground,
    hdri,
    light,
    sky,
    studio,
    sun,
    three_point,
    world_color,
)

__all__ = [
    "assign", "bounds", "camera", "color", "color_management", "deg",
    "depth_of_field", "film_transparent", "frame", "ground", "hdri",
    "image_material", "import_model", "input_path", "is_preview", "job",
    "keyframe", "light", "log", "material", "mode", "orbit_camera",
    "polyhaven_material", "primitive", "quality", "reset_scene",
    "set_frames", "set_resolution", "sky", "studio", "sun", "three_point",
    "turntable", "world_color",
]  # fmt: skip
