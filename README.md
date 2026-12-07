# AMAI — Autonomous Marketing AI Platform (Local + Supabase + Vercel + AWS)

This repository is a complete local mirror and runnable multi-target codebase of your AWS account (`095192198510`, region `us-east-1`). Every Lambda function, layer, S3 bucket, DynamoDB schema & data snapshot, API Gateway config, IAM policy, CloudWatch alarm, and EventBridge schedule has been exported, studied, and organized here.

---

## 1. Architecture Overview ("What You Built")

```mermaid
flowchart LR
  User["User Browser (frontend/)"] -->|"POST /api/chat"| Orch["amai-orchestrator-agent"]
  Orch -->|"Sales intake (inline or agent)"| Sales["amai-sales-agent"]
  Orch -->|"Market metrics + knowledge.json"| Rag["amai-rag / amai-rag-agent"]
  Orch -->|"Live web trends"| Web["amai-websearch / amai-novasearch"]
  Orch -->|"Local competitors (Serper / Location)"| Comp["amai-competitor-agent / amai-mcp-tools"]
  Orch -->|"Strategy HTML/PDF"| ChatPDF["amai-chat-v2 / amai-pdf-agent"]
  Orch -->|"Follow-up call"| Call["amai-call-agent -> amai-chime-call"]

  User -->|"Instagram OAuth"| Auth["amai-auth-handler"]
  Batch["amai-daily-batch"] --> Planner["amai-social-planner"]
  Batch --> Writer["amai-social-writer"]
  Batch --> Analytics["amai-analytics-agent"]
  Batch --> Poster["amai-social-poster"]
  WA["amai-whatsapp-approval"] -->|"APPROVE"| Poster
  WA -->|"EDIT"| Writer

  Alarms["15 CloudWatch Alarms"] --> SNS["SNS: amai-agent-notifications (0 subs)"]
  Heal["amai-self-healing-agent"] -.->|"Auto-fix Lambdas"| Orch
```

---

## 2. Repository Structure

```text
amai-aws-repo/
├── README.md                     # This file — system map & "what is what"
├── DEPLOY_AWS.md                 # Complete guide to redeploy back to AWS
├── DEPLOY_VERCEL_SUPABASE.md     # Complete guide for Local + Supabase + Vercel
├── PERMISSIONS.md                # Current IAM audit + least-privilege + deployer permissions
├── .env                          # Real API keys & Supabase URL (GITIGNORED)
├── .env.example                  # Safe template for git
├── frontend/                     # Static UI from s3://amai-frontend-maniraj (6 HTML pages)
├── lambdas/                      # All 28 AWS Lambda functions organized by domain
│   ├── core/                     # 5 core orchestration, chat-pdf, memory, auth, self-healing
│   ├── social-pipeline/          # 9 social media planning, writing, posting, analytics, creator
│   ├── research-and-rag/         # 8 RAG, search, competitor intel, MCP tools, PDF agent
│   └── voice-and-messaging/      # 6 Chime voice calls, sales agent, WhatsApp approval/agent
├── layers/                       # Custom Lambda layer: boto3-compatible-v1
├── local-server/                 # Express + Python runner hosting everything on localhost:3000
├── api/                          # Vercel Serverless Functions (/api/chat, /api/health, etc.)
├── vercel.json                   # Vercel build & function bundling configuration
├── shared/runtime/               # Transparent AWS SDK shims (DynamoDB->Supabase, Local S3, Local Lambda)
├── supabase/                     # PostgreSQL SQL migrations + DynamoDB-to-Supabase data importer
├── infra/                        # Raw AWS exports (API Gateway, 22 DynamoDB schemas/data, S3, CloudWatch, Scheduler)
├── iam/                          # Exported IAM snapshot + scoped least-privilege policies
├── s3-assets/                    # Downloaded contents of all 5 S3 buckets
└── scripts/                      # test-local.js & redeploy-aws.sh
```

---

## 3. Lambda Functions Inventory (28 Functions)

