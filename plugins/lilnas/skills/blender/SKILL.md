---
name: blender
description: >
  Build 3D scenes, still images, animations and videos by writing Blender
  Python (bpy) scripts and rendering them headless on the lilnas-gpu box (RTX
  4090, Cycles/OptiX) through the `gpu-blender` CLI. Use when the user wants a
  3D render, a product or scene shot, a turntable, a camera fly-through, a
  procedural animation, a Poly Haven HDRI/texture/model scene or anything made
  in Blender. Covers the write, preview, look, adjust, final loop, the
  `lilnas_bpy` helper API, Poly Haven assets, using ComfyUI images as textures,
  Blender 5 bpy gotchas and where the outputs land.
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
---

# Blender on lilnas-gpu

You write a Blender Python (bpy) script that builds the scene; `gpu-blender`
renders it on the box's RTX 4090 with Cycles/OptiX and brings the images back;
you look at them (you can read PNGs) and iterate. There is no GUI, no remote
desktop and no Blender server: only scripts and the CLI. Blender is 5.2 LTS in a
throwaway container per render (no network, read-only root), so a script cannot
break the box.

```bash
gpu-blender render scene.py --preview        # seconds: half resolution, 32 samples, denoised
gpu-blender render scene.py --final          # full resolution and quality
```

If `gpu-blender` is not on `PATH`, call it by path:
`node /home/jeremy/lilnas/scripts/gpu/gpu-blender.mjs`.

## The loop

1. **Write `scene.py`** in a work directory (for example `/tmp/blender-<project>/scene.py`,
   or where the user wants it kept). Start from an example in
   `scripts/gpu/blender-examples/` (`still.py`, `turntable.py`, `polyhaven.py`,
   `transparent.py`, `tour.py`).
2. **Preview:** `gpu-blender render scene.py --preview`. It prints the output paths.
3. **Look:** `Read` the PNG (a still), or `<name>_contact.png` (an animation: up to 12
   frames in a grid, first and last included, read row by row). Judge composition,
   framing, lighting, materials and motion. For one frame in detail:
   `gpu-blender render scene.py --preview --frames 60` renders just frame 60.
4. **Adjust** the script and repeat. Change one thing at a time; a preview of a
   still takes 1 to 5 s, so iterate freely.
5. **Final:** `gpu-blender render scene.py --final`, then give the user the
   `files.lilnas.io` link.

Run anything that may take over a minute (a final animation) with
`run_in_background`; the CLI prints progress on stderr every 10 s. Preview before
every final, and `--frames A-B` or `--step N` to preview part of a long animation.

## What a render does

1. Wakes the box if it sleeps (30 to 90 s), takes a **job lock** so it cannot
   suspend mid-render, and releases it when done or killed.
2. **Shares the GPU with ComfyUI:** if ComfyUI's queue is empty it unloads its
   models (they hold up to 17 GB of the 24 GB); if it is busy it waits (up to
   15 minutes, `--comfy-wait`). The next ComfyUI job reloads its models, which
   costs some seconds. `--no-free` skips all of this.
3. Sends the script (and `--assets`), renders in a container, streams progress.
4. Copies results to `/storage/files/gpu/blender/<YYYY-MM-DD>/<HHMMSS>-<name>/`
   (served at `https://files.lilnas.io/gpu/blender/...`) and prints the paths. The
   scene script is copied there too, and `blender.log` always is.

Exit status is 0 when done, 1 on failure; a failure prints the end of Blender's
log and your script's traceback.

## Options

| Option                           | Does                                                                          |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `--preview` (default), `--final` | Preview: 32 samples, denoised, half resolution. Final: 256 samples, full size |
| `--frames A-B` or `N`            | Frame range; one number renders that frame as a still                         |
| `--step N`                       | Render every Nth frame (quick animation previews; the mp4 keeps real timing)  |
| `--res WxH`                      | Final size, overriding the script (a preview renders half of it)              |
| `--samples N`                    | Cycles samples, overriding the mode and the script                            |
| `--assets <file or dir>`         | Send local files with the job (repeat); read them with `lb.input_path('x')`   |
| `--keep-blend`                   | Also return `<name>.blend`, self-contained (textures packed)                  |
| `--device`                       | `auto` (OptiX, CUDA, CPU), `optix`, `cuda`, `cpu`                             |
| `--timeout <sec>`                | Stop the render after this long (default 3600)                                |
| `--json`                         | Machine-readable result                                                       |
| `--dry-run`                      | Print the job and the commands; touch nothing                                 |

Outputs: a still gives `<name>.png`. An animation gives `frames/0001.png...`,
`<name>.mp4` (h264, scene fps), `<name>_contact.png` and `result.json`. `Read`
cannot play an mp4: judge motion from the contact sheet (or specific frames), and
give the user the mp4 link.

