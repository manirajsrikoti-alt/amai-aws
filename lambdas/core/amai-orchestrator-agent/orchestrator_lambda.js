/**
 * amai-orchestrator-agent — UNIFIED VERSION
 * ─────────────────────────────────────────────────────────────
 * Merges the DEFINITIVE version (v1) and FULL AGENTIC version (v2).
 *
 * Architecture:
 *  - If sub-agents (sales / rag / pdf / call) are configured via env
 *    vars, delegates to them (agentic mode).
 *  - If sub-agents are missing, falls back to inline logic (direct mode).
 *  - All safety guards from v1 are preserved regardless of mode:
 *      • session_id stable memory key
 *      • phone key migration after extraction
 *      • hasValue() null guard
 *      • atomic DynamoDB PDF lock
 *      • regex fast-path for phone + budget
 *      • structured JSON logs
 *
 * REQUIRED ENV VARS:
 *  AWS_REGION      (default: us-east-1)
 *  MEMORY_TABLE    (default: amai-memory)
 *  BEDROCK_MODEL   (default: amazon.nova-micro-v1:0)
 *  PDF_BUCKET      (default: amai-pdfs-maniraj)
 *
 * OPTIONAL ENV VARS (enables agentic mode per-agent):
 *  SALES_AGENT     → delegates extraction + question to amai-sales-agent
 *  RAG_AGENT       → delegates market insights to amai-rag
 *  PDF_AGENT       → delegates PDF generation to amai-pdf-agent
 *  CALL_AGENT      → delegates phone call to amai-call-agent
 *
 *  PDF_LAMBDA      → fallback PDF generator (default: amai-chat-v2)
 *  CALL_LAMBDA     → fallback call trigger  (default: amai-omni-call)
 */

"use strict";

const crypto = require("crypto");
const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { DynamoDBClient, PutItemCommand, QueryCommand, DeleteItemCommand } = require("@aws-sdk/client-dynamodb");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");

// ── CONFIG ────────────────────────────────────────────────────
const REGION        = process.env.AWS_REGION    || "us-east-1";
const MEMORY_TABLE  = process.env.MEMORY_TABLE  || "amai-memory";
const BEDROCK_MODEL = process.env.BEDROCK_MODEL || "amazon.nova-micro-v1:0";
const PDF_BUCKET    = process.env.PDF_BUCKET    || "amai-pdfs-maniraj";

// Sub-agents (optional — enables agentic mode when set)
const SALES_AGENT = process.env.SALES_AGENT || "";
const RAG_AGENT   = process.env.RAG_AGENT   || "";
const PDF_AGENT   = process.env.PDF_AGENT   || "";
const CALL_AGENT  = process.env.CALL_AGENT  || "";

// Fallback direct Lambdas (used when sub-agents not configured)
const PDF_LAMBDA  = process.env.PDF_LAMBDA  || "amai-chat-v2";
const CALL_LAMBDA = process.env.CALL_LAMBDA || "amai-chime-call";
const RAG_LAMBDA  = process.env.RAG_LAMBDA  || "amai-rag";
const MCP_TOOLS_LAMBDA = process.env.MCP_TOOLS_LAMBDA || "amai-mcp-tools";
const WEB_SEARCH_LAMBDA = process.env.WEB_SEARCH_LAMBDA || "amai-websearch";
const COMPETITOR_AGENT  = process.env.COMPETITOR_AGENT  || "amai-competitor-agent";

const REQUIRED_FIELDS = ["business_name", "products", "city", "phone", "budget", "goal"];

const CORS_HEADERS = {
  "Content-Type":                "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
};

// ── LAZY CLIENTS ──────────────────────────────────────────────
let _bedrock, _dynamo, _lambda;
const bedrock = () => (_bedrock ||= new BedrockRuntimeClient({ region: REGION }));
const dynamo  = () => (_dynamo  ||= new DynamoDBClient({ region: REGION }));
const λ       = () => (_lambda  ||= new LambdaClient({ region: REGION }));

// ── LOGGING ───────────────────────────────────────────────────
function clog(level, msg, extra = {}) {
  const out = JSON.stringify({ level, msg, ...extra, ts: new Date().toISOString() });
  level === "error" ? console.error(out) : console.log(out);
}

// Log mode on cold start so CloudWatch shows which agents are active
clog("info", "Orchestrator cold start", {
  mode: {
    sales: SALES_AGENT ? `agent:${SALES_AGENT}` : "inline",
    rag:   RAG_AGENT   ? `agent:${RAG_AGENT}`   : `lambda:${RAG_LAMBDA}`,
    pdf:   PDF_AGENT   ? `agent:${PDF_AGENT}`   : `lambda:${PDF_LAMBDA}`,
    call:  CALL_AGENT  ? `agent:${CALL_AGENT}`  : `lambda:${CALL_LAMBDA}`,
  },
});