### `lambdas/core/` (5)
| Function | Runtime | Role | Purpose |
|---|---|---|---|
| `amai-orchestrator-agent` | `nodejs24.x` | `amai-voice-role` | Main `/chat` backend. Collects 6 business fields (`business_name`, `products`, `city`, `phone`, `budget`, `goal`), manages `amai-memory` locks, calls RAG/websearch/competitor/PDF/call pipelines. |
| `amai-chat-v2` | `python3.14` | `amai-lambda-role` | Strategy HTML/PDF generator (`action="generate_pdf_only"`). Renders `template.html` and saves to `amai-pdfs-maniraj/strategies/`. |
| `amai-memory-agent` | `nodejs20.x` | `amai-voice-role` | Reads/writes `amai-memory`, `amai-insights`, and `amai-performance`, extracts insights via Bedrock. |
| `amai-auth-handler` | `nodejs20.x` | `amai-voice-role` | Instagram Login OAuth callback (Function URL + `/auth/instagram/callback`). Exchanges code for 60-day token and stores in `amai-user-tokens`. |
| `amai-self-healing-agent` | `nodejs20.x` | `amai-voice-role` | Reads CloudWatch logs for broken Lambdas, generates Bedrock code fixes, validates & deploys new zip, logs to `amai-agent-history` / `amai-agent-locks`. |

### `lambdas/social-pipeline/` (9)
| Function | Runtime | Purpose |
|---|---|---|
| `amai-daily-batch` | `nodejs20.x` | Iterates connected users in `amai-user-tokens`, checks optimal schedule via `amai-analytics-agent`, plans, writes, and auto-posts content. |
| `amai-social-planner` | `nodejs24.x` | Generates daily social post themes/angles using Bedrock and `amai-memory`. |
| `amai-social-writer` | `nodejs24.x` | Writes Instagram captions, hashtags, and A/B test variants (`amai-ab-tests`, `amai-brand-voices`, `amai-writer-performance`). |
| `amai-social-poster` | `nodejs24.x` | Publishes posts to Instagram Graph API and updates `amai-social-content`. |
| `amai-creator-agent` | `nodejs20.x` | Meta-agent capable of provisioning AWS resources (Lambdas, S3, API Gateway, IAM roles, EventBridge) and caching learned tasks in `amai-creator-learned-tasks`. |
| `amai-critic-agent` | `nodejs20.x` | Scores & auto-improves drafted social content (`amai-critic`). |
| `amai-strategist-agent` | `nodejs20.x` | Builds weekly posting strategies (`amai-strategy`). |
| `amai-analytics-agent` | `nodejs20.x` | Computes optimal posting schedules & detects anomalies (`amai-analytics`). |
| `amai-insights-puller` | `nodejs20.x` | Pulls Instagram engagement metrics for posted content into `amai-performance`. |

### `lambdas/research-and-rag/` (8)
| Function | Runtime | Purpose |
|---|---|---|
| `amai-researcher-agent` | `nodejs20.x` | Runs concurrent Serper + Bedrock research and caches in `amai-research`. |
| `amai-competitor-agent` | `nodejs24.x` | Analyzes local competitors via Serper / AWS Location / Bedrock and caches in `amai-competitor-cache`. |
| `amai-novasearch` | `nodejs24.x` | Bedrock `ConverseCommand` search helper using Nova grounding. |
| `amai-websearch` | `nodejs24.x` | Bedrock `ConverseCommand` web trend search helper. |
| `amai-mcp-tools` | `nodejs24.x` | Tool gateway supporting Serper search, AWS Location (`AMAI-PlaceIndex`), Bedrock, SES, and `amai-tool-idempotency`. |
| `amai-rag` | `nodejs18.x` | Loads `knowledge/knowledge.json` from `amai-pdfs-maniraj` (or local `s3-assets/`) and calculates channel ROI/CAC/LTV metrics. |
| `amai-rag-agent` | `python3.14` | Python wrapper delegating to `amai-rag`. |
| `amai-pdf-agent` | `python3.14` | Python strategy formatter/wrapper. |

