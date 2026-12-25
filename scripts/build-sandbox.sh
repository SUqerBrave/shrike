#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET="${1:-base}"
TAG="${2:-dev}"

case "${TARGET}" in
  base)
    IMAGE="shrike-sandbox:${TAG}"
    STAGE="sandbox-base"
    ;;
  browser)
    IMAGE="shrike-sandbox-browser:${TAG}"
    STAGE="sandbox-browser"
    ;;
  *)
    echo "Usage: $0 [base|browser] [tag]" >&2
    exit 1
    ;;
esac

echo "Building ${IMAGE} (target=${STAGE})..."
docker build \
  -f "${PROJECT_ROOT}/containers/Dockerfile" \
  --target "${STAGE}" \
  -t "${IMAGE}" \
  "${PROJECT_ROOT}"
echo "Built ${IMAGE}"