// ════════════════════════════════════════════════════════════
// MAIN HANDLER
// ════════════════════════════════════════════════════════════
exports.handler = async (event) => {
  const traceId = event.trace_id || crypto.randomUUID();
  clog("info", "Invoked", { traceId, preview: JSON.stringify(event).slice(0, 300) });

  // OPTIONS preflight
  if (event.httpMethod === "OPTIONS" ||
      event.requestContext?.http?.method === "OPTIONS") {
    return respond(200, { message: "ok" });
  }

  // ── Parse request ─────────────────────────────────────────
  let userMessage, rawPhone, clientSessionId;
  try {
    const body = event.body
      ? (typeof event.body === "string" ? JSON.parse(event.body) : event.body)
      : event;
    userMessage     = (body.message    || body.userMessage || "").trim();
    rawPhone        = (body.phone      || body.primaryKey  || "").trim();
    clientSessionId = (body.session_id || body.sessionId   || "").trim();
  } catch {
    return respond(400, { error: "Invalid request body" });
  }

  if (!userMessage) return respond(400, { error: "message cannot be empty" });

  // ── Resolve stable memory key ─────────────────────────────
  // Key priority: session_id (from frontend, stable from page load)
  //               → normalized phone (returning user, no session_id)
  //               → generated fallback (last resort, memory won't persist)
  const normalizedPhone = normalizePhone(rawPhone);
  const fallbackKey     = `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  if (!clientSessionId && !normalizedPhone) {
    clog("warn", "No session_id and no valid phone — memory won't persist across turns. Update frontend to send session_id.");
  }

  let memoryKey           = clientSessionId || normalizedPhone || fallbackKey;
  let conversationHistory = [];
  let businessInfo        = {};

  // Load memory using session_id first, then phone
  try {
    if (clientSessionId) {
      const m = await loadMemory(clientSessionId);
      conversationHistory = m.conversationHistory;
      businessInfo        = m.businessInfo;
    } else if (normalizedPhone) {
      const m = await loadMemory(normalizedPhone);
      conversationHistory = m.conversationHistory;
      businessInfo        = m.businessInfo;
    }
  } catch (err) {
    clog("warn", "Memory load failed — starting fresh", { err: err.message });
  }

  clog("info", "Memory loaded", { memoryKey, knownFields: Object.keys(businessInfo) });

  // Trust explicit phone from request body before any extraction
  if (normalizedPhone && !hasValue(businessInfo.phone)) {
    businessInfo.phone = normalizedPhone;
  }

  // ════════════════════════════════════════════════════════════
  // EXTRACTION — agentic mode OR inline
  // ════════════════════════════════════════════════════════════
  let agentQuestion = null;   // response text from sales agent (agentic mode)
  let agentNextField = null;  // which field agentQuestion asks about

  if (SALES_AGENT) {
    // ── AGENTIC: delegate to amai-sales-agent ────────────────
    clog("info", "Calling sales agent", { fn: SALES_AGENT });
    try {
      const salesRes    = await invokeLambda(SALES_AGENT, {
        message:              userMessage,
        user_id:              memoryKey,
        business_info:        businessInfo,
        conversation_history: conversationHistory.slice(-6),
        skip_save:            true,
      });
      const salesResult = unwrapPayload(salesRes);
      clog("info", "Sales agent response", { action: salesResult.action, missing: salesResult.missing_fields });

      // Merge business info returned by sales agent
      if (salesResult.business_info) {
        for (const f of REQUIRED_FIELDS) {
          if (hasValue(salesResult.business_info[f]) && !hasValue(businessInfo[f])) {
            businessInfo[f] = f === "phone"
              ? (normalizePhone(salesResult.business_info[f]) || salesResult.business_info[f])
              : salesResult.business_info[f];
          }
        }
      }

      // Capture the question & target field from the sales agent
      if (salesResult.response) {
        agentQuestion = salesResult.response;
        agentNextField = salesResult.next_field || null;
      }

    } catch (err) {
      clog("warn", "Sales agent failed — falling back to inline extraction", { err: err.message });
      // Fall through to inline extraction below
    }
  }

  // ── INLINE extraction (always runs — covers sales agent gaps ──
  // Runs in both modes: in agentic mode it fills any fields the sales
  // agent missed; in direct mode it handles everything.
  const missingBefore = REQUIRED_FIELDS.filter(f => !hasValue(businessInfo[f]));
  if (missingBefore.length > 0) {
    // 1. Regex fast-path (zero Bedrock cost)
    const regexResult = regexExtract(userMessage, missingBefore);
    for (const f of missingBefore) {
      if (hasValue(regexResult[f])) {
        businessInfo[f] = regexResult[f];
        clog("info", `Regex → ${f}`, { value: regexResult[f] });
      }
    }

    // 2. Bedrock for everything still missing
    const stillMissing = REQUIRED_FIELDS.filter(f => !hasValue(businessInfo[f]));
    if (stillMissing.length > 0) {
      const extracted = await extractWithBedrock(userMessage, businessInfo, stillMissing);
      clog("info", "Bedrock extraction", { extracted });
      for (const f of stillMissing) {
        if (hasValue(extracted[f])) businessInfo[f] = extracted[f];
      }
    }
  }

  // ── Session → phone key migration ────────────────────────
  // After extraction, if we now know the phone and are still on the
  // session key, write a copy under the phone key so returning users
  // (who send phone but no session_id) get continuity.
  if (clientSessionId && hasValue(businessInfo.phone)) {
    const resolvedPhone = normalizePhone(businessInfo.phone);
    if (resolvedPhone && resolvedPhone !== clientSessionId) {
      try {
        await saveMemory(resolvedPhone, conversationHistory, businessInfo);
        clog("info", "Synced session → phone key", { session: clientSessionId, phone: resolvedPhone });
      } catch (err) {
        clog("warn", "Phone key sync failed (non-fatal)", { err: err.message });
      }
    }
  }

  // ── Evaluate completeness ─────────────────────────────────
  const missingFields = REQUIRED_FIELDS.filter(f => !hasValue(businessInfo[f]));
  const isComplete    = missingFields.length === 0;

  clog("info", "Field status", {
    collected: REQUIRED_FIELDS.filter(f => hasValue(businessInfo[f])),
    missing:   missingFields,
    isComplete,
  });

  // ════════════════════════════════════════════════════════════
  // BRANCH A: Still collecting — ask next question
  // ════════════════════════════════════════════════════════════
  if (!isComplete) {
    // Only reuse sales agent's question if it matches the actual next missing field
    const validAgentQuestion = agentQuestion && (!agentNextField || agentNextField === missingFields[0]);
    const aiResponse = validAgentQuestion
      ? agentQuestion
      : await getNextQuestion(userMessage, conversationHistory, businessInfo, missingFields);

    conversationHistory.push({ role: "user",      content: userMessage  });
    conversationHistory.push({ role: "assistant", content: aiResponse });

    try { await saveMemory(memoryKey, conversationHistory, businessInfo); }
    catch (err) { clog("warn", "Memory save failed", { err: err.message }); }

    return respond(200, {
      response:         aiResponse,
      profile_complete: false,
      missing_fields:   missingFields,
      business_info:    businessInfo,
      phone:            memoryKey,
    });
  }

  // ════════════════════════════════════════════════════════════
  // BRANCH B: Already complete — follow-up chat
  // ════════════════════════════════════════════════════════════
  if (isComplete && businessInfo.pdf_generated && businessInfo.pipeline_status !== "failed") {
    const aiResponse = await getFollowUpResponse(userMessage, conversationHistory, businessInfo);
    conversationHistory.push({ role: "user",      content: userMessage  });
    conversationHistory.push({ role: "assistant", content: aiResponse });
    await saveMemory(memoryKey, conversationHistory, businessInfo);

    return respond(200, {
      response:         aiResponse,
      profile_complete: true,
      pdf_url:          businessInfo.pdf_url   || null,
      rag_response:     businessInfo.rag_response || null,
      rag_insights:     businessInfo.rag_insights || null,
      business_info:    businessInfo,
    });
  }

  // ════════════════════════════════════════════════════════════
  // BRANCH C: Profile just completed — full pipeline
  // ════════════════════════════════════════════════════════════
  clog("info", "Profile complete — running pipeline", { traceId, memoryKey });

  businessInfo.pipeline_status           = "generating";
  businessInfo.pdf_generation_started_at = new Date().toISOString();

  const wonLock = await tryAcquirePdfLock(memoryKey, conversationHistory, businessInfo);
  if (!wonLock) {
    clog("info", "Lost PDF lock — another invocation handling it", { traceId, memoryKey });
    return respond(200, {
      response:         "Your strategy is being prepared! You'll receive it shortly.",
      profile_complete: true,
      pdf_url:          null,
      trace_id:         traceId,
    });
  }

  try {

  // ── Step 0: whole-conversation synthesis ──────────────────
  // Placed AFTER the lock so only the invocation that actually proceeds
  // pays for this call, not every concurrent request that loses the lock.
  const synthesis = await synthesizeBusinessProfile(conversationHistory, businessInfo);
  const SOCIAL_ONLY_OVERRIDE = /only\s+(sell|sold|selling)\s+(through|via|on)\s+(instagram|whatsapp|facebook)|(instagram|whatsapp)\s+(and|&|\/)\s*(whatsapp|instagram)?\s*only|no\s+(physical\s+)?(shop|store|location)[^.]{0,40}(instagram|whatsapp)|(instagram|whatsapp)[^.]{0,40}no\s+(shop|store)/i;

  function detectSocialOnlyOverride(conversationHistory, userMessage) {
    const combined = conversationHistory
      .map(m => m.content || "")
      .join(" ") + " " + (userMessage || "");
    return SOCIAL_ONLY_OVERRIDE.test(combined);
  }
  if (synthesis) {
    clog("info", "Business profile synthesized", {
      scale_tier:     synthesis.scale_tier,
      business_stage: synthesis.business_stage,
      presence_type:  synthesis.presence_type,
    });
    // Only overwrite fields the synthesis explicitly corrected — never
    // blank out an already-good value with an empty one.
    for (const f of ["business_name", "products", "goal"]) {
      if (hasValue(synthesis[f])) businessInfo[f] = synthesis[f];
    }
    // city is deliberately allowed to become "Online" / cleared here —
    // that IS the fix for the "it's a website, not a city" mis-capture,
    // not a blank-out to guard against.
    if (synthesis.city !== undefined) {
      businessInfo.city = synthesis.city || "Online";
    }
    businessInfo.business_summary = synthesis.business_summary || null;
    businessInfo.scale_tier       = synthesis.scale_tier       || null;
    businessInfo.business_stage   = synthesis.business_stage   || null;
    businessInfo.presence_type    = synthesis.presence_type    || null;
  }
  if (detectSocialOnlyOverride(conversationHistory, userMessage)) {
    if (businessInfo.presence_type !== "social_media_only") {
      clog("info", "Overriding presence_type → social_media_only (explicit phrasing detected)", {
        previous: businessInfo.presence_type,
      });
    }
    businessInfo.presence_type = "social_media_only";
  }

  if (businessInfo.scale_tier === "enterprise") {
    clog("info", "Business flagged out of scope at synthesis — skipping entire pipeline", {
      business: businessInfo.business_name,
    });

    businessInfo.out_of_scope  = true;
    businessInfo.pdf_generated = true; // prevents this same message re-triggering the pipeline again
    conversationHistory.push({ role: "user",      content: userMessage });
    conversationHistory.push({ role: "assistant", content: "Flagged for custom engagement — pipeline skipped" });
    await saveMemory(memoryKey, conversationHistory, businessInfo);

    return respond(200, {
      response: `Thanks for reaching out! Based on what you've shared, ${businessInfo.business_name} looks like a larger, established business — our standard small-business marketing package likely isn't the right fit here. Someone from our team will reach out directly to discuss a custom plan for your scale.`,
      profile_complete: true,
      out_of_scope: true,
      pdf_url: null,
      call_scheduled: false,
      business_info: businessInfo,
    });
  }

  if (businessInfo.business_stage === "pre_launch") {
    clog("info", "Business is pre-launch — skipping RAG/PDF/call, sending market-opportunity brief", {
      business: businessInfo.business_name,
    });

    const competitorData = await callCompetitorTool(businessInfo);

    businessInfo.market_insight            = competitorData?.market_insight || null;
    businessInfo.competitor_opportunities  = competitorData?.opportunities  || [];
    businessInfo.recommended_usp           = competitorData?.recommended_usp || null;
    if (competitorData?.recommended_usp) businessInfo.usp = competitorData.recommended_usp;

    businessInfo.pdf_generated       = true; // prevents this message re-triggering the pipeline again
    businessInfo.pre_launch_response = true;

    const briefMessage = buildPreLaunchMessage(businessInfo);

    conversationHistory.push({ role: "user",      content: userMessage });
    conversationHistory.push({ role: "assistant", content: briefMessage });
    await saveMemory(memoryKey, conversationHistory, businessInfo);

    return respond(200, {
      response: briefMessage,
      profile_complete: true,
      business_stage: "pre_launch",
      pdf_url: null,
      call_scheduled: false,
      business_info: businessInfo,
    });
  }

  // ── Steps 1a, 1b, 1c: Run RAG + Web Search + Competitor Analysis in PARALLEL ──
  const webQuery = [
    businessInfo.products || businessInfo.business_name,
    "marketing",
    "trends",
    businessInfo.city,
  ].filter(Boolean).join(" ");

  const [ragSettled, webSettled, compSettled] = await Promise.allSettled([
    RAG_AGENT ? callRagAgent(businessInfo) : callRagLambda(businessInfo),
    callWebSearch(webQuery),
    callCompetitorTool(businessInfo),
  ]);

  const ragData = ragSettled.status === "fulfilled" ? ragSettled.value : null;
  const webSearchData = webSettled.status === "fulfilled" ? webSettled.value : null;
  const competitorData = compSettled.status === "fulfilled" ? compSettled.value : null;

  if (webSearchData) {
    businessInfo.web_insights = webSearchData;
    clog("info", "✅ Web search insights added", {
      traceId,
      length: typeof webSearchData === "string" ? webSearchData.length : 0,
    });
  }

  if (competitorData?.out_of_scope) {
    clog("info", "Business flagged out of scope — skipping PDF/call pipeline", {
      business: businessInfo.business_name,
      scale_tier: competitorData.scale_tier,
    });
  
    businessInfo.out_of_scope   = true;
    businessInfo.pdf_generated  = true; // prevents this same message re-triggering the pipeline again
    conversationHistory.push({ role: "user",      content: userMessage });
    conversationHistory.push({ role: "assistant", content: "Flagged for custom engagement — pipeline skipped" });
    await saveMemory(memoryKey, conversationHistory, businessInfo);
  
    return respond(200, {
      response: `Thanks for reaching out! Based on what you've shared, ${businessInfo.business_name} looks like a larger, established business — our standard small-business marketing package likely isn't the right fit here. Someone from our team will reach out directly to discuss a custom plan for your scale.`,
      profile_complete: true,
      out_of_scope: true,
      pdf_url: null,
      call_scheduled: false,
      business_info: businessInfo,
    });
  }  

  if (competitorData) {
    businessInfo.competitors        = competitorData.competitor_names || "local competitors";
    businessInfo.competitor_count   = competitorData.competitor_count || 0;
    businessInfo.competitor_gaps    = competitorData.gaps || [];
    businessInfo.competitor_opportunities = competitorData.opportunities || [];
    businessInfo.market_insight     = competitorData.market_insight || null;   // ← was dropped before, now saved
    businessInfo.competitor_source  = competitorData.source || "none";         // "serper" | "nova_grounding" | "none"
    businessInfo.is_location_bound  = competitorData.is_location_bound;
    businessInfo.user_business_listing = competitorData.user_business || null;

    // recommended_usp from real competitor gaps beats the generic default —
    // but only overwrite if the user hasn't already supplied their own USP
    if (competitorData.recommended_usp && (!businessInfo.usp || businessInfo.usp === "your unique advantage")) {
      businessInfo.usp = competitorData.recommended_usp;
    }
  } 

  if (ragData) {
    businessInfo.rag_insights   = ragData.metrics   || {};
    businessInfo.rag_response   = ragData.response  || null;
    businessInfo.usp            = businessInfo.usp || `${businessInfo.business_name} offers quality ${businessInfo.products} in ${businessInfo.city}`;
    businessInfo.customers_find = businessInfo.customers_find || `Customers in ${businessInfo.city} searching for ${businessInfo.products} online`;
  } else {
    businessInfo.usp            = businessInfo.usp            || `Quality ${businessInfo.products} in ${businessInfo.city}`;
    businessInfo.customers_find = businessInfo.customers_find || `Online search and word of mouth`;
  }

  // Prefer real, filtered competitor names; fall back to generic label only
  // if the location tool found nothing usable for this business type.
  if (competitorData?.competitors?.length) {
    businessInfo.location_competitors = competitorData.competitors;
    businessInfo.competitors = competitorData.competitors.map(c => c.name).join(", ");
  } else {
    businessInfo.location_competitors = [];
    businessInfo.competitors = businessInfo.competitors || "local competitors";
  }
  

  // ── After profile is complete, before PDF generation ──
  // Ensure brand voice exists
  try {
    const brandVoiceResult = await invokeLambda('amai-social-writer', {
        action: 'generate_brand_voice',
        data: { 
            customerId: memoryKey,
            businessInfo: businessInfo,
            force_generate: false  // Only generate if not exists
        }
    });
    
    if (brandVoiceResult?.voiceProfile) {
        businessInfo.brand_voice = brandVoiceResult.voiceProfile;
        businessInfo.brand_voice_created = true;
        clog("info", "Brand voice ensured", { 
            customerId: memoryKey,
            tone: brandVoiceResult.voiceProfile.tone 
        });
    }
  } catch (err) {
    clog("warn", "Brand voice generation skipped", { err: err.message });
  }


  // ── Step 2: PDF generation ────────────────────────────────
  const pdfUrl = await (PDF_AGENT
    ? callPdfAgent(businessInfo, memoryKey, ragData?.metrics)
    : callPdfLambda(businessInfo, memoryKey));

  businessInfo.pdf_url = pdfUrl;

  // ── Step 3: Phone call (async fire-and-forget) ────────────
  const callTriggered = await (CALL_AGENT
    ? callCallAgent(businessInfo, memoryKey)
    : callCallLambda(businessInfo, memoryKey));

  businessInfo.call_triggered = callTriggered;

  // ── Persist final state ───────────────────────────────────
  businessInfo.pdf_generated = true;
  businessInfo.pipeline_status = "completed";
  conversationHistory.push({ role: "user",      content: userMessage });
  conversationHistory.push({ role: "assistant", content: "Strategy ready" });
  await saveMemory(memoryKey, conversationHistory, businessInfo);

  return respond(200, {
    trace_id:         traceId,
    response:         buildCompletionMessage(businessInfo, pdfUrl, callTriggered),
    pdf_url:          pdfUrl,
    call_scheduled:   callTriggered,
    profile_complete: true,
    business_info:    businessInfo,
    rag_response:     ragData?.response || null,
    rag_insights:     ragData?.metrics  || null,
    web_insights:     businessInfo.web_insights || null,
    competitor_analysis: {
      competitors: businessInfo.competitors,
      count: businessInfo.competitor_count,
      before_after: businessInfo.before_after,
      gaps: businessInfo.competitor_gaps,
      opportunities: businessInfo.competitor_opportunities,
      source: businessInfo.competitor_source,
    },
  });
  } catch (pipelineErr) {
    clog("error", "Pipeline failed — resetting lock for retry", { traceId, memoryKey, err: pipelineErr.message });
    businessInfo.pipeline_status = "failed";
    businessInfo.pdf_generated = false;
    try {
      await saveMemory(memoryKey, conversationHistory, businessInfo);
      await dynamo().send(new DeleteItemCommand({ TableName: MEMORY_TABLE, Key: { primaryKey: { S: `lock_${memoryKey}` } } }));
    } catch {}
    return respond(500, { error: "Strategy pipeline failed, please retry", trace_id: traceId });
  }
};

// ════════════════════════════════════════════════════════════
// RAG — AGENTIC vs DIRECT
// ════════════════════════════════════════════════════════════
async function callRagAgent(businessInfo) {
  clog("info", "Calling RAG agent", { fn: RAG_AGENT });
  try {
    // amai-rag-agent's handler reads event['business_info'] — it does NOT
    // accept a flat {query, industry, city, user_budget} payload. Sending
    // the flat shape silently made business_info={} inside RAGAgent.handle(),
    // so budget/city/business_name always fell back to their hardcoded
    // defaults (₹15,000, 'default', 'business') regardless of what the
    // user actually entered. Nest the whole businessInfo object instead.
    const res    = await invokeLambda(RAG_AGENT, {
      business_info: businessInfo,
    });
    const result = unwrapPayload(res);
    const metrics = result.metrics || {};
    clog("info", "RAG agent success", {
      hasMetrics: Object.keys(metrics).length > 0,
      budgetUsed: metrics.budget_requested,
    });
    return result;
  } catch (err) {
    clog("warn", "RAG agent failed (non-fatal)", { err: err.message });
    return null;
  }
}

async function callRagLambda(businessInfo) {
  if (!RAG_LAMBDA) return null;
  clog("info", "Calling RAG lambda", { fn: RAG_LAMBDA });
  try {
    const res    = await invokeLambda(RAG_LAMBDA, {
      query:       `Marketing strategy for ${businessInfo.business_name} in ${businessInfo.city}`,
      industry:    await detectIndustry(businessInfo),
      city:        businessInfo.city      || "default",
      user_budget: parseInt(businessInfo.budget) || 15000,
    });
    const result = unwrapPayload(res);
    clog("info", "RAG lambda success", { hasMetrics: !!result.metrics });
    return result;
  } catch (err) {
    clog("warn", "RAG lambda failed (non-fatal)", { err: err.message });
    return null;
  }
}

// ════════════════════════════════════════════════════════════
// COMPETITOR ANALYSIS — ENHANCED WITH WEB SEARCH
// ════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════
// COMPETITOR ANALYSIS — delegates to amai-competitor-agent
// (single source of truth: Serper primary, nova_grounding fallback,
//  location-bound branching handled inside the agent itself)
// ════════════════════════════════════════════════════════════
async function callCompetitorTool(businessInfo) {
  clog("info", "🔍 Competitor analysis", {
    business: businessInfo.business_name,
    city: businessInfo.city,
  });

  const industry = await detectIndustry(businessInfo);
  const isLocationBound = businessInfo.presence_type
    ? businessInfo.presence_type === "physical_location"
    : classifyLocationBoundOrchestrator(businessInfo, industry);

  try {
    const res = await invokeLambda(COMPETITOR_AGENT, {
      business_type: industry,
      products: businessInfo.products,
      city: businessInfo.city,
      business_name: businessInfo.business_name,
      budget: businessInfo.budget,
      goal: businessInfo.goal,
      is_location_bound: isLocationBound,
      scale_tier:     businessInfo.scale_tier     || undefined,
      business_stage: businessInfo.business_stage || undefined,
      presence_type:  businessInfo.presence_type  || undefined,
    });
    const result = unwrapPayload(res);

    clog("info", "Competitor agent result", {
      source: result.source,
      count: result.competitors?.length || 0,
    });

    return {
      competitors: result.competitors || [],
      competitor_names: (result.competitors || []).map(c => c.name).join(", ") || "local competitors",
      competitor_count: (result.competitors || []).length,
      user_business: result.user_business || null,
      gaps: result.gaps || [],
      opportunities: result.opportunities || [],
      recommended_usp: result.recommended_usp || null,
      market_insight: result.narrative || null,
      source: result.source || "none",
      is_location_bound: isLocationBound,
      out_of_scope: result.out_of_scope || false,   // ← add this
      scale_tier: result.scale_tier || null,        // ← and this
    };
  } catch (err) {
    clog("warn", "Competitor agent failed (non-fatal)", { err: err.message });
    return {
      competitors: [], competitor_names: "local competitors", competitor_count: 0,
      user_business: null, gaps: [], opportunities: [], recommended_usp: null,
      market_insight: null, source: "none", is_location_bound: isLocationBound,
    };
  }
}

// Lightweight mirror of the agent's own classifier so the orchestrator can
// pass a decision in (agent still re-derives it itself if this is omitted —
// keeps the agent safe to call standalone / from other callers too).
function classifyLocationBoundOrchestrator(businessInfo, industry) {
  const text = `${businessInfo.products || ""} ${industry || ""}`.toLowerCase();
  const DIGITAL = /ecommerce|e-commerce|online\s*store|clothing|apparel|fashion\s*brand|software|saas|app\b|digital|it\s*services|marketplace|dropship/;
  const LOCAL = /restaurant|cafe|food|bakery|salon|spa|gym|fitness|clinic|doctor|dental|coaching|tuition|school|academy|real\s*estate|hotel|catering|repair|automotive/;
  if (DIGITAL.test(text) && !LOCAL.test(text)) return false;
  return true; // default local — matches agent's own default
}

// ── BEFORE/AFTER COMPARISON GENERATOR ──────────────────────
function generateBeforeAfter(businessInfo, competitors, webData) {
  const name = businessInfo.business_name || "Your business";
  const competitorNames = competitors.slice(0, 3).map(c => c.name.split(",")[0].trim()).join(", ") || "your competitors";
  
  return {
    before: {
      title: `📊 Before AMAI: ${name}`,
      points: [
        `❌ No automated marketing for ${name}`,
        `❌ Competitors like ${competitorNames} using traditional methods`,
        `❌ No 24/7 customer engagement`,
        `❌ Manual social media management`,
        `❌ No data-driven decision making`,
      ],
      summary: `${name} was operating without a digital marketing strategy.`
    },
    after: {
      title: `🚀 After AMAI: ${name}`,
      points: [
        `✅ Autonomous AI agents working 24/7`,
        `✅ WhatsApp automation for instant responses`,
        `✅ AI-powered marketing strategy`,
        `✅ Real-time competitor monitoring`,
        `✅ Data-driven ROI optimization`,
      ],
      summary: `${name} now has a complete AI-powered marketing system.`
    },
    competitive_advantage: {
      title: `🎯 The Competitive Advantage`,
      description: `Your competitors are NOT using autonomous AI marketing. This is your single biggest advantage. AMAI will help you dominate your market.`,
      quote: `"Your competitors are not using autonomous AI marketing. That is your single biggest advantage."`
    }
  };
}

// ── MARKET INSIGHT BUILDER ──────────────────────────────────
async function buildMarketInsight(businessInfo, competitors) {
  if (!competitors.length) return null;

  const withData = competitors.filter(c => c.web_presence?.found);
  if (!withData.length) return null;

  const summaryLines = withData.map(c => {
    const wp = c.web_presence;
    const name = c.name.split(",")[0].trim();
    const rating = wp.rating != null ? `${wp.rating}★ (${wp.review_count || 0} reviews)` : "no rating data";
    const site = wp.has_website ? "has a website" : "no website found";
    return `${name}: ${rating}, ${site}`;
  }).join("\n");

  const prompt = `Business: ${businessInfo.business_name} (${businessInfo.products}) in ${businessInfo.city}

Nearby competitors:
${summaryLines}

Write 2-3 sentences of market insight for ${businessInfo.business_name}'s owner — specifically call out any competitor with no website (a real AMAI advantage angle) and how ${businessInfo.business_name} could stand out. Plain text, no markdown.`;

  try {
    return (await invokeNova(prompt, 150, 0.5)).trim();
  } catch (err) {
    clog("warn", "Market insight generation failed", { err: err.message });
    return null;
  }
}
// ════════════════════════════════════════════════════════════
// WEB SEARCH — REAL-TIME WEB LOOKUP
// ════════════════════════════════════════════════════════════
async function callWebSearch(query) {
  clog("info", "🌐 Calling web search", { query: query.slice(0, 100) });
  
  if (!WEB_SEARCH_LAMBDA) {
    clog("warn", "WEB_SEARCH_LAMBDA not configured");
    return null;
  }
  
  try {
    const res = await invokeLambda(WEB_SEARCH_LAMBDA, { query });
    const result = unwrapPayload(res);
    
    clog("info", "✅ Web search returned", { 
      success: result.success,
      results_length: result.results?.length || 0
    });
    
    return result.results || null;
    
  } catch (err) {
    clog("warn", "⚠️ Web search failed (non-fatal)", { err: err.message });
    return null;
  }
}
// ════════════════════════════════════════════════════════════
// PDF — AGENTIC vs DIRECT
// ════════════════════════════════════════════════════════════
async function callPdfAgent(businessInfo, primaryKey, ragMetrics) {
  clog("info", "Calling PDF agent", { fn: PDF_AGENT });
  try {
    const res    = await invokeLambda(PDF_AGENT, {
      business_info: businessInfo,
      user_id:       primaryKey,
      rag_data:      ragMetrics || {},
    });
    const result = unwrapPayload(res);
    const url    = result.pdf_url || null;
    clog("info", "PDF agent", { url });
    return url;
  } catch (err) {
    clog("error", "PDF agent failed", { err: err.message });
    return null;
  }
}

