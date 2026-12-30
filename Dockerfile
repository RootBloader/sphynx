# syntax=docker/dockerfile:1
# The server runs its TypeScript sources directly. Only the included extensions are bundled, in their own stage.
# No native modules (SQLite is node:sqlite), so the same file builds for linux/amd64 and linux/arm64,
# and the first two stages run once on the building machine for both.

ARG NODE_IMAGE=node:26.15.0-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS extensions
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts ./scripts
COPY sdk ./sdk
COPY src ./src
COPY extensions ./extensions
RUN npm run extensions

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE} AS system
# Keep installed packages in sync with Debian's source indexes.
# OpenSSL creates the self-signed certificate on first start.
RUN apt-get -o Acquire::Retries=3 --error-on=any update \
  && DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends upgrade \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

FROM system AS collect-sources
WORKDIR /debian-sources
RUN sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources \
  && apt-get -o Acquire::Retries=3 --error-on=any update \
  && dpkg-query -W -f='${source:Package}=${source:Version}\n' > /tmp/packages \
  && sort -u /tmp/packages > packages.txt \
  && test -s packages.txt \
  && xargs apt-get -o Acquire::Retries=3 --download-only --only-source source < packages.txt \
  && test "$(find . -name '*.dsc' | wc -l)" -eq "$(wc -l < packages.txt)" \
  && sha256sum * > /tmp/SHA256SUMS && mv /tmp/SHA256SUMS .

FROM scratch AS debian-sources
COPY --from=collect-sources /debian-sources /debian-sources

FROM system AS server
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json SPHYNX_VERSION LICENSE NOTICE ./
# The command line: docker compose exec sphynx sphynx status
COPY sphynx ./
RUN ln -s /app/sphynx /usr/local/bin/sphynx
COPY migrations ./migrations
COPY sdk/src ./sdk/src
COPY src ./src
COPY public ./public
COPY --from=extensions /app/extensions/dist ./extensions/dist
# The release workflow supplies the build number shown on the dashboard.
ARG SPHYNX_BUILD=
ENV SPHYNX_BUILD=$SPHYNX_BUILD
# "docker logs" shows colors, but a container's output isn't a terminal, so Sphynx wouldn't use them by itself.
ENV SPHYNX_DATA_DIR=/data SPHYNX_LOG_FORMAT=color
# Installed extensions and everything else that changes live in /data.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 941 8788
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "src/healthcheck.ts"]
CMD ["node", "src/main.ts", "--data-dir", "/data", "--no-open"]
