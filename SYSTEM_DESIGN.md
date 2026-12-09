# AMAI — Target System Architecture ("Modular Monolith + Async Media/ML Plane")

## 1. Architectural Verdict: Which Architecture Suits AMAI Best?

| Candidate Architecture | Verdict | Why |
|---|---|---|
| **28 Microservice Lambdas (Current State)** | **Too Fragmented** | Cross-Lambda payload drift (`amai-rag-agent`, `amai-call-agent`), double cold starts, sequential 29s/300s timeout bottlenecks. |
| **Pure Monolith on One VM (e.g., OpenClaw/Hermes daemon)** | **Doesn't Scale Media/HTTP** | Single machine chokes on concurrent FFmpeg/video renders and lacks serverless HTTP elasticity. |
| **Pure Serverless Only (Vercel/Lambda only)** | **Fails on Video & ML** | 60s–300s timeouts and read-only filesystems break video rendering, Whisper captions, and ML model training. |
| **Modular Monolith Control Plane + Async Worker & GPU Plane (Recommended)** | **Best Fit for AMAI** | 1 TypeScript/Node API core (zero cross-Lambda drift), 1 event queue for multi-tenant scale, and 1 containerized Python/Remotion worker for video & ML. |

---

## 2. High-Level System Diagram

```mermaid
flowchart TB
  subgraph Clients["Clients (Zero-Dashboard First)"]
    Web["Web App (chat / connect / call)"]
    WA["WhatsApp Cloud API (Owner + Buyers)"]
    IG["Instagram Graph API (Posts, Reels, DMs)"]
    Voice["Voice SIP (Chime / Exotel)"]
    MCP["Field Ops & Partner Clients (REST / MCP)"]
  end

  subgraph Core["Control Plane: Modular Monolith (Node.js / TypeScript on Vercel or AWS Lambda)"]
    Edge["Edge Security: TLS 1.2+, Rate Limit, HMAC Verify, OAuth State"]
    Router["API & Webhook Gateway (<50ms Ack)"]
    ModOrch["Module 1: Onboarding & Strategy (SSE + Parallel Fan-Out)"]
    ModSocial["Module 2: Social Planner / Writer / Critic"]
    ModSales["Module 3: 24/7 Lead Closer (IG DM + WA + Voice)"]
    ModMcp["Module 4: Partner REST API + Streamable HTTP MCP"]
  end

  subgraph Bus["Event & Workflow Backbone (Inngest / SQS)"]
    Q1["Tenant Fan-Out Queue (1 job per customer)"]
    Q2["Approval Wait/Resume (APPROVE / EDIT / BOOST)"]
    Q3["Media & ML Job Queue + DLQ"]
  end

  subgraph Worker["Compute Plane: Media & ML Service (Modal / ECS / RunPod)"]
    Media["Media Engine: Remotion + FFmpeg + Whisper + Nova Reel/Higgsfield"]
    ML["ML Engine: LightGBM Scorer + Prophet Forecaster + Bandit"]
  end

  subgraph Data["Shared State & Storage Core"]
    Supa["Supabase Postgres (6543 Pooler / 5432 Worker) + RLS + pgvector"]
    S3["Private S3 Bucket (Pre-Signed URLs Only)"]
  end

  Clients --> Edge --> Router
  Router --> ModOrch
  Router --> ModSocial
  Router --> ModSales
  Router --> ModMcp

  Router -->|"enqueue async"| Bus
  ModSocial --> Bus
  Bus --> Worker

  Core <--> Data
  Worker <--> Data
```

---

## 3. Target Repository Layout (Clean Consolidation of Your 28 Lambdas)

```text
amai/
├── apps/
│   ├── control-plane/             # Single Node.js/TypeScript Modular Monolith
│   │   ├── gateway/               # Express + Vercel adapter, HMAC verify, rate limit, SSE
│   │   ├── modules/
│   │   │   ├── onboarding/        # Replaces orchestrator + rag + competitor + websearch
│   │   │   ├── social/            # Replaces daily-batch, planner, writer, critic, poster, insights
│   │   │   ├── sales-closer/      # 24/7 IG DM + WhatsApp + Voice lead handler
│   │   │   ├── auth/              # Instagram OAuth + encrypted token vault
│   │   │   └── mcp-api/           # Public REST API + Streamable HTTP MCP Server
│   │   └── workflows/             # Durable step definitions (Inngest / SQS handlers)
│   │
│   └── media-ml-worker/           # Dedicated Containerized Python + Node Compute Service
│       ├── media/                 # Remotion templates, FFmpeg pipeline, Whisper, Satori PNGs
│       │   └── providers/         # Nova Reel / Higgsfield / fal.ai / FLUX adapters
│       └── ml/                    # LightGBM Reel/Lead/Churn scorers, Prophet seasonality, SHAP
│
├── frontend/                      # Static UI / Next.js thin client
├── supabase/                      # Migrations, RLS, pgvector schemas, pg_cron TTL jobs
└── infra/                         # AWS S3, IAM least-privilege, CloudWatch, ECS/Modal config
```

