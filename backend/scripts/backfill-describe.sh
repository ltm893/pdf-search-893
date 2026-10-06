#!/bin/bash
# Rebuild collection vocab and add Haiku descriptions to READY documents.
# Usage: ./scripts/backfill-describe.sh [--force]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BACKEND_DIR}/.." && pwd)"
OUTPUTS="${REPO_ROOT}/pdf_search_outputs.json"
CONFIG_FILE="${BACKEND_DIR}/bin/config.ts"

if [ ! -f "$OUTPUTS" ]; then
  echo "  Run ./scripts/deploy.sh first."
  exit 1
fi

TABLE=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage']['index_table'])")
AWS_REGION=$(grep -E '^\s+awsRegion:' "$CONFIG_FILE" | head -1 | sed 's/.*"\(.*\)".*/\1/')

echo ""
echo "  pdf-search-893 — describe + vocab backfill"
echo "  Table:  $TABLE"
echo "  Region: $AWS_REGION"
echo ""

(cd "${BACKEND_DIR}/lambda/indexOcr" && npm install --omit=dev)

export INDEX_TABLE="$TABLE"
export AWS_REGION
export AWS_DEFAULT_REGION="$AWS_REGION"
export BEDROCK_MODEL_ID="${BEDROCK_MODEL_ID:-anthropic.claude-3-haiku-20240307-v1:0}"

exec node "${BACKEND_DIR}/lambda/indexOcr/backfill-describe.mjs" "$@"
