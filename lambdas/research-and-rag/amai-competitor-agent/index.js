/**
 * amai-competitor-agent — REWRITTEN (single source of truth)
 * ─────────────────────────────────────────────────────────────
 * Contract (shape varies slightly by branch — see below):
 *
 * NORMAL (operating, micro/small business):
 * {
 *   success: true,
 *   source: "serper" | "nova_grounding" | "none",
 *   is_location_bound: bool,
 *   presence_type: "physical_location" | "online_ecommerce" | "social_media_only" (when relevant),
 *   user_business: { found, rating, review_count, has_website, address },
 *   competitors: [{ name, rating, review_count, has_website, address, website,
 *                    social: { instagram, facebook, confidence: "unverified"|"unknown" } }],
 *   competitor_count_local: number,
 *   gaps: [string],
 *   opportunities: [string],
 *   recommended_usp: string,
 *   narrative: string,
 * }
 *
 * ENTERPRISE (large/established company — out of scope):
 * { success: true, out_of_scope: true, scale_tier: "enterprise", narrative, ... empty arrays }
 *
 * PRE-LAUNCH (no competitors to compare against yet):
 * { success: true, business_stage: "pre_launch", narrative, opportunities, recommended_usp, ... }
 *
 * DESIGN
 *  0. classifyBusiness() runs FIRST, before any search: decides whether this
 *     is even a competitor-analysis-shaped request at all (enterprise scale
 *     and pre-launch businesses get entirely different, honest outputs
 *     instead of a competitor table that wouldn't make sense for them).
 *  1. Caller (orchestrator) tells us is_location_bound if it knows; if not
 *     provided, we classify it ourselves from business_type/products so this
 *     agent is safe to call standalone too.
 *  2. LOCATION-BOUND businesses (restaurant, gym, salon, clinic, tuition...):
 *       → Serper Google Maps search, city-scoped, for both competitors AND
 *         the user's own business (does it even have a listing?).
 *  3. NOT location-bound (ecom, software, national brands...):
 *       → Serper general web search, no city constraint — looking for
 *         category/national competitors, not next-door shops.
 *  3b. SOCIAL-MEDIA-ONLY (no physical address, no real e-commerce site,
 *       sells via Instagram/WhatsApp): neither Maps nor broad national
 *       search fits — targeted grounding search for peer-level social
 *       sellers instead.
 *  4. If Serper fails or SERPER_API_KEY is missing → fall back to Nova
 *     grounding (nova_grounding system tool). Result is tagged
 *     source:"nova_grounding" so the PDF layer can soften claims
 *     (we did NOT verify these ratings/websites against real Maps data).
 *  5. Nova (plain, non-grounding) is used once at the end to turn whatever
 *     structured data we have into gaps / opportunities / recommended_usp /
 *     narrative — grounded in the real numbers, not invented.
 *
 * ENV VARS:
 *   SERPER_API_KEY   (required for the "serper" path; falls back if absent)
 *   AWS_REGION       (default us-east-1)
 *   BEDROCK_MODEL    (default amazon.nova-micro-v1:0)
 *   GROUNDING_MODEL  (default us.amazon.nova-2-lite-v1:0 — required for nova_grounding)
 *   MAX_COMPETITORS  (default 5, max 10)
 *   CACHE_TABLE            (default amai-competitor-cache — DynamoDB, TTL-based)
 *   CACHE_TTL_HOURS        (default 60 — how long a market's competitor list is reused)
 *   AWS_LOCATION_INDEX_NAME (default AMAI-PlaceIndex — used to cross-check Serper's
 *                             candidate list against a real geo-radius search, and
 *                             to reduce Serper credit usage via caching, see below)
 *
 * COST NOTE — Location Service + caching, not Location-replaces-Serper:
 *   AWS Location Service has no rating/review/website fields at all, so it can't
 *   replace Serper as the enrichment source. What it adds: (a) a geo-radius-accurate
 *   candidate list to cross-check Serper's city-wide text search against, and
 *   (b) together with the DynamoDB cache below, it means a given industry+city
 *   combination only ever hits Serper ONCE per cache window (default 60h),
 *   regardless of how many businesses in that same market generate a PDF —
 *   this is where the actual Serper credit savings comes from, not substitution.
 */

"use strict";

const https = require("https");
const { BedrockRuntimeClient, InvokeModelCommand, ConverseCommand } =
  require("@aws-sdk/client-bedrock-runtime");
const { DynamoDBClient, GetItemCommand, PutItemCommand } =
  require("@aws-sdk/client-dynamodb");
const { LocationClient, SearchPlaceIndexForTextCommand } =
  require("@aws-sdk/client-location");

// ── CONFIG ───────────────────────────────────────────────────
const REGION          = process.env.AWS_REGION      || "us-east-1";
const BEDROCK_MODEL    = process.env.BEDROCK_MODEL   || "amazon.nova-micro-v1:0";
const GROUNDING_MODEL  = process.env.GROUNDING_MODEL || "us.amazon.nova-2-lite-v1:0";
const SERPER_API_KEY   = process.env.SERPER_API_KEY;
const MAX_COMPS        = Math.min(parseInt(process.env.MAX_COMPETITORS || "5"), 10);

const SERPER_MAPS_URL   = "https://google.serper.dev/maps";
const SERPER_SEARCH_URL = "https://google.serper.dev/search";

const CACHE_TABLE      = process.env.CACHE_TABLE            || "amai-competitor-cache";
const CACHE_TTL_HOURS  = parseInt(process.env.CACHE_TTL_HOURS || "60", 10);
const LOCATION_INDEX   = process.env.AWS_LOCATION_INDEX_NAME || "AMAI-PlaceIndex";