---

## 4. Client–Server Communication Protocol Design

1. **Web Chat (`frontend/chat.html` ↔ `/api/chat`):**
   - **Protocol:** `POST` over HTTPS with **Server-Sent Events (SSE)**.
   - **Why:** Streams real-time progress (*"Scanning Hyderabad competitors…"* → *"Calculating ₹ ROI…"*) without WebSocket state or 29s API Gateway timeouts.
2. **Meta Webhooks (WhatsApp & Instagram DMs):**
   - **Protocol:** Async Webhook Ack (`<50ms` `200 OK` after `X-Hub-Signature-256` verification) → Queue → Worker processes message/media and calls Meta Graph API outbound.
3. **Control Plane ↔ Media/ML Worker:**
   - **Protocol:** Asynchronous Queue for rendering/training (`10s–120s`), and synchronous internal HTTPS (`<20ms`) ONLY for lightweight LightGBM scoring endpoints (`POST /ml/score-draft`, `POST /ml/score-lead`).
4. **Control Plane ↔ Supabase PostgreSQL:**
   - **Serverless (`apps/control-plane`):** Transaction Pooler (`port 6543`) so traffic spikes never exhaust DB connections.
   - **Workers (`apps/media-ml-worker`):** Direct/Session connection (`port 5432`).

---

## 5. End-to-End Request Lifecycles

### Flow A: Onboarding & Instant Audit (`<10s`)
1. User sends Business Name + City + Phone on `chat.html` or WhatsApp.
2. `modules/onboarding` runs `Promise.allSettled([ragMetrics, localCompetitors, webTrends])` in parallel inside one TypeScript process (zero cross-Lambda cold starts).
3. Renders strategy HTML → stores in **Private S3** → returns **Pre-Signed URL** + 3 sample post previews.

### Flow B: Snap-to-Reel Pipeline (Human-in-the-Loop)
1. Shop owner texts a raw 8s video or photo on WhatsApp (`"Weekend ₹299 combo"`).
2. `gateway` verifies Meta signature → stores raw file in Private S3 (`amai-media-assets`) → replies `200 OK` immediately.
3. `workflows` enqueues a job to `media-ml-worker`:
   - Writes script/hook → scores hook with **LightGBM Reel Scorer** → renders 1080×1920 MP4 via **FFmpeg + Whisper + Remotion** (or 5s Image-to-Video via **Nova Reel / Higgsfield** if photo-only).
4. Worker uploads rendered MP4 to Private S3 → sends WhatsApp preview to owner and **pauses workflow** waiting for `APPROVE`, `EDIT <note>`, or `BOOST 500`.
5. Owner replies `APPROVE` → workflow resumes → publishes to Instagram via Graph API → schedules `amai-insights-puller` at `+1h`, `+6h`, `+24h`.

### Flow C: 24/7 Lead Capture & Attribution
1. Buyer DMs on Instagram or clicks a Meta Ad → `modules/sales-closer` retrieves shop menu/pricing via **`pgvector`**, scores lead intent (`Hot/Warm/Low`), replies in Hinglish/regional language, and logs `amai-leads` + `amai-outcomes` linked to the source `post_id` / `ad_id`.
2. Every Monday 9 AM IST, `workflows` aggregates `amai-outcomes` per tenant and sends the **Monday ROI WhatsApp Report**.

---

## 6. Why This Design Works From 5 Customers to 100,000+ Customers
- **At 5 customers:** Run `control-plane` on Vercel Free/Hobby + `media-ml-worker` locally or on one cheap container + Supabase Free tier (`~$0–$20/month` fixed cost).
- **At 1,000 customers:** `control-plane` auto-scales on Vercel/Lambda; `Bus` fans out 1,000 daily jobs smoothly; `media-ml-worker` autoscales workers horizontally based on queue depth; Supabase Transaction Pooler handles concurrent DB writes.
- **At 100,000 customers:** Data in `amai-outcomes` + `amai-performance` trains verticalized ML models (`LightGBM`, `Prophet`, LoRA Hinglish sales models) without changing a single core API contract.
