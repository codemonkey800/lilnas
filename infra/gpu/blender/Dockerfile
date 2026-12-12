# Headless Blender for lilnas-gpu: built and run ON THE BOX, one container per
# render (`gpu-blender render`), never a long-running service. Blender is the
# official 5.2 LTS tarball (supported to July 2028); there is no maintained
# official image. See infra/gpu/README.md, Blender.
#
#   docker build -t lilnas-gpu-blender:5.2.5 /opt/lilnas-gpu/blender/build
#
# Cycles/OptiX needs the NVIDIA container toolkit's *graphics* library group
# (libnvoptix, libnvidia-rtcore); plain `compute` gives OPTIX_ERROR_UNKNOWN. The
# run side sets NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics.

ARG BLENDER_VERSION=5.2.5
ARG BLENDER_SHA256=6a93f1316ea794dec3027129fbc05f48b368184be25a8f993dd0301a6020a204

FROM debian:13-slim AS fetch
ARG BLENDER_VERSION
ARG BLENDER_SHA256
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /blender.tar.xz \
      "https://download.blender.org/release/Blender${BLENDER_VERSION%.*}/blender-${BLENDER_VERSION}-linux-x64.tar.xz" \
 && echo "${BLENDER_SHA256}  /blender.tar.xz" | sha256sum -c - \
 && mkdir /opt/blender \
 && tar -xJf /blender.tar.xz -C /opt/blender --strip-components=1

FROM debian:13-slim
ARG BLENDER_VERSION
# The libraries Blender links even when it never opens a window. python3 is
# only for the stdlib-only fetcher and post-processing, not for Blender (which
# brings its own).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg python3 ca-certificates fonts-dejavu-core \
      libgl1 libegl1 libxi6 libxxf86vm1 libxfixes3 libxrender1 libxkbcommon0 \
      libsm6 libgomp1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=fetch /opt/blender /opt/blender
RUN ln -s /opt/blender/blender /usr/local/bin/blender \
 && useradd --uid 1000 --no-create-home --home-dir /cache blender

# The toolkit injects the driver libraries; this says which groups to inject.
# uid 1000 is the box's jeremy, which the container runs as (it only gives
# Blender a user name). The kernel and OptiX caches live in the mounted /cache.
ENV NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics \
    PYTHONPATH=/opt/lilnas \
    LILNAS_BLENDER_VERSION=${BLENDER_VERSION} \
    HOME=/cache \
    XDG_CACHE_HOME=/cache/.cache \
    OPTIX_CACHE_PATH=/cache/optix \
    CUDA_CACHE_PATH=/cache/cuda

# Kept last: editing the helpers rebuilds only these layers.
COPY lilnas_bpy /opt/lilnas/lilnas_bpy
COPY lilnas_assets.py runner.py post.py /opt/lilnas/
COPY run-job.sh /usr/local/bin/lilnas-job
COPY fetch.py /usr/local/bin/lilnas-fetch
RUN chmod 755 /usr/local/bin/lilnas-job /usr/local/bin/lilnas-fetch

WORKDIR /job
CMD ["lilnas-job"]