const CORS = {
  "Content-Type":                 "application/json",
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ── LAZY CLIENTS ──────────────────────────────────────────────
let _bedrock, _dynamo, _location;
const bedrock  = () => (_bedrock  ||= new BedrockRuntimeClient({ region: REGION }));
const dynamo   = () => (_dynamo   ||= new DynamoDBClient({ region: REGION }));
const location = () => (_location ||= new LocationClient({ region: REGION }));

// ── LOGGING ───────────────────────────────────────────────────
function clog(level, msg, extra = {}) {
  console[level === "error" ? "error" : "log"](
    JSON.stringify({ level, msg, ...extra, ts: new Date().toISOString() })
  );
}

if (!SERPER_API_KEY) {
  clog("warn", "SERPER_API_KEY not set — will fall back to nova_grounding for every request");
}

// ════════════════════════════════════════════════════════════
// MAIN HANDLER
// ════════════════════════════════════════════════════════════
exports.handler = async (event) => {
  clog("info", "Competitor agent invoked", { preview: JSON.stringify(event).slice(0, 300) });

  if (event.httpMethod === "OPTIONS") return respond(200, {});

  const body = parseBody(event);

  const businessType = body.business_type || body.products || body.industry || "";
  const city          = body.city          || "";
  const businessName  = body.business_name || "";
  const budget        = body.budget        || null;
  const goal          = body.goal          || "";

  if (!businessType) {
    return respond(400, { error: "business_type (or products/industry) is required" });
  }

  // ── Step 0: classify the business BEFORE deciding how (or whether)
  //            to run competitor analysis at all. ────────────────────
  // If the caller (orchestrator) already ran a whole-conversation
  // synthesis and supplied all three classification fields, trust that —
  // it was derived from reading the ENTIRE transcript, which this agent
  // never sees (it only gets the final field values, not the conversation
  // itself). Only fall back to standalone classifyBusiness() when these
  // are absent, e.g. when this agent is called directly/standalone rather
  // than through the orchestrator.
  const hasOrchestratorClassification =
    body.scale_tier && body.business_stage && body.presence_type;

  const classification = hasOrchestratorClassification
    ? {
        scale_tier:     body.scale_tier,
        business_stage: body.business_stage,
        presence_type:  body.presence_type,
        confidence:     "orchestrator_synthesis",
      }
    : await classifyBusiness({ businessName, businessType, city, budget, goal });

  clog("info", "Business classification", classification);

  // ── Branch: enterprise / large established company ────────────────
  // Running the small-business competitor pitch against a company like
  // Nykaa or Amazon produces an obviously wrong output (their competitors
  // "not using AI marketing" is false, and a ₹50K/month plan is not a
  // credible pitch at that scale). Catch this BEFORE generating anything.
  if (classification.scale_tier === "enterprise") {
    return respond(200, {
      success: true,
      out_of_scope: true,
      scale_tier: "enterprise",
      is_location_bound: null,
      competitors: [],
      narrative: `${businessName || "This business"} appears to be a large, established company outside AMAI's target market of small and growing businesses. A standard competitor-analysis PDF (built for businesses with no existing marketing system) would not be a credible fit here — this would need a custom enterprise engagement instead.`,
      recommended_usp: "",
      gaps: [],
      opportunities: [],
    });
  }

  // ── Branch: pre-launch — nothing to compete against yet ────────────
  // A competitor "gaps/opportunities" table is meaningless for a business
  // that hasn't started monetizing. Produce a market-opportunity brief
  // instead of forcing the competitor-analysis shape onto empty data.
  if (classification.business_stage === "pre_launch") {
    const brief = await buildMarketOpportunityBrief({ businessName, businessType, city, budget, goal });
    return respond(200, {
      success: true,
      business_stage: "pre_launch",
      is_location_bound: classification.presence_type !== "online_ecommerce"
        && classification.presence_type !== "social_media_only",
      competitors: [],
      user_business: { found: false, rating: null, review_count: 0, has_website: false, address: null },
      gaps: [],
      opportunities: brief.opportunities,
      recommended_usp: brief.recommended_usp,
      narrative: brief.narrative,
    });
  }

  // Caller may already know this (orchestrator's industry classifier);
  // otherwise we work it out ourselves so this agent is safe standalone.
  // presence_type from our own classification takes priority when it
  // detected something the orchestrator's simpler flag can't (social-only).
  const isSocialOnly = classification.presence_type === "social_media_only";
  const isLocationBound = isSocialOnly
    ? false
    : (typeof body.is_location_bound === "boolean" ? body.is_location_bound : classifyLocationBound(businessType));

  clog("info", "Routing decision", { businessType, city, isLocationBound, isSocialOnly });

  if (isLocationBound && !city) {
    return respond(400, { error: "city is required for location-bound business types" });
  }

  // ── Branch: social-media-only presence ──────────────────────────────
  // Neither Maps search (no physical location) nor "top national brands"
  // web search (too broad — competes against giants, not peer sellers)
  // fits here. Competitors are other small sellers in the same niche,
  // found via social-platform-targeted grounding search.
  if (isSocialOnly) {
    let socialResult = await trySocialMediaSearch({ businessType, businessName, goal });
    if (!socialResult) {
      return respond(200, {
        success: true,
        source: "none",
        is_location_bound: false,
        presence_type: "social_media_only",
        user_business: { found: false, rating: null, review_count: 0, has_website: false, address: null },
        competitors: [],
        competitor_count_local: 0,
        gaps: [], opportunities: [], recommended_usp: "",
        narrative: `We couldn't retrieve live data on social-media sellers for ${businessType} right now — this section will refresh on the next run.`,
      });
    }
    try {
      socialResult.competitors = await enrichSocialPresence(socialResult.competitors, city);
    } catch (err) {
      clog("warn", "Social enrichment failed (non-fatal)", { err: err.message });
    }
    const synthesis = await synthesize({
      businessName, businessType, city, budget, goal,
      isLocationBound: false, result: socialResult,
    });
    return respond(200, {
      success: true,
      source: socialResult.source,
      is_location_bound: false,
      presence_type: "social_media_only",
      user_business: socialResult.user_business,
      competitors: socialResult.competitors,
      competitor_count_local: 0,
      ...synthesis,
    });
  }

  // ── Step 1: fetch real competitor + own-listing data ───────
  let result = await tryServer({ isLocationBound, businessType, city, businessName });

  if (!result) {
    clog("warn", "Serper path unavailable — falling back to nova_grounding");
    result = await tryNovaGrounding({ isLocationBound, businessType, city, businessName });
  }

  if (!result) {
    // Total failure — return an honest empty shape, not a crash.
    return respond(200, {
      success: true,
      source: "none",
      is_location_bound: isLocationBound,
      user_business: { found: false, rating: null, review_count: 0, has_website: false, address: null },
      competitors: [],
      competitor_count_local: 0,
      gaps: [],
      opportunities: [],
      recommended_usp: "",
      narrative: `We couldn't retrieve live competitor data for ${businessType} in ${city || "your market"} right now — this section will refresh on the next run.`,
    });
  }

  // ── Step 1b: social media presence — always a supplementary
  //             grounding lookup, regardless of source, since Serper
  //             (Maps or web search) never carries this field. ──────
  try {
    result.competitors = await enrichSocialPresence(result.competitors, city);
  } catch (err) {
    clog("warn", "Social enrichment failed (non-fatal)", { err: err.message });
    // Leave competitors as-is, just tag unknown so the PDF doesn't assert anything
    result.competitors = result.competitors.map(c => ({
      ...c, social: { instagram: null, facebook: null, confidence: "unknown" },
    }));
  }

  // ── Step 2: Nova synthesises gaps/opportunities/USP/narrative
  //            from the REAL structured data we now have ──────
  const synthesis = await synthesize({
    businessName, businessType, city, budget, goal,
    isLocationBound, result,
  });

  clog("info", "Competitor analysis complete", {
    source: result.source, competitorCount: result.competitors.length,
  });

  return respond(200, {
    success: true,
    source: result.source,
    is_location_bound: isLocationBound,
    user_business: result.user_business,
    competitors: result.competitors,
    competitor_count_local: isLocationBound ? result.competitors.length : 0,
    ...synthesis,
  });
};

// ════════════════════════════════════════════════════════════
// CLASSIFIER — location-bound vs not
// ════════════════════════════════════════════════════════════
function classifyLocationBound(businessType) {
  const text = String(businessType).toLowerCase();
  // Businesses people search for "near me" / visit in person
  const LOCAL = /restaurant|cafe|food|biryani|tiffin|bakery|salon|spa|beauty|hair|gym|fitness|yoga|clinic|doctor|dental|hospital|coaching|tuition|school|academy|real\s*estate|property|hotel|catering|repair|garage|automotive/;
  // Businesses that compete nationally/online, not by neighbourhood
  const DIGITAL = /ecommerce|e-commerce|online\s*store|shop\b|clothing|apparel|fashion\s*brand|software|saas|app\b|website|digital|it\s*services|tech\b|marketplace|dropship/;

  if (DIGITAL.test(text) && !LOCAL.test(text)) return false;
  if (LOCAL.test(text)) return true;
  // Unclear — default to location-bound since most small-business users are local
  return true;
}

// ════════════════════════════════════════════════════════════
// BUSINESS CLASSIFIER — runs BEFORE any competitor search
// Decides: is this business even the right shape for a competitor-
// analysis output at all, and if so, which search strategy fits it.
//   scale_tier:     "micro_small" | "enterprise"
//   business_stage: "operating"   | "pre_launch"
//   presence_type:  "physical_location" | "online_ecommerce" | "social_media_only"
// ════════════════════════════════════════════════════════════

// A short list of unmistakable large/public companies — catches the
// obvious cases for free, no LLM call needed. This is deliberately NOT
// meant to be exhaustive; it's a fast-path for clear-cut names, with the
// LLM classifier below catching anything this list misses.
const KNOWN_ENTERPRISE_NAMES = /\b(amazon|flipkart|myntra|nykaa|spacex|tesla|google|microsoft|apple|meta|facebook|swiggy|zomato|reliance|tata|infosys|wipro|tcs|hdfc|icici|paytm|ola|uber|zara|nike|adidas|walmart|netflix|samsung)\b/i;

async function classifyBusiness({ businessName, businessType, city, budget, goal }) {
  // ── Fast heuristics first (no API cost) ──────────────────────────
  const nameText = String(businessName || "");
  const combinedText = `${businessName || ""} ${businessType || ""} ${goal || ""}`.toLowerCase();

  if (KNOWN_ENTERPRISE_NAMES.test(nameText)) {
    return { scale_tier: "enterprise", business_stage: "operating", presence_type: "physical_location", confidence: "heuristic" };
  }

  // A monthly marketing budget in the lakhs+ range is itself a strong
  // enterprise signal — small businesses in this product's target market
  // are budgeting in the thousands, not hundreds of thousands.
  const parsedBudget = parseInt(String(budget || "0").replace(/[^\d]/g, ""), 10) || 0;
  if (parsedBudget >= 500000) {
    return { scale_tier: "enterprise", business_stage: "operating", presence_type: "physical_location", confidence: "heuristic" };
  }

  const PRE_LAUNCH_SIGNALS = /planning to start|haven'?t (launched|started)|about to start|just an idea|not yet started|going to start|want to start|thinking of starting|yet to launch|pre[\s-]?launch/;
  const SOCIAL_ONLY_SIGNALS = /instagram\s*(only|based|store|page)|only (on |via )?(instagram|whatsapp)|whatsapp\s*(only|orders)|no (physical )?(shop|store|location)|home[\s-]?based|reseller|work from home/;

  const heuristicPreLaunch = PRE_LAUNCH_SIGNALS.test(combinedText);
  const heuristicSocialOnly = !city && SOCIAL_ONLY_SIGNALS.test(combinedText);

  if (heuristicPreLaunch || heuristicSocialOnly) {
    return {
      scale_tier: "micro_small",
      business_stage: heuristicPreLaunch ? "pre_launch" : "operating",
      presence_type: heuristicSocialOnly ? "social_media_only" : "physical_location",
      confidence: "heuristic",
    };
  }

  // ── Ambiguous — ask Nova (plain, fast, cheap; no grounding needed
  //     for a classification decision) ──────────────────────────────
  const prompt = `Classify this business for a marketing-strategy tool aimed at small/growing businesses.

Business name: ${businessName || "unknown"}
Type/products: ${businessType}
City given: ${city || "none provided"}
Stated goal: ${goal || "not specified"}
Monthly marketing budget: ${budget ? `₹${budget}` : "not specified"}

Return ONLY a JSON object with these exact keys:
{
  "scale_tier": "micro_small" or "enterprise",
  "business_stage": "operating" or "pre_launch",
  "presence_type": "physical_location" or "online_ecommerce" or "social_media_only"
}

Guidance:
- scale_tier "enterprise" = a large, well-known, publicly traded, or nationally established company. Almost every small business owner using this tool is "micro_small" — only classify as enterprise if genuinely obvious.
- business_stage "pre_launch" = has not yet started selling/monetizing, still planning.
- presence_type "social_media_only" = no physical address AND no proper e-commerce site, sells purely through Instagram/WhatsApp/Facebook.
- presence_type "online_ecommerce" = sells online nationally, not tied to one city.
- presence_type "physical_location" = default for shops/restaurants/clinics/etc with a real address.

No markdown, no explanation — raw JSON only.`;

  try {
    const text = await invokeNova(prompt, 120, 0.1);
    const parsed = parseJson(text);
    if (parsed?.scale_tier && parsed?.business_stage && parsed?.presence_type) {
      return { ...parsed, confidence: "llm" };
    }
  } catch (err) {
    clog("warn", "Business classification LLM call failed", { err: err.message });
  }

  // Safe default — assume the common case rather than blocking the pipeline
  return { scale_tier: "micro_small", business_stage: "operating", presence_type: "physical_location", confidence: "default" };
}

// ════════════════════════════════════════════════════════════
// PRE-LAUNCH — market-opportunity brief instead of competitor table
// ════════════════════════════════════════════════════════════
async function buildMarketOpportunityBrief({ businessName, businessType, city, budget, goal }) {
  const prompt = `A prospective business owner has not yet launched. Give them a realistic market-opportunity brief instead of a competitor comparison (they have no competitors to compare against yet — they haven't started).

Planned business: ${businessName || "Not yet named"} — ${businessType}
Planned location/market: ${city || "not yet decided / online"}
Goal: ${goal || "start generating revenue"}
Planned monthly marketing budget: ${budget ? `₹${budget}` : "not specified"}

Return ONLY a JSON object:
{
  "narrative": "3-4 sentences on what the market for ${businessType} typically looks like for a new entrant, what similar established sellers/businesses tend to already do well, and what a realistic first-90-days approach looks like. Be encouraging but honest — no invented statistics.",
  "opportunities": ["3 concrete, realistic first steps for someone starting from zero"],
  "recommended_usp": "one plausible early positioning angle for a new entrant in this category"
}

No markdown, no preamble — raw JSON only.`;

  try {
    const text = await invokeNova(prompt, 500, 0.4);
    const parsed = parseJson(text);
    if (parsed?.narrative) return parsed;
  } catch (err) {
    clog("warn", "Market opportunity brief generation failed", { err: err.message });
  }

  return {
    narrative: `${businessName || "This business"} hasn't launched yet, so there's no existing track record to measure — but that also means a clean start. Getting the fundamentals right early (a clear niche, consistent posting, and a simple way for customers to reach you) matters more at this stage than competing head-on with established players.`,
    opportunities: [
      "Define one clear niche or specialty before launch, rather than competing broadly",
      "Set up one simple, reliable ordering/contact channel (WhatsApp or a basic page) before spending on ads",
      "Study 2-3 similar businesses' public presence to see what customers respond to before copying a generic template",
    ],
    recommended_usp: `A focused, honest ${businessType} built around one clear promise to customers from day one`,
  };
}

// ════════════════════════════════════════════════════════════
// SOCIAL-MEDIA-ONLY — competitor search targeting social presence,
// not Maps (no physical address) and not broad national-brand search
// (too large a comparison set — peers are other small sellers).
// ════════════════════════════════════════════════════════════
async function trySocialMediaSearch({ businessType, businessName, goal }) {
  const prompt = `Find ${MAX_COMPS} small/independent sellers or businesses that operate primarily through Instagram or WhatsApp (not large retail brands, not big websites) in the "${businessType}" category in India. These are peer-level social-media-only sellers, comparable in scale to a single small business — NOT major brands or e-commerce platforms.

For each, report: name/handle, whether they appear to have an active Instagram presence, whether they appear to have a WhatsApp/DM ordering setup, and roughly how established they look (follower range if visible).

Also check whether "${businessName || "this business"}" itself has a discoverable Instagram/social presence.

Return ONLY a JSON object:
{"competitors":[{"name":"","rating":null,"review_count":0,"has_website":false,"address":null}],"user_business":{"found":false,"rating":null,"review_count":0,"has_website":false}}

Map "has_website" to true only if they have an actual website beyond a social page. No markdown, no explanation — raw JSON only.`;

  try {
    const command = new ConverseCommand({
      modelId: GROUNDING_MODEL,
      messages: [{ role: "user", content: [{ text: prompt }] }],
      toolConfig: { tools: [{ systemTool: { name: "nova_grounding" } }] },
      inferenceConfig: { maxTokens: 1200, temperature: 0.3 },
    });
    const response = await bedrock().send(command);
    const blocks = response.output?.message?.content || [];
    const text = blocks.map(b => b.text).filter(Boolean).join("\n");
    const parsed = parseJson(text);
    if (!parsed?.competitors) {
      clog("warn", "Social-media search returned unparseable data");
      return null;
    }
    const competitors = (parsed.competitors || []).slice(0, MAX_COMPS).map(c => ({
      name: c.name || null,
      rating: c.rating != null ? Number(c.rating) : null,
      review_count: c.review_count || 0,
      has_website: !!c.has_website,
      website: c.website || null,
      address: null,
    })).filter(c => c.name);

    const userBusiness = parsed.user_business || { found: false, rating: null, review_count: 0, has_website: false, address: null };
    return { source: "nova_grounding", competitors, user_business: userBusiness };
  } catch (err) {
    clog("error", "trySocialMediaSearch failed", { err: err.message });
    return null;
  }
}

// ════════════════════════════════════════════════════════════
// PATH A — SERPER
// ════════════════════════════════════════════════════════════
async function tryServer({ isLocationBound, businessType, city, businessName }) {
  if (!SERPER_API_KEY) return null;

  try {
    if (isLocationBound) {
      return await serperLocationBound(businessType, city, businessName);
    }
    return await serperNational(businessType, businessName);
  } catch (err) {
    clog("error", "Serper path failed", { err: err.message });
    return null;
  }
}

async function serperLocationBound(businessType, city, businessName) {
  const cacheKey = `competitor-cache:${normalizeKey(businessType)}:${normalizeKey(city)}`;

  // ── Cache check — this is where Serper credits are actually saved.
  //    Ratings/reviews for a given industry+city don't meaningfully
  //    change hour-to-hour, so repeat requests for the same market
  //    (multiple businesses in the same city/category) reuse one
  //    Serper call instead of paying for it again each time. ────────
  let competitors = await getCachedCompetitors(cacheKey);
  let cacheHit = !!competitors;

  if (!competitors) {
    const query = buildMapsQuery(businessType, city);
    clog("info", "Serper Maps query (cache miss)", { query, cacheKey });

    // Location Service gives a geo-radius-accurate candidate list (names +
    // addresses); Serper gives rating/review/website. Neither replaces the
    // other — merge them. Location Service failure is non-fatal; Serper
    // alone (as before) is still a fine result.
    const [locationCandidates, raw] = await Promise.all([
      getLocationCandidates(businessType, city).catch(err => {
        clog("warn", "Location Service candidate fetch failed (non-fatal)", { err: err.message });
        return [];
      }),
      httpsPost(SERPER_MAPS_URL, { q: query, gl: "in", hl: "en", num: MAX_COMPS + 2 }, serperHeaders()),
    ]);

    const serperPlaces = (raw.places || raw.results || []).map(normalizePlace).filter(p => p.name);
    competitors = mergeLocationAndSerper(locationCandidates, serperPlaces).slice(0, MAX_COMPS);

    // Cache the merged list for the next request in this same market.
    await setCachedCompetitors(cacheKey, competitors).catch(err =>
      clog("warn", "Cache write failed (non-fatal)", { err: err.message })
    );
  } else {
    clog("info", "Competitor list cache hit — Serper call skipped", { cacheKey, count: competitors.length });
  }

  // Second call: does the user's own business have a Maps listing?
  // This is per-business, not shareable across requests, so it's never
  // cached — one small Serper call per PDF generation, same as before.
  let userBusiness = { found: false, rating: null, review_count: 0, has_website: false, address: null };
  if (businessName && SERPER_API_KEY) {
    try {
      const ownRaw = await httpsPost(SERPER_MAPS_URL, {
        q: `${businessName} ${city}`, gl: "in", hl: "en", num: 3,
      }, serperHeaders());
      const ownPlaces = (ownRaw.places || ownRaw.results || []).map(normalizePlace);
      // Loose name match — Maps titles often include extra suffixes
      const match = ownPlaces.find(p =>
        p.name && p.name.toLowerCase().includes(businessName.toLowerCase().split(" ")[0])
      );
      if (match) {
        userBusiness = {
          found: true,
          rating: match.rating,
          review_count: match.review_count,
          has_website: !!match.website,
          address: match.address,
        };
      }
    } catch (err) {
      clog("warn", "Own-business lookup failed (non-fatal)", { err: err.message });
    }
  }

  return { source: "serper", cache_hit: cacheHit, competitors, user_business: userBusiness };
}

// ════════════════════════════════════════════════════════════
// AWS LOCATION SERVICE — geo-radius-accurate candidate list
// (names/addresses only — no rating/review/website data exists on
//  the Place object regardless of data provider, so this is always
//  paired with Serper for enrichment, never used alone)
// ════════════════════════════════════════════════════════════
async function getLocationCandidates(businessType, city) {
  const res = await location().send(new SearchPlaceIndexForTextCommand({
    IndexName: LOCATION_INDEX,
    Text: `${businessType} in ${city}`,
    MaxResults: MAX_COMPS + 3,
    FilterCountries: ["IND"],
  }));

  return (res.Results || []).map(r => {
    const p = r.Place || {};
    const shortAddress = [p.Municipality, p.Region].filter(Boolean).join(", ") || null;
    return { name: p.Label || null, address: shortAddress };
  }).filter(c => c.name);
}

// Simple token-overlap fuzzy match — handles "Paradise Biryani" matching
// "Paradise Restaurant, Paradise Circle, Warangal" without needing an
// exact string match, which real-world Maps naming rarely gives you.
function fuzzyNameMatch(a, b) {
  const tokenize = s => new Set(String(s).toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter(t => t.length > 2));
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (!setA.size || !setB.size) return false;
  let overlap = 0;
  for (const t of setA) if (setB.has(t)) overlap++;
  return overlap >= Math.min(2, setA.size); // at least 2 shared meaningful words, or all of a short name
}

function mergeLocationAndSerper(locationCandidates, serperPlaces) {
  const merged = [];
  const usedSerperIdx = new Set();

  // Location Service candidates are the geo-accurate backbone — enrich
  // each with Serper's rating/review/website when a name match is found.
  for (const cand of locationCandidates) {
    const matchIdx = serperPlaces.findIndex((p, i) => !usedSerperIdx.has(i) && fuzzyNameMatch(cand.name, p.name));
    if (matchIdx >= 0) {
      usedSerperIdx.add(matchIdx);
      const s = serperPlaces[matchIdx];
      merged.push({
        name: cand.name, // prefer Location's cleaner name
        address: cand.address || s.address,
        rating: s.rating, review_count: s.review_count,
        has_website: s.has_website, website: s.website,
      });
    } else {
      // Found by Location Service but Serper had no rating data for it —
      // still real, just without enrichment. Honest null, not fabricated.
      merged.push({ name: cand.name, address: cand.address, rating: null, review_count: 0, has_website: false, website: null });
    }
  }

  // Any Serper results Location Service didn't surface — add them too,
  // rather than silently dropping real competitors Serper found.
  serperPlaces.forEach((p, i) => {
    if (!usedSerperIdx.has(i)) merged.push(p);
  });

  return merged;
}

// ════════════════════════════════════════════════════════════
// DYNAMODB CACHE — industry+city competitor list, TTL-based
// ════════════════════════════════════════════════════════════
function normalizeKey(s) {
  return String(s || "").toLowerCase().trim().replace(/\s+/g, "_");
}

async function getCachedCompetitors(cacheKey) {
  try {
    const res = await dynamo().send(new GetItemCommand({
      TableName: CACHE_TABLE,
      Key: { cacheKey: { S: cacheKey } },
    }));
    if (!res.Item?.competitors?.S) return null;
    return JSON.parse(res.Item.competitors.S);
  } catch (err) {
    // Table missing or transient error — fail open (just re-fetch), never block the pipeline on cache
    clog("warn", "Cache read failed (non-fatal, will re-fetch)", { err: err.message });
    return null;
  }
}

async function setCachedCompetitors(cacheKey, competitors) {
  const ttl = Math.floor(Date.now() / 1000) + CACHE_TTL_HOURS * 3600;
  await dynamo().send(new PutItemCommand({
    TableName: CACHE_TABLE,
    Item: {
      cacheKey:    { S: cacheKey },
      competitors: { S: JSON.stringify(competitors) },
      cached_at:   { S: new Date().toISOString() },
      ttl:         { N: String(ttl) },
    },
  }));
}

async function serperNational(businessType, businessName) {
  // No city constraint — general web search for category competitors.
  // Fetch extra results since filtering below (listicles/aggregators)
  // typically removes a meaningful fraction of raw organic results.
  const query = `top ${businessType} brands India competitors online`;
  clog("info", "Serper general search query", { query });

  const raw = await httpsPost(SERPER_SEARCH_URL, {
    q: query, gl: "in", hl: "en", num: MAX_COMPS + 8,
  }, serperHeaders());

  const organic = raw.organic || [];
  const competitors = organic
    .filter(r => !isArticleOrAggregatorResult(r))
    .slice(0, MAX_COMPS)
    .map(r => ({
      name:         extractBrandName(r.title),
      rating:       null,
      review_count: 0,
      has_website:  true,           // it's a web result, it has a site by definition
      website:      r.link || null,
      address:      null,
      snippet:      r.snippet || null,
    }))
    .filter(c => c.name);

  // "Own listing" doesn't really apply the same way for a national/online
  // business — we report whether their site turns up in the same search.
  let userBusiness = { found: false, rating: null, review_count: 0, has_website: false, address: null };
  if (businessName) {
    const selfHit = organic.find(r =>
      (r.title || "").toLowerCase().includes(businessName.toLowerCase())
    );
    userBusiness = {
      found: !!selfHit,
      rating: null,
      review_count: 0,
      has_website: !!selfHit,
      address: null,
    };
  }

  return { source: "serper", competitors, user_business: userBusiness };
}

// ── FILTER OUT ARTICLES / LISTICLES / Q&A PAGES ─────────────────────
// Serper's general web search mixes real brand sites in with "Top 10 X
// brands" roundup articles, Quora/Reddit questions, and review-aggregator
// pages. None of these are actual competitors — treating them as one (as
// happened with "Top 28 Indian Jewellery Brands For All Budgets And
// Styles" showing up as a "competitor name") produces a nonsense table.
// Filter by both title shape and known aggregator/Q&A domains.
const ARTICLE_TITLE_PATTERN = /^(top|best|which|what|how|why|the)\b|\d+\s+(best|top)\b|\?\s*$/i;
const AGGREGATOR_DOMAINS = /quora\.com|reddit\.com|lbb\.in|medium\.com|pinterest\.|youtube\.com|facebook\.com\/groups|wikipedia\.org/i;

function isArticleOrAggregatorResult(r) {
  const title = r.title || "";
  const link  = r.link  || "";
  if (ARTICLE_TITLE_PATTERN.test(title.trim())) return true;
  if (AGGREGATOR_DOMAINS.test(link)) return true;
  return false;
}

function normalizePlace(p) {
  return {
    name:         p.title       || p.name                  || null,
    rating:       p.rating      != null ? Number(p.rating) : null,
    review_count: p.ratingCount || p.reviews               || 0,
    has_website:  !!(p.website),
    website:      p.website     || null,
    address:      p.address     || p.location              || null,
  };
}

function buildMapsQuery(businessType, city) {
  const text = String(businessType).toLowerCase();
  let term = businessType;
  if (/tech|software|it |digital|app|web/.test(text))   term = "IT company";
  if (/restaurant|food|biryani|cafe|tiffin/.test(text))  term = "restaurant";
  if (/salon|beauty|hair|spa/.test(text))                term = "salon";
  if (/gym|fitness|yoga/.test(text))                     term = "gym";
  if (/clinic|doctor|medical|dental/.test(text))         term = "clinic";
  if (/coaching|tuition|school|classes/.test(text))      term = "coaching centre";
  return `${term} in ${city}`;
}

function extractBrandName(title) {
  if (!title) return null;
  // Strip common SEO suffixes like " - Official Site | Buy Now"
  const cleaned = title.split(/[-|:]/)[0].trim().slice(0, 60);
  // Extra safety: if what's left still looks like a sentence fragment
  // (ends mid-word truncation from the split, or is implausibly generic),
  // reject it rather than passing through garbage. A real brand name is
  // short and doesn't start with an article-style word.
  if (/^(top|best|which|what|how|why|the|online|explore)\b/i.test(cleaned)) return null;
  return cleaned || null;
}

function serperHeaders() {
  return { "X-API-KEY": SERPER_API_KEY, "Content-Type": "application/json" };
}

// ════════════════════════════════════════════════════════════
// PATH B — NOVA GROUNDING FALLBACK
// ════════════════════════════════════════════════════════════
async function tryNovaGrounding({ isLocationBound, businessType, city, businessName }) {
  const prompt = isLocationBound
    ? `Search Google Maps and the web for the top ${MAX_COMPS} competitors for a "${businessType}" business in ${city}, India. For each, find: name, star rating if available, number of reviews if available, and whether they have a website. Also check whether "${businessName || "this business"}" itself has an online presence in ${city}. Return ONLY a JSON object: {"competitors":[{"name":"","rating":null,"review_count":0,"has_website":false,"address":""}],"user_business":{"found":false,"rating":null,"review_count":0,"has_website":false}}. No markdown, no explanation — raw JSON only.`
    : `Search the web for the top ${MAX_COMPS} competitor brands/companies for a "${businessType}" business in India (national/online competitors, not local shops). For each, find: name and website. Also check whether "${businessName || "this business"}" has visible online presence. Return ONLY a JSON object: {"competitors":[{"name":"","rating":null,"review_count":0,"has_website":true,"address":null}],"user_business":{"found":false,"rating":null,"review_count":0,"has_website":false}}. No markdown, no explanation — raw JSON only.`;

  try {
    const command = new ConverseCommand({
      modelId: GROUNDING_MODEL,
      messages: [{ role: "user", content: [{ text: prompt }] }],
      toolConfig: { tools: [{ systemTool: { name: "nova_grounding" } }] },
      inferenceConfig: { maxTokens: 1200, temperature: 0.2 },
    });
    const response = await bedrock().send(command);

    // Extract ALL text blocks, not just content[0] — grounding responses
    // interleave toolUse/toolResult blocks before the final text answer.
    const blocks = response.output?.message?.content || [];
    const text = blocks.map(b => b.text).filter(Boolean).join("\n");

    const parsed = parseJson(text);
    if (!parsed?.competitors) {
      clog("warn", "nova_grounding returned unparseable competitor data");
      return null;
    }

    const competitors = (parsed.competitors || []).slice(0, MAX_COMPS).map(c => ({
      name:         c.name || null,
      rating:       c.rating != null ? Number(c.rating) : null,
      review_count: c.review_count || 0,
      has_website:  !!c.has_website,
      website:      c.website || null,
      address:      c.address || null,
    })).filter(c => c.name);

    const userBusiness = parsed.user_business || {
      found: false, rating: null, review_count: 0, has_website: false, address: null,
    };

    return { source: "nova_grounding", competitors, user_business: userBusiness };
  } catch (err) {
    clog("error", "nova_grounding fallback failed", { err: err.message });
    return null;
  }
}

// ════════════════════════════════════════════════════════════
// SOCIAL MEDIA ENRICHMENT
// Serper (Maps or web search) never returns social handles — this is a
// permanent coverage gap, not a failure to fall back from, so it runs
// unconditionally after the main fetch regardless of which source (serper
// or nova_grounding) produced the competitor list. One combined grounding
// call for the whole competitor set instead of one call per competitor —
// cheaper and faster, and this field is inherently lower-confidence
// anyway so there's little value paying 5x the cost for marginally better
// per-entity accuracy.
// ════════════════════════════════════════════════════════════
async function enrichSocialPresence(competitors, city) {
  if (!competitors.length) return competitors;

  const names = competitors.map((c, i) => `${i + 1}. ${c.name}${city ? ` (${city}, India)` : ""}`).join("\n");

  const prompt = `For each business below, search the web and report whether they have an active Instagram and/or Facebook business page.

BUSINESSES:
${names}

Return ONLY a JSON array, one object per business, in the SAME ORDER as listed:
[{"instagram": true, "facebook": false}, ...]

Use true only if you find clear evidence of an active page. Use false if you find no evidence. Do not guess — if genuinely unclear, use false.
No markdown, no explanation — raw JSON array only.`;

  try {
    const command = new ConverseCommand({
      modelId: GROUNDING_MODEL,
      messages: [{ role: "user", content: [{ text: prompt }] }],
      toolConfig: { tools: [{ systemTool: { name: "nova_grounding" } }] },
      inferenceConfig: { maxTokens: 800, temperature: 0.1 },
    });
    const response = await bedrock().send(command);

    const blocks = response.output?.message?.content || [];
    const text = blocks.map(b => b.text).filter(Boolean).join("\n");
    const cleaned = text.replace(/```json|```/gi, "").trim();

    let parsed;
    try { parsed = JSON.parse(cleaned); }
    catch {
      const m = cleaned.match(/\[[\s\S]*\]/);
      parsed = m ? JSON.parse(m[0]) : null;
    }

    if (!Array.isArray(parsed)) {
      clog("warn", "Social enrichment returned unparseable data — marking unknown");
      return competitors.map(c => ({ ...c, social: { instagram: null, facebook: null, confidence: "unknown" } }));
    }

    return competitors.map((c, i) => {
      const s = parsed[i] || {};
      return {
        ...c,
        social: {
          instagram: typeof s.instagram === "boolean" ? s.instagram : null,
          facebook:  typeof s.facebook  === "boolean" ? s.facebook  : null,
          // Always "unverified" — this is a websearch/LLM inference, never
          // a real API field, regardless of how confident the model sounds.
          confidence: "unverified",
        },
      };
    });
  } catch (err) {
    clog("warn", "Social enrichment call failed", { err: err.message });
    return competitors.map(c => ({ ...c, social: { instagram: null, facebook: null, confidence: "unknown" } }));
  }
}

// ════════════════════════════════════════════════════════════
// SYNTHESIS — Nova turns structured data into narrative/USP
// ════════════════════════════════════════════════════════════
async function synthesize({ businessName, businessType, city, budget, goal, isLocationBound, result }) {
  const { competitors, user_business, source } = result;

  if (!competitors.length) {
    return {
      gaps: [],
      opportunities: [`No direct competitors found for ${businessType}${city ? ` in ${city}` : ""} — this may be a genuine first-mover opportunity, or the data source didn't have coverage here.`],
      recommended_usp: `Quality ${businessType}${city ? ` in ${city}` : ""}`,
      narrative: `We could not find established competitors for ${businessType}${city ? ` in ${city}` : ""} in the ${source === "serper" ? "Google Maps" : "web"} data available.`,
    };
  }

  const confidenceNote = (source === "nova_grounding"
    ? "\nNOTE: this data came from a general web search, not verified Google Maps records — phrase claims with appropriate caution (e.g. 'appears to have', not definitive counts)."
    : "\nNOTE: this data is from verified Google Maps listings — you can state ratings/review counts/website presence as fact.")
    + "\nNOTE: social media presence is ALWAYS unverified (best-effort web lookup) regardless of the above — phrase it softly, e.g. 'appears to be active on Instagram', never as a confirmed fact.";

  const compLines = competitors.map((c, i) => {
    const rating = c.rating != null ? `${c.rating}★` : "no rating";
    const reviews = c.review_count ? `${c.review_count} reviews` : "no reviews";
    const site = c.has_website ? "has a website" : "NO website";
    const social = c.social
      ? `, social: ${[
          c.social.instagram ? "Instagram (unverified)" : null,
          c.social.facebook  ? "Facebook (unverified)"  : null,
        ].filter(Boolean).join("/") || "none found (unverified)"}`
      : "";
    return `${i + 1}. ${c.name} — ${rating}, ${reviews}, ${site}${social}`;
  }).join("\n");

  const ownLine = user_business.found
    ? `${businessName || "This business"} DOES have a listing/presence — rating ${user_business.rating ?? "n/a"}, ${user_business.review_count} reviews, ${user_business.has_website ? "has" : "no"} website.`
    : `${businessName || "This business"} has NO discoverable Maps/web listing yet.`;

  const prompt = `You are AMAI, a marketing strategist. Analyse this REAL competitor data and produce a sharp, honest assessment.

BUSINESS: ${businessName || "Our client"} (${businessType}) in ${city || "their market"}
Budget: ${budget ? `₹${budget}/month` : "not specified"}
Goal: ${goal || "grow the business"}
Location-bound market: ${isLocationBound ? "yes (local competitors)" : "no (national/online competitors)"}
${confidenceNote}

USER'S OWN PRESENCE:
${ownLine}

COMPETITORS:
${compLines}

Return ONLY a JSON object with these exact keys:
{
  "gaps": ["specific gap 1 you spotted from the data above", "gap 2", "gap 3"],
  "opportunities": ["specific action ${businessName || "the business"} can take", "action 2", "action 3"],
  "recommended_usp": "one clear USP based on what competitors are missing (e.g. no website, low ratings)",
  "narrative": "3-4 sentences: describe the competitive landscape using the REAL names/ratings/review counts above, name the strongest and weakest competitor by name, and end with why AMAI's ongoing marketing (not a one-time fix) helps ${businessName || "this business"} close the gap."
}

RULES:
- Use REAL competitor names and numbers from the data above — never invent ratings or review counts
- If ${businessName || "the business"} has no listing/website and competitors do, say so plainly — that's the strongest angle
- No markdown fences, no preamble — raw JSON only`;

  try {
    const text = await invokeNova(prompt, 600, 0.4);
    const parsed = parseJson(text);
    if (parsed?.narrative) return parsed;
    clog("warn", "Synthesis returned non-JSON — using fallback");
  } catch (err) {
    clog("error", "Synthesis failed", { err: err.message });
  }

  // Fallback synthesis if Nova call/parse fails — still built from real data
  const strongest = competitors[0];
  const noWebsiteCount = competitors.filter(c => !c.has_website).length;
  return {
    gaps: [
      noWebsiteCount > 0 ? `${noWebsiteCount} of ${competitors.length} competitors have no website` : "Competitors have strong online presence",
      !user_business.found ? `${businessName || "This business"} has no discoverable online listing` : "Online listing exists but may need optimisation",
    ],
    opportunities: [
      "Claim/optimise a Google Maps listing",
      "Build a simple website with WhatsApp ordering",
      "Run consistent social media to out-pace competitors",
    ],
    recommended_usp: `Quality ${businessType} in ${city || "your area"}, backed by AI-driven marketing your competitors don't have`,
    narrative: `${strongest?.name || "The top competitor"} currently leads with ${strongest?.rating ? `${strongest.rating}★` : "an unrated"} listing${strongest?.review_count ? ` and ${strongest.review_count} reviews` : ""}. ${noWebsiteCount} of ${competitors.length} competitors analysed have no website at all. ${!user_business.found ? `${businessName || "Your business"} does not yet have a discoverable listing — closing that gap alone would put you ahead of some competitors.` : "Ongoing, consistent marketing is what separates market leaders from the rest."}`,
  };
}

async function invokeNova(prompt, maxTokens = 400, temperature = 0.3) {
  const res = await bedrock().send(new InvokeModelCommand({
    modelId: BEDROCK_MODEL,
    contentType: "application/json",
    accept: "application/json",
    body: JSON.stringify({
      messages: [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: { max_new_tokens: maxTokens, temperature },
    }),
  }));
  const body = JSON.parse(new TextDecoder().decode(res.body));
  return body.output?.message?.content?.[0]?.text || "";
}

// ════════════════════════════════════════════════════════════
// HTTP / HELPERS
// ════════════════════════════════════════════════════════════
function httpsPost(url, payload, headers) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const parsed = new URL(url);
    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      method: "POST",
      headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
    };
    const req = https.request(options, res => {
      let data = "";
      res.on("data", c => (data += c));
      res.on("end", () => {
        let result;
        try { result = JSON.parse(data); } catch { result = { raw: data }; }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(result);
        else {
          const e = new Error(`Serper HTTP ${res.statusCode}`);
          e.body = data; e.status = res.statusCode;
          reject(e);
        }
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function parseBody(event) {
  if (event.body) {
    try { return typeof event.body === "string" ? JSON.parse(event.body) : event.body; }
    catch {}
  }
  return event;
}

function parseJson(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json|```/gi, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

function respond(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body) };
}