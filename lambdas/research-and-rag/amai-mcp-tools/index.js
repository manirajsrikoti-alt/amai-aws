'use strict';

const crypto  = require("crypto");
const https   = require("https");

let _locationClient, _lambdaClient, _dynamoClient, _sesClient, _bedrockClient;

function getLocationClient() {
  if (!_locationClient) {
    const { LocationClient } = require("@aws-sdk/client-location");
    _locationClient = new LocationClient({ region: process.env.AWS_REGION || "us-east-1" });
  }
  return _locationClient;
}
function getLambdaClient() {
  if (!_lambdaClient) {
    const { LambdaClient } = require("@aws-sdk/client-lambda");
    _lambdaClient = new LambdaClient({ region: process.env.AWS_REGION || "us-east-1" });
  }
  return _lambdaClient;
}
function getDynamoClient() {
  if (!_dynamoClient) {
    const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
    _dynamoClient = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
  }
  return _dynamoClient;
}
function getSESClient() {
  if (!_sesClient) {
    const { SESClient } = require("@aws-sdk/client-ses");
    _sesClient = new SESClient({ region: process.env.AWS_REGION || "us-east-1" });
  }
  return _sesClient;
}
function getBedrockClient() {
  if (!_bedrockClient) {
    const { BedrockRuntimeClient } = require("@aws-sdk/client-bedrock-runtime");
    _bedrockClient = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });
  }
  return _bedrockClient;
}

const REGION               = process.env.AWS_REGION               || "us-east-1";
const LOCATION_INDEX       = process.env.AWS_LOCATION_INDEX_NAME  || "AMAI-PlaceIndex";
const CALL_LAMBDA          = process.env.CALL_LAMBDA              || "amai-chime-call";
const PDF_BUCKET           = process.env.PDF_BUCKET               || "amai-pdfs-maniraj";
const IDEMPOTENCY_TABLE    = process.env.IDEMPOTENCY_TABLE        || "amai-tool-idempotency";
const SES_FROM_EMAIL       = process.env.SES_FROM_EMAIL           || "noreply@amai.in";
const TWILIO_ACCOUNT_SID   = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN    = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM     || "whatsapp:+14155238886";
const BEDROCK_MODEL_ID     = "amazon.nova-micro-v1:0";

const log = {
  info:  (...a) => console.log("[INFO]",  ...a),
  warn:  (...a) => console.warn("[WARN]",  ...a),
  error: (...a) => console.error("[ERROR]",...a),
};

function safeStringify(obj) {
  try { return JSON.stringify(obj); } catch { return String(obj); }
}

function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/[^\d]/g, "");
  const last10 = digits.slice(-10);
  if (last10.length !== 10 || !/^[6-9]/.test(last10)) return null;
  return `+91${last10}`;
}

function normalizeBudget(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") return Math.round(raw);
  const s = String(raw).toLowerCase().replace(/[₹,]/g, "").trim();
  const kMatch = s.match(/(\d+(?:\.\d+)?)\s*k/);
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);
  const num = s.match(/\d+(?:\.\d+)?/);
  return num ? Math.round(parseFloat(num[0])) : null;
}

function slug(s) {
  return String(s || "").replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "item";
}

const EMAIL_REGEX       = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const PHONE_IN_TEXT_REGEX = /(?:\+?91[\s-]?)?0?([6-9]\d{2}[\s-]?\d{3}[\s-]?\d{4})/;

class ValidationError extends Error {
  constructor(msg) { super(msg); this.name = "ValidationError"; this.retryable = false; }
}
class UpstreamError extends Error {
  constructor(msg, retryable = true) { super(msg); this.name = "UpstreamError"; this.retryable = retryable; }
}

function requireFields(params, fields) {
  const missing = fields.filter(f => params[f] === undefined || params[f] === null || params[f] === "");
  if (missing.length) throw new ValidationError(`Missing required field(s): ${missing.join(", ")}`);
}

