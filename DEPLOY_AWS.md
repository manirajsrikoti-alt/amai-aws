# Complete AWS Redeployment Guide

This guide explains how to redeploy everything from `/Users/manirajsrikoti/amai-aws-repo` back to AWS (`us-east-1`, Account `095192198510`) — either updating existing resources or rebuilding from scratch in a clean account/region.

---

## Prerequisites

1. **AWS CLI v2** configured with `AMAI-Developer` or a user/role with [`iam/least-privilege/amai-deployer-policy.json`](file:///Users/manirajsrikoti/amai-aws-repo/iam/least-privilege/amai-deployer-policy.json) attached:
   ```bash
   aws sts get-caller-identity
   ```
2. **Tools:** `zip`, `jq` (optional), `python3`, `node` (v20/24).

---

## Quick Redeploy (Existing AWS Account)

Use [`scripts/redeploy-aws.sh`](file:///Users/manirajsrikoti/amai-aws-repo/scripts/redeploy-aws.sh) to package and push local code changes back to AWS:

```bash
# Redeploy a single Lambda function
./scripts/redeploy-aws.sh lambda amai-orchestrator-agent

# Redeploy ALL 28 Lambda functions
./scripts/redeploy-aws.sh lambdas

# Sync frontend/ HTML files back to S3
./scripts/redeploy-aws.sh frontend

# Publish custom boto3-compatible layer
./scripts/redeploy-aws.sh layer
```

---

## Full From-Scratch Redeployment Order

If recreating the infrastructure from zero, follow this exact dependency order:

### Step 1: IAM Roles
Create the runtime roles from `iam/exported/roles.json` (or use `iam/least-privilege/amai-runtime-policy.json`):
```bash
aws iam create-role \
  --role-name amai-voice-role \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'

aws iam put-role-policy \
  --role-name amai-voice-role \
  --policy-name amai-runtime-policy \
  --policy-document file://iam/least-privilege/amai-runtime-policy.json
```

### Step 2: S3 Buckets & Static Assets
Create `amai-frontend-maniraj` and `amai-pdfs-maniraj`, apply website/CORS/policy configs from `infra/s3/buckets.json`, and upload local assets:
```bash
aws s3 mb s3://amai-frontend-maniraj --region us-east-1
aws s3 mb s3://amai-pdfs-maniraj --region us-east-1
aws s3 sync ./frontend s3://amai-frontend-maniraj
aws s3 sync ./s3-assets/amai-pdfs-maniraj s3://amai-pdfs-maniraj
```

### Step 3: DynamoDB Tables & Seed Data
Recreate the 22 tables using `infra/dynamodb/schemas/*.json` (paying attention to `AttributeDefinitions`, `KeySchema`, and `BillingMode`), then import `infra/dynamodb/data/*.json` via `aws dynamodb batch-write-item` or `put-item`.

### Step 4: Lambda Layer & 28 Lambda Functions
1. Publish `layers/boto3-compatible-v1`:
   ```bash
   ./scripts/redeploy-aws.sh layer
   ```
2. For each function in `lambdas/{core,social-pipeline,research-and-rag,voice-and-messaging}/*`, read its exact `Runtime`, `Handler`, `MemorySize`, `Timeout`, `Role`, `Layers`, and `Environment` from `infra/lambda-<name>.json` and call `aws lambda create-function` (or `update-function-code` / `update-function-configuration`).
3. Recreate Function URLs for `amai-auth-handler` and `amai-whatsapp-approval` (`infra/lambda-urls.json`).

### Step 5: API Gateway (`amai-api`)
Import the exported OpenAPI 3.0 spec:
```bash
aws apigateway import-rest-api \
  --body fileb://infra/api-gateway/3lzc3vjbxi-prod-openapi.json

aws apigateway create-deployment \
  --rest-api-id <NEW_API_ID> \
  --stage-name prod
```

### Step 6: SNS, CloudWatch Alarms & Log Retention
1. Create SNS topic `amai-agent-notifications` and subscribe `amai-self-healing-agent` (or email/Slack):
   ```bash
   aws sns create-topic --name amai-agent-notifications
   ```
2. Recreate metric alarms from `infra/monitoring/alarms.json` (`aws cloudwatch put-metric-alarm`), skipping the deleted test functions (`amai-test-function`, `amai-test-simple`).
3. Set 30-day retention on `/aws/lambda/amai-*` log groups to avoid unbounded storage costs:
   ```bash
   aws logs put-retention-policy --log-group-name /aws/lambda/amai-orchestrator-agent --retention-in-days 30
   ```

### Step 7: EventBridge Scheduler
Recreate active schedules from `infra/scheduler/schedules.json` (and update old targets pointing to `amai-phone-call` to `amai-call-agent` or `amai-chime-call`).
