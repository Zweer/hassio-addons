ARG BUILD_FROM=node:26-alpine

# ─── Build stage: install deps + bundle everything into one file ─────────────
FROM ${BUILD_FROM} AS builder

WORKDIR /build

COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

COPY tsconfig.json tsdown.config.ts ./
COPY src ./src
RUN npm run build     # → dist/index.mjs (all deps inlined, minified, except sharp)

# sharp is a native module (prebuilt binary, linux-arm64-musl on a Pi) and cannot
# be bundled. Install it alone, with the version pinned in package.json, on the
# architecture this stage runs on (the target one, built with buildx/QEMU).
RUN SHARP_VERSION="$(node -p "require('./package.json').dependencies.sharp")" \
    && npm install --prefix /sharp --omit=dev --no-audit --no-fund "sharp@${SHARP_VERSION}"

# ─── Runtime stage: node + the bundle + sharp (the only node_modules). ───────
FROM ${BUILD_FROM}

ARG BUILD_VERSION
ARG BUILD_ARCH
LABEL \
    io.hass.version="${BUILD_VERSION}" \
    io.hass.type="app" \
    io.hass.arch="${BUILD_ARCH}" \
    io.hass.name="Social Archiver" \
    io.hass.description="Archives public Instagram profiles (full history), Pinterest searches and Shopify product images to /share"

# Alpine uses apk. jq → parse options.json in run.sh; ca-certificates → HTTPS.
# bash → run.sh uses bash-isms; Alpine ships only ash by default.
RUN apk add --no-cache \
      bash \
      jq \
      ca-certificates

WORKDIR /app

# Ship the pre-built bundle and sharp, the one dependency kept out of it.
COPY --from=builder /build/dist ./dist
COPY --from=builder /sharp/node_modules ./node_modules

COPY --chmod=755 run.sh /run.sh

CMD ["/run.sh"]
