const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { S3Client, GetObjectCommand } = require("@aws-sdk/client-s3");

const REGION = process.env.AWS_REGION || "us-east-1";
const KNOWLEDGE_BUCKET = process.env.KNOWLEDGE_BUCKET || "amai-pdfs-maniraj";
const KNOWLEDGE_KEY = process.env.KNOWLEDGE_KEY || "knowledge/knowledge.json";
const BEDROCK_MODEL_ID = "amazon.nova-micro-v1:0";

const bedrock = new BedrockRuntimeClient({ region: REGION });
const s3 = new S3Client({ region: REGION });

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
};

const log = {
  info: (...a) => console.log("[INFO]", ...a),
  warn: (...a) => console.warn("[WARN]", ...a),
  error: (...a) => console.error("[ERROR]", ...a),
};

// Hardcoded fallbacks used ONLY if the knowledge base itself is unreachable.
// Kept in one place and internally reconciled (CPC / funnel ≈ CAC) so a
// future edit to one number doesn't silently break the others, the same
// class of bug that was caught and fixed in the knowledge.json data itself.
const HARDCODED_FALLBACK = {
  average_budget_inr: 15000,
  avg_customer_ltv_inr: 750,
  avg_customer_acquisition_cost_inr: 150,
  funnel_rates: { click_to_lead_rate: 0.12, lead_to_customer_rate: 0.55 },
  avg_ad_platform_cpc: { google_ads_inr: 10, meta_ads_inr: 7 },
  recommended_channel_split: { google_ads: 35, instagram_facebook: 35, whatsapp_email: 15, seo_organic: 15 },
  seasonal_insights: [],
  market_growth_rate_pct: 0,
  industry_note: "",
};

// ============================================================
// MAIN HANDLER
// ============================================================
exports.handler = async (event) => {
  log.info("RAG Lambda triggered:", safeStringify(event));

  const body = parseEventBody(event);
  const { query, industry, city, as_of_month } = body;
  const userBudget = validateBudget(body.user_budget);

  if (!query || typeof query !== "string" || !query.trim()) {
    return respond(400, { error: "Query is required and must be a non-empty string" });
  }

  if (body.user_budget !== undefined && userBudget === null) {
    return respond(400, { error: "user_budget must be a positive number" });
  }

  // ---- 1. Load knowledge base (honestly signal if this failed) ----
  const { knowledge, source } = await getKnowledge(industry, city);
  log.info(`Knowledge source: ${source}`);

  // ---- 2. Calculate metrics ----
  let metrics;
  try {
    metrics = calculateMetrics(knowledge, userBudget, as_of_month);
  } catch (err) {
    log.error("Metrics calculation failed:", err.message);
    return respond(500, { error: "Failed to calculate metrics: " + err.message });
  }

  // ---- 3. Generate narrative response (degrade gracefully if Bedrock fails) ----
  let narrative;
  let narrativeAvailable = true;
  try {
    narrative = await generateResponse(query, knowledge, metrics, userBudget);
  } catch (err) {
    log.error("Bedrock narrative generation failed, returning metrics without narrative:", err.message);
    narrative = null;
    narrativeAvailable = false;
  }

  return respond(200, {
    response: narrative,
    narrative_available: narrativeAvailable,
    knowledge_used: knowledge,
    knowledge_source: source, // "s3" | "fallback" - so the caller knows if this is real data or defaults
    metrics,
  });
};

// ============================================================
// INPUT HANDLING
// ============================================================
function parseEventBody(event) {
  if (event && event.body) {
    try {
      return JSON.parse(event.body);
    } catch {
      return {};
    }
  }
  return event || {};
}