async function callPdfLambda(businessInfo, primaryKey) {
  const fallback = `https://${PDF_BUCKET}.s3.amazonaws.com/strategies/${slug(businessInfo.business_name)}_${Date.now()}.html`;
  clog("info", "Calling PDF lambda", { fn: PDF_LAMBDA });
  try {
    const res    = await invokeLambda(PDF_LAMBDA, {
      action:        "generate_pdf_only",
      business_info: businessInfo,
      phone:         primaryKey,
    });
    if (res.FunctionError) {
      clog("error", "PDF lambda FunctionError", { payload: new TextDecoder().decode(res.Payload) });
      return fallback;
    }
    const result = unwrapPayload(res);
    const url    = result.pdf_url || fallback;
    clog("info", "PDF lambda", { url });
    return url;
  } catch (err) {
    clog("error", "PDF lambda failed", { err: err.message });
    return fallback;
  }
}

// ════════════════════════════════════════════════════════════
// CALL — AGENTIC vs DIRECT
// ════════════════════════════════════════════════════════════
async function callCallAgent(businessInfo, primaryKey) {
  clog("info", "Calling call agent", { fn: CALL_AGENT });
  try {
    await λ().send(new InvokeCommand({
      FunctionName:   CALL_AGENT,
      InvocationType: "Event",
      Payload:        JSON.stringify({ business_info: businessInfo, user_id: primaryKey, phone: businessInfo.phone }),
    }));
    return true;
  } catch (err) {
    clog("error", "Call agent failed", { err: err.message });
    return false;
  }
}

