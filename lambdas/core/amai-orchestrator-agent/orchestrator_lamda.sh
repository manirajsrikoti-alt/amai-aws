#!/bin/bash
# ─────────────────────────────────────────────────────────────
# AMAI Orchestrator Agent — Deploy Script
# Run from: ~/Desktop/amai_cloud/amai-agentic/
# ─────────────────────────────────────────────────────────────

set -e

FUNCTION_NAME="amai-orchestrator-agent"
ROLE_ARN="arn:aws:iam::095192198510:role/amai-voice-role"
REGION="us-east-1"
RUNTIME="nodejs20.x"
HANDLER="index.handler"
TIMEOUT=60
MEMORY=512
ZIP_FILE="orchestrator-deploy.zip"

echo "📦 Packaging ${FUNCTION_NAME}..."
zip -r ${ZIP_FILE} index.js

echo "🔍 Checking if function exists..."
if aws lambda get-function --function-name ${FUNCTION_NAME} --region ${REGION} > /dev/null 2>&1; then
  echo "✅ Function exists — updating code..."

  # Wait if function is in Pending state
  echo "⏳ Waiting for function to be ready..."
  aws lambda wait function-updated --function-name ${FUNCTION_NAME} --region ${REGION} 2>/dev/null || true
  sleep 3

  aws lambda update-function-code \
    --function-name ${FUNCTION_NAME} \
    --zip-file fileb://${ZIP_FILE} \
    --region ${REGION}

  echo "⏳ Waiting for update to complete..."
  aws lambda wait function-updated --function-name ${FUNCTION_NAME} --region ${REGION}

  echo "⚙️  Updating configuration..."
  aws lambda update-function-configuration \
    --function-name ${FUNCTION_NAME} \
    --timeout ${TIMEOUT} \
    --memory-size ${MEMORY} \
    --environment "Variables={
      AWS_REGION=${REGION},
      MEMORY_TABLE=amai-memory,
      PDF_LAMBDA=amai-chat-v2,
      CALL_LAMBDA=amai-omni-call,
      PDF_BUCKET=amai-pdfs-maniraj,
      BEDROCK_MODEL=amazon.nova-micro-v1:0
    }" \
    --region ${REGION}

else
  echo "🆕 Function does not exist — creating..."
  aws lambda create-function \
    --function-name ${FUNCTION_NAME} \
    --runtime ${RUNTIME} \
    --role ${ROLE_ARN} \
    --handler ${HANDLER} \
    --zip-file fileb://${ZIP_FILE} \
    --timeout ${TIMEOUT} \
    --memory-size ${MEMORY} \
    --region ${REGION} \
    --environment "Variables={
      AWS_REGION=${REGION},
      MEMORY_TABLE=amai-memory,
      PDF_LAMBDA=amai-chat-v2,
      CALL_LAMBDA=amai-omni-call,
      PDF_BUCKET=amai-pdfs-maniraj,
      BEDROCK_MODEL=amazon.nova-micro-v1:0
    }"

  echo "⏳ Waiting for function to be active..."
  aws lambda wait function-active --function-name ${FUNCTION_NAME} --region ${REGION}
fi

echo ""
echo "✅ ${FUNCTION_NAME} deployed successfully!"
echo ""
echo "🧪 Quick smoke test:"
aws lambda invoke \
  --function-name ${FUNCTION_NAME} \
  --payload '{"message":"My business is Dolomi","session_id":"test_session_001"}' \
  --region ${REGION} \
  /tmp/orchestrator-test-response.json \
  --cli-binary-format raw-in-base64-out 2>/dev/null || \
aws lambda invoke \
  --function-name ${FUNCTION_NAME} \
  --payload '{"message":"My business is Dolomi","session_id":"test_session_001"}' \
  --region ${REGION} \
  /tmp/orchestrator-test-response.json

echo "Response:"
cat /tmp/orchestrator-test-response.json | python3 -m json.tool 2>/dev/null || cat /tmp/orchestrator-test-response.json

rm -f ${ZIP_FILE}
echo ""
echo "🚀 Done!"