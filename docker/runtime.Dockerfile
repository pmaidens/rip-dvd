FROM node:22.23.1-bookworm-slim AS build-base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /app

FROM build-base AS dependencies
RUN apt-get update \
  && apt-get install --yes --no-install-recommends gcc libc6-dev python3-minimal \
  && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version ./
COPY scripts/check-toolchain.mjs scripts/check-toolchain.mjs
COPY docker/runtime.Dockerfile docker/runtime.Dockerfile
COPY apps/web/package.json apps/web/package.json
COPY apps/operator-cli/package.json apps/operator-cli/package.json
COPY apps/archive-worker/package.json apps/archive-worker/package.json
COPY apps/encode-worker/package.json apps/encode-worker/package.json
COPY apps/notification-worker/package.json apps/notification-worker/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/application/package.json packages/application/package.json
COPY packages/data-access/package.json packages/data-access/package.json
COPY packages/worker-runtime/package.json packages/worker-runtime/package.json
RUN pnpm install --frozen-lockfile
RUN pnpm check:toolchain

FROM dependencies AS handbrake-dvd-label-builder
RUN apt-get update \
  && apt-get install --yes --no-install-recommends libdvdread-dev libudfread-dev \
  && rm -rf /var/lib/apt/lists/*
COPY docker/handbrake-dvd-label.c docker/test-handbrake-dvd-label.c /tmp/
COPY docker/dvd-preview-title.c /tmp/dvd-preview-title.c
RUN gcc -std=c17 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -Wall -Wextra -Werror -Wformat=2 -fPIC -shared \
    /tmp/handbrake-dvd-label.c -ldl -Wl,-z,defs \
    --output /usr/local/lib/rip-dvd-handbrake-dvd-label.so \
  && gcc -std=c17 -O2 -Wall -Wextra -Werror -fPIC -shared \
    -DRIP_DVD_LABEL_MOCK /tmp/test-handbrake-dvd-label.c \
    --output /tmp/libdvdread-label-mock.so \
  && gcc -std=c17 -O2 -Wall -Wextra -Werror \
    /tmp/test-handbrake-dvd-label.c -L/tmp -ldvdread-label-mock -Wl,-rpath,/tmp \
    --output /tmp/test-handbrake-dvd-label \
  && LD_PRELOAD=/usr/local/lib/rip-dvd-handbrake-dvd-label.so /tmp/test-handbrake-dvd-label \
  && gcc -std=c17 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -Wall -Wextra -Werror -Wformat=2 /tmp/dvd-preview-title.c -ldvdread -ludfread \
    --output /usr/local/bin/rip-dvd-preview-title

FROM build-base AS recovery-atomic-probe-builder
RUN apt-get update \
  && apt-get install --yes --no-install-recommends gcc libc6-dev \
  && rm -rf /var/lib/apt/lists/*
COPY docker/recovery-atomic-probe.c docker/test-recovery-atomic-probe.c \
  docker/recovery-atomic-write.c docker/test-recovery-atomic-write.c /tmp/
RUN gcc -std=c17 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -Wall -Wextra -Werror -Wformat=2 /tmp/recovery-atomic-probe.c \
    --output /usr/local/bin/rip-dvd-recovery-atomic-probe \
  && gcc -std=c17 -O2 -Wall -Wextra -Werror /tmp/test-recovery-atomic-probe.c \
    --output /tmp/test-recovery-atomic-probe \
  && /tmp/test-recovery-atomic-probe \
  && gcc -std=c17 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -Wall -Wextra -Werror -Wformat=2 /tmp/recovery-atomic-write.c \
    --output /usr/local/bin/rip-dvd-recovery-atomic-write \
  && gcc -std=c17 -O2 -Wall -Wextra -Werror /tmp/test-recovery-atomic-write.c \
    --output /tmp/test-recovery-atomic-write \
  && /tmp/test-recovery-atomic-write

FROM build-base AS dvdcss-reader-builder
ARG LIBDVDCSS_VERSION=1.6.0
ARG LIBDVDCSS_SHA256=7ea556c846b7bfc32d47b41cae56d1863a6b6d5f706bb162778d6f298490977c
RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    ca-certificates curl gcc libc6-dev libssl-dev meson ninja-build pkg-config xz-utils \
  && rm -rf /var/lib/apt/lists/*
COPY docker/libdvdcss-sg-io.h /tmp/libdvdcss-sg-io.h
COPY docker/libdvdcss-sg-io.c /tmp/libdvdcss-sg-io.c
RUN curl --fail --location --silent --show-error \
    "https://download.videolan.org/pub/libdvdcss/${LIBDVDCSS_VERSION}/libdvdcss-${LIBDVDCSS_VERSION}.tar.xz" \
    --output /tmp/libdvdcss.tar.xz \
  && echo "${LIBDVDCSS_SHA256}  /tmp/libdvdcss.tar.xz" | sha256sum --check --strict \
  && mkdir --parents /tmp/libdvdcss-source \
  && tar --extract --file /tmp/libdvdcss.tar.xz \
    --directory /tmp/libdvdcss-source --strip-components 1 \
  && CFLAGS="-include /tmp/libdvdcss-sg-io.h" \
    meson setup /tmp/libdvdcss-build /tmp/libdvdcss-source \
    --buildtype=release --default-library=static \
    --libdir=lib \
    -Denable_docs=false -Denable_examples=false \
  && meson compile --clean --verbose --jobs 2 -C /tmp/libdvdcss-build \
  && meson install -C /tmp/libdvdcss-build
COPY docker/dvdcss-reader.c /tmp/dvdcss-reader.c
COPY docker/test-dvdcss-reader.mjs /tmp/test-dvdcss-reader.mjs
COPY docker/scsi-read-classification-v2-vectors.json /tmp/scsi-read-classification-v2-vectors.json
RUN gcc -std=c17 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -Wall -Wextra -Werror -Wformat=2 -pthread \
    /tmp/dvdcss-reader.c /tmp/libdvdcss-sg-io.c \
    --output /usr/local/bin/rip-dvd-dvdcss-reader \
    $(pkg-config --cflags --libs libdvdcss) -lcrypto \
  && gcc -std=c17 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -DRIP_DVD_READER_TESTING \
    -Wall -Wextra -Werror -Wformat=2 -pthread \
    /tmp/dvdcss-reader.c /tmp/libdvdcss-sg-io.c \
    --output /tmp/rip-dvd-dvdcss-reader-test \
    $(pkg-config --cflags --libs libdvdcss) -lcrypto \
  && gcc -std=c17 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -Wall -Wextra -Werror -Wformat=2 -pthread -fPIC -shared \
    /tmp/libdvdcss-sg-io.c \
    -Wl,-soname,libdvdcss-sg-io.so.0 -Wl,-z,defs \
    --output /usr/local/lib/libdvdcss-sg-io.so.0 \
  && CFLAGS="-include /tmp/libdvdcss-sg-io.h" \
    LDFLAGS="-L/usr/local/lib -Wl,--no-as-needed -l:libdvdcss-sg-io.so.0 -Wl,--as-needed" \
    LD_LIBRARY_PATH=/usr/local/lib \
    meson setup /tmp/libdvdcss-shared-build /tmp/libdvdcss-source \
    --buildtype=release --default-library=shared \
    --libdir=lib \
    -Denable_docs=false -Denable_examples=false \
  && meson compile --clean --verbose --jobs 2 -C /tmp/libdvdcss-shared-build \
  && meson install -C /tmp/libdvdcss-shared-build \
  && ldd /usr/local/bin/rip-dvd-dvdcss-reader \
  && ! ldd /usr/local/bin/rip-dvd-dvdcss-reader | grep --quiet libdvdcss \
  && LD_LIBRARY_PATH=/usr/local/lib ldd /usr/local/lib/libdvdcss.so.2 \
  && nm --dynamic --defined-only /usr/local/lib/libdvdcss.so.2 | grep --quiet ' dvdcss_open$' \
  && node /tmp/test-dvdcss-reader.mjs

FROM dependencies AS shared-builder
COPY tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/application packages/application
COPY packages/data-access packages/data-access
COPY packages/worker-runtime packages/worker-runtime
RUN pnpm --filter @rip-dvd/config build \
  && pnpm --filter @rip-dvd/data-access build \
  && pnpm --filter @rip-dvd/application build \
  && pnpm --filter @rip-dvd/worker-runtime build

FROM shared-builder AS web-builder
# Next type-checks web tests that import worker code and CLI fixtures. Keep those
# sources in the builder; the web image copies only standalone output.
COPY apps/archive-worker/src apps/archive-worker/src
COPY apps/encode-worker/src apps/encode-worker/src
COPY apps/encode-worker/test/browser-rendition-media.test-support.ts apps/encode-worker/test/browser-rendition-media.test-support.ts
COPY apps/operator-cli/src apps/operator-cli/src
COPY apps/web apps/web
RUN pnpm --filter @rip-dvd/web build
# Migration-only recursive filesystem traversal must not enter the web runtime
# graph or standalone artifact.
RUN ! grep --recursive --include="*.nft.json" --quiet \
    "internal/legacy-sidecars.js" apps/web/.next
COPY scripts/copy-standalone-sharp-libraries.sh ./scripts/
RUN sh scripts/copy-standalone-sharp-libraries.sh /app /app/apps/web/.next/standalone

FROM shared-builder AS archive-worker-builder
COPY apps/archive-worker apps/archive-worker
RUN pnpm --filter @rip-dvd/archive-worker build \
  && pnpm --filter @rip-dvd/archive-worker --prod deploy --legacy /archive-worker

FROM shared-builder AS encode-worker-builder
COPY apps/encode-worker apps/encode-worker
RUN pnpm --filter @rip-dvd/encode-worker build \
  && pnpm --filter @rip-dvd/encode-worker --prod deploy --legacy /encode-worker

FROM shared-builder AS notification-worker-builder
COPY apps/notification-worker apps/notification-worker
RUN pnpm --filter @rip-dvd/notification-worker build \
  && pnpm --filter @rip-dvd/notification-worker --prod deploy --legacy /notification-worker

FROM shared-builder AS deployment-tools-builder
RUN pnpm --filter @rip-dvd/data-access --prod deploy --legacy /deployment-tools

FROM shared-builder AS operator-cli-builder
COPY apps/operator-cli apps/operator-cli
RUN pnpm --filter @rip-dvd/operator-cli build \
  && pnpm --filter @rip-dvd/operator-cli --prod deploy --legacy /operator-cli

FROM node:22.23.1-bookworm-slim AS runtime-base
ENV NODE_ENV="production"
WORKDIR /app
RUN mkdir --parents /data && chown node:node /data

FROM runtime-base AS encode-output-inspection-runtime
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ffmpeg libdvdread8 libudfread0 \
  && rm -rf /var/lib/apt/lists/* \
  && ffprobe -version >/dev/null \
  && flock --version >/dev/null

COPY --from=handbrake-dvd-label-builder /usr/local/bin/rip-dvd-preview-title /usr/local/bin/rip-dvd-preview-title

FROM runtime-base AS deployment-tools
RUN apt-get update \
  && apt-get install --yes --no-install-recommends sqlite3 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=deployment-tools-builder --chown=node:node /deployment-tools ./packages/data-access
COPY --chown=node:node scripts/migrate-database.mjs ./scripts/migrate-database.mjs
COPY --chown=node:node docker/backup-sqlite.sh ./scripts/backup-sqlite.sh
USER node

FROM encode-output-inspection-runtime AS web
ENV HOSTNAME="0.0.0.0"
ENV PORT="3000"
COPY --from=web-builder --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=web-builder --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=web-builder --chown=node:node /app/apps/web/public ./apps/web/public
COPY --from=shared-builder --chown=node:node /app/packages/data-access/drizzle ./packages/data-access/drizzle
# Sharp 0.35 loads libvips through the system dynamic loader. Keep the traced
# package as the source of truth and expose its versioned shared object through
# a standard loader directory without duplicating it in the image.
RUN ln --symbolic \
    /app/node_modules/.pnpm/@img+sharp-libvips-linux-*/node_modules/@img/sharp-libvips-linux-*/lib/libvips-cpp.so.* \
    /usr/local/lib/ \
  && ldconfig
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

