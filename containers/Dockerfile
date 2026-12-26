# ------------------------------------------------------------------------------
# Stage 1: rust-builder — compile shrike-proxy as a standalone binary
# ------------------------------------------------------------------------------
FROM rust:1.85-bookworm AS rust-builder

WORKDIR /src
COPY Cargo.toml Cargo.lock* ./
COPY crates ./crates

# Build only shrike-proxy inside the sandbox image (indexer/guard run on host)
RUN cargo build --release --package shrike-proxy

# ------------------------------------------------------------------------------
# Stage 2: sandbox-base — lean default API & white-box verification sandbox
# ------------------------------------------------------------------------------
FROM debian:bookworm-slim AS sandbox-base

LABEL shrike.sandbox-protocol="v1"
LABEL org.opencontainers.image.title="shrike-sandbox"
LABEL org.opencontainers.image.description="Shrike isolated dynamic verification sandbox (base)"

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      git \
      jq \
      openssl \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      sudo \
    && rm -rf /var/lib/apt/lists/*

# Optional Node.js 22 runtime for TS/JS harness_test execution
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Static triage toolchain (Strix-aligned: dual-arch + SHA256 verification + offline opengrep rules)
ARG TARGETARCH
ARG OPENGREP_VERSION=1.31.0
ARG OPENGREP_SHA256_X86=dbbe3c2058dbe600c449a8ba22ea79a1643a6660658400090d0323a8d0d31147
ARG OPENGREP_SHA256_AARCH64=2b713a29a00237f85408b83002fc111db5b94c7fa8d263f0a93184a960655d9d
ARG TRIVY_VERSION=0.76.1
ARG TRIVY_SHA256_X86=c7cbe3137fb8a48a17574bede3dd6beb16742d1e9772929940fc90082c39d9c0
ARG TRIVY_SHA256_AARCH64=e174dff2a6dba5e3ae41f8d0537a6324405bd08132497340304c6b20e0f16a1f
ARG GITLEAKS_VERSION=8.30.1
ARG OPENGREP_RULES_REF=f1d2b562b414783763fd02a6ed2736eaed622efa

RUN set -eux; \
    case "${TARGETARCH:-$(uname -m)}" in \
      amd64|x86_64) \
        OPENGREP_ARCH="x86"; OPENGREP_SHA256="${OPENGREP_SHA256_X86}"; \
        TRIVY_ARCH="64bit"; TRIVY_SHA256="${TRIVY_SHA256_X86}"; \
        GITLEAKS_ARCH="x64" ;; \
      arm64|aarch64) \
        OPENGREP_ARCH="aarch64"; OPENGREP_SHA256="${OPENGREP_SHA256_AARCH64}"; \
        TRIVY_ARCH="ARM64"; TRIVY_SHA256="${TRIVY_SHA256_AARCH64}"; \
        GITLEAKS_ARCH="arm64" ;; \
      *) echo "Unsupported arch: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/opengrep/opengrep/releases/download/v${OPENGREP_VERSION}/opengrep_manylinux_${OPENGREP_ARCH}" -o /tmp/opengrep; \
    echo "${OPENGREP_SHA256}  /tmp/opengrep" | sha256sum -c -; \
    install -m 0755 /tmp/opengrep /usr/local/bin/opengrep; \
    rm -f /tmp/opengrep; \
    curl -fsSL "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-${TRIVY_ARCH}.tar.gz" -o /tmp/trivy.tgz; \
    echo "${TRIVY_SHA256}  /tmp/trivy.tgz" | sha256sum -c -; \
    tar -xzf /tmp/trivy.tgz -C /tmp trivy; \
    install -m 0755 /tmp/trivy /usr/local/bin/trivy; \
    rm -f /tmp/trivy /tmp/trivy.tgz; \
    curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${GITLEAKS_ARCH}.tar.gz" -o /tmp/gitleaks.tgz; \
    tar -xzf /tmp/gitleaks.tgz -C /tmp gitleaks; \
    install -m 0755 /tmp/gitleaks /usr/local/bin/gitleaks; \
    rm -f /tmp/gitleaks /tmp/gitleaks.tgz; \
    mkdir -p /opt/opengrep-rules; \
    curl -fsSL "https://codeload.github.com/opengrep/opengrep-rules/tar.gz/${OPENGREP_RULES_REF}" \
      | tar -xz --strip-components=1 -C /opt/opengrep-rules; \
    cd /opt/opengrep-rules; \
    rm -rf .github scripts stats; \
    find . -maxdepth 1 -type f ! -name LICENSE -delete; \
    find . -mindepth 2 -type f \( ! \( -name '*.yaml' -o -name '*.yml' \) -o -name '*.test.yaml' -o -name '*.test.yml' -o -name '.*' \) -delete; \
    grep -rlZ 'license: proprietary' . | xargs -0 -r rm -f; \
    find . -type d -empty -delete; \
    chmod -R a+rX /opt/opengrep-rules

# ast-grep (`sg` symlinked to deduplicate binary)
RUN npm install -g @ast-grep/cli@latest \
    && npm cache clean --force \
    && ln -sf ast-grep "$(npm root -g)/@ast-grep/cli/sg" || true

# Non-root execution user
RUN useradd -m -s /bin/bash shrike \
    && mkdir -p /workspace/repo /workspace/work /workspace/.shrike-spill /app/certs \
    && chown -R shrike:shrike /workspace /app

# Pre-generate ephemeral EC Root CA at build time (loaded by shrike-proxy at boot)
RUN openssl ecparam -name prime256v1 -genkey -noout -out /app/certs/ca.key \
    && openssl req -x509 -new -key /app/certs/ca.key \
      -out /app/certs/ca.crt \
      -days 3650 \
      -subj "/C=US/ST=CA/O=Shrike Verification/CN=Shrike Sandbox Root CA" \
      -addext "basicConstraints=critical,CA:TRUE" \
      -addext "keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign" \
    && openssl pkcs12 -export \
      -out /app/certs/ca.p12 \
      -inkey /app/certs/ca.key \
      -in /app/certs/ca.crt \
      -passout pass:"" \
      -name "Shrike Sandbox Root CA" \
    && chmod 644 /app/certs/ca.crt \
    && chmod 600 /app/certs/ca.key /app/certs/ca.p12 \
    && cp /app/certs/ca.crt /usr/local/share/ca-certificates/shrike-sandbox-ca.crt \
    && update-ca-certificates \
    && chown -R shrike:shrike /app/certs

# Copy compiled shrike-proxy from rust-builder
COPY --from=rust-builder /src/target/release/shrike-proxy /usr/local/bin/shrike-proxy
RUN chmod 0755 /usr/local/bin/shrike-proxy

# Isolated Python venv for dynamic verification scripts
RUN python3 -m venv /app/.venv \
    && /app/.venv/bin/pip install --no-cache-dir \
      httpx \
      requests \
      pyjwt \
      cryptography \
    && chown -R shrike:shrike /app/.venv

ENV PATH="/app/.venv/bin:/usr/local/bin:${PATH}"
ENV VIRTUAL_ENV="/app/.venv"
ENV REQUESTS_CA_BUNDLE="/etc/ssl/certs/ca-certificates.crt"
ENV SSL_CERT_FILE="/etc/ssl/certs/ca-certificates.crt"
ENV NODE_EXTRA_CA_CERTS="/etc/ssl/certs/ca-certificates.crt"

# Preserve venv PATH for login shells (`bash -lc`)
RUN echo 'export PATH="/app/.venv/bin:/usr/local/bin:$PATH"' >> /home/shrike/.bashrc \
    && echo 'export PATH="/app/.venv/bin:/usr/local/bin:$PATH"' >> /home/shrike/.profile \
    && chown shrike:shrike /home/shrike/.bashrc /home/shrike/.profile

# Slim image: drop non-English locales, docs, and man pages
RUN rm -rf /usr/share/doc/* /usr/share/doc-base/* /usr/share/man/* \
    && find /usr/share/locale -mindepth 1 -maxdepth 1 -type d ! -name 'en' ! -name 'en_US' ! -name 'C' -exec rm -rf {} + || true

COPY containers/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh

# Strix-style in-sandbox self-boot support: Bun runtime + lightweight net/proc utils
RUN apt-get update && apt-get install -y --no-install-recommends \
      iproute2 \
      procps \
      unzip \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash \
    && chmod 0755 /usr/local/bin/bun

USER shrike
WORKDIR /workspace/work

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["tail", "-f", "/dev/null"]

# ------------------------------------------------------------------------------
# Stage 3: sandbox-browser — opt-in layer reusing system Chromium (Shannon pattern)
# ------------------------------------------------------------------------------
FROM sandbox-base AS sandbox-browser

USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      fonts-liberation \
      libnss3-tools \
    && rm -rf /var/lib/apt/lists/*

ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/usr/bin/chromium"
ENV AGENT_BROWSER_EXECUTABLE_PATH="/usr/bin/chromium"

# Inject pre-signed CA into Chromium NSSDB
RUN mkdir -p /home/shrike/.pki/nssdb \
    && certutil -N -d sql:/home/shrike/.pki/nssdb --empty-password \
    && certutil -A -n "Shrike Sandbox Root CA" -t "C,," -i /app/certs/ca.crt -d sql:/home/shrike/.pki/nssdb \
    && chown -R shrike:shrike /home/shrike/.pki

USER shrike
WORKDIR /workspace/work
