-- AMAI DynamoDB -> Supabase PostgreSQL Schema Migration
-- Generated from exported AWS DynamoDB schemas (22 tables)

CREATE TABLE IF NOT EXISTS public."amai-ab-tests" (
  "customerId" TEXT NOT NULL,
  "contentId" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "contentId")
);
CREATE INDEX IF NOT EXISTS idx_amai_ab_tests_data_gin ON public."amai-ab-tests" USING GIN (data);
ALTER TABLE public."amai-ab-tests" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-agent-history" (
  "function_name" TEXT NOT NULL,
  "timestamp" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("function_name", "timestamp")
);
CREATE INDEX IF NOT EXISTS idx_amai_agent_history_data_gin ON public."amai-agent-history" USING GIN (data);
ALTER TABLE public."amai-agent-history" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-agent-locks" (
  "function_name" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("function_name")
);
CREATE INDEX IF NOT EXISTS idx_amai_agent_locks_data_gin ON public."amai-agent-locks" USING GIN (data);
ALTER TABLE public."amai-agent-locks" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-analytics" (
  "customerId" TEXT NOT NULL,
  "timestamp" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "timestamp")
);
CREATE INDEX IF NOT EXISTS idx_amai_analytics_data_gin ON public."amai-analytics" USING GIN (data);
ALTER TABLE public."amai-analytics" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-brand-voices" (
  "customerId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "createdAt")
);
CREATE INDEX IF NOT EXISTS idx_amai_brand_voices_data_gin ON public."amai-brand-voices" USING GIN (data);
ALTER TABLE public."amai-brand-voices" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-calls" (
  "call_id" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("call_id")
);
CREATE INDEX IF NOT EXISTS idx_amai_calls_data_gin ON public."amai-calls" USING GIN (data);
ALTER TABLE public."amai-calls" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-competitor-cache" (
  "cacheKey" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("cacheKey")
);
CREATE INDEX IF NOT EXISTS idx_amai_competitor_cache_data_gin ON public."amai-competitor-cache" USING GIN (data);
ALTER TABLE public."amai-competitor-cache" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-conversations" (
  "phoneNumber" TEXT NOT NULL,
  "timestamp" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("phoneNumber", "timestamp")
);
CREATE INDEX IF NOT EXISTS idx_amai_conversations_data_gin ON public."amai-conversations" USING GIN (data);
ALTER TABLE public."amai-conversations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-creator-learned-tasks" (
  "command" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("command")
);
CREATE INDEX IF NOT EXISTS idx_amai_creator_learned_tasks_data_gin ON public."amai-creator-learned-tasks" USING GIN (data);
ALTER TABLE public."amai-creator-learned-tasks" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-critic" (
  "customerId" TEXT NOT NULL,
  "timestamp" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "timestamp")
);
CREATE INDEX IF NOT EXISTS idx_amai_critic_data_gin ON public."amai-critic" USING GIN (data);
ALTER TABLE public."amai-critic" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-customers" (
  "phone" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("phone")
);
CREATE INDEX IF NOT EXISTS idx_amai_customers_data_gin ON public."amai-customers" USING GIN (data);
ALTER TABLE public."amai-customers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-insights" (
  "customerId" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId")
);
CREATE INDEX IF NOT EXISTS idx_amai_insights_data_gin ON public."amai-insights" USING GIN (data);
ALTER TABLE public."amai-insights" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-memory" (
  "primaryKey" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("primaryKey")
);
CREATE INDEX IF NOT EXISTS idx_amai_memory_data_gin ON public."amai-memory" USING GIN (data);
ALTER TABLE public."amai-memory" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-pdfs" (
  "business_name" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("business_name")
);
CREATE INDEX IF NOT EXISTS idx_amai_pdfs_data_gin ON public."amai-pdfs" USING GIN (data);
ALTER TABLE public."amai-pdfs" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-performance" (
  "customerId" TEXT NOT NULL,
  "postedAt" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "postedAt")
);
CREATE INDEX IF NOT EXISTS idx_amai_performance_data_gin ON public."amai-performance" USING GIN (data);
ALTER TABLE public."amai-performance" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-research" (
  "customerId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "type")
);
CREATE INDEX IF NOT EXISTS idx_amai_research_data_gin ON public."amai-research" USING GIN (data);
ALTER TABLE public."amai-research" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-social-content" (
  "customerId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "createdAt")
);
CREATE INDEX IF NOT EXISTS idx_amai_social_content_data_gin ON public."amai-social-content" USING GIN (data);
ALTER TABLE public."amai-social-content" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-strategy" (
  "customerId" TEXT NOT NULL,
  "timestamp" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "timestamp")
);
CREATE INDEX IF NOT EXISTS idx_amai_strategy_data_gin ON public."amai-strategy" USING GIN (data);
ALTER TABLE public."amai-strategy" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-tool-idempotency" (
  "idempotencyKey" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("idempotencyKey")
);
CREATE INDEX IF NOT EXISTS idx_amai_tool_idempotency_data_gin ON public."amai-tool-idempotency" USING GIN (data);
ALTER TABLE public."amai-tool-idempotency" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-user-tokens" (
  "userId" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("userId")
);
CREATE INDEX IF NOT EXISTS idx_amai_user_tokens_data_gin ON public."amai-user-tokens" USING GIN (data);
ALTER TABLE public."amai-user-tokens" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."amai-writer-performance" (
  "customerId" TEXT NOT NULL,
  "contentId" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("customerId", "contentId")
);
CREATE INDEX IF NOT EXISTS idx_amai_writer_performance_data_gin ON public."amai-writer-performance" USING GIN (data);
ALTER TABLE public."amai-writer-performance" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."mani" (
  "phone" TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("phone")
);
CREATE INDEX IF NOT EXISTS idx_mani_data_gin ON public."mani" USING GIN (data);
ALTER TABLE public."mani" ENABLE ROW LEVEL SECURITY;