async function invokeNova(prompt, maxTokens = 300, temperature = 0.7) {
  const { InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
  const cmd = new InvokeModelCommand({
    modelId:     BEDROCK_MODEL_ID,
    body:        JSON.stringify({
      messages:        [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: { max_new_tokens: maxTokens, temperature },
    }),
    contentType: "application/json",
    accept:      "application/json",
  });
  const res  = await getBedrockClient().send(cmd);
  const body = JSON.parse(new TextDecoder().decode(res.body));
  return body.output?.message?.content?.[0]?.text || "";
}

const MARKET_BENCHMARKS = {
  restaurant: {
    averageBudget: "₹15,000", avgROI: "3-5x",
    bestPractices: [
      "Post on Instagram at 7 PM for best engagement",
      "Google My Business listing is essential",
      "WhatsApp ordering increases conversions by 40%",
    ],
  },
  ecommerce: {
    averageBudget: "₹25,000", avgROI: "4-6x",
    bestPractices: [
      "Optimize product images for mobile",
      "Email cart abandonment sequences",
      "Retargeting ads on Meta",
    ],
  },
  gym: {
    averageBudget: "₹10,000", avgROI: "2-3x",
    bestPractices: [
      "Post transformation videos on Reels",
      "Google Maps listing with photos",
      "Referral programmes for existing members",
    ],
  },
  salon: {
    averageBudget: "₹8,000", avgROI: "2-4x",
    bestPractices: [
      "Instagram Reels of services",
      "Google Maps listing with reviews",
      "WhatsApp booking integration",
    ],
  },
  education: {
    averageBudget: "₹12,000", avgROI: "3-5x",
    bestPractices: [
      "YouTube demo lectures drive enquiries",
      "Google Search ads for 'coaching near me'",
      "WhatsApp broadcast for batch updates",
    ],
  },
  clinic: {
    averageBudget: "₹10,000", avgROI: "2-4x",
    bestPractices: [
      "Google Maps listing with patient reviews",
      "Appointment booking via WhatsApp",
      "Health-tip content on Instagram",
    ],
  },
};

async function withIdempotency(idempotencyKey, fn) {
  if (!idempotencyKey) return fn();

  const cacheKey = `idem_${idempotencyKey}`;
  let client, GetItemCommand, PutItemCommand;

  try {
    ({ GetItemCommand, PutItemCommand } = require("@aws-sdk/client-dynamodb"));
    client = getDynamoClient();
    const existing = await client.send(new GetItemCommand({
      TableName: IDEMPOTENCY_TABLE,
      Key: { idempotencyKey: { S: cacheKey } },
    }));
    if (existing.Item?.result?.S) {
      log.info("Idempotent replay for key:", idempotencyKey);
      return { ...JSON.parse(existing.Item.result.S), replayed: true };
    }
  } catch (err) {
    log.warn("Idempotency lookup unavailable:", err.message);
    client = null;
  }

  const result = await fn();

  if (client && PutItemCommand) {
    try {
      await client.send(new PutItemCommand({
        TableName: IDEMPOTENCY_TABLE,
        Item: {
          idempotencyKey: { S: cacheKey },
          result:         { S: JSON.stringify(result) },
          createdAt:      { S: new Date().toISOString() },
          ttl:            { N: String(Math.floor(Date.now() / 1000) + 86400) },
        },
      }));
    } catch (err) {
      log.warn("Idempotency write failed:", err.message);
    }
  }

  return result;
}

function extractPhoneNumber(params) {
  requireFields(params, ["text"]);
  const match     = String(params.text).match(PHONE_IN_TEXT_REGEX);
  const candidate = match ? match[1].replace(/[\s-]/g, "") : null;
  const normalized = candidate ? normalizePhone(candidate) : null;
  return { phone: normalized, raw_match: candidate, valid: !!normalized };
}

function validatePhoneNumber(params) {
  requireFields(params, ["phone"]);
  const normalized = normalizePhone(params.phone);
  return { input: params.phone, valid: !!normalized, formatted: normalized };
}

function extractEmail(params) {
  requireFields(params, ["text"]);
  const match = String(params.text).match(EMAIL_REGEX);
  return { email: match ? match[0] : null, valid: !!match };
}

function extractBudget(params) {
  requireFields(params, ["text"]);
  const budget = normalizeBudget(params.text);
  return { budget, original: params.text, valid: budget !== null };
}

// ════════════════════════════════════════════════════════════
// COMPETITOR ANALYSIS
// ════════════════════════════════════════════════════════════
async function analyzeCompetitors(params) {
  requireFields(params, ["business_type", "city"]);
  const { business_type, city, products } = params;

  let rawResults;
  try {
    const { SearchPlaceIndexForTextCommand } = require("@aws-sdk/client-location");
    const client = getLocationClient(); // singleton, authenticates via Lambda IAM role

    const searchRes = await client.send(new SearchPlaceIndexForTextCommand({
      IndexName:  LOCATION_INDEX,
      Text:       `${business_type} in ${city}`,
      MaxResults: 15,
    }));

    if (!searchRes.Results?.length) {
      return {
        is_mock: false, business_type, city,
        competitors: [], total_found: 0,
        opportunities: [`No ${business_type} businesses found in ${city} — great first-mover opportunity!`],
        marketInsights: { totalCompetitors: 0, topKeywords: [`${business_type} ${city}`, `${business_type} near me`] },
      };
    }

    rawResults = searchRes.Results.map(r => {
      const p = r.Place || {};
      // Amazon Location's Place object has no top-level "Address" field —
      // the full formatted string lives in Label; build a short address
      // from the actual flat fields instead of always falling to "N/A".
      const shortAddress = [p.Municipality, p.Region].filter(Boolean).join(", ") || "N/A";
      return {
        name:       p.Label       || "Unknown",
        address:    shortAddress,
        categories: (p.Categories || []).join(", ") || "unknown",
        placeId:    r.PlaceId     || null,
      };
    });
  } catch (err) {
    log.warn("Location Service unavailable, using mock competitor data:", err.message);
    return _mockCompetitors(business_type, city);
  }

  // Amazon Location's free-text search returns loosely related categories
  // (a "restaurant" query surfaces tiffin centers, cloud kitchens, bakeries,
  // fast-food-only outlets). These format-mismatches are unambiguous string
  // matches, not judgment calls — a deterministic pre-filter catches them
  // reliably where LLM classification alone did not (tested: Nova kept
  // "Naveen Tiffin Center" and "Arabian Shawarma" despite explicit prompt
  // instructions to exclude them).
  const preFiltered = preFilterByName(rawResults, business_type);
  const filtered = await classifyCompetitors(preFiltered, business_type, products);
  const competitors = filtered.slice(0, 5);

  return {
    is_mock: false, business_type, city,
    competitors,
    total_found: rawResults.length,
    filtered_out: rawResults.length - filtered.length,
    opportunities: competitors.length === 0
      ? [`No direct ${business_type} competitors found nearby in ${city} — strong opportunity to lead the category.`]
      : [],
    marketInsights: { totalCompetitors: competitors.length, topKeywords: [business_type, city] },
  };
}

// ── DETERMINISTIC NAME-BASED PRE-FILTER ─────────────────────────
// Catches unambiguous format mismatches (tiffin center, shawarma stall,
// bakery, etc.) via exact string matching before the LLM ever sees the
// list, rather than relying on the LLM to catch these reliably.
const EXCLUDED_NAME_PATTERNS = /tiffin|shawarma|fast\s*food|bakery|sweets?\b|juice\s*(center|centre)|cloud\s*kitchen|biryani\s*(point|corner)/i;

function preFilterByName(rawResults, businessType) {
  // If the user's own business IS one of these excluded formats, don't
  // filter them out — they're the direct competitor set in that case.
  if (EXCLUDED_NAME_PATTERNS.test(businessType)) return rawResults;
  return rawResults.filter(r => !EXCLUDED_NAME_PATTERNS.test(r.name));
}

// ── FILTER RAW PLACE RESULTS TO TRUE COMPETITORS ────────────────
async function classifyCompetitors(rawResults, businessType, products) {
  if (!rawResults.length) return [];

  const listText = rawResults
    .map((r, i) => `${i + 1}. ${r.name} — category tag: ${r.categories}`)
    .join("\n");

  const prompt = `You are classifying nearby businesses as direct competitors or not.

MY BUSINESS TYPE: ${businessType}
MY PRODUCTS/SERVICES: ${products || businessType}

NEARBY PLACES FOUND:
${listText}

IMPORTANT: the "category tag" is generic map-data metadata (e.g. it tags almost every food business as "Restaurant" regardless of actual format — tiffin centers, biryani-only takeaway counters, shawarma stalls, cloud kitchens, and full-service dine-in restaurants can all share the same tag). Do NOT treat a matching category tag as proof of being a direct competitor. Instead, judge primarily from the BUSINESS NAME:
- Names containing "Tiffin Center/Point", "Biryani Point/Corner" (takeaway-only framing), "Shawarma", "Fast Food", "Bakery", "Sweets", "Juice Center", "Cloud Kitchen" are NOT direct competitors to a full-service sit-down restaurant, even though the map data tags them "Restaurant".
- Names like "Hotel [X]" (a common Indian usage meaning a dine-in restaurant), "[X] Restaurant & Bar", "[X] Family Restaurant", or a plain business name with no format qualifier ARE plausible direct competitors.
- If ${businessType} itself IS one of the excluded formats above (e.g. the user's business type is "tiffin center"), then reverse this logic accordingly.

Return ONLY a JSON array of the numbers that are DIRECT competitors, e.g. [1,3,5]. If truly none qualify, return [].
No explanation, no markdown — just the JSON array.`;

  try {
    const text = await invokeNova(prompt, 100, 0.1);
    const cleaned = text.replace(/```json|```/gi, "").trim();
    const indices = JSON.parse(cleaned);
    if (!Array.isArray(indices)) return rawResults; // fail open, don't silently drop everything
    const kept = indices.map(i => rawResults[i - 1]).filter(Boolean);
    // Extra safety net: if the classifier rejected literally everything from
    // a non-trivial result set, that's more likely a signal-starved model
    // than a genuinely empty market — fail open rather than show nothing.
    if (kept.length === 0 && rawResults.length >= 3) {
      log.warn("Classifier rejected all results — falling back to unfiltered list", {
        rawCount: rawResults.length,
      });
      return rawResults;
    }
    return kept;
  } catch (err) {
    log.warn("Competitor classification failed, keeping unfiltered results:", err.message);
    return rawResults;
  }
}

// ── MOCK FALLBACK (was referenced in the original code but never defined —
// any request that hit that path would have thrown ReferenceError) ─────────
function _mockCompetitors(business_type, city) {
  const genericNames = [`${city} ${business_type} Co.`, `Prime ${business_type} ${city}`, `${city} Central ${business_type}`];
  return {
    is_mock: true, business_type, city,
    competitors: genericNames.map(name => ({ name, address: city, placeId: null })),
    total_found: genericNames.length,
    opportunities: [`Live competitor data unavailable — showing representative ${business_type} competitors for ${city}.`],
    marketInsights: { totalCompetitors: genericNames.length, topKeywords: [business_type, city] },
  };
}

exports.handler = async (event) => {
  try {
    const { action, params } = event;
    switch (action) {
      case 'extractPhoneNumber':
        return extractPhoneNumber(params);
      case 'validatePhoneNumber':
        return validatePhoneNumber(params);
      case 'extractEmail':
        return extractEmail(params);
      case 'extractBudget':
        return extractBudget(params);
      case 'analyzeCompetitors':
        return await analyzeCompetitors(params);
      default:
        throw new ValidationError(`Unknown action: ${action}`);
    }
  } catch (err) {
    log.error('Handler error:', err);
    return {
      statusCode: 500,
      body: safeStringify({ error: err.message }),
    };
  }
};