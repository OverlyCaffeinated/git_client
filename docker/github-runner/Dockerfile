# syntax=docker/dockerfile:1
#
# GIT-104 — ephemeral, non-root self-hosted GitHub Actions runner for local CI.
# Supports linux/amd64 and linux/arm64 via BuildKit's TARGETARCH.
FROM --platform=$TARGETPLATFORM ubuntu:24.04

SHELL ["/bin/bash", "-e", "-o", "pipefail", "-c"]

ARG TARGETARCH
# Pinned actions/runner release with SHA-256 checksums of the official tarballs.
# Update the checksums together with RUNNER_VERSION.
ARG RUNNER_VERSION=2.339.1
ARG RUNNER_SHA256_X64=54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f
ARG RUNNER_SHA256_ARM64=e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0

ENV DEBIAN_FRONTEND=noninteractive \
    RUNNER_HOME=/home/runner \
    RUNNER_ROOT=/home/runner/actions-runner \
    RUNNER_WORKDIR=/home/runner/_work \
    CARGO_HOME=/home/runner/.cargo \
    RUSTUP_HOME=/home/runner/.rustup \
    CARGO_TARGET_DIR=/home/runner/.cargo-target \
    NPM_CONFIG_CACHE=/home/runner/.npm \
    PATH=/home/runner/.cargo/bin:/usr/local/bin:/usr/bin:/bin

# Toolchains and Linux libraries matching .github/workflows/ci.yml so jobs do
# not need to install apt packages on every run.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      jq \
      build-essential \
      pkg-config \
      patchelf \
      libssl-dev \
      libssl3 \
      libicu-dev \
      zlib1g \
      libwebkit2gtk-4.1-dev \
      libayatana-appindicator3-dev \
      librsvg2-dev \
      libxdo-dev \
      libglib2.0-dev \
      libgtk-3-dev \
      libsoup-3.0-dev \
      libgdk-pixbuf-2.0-dev \
      libpango1.0-dev \
      libcairo2-dev \
      glib-networking \
      gsettings-desktop-schemas \
      shared-mime-info \
      xz-utils \
      zstd \
      unzip \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Run as a dedicated non-root user; the GitHub runner refuses to run as root.
RUN useradd --create-home --uid 1001 --shell /bin/bash runner \
    && mkdir -p "$RUNNER_ROOT" "$RUNNER_WORKDIR" \
      "$CARGO_HOME/registry" "$CARGO_HOME/git" "$CARGO_TARGET_DIR" "$NPM_CONFIG_CACHE" \
    && chown -R runner:runner "$RUNNER_HOME"

USER runner
WORKDIR "$RUNNER_HOME"

# Rust stable toolchain with the same components CI expects.
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --default-toolchain stable --profile minimal --component rustfmt,clippy

# Official actions/runner release, verified against pinned SHA-256 checksums.
RUN case "$TARGETARCH" in \
      amd64) arch=x64; expected="$RUNNER_SHA256_X64" ;; \
      arm64) arch=arm64; expected="$RUNNER_SHA256_ARM64" ;; \
      *) echo "Unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/actions-runner.tar.gz \
      "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-${arch}-${RUNNER_VERSION}.tar.gz" \
    && echo "${expected}  /tmp/actions-runner.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/actions-runner.tar.gz -C "$RUNNER_ROOT" \
    && rm -f /tmp/actions-runner.tar.gz

# Root-owned and read-only to `runner` so a workflow job cannot persist
# changes to the entrypoint across `restart: unless-stopped` restarts.
COPY --chown=root:root --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