FROM encode-output-inspection-runtime AS operator-cli
COPY --from=operator-cli-builder --chown=node:node /operator-cli ./apps/operator-cli
USER node
ENTRYPOINT ["node", "apps/operator-cli/dist/entry.js"]

FROM runtime-base AS notification-worker
COPY --from=notification-worker-builder --chown=node:node /notification-worker ./apps/notification-worker
USER node
CMD ["node", "apps/notification-worker/dist/index.js"]

FROM runtime-base AS worker-runtime-base
COPY --from=shared-builder --chown=node:node /app/packages/config/package.json ./packages/config/package.json
COPY --from=shared-builder --chown=node:node /app/packages/config/dist ./packages/config/dist
COPY --from=shared-builder --chown=node:node /app/packages/worker-runtime/package.json ./packages/worker-runtime/package.json
COPY --from=shared-builder --chown=node:node /app/packages/worker-runtime/dist ./packages/worker-runtime/dist
RUN mkdir --parents packages/worker-runtime/node_modules/@rip-dvd \
  && ln --symbolic ../../../config packages/worker-runtime/node_modules/@rip-dvd/config
COPY --chown=node:node docker/worker-priority-entrypoint.sh ./scripts/worker-priority-entrypoint.sh

# HandBrake 1.8 fixed corrupt or transparent VobSub passthrough samples. Keep
# the newer Debian runtime isolated to the encode worker so the other images do
# not inherit an unrelated distribution upgrade.
FROM node:22.23.1-trixie-slim AS encode-worker-runtime-base
ARG RIP_DVD_HANDBRAKE_VERSION="1.9.2"
ENV NODE_ENV="production"
ENV RIP_DVD_HANDBRAKE_VERSION="${RIP_DVD_HANDBRAKE_VERSION}"
WORKDIR /app
RUN mkdir --parents /data && chown node:node /data
COPY --from=worker-runtime-base --chown=node:node /app /app