async function callCallLambda(businessInfo, primaryKey) {
  clog("info", "Calling call lambda", { fn: CALL_LAMBDA });
  try {
    await λ().send(new InvokeCommand({
      FunctionName:   CALL_LAMBDA,
      InvocationType: "Event",
      Payload:        JSON.stringify({ primaryKey, userData: businessInfo, language: "english" }),
    }));
    return true;
  } catch (err) {
    clog("error", "Call lambda failed", { err: err.message });
    return false;
  }
}

// ════════════════════════════════════════════════════════════
// EXTRACTION — REGEX FAST-PATH
// ════════════════════════════════════════════════════════════
function regexExtract(msg, missingFields) {
  const extracted = {};

  if (missingFields.includes("phone")) {
    const digits = msg.replace(/[^\d]/g, "");
    const m = digits.match(/([6-9]\d{9})/);
    if (m) extracted.phone = normalizePhone(m[1]);
  }

  if (missingFields.includes("budget")) {
    const kMatch = msg.match(/(\d+(?:\.\d+)?)\s*[kK]/);
    if (kMatch) {
      extracted.budget = String(Math.round(parseFloat(kMatch[1]) * 1000));
    } else {
      const nMatch = msg.match(/\b(\d{4,7})\b/);
      if (nMatch) extracted.budget = nMatch[1];
    }
  }

  return extracted;
}

