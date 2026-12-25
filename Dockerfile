# syntax=docker/dockerfile:1
#
# MoreHelm production image.
#
#   docker build -t morehelm:latest .
#   docker run --rm -p 8787:8787 \
#     -e DATABASE_URL='postgres://morehelm:morehelm@host:5432/morehelm' \
#     -e PUBLIC_URL='http://127.0.0.1:8787' \
#     morehelm:latest
#
# The image mirrors the repository layout under /app so the built SPA lands at
# /app/apps/web/dist, the static integration's default (`apps/server/src/app.ts`
# resolves `../../web/dist` from itself). WEB_DIST is set explicitly so the
# image keeps working even if the server's working directory changes.
#
# The server is TypeScript executed with `tsx` (the repo has no build-to-JS
# step for the API; `tsc` is type-check-only). Runtime dependencies are a
# production `npm ci`; `tsx` is installed globally at the locked version.
#
# `node-pty` has no Linux prebuild in the locked version, so both install
# stages carry a C++ toolchain; the runtime image does not.

ARG NODE_VERSION=24
# The Node base image is pinned by digest: the tag alone is mutable,
# so two builds a week apart could silently start from different images.
# Bump procedure: resolve the current digest of
# node:${NODE_VERSION}-bookworm-slim (e.g.
# `docker buildx imagetools inspect node:24-bookworm-slim`, or the
# registry's Docker-Content-Digest for the tag), set NODE_DIGEST to it,
# and rebuild.
ARG NODE_DIGEST=sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# ---------------------------------------------------------------------------
# Stage 1 — build the web SPA (apps/web/dist)
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim@${NODE_DIGEST} AS web-build

# node-pty builds from source on Linux; vite/esbuild need a normal Node env.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Manifests first so `npm ci` is cached until a dependency changes. Workspace
# manifests must exist for npm workspaces to resolve; the root postinstall
# script (fix-node-pty) must also be present before install.
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY scripts/fix-node-pty.mjs scripts/fix-node-pty.mjs
COPY scripts/stamp-service-worker.mjs scripts/stamp-service-worker.mjs
RUN npm ci

COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web

# `tsc --noEmit` + `vite build` → apps/web/dist
RUN npm run build -w apps/web

# ---------------------------------------------------------------------------
# Stage 2 — production node_modules (compiled node-pty included)
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim@${NODE_DIGEST} AS prod-deps

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY scripts/fix-node-pty.mjs scripts/fix-node-pty.mjs
# `tsx` is a devDependency, so it is installed globally in the runtime stage
# instead of dragging the rest of the dev toolchain into the image.
RUN npm ci --omit=dev

# ---------------------------------------------------------------------------
# Stage 3 — runtime
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim@${NODE_DIGEST} AS runtime

# HOST must be 0.0.0.0 inside a container: the server defaults to 127.0.0.1
# (see apps/server/src/index.ts). SHELL is set explicitly because the node
# image has no login shell env and the server falls back to /bin/zsh on POSIX.
# WEB_DIST points at the copied SPA bundle (see the static integration in
# apps/server/src/app.ts; the default is this same path, set it explicitly).
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    SHELL=/bin/bash \
    WEB_DIST=/app/apps/web/dist

# Run the TypeScript entry point exactly like `npm start -w apps/server` does,
# with the version pinned by package-lock.json (tsx@4.23.15).
# npm goes afterwards: nothing here runs it, and the packages bundled inside it
# are the image's main source of known vulnerabilities.
RUN npm install --global --no-fund --no-audit tsx@4.23.15 \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm

WORKDIR /app
# Non-root runtime user (uid 1000, provided by the official image). /app and the
# embedded-database directory must be writable; declaring the directory in the
# image also gives a fresh named volume the correct ownership.
RUN mkdir -p /var/lib/morehelm && chown -R node:node /app /var/lib/morehelm

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node LICENSE TERMS.md DISCLAIMER.md ./
COPY --chown=node:node tsconfig.base.json ./
COPY --chown=node:node packages/shared/package.json packages/shared/package.json
COPY --chown=node:node packages/shared/src packages/shared/src
COPY --chown=node:node apps/server/package.json apps/server/package.json
COPY --chown=node:node apps/server/tsconfig.json apps/server/tsconfig.json
COPY --chown=node:node apps/server/src apps/server/src
COPY --chown=node:node apps/web/package.json apps/web/package.json
# The node installers and their service templates, served by the hub itself
# (/install.sh, /install.ps1, /install/*.template in apps/server/src/app.ts).
# Without them the Devices pairing wizard's one-liner 404s, and even with the
# script a bare machine couldn't finish: node mode clones no source, so the
# launchd/systemd templates have to come from the hub it was told about. The
# image omitted scripts/ once and Docker is the primary deployment, which
# made that the common case rather than an edge one. The test in
# apps/server/test/docker-runtime-assets.test.ts now derives every path the
# server reads from the repo layout and fails when this stage doesn't ship it.
COPY --chown=node:node scripts/install scripts/install
# Static SPA bundle; the server's static integration serves this directory.
COPY --from=web-build --chown=node:node /app/apps/web/dist apps/web/dist

USER node

EXPOSE 8787

# Liveness probe against the built-in GET /health (no curl/wget in slim).
# Protocol-aware: with built-in TLS on (TLS_ENABLED or both TLS files set)
# it speaks HTTPS to loopback with verification disabled - a local liveness
# check only; clients still verify the certificate.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const tlsOn=v=>v==='1'||v==='true';const tls=tlsOn(process.env.TLS_ENABLED)||Boolean(process.env.TLS_CERT_FILE&&process.env.TLS_KEY_FILE);const lib=require(tls?'https':'http');lib.get({host:'127.0.0.1',port:process.env.PORT||8787,path:'/health',rejectUnauthorized:false},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

# Run from /app: the local terminal's cwd and the static bundle path are both
# resolved relative to the working directory.
CMD ["tsx", "apps/server/src/index.ts"]