FROM worker-runtime-base AS archive-worker
COPY --from=recovery-atomic-probe-builder /usr/local/bin/rip-dvd-recovery-atomic-probe /usr/local/bin/rip-dvd-recovery-atomic-probe
COPY --from=recovery-atomic-probe-builder /usr/local/bin/rip-dvd-recovery-atomic-write /usr/local/bin/rip-dvd-recovery-atomic-write
RUN apt-get update \
  && apt-get install --yes --no-install-recommends eject handbrake-cli libssl3 lsdvd sg3-utils util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && lsblk --json --output PATH,TYPE,TRAN,VENDOR,MODEL,SERIAL >/dev/null \
  && node -e "const { constants } = require('node:fs'); if (!Number.isInteger(constants.O_NONBLOCK)) process.exit(1)"
RUN mkdir --parents /media/movies /media/originals \
  && chown node:node /media/movies /media/originals
COPY --from=dvdcss-reader-builder /usr/local/bin/rip-dvd-dvdcss-reader /usr/local/bin/rip-dvd-dvdcss-reader
COPY --from=dvdcss-reader-builder /usr/local/lib/libdvdcss.so.2.4.0 /usr/local/lib/libdvdcss.so.2
COPY --from=dvdcss-reader-builder /usr/local/lib/libdvdcss-sg-io.so.0 /usr/local/lib/libdvdcss-sg-io.so.0
COPY docker/lsdvd-with-css.sh /usr/local/bin/rip-dvd-lsdvd
COPY docker/handbrake-with-css.sh /usr/local/bin/rip-dvd-handbrake
COPY --from=handbrake-dvd-label-builder /usr/local/lib/rip-dvd-handbrake-dvd-label.so /usr/local/lib/rip-dvd-handbrake-dvd-label.so
COPY docker/handbrake-dvd-label.c /usr/share/doc/rip-dvd-handbrake/handbrake-dvd-label.c
COPY --from=dvdcss-reader-builder /tmp/libdvdcss.tar.xz /usr/share/doc/rip-dvd-dvdcss-reader/libdvdcss-1.6.0.tar.xz
COPY --from=dvdcss-reader-builder /tmp/libdvdcss-source/COPYING /usr/share/doc/rip-dvd-dvdcss-reader/COPYING
COPY docker/dvdcss-reader.c /usr/share/doc/rip-dvd-dvdcss-reader/dvdcss-reader.c
COPY docker/libdvdcss-sg-io.h /usr/share/doc/rip-dvd-dvdcss-reader/libdvdcss-sg-io.h
COPY docker/libdvdcss-sg-io.c /usr/share/doc/rip-dvd-dvdcss-reader/libdvdcss-sg-io.c
COPY --from=archive-worker-builder --chown=node:node /archive-worker ./apps/archive-worker
RUN chmod 0555 /usr/local/bin/rip-dvd-handbrake /usr/local/bin/rip-dvd-lsdvd \
  && ldconfig \
  && ldconfig -p | grep --quiet 'libdvdcss.so.2'