// ════════════════════════════════════════════════════════════
// EXTRACTION — BEDROCK
// ════════════════════════════════════════════════════════════
async function extractWithBedrock(userMessage, existingInfo, missingFields) {
  const prompt = `You are an information extractor. Extract ONLY business info from the user's message.

ALREADY COLLECTED (do NOT re-extract): ${JSON.stringify(existingInfo)}
MISSING FIELDS TO FIND: ${missingFields.join(", ")}
USER SAID: "${userMessage}"

Field definitions:
- business_name: name of their business
- products: what they sell or offer
- city: city where the business is located
- phone: 10-digit Indian mobile number, digits only
- budget: monthly marketing budget as a plain number in rupees
- goal: their main business goal

STRICT RULES:
1. Only return fields you ACTUALLY found in this message
2. A greeting ("hi", "yes", "ok") contains NO business info — return {}
3. Never return a field as null or empty — either a real value or omit it
4. Return ONLY a raw JSON object, nothing else

Examples:
"My business is Dolomi" → {"business_name": "Dolomi"}
"We are in Warangal"   → {"city": "Warangal"}
"hi"                   → {}

Return:`;

  try {
    const text = await invokeNova(prompt, 150, 0.1);
    const raw  = parseJson(text);
    const clean = {};
    for (const f of missingFields) {
      if (hasValue(raw[f])) {
        clean[f] = f === "phone"
          ? (normalizePhone(String(raw[f])) || String(raw[f]))
          : raw[f];
      }
    }
    return clean;
  } catch (err) {
    clog("error", "Bedrock extraction error", { err: err.message });
    return {};
  }
}

