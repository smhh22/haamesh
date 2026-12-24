# syntax=docker/dockerfile:1

FROM rust:1.90-slim AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM debian:bookworm-slim AS runtime
# Run as an unprivileged numeric user; the data directory is owned by it so
# the named volume starts writable.
RUN mkdir -p /data && chown 65532:65532 /data
COPY --from=builder /build/target/release/hamesh-server /usr/local/bin/hamesh-server
USER 65532:65532
ENV HAMESH_DATA_DIR=/data \
    HAMESH_LISTEN=0.0.0.0:8787
VOLUME ["/data"]
EXPOSE 8787
ENTRYPOINT ["hamesh-server"]
CMD ["serve"]