function validateBudget(raw) {
  if (raw === undefined || raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function safeStringify(obj) {
  try {
    return JSON.stringify(obj);
  } catch {
    return String(obj);
  }
}

function respond(statusCode, bodyObj) {
  return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(bodyObj) };
}

// ============================================================
// GET KNOWLEDGE FROM S3
// Mirrors the uniform lookup pattern from knowledge.json's own design:
// industry falls back to _meta.fallback_industry (not a hardcoded
// string), city falls back to "default" within that industry.
// ============================================================
async function getKnowledge(industry, city) {
  try {
    const command = new GetObjectCommand({ Bucket: KNOWLEDGE_BUCKET, Key: KNOWLEDGE_KEY });
    const result = await s3.send(command);
    const data = JSON.parse(await result.Body.transformToString());

    const fallbackIndustry = data._meta?.fallback_industry || "restaurant";
    const industryData = data[industry] || data[fallbackIndustry];
    if (!industryData) {
      throw new Error(`Neither industry "${industry}" nor fallback "${fallbackIndustry}" found in knowledge base`);
    }

    const cityData = industryData[city] || industryData.default;
    if (!cityData) {
      throw new Error(`No "default" entry for industry - knowledge base is malformed`);
    }

    const industryMeta = data._industry_meta?.[industry] || data._industry_meta?.[fallbackIndustry] || {};

    return {
      knowledge: {
        ...cityData,
        market_growth_rate_pct: industryMeta.avg_market_growth_rate_pct ?? 0,
        industry_note: industryMeta.note || "",
      },
      source: "s3",
    };
  } catch (err) {
    log.error("Knowledge retrieval failed, using hardcoded fallback:", err.message);
    return { knowledge: HARDCODED_FALLBACK, source: "fallback" };
  }
}

// ============================================================
// CALCULATE METRICS
// All channels in recommended_channel_split are modeled, not just
// the two with the most obvious names - this is what was silently
// dropping ~30% of the budget in the original.
// ============================================================
function calculateMetrics(knowledge, userBudget, asOfMonth) {
  const budget = userBudget || knowledge.average_budget_inr || HARDCODED_FALLBACK.average_budget_inr;
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new Error(`Invalid budget resolved: ${budget}`);
  }

  const ltv = knowledge.avg_customer_ltv_inr ?? HARDCODED_FALLBACK.avg_customer_ltv_inr;
  const clickToLead = knowledge.funnel_rates?.click_to_lead_rate ?? HARDCODED_FALLBACK.funnel_rates.click_to_lead_rate;
  const leadToCustomer = knowledge.funnel_rates?.lead_to_customer_rate ?? HARDCODED_FALLBACK.funnel_rates.lead_to_customer_rate;
  const googleCpc = knowledge.avg_ad_platform_cpc?.google_ads_inr ?? HARDCODED_FALLBACK.avg_ad_platform_cpc.google_ads_inr;
  const metaCpc = knowledge.avg_ad_platform_cpc?.meta_ads_inr ?? HARDCODED_FALLBACK.avg_ad_platform_cpc.meta_ads_inr;
  const split = knowledge.recommended_channel_split || HARDCODED_FALLBACK.recommended_channel_split;

  const splitTotal = Object.values(split).reduce((a, b) => a + b, 0);
  if (Math.abs(splitTotal - 100) > 0.01) {
    log.warn(`recommended_channel_split sums to ${splitTotal}, not 100 - proceeding but results may not represent the full budget`);
  }

  const channels = {};
  let totalAdBudget = 0;
  let totalAdCustomers = 0;
  let totalAdRevenue = 0;

  // --- Paid channels: Google Ads and Meta Ads, each driven by its own CPC ---
  const paidChannelConfig = [
    { key: "google_ads", splitKey: "google_ads", cpc: googleCpc },
    { key: "meta_ads", splitKey: "instagram_facebook", cpc: metaCpc },
  ];

  for (const { key, splitKey, cpc } of paidChannelConfig) {
    const channelBudget = (budget * (split[splitKey] || 0)) / 100;
    const clicks = cpc > 0 ? channelBudget / cpc : 0;
    const leads = clicks * clickToLead;
    const customers = leads * leadToCustomer;
    const revenue = customers * ltv;

    channels[key] = {
      budget: round2(channelBudget),
      cpc,
      clicks: Math.round(clicks),
      leads: Math.round(leads),
      customers: Math.round(customers),
      revenue: Math.round(revenue),
      roi_pct: channelBudget > 0 ? round2(((revenue - channelBudget) / channelBudget) * 100) : 0,
    };

    totalAdBudget += channelBudget;
    totalAdCustomers += customers;
    totalAdRevenue += revenue;
  }

  // --- Non-paid-click channels: WhatsApp/Email and SEO/organic.
  // These don't have a CPC, so they're modeled as budget allocated to
  // activity (content, automation, campaigns) rather than clicks bought.
  // We still report the budget honestly instead of dropping it, and
  // attribute a conservative customer estimate using the organic/referral
  // share data as a proxy for how productive that spend tends to be. ---
  const organicShare = knowledge.avg_organic_share_pct ?? 0;
  const referralRate = knowledge.avg_referral_rate_pct ?? 0;

  const supportChannelConfig = [
    { key: "whatsapp_email", splitKey: "whatsapp_email", productivityHint: referralRate },
    { key: "seo_organic", splitKey: "seo_organic", productivityHint: organicShare },
  ];

  let totalSupportBudget = 0;
  let totalSupportCustomers = 0;
  let totalSupportRevenue = 0;

  for (const { key, splitKey, productivityHint } of supportChannelConfig) {
    const channelBudget = (budget * (split[splitKey] || 0)) / 100;
    // No CPC/click model for these channels - report budget and a
    // qualitative productivity signal rather than fabricating a fake
    // click-through funnel for a channel that doesn't work that way.
    channels[key] = {
      budget: round2(channelBudget),
      model: "non-paid-click (content/automation spend, not ad clicks)",
      related_signal_pct: productivityHint,
      note:
        key === "seo_organic"
          ? `${organicShare}% of this industry's traffic is already organic - this budget funds the content/SEO work that sustains that.`
          : `${referralRate}% of new customers in this industry come from referrals - this budget funds the WhatsApp/email touchpoints that encourage that.`,
    };
    totalSupportBudget += channelBudget;
  }

  // --- Totals across ALL channels (this is the fix for the dropped 30%) ---
  const totalBudgetAllocated = totalAdBudget + totalSupportBudget;
  const totalCustomers = totalAdCustomers; // only paid-click channels produce a directly modeled customer count
  const totalRevenue = totalAdRevenue;
  const totalCac = totalCustomers > 0 ? totalAdBudget / totalCustomers : null;

  // --- Seasonal multiplier ---
  const month = Number.isInteger(asOfMonth) && asOfMonth >= 1 && asOfMonth <= 12 ? asOfMonth : new Date().getMonth() + 1;
  const seasonal = knowledge.seasonal_insights || [];
  const matchedSeason = seasonal.find((s) => Array.isArray(s.months) && s.months.includes(month));
  const demandMultiplier = matchedSeason?.demand_multiplier ?? 1.0;

  return {
    budget_requested: round2(budget),
    budget_allocated_total: round2(totalBudgetAllocated),
    budget_allocation_check: Math.abs(totalBudgetAllocated - budget) < 1 ? "ok" : "mismatch - check channel split sums to 100",
    ltv,
    channels,
    paid_channels_summary: {
      budget: round2(totalAdBudget),
      customers: Math.round(totalCustomers),
      revenue: Math.round(totalRevenue),
      cac: totalCac !== null ? round2(totalCac) : null,
      ltv_cac_ratio: totalCac ? round2(ltv / totalCac) : null,
      roi_pct: totalAdBudget > 0 ? round2(((totalRevenue - totalAdBudget) / totalAdBudget) * 100) : 0,
    },
    support_channels_summary: {
      budget: round2(totalSupportBudget),
      note: "Budget for SEO/organic and WhatsApp/email is reported but not converted into a fabricated click-funnel customer count - these channels work differently from paid ads.",
    },
    seasonal: {
      month,
      demand_multiplier: demandMultiplier,
      matched_period: matchedSeason?.period || null,
      note: matchedSeason?.note || null,
      seasonally_adjusted_budget_suggestion: round2(budget * demandMultiplier),
    },
    market_growth_rate_pct: knowledge.market_growth_rate_pct ?? 0,
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// ============================================================
// GENERATE RESPONSE USING BEDROCK
// ============================================================
async function generateResponse(query, knowledge, metrics, userBudget) {
  const prompt = `You are AMAI, a data-driven marketing consultant. Use the knowledge base and calculated metrics below to give specific, actionable advice.

KNOWLEDGE BASE:
${safeStringify(knowledge)}

CALCULATED METRICS (based on user budget):
${safeStringify(metrics)}

USER QUESTION: "${query}"
${userBudget ? `USER STATED BUDGET: ₹${userBudget}` : "(no specific budget given - using industry average)"}

PROVIDE A RESPONSE THAT:
1. Acknowledges the user's question
2. Gives specific, data-driven recommendations referencing the actual numbers above
3. Includes concrete figures (budget allocation per channel, expected customers, ROI)
4. Mentions the seasonal adjustment if demand_multiplier is not 1.0
5. Suggests one or two actionable next steps

Keep it conversational and professional. Use ₹ for currency. Do not invent numbers not present in the data above.`;

  const command = new InvokeModelCommand({
    modelId: BEDROCK_MODEL_ID,
    body: JSON.stringify({
      messages: [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: { max_new_tokens: 400, temperature: 0.7 },
    }),
    contentType: "application/json",
    accept: "application/json",
  });

  const response = await bedrock.send(command);
  const responseBody = JSON.parse(new TextDecoder().decode(response.body));
  const text = responseBody.output?.message?.content?.[0]?.text;
  if (!text) {
    throw new Error("Bedrock returned an empty response");
  }
  return text;
}
