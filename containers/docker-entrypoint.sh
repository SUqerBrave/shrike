#!/usr/bin/env bash
set -euo pipefail

# 1. Align Linux host UID/GID so artifacts in /workspace/work are not owned by root
if [ -n "${SHRIKE_HOST_UID:-}" ] && [ "${SHRIKE_HOST_UID}" != "0" ] && [ "${SHRIKE_HOST_UID}" != "$(id -u)" ]; then
  if command -v setpriv >/dev/null 2>&1; then
    gid="${SHRIKE_HOST_GID:-$SHRIKE_HOST_UID}"
    mkdir -p /workspace/work /workspace/.shrike-spill
    chown -R "${SHRIKE_HOST_UID}:${gid}" /workspace/work /workspace/.shrike-spill 2>/dev/null || true
    exec setpriv --reuid "${SHRIKE_HOST_UID}" --regid "${gid}" --init-groups "$0" "$@"
  fi
fi

# 2. Start shrike-proxy sidecar unless explicitly disabled
if [ "${SHRIKE_DISABLE_PROXY:-0}" != "1" ]; then
  PROXY_PORT="${SHRIKE_PROXY_PORT:-48080}"
  CONTROL_PORT="${SHRIKE_PROXY_CONTROL_PORT:-48081}"
  PROXY_LOG="/tmp/shrike-proxy.log"

  shrike-proxy \
    --listen "127.0.0.1:${PROXY_PORT}" \
    --control "0.0.0.0:${CONTROL_PORT}" \
    > "${PROXY_LOG}" 2>&1 &
  PROXY_PID=$!

  READY=0
  for _ in $(seq 1 50); do
    if ! kill -0 "${PROXY_PID}" 2>/dev/null; then
      echo "ERROR: shrike-proxy exited unexpectedly." >&2
      cat "${PROXY_LOG}" >&2 || true
      exit 1
    fi
    if curl -fsS "http://127.0.0.1:${CONTROL_PORT}/health" >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 0.1
  done

  if [ "${READY}" != "1" ]; then
    echo "ERROR: shrike-proxy control API did not become ready on port ${CONTROL_PORT}." >&2
    cat "${PROXY_LOG}" >&2 || true
    exit 1
  fi

  # 3. Export proxy and CA env for both interactive and login (`bash -lc`) shells using POSIX `.`
  PROXY_ENV_FILE="/tmp/shrike-proxy.env"
  cat <<EOF > "${PROXY_ENV_FILE}"
export http_proxy="http://127.0.0.1:${PROXY_PORT}"
export https_proxy="http://127.0.0.1:${PROXY_PORT}"
export HTTP_PROXY="http://127.0.0.1:${PROXY_PORT}"
export HTTPS_PROXY="http://127.0.0.1:${PROXY_PORT}"
export ALL_PROXY="http://127.0.0.1:${PROXY_PORT}"
export NO_PROXY="localhost,127.0.0.1"
export REQUESTS_CA_BUNDLE="/etc/ssl/certs/ca-certificates.crt"
export SSL_CERT_FILE="/etc/ssl/certs/ca-certificates.crt"
export NODE_EXTRA_CA_CERTS="/etc/ssl/certs/ca-certificates.crt"
export PATH="/app/.venv/bin:/usr/local/bin:\$PATH"
EOF

  for rc in "${HOME}/.bashrc" "${HOME}/.profile"; do
    touch "${rc}"
    if ! grep -q "shrike-proxy.env" "${rc}" 2>/dev/null; then
      printf '\n. %s\n' "${PROXY_ENV_FILE}" >> "${rc}"
    fi
  done

  . "${PROXY_ENV_FILE}"
fi

# 4. Hand off to container keep-alive command (`tail -f /dev/null`) or user CMD
mkdir -p /workspace/work /workspace/.shrike-spill
exec "$@"