### `lambdas/voice-and-messaging/` (6)
| Function | Runtime | Purpose |
|---|---|---|
| `amai-call-agent` | `python3.14` | Schedules/triggers outbound calls. |
| `amai-chime-call` | `nodejs18.x` | Initiates outbound Amazon Chime SDK SIP Media Application calls. |
| `amai-chime-control` | `nodejs18.x` | Handles Chime call state/control events & Bedrock responses. |
| `amai-sales-agent` | `python3.14` | Bedrock-powered conversational sales intake agent (used when `SALES_AGENT=amai-sales-agent`). |
| `amai-whatsapp-agent` | `python3.14` | WhatsApp helper delegating to `amai-mcp-tools`. |
| `amai-whatsapp-approval` | `nodejs20.x` | Meta WhatsApp Cloud API webhook (Function URL). Handles `APPROVE`, `EDIT <notes>`, and `SKIP` replies. |

---

## 4. APIs, Frontend, Storage & Monitoring

- **API Gateway (`amai-api`, ID `3lzc3vjbxi`, stage `prod`):**
  - `POST /chat` → `amai-orchestrator-agent`
  - `GET /auth/instagram/callback` → `amai-auth-handler`
  - `POST /create-vpc` → *Unwired placeholder resource (no Lambda integration)*
- **Lambda Function URLs:**
  - `amai-auth-handler`: `https://bftinpj2m55kdlxexopw73uswe0kgolx.lambda-url.us-east-1.on.aws/`
  - `amai-whatsapp-approval`: Function URL enabled for Meta WhatsApp webhook
- **Frontend (`frontend/`, from `s3://amai-frontend-maniraj`):**
  - `index.html`, `choose.html`, `chat.html`, `amai.html`, `connect.html`, `phone_call.html`
  - Updated to automatically call `/api/...` when running on `localhost` or `*.vercel.app`, and AWS API Gateway when hosted on S3.
- **S3 Buckets (5 total, downloaded to `s3-assets/` + `frontend/`):**
  - `amai-frontend-maniraj` (6 HTML files)
  - `amai-pdfs-maniraj` (40 files: `knowledge/knowledge.json` + 39 generated HTML strategies)
  - `bedrock-video-generation-us-east-1-wu3att` (2 files)
  - `cdk-hnb659fds-assets-095192198510-us-east-1` (7 CDK bootstrap assets)
  - `manirajsrikoti` (1,136 files including `vellum-assistant`)
- **DynamoDB (22 tables, 331 items total):** All schemas exported in `infra/dynamodb/schemas/`, all items exported in `infra/dynamodb/data/`, and **all 22 tables + 331 items migrated to Supabase PostgreSQL**.

---

## 5. Stale / Broken Items Found in AWS

1. **CloudWatch Alarms → Empty SNS Topic:** All 15 alarms (`amai-*-errors`) are in `INSUFFICIENT_DATA` and publish to `arn:aws:sns:us-east-1:095192198510:amai-agent-notifications`, which currently has **0 subscriptions**. Two alarms (`amai-amai-test-function-errors`, `amai-amai-test-simple-errors`) point to deleted test Lambdas.
2. **EventBridge Schedules:** 6 `amai-call-*` schedules target `amai-phone-call`, which does not exist in your current 28 Lambdas (replaced by `amai-call-agent` / `amai-chime-call`).
3. **`phone_call.html`:** Originally had `"YOUR_API_GATEWAY_URL_HERE/initiate-call"` placeholder (now auto-routed to `/api/initiate-call` locally and on Vercel).
4. **CloudWatch Log Retention:** Almost all 41 log groups (6.61 MB) have retention set to `Never expire`.
5. **Hardcoded Placeholder in `amai-self-healing-agent`:** `SLACK_WEBHOOK_URL` is set to `https://hooks.slack.com/services/YOUR/REAL/WEBHOOK`.