// ════════════════════════════════════════════════════════════
// NEXT QUESTION GENERATION (inline / direct mode)
// ════════════════════════════════════════════════════════════
async function getNextQuestion(userMessage, history, businessInfo, missingFields) {
  const nextField = missingFields[0];
  if (!nextField) return "Looks like I've got everything — let me prepare your strategy!";

  const statusLines = REQUIRED_FIELDS.map(f => {
    const done = hasValue(businessInfo[f]);
    return `${done ? "[done]" : "[missing]"} ${f}: ${done ? businessInfo[f] : "—"}`;
  }).join("\n");

  const recentHistory = history.slice(-6)
    .map(m => `${m.role === "user" ? "Customer" : "AMAI"}: ${m.content}`)
    .join("\n");

  const FIELD_HINTS = {
    business_name: `Ask for the business name, e.g. "What's the business called?"`,
    products:      `Ask what they offer — industry-neutral, e.g. "What do you offer customers?" or "Tell me a bit about what you do."`,
    city:          `Ask where they're based, e.g. "Which city are you in?"`,
    phone:         `Ask for their number, e.g. "What's the best number to reach you on?"`,
    budget:        `Ask about monthly marketing budget, e.g. "What kind of budget were you thinking for marketing each month?"`,
    goal:          `Ask what they want to achieve, e.g. "What's the main thing you're hoping to get out of this — more customers, more visibility, something else?"`,
  };

  const prompt = `You are AMAI, a warm and intelligent marketing consultant talking to a small business owner.

PERSONALITY: Friendly, conversational, never robotic. Acknowledge what they said, then ask ONE question. No emojis. Never ask about something already collected.

FIELD STATUS (internal — never show this format to the user):
${statusLines}

NEXT FIELD TO ASK ABOUT: ${nextField}
HOW TO ASK: ${FIELD_HINTS[nextField] || "Ask naturally."}
ALL STILL MISSING: ${missingFields.join(", ")}

RECENT CONVERSATION:
${recentHistory || "(start of conversation)"}

CUSTOMER JUST SAID: "${userMessage}"

INSTRUCTIONS:
1. Briefly acknowledge what they just said naturally (1 sentence)
2. Ask ONE question about "${nextField}"
3. NEVER ask about any [done] field
4. If their message already answers "${nextField}", acknowledge it and ask about the next missing field
5. Maximum 1-3 sentences total

Your reply:`;

  try {
    const text = await invokeNova(prompt, 200, 0.7);
    return text.trim() || "Thanks! Could you tell me a bit more about your business?";
  } catch (err) {
    clog("error", "getNextQuestion failed", { err: err.message });
    // Static fallback questions
    const FALLBACK = {
      business_name: "What's the name of your business?",
      products:      "What do you offer your customers?",
      city:          "Which city are you based in?",
      phone:         "What's the best number to reach you on?",
      budget:        "What kind of budget were you thinking for marketing each month?",
      goal:          "What's the main goal — more customers, more visibility, or something else?",
    };
    return FALLBACK[nextField] || "Could you tell me more?";
  }
}

