"""Poly Haven assets in one scene: an HDRI sky, a PBR ground and a model.

Fetch the three assets once (about 25 MB, cached on the box afterwards):

    gpu-blender asset fetch hdri kloofendal_43d_clear_puresky --res 2k
    gpu-blender asset fetch texture rock_boulder_cracked --res 2k
    gpu-blender asset fetch model ArmChair_01 --res 2k
    gpu-blender render scripts/gpu/blender-examples/polyhaven.py --preview
"""

import lilnas_bpy as lb

lb.reset_scene(1600, 900)
lb.quality(preview_samples=48, final_samples=320)

lb.hdri("kloofendal_43d_clear_puresky", res="2k", strength=1.0, rotation=40)

ground = lb.ground(size=30, shadow_catcher=False)
lb.assign(
    ground, lb.polyhaven_material("rock_boulder_cracked", res="2k", scale=8, bump=0.2)
)

chair = lb.import_model(
    "ArmChair_01", res="2k", location=(0, 0, 0), rotation_z=lb.deg(35)[0]
)
cam = lb.camera(lens=50)
lb.frame(chair, cam, direction=(0.9, -1.3, 0.35), margin=1.25)
lb.depth_of_field(cam, chair, fstop=5.6)
