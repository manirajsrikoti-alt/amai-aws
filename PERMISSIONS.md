# IAM Permissions Audit & Redeployment Guide

Account: `095192198510` | Region: `us-east-1`  
Exported snapshot: `iam/exported/users.json`, `iam/exported/roles.json`, `iam/exported/local-policies.json`  
Least-privilege templates: `iam/least-privilege/amai-deployer-policy.json`, `iam/least-privilege/amai-runtime-policy.json`

---

## 1. What Permissions You Currently Gave in AWS

### IAM Users (2)
| User | Attached Policies | Assessment |
|---|---|---|
| `AMAI-Developer` | `AdministratorAccess`, `AmazonDynamoDBFullAccess`, `AmazonS3FullAccess`, `AmazonBedrockFullAccess` | `AdministratorAccess` already grants full control; the other 3 are redundant. |
| `BedrockAPIKey-fzre` | `AmazonBedrockLimitedAccess` | Scoped Bedrock access user. |

### Key IAM Roles (23 custom roles exported)
1. **`amai-voice-role` (Shared by 21 of 28 Lambdas)**
   - **Managed policies:** `AWSLambdaBasicExecutionRole`, `AmazonDynamoDBFullAccess`, `AmazonBedrockFullAccess`, `AWSLambda_FullAccess`.
   - **16 inline policies:** `AMAI-Location-Permissions`, `Bedrock-Invoke-Permission`, `BedrockMarketplaceAccess`, `CloudWatch-Logs-Permission`, `CreatorAgentAPIAccess`, `CreatorAgentBedrockAccess`, `CreatorAgentFullAccess`, `CreatorAgentS3Access`, `CreatorAgentS3FullAccess`, `DynamoDB-Permission`, `DynamoDBAccess`, `EventBridgeSchedulerAccess`, `GatewayInvokePolicy`, `Lambda-Invoke-Permission`, `S3-Read-Permission`, `SNS-Publish-Permission`.
   - **Issue:** Over-permissive (`*FullAccess` + `AWSLambda_FullAccess` allows any Lambda to delete/modify any Lambda in the account). Only `amai-creator-agent` and `amai-self-healing-agent` need Lambda/infra write access.
2. **`amai-lambda-role` (Used by `amai-chat-v2`)**
   - **Managed policies:** `AWSLambdaBasicExecutionRole`, `AmazonDynamoDBFullAccess`, `AmazonDynamoDBFullAccess_v2`, `AmazonDynamoDBFullAccesswithDataPipeline`, `AmazonS3FullAccess`, `AmazonBedrockFullAccess` + inline `EventBridgeSchedulerAccess`.
   - **Issue:** `amai-chat-v2` only reads/writes `amai-memory` and `amai-pdfs-maniraj`—it does not need full DynamoDB/S3/Bedrock/DataPipeline admin access.
3. **Function-Specific Roles (Better scoped):**
   - `amai-competitor-agent-role-sj1nrbm4` (`BedrockInvokeNovaGrounding`, `CompetitorAgentDataAccess`)
   - `amai-social-poster-role-qn8c7s00` (`DynamoDBAccess`)
   - `amai-social-writer-role-ah7fw0db` (`AmazonBedrockFullAccess`, `BedrockAccess`)
   - `amai-novasearch-role-r9ozyu4c`, `amai-social-planner-role-m3zzxa87` (Basic execution only)
4. **Other Roles:** `amai-bedrock-agent-role`, `amai-scheduler-role`, `create-vpc-role`, `rds-monitoring-role`, `AmazonBedrockAgentCore*`, and `cdk-hnb659fds-*` (CDK bootstrap).

---

## 2. Permissions Needed to Redeploy This Repo to AWS

If you want a dedicated IAM user/CI role to redeploy from local back to AWS **without** `AdministratorAccess`, attach [`iam/least-privilege/amai-deployer-policy.json`](file:///Users/manirajsrikoti/amai-aws-repo/iam/least-privilege/amai-deployer-policy.json). It grants:

- **Lambda & Layers:** `lambda:CreateFunction`, `UpdateFunctionCode`, `UpdateFunctionConfiguration`, `GetFunction*`, `ListFunctions`, `PublishVersion`, `CreateFunctionUrlConfig`, `AddPermission`, `PublishLayerVersion` scoped to `function:amai-*` and `layer:boto3-compatible*`.
- **DynamoDB:** `dynamodb:CreateTable`, `DescribeTable`, `UpdateTable`, `ListTables`, `PutItem`, `BatchWriteItem` scoped to `table/amai-*` and `table/mani`.
- **S3:** `s3:CreateBucket`, `PutBucketPolicy`, `PutBucketWebsite`, `PutBucketCors`, `PutBucketPublicAccessBlock`, `ListBucket`, `GetObject`, `PutObject`, `DeleteObject` scoped to `amai-frontend-maniraj` and `amai-pdfs-maniraj`.
- **API Gateway, CloudWatch, SNS & Scheduler:** `apigateway:*`, `cloudwatch:PutMetricAlarm`, `logs:CreateLogGroup`, `logs:PutRetentionPolicy`, `sns:CreateTopic`, `sns:Subscribe`, `scheduler:CreateSchedule`.
- **IAM PassRole:** `iam:GetRole`, `CreateRole`, `AttachRolePolicy`, `PutRolePolicy`, `PassRole` scoped to `role/amai-*` and `role/service-role/amai-*`.

---

## 3. Recommended Least-Privilege Runtime Permissions

Attach [`iam/least-privilege/amai-runtime-policy.json`](file:///Users/manirajsrikoti/amai-aws-repo/iam/least-privilege/amai-runtime-policy.json) to standard AMAI Lambdas instead of `AmazonDynamoDBFullAccess` / `AWSLambda_FullAccess`:
- **CloudWatch Logs:** `logs:CreateLogGroup`, `CreateLogStream`, `PutLogEvents` on `/aws/lambda/amai-*`
- **Bedrock:** `bedrock:InvokeModel`, `InvokeModelWithResponseStream` on `amazon.nova-*` & inference profiles
- **DynamoDB:** `GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`, `Scan` scoped to `amai-*` and `mani`
- **S3:** `GetObject`, `PutObject`, `ListBucket` scoped to `amai-pdfs-maniraj` and `amai-frontend-maniraj`
- **Lambda:** `lambda:InvokeFunction` scoped to `function:amai-*`
- **Location / Chime / SNS:** `geo:SearchPlaceIndexForText`, `chime:CreateSipMediaApplicationCall`, `chime:UpdateSipMediaApplicationCall`, `sns:Publish`

> Keep elevated `lambda:UpdateFunctionCode` / `iam:CreateRole` / `apigateway:*` permissions isolated to dedicated roles for `amai-self-healing-agent` and `amai-creator-agent` only.
