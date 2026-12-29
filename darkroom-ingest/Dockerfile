ARG BUILD_FROM=node:26-alpine

# ─── Build stage: bundle everything into one file ────────────────────────────
FROM ${BUILD_FROM} AS builder

WORKDIR /build

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsdown.config.ts ./
COPY src ./src
RUN npm run build     # → dist/index.mjs (no runtime dependencies)

# ─── Runtime stage: node + the bundle. No node_modules, no extra packages. ───
FROM ${BUILD_FROM}

ARG BUILD_VERSION
ARG BUILD_ARCH
LABEL \
    io.hass.version="${BUILD_VERSION}" \
    io.hass.type="app" \
    io.hass.arch="${BUILD_ARCH}" \
    io.hass.name="Darkroom Ingest" \
    io.hass.description="Write-only ingest service for Darkroom originals (PUT /files/darkroom/...), stored in /share/social-archiver/darkroom"

WORKDIR /app

COPY --from=builder /build/dist ./dist

COPY --chmod=644 log.sh /log.sh
COPY --chmod=755 run.sh /run.sh

CMD ["/run.sh"]
