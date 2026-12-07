#!/usr/bin/env bash
set -euo pipefail

# Redeploy AMAI local Lambdas & Frontend back to AWS (us-east-1)
# Usage:
#   ./scripts/redeploy-aws.sh lambdas        # Redeploy all 28 Lambda functions
#   ./scripts/redeploy-aws.sh lambda <name>  # Redeploy a single Lambda function
#   ./scripts/redeploy-aws.sh frontend       # Sync frontend/ to s3://amai-frontend-maniraj
#   ./scripts/redeploy-aws.sh layer          # Publish layers/boto3-compatible-v1

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REGION="${AWS_REGION:-us-east-1}"

redeploy_one_lambda() {
  local fn_dir="$1"
  local fn_name
  fn_name="$(basename "$fn_dir")"
  local tmp_zip="/tmp/${fn_name}.zip"

  echo "📦 Packaging $fn_name..."
  rm -f "$tmp_zip"
  (cd "$fn_dir" && zip -qr "$tmp_zip" .)

  echo "🚀 Updating AWS Lambda $fn_name in $REGION..."
  aws lambda update-function-code \
    --region "$REGION" \
    --function-name "$fn_name" \
    --zip-file "fileb://${tmp_zip}" \
    --no-cli-pager >/dev/null
  rm -f "$tmp_zip"
  echo "   ✓ $fn_name updated"
}

CMD="${1:-help}"
case "$CMD" in
  lambdas)
    for fn_dir in "$REPO_ROOT"/lambdas/*/*; do
      [ -d "$fn_dir" ] && redeploy_one_lambda "$fn_dir"
    done
    ;;
  lambda)
    TARGET="${2:?Provide function name, e.g. amai-orchestrator-agent}"
    FOUND=$(find "$REPO_ROOT/lambdas" -maxdepth 2 -type d -name "$TARGET" | head -n 1)
    [ -n "$FOUND" ] || { echo "Lambda $TARGET not found"; exit 1; }
    redeploy_one_lambda "$FOUND"
    ;;
  frontend)
    echo "🌐 Syncing frontend/ to s3://amai-frontend-maniraj..."
    aws s3 sync "$REPO_ROOT/frontend" "s3://amai-frontend-maniraj" --region "$REGION" --delete
    echo "   ✓ Frontend synced"
    ;;
  layer)
    echo "📚 Publishing boto3-compatible layer..."
    rm -f /tmp/boto3-compatible.zip
    (cd "$REPO_ROOT/layers/boto3-compatible-v1" && zip -qr /tmp/boto3-compatible.zip python)
    aws lambda publish-layer-version \
      --region "$REGION" \
      --layer-name boto3-compatible \
      --zip-file fileb:///tmp/boto3-compatible.zip \
      --compatible-runtimes python3.12 python3.13 python3.14 \
      --no-cli-pager
    rm -f /tmp/boto3-compatible.zip
    ;;
  *)
    echo "Usage: $0 {lambdas | lambda <name> | frontend | layer}"
    exit 1
    ;;
esac
