# syntax=docker/dockerfile:1

# a11yhawk container image.
#
# Base is the official Playwright image whose tag is pinned to the exact
# `playwright` dependency version (1.65.0): it bakes in a matching Chromium plus
# every system library the browser and Lighthouse need. Building on anything
# else means fighting missing shared libraries. The digest pins the multi-arch
# index the tag pointed to, so a re-pushed tag cannot change the build; bump both
# together (`docker buildx imagetools inspect <image>:<tag>` prints the digest).
#
# Node.js comes from the official node image, not from the Playwright image.
# The Playwright image installs Node from NodeSource (26.13.0 in v1.65.0), which
# has CVE-2026-143945. The base stage removes that Node and copies in Node.js 24
# LTS, the version CI tests. The node image is pinned by version and by digest;
# bump NODE_VERSION and the digest together. The base stage checks the version
# and fails the build on a mismatch.
#
# Multi-stage: the build stage compiles TypeScript to dist/ with the full
# dependency tree; the runtime stage carries only production dependencies and
# the compiled output, and runs as the image's non-root pwuser with the
# Chromium sandbox left enabled.
#
# The sandbox needs user namespaces, and Docker's default seccomp profile blocks
# them, so Chromium stops with "No usable sandbox!". Run the image with
# `--security-opt seccomp=docker/seccomp-chromium.json`. That profile is
# Docker's default plus user, PID and network namespaces. Keep Docker's default
# AppArmor profile. On Ubuntu hosts, `apparmor=unconfined` blocks the namespaces
# again. A11YHAWK_DISABLE_SANDBOX=true turns the sandbox off instead.

ARG NODE_VERSION=24.24.0

# ---- nodejs stage -----------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS nodejs

# ---- base stage -------------------------------------------------------------
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:6e3fb709361521eb27161606e6da6d2674e5e89fa16516cb37d6fdd91372273d AS base
ARG NODE_VERSION

# Remove the base image's NodeSource Node (with its bundled npm and the global
# yarn the image adds), then put the pinned Node and npm on PATH. Nothing in
# the image may keep the old binary reachable.
RUN dpkg --purge nodejs \
  && rm -rf /usr/lib/node_modules /usr/bin/yarn /usr/bin/yarnpkg /etc/apt/sources.list.d/nodesource.list
COPY --from=nodejs /usr/local/bin/node /usr/local/bin/node
COPY --from=nodejs /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && test ! -e /usr/bin/node \
  && test "$(node --version)" = "v${NODE_VERSION}" \
  && npm --version

# ---- build stage ------------------------------------------------------------
FROM base AS build

WORKDIR /app

# Install with the lockfile first so this layer caches across source-only edits.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---- runtime stage ----------------------------------------------------------
FROM base AS runtime

ENV NODE_ENV=production
# Default listen port; overridable at runtime. Kept in sync with EXPOSE below.
ENV A11YHAWK_PORT=4000

WORKDIR /app

# Production dependencies only. Browsers are already present in the base image,
# and the `playwright` npm package does not download browsers on install, so no
# network browser fetch happens here.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

# Own the app dir as the unprivileged user baked into the Playwright image, then
# drop to it. Running as non-root keeps the Chromium sandbox usable.
RUN chown -R pwuser:pwuser /app
USER pwuser

EXPOSE 4000

# Liveness via the always-open /healthz endpoint (no auth token required there).
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.A11YHAWK_PORT||4000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# `serve` is the default; `docker run <image> https://example.com` runs a
# one-shot scan instead by overriding the command.
ENTRYPOINT ["node", "dist/cli/main.js"]
CMD ["serve"]
