---
name: comfyui
description: >
  Generate images and videos on the lilnas-gpu box (RTX 4090) with ComfyUI,
  driven from lilnas through the `gpu-comfy` CLI. Use when the user asks for a
  generated image, a video clip, an illustration, a texture or concept art, or
  asks to run a ComfyUI workflow. Covers waking the box, the workflow templates
  (SDXL, Flux.1 dev, Qwen-Image, Wan 2.2 video), where the outputs land and how
  to look at them.
allowed-tools:
  - Read
  - Bash
---

# ComfyUI on lilnas-gpu

`lilnas-gpu` (192.168.1.97) is a GPU box with an RTX 4090 (24 GB) that sleeps
when idle. ComfyUI runs there in a container. You drive it from lilnas with
`gpu-comfy`; the user can open the same instance at https://comfy.lilnas.io
(behind lilnas-auth), which wakes the box on demand.

```bash
gpu-comfy templates                      # what can be generated
gpu-comfy templates flux-dev             # one template's parameters and defaults
gpu-comfy run flux-dev --set prompt="..."
```

If `gpu-comfy` is not on `PATH`, call it by path:
`node /home/jeremy/lilnas/scripts/gpu/gpu-comfy.mjs`.

## What `gpu-comfy run` does

1. Wakes the box with Wake-on-LAN if it sleeps (30-90 s, only on the first call).
2. Takes a job lock on the box so it cannot suspend mid-job, and releases it when
   it finishes or is killed.
3. Queues the template as an API-format prompt, polls until it finishes and prints
   a heartbeat on stderr every 15 s.
4. Downloads the outputs to `/storage/files/gpu/comfy/<YYYY-MM-DD>/` and prints
   each local path on stdout (the files.lilnas.io link goes to stderr).

Exit status is 0 when it finished, 1 on any failure (ComfyUI's error message is
printed). Run long jobs with `run_in_background` and keep the default `--timeout`
(3600 s) unless the job is known to be shorter.

## Choosing a template

| Template        | Makes                | Use it for                                                 | Measured on the 4090 |
| --------------- | -------------------- | ---------------------------------------------------------- | -------------------- |
| `sdxl`          | image, 1024x1024     | Quick drafts and style exploration                         | ~6 s (20 steps)      |
| `flux-dev`      | image, 1024x1024     | Best general quality, prompt following, photoreal          | ~15 s (20 steps)     |
| `qwen-image`    | image, 1328x1328     | Long prompts, text and signage that must be legible        | ~50 s (20 steps)     |
| `wan22-5b`      | video, 1280x704, 5 s | Fast text-to-video                                         | ~55 s for 49 frames  |
| `wan22-14b-t2v` | video, 832x480, 5 s  | Better motion than 5B, text-to-video                       | ~45 s (81 frames)    |
| `wan22-14b-i2v` | video, 832x480, 5 s  | Animate an existing image (`--set image=/path/to/img.png`) | ~40 s (640x640)      |

Times are end to end as measured on 2026-12-11 with the default size, and
swapping to a different model than the last job adds some loading time. Longer
clips (`length`) and larger sizes cost more. The 14B templates use the 4-step
LightX2V LoRAs, which is why they are this fast.

Parameters are `--set key=value`, repeatable. Every template has `prompt`; image
templates also take `negative`, `width`, `height`, `steps`, `cfg` (`guidance` for
Flux), `seed` and `prefix`; video templates take `length` (frames, 4n+1), `fps`,
`seed` and `prefix`. A random `seed` is chosen when you leave it out and is
printed, so any result can be reproduced. `--set prompt=@file.txt` reads a long
prompt from a file. `--dry-run` prints the workflow it would queue without
waking anything.

```bash
gpu-comfy run flux-dev --set prompt="a lighthouse at dusk, long exposure" --set width=1344 --set height=768
gpu-comfy run wan22-14b-i2v --set image=/storage/files/gpu/comfy/2026-12-11/x.png --set prompt="the camera slowly pushes in"
```

One GPU, one job at a time: ComfyUI queues the rest. Models are loaded on demand
and swapped out when the next template needs the VRAM; `gpu-comfy free` unloads
everything. Do not queue a video and an image template together and expect both
to be quick.

## Looking at the result

- **Images:** `Read` the printed PNG path. Check composition, anatomy, text and
  artifacts, then iterate: change the prompt, keep the `seed` to compare, or move
  to a stronger template.
- **Videos:** `Read` cannot play an mp4. Pull frames and read those, for example
  `ffmpeg -i out.mp4 -vf "fps=2,scale=640:-1" /tmp/frames-%02d.png`, or use the
  `watch` skill for a video file. Delete temporary frames afterwards.
- **For the user:** the same files are served, behind lilnas-auth, at
  `https://files.lilnas.io/gpu/comfy/<date>/<file>`. Give that link.

Output files from the web UI at comfy.lilnas.io are copied to the same directory
by the waker service within about 20 s, so the user's own generations show up
there too.

## Other commands

| Command                           | Does                                                            |
| --------------------------------- | --------------------------------------------------------------- |
| `gpu-comfy status`                | Box up or asleep, ComfyUI answering, queue length, VRAM used    |
| `gpu-comfy wake`                  | Wake the box and wait for ComfyUI                               |
| `gpu-comfy models`                | Model files ComfyUI can see, by folder                          |
| `gpu-comfy queue <workflow.json>` | Run a raw API-format workflow (export with "Save (API Format)") |
| `gpu-comfy free`                  | Unload models and free VRAM                                     |

Add a template by dropping a JSON file into `scripts/gpu/comfy-templates/`:
`{ name, description, params, workflow }`, where `workflow` is an API-format graph
and `"{{key}}"` strings are filled from `params` (a value that is exactly
`"{{key}}"` keeps its type). Parameter types are `string`, `int`, `float`, `seed`
and `image`.

## Rules

- **Do not wake the box for nothing.** It suspends itself 30 minutes after the
  last job, but every wake costs a minute and the user's power. Batch related
  generations into one session.
- **No custom nodes.** ComfyUI-Manager runs at `security_level=normal` on purpose;
  custom nodes have carried malware. If a workflow needs one, ask the user.
- **No secrets in prompts or filenames.** The prompt is stored in the output
  image's metadata and in ComfyUI's history.
- **Do not open :8188 to anything but lilnas.** It has no login; a firewall rule on
  the box limits it to 192.168.1.117 (`infra/gpu/README.md`).
- If the box does not come up in 4 minutes, stop and tell the user. Do not loop
  on WoL.
- More about the box, its wake and sleep rules and how this is installed:
  `infra/gpu/README.md` (section ComfyUI) and `docs/monitoring.md` (GPU box).
