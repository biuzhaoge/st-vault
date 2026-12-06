ARG NODE_IMAGE=node:24.22.3-bookworm-slim
FROM ${NODE_IMAGE} AS node-runtime

FROM node-runtime AS docs-check
WORKDIR /work
COPY . .
RUN --network=none npm run check:docs

FROM node-runtime AS build
WORKDIR /work
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/ui/package.json apps/ui/
COPY packages/api-schema/package.json packages/api-schema/
RUN npm ci --no-audit --no-fund
COPY . .
ARG STV_BUILD_VERSION=
RUN STV_BUILD_VERSION="$STV_BUILD_VERSION" node scripts/build-release.mjs --no-workspace-links

# Copy the pinned PostgreSQL distribution without inheriting its anonymous
# volume, root entrypoint or unused LLVM JIT runtime.
FROM postgres:18-bookworm@sha256:ece55f7868da684e400f82f1030a050718adbdd65c23aa500c486f6e2950dc0f AS postgres-assets
RUN mkdir -p /out/usr/lib/postgresql /out/usr/share/postgresql /out/usr/share/doc \
    && cp -a /usr/lib/postgresql/18 /out/usr/lib/postgresql/ \
    && rm -rf /out/usr/lib/postgresql/18/lib/bitcode /out/usr/lib/postgresql/18/lib/llvmjit.so /out/usr/lib/postgresql/18/lib/llvmjit_types.bc \
    && cp -a /usr/share/postgresql/18 /out/usr/share/postgresql/ \
    && cp -L /usr/share/postgresql/18/postgresql.conf.sample /out/usr/share/postgresql/postgresql.conf.sample \
    && cp -a /usr/share/zoneinfo /out/usr/share/ \
    && find /usr/lib -maxdepth 3 -name 'libpq.so.5*' -exec cp -a --parents '{}' /out/ ';' \
    && cp -a /usr/share/doc/postgresql-18 /usr/share/doc/postgresql-client-18 /out/usr/share/doc/ \
    && find /usr/share/doc -name copyright -type f -exec cp --parents '{}' /out/ ';'

# Build only the local MP4 -> JPEG and JPEG verification pipeline. Recording and
# HLS transport are implemented by Node; no device/network stack is needed here.
FROM scratch AS ffmpeg-source
ADD --checksum=sha256:392306d6fc45dab0e9e0ea55381e071842e83a2fb31d320aeda40477a7766293 https://ffmpeg.org/releases/ffmpeg-5.1.10.tar.xz /ffmpeg.tar.xz

FROM ${NODE_IMAGE} AS media-build-tools
RUN apt-get update && apt-get install -y --no-install-recommends build-essential nasm pkg-config libdav1d-dev gpgv xz-utils

# Node ships debug and local symbols that the runtime never uses. Reuse the
# media builder's binutils so only the executable enters the final image.
FROM media-build-tools AS node-strip
COPY --from=node-runtime /usr/local/bin/node /node
RUN strip --strip-all /node

FROM media-build-tools AS media-build
COPY deploy/ffmpeg-release-key.gpg deploy/ffmpeg-5.1.10.tar.xz.asc /
RUN --network=none --mount=from=ffmpeg-source,source=/ffmpeg.tar.xz,target=/tmp/ffmpeg.tar.xz \
    gpgv --keyring /ffmpeg-release-key.gpg /ffmpeg-5.1.10.tar.xz.asc /tmp/ffmpeg.tar.xz \
    && mkdir /source && tar -xJf /tmp/ffmpeg.tar.xz -C /source
COPY deploy/build-ffmpeg.sh deploy/check-ffmpeg-elf.sh /
COPY deploy/ffmpeg-debian-rangecoder.patch deploy/ffmpeg-encryption-info.patch deploy/ffmpeg-raw-stride.patch /
RUN --network=none sh /build-ffmpeg.sh

FROM debian:bookworm-slim AS postgres-system
RUN apt-get update && apt-get install -y --no-install-recommends \
      libstdc++6 libdav1d6 ca-certificates libzstd1 liblz4-1 libxml2 libpam0g libssl3 \
      libgssapi-krb5-2 zlib1g libnuma1 libldap-2.5-0 libicu72 liburing2 libsystemd0 libnss-wrapper util-linux \
    && mkdir -p /usr/local/lib \
    && wrapper="$(find /usr/lib -name libnss_wrapper.so -type f -print -quit)" \
    && test -n "$wrapper" && ln -s "$wrapper" /usr/local/lib/libnss_wrapper.so \
    && rm -rf /var/lib/apt/lists/*
COPY --from=postgres-assets /out/ /
COPY --from=node-strip /node /usr/local/bin/node
COPY --from=node-runtime /usr/local/LICENSE /usr/local/share/doc/node/LICENSE
ENV STV_POSTGRES_BIN=/usr/lib/postgresql/18/bin PATH=/usr/lib/postgresql/18/bin:$PATH

FROM postgres-system AS runtime-base
ARG STV_BUILD_REVISION=
ARG STV_SOURCE_URL=
LABEL org.opencontainers.image.title="ST-Vault" org.opencontainers.image.licenses="Apache-2.0" io.st-vault.component="app"
LABEL org.opencontainers.image.revision="${STV_BUILD_REVISION}" org.opencontainers.image.source="${STV_SOURCE_URL}"
ENV NODE_ENV=production STV_DATA_DIR=/data STV_MEDIA_DIR=/media STV_PORT=10002 STV_HOST=0.0.0.0 HOME=/tmp
ENV STV_BUILD_REVISION=${STV_BUILD_REVISION}
ENV TZ=Asia/Shanghai
WORKDIR /app
COPY package.json package-lock.json LICENSE ./
COPY docs/third-party.en.md ./THIRD_PARTY.md
COPY licenses/ ./licenses/
COPY apps/server/package.json apps/server/
COPY packages/api-schema/package.json packages/api-schema/
# UI sources are bundled by Vite, so their libraries belong to build time only.
# One root-wide install keeps each runtime version in a single location.
FROM build AS production-deps
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM runtime-base AS runtime
COPY --from=production-deps /work/node_modules/ ./node_modules/
COPY --from=media-build /out/ /usr/local/
COPY --from=build /work/build/ ./
EXPOSE 10002
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.STV_PORT??10002)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/server/src/deploy/start.js"]

FROM postgres-system AS browserbase
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-cjk ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 stvault && useradd --uid 1000 --gid 1000 --home-dir /tmp stvault
COPY --from=node-runtime /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# QA owns a temporary, container-local PostgreSQL instance for all unit/browser
# tests. No database service or QA dependency enters the production container.
FROM browserbase AS qa
WORKDIR /work
COPY --from=build --chown=1000:1000 /work/ ./
RUN chown 1000:1000 /work
ENV STV_QA_BROWSER_EXECUTABLE=/usr/bin/chromium STV_QA_FFMPEG=ffmpeg STV_TEST_POSTGRES=1 HOME=/tmp
USER 1000:1000
RUN node --input-type=module -e "import { linkWorkspaceDependencies } from './scripts/lib/workspace-dependencies.mjs'; \
    await linkWorkspaceDependencies('/work', '/work/build', ['apps/server', 'packages/api-schema'])"
ENTRYPOINT ["node", "scripts/run-with-postgres.mjs"]
CMD ["npm", "run", "test:browser"]

FROM qa AS postgres-qa
CMD ["npm", "test", "--workspace", "@st-vault/server", "--", "src/database"]
