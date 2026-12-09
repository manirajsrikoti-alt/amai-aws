-- AMAI Phase 2 Schema: pgvector, Media Vault, Leads/Outcomes Attribution, Usage Ledger, Client Blueprints & Indexes

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Missing cache table referenced by amai-social-writer
CREATE TABLE IF NOT EXISTS public."amai-hashtag-cache" (
  "cacheKey" TEXT NOT NULL PRIMARY KEY,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public."amai-hashtag-cache" ENABLE ROW LEVEL SECURITY;

-- 2. WhatsApp / Onboarding Media Vault
CREATE TABLE IF NOT EXISTS public."amai-media-assets" (
  "assetId" TEXT NOT NULL PRIMARY KEY,
  "customerId" TEXT NOT NULL,
  "mediaType" TEXT NOT NULL DEFAULT 'image',
  "s3Key" TEXT NOT NULL,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_media_assets_customer ON public."amai-media-assets" ("customerId", updated_at DESC);
ALTER TABLE public."amai-media-assets" ENABLE ROW LEVEL SECURITY;

-- 3. Lead Capture & Intent Scoring
CREATE TABLE IF NOT EXISTS public."amai-leads" (
  "leadId" TEXT NOT NULL PRIMARY KEY,
  "customerId" TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'whatsapp',
  "senderId" TEXT,
  "intentScore" DOUBLE PRECISION DEFAULT 0.5,
  "intentLabel" TEXT DEFAULT 'warm',
  status TEXT NOT NULL DEFAULT 'new',
  "sourcePostId" TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_leads_customer_status ON public."amai-leads" ("customerId", status, updated_at DESC);
ALTER TABLE public."amai-leads" ENABLE ROW LEVEL SECURITY;

-- 4. Closed-Loop Revenue Attribution
CREATE TABLE IF NOT EXISTS public."amai-outcomes" (
  "outcomeId" TEXT NOT NULL PRIMARY KEY,
  "customerId" TEXT NOT NULL,
  "leadId" TEXT,
  "postId" TEXT,
  "adId" TEXT,
  "outcomeType" TEXT NOT NULL DEFAULT 'inquiry',
  "revenueInr" NUMERIC NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_outcomes_customer_time ON public."amai-outcomes" ("customerId", updated_at DESC);
ALTER TABLE public."amai-outcomes" ENABLE ROW LEVEL SECURITY;

-- 5. FinOps Per-Tenant Usage & Quota Ledger
CREATE TABLE IF NOT EXISTS public."amai-usage-ledger" (
  "usageId" TEXT NOT NULL PRIMARY KEY,
  "customerId" TEXT NOT NULL,
  category TEXT NOT NULL,
  units NUMERIC NOT NULL DEFAULT 1,
  "estimatedCostUsd" NUMERIC NOT NULL DEFAULT 0,
  "monthKey" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_usage_customer_month ON public."amai-usage-ledger" ("customerId", "monthKey");
ALTER TABLE public."amai-usage-ledger" ENABLE ROW LEVEL SECURITY;

-- 6. Field Deployment Client Blueprints (AMAI Deployed)
CREATE TABLE IF NOT EXISTS public."amai-blueprints" (
  "customerId" TEXT NOT NULL PRIMARY KEY,
  vertical TEXT NOT NULL DEFAULT 'local_smb',
  "brandKit" JSONB NOT NULL DEFAULT '{}'::jsonb,
  connectors JSONB NOT NULL DEFAULT '{}'::jsonb,
  quotas JSONB NOT NULL DEFAULT '{"monthly_ai_videos": 4, "daily_posts": 1}'::jsonb,
  "approvalMode" TEXT NOT NULL DEFAULT 'whatsapp',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public."amai-blueprints" ENABLE ROW LEVEL SECURITY;

-- 7. Semantic Vector Store (RAG playbooks, shop FAQs/menus, winning hooks)
CREATE TABLE IF NOT EXISTS public."amai-knowledge-vectors" (
  id TEXT NOT NULL PRIMARY KEY,
  "customerId" TEXT NOT NULL DEFAULT 'global',
  namespace TEXT NOT NULL DEFAULT 'playbook',
  content TEXT NOT NULL,
  embedding vector(1024),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_knowledge_vectors_ns ON public."amai-knowledge-vectors" ("customerId", namespace);
ALTER TABLE public."amai-knowledge-vectors" ENABLE ROW LEVEL SECURITY;

-- 8. Expression Indexes on Existing High-Traffic Tables (Replace Full Scans)
CREATE INDEX IF NOT EXISTS idx_social_content_status ON public."amai-social-content" ((data->>'status'), (data->>'postedAt'));
CREATE INDEX IF NOT EXISTS idx_performance_type ON public."amai-performance" ("customerId", (data->>'type'));
CREATE INDEX IF NOT EXISTS idx_memory_updated ON public."amai-memory" (updated_at DESC);