// ════════════════════════════════════════════════════════════
// FOLLOW-UP RESPONSE (after profile complete)
// ════════════════════════════════════════════════════════════
async function getFollowUpResponse(userMessage, history, businessInfo) {
  const recentHistory = history.slice(-6)
    .map(m => `${m.role === "user" ? "Customer" : "AMAI"}: ${m.content}`)
    .join("\n");

  const callStatus = businessInfo.call_triggered === false
    ? "The call did NOT go through. Be honest if asked — say someone will follow up manually."
    : businessInfo.call_triggered === true
    ? "Our team's call was successfully triggered."
    : "No call has been triggered yet.";

  const prompt = `You are AMAI, a warm marketing consultant. The customer's strategy is already prepared.

Business: ${businessInfo.business_name || "their business"}
Products: ${businessInfo.products || "not specified"}
City: ${businessInfo.city || "not specified"}
Goal: ${businessInfo.goal || "grow their business"}
Budget: ₹${businessInfo.budget || "not specified"}/month
PDF: ${businessInfo.pdf_url ? `ready (${businessInfo.pdf_url})` : "not yet generated"}
Call status: ${callStatus}

Recent conversation:
${recentHistory || "(no prior messages)"}

Customer: "${userMessage}"

Reply naturally in 1-3 sentences. Answer based ONLY on confirmed status above. If they have marketing questions, help them using knowledge of their business.

Your reply:`;

  try {
    const text = await invokeNova(prompt, 250, 0.7);
    return text.trim() || "Happy to help! What would you like to know?";
  } catch {
    return "Happy to help! What specific questions do you have about your strategy?";
  }
}

// ════════════════════════════════════════════════════════════
// PRE-LAUNCH RESPONSE MESSAGE
// ════════════════════════════════════════════════════════════
function buildPreLaunchMessage(businessInfo) {
  const name = businessInfo.business_name || "your business";
  const insight = businessInfo.market_insight
    ? ` ${businessInfo.market_insight}`
    : "";
  const firstStep = businessInfo.competitor_opportunities?.[0]
    ? ` A good first step: ${businessInfo.competitor_opportunities[0].toLowerCase()}`
    : "";

  return `Since ${name} hasn't launched yet, a full data-driven marketing report wouldn't be honest right now — those numbers only mean something once you have real sales data to build from.${insight}${firstStep} Once you're up and running, message us again and we'll put together your full 90-day strategy with real projections.`;
}

// ════════════════════════════════════════════════════════════
// COMPLETION MESSAGE
// ════════════════════════════════════════════════════════════
function buildCompletionMessage(businessInfo, pdfUrl, callTriggered) {
  const name = businessInfo.business_name || "your business";
  if (pdfUrl && callTriggered) {
    return `I've prepared a personalised marketing strategy for ${name}! Your PDF is ready, and our team will call you shortly to walk through it together.`;
  }
  if (pdfUrl) {
    return `Your marketing strategy for ${name} is ready! I've prepared your PDF. Our team will be in touch soon to discuss it with you.`;
  }
  return `I've collected everything I need for ${name}! Your personalised marketing strategy is being prepared and you'll receive it shortly.`;
}

// ════════════════════════════════════════════════════════════
// DYNAMODB MEMORY
// ════════════════════════════════════════════════════════════
async function loadMemory(key) {
  try {
    const res = await dynamo().send(new QueryCommand({
      TableName:                 MEMORY_TABLE,
      KeyConditionExpression:    "primaryKey = :k",
      ExpressionAttributeValues: { ":k": { S: key } },
      ScanIndexForward:          false,
      Limit:                     1,
    }));
    if (!res.Items?.length) return { conversationHistory: [], businessInfo: {} };
    const item = res.Items[0];
    return {
      conversationHistory: safeJsonParse(item.conversationHistory?.S, []),
      businessInfo:        safeJsonParse(item.businessInfo?.S,        {}),
    };
  } catch (err) {
    clog("warn", "loadMemory failed", { key, err: err.message });
    return { conversationHistory: [], businessInfo: {} };
  }
}

async function saveMemory(key, history, businessInfo) {
  await dynamo().send(new PutItemCommand({
    TableName: MEMORY_TABLE,
    Item: {
      primaryKey:          { S: key },
      timestamp:           { S: new Date().toISOString() },
      conversationHistory: { S: JSON.stringify(history.slice(-40)) },
      businessInfo:        { S: JSON.stringify(businessInfo) },
    },
  }));
}

async function tryAcquirePdfLock(key, conversationHistory, businessInfo) {
  try {
    await dynamo().send(new PutItemCommand({
      TableName: MEMORY_TABLE,
      Item: {
        primaryKey: { S: `lock_${key}` },
        timestamp:  { S: new Date().toISOString() },
        lockedAt:   { S: new Date().toISOString() },
      },
      ConditionExpression: "attribute_not_exists(primaryKey)",
    }));
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return false;
    clog("error", "Lock acquisition error", { err: err.message });
    return false;
  }
  // Won lock — commit state so concurrent losers see pdf_generated = true
  try {
    await saveMemory(key, conversationHistory, businessInfo);
  } catch (err) {
    clog("error", "Won lock but state save failed", { err: err.message });
    return false;
  }
  return true;
}

