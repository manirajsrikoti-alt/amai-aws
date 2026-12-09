"use strict";

const crypto = require("crypto");
const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { getPool } = require("../../../../shared/runtime/node/aws-shims");

let _bedrock;
const bedrock = () => (_bedrock ||= new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" }));

function scoreLeadHeuristic(text) {
  const t = String(text || "").toLowerCase();
  let score = 0.35;
  if (/(price|cost|rate|kitna|how much|menu|book|appointment|order|buy|available|today|tonight|address|location|number|call)/i.test(t)) {
    score += 0.35;
  }
  if (/(urgent|now|confirm|upi|pay|slot|table|discount|offer)/i.test(t)) {
    score += 0.25;
  }
  if (/^(hi|hello|hey|ok|thanks)$/i.test(t.trim())) {
    score = 0.2;
  }
  score = Math.min(0.99, Math.max(0.05, score));
  const label = score >= 0.7 ? "hot" : score >= 0.4 ? "warm" : "cold";
  return { score: Number(score.toFixed(2)), label };
}

async function handleInboundLead({ customerId, channel = "instagram_dm", senderId, message, sourcePostId = null }) {
  if (!customerId || !message) {
    throw new Error("customerId and message are required");
  }
  const pool = getPool();

  // Load business context from amai-memory or amai-blueprints
  const memRes = await pool.query(
    `SELECT data FROM public."amai-memory" WHERE "primaryKey" = $1 ORDER BY updated_at DESC LIMIT 1`,
    [customerId]
  );
  const memData = memRes.rows[0]?.data || {};
  const businessInfo = typeof memData.businessInfo === "string"
    ? JSON.parse(memData.businessInfo || "{}")
    : (memData.businessInfo || {});

  const { score, label } = scoreLeadHeuristic(message);
  const leadId = `lead_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

  let reply = `Thanks for reaching out to ${businessInfo.business_name || "us"}! Could you share your phone number or preferred time so we can confirm right away?`;
  try {
    const prompt = `You are the friendly sales assistant for "${businessInfo.business_name || "this local business"}" (${businessInfo.products || "products/services"} in ${businessInfo.city || "India"}).
Customer asked via ${channel}: "${message}"
Reply concisely in 1-2 helpful sentences (match English/Hinglish tone). If they want pricing/booking, invite them to share their phone/time.`;
    const res = await bedrock().send(
      new InvokeModelCommand({
        modelId: process.env.BEDROCK_MODEL || "amazon.nova-micro-v1:0",
        contentType: "application/json",
        accept: "application/json",
        body: JSON.stringify({
          messages: [{ role: "user", content: [{ text: prompt }] }],
          inferenceConfig: { max_new_tokens: 120, temperature: 0.4 },
        }),
      })
    );
    const out = JSON.parse(new TextDecoder().decode(res.body));
    const txt = out?.output?.message?.content?.[0]?.text?.trim();
    if (txt) reply = txt;
  } catch {
    // Graceful fallback already set
  }

  await pool.query(
    `INSERT INTO public."amai-leads" ("leadId", "customerId", channel, "senderId", "intentScore", "intentLabel", status, "sourcePostId", data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      leadId,
      customerId,
      channel,
      senderId || null,
      score,
      label,
      label === "hot" ? "qualified" : "new",
      sourcePostId,
      JSON.stringify({ message, reply, createdAt: new Date().toISOString() }),
    ]
  );

  return {
    lead_id: leadId,
    customer_id: customerId,
    intent_score: score,
    intent_label: label,
    reply,
  };
}

async function recordOutcome({ customerId, leadId = null, postId = null, adId = null, outcomeType = "booking", revenueInr = 0 }) {
  const pool = getPool();
  const outcomeId = `out_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  await pool.query(
    `INSERT INTO public."amai-outcomes" ("outcomeId", "customerId", "leadId", "postId", "adId", "outcomeType", "revenueInr", data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [outcomeId, customerId, leadId, postId, adId, outcomeType, Number(revenueInr || 0), JSON.stringify({ recordedAt: new Date().toISOString() })]
  );
  return { outcome_id: outcomeId, customer_id: customerId, outcome_type: outcomeType, revenue_inr: Number(revenueInr || 0) };
}

async function generateMondayRoiReport(customerId, days = 7) {
  const pool = getPool();
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();

  const [leadsRes, outcomesRes, perfRes] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE "intentLabel" = 'hot')::int AS hot
       FROM public."amai-leads" WHERE "customerId" = $1 AND updated_at >= $2`,
      [customerId, cutoff]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS conversions, COALESCE(SUM("revenueInr"), 0)::numeric AS revenue_inr
       FROM public."amai-outcomes" WHERE "customerId" = $1 AND updated_at >= $2`,
      [customerId, cutoff]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS posts, COALESCE(SUM((data->>'reach')::numeric), 0) AS total_reach,
              COALESCE(SUM((data->>'engagement')::numeric), 0) AS total_engagement
       FROM public."amai-performance" WHERE "customerId" = $1 AND updated_at >= $2`,
      [customerId, cutoff]
    ),
  ]);

  const leads = leadsRes.rows[0] || { total: 0, hot: 0 };
  const outcomes = outcomesRes.rows[0] || { conversions: 0, revenue_inr: 0 };
  const perf = perfRes.rows[0] || { posts: 0, total_reach: 0, total_engagement: 0 };

  const summaryText = `📊 AMAI Weekly ROI (${days}d): ${perf.posts} posts (${perf.total_reach} reach), ${leads.total} inquiries (${leads.hot} hot), ${outcomes.conversions} bookings (~₹${Number(outcomes.revenue_inr).toLocaleString("en-IN")} revenue).`;

  return {
    customer_id: customerId,
    period_days: days,
    posts: perf.posts,
    total_reach: Number(perf.total_reach),
    total_engagement: Number(perf.total_engagement),
    inquiries: leads.total,
    hot_leads: leads.hot,
    conversions: outcomes.conversions,
    revenue_inr: Number(outcomes.revenue_inr),
    whatsapp_summary: summaryText,
  };
}

module.exports = {
  scoreLeadHeuristic,
  handleInboundLead,
  recordOutcome,
  generateMondayRoiReport,
};
