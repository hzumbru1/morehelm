# syntax=docker/dockerfile:1
#
# MoreHelm sandboxed parametric CAD runner (build123d + STEP/STL/3MF -> GLB).
#
# Multi-arch (linux/amd64, linux/arm64) clean-room Apache-2.0 image designed to
# run strictly offline and locked down:
#   docker run --rm --network=none --cap-drop=ALL \
#     --security-opt=no-new-privileges --read-only \
#     --tmpfs /tmp:rw,noexec,nosuid,size=256m \
#     --pids-limit 64 --memory 2g --cpus 2 --user 1000:1000 \
#     -v /host/workdir:/work:rw \
#     ghcr.io/hzumbru1/morehelm-cad-runner:latest build

FROM python:3.12-slim-bookworm

# Keep runtime compatible with --read-only rootfs and --pids-limit 64.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    MPLCONFIGDIR=/tmp/.matplotlib \
    OMP_NUM_THREADS=2 \
    OPENBLAS_NUM_THREADS=2 \
    MKL_NUM_THREADS=2 \
    NUMEXPR_NUM_THREADS=2

# OpenCASCADE (cadquery-ocp / build123d) native runtime shared libraries for
# both amd64 and arm64 Debian bookworm.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libegl1 \
      libexpat1 \
      libfontconfig1 \
      libfreetype6 \
      libgl1 \
      libglib2.0-0 \
      libglu1-mesa \
      libglx-mesa0 \
      libgomp1 \
      libsm6 \
      libx11-6 \
      libxext6 \
      libxrender1 \
 && rm -rf /var/lib/apt/lists/*

# Install parametric CAD & mesh conversion libraries.
RUN pip install --no-cache-dir --upgrade pip \
 && pip install --no-cache-dir \
      build123d \
      trimesh \
      numpy \
      lxml \
      networkx

# Non-root UID/GID 1000 runtime user and fixed directories.
RUN groupadd --gid 1000 caduser \
 && useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin caduser \
 && mkdir -p /app /work \
 && chown -R caduser:caduser /app /work

COPY --chown=caduser:caduser runner.py /app/runner.py
RUN chmod 0555 /app/runner.py

WORKDIR /work
USER 1000:1000

# Runs one job and exits, so there is nothing to probe.
HEALTHCHECK NONE

ENTRYPOINT ["python3", "/app/runner.py"]