// ════════════════════════════════════════════════════════════
// BEDROCK INVOKE
// ════════════════════════════════════════════════════════════
async function invokeNova(prompt, maxTokens = 200, temperature = 0.3) {
  const res  = await bedrock().send(new InvokeModelCommand({
    modelId:     BEDROCK_MODEL,
    contentType: "application/json",
    accept:      "application/json",
    body:        JSON.stringify({
      messages:        [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: { max_new_tokens: maxTokens, temperature },
    }),
  }));
  const body = JSON.parse(new TextDecoder().decode(res.body));
  return body.output?.message?.content?.[0]?.text || "";
}

// ════════════════════════════════════════════════════════════
// WHOLE-CONVERSATION SYNTHESIS
// Field-by-field extraction (regexExtract/extractWithBedrock) reads ONE
// message at a time hunting for ONE missing field — it has no mechanism
// to notice "it's not a city, it's a website" and correct course, because
// each extraction call never sees the conversation as a whole. This
// function reads the FULL transcript once, right before we spend real
// money on RAG/competitor search/PDF/call, and produces one coherent
// understanding of the business instead of scattered per-turn slots.
// ════════════════════════════════════════════════════════════
async function synthesizeBusinessProfile(conversationHistory, businessInfo) {
  const transcript = conversationHistory
    .slice(-30)
    .map(m => `${m.role === "user" ? "Customer" : "AMAI"}: ${m.content}`)
    .join("\n");

  const prompt = `You are reviewing a FULL sales conversation to build one coherent understanding of this business before we generate their marketing strategy. Read the whole conversation below — not just isolated facts — and correct any fields that were mechanically captured wrong (e.g. a city field that actually says "it's a website" or "we don't have a city" means this is an online-only business, not a literal city name).

FULL CONVERSATION:
${transcript || "(no conversation history available)"}

CURRENTLY CAPTURED FIELDS (may contain field-level extraction mistakes — use the conversation above as the source of truth, not these):
${JSON.stringify(businessInfo)}

Return ONLY a JSON object with these exact keys:
{
  "business_name": "corrected business name",
  "products": "corrected products/services description",
  "city": "a real city name, or null if this business has no physical city (online-only/social-media-only)",
  "goal": "corrected goal",
  "business_summary": "2-3 sentences describing what this business actually is, synthesizing everything said across the WHOLE conversation — not just the last message",
  "scale_tier": "micro_small" or "enterprise",
  "business_stage": "operating" or "pre_launch",
  "presence_type": "physical_location" or "online_ecommerce" or "social_media_only"
}

Guidance:
- Only correct a field if the conversation clearly indicates the captured value is wrong. If a captured field already looks right, keep it as-is rather than inventing a different phrasing.
- scale_tier "enterprise" = a large, well-known, publicly traded, or nationally established company — infer this from everything said, not just the name (e.g. "we also provide web services" alongside a well-known e-commerce name is a strong enterprise signal even if net worth is never stated). Almost every small business owner using this tool is "micro_small" — only mark enterprise if genuinely evident.
- business_stage "pre_launch" = hasn't started selling/monetizing yet.
- presence_type "social_media_only" = no physical address and no real e-commerce site, sells via Instagram/WhatsApp only.
- presence_type "online_ecommerce" = sells online, not tied to one city, has an actual website/platform.
- presence_type "physical_location" = default for shops/restaurants/clinics/etc with a real address.

No markdown, no explanation — raw JSON only.`;

  try {
    const text = await invokeNova(prompt, 500, 0.1);
    const parsed = parseJson(text);
    if (parsed && typeof parsed === "object" && Object.keys(parsed).length) {
      return parsed;
    }
  } catch (err) {
    clog("warn", "Business profile synthesis failed (non-fatal)", { err: err.message });
  }
  return null;
}


// ════════════════════════════════════════════════════════════
// LAMBDA INVOKE HELPER
// ════════════════════════════════════════════════════════════
async function invokeLambda(functionName, payload) {
  const res = await λ().send(new InvokeCommand({
    FunctionName: functionName,
    Payload:      JSON.stringify(payload),
  }));
  if (res.FunctionError) {
    const body = new TextDecoder().decode(res.Payload);
    throw new Error(`${functionName} FunctionError: ${body.slice(0, 300)}`);
  }
  return res;
}

function unwrapPayload(res) {
  const raw = JSON.parse(new TextDecoder().decode(res.Payload));
  if (raw?.body && typeof raw.body === "string") {
    try { return JSON.parse(raw.body); } catch {}
  }
  return raw || {};
}

// ════════════════════════════════════════════════════════════
// UTILITIES
// ════════════════════════════════════════════════════════════
function hasValue(v) {
  return v !== undefined && v !== null && v !== "" && String(v).toLowerCase() !== "null";
}

function respond(statusCode, bodyObj) {
  return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(bodyObj) };
}

function normalizePhone(raw) {
  if (!raw) return null;
  if (/^(session_|web_|anon_)/.test(String(raw))) return null;
  const digits = String(raw).replace(/[^\d]/g, "");
  const last10 = digits.slice(-10);
  if (last10.length !== 10 || !/^[6-9]/.test(last10)) return null;
  return `+91${last10}`;
}

// ════════════════════════════════════════════════════════════
// INDUSTRY DETECTION — HYBRID (LLM + Regex Fallback)
// ════════════════════════════════════════════════════════════

// ── LLM-BASED (PRIMARY for ambiguous cases) ──────────────────
async function detectIndustryWithLLM(businessInfo) {
  const name = businessInfo.business_name || "Unknown";
  const products = businessInfo.products || "Not specified";
  
  const prompt = `You are an industry classifier. Based on the business description, return the most specific industry category.

Business Name: ${name}
Products/Services: ${products}

Return ONLY one of these categories: bakery, restaurant, gym, salon, ecommerce, clinic, education, realestate, travel, fitness, wellness, automotive, beauty, food, retail, service, software, manufacturing, construction, entertainment, finance, legal, logistics, media, technology, hospitality, agriculture, arts, fashion, health, non_profit, other

Return ONLY the category name, nothing else.`;

  try {
    const text = await invokeNova(prompt, 20, 0.1);
    const industry = text.trim().toLowerCase();
    
    const validCategories = [
      "bakery", "restaurant", "gym", "salon", "ecommerce", "clinic", 
      "education", "realestate", "travel", "fitness", "wellness", 
      "automotive", "beauty", "food", "retail", "service", "software", 
      "manufacturing", "construction", "entertainment", "finance", 
      "legal", "logistics", "media", "technology", "hospitality", 
      "agriculture", "arts", "fashion", "health", "non_profit", "other"
    ];
    
    if (validCategories.includes(industry)) {
      clog("info", "LLM industry detection", { business: name, industry });
      return industry;
    }
    return "other";
  } catch (err) {
    clog("warn", "LLM industry detection failed, falling back to regex", { err: err.message });
    return detectIndustryRegex(businessInfo);
  }
}

// ── REGEX (FAST FALLBACK) ─────────────────────────────────────
function detectIndustryRegex(businessInfo) {
  const text = `${businessInfo.products || ""} ${businessInfo.business_name || ""}`.toLowerCase();
  
  if (/bakery|bake|pastry|cake|cupcake|bread|donut|muffin|patisserie/.test(text)) return "bakery";
  if (/restaurant|food|cafe|biryani|pizza|tiffin|catering|icecream|dessert|sweet/.test(text)) return "restaurant";
  if (/gym|fitness|yoga|workout|trainer/.test(text)) return "gym";
  if (/salon|beauty|hair|spa|parlour/.test(text)) return "salon";
  if (/shop|store|ecommerce|retail|online/.test(text)) return "ecommerce";
  if (/clinic|doctor|medical|dental|health/.test(text)) return "clinic";
  if (/coaching|tuition|school|classes|academy/.test(text)) return "education";
  if (/real\s*estate|property|builder|construction|house|apartment/.test(text)) return "realestate";
  
  if (businessInfo.products) return businessInfo.products;
  return "restaurant";
}

// ── HYBRID DETECTOR ──────────────────────────────────────────
async function detectIndustry(businessInfo) {
  const regexResult = detectIndustryRegex(businessInfo);
  if (regexResult !== "restaurant" && regexResult !== "other") {
    clog("info", "Industry detected via regex", { industry: regexResult });
    return regexResult;
  }
  return await detectIndustryWithLLM(businessInfo);
}

function parseJson(text) {
  if (!text) return {};
  const cleaned = text.replace(/```json|```/gi, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  clog("warn", "parseJson failed", { preview: text.slice(0, 200) });
  return {};
}

function safeJsonParse(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

function slug(s) {
  return String(s || "business").replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "business";
}