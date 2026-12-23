# Node.js comes from the official image instead of nvm: per-arch, pinned and
# reproducible, with no network fetch at build time. Dependabot bumps both
# FROM lines (docker ecosystem on /kirocrew).
FROM node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS node

FROM ghcr.io/kirodotdev/kirocrew:0.16.1@sha256:a7c5bc8472bb7bffb5e83c39094a5e4863482d9aed706bbb67fdc11d847e3bbc

# Labels required by Home Assistant Supervisor
ARG BUILD_VERSION
ARG BUILD_ARCH
LABEL \
    io.hass.version="${BUILD_VERSION}" \
    io.hass.type="addon" \
    io.hass.arch="${BUILD_ARCH}" \
    io.hass.name="Kiro Crew" \
    io.hass.description="Persistent AI development workspace"

# run.sh starts as root only to fix /data ownership, then drops to kirocrew.
USER root
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# The upstream image is Amazon Linux 2023 (dnf), not Debian. gh comes from the
# GitHub CLI rpm repository (not in the Amazon Linux repos); vim-minimal
# provides /usr/bin/vi; libatomic is needed by the Node.js binary.
RUN curl -fsSL https://cli.github.com/packages/rpm/gh-cli.repo -o /etc/yum.repos.d/gh-cli.repo \
    && dnf install -y --setopt=install_weak_deps=False \
       gh \
       vim-minimal \
       libatomic \
    && dnf clean all \
    && rm -rf /var/cache/dnf \
    && gh --version && vi --version | head -1

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version && npm --version

# One HOME for everybody: the gateway, `docker exec` shells and the helpers
# all resolve ~/.kiro (Crew data) and ~/.local/share/kiro-cli (login) under
# /data, so a login survives container recreation and lands in backups.
ENV HOME=/data/home \
    KIROCREW_ALLOW_UNSANDBOXED=1
RUN usermod -d /data/home kirocrew

COPY --chmod=644 log.sh /log.sh
COPY --chmod=755 run.sh /run.sh
COPY --chmod=755 rootfs/usr/local/bin/ /usr/local/bin/
COPY --chmod=644 apply_options.py /usr/local/lib/kirocrew-addon/apply_options.py

ENTRYPOINT []
CMD ["/run.sh"]
