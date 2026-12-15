# Multi-arch Electron-free Mnevie Brain Headless Daemon (linux/amd64, linux/arm64)
# Build from monorepo root:
#   docker buildx build --platform linux/amd64,linux/arm64 -f deploy/headless/Dockerfile -t ghcr.io/mnevie/mnevie-brain-headless:0.3.0 .

FROM node:22-bookworm-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@11.25.0 --activate

WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY vendor ./vendor
COPY packages ./packages
COPY apps/desktop/package.json apps/desktop/tsconfig.json apps/desktop/tsconfig.build.json apps/desktop/tsconfig.ui.json apps/desktop/connectors.config.json ./apps/desktop/
COPY apps/desktop/src ./apps/desktop/src
COPY apps/desktop/build ./apps/desktop/build
COPY apps/desktop/scripts ./apps/desktop/scripts

RUN pnpm install --frozen-lockfile --ignore-scripts \
  && pnpm --filter better-sqlite3-multiple-ciphers rebuild || (cd /src && npm_config_build_from_source=true pnpm rebuild better-sqlite3-multiple-ciphers) \
  && pnpm run build

# Strip Electron and dev artifacts so the runtime image has ZERO Electron footprint.
RUN pnpm --filter @mnevie/messaging-connector --prod deploy /opt/mnevie-headless \
  && rm -rf /opt/mnevie-headless/node_modules/electron \
            /opt/mnevie-headless/node_modules/electron-updater \
            /opt/mnevie-headless/node_modules/electron-builder \
            /opt/mnevie-headless/node_modules/.pnpm/electron*

FROM node:22-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    tini \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10001 mnevie \
  && useradd --uid 10001 --gid 10001 --home-dir /var/lib/mnevie-brain --shell /usr/sbin/nologin mnevie \
  && mkdir -p /var/lib/mnevie-brain /run/secrets \
  && chown -R 10001:10001 /var/lib/mnevie-brain

WORKDIR /opt/mnevie-headless
COPY --from=builder --chown=10001:10001 /opt/mnevie-headless /opt/mnevie-headless

ENV NODE_ENV=production
ENV MNEVIE_DATA_DIR=/var/lib/mnevie-brain
ENV MNEVIE_HOST_KIND=headless
ENV MNEVIE_RUNTIME_MODE=family
ENV MNEVIE_KEYFILE_PATH=/run/secrets/mnevie-master.key

VOLUME ["/var/lib/mnevie-brain"]

USER 10001:10001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "/opt/mnevie-headless/dist/daemon/entry.js", "--version"]

ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/mnevie-headless/dist/daemon/entry.js"]
CMD ["--data-dir", "/var/lib/mnevie-brain", "--host-kind", "headless", "--runtime-mode", "family", "--key-provider", "docker_keyfile"]
