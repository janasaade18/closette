#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ -f .env.worker ]; then
  set -a
  # shellcheck disable=SC1091
  source .env.worker
  set +a
fi

source .venv/bin/activate

export TRYON_ENGINE="${TRYON_ENGINE:-catvton}"
export CATVTON_REPO="${CATVTON_REPO:-$PWD/models/CatVTON}"
export CATVTON_BASE_MODEL="${CATVTON_BASE_MODEL:-$PWD/models/base}"
export CATVTON_ATTN_MODEL="${CATVTON_ATTN_MODEL:-$PWD/models/catvton}"
export HF_HOME="${HF_HOME:-$PWD/models/hf}"
export HF_HUB_OFFLINE="${HF_HUB_OFFLINE:-1}"
export CATVTON_MASK_DEVICE="${CATVTON_MASK_DEVICE:-cuda}"

exec uvicorn app:app --host 0.0.0.0 --port "${TRYON_PORT:-8095}"
