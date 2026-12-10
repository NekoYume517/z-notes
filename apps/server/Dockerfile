# syntax=docker/dockerfile:1.7
# Z-Notes sync server (N29). Build from the repository root:
#   docker build -f apps/server/Dockerfile .
# The workspace manifest is pruned to the packages needed by the server so the
# desktop (Tauri) member is not resolved inside the image.

FROM rust:1.100-slim-bookworm AS builder
WORKDIR /src

# rusqlite is built with the bundled SQLite engine; a C toolchain is required.
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY Cargo.toml Cargo.lock ./
COPY crates/znotes-sync ./crates/znotes-sync
COPY apps/server ./apps/server

# Drop workspace members that are not copied into the image. The members list in
# the root manifest is one entry per line, which keeps this edit mechanical.
RUN sed -i '/"apps\/desktop\/src-tauri",/d; /"crates\/znotes-core",/d' Cargo.toml

# The image builds from the committed lockfile. Pruning the workspace above
# drops two members from the graph, so Cargo trims their now-unreachable lock
# entries exactly once; every retained dependency keeps its pinned version.
# The release build itself must not touch the lock again (`--locked`).
RUN cargo metadata --format-version 1 > /dev/null \
    && cargo build --release --locked -p znotes-server

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin znotes \
    && mkdir -p /data \
    && chown znotes:znotes /data

COPY --from=builder /src/target/release/znotes-server /usr/local/bin/znotes-server

USER znotes
WORKDIR /data
ENV ZNOTES_BIND=0.0.0.0:8787 \
    ZNOTES_DB=/data/znotes.sqlite
EXPOSE 8787
VOLUME ["/data"]

# Schema migrations run automatically on startup (Store::open -> migrate).
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/znotes-server", "--health-check"]

ENTRYPOINT ["/usr/local/bin/znotes-server"]
