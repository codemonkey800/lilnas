"""Cycles device and denoiser setup (OptiX on the 4090, CPU for local tests)."""

import bpy

from .scene import log


def _prefs():
    return bpy.context.preferences.addons["cycles"].preferences


def _devices(prefs):
    for refresh in ("refresh_devices", "get_devices"):
        if hasattr(prefs, refresh):
            getattr(prefs, refresh)()
            break
    return list(prefs.devices)


def configure_device(scene, request="auto"):
    """Points Cycles at OptiX (then CUDA, then CPU for 'auto'). Returns the
    device type used. An explicit request that cannot be met raises, so a
    broken GPU setup is never hidden behind a slow CPU render."""
    request = (request or "auto").upper()
    if request == "CPU":
        scene.cycles.device = "CPU"
        log("device CPU (requested)")
        return "CPU"
    prefs = _prefs()
    wanted = ("OPTIX", "CUDA") if request == "AUTO" else (request,)
    for kind in wanted:
        try:
            prefs.compute_device_type = kind
        except TypeError:
            continue
        gpus = [d for d in _devices(prefs) if d.type == kind]
        if not gpus:
            continue
        for device in prefs.devices:
            device.use = device.type == kind
        scene.cycles.device = "GPU"
        log(f"device {kind} " + ", ".join(d.name for d in gpus))
        return kind
    if request != "AUTO":
        found = sorted({d.type for d in _devices(prefs)})
        raise RuntimeError(
            f"no {request} device available to Blender (device types seen: "
            f"{found}). For OptiX the container needs "
            "NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics"
        )
    scene.cycles.device = "CPU"
    log("WARNING: no GPU device available to Blender, rendering on the CPU")
    return "CPU"


def apply_quality(scene, job, device):
    """Samples, denoising and resolution for the job's mode and overrides."""
    cycles = scene.cycles
    preview = job.get("mode") == "preview"
    wanted = job.get("scene_samples") or {}
    default = 32 if preview else 256
    cycles.samples = int(
        job.get("samples") or wanted.get("preview" if preview else "final") or default
    )
    cycles.use_adaptive_sampling = True
    cycles.adaptive_threshold = 0.05 if preview else 0.01
    cycles.use_denoising = True
    cycles.denoiser = "OPTIX" if device == "OPTIX" else "OPENIMAGEDENOISE"
    if hasattr(cycles, "denoising_use_gpu"):
        cycles.denoising_use_gpu = device != "CPU"
    render = scene.render
    if job.get("res"):
        render.resolution_x, render.resolution_y = job["res"]
    render.resolution_percentage = 50 if preview else 100
    log(
        f"quality {job.get('mode')}: {cycles.samples} samples, "
        f"{render.resolution_x}x{render.resolution_y} at "
        f"{render.resolution_percentage}%, denoiser {cycles.denoiser}"
    )
