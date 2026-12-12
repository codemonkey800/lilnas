"""Exercises every lilnas_bpy helper in one short animation; the regression
render to run after a Blender or image upgrade:

    gpu-blender render scripts/gpu/blender-examples/tour.py --preview

Needs the three Poly Haven assets from polyhaven.py. Left to right: a physical
sky with a sun (the world), a keyframed bouncing sphere, a spot and a point
light whose energy is animated, a glass block, a PBR box-projected rock, the
armchair, and the camera orbiting the lot with depth of field.
"""

import lilnas_bpy as lb

FPS = 12
lb.reset_scene(1280, 720, fps=FPS, frames=(1, 24))
lb.quality(preview_samples=24, final_samples=128)
lb.color_management("AgX")

lb.sky(sun_elevation=28, sun_rotation=70, strength=0.45, sun_disc=False)
lb.sun(elevation=28, azimuth=70, strength=3.0)
lb.ground(size=60, color="#4f6338", roughness=0.9)

ball = lb.primitive(
    "sphere",
    size=1.0,
    location=(-3, 0, 0.5),
    material=lb.material("Ball", color="#ff5a36", roughness=0.25),
)
lb.keyframe(
    ball, "location", {1: (-3, 0, 0.5), 8: (-3, 0, 2.2), 16: (-3, 0, 0.5)}, "BEZIER"
)

glass = lb.primitive(
    "cube",
    size=(1.2, 0.4, 1.6),
    location=(-1.2, 0, 0.8),
    material=lb.material(
        "Glass", color="#cfe8ff", roughness=0.0, transmission=1.0, ior=1.5
    ),
)
for kind in ("cone", "cylinder", "ico_sphere", "torus", "monkey"):
    lb.primitive(kind, size=0.4, location=(0, 4, 0.2))

rock = lb.primitive(
    "ico_sphere",
    size=1.5,
    location=(1.2, 0, 0.75),
    material=lb.polyhaven_material(
        "rock_boulder_cracked", res="2k", scale=1.5, projection="BOX", bump=0.3
    ),
)
chair = lb.import_model(
    "ArmChair_01", res="2k", location=(3.6, 0, 0), height=1.1, rotation_z=lb.deg(200)[0]
)

spot = lb.light("SPOT", location=(-3, -3, 4), target=ball, energy=400, size=0.3)
point = lb.light(
    "POINT", location=(1.2, -2, 1.2), target=rock, energy=60, size=0.2, color="#ffb070"
)
lb.keyframe(point, "data.energy", {1: 5, 12: 200, 24: 5}, "LINEAR")

subjects = [ball, glass, rock, chair]
cam = lb.camera(lens=40)
lb.frame(subjects, cam, direction=(0.2, -1.0, 0.35), margin=1.15)
lb.depth_of_field(cam, rock, fstop=8)
lb.orbit_camera(cam, target=(0.3, 0, 0.7), revolutions=0.25)
lb.log(f"tour scene built; bounds {lb.bounds(subjects)}")
