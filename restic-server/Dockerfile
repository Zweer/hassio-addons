FROM restic/restic:0.20.0 AS restic

FROM restic/rest-server:0.15.0

ARG BUILD_VERSION
ARG BUILD_ARCH
LABEL \
    io.hass.version="${BUILD_VERSION}" \
    io.hass.type="app" \
    io.hass.arch="${BUILD_ARCH}" \
    io.hass.name="Restic Server" \
    io.hass.description="Append-only restic REST server with scheduled local prune and HA status over MQTT"

# htpasswd (apache2-utils) is already in the upstream image.
RUN apk add --no-cache \
      bash \
      ca-certificates \
      curl \
      jq \
      mosquitto-clients \
      tzdata

# restic is a static binary: reuse the pinned upstream image instead of apk's.
COPY --from=restic /usr/bin/restic /usr/bin/restic

COPY --chmod=644 log.sh /log.sh
COPY --chmod=755 run.sh /run.sh
COPY --chmod=755 status.sh /status.sh

# The upstream entrypoint is not used: /run.sh builds the htpasswd file and
# starts rest-server itself.
ENTRYPOINT []
CMD ["/run.sh"]