Measured on the 4090 (OptiX, denoised): a 1080p still at 256 samples about 1 to
5 s for simple scenes; a 120-frame 1080p animation at 256 samples about 2.5 min;
add 10 to 30 s for waking ComfyUI out of the way and copying back.

## Writing the scene script

Scripts run inside Blender with `lilnas_bpy` (imported as `lb`) available. Full
API: [lilnas_bpy.md](lilnas_bpy.md). The rules:

- **Build the scene and stop.** Never render, save or quit from the script: the
  runner applies preview/final, picks the device, renders, and writes the outputs.
- **Start with `lb.reset_scene(width, height, fps=24, frames=(1, N))`**, which
  invalidates every Blender reference taken before it. Set the _final_ size there;
  a preview renders half of it.
- Every scene needs a **camera** (`lb.camera`, then `lb.frame(objects, cam, direction=...)`
  to auto-fit), **geometry**, and **light** (a world, `lb.three_point`, `lb.studio`,
  `lb.sun`, or an HDRI). A scene with none of these renders black or fails with
  a clear message.
- Units are meters. Rotations in radians (`lb.deg(…)` converts). Colors: `'#rrggbb'`
  strings are sRGB and converted for you; raw tuples are linear.
- `print()` and `lb.log()` show in the CLI output. A script that raises prints
  its own traceback plus the log tail.
- `lb.is_preview()` lets a script use cheaper settings (fewer subdivisions) in previews.
- There is **no network** in the render container; fetch Poly Haven assets first.
- Sibling Python modules next to the script are not sent: pass them with `--assets`.

Minimal complete scene:

```python
import lilnas_bpy as lb

lb.reset_scene(1920, 1080)
lb.world_color("#1a1d2e", strength=0.6)
lb.ground(size=40, color="#d8d8e0", roughness=0.35)
gold = lb.material("Gold", color="#ffb347", roughness=0.18, metallic=1.0)
ball = lb.primitive("sphere", size=1.6, location=(0, 0, 0.8), material=gold)
lb.three_point(target=(0, 0, 0.8), distance=7)
lb.frame(ball, lb.camera(), direction=(0.9, -1.4, 0.55))
```

An animation is the same with `frames=(1, 120)` and keyframes or helpers
(`lb.turntable(obj)`, `lb.orbit_camera(cam, target)`, `lb.keyframe(obj, "location",
{1: a, 60: b})`).

## Procedural or Poly Haven?

| Need                                                                     | Use                                                                          |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Abstract shapes, product-style objects, logos, motion graphics, diagrams | Procedural: `lb.primitive`, `lb.material`, keyframes. Fast, exact, no assets |
| Believable outdoor or interior lighting, reflections                     | A Poly Haven **HDRI** (`lb.hdri`), or `lb.sky` for plain daylight            |
| Realistic surfaces: rock, wood, fabric, ground, walls                    | A Poly Haven **texture** (`lb.polyhaven_material`)                           |
| Real objects: furniture, props, plants, vehicles                         | A Poly Haven **model** (`lb.import_model`)                                   |
| A surface or picture that does not exist (stylised, a mural, a label)    | A **ComfyUI** image used as a texture (below)                                |

Mix freely: an HDRI-lit scene with procedural hero objects on a textured ground is
the usual good-looking default. Spend effort on lighting and camera before detail.

## Poly Haven assets (CC0)

```bash
gpu-blender asset search "forest" --type hdri        # searches slug, name, tags, categories
gpu-blender asset fetch hdri kloofendal_43d_clear_puresky --res 2k
gpu-blender asset fetch texture rock_boulder_cracked --res 2k
gpu-blender asset fetch model ArmChair_01 --res 2k
gpu-blender asset list                               # what is cached on the box
```

- Fetching prints the **size first** and is cached on the box, so it happens once.
  Anything over **100 MB** needs `--yes`; a 4k/8k texture set or a 16k HDRI can be
  hundreds of MB, so use `--res 2k` unless the shot needs more, and ask the user
  before a large download.
- Use `lb.hdri(slug)`, `lb.polyhaven_material(slug)` and `lb.import_model(slug)` with the
  same slug and `res`. An asset that is not cached raises an error telling you the
  fetch command.
- Assets are **CC0** (free for any use, no credit needed). The API wants a unique
  User-Agent (`lilnas-gpu-blender`, set already; never put a person's name or email
  in it) and asks commercial API users to contact Poly Haven first, so keep this to
  personal use and do not build a public service on it.

## ComfyUI images as textures or references

Generate with the `comfyui` skill (`gpu-comfy run flux-dev ...`), then send the PNG
with the job and use it:

