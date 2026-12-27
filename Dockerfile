ARG BIRDBOX_VERSION=0.40.0-alpha.2

# Both controller images share the compiled JS/CSS and all cross-compiled
# Agents. Keep bgpq4 and the production dependencies on the target platform.
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS web-build

WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
ARG BIRDBOX_VERSION
RUN test "$BIRDBOX_VERSION" = "$(node -p 'require("./package.json").version')"
COPY tsconfig.base.json ./
COPY tsconfig.server.json ./
COPY apps ./apps
COPY packages ./packages
COPY public ./public
COPY src ./src
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.26-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS agent-build
ARG BIRDBOX_VERSION
WORKDIR /src/agent
COPY agent/go.mod ./
COPY agent/*.go ./
COPY agent/testdata/bird_operations.json ./testdata/
RUN set -eux; go vet ./...; go test ./...; mkdir -p /out; \
    build() { target="$1"; shift; env GOOS=linux CGO_ENABLED=0 "$@" go build -buildvcs=false -trimpath -ldflags="-s -w -X main.version=${BIRDBOX_VERSION} -X main.buildArch=$target" -o "/out/birdbox-agent-$target" .; }; \
    build amd64 GOARCH=amd64; build arm64 GOARCH=arm64; build arm GOARCH=arm GOARM=7; build armv6 GOARCH=arm GOARM=6; build armv5 GOARCH=arm GOARM=5; \
    build mips GOARCH=mips GOMIPS=softfloat; build mipsle GOARCH=mipsle GOMIPS=softfloat; build mips64 GOARCH=mips64 GOMIPS64=softfloat; build mips64le GOARCH=mips64le GOMIPS64=softfloat; build riscv64 GOARCH=riscv64

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS bgpq4-build

ARG BGPQ4_VERSION=1.12
ARG BGPQ4_COMMIT=95d3a4c12b18dce45a1fbb62a2327ed302a8f046
RUN apk add --no-cache autoconf automake build-base git libtool \
    && git clone --quiet --depth 1 --branch "${BGPQ4_VERSION}" https://github.com/bgp/bgpq4.git /src/bgpq4 \
    && test "$(git -C /src/bgpq4 rev-parse HEAD)" = "${BGPQ4_COMMIT}" \
    && cd /src/bgpq4 \
    && ./bootstrap \
    && ./configure \
    && make -j"$(getconf _NPROCESSORS_ONLN)" \
    && strip bgpq4

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

ARG BIRDBOX_VERSION
ARG VCS_REF=unknown
ARG BUILD_DATE=unknown

LABEL org.opencontainers.image.title="Birdbox" \
      org.opencontainers.image.description="BIRD 2 routing and policy controller" \
      org.opencontainers.image.version="${BIRDBOX_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.source="https://github.com/pmman289/birdbox"

ENV NODE_ENV=production \
    BIRDBOX_HOST=0.0.0.0 \
    BIRDBOX_PORT=3000 \
    BIRDBOX_DATA_DIR=/var/lib/birdbox \
    BIRDBOX_DB_HOST=db \
    BIRDBOX_DB_PORT=3306 \
    BIRDBOX_DB_NAME=birdbox \
    BIRDBOX_DB_USER=birdbox

RUN apk add --no-cache ca-certificates openssh-client tini \
    && addgroup -S -g 10001 birdbox \
    && adduser -S -D -H -u 10001 -G birdbox -h /var/lib/birdbox -s /sbin/nologin birdbox \
    && install -d -o birdbox -g birdbox -m 0750 /var/lib/birdbox

WORKDIR /app
COPY --from=bgpq4-build /src/bgpq4/bgpq4 /usr/local/bin/bgpq4
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=web-build /app/dist ./dist
COPY --from=web-build /app/public ./public
# Keep architecture-specific binaries under the directory used by the
# controller's production default: /usr/local/lib/birdbox-agent/<binary>.
COPY --from=agent-build /out /usr/local/lib/birdbox-agent/
COPY README.md ./README.md

# Application code stays root-owned. Only the data volume is writable.
USER birdbox
VOLUME ["/var/lib/birdbox"]
EXPOSE 3000
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.BIRDBOX_PORT + '/api/ready', { signal: AbortSignal.timeout(4000) }).then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/src/server.js"]
