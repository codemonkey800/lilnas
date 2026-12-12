"""The Poly Haven asset cache: layout, lookup and download.

Standard library only, so it runs both under Blender's Python (lilnas_bpy
looks assets up with `find`) and under the container's system python3 (the
fetcher installs them with `install`).

Layout, under ASSET_ROOT (/assets in the container):

    <kind>/<slug>/<res>/manifest.json      kind: hdri | texture | model
    <kind>/<slug>/<res>/<files...>

manifest.json is {"kind", "slug", "res", "roles": {role: relative path}} and
is written last; its presence means the asset is complete. Roles by kind:

    hdri      hdri
    texture   diff, nor_gl, arm, rough, disp (whichever the asset has)
    model     blend (the .blend; its textures sit beside it)
"""

import hashlib
import json
import os
import shutil
import urllib.request

ASSET_ROOT = os.environ.get("LILNAS_ASSETS", "/assets")
USER_AGENT = "lilnas-gpu-blender/1.0"
KINDS = ("hdri", "texture", "model")


class FetchError(Exception):
    pass


def asset_dir(kind, slug, res, root=None):
    return os.path.join(root or ASSET_ROOT, kind, slug, res)


def find(kind, slug, res, root=None):
    """Returns {role: absolute path} for a cached asset, or raises."""
    directory = asset_dir(kind, slug, res, root)
    manifest = os.path.join(directory, "manifest.json")
    if not os.path.isfile(manifest):
        raise FileNotFoundError(
            f"Poly Haven {kind} '{slug}' at {res} is not in the cache. Fetch it "
            f"first, from lilnas: gpu-blender asset fetch {kind} {slug} --res {res}"
        )
    with open(manifest) as f:
        roles = json.load(f)["roles"]
    return {role: os.path.join(directory, rel) for role, rel in roles.items()}


def cached(root=None):
    """Lists cached assets as (kind, slug, res) tuples."""
    root = root or ASSET_ROOT
    found = []
    for kind in KINDS:
        base = os.path.join(root, kind)
        if not os.path.isdir(base):
            continue
        for slug in sorted(os.listdir(base)):
            for res in sorted(os.listdir(os.path.join(base, slug))):
                if os.path.isfile(os.path.join(base, slug, res, "manifest.json")):
                    found.append((kind, slug, res))
    return found


def _md5(path):
    digest = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _download(url, dest, size, md5, log):
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    part = dest + ".part"
    with urllib.request.urlopen(request, timeout=60) as res, open(part, "wb") as out:
        shutil.copyfileobj(res, out, 1 << 20)
    got = os.path.getsize(part)
    if size and got != size:
        os.remove(part)
        raise FetchError(f"{url}: got {got} bytes, expected {size}")
    if md5 and _md5(part) != md5:
        os.remove(part)
        raise FetchError(f"{url}: md5 mismatch")
    os.replace(part, dest)
    log(
        f"  {os.path.relpath(dest, os.path.dirname(os.path.dirname(dest)))} ({os.path.getsize(dest)} bytes)"
    )


def install(plan, root=None, log=print):
    """Downloads a plan's files and writes the manifest. Skips complete files."""
    kind, slug, res = plan["kind"], plan["slug"], plan["res"]
    if kind not in KINDS:
        raise FetchError(f"unknown kind '{kind}'")
    directory = asset_dir(kind, slug, res, root)
    for entry in plan["files"]:
        dest = os.path.normpath(os.path.join(directory, entry["path"]))
        if not dest.startswith(directory + os.sep):
            raise FetchError(
                f"refusing path outside the asset directory: {entry['path']}"
            )
        if os.path.isfile(dest) and os.path.getsize(dest) == entry.get("size", -1):
            continue
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        _download(entry["url"], dest, entry.get("size"), entry.get("md5"), log)
    manifest = {"kind": kind, "slug": slug, "res": res, "roles": plan["roles"]}
    tmp = os.path.join(directory, "manifest.json.part")
    with open(tmp, "w") as f:
        json.dump(manifest, f, indent=2)
    os.replace(tmp, os.path.join(directory, "manifest.json"))
    log(f"cached {kind} {slug} {res}")
