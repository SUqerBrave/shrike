#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_DIR="${HOME}/.local/bin"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      if [[ $# -lt 2 ]]; then
        echo "Error: --dir requires a path argument" >&2
        exit 1
      fi
      TARGET_DIR="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: scripts/install-local.sh [--dir <target-bin-dir>]"
      echo "Default target directory: ~/.local/bin"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

RELEASE_DIR="${REPO_ROOT}/target/release"
if [[ ! -x "${RELEASE_DIR}/shrike-indexer" || ! -x "${RELEASE_DIR}/shrike-guard" || ! -x "${RELEASE_DIR}/shrike-proxy" ]]; then
  echo "Building Rust release binaries in ${REPO_ROOT}..."
  if ! cargo build --manifest-path "${REPO_ROOT}/Cargo.toml" --workspace --release --offline; then
    echo "Offline release build failed; retrying without --offline..."
    cargo build --manifest-path "${REPO_ROOT}/Cargo.toml" --workspace --release
  fi
fi

mkdir -p "${TARGET_DIR}"
chmod +x "${REPO_ROOT}/apps/cli/src/index.ts"

LAUNCHER="${TARGET_DIR}/shrike"
cat > "${LAUNCHER}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export SHRIKE_HOME="${REPO_ROOT}"
export SHRIKE_NATIVE_BIN_DIR="${RELEASE_DIR}"
exec bun run "${REPO_ROOT}/apps/cli/src/index.ts" "\$@"
EOF
chmod +x "${LAUNCHER}"

echo "Installed shrike launcher at: ${LAUNCHER}"
echo "  SHRIKE_HOME=${REPO_ROOT}"
echo "  SHRIKE_NATIVE_BIN_DIR=${RELEASE_DIR}"

case ":${PATH}:" in
  *":${TARGET_DIR}:"*)
    echo "PATH check: ${TARGET_DIR} is already in PATH."
    ;;
  *)
    echo "Warning: ${TARGET_DIR} is not currently in your PATH."
    echo "Add this line to your shell profile (~/.zshrc or ~/.bashrc):"
    echo "  export PATH=\"${TARGET_DIR}:\$PATH\""
    ;;
esac
