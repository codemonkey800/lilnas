# lilnas_bpy reference

A small helper layer over `bpy`, shipped in the render image
(`infra/gpu/blender/lilnas_bpy/`) and importable by any scene script:

```python
import lilnas_bpy as lb
```

Everything returns the Blender object it made, so you can keep tweaking it with plain
`bpy`. Units are meters, angles in radians (use `lb.deg(...)`), colors `'#rrggbb'`
(sRGB, converted) or linear tuples. Poly Haven helpers read the box's asset cache, so
fetch first (`gpu-blender asset fetch ...`).

## Scene and render settings

| Function                                                      | Does                                                                                            |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `reset_scene(width=1920, height=1080, fps=24, frames=(1, 1))` | Empty Cycles scene. **Call first**; it invalidates earlier references. Size is the _final_ size |
| `set_resolution(width, height)`                               | Final render size (a preview renders half)                                                      |
| `set_frames(start, end, fps=None)`                            | Frame range and frame rate; `end > start` makes it an animation                                 |
| `quality(preview_samples=32, final_samples=256)`              | This scene's sample counts; `--samples` still wins                                              |
| `film_transparent(enabled=True)`                              | Transparent background, RGBA PNG                                                                |
| `color_management(view="AgX", look="None", exposure=0.0)`     | View transform: `AgX`, `Standard` (flat), `Khronos PBR Neutral`                                 |
| `mode()` / `is_preview()`                                     | `"preview"` or `"final"`, to use cheaper settings in previews                                   |
| `input_path(name)`                                            | Path of a file sent with `--assets`; explains what was sent if missing                          |
| `log(message)`                                                | A line passed through to the CLI output (`print` works too)                                     |
| `job`                                                         | The job dict (`mode`, `name`, ...); read-only in practice                                       |

## World and lights

| Function                                                                                   | Does                                                                                                         |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `world_color(color="#101010", strength=1.0)`                                               | Solid-color world: a flat background and ambient light                                                       |
| `sky(sun_elevation=35, sun_rotation=0, strength=1.0, sun_disc=True, air=1.0, aerosol=1.0)` | Procedural daylight (degrees). Complete on its own; `sun_disc=False` + `sun()` to control the sun separately |
| `hdri(slug, res="2k", strength=1.0, rotation=0, background=None)`                          | Poly Haven HDRI as the world. `rotation` in degrees; `background` color hides it from the camera only        |
| `light(kind="AREA", location, target, energy=500, size=2.0, color, name)`                  | One light aimed at `target` (point or object). `kind`: `AREA`, `SUN`, `POINT`, `SPOT`                        |
| `three_point(target=(0,0,1), distance=6.0, scale=1.0, key=1000, color)`                    | Key, fill and rim area lights; returns the three. `scale` grows them for bigger subjects                     |
| `studio(target=(0,0,1), distance=6.0, scale=1.0, power=1500, color)`                       | Soft overhead plus two side strips: even product lighting                                                    |
| `sun(elevation=35, azimuth=40, strength=3.0, size=1.0, color)`                             | A sun lamp (W/m², `size` is its angular diameter in degrees)                                                 |
| `ground(size=40.0, color, roughness=0.8, shadow_catcher=False, z=0.0)`                     | Floor plane. `shadow_catcher=True` shows only shadows (use with `film_transparent`)                          |

## Materials

| Function                                                                                                                         | Does                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `material(name, color, roughness=0.5, metallic=0.0, emission=None, emission_strength=1.0, alpha=1.0, transmission=0.0, ior=1.5)` | Principled BSDF. `transmission=1` is glass (`ior` 1.5), `emission` makes it glow                                           |
| `polyhaven_material(slug, res="2k", scale=1.0, projection="UV", bump=0.0, name=None)`                                            | PBR set from the cache (diffuse, normal, packed roughness/metal, optional bump). `projection="BOX"` for meshes without UVs |
| `image_material(path, name=None, roughness=0.6, scale=1.0, projection="UV")`                                                     | Any image as base color (ComfyUI textures; path from `input_path`)                                                         |
| `assign(obj, mat)`                                                                                                               | Make `mat` the object's only material                                                                                      |
| `color(value, alpha=1.0)`                                                                                                        | `'#rrggbb'` or tuple to a linear RGBA tuple                                                                                |

## Objects, models and camera

| Function                                                                               | Does                                                                                                                                      |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `primitive(kind, size=1.0, location, rotation, material=None, name=None, smooth=True)` | Mesh sized in meters (`size` float or `(x, y, z)`). Kinds: `cube`, `sphere`, `ico_sphere`, `cylinder`, `cone`, `torus`, `plane`, `monkey` |
| `import_model(slug, res="2k", location=(0,0,0), height=None, rotation_z=0.0)`          | Poly Haven model from the cache, dropped onto z of `location`; `height` rescales; returns the root empty                                  |
| `camera(location=(6,-6,4), look_at=(0,0,0), lens=50.0, name="Camera")`                 | Camera aimed at a point or object, set as the scene camera. Lens: 35 wide, 50 normal, 85 portrait                                         |
| `frame(objects, cam=None, direction=(1,-1,0.6), margin=1.1)`                           | Place the camera so the objects fill the shot, looking along `-direction`; exact bounding-box fit                                         |
| `depth_of_field(cam, focus_on, fstop=2.8)`                                             | Focus on an object or a distance; lower f-stop blurs more                                                                                 |
| `bounds(objects)`                                                                      | World-space `(min, max)` of the geometry, children included                                                                               |
| `deg(*angles)`                                                                         | Degrees to radians: `rotation=lb.deg(0, 0, 30)`                                                                                           |

## Animation

| Function                                                          | Does                                                                                                                                                                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `keyframe(obj, prop, values, interpolation="BEZIER")`             | `values` maps frame to value: `keyframe(ball, "location", {1: (0,0,0), 48: (0,0,3)})`; `prop` may cross into data (`"data.energy"` on a light). `BEZIER` eases, `LINEAR` is constant speed, `CONSTANT` steps |
| `turntable(obj, frames=None, revolutions=1.0, axis=2)`            | Spin an object about its origin at constant speed over the scene's frames; the loop has no repeated frame                                                                                                    |
| `orbit_camera(cam, target=(0,0,0), frames=None, revolutions=1.0)` | Circle the camera around a point or object, aimed at it; aim the camera first (`camera`/`frame`)                                                                                                             |

## Notes

- Animation is detected from the frame range (`end > start`); `gpu-blender --frames`
  overrides it.
- The runner, not the script, sets samples, denoising, the OptiX device and the
  resolution percentage, and renders. Do not call `bpy.ops.render.render`.
- Anything not here is plain `bpy`: import it and use it. `lb` never hides the scene.
