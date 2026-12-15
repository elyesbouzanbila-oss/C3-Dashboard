#!/usr/bin/env bash
# Kept for compatibility. The one-command setup now lives in setup.sh:
#   bash deploy.sh [hostname]   # same as: bash setup.sh [hostname]
#   bash setup.sh --build       # build + load images (kind/minikube)
#   bash setup.sh --demo        # local Docker demo, no cluster
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "${DIR}/setup.sh" "$@"