ENV DVDCSS_CACHE="off"
USER node
ENTRYPOINT ["sh", "/app/scripts/worker-priority-entrypoint.sh"]
CMD ["node", "apps/archive-worker/dist/index.js"]

FROM encode-worker-runtime-base AS encode-worker
RUN apt-get update \
  && apt-get install --yes --no-install-recommends handbrake-cli ffmpeg util-linux libudfread0 \
  && handbrake_package_version="$(dpkg-query --show --showformat='${Version}' handbrake-cli)" \
  && case "$handbrake_package_version" in \
    "${RIP_DVD_HANDBRAKE_VERSION}"+*) ;; \
    *) printf 'Unexpected HandBrake package version: %s\n' "$handbrake_package_version" >&2; exit 1 ;; \
  esac \
  && rm -rf /var/lib/apt/lists/*
RUN mkdir --parents /media/movies /media/originals \
  && chown node:node /media/movies /media/originals
COPY --from=dvdcss-reader-builder /usr/local/lib/libdvdcss.so.2.4.0 /usr/local/lib/libdvdcss.so.2
COPY --from=dvdcss-reader-builder /usr/local/lib/libdvdcss-sg-io.so.0 /usr/local/lib/libdvdcss-sg-io.so.0
COPY docker/handbrake-with-css.sh /usr/local/bin/rip-dvd-handbrake
COPY --from=handbrake-dvd-label-builder /usr/local/bin/rip-dvd-preview-title /usr/local/bin/rip-dvd-preview-title
COPY --from=handbrake-dvd-label-builder /usr/local/lib/rip-dvd-handbrake-dvd-label.so /usr/local/lib/rip-dvd-handbrake-dvd-label.so
COPY docker/handbrake-dvd-label.c /usr/share/doc/rip-dvd-handbrake/handbrake-dvd-label.c
COPY docker/encode-worker-entrypoint.sh ./scripts/encode-worker-entrypoint.sh
COPY --from=encode-worker-builder --chown=node:node /encode-worker ./apps/encode-worker
RUN chmod 0555 /usr/local/bin/rip-dvd-handbrake \
  && ldconfig \
  && ldconfig -p | grep --quiet 'libdvdcss.so.2' \
  && LD_LIBRARY_PATH=/usr/local/lib ldd /usr/local/lib/libdvdcss.so.2 \
    | grep --quiet '/usr/local/lib/libdvdcss-sg-io.so.0'
ENV DVDCSS_CACHE="off"
USER node
ENTRYPOINT ["sh", "/app/scripts/encode-worker-entrypoint.sh"]
CMD ["node", "apps/encode-worker/dist/index.js"]

# Author a tiny synthetic DVD with a real VobSub stream. These tools and media
# stay out of production images; validation depends on the successful scan.
FROM encode-worker AS handbrake-dvd-scan-test
USER root
RUN apt-get update \
  && apt-get install --yes --no-install-recommends dvdauthor genisoimage \
  && rm -rf /var/lib/apt/lists/*
COPY docker/test-handbrake-dvd-label.mjs /tmp/test-handbrake-dvd-label.mjs
USER node
RUN node /tmp/test-handbrake-dvd-label.mjs \
  && touch /tmp/handbrake-dvd-scan-passed

FROM dependencies AS validation
RUN apt-get update \
  && apt-get install --yes --no-install-recommends libdvdread8 libudfread0 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=handbrake-dvd-label-builder /usr/local/bin/rip-dvd-preview-title /usr/local/bin/rip-dvd-preview-title
COPY --from=handbrake-dvd-scan-test /tmp/saved-dvd-rescue-fixtures /tmp/saved-dvd-rescue-fixtures
ENV RIP_DVD_TEST_SAVED_RESCUE_FIXTURES="/tmp/saved-dvd-rescue-fixtures"
COPY --from=recovery-atomic-probe-builder /usr/local/bin/rip-dvd-recovery-atomic-probe /usr/local/bin/rip-dvd-recovery-atomic-probe
COPY --from=recovery-atomic-probe-builder /usr/local/bin/rip-dvd-recovery-atomic-write /usr/local/bin/rip-dvd-recovery-atomic-write
COPY --from=handbrake-dvd-scan-test /tmp/handbrake-dvd-scan-passed /tmp/handbrake-dvd-scan-passed
COPY --from=dvdcss-reader-builder /usr/local/bin/rip-dvd-dvdcss-reader /usr/local/bin/rip-dvd-dvdcss-reader
COPY --from=dvdcss-reader-builder /tmp/rip-dvd-dvdcss-reader-test /tmp/rip-dvd-dvdcss-reader-test
ENV RIP_DVD_NATIVE_TEST_EXECUTABLE="/tmp/rip-dvd-dvdcss-reader-test"
COPY . .
RUN pnpm check \
  && pnpm db:check \
  && pnpm build

# Keep a build without --target equivalent to the encode-worker image.
FROM encode-worker AS default