```bash
gpu-comfy run flux-dev --set prompt="seamless tileable weathered copper plate texture, top-down, flat lighting" --set width=1024 --set height=1024
gpu-blender render scene.py --assets /storage/files/gpu/comfy/2026-12-11/gpu-comfy_00007_.png
```

```python
mat = lb.image_material(lb.input_path("gpu-comfy_00007_.png"), roughness=0.4, scale=3)
```

Generated textures are not guaranteed to tile: check the seams in a preview and use
`projection="BOX"` or a larger plane if they show. Flux and SDXL make plain-color
albedo well; ask for "flat lighting, no shadows" or the baked-in lighting will show.
A ComfyUI image also works as a **backdrop** (a textured plane behind the subject) and
as a **reference** to compare a preview against.

## Blender 5.x gotchas

- **`transform_apply` defaults to location, rotation and scale.** Calling
  `bpy.ops.object.transform_apply(scale=True)` also zeroes the object's location.
  Pass `location=False, rotation=False` (`lb.primitive` does).
- **`matrix_world` is stale** after setting `location` until `bpy.context.view_layer.update()`.
  Anything that reads world positions (bounds, aiming, parenting) needs it first;
  the `lb` helpers do it.
- **Actions changed in 5.0:** `action.fcurves` no longer exists (layered, slotted actions).
  Set interpolation through `lb.keyframe(..., interpolation="LINEAR")` instead of editing fcurves.
- **`use_nodes` is deprecated** on materials, worlds and scenes (always on, removed in 6.0):
  do not set it; the node tree already exists.
- **Principled BSDF sockets:** `Transmission Weight`, `Coat Weight`, `Emission Color` +
  `Emission Strength`, `Specular IOR Level`, `Subsurface Weight`. The 3.x names
  (`Transmission`, `Emission`, `Specular`) are gone.
- **The sky texture's `NISHITA` type is now `MULTIPLE_SCATTERING`**/`SINGLE_SCATTERING`
  (`lb.sky` handles it). A sky with its sun disc on plus a sun lamp double-lights the
  scene; use `lb.sky(sun_disc=False)` with `lb.sun`.
- **Color management:** the default view transform is AgX (soft highlight roll-off, a bit
  desaturated). For flat graphics use `lb.color_management("Standard")`; for true
  product colors `"Khronos PBR Neutral"`. Filmic is gone.
- **No auto smooth:** `Mesh.use_auto_smooth` was removed; `bpy.ops.object.shade_smooth()`
  is how to smooth (`lb.primitive` does for curved shapes).
- **Engine:** the runner always renders with Cycles (EEVEE is not used here).
- **Light power is in watts** (sun in W/m²): an area light of 1000 W at 6 m, or a sun of
  3 to 5, is a sensible key. Too dark or blown out? Change light energy or the world
  `strength` by 2x steps before touching anything else.
- `reset_scene` uses `read_factory_settings`, so keep no object or material references
  from before it.

## When it goes wrong

| Symptom                               | Likely cause and fix                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Black or near-black image             | No light or a black world: add `lb.world_color(strength>0)`, a light, or an HDRI                  |
| Subject missing or tiny               | Objects at the origin after an ops call that reset them; call `lb.frame(objects)`                 |
| `not in the cache`                    | Run the printed `gpu-blender asset fetch ...` first                                               |
| `no OPTIX device available`           | Box GPU problem: `gpu-blender status`; do not fall back to CPU silently                           |
| Noisy preview                         | Previews are 32 samples; raise `--samples` or judge composition, not noise                        |
| Fireflies (white specks) in a final   | Rough glossy-on-glossy light paths: raise roughness, or `scene.cycles.sample_clamp_indirect = 10` |
| Render far slower than expected       | Huge subdivision, 8k textures, volumetrics: preview with `--res`/`--samples` lower                |
| `ComfyUI is still busy`               | A long ComfyUI job is running; wait, or `--no-free` if VRAM is not needed                         |
| The box does not come up in 4 minutes | Stop and tell the user; do not loop on Wake-on-LAN                                                |

## Rules

- **Do not wake the box for nothing.** It suspends 30 minutes after the last job; batch
  related renders into one session, and preview locally in your head first.
- **One GPU job at a time.** A render unloads ComfyUI's models; a ComfyUI job started
  during a render shares the VRAM and may be slow or run out of memory.
- Do not run anything but `gpu-blender` on the box's Docker. The install and upgrade
  steps are in `infra/gpu/README.md` (section Blender).
- No secrets in scene scripts or file names: scripts are saved in the output folder,
  which is served at files.lilnas.io.
- More about the box, how it wakes and sleeps, and the image:
  `infra/gpu/README.md` and `docs/monitoring.md` (GPU box).
