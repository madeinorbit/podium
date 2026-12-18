# The Bun this checkout pins (mise.toml) and the podium-host crate's Rust (its
# rust-toolchain.toml): run.sh passes both, so the image reads bun.lock as the checkout wrote it
# and builds the host the checkout carries.
ARG BUN_VERSION
ARG RUST_VERSION

# The daemon starts no session without a Rust podium-host (packages/pty/src/host-bin.ts).
FROM rust:${RUST_VERSION}-slim-bookworm AS podium-host
ARG RUST_VERSION
WORKDIR /crate
COPY packages/pty/vendor/podium-host/ ./
# The installed toolchain, not the toolchain file's cross targets.
RUN RUSTUP_TOOLCHAIN="${RUST_VERSION}" cargo build --release --locked

FROM oven/bun:${BUN_VERSION}-debian

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash build-essential ca-certificates git procps python3 tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY . .
RUN chmod 0755 tests/acceptance/server-transfer/fake-codex.sh \
  && ln -s /workspace/tests/acceptance/server-transfer/fake-codex.sh /usr/local/bin/codex
RUN bun install --frozen-lockfile

COPY --from=podium-host /crate/target/release/podium-host /usr/local/bin/podium-host
ENV PODIUM_HOST_BIN=/usr/local/bin/podium-host

ENTRYPOINT ["/usr/bin/tini", "--"]
