#!/usr/bin/env python3
"""lilnas-fetch: downloads one Poly Haven asset into the cache (/assets).

Runs in the container with network access (renders run without it). It does
no API work: `gpu-blender asset fetch` plans the download on lilnas (which
files, which sizes) and sends the plan as JSON on stdin:

    {"kind": "hdri", "slug": "...", "res": "2k",
     "files": [{"path": "x_2k.hdr", "url": "https://dl.polyhaven.org/...",
                "size": 123, "md5": "..."}],
     "roles": {"hdri": "x_2k.hdr"}}

Files land in /assets/<kind>/<slug>/<res>/, are verified against their md5 and
renamed into place only when complete, and a manifest.json (the roles) is
written last, so a partial download is never mistaken for a cached asset.
"""

import json
import sys

import lilnas_assets


def main() -> int:
    plan = json.load(sys.stdin)
    try:
        lilnas_assets.install(plan, root=lilnas_assets.ASSET_ROOT, log=print)
    except lilnas_assets.FetchError as err:
        print(f"lilnas-fetch: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
