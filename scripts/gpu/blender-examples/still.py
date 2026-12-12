"""A procedural still: three glossy shapes on a floor, no downloaded assets.

gpu-blender render scripts/gpu/blender-examples/still.py --preview
"""

import lilnas_bpy as lb

lb.reset_scene(1920, 1080)
lb.quality(preview_samples=32, final_samples=256)

lb.world_color("#1a1d2e", strength=0.6)
lb.ground(size=40, color="#d8d8e0", roughness=0.35)

gold = lb.material("Gold", color="#ffb347", roughness=0.18, metallic=1.0)
red = lb.material("Red lacquer", color="#c0392b", roughness=0.12)
glass = lb.material(
    "Glass", color="#ffffff", roughness=0.02, transmission=1.0, ior=1.45
)

sphere = lb.primitive("sphere", size=1.6, location=(-1.6, 0, 0.8), material=gold)
cube = lb.primitive(
    "cube", size=1.3, location=(1.4, 0.4, 0.65), rotation=lb.deg(0, 0, 30), material=red
)
torus = lb.primitive(
    "torus", size=(1.4, 1.4, 0.45), location=(0, -2.0, 0.23), material=glass
)

lb.three_point(target=(0, 0, 0.8), distance=7, key=1200)
cam = lb.camera(lens=50)
lb.frame([sphere, cube, torus], cam, direction=(0.9, -1.4, 0.55), margin=1.25)
