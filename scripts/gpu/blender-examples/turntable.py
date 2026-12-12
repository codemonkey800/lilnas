"""A 5 s animation, procedural: a lacquered torus knot-ish shape on a turntable
with a slow camera push-in. Renders to an mp4 and a contact sheet.

    gpu-blender render scripts/gpu/blender-examples/turntable.py --preview
"""

import lilnas_bpy as lb

FPS = 24
lb.reset_scene(1280, 720, fps=FPS, frames=(1, 5 * FPS))
lb.quality(preview_samples=24, final_samples=192)

lb.world_color("#0d0f1a", strength=0.4)
lb.ground(size=40, color="#20243a", roughness=0.25)

body = lb.material("Body", color="#7c5cff", roughness=0.15, metallic=0.2)
ring = lb.material("Ring", color="#e8e8f0", roughness=0.1, metallic=1.0)
core = lb.primitive("sphere", size=1.2, location=(0, 0, 1.3), material=body)
torus = lb.primitive(
    "torus",
    size=(2.4, 2.4, 0.5),
    location=(0, 0, 1.3),
    rotation=lb.deg(65, 0, 0),
    material=ring,
)
# parent the torus to the sphere so one rotation turns both
torus.parent = core
torus.matrix_parent_inverse = core.matrix_world.inverted()
lb.turntable(core)

lb.studio(target=(0, 0, 1.2), distance=6, power=1800)
cam = lb.camera(lens=50)
lb.frame([core], cam, direction=(0.8, -1.4, 0.45), margin=1.25)
