FROM nginx:1.31.0-alpine

ARG BUILD_VERSION
ARG BUILD_ARCH
LABEL \
    io.hass.version="${BUILD_VERSION}" \
    io.hass.type="app" \
    io.hass.arch="${BUILD_ARCH}" \
    io.hass.name="Social Archiver Web" \
    io.hass.description="Read-only nginx that serves the Social Archiver images (/share/social-archiver) to a web portal"

COPY --chmod=644 nginx.conf /etc/nginx/nginx.conf
COPY --chmod=644 log.sh /log.sh
COPY --chmod=755 run.sh /run.sh

# The upstream entrypoint (envsubst templates, default.conf tweaks) is not used:
# /run.sh checks the share and starts nginx with the fixed config above.
ENTRYPOINT []
CMD ["/run.sh"]
