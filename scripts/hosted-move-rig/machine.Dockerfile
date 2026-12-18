# One machine of the hosted-move rig: a plain Ubuntu 24.04 with what a Podium install needs at
# run time. Bun, the checkout (with its node_modules and the built web client) and the Rust
# podium-host come in as read-only mounts from the test machine, so the image is built once.
FROM ubuntu:24.04
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates curl git procps sqlite3 tini \
  && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["/usr/bin/tini", "--"]
