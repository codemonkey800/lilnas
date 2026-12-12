"""A transparent-background PNG with a shadow-catching floor, and an HDRI that
lights the scene without showing: a product-cutout look.

    gpu-blender render scripts/gpu/blender-examples/transparent.py --preview
"""

import lilnas_bpy as lb

lb.reset_scene(1200, 1200)
lb.film_transparent()
lb.color_management("Khronos PBR Neutral")
lb.hdri("kloofendal_43d_clear_puresky", res="2k", strength=1.2, background="#000000")
lb.ground(size=30, shadow_catcher=True)
mug = lb.primitive(
    "cylinder",
    size=(1.0, 1.0, 1.1),
    location=(0, 0, 0.55),
    material=lb.material("Ceramic", color="#2f6fed", roughness=0.08),
)
lb.frame(mug, direction=(1, -1.6, 0.6), margin=1.4)
