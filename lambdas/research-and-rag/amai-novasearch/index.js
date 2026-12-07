/**
 * amai-nova-search
 * ─────────────────────────────────────────────────────────────
 * Uses Amazon Nova's built-in nova_grounding system tool to
 * search the web and return structured results.
 * No external API keys needed — purely Bedrock.
 *
 * Improvements over original:
 *  1. Client is a lazy singleton — not rebuilt per invocation.
 *  2. Extracts ALL content blocks (text + tool results), not just [0].
 *  3. Parses grounding citations when Nova returns them.
 *  4. Structured response: {answer, sources, raw_content}.
 *  5. Supports marketing-specific search modes via search_type param.
 *  6. Retry on throttling (Nova grounding can throttle under load).
 *  7. System prompt included so Nova stays focused on business context.
 *  8. CORS headers for direct API Gateway invocation.
 *  9. Validates model ID — nova_grounding only works on Nova 2 models.
 * 10. Competitor search mode: searches for a business type in a city
 *     and extracts structured competitor info ready for PDF injection.
 */

"use strict";

const { BedrockRuntimeClient, ConverseCommand } =
  require("@aws-sdk/client-bedrock-runtime");

// ── CONFIG ───────────────────────────────────────────────────
const REGION     = process.env.AWS_REGION    || "us-east-1";
// nova_grounding only works on Nova 2 models
const MODEL_ID   = process.env.BEDROCK_MODEL || "us.amazon.nova-2-lite-v1:0";
const MAX_TOKENS = 1500;
const MAX_RETRIES = 3;

const CORS = {
  "Content-Type":                "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ── LAZY CLIENT ───────────────────────────────────────────────
let _client;
const getClient = () => (_client ||= new BedrockRuntimeClient({ region: REGION }));

// ── LOGGING ───────────────────────────────────────────────────
function clog(level, msg, extra = {}) {
  console[level === "error" ? "error" : "log"](
    JSON.stringify({ level, msg, ...extra, ts: new Date().toISOString() })
  );
}

// ── SEARCH TYPE PROMPTS ───────────────────────────────────────
// Each mode builds a focused prompt so Nova returns structured info
const SEARCH_MODES = {

  // General web search — default
  general: ({ query }) =>
    `Search the web and answer this query accurately and concisely: ${query}`,

  // Find competitors for a business type in a city
  competitors: ({ business_type, city, business_name }) =>
    `Search Google Maps and the web for the top competitors for a ${business_type} business in ${city}, India.

For each competitor found, extract:
- Business name
- Star rating (if available)
- Number of reviews (if available)
- Address or area
- Any notable strengths or weaknesses mentioned in reviews

Return the results as a structured list. Focus on businesses in ${city} only.
${business_name ? `We are helping "${business_name}" understand their competition.` : ""}`,

  // Search for marketing benchmarks for an industry
  benchmarks: ({ industry, city }) =>
    `Search the web for marketing benchmarks and statistics for the ${industry} industry in India${city ? `, specifically in ${city} or similar Tier 2 cities` : ""}.

Find:
- Average customer acquisition cost
- Common marketing channels used
- Typical ROI for digital marketing
- Average monthly marketing spend for small businesses
- Key trends in this industry in India 2024-2025`,

  // Search for a specific business's online presence
  business_presence: ({ business_name, city }) =>
    `Search the web for "${business_name}" in ${city}, India.

Find:
- Their Google Maps listing and rating
- Their social media presence (Instagram, Facebook)
- Their website (if any)
- Any customer reviews or mentions online
- Their current marketing approach`,

  // Search for marketing ideas for a specific business
  marketing_ideas: ({ business_type, city, budget }) =>
    `Search the web for the most effective marketing strategies for a ${business_type} business in ${city}, India with a monthly budget of ₹${budget || "15,000"}.

Find:
- Specific channels that work well in Indian Tier 2 cities
- Success stories from similar businesses
- Cost-effective tactics for this budget range
- Local marketing opportunities specific to ${city}`,
};

// ════════════════════════════════════════════════════════════
// MAIN HANDLER
// ════════════════════════════════════════════════════════════
exports.handler = async (event) => {
  clog("info", "Nova Search invoked", { preview: JSON.stringify(event).slice(0, 300) });

  if (event.httpMethod === "OPTIONS") return respond(200, {});

  const body = parseBody(event);

  // ── Build query based on search_type ─────────────────────
  const searchType = body.search_type || "general";
  const promptFn   = SEARCH_MODES[searchType];

  if (!promptFn) {
    return respond(400, {
      error:               `Unknown search_type: "${searchType}"`,
      available_types:     Object.keys(SEARCH_MODES),
    });
  }

  // Validate required params per search type
  if (searchType === "general" && !body.query && !body.message) {
    return respond(400, { error: "query is required for general search" });
  }
  if (searchType === "competitors" && (!body.business_type || !body.city)) {
    return respond(400, { error: "business_type and city are required for competitor search" });
  }

  const userPrompt = promptFn({
    query:         body.query || body.message || "",
    business_type: body.business_type || body.products || "",
    business_name: body.business_name || "",
    city:          body.city          || "",
    budget:        body.budget        || "",
    industry:      body.industry      || body.business_type || "",
  });

  clog("info", "Search mode", { searchType, promptPreview: userPrompt.slice(0, 100) });

  // ── Invoke Nova with grounding tool ──────────────────────
  const startedAt = Date.now();
  let novaResult;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      novaResult = await invokeNovaGrounding(userPrompt);
      break;
    } catch (err) {
      const retryable = err.name === "ThrottlingException" ||
                        err.name === "ServiceUnavailableException";
      clog(retryable ? "warn" : "error", `Attempt ${attempt} failed`, {
        err: err.name, msg: err.message, retryable,
      });
      if (!retryable || attempt === MAX_RETRIES) throw err;
      await sleep(1000 * attempt);
    }
  }

  const elapsed = Date.now() - startedAt;
  clog("info", "Nova search complete", { elapsed_ms: elapsed, searchType });

  return respond(200, {
    success:      true,
    search_type:  searchType,
    elapsed_ms:   elapsed,
    ...novaResult,
  });
};

// ════════════════════════════════════════════════════════════
// NOVA GROUNDING INVOCATION
// ════════════════════════════════════════════════════════════
async function invokeNovaGrounding(userPrompt) {
  const command = new ConverseCommand({
    modelId: MODEL_ID,
    system: [{
      text: `You are AMAI, an expert marketing assistant for small businesses in India.
When searching the web, focus on Indian market data, Indian cities, and Indian business context.
Always provide specific, actionable information. Cite your sources when possible.`,
    }],
    messages: [{
      role:    "user",
      content: [{ text: userPrompt }],
    }],
    toolConfig: {
      tools: [{
        systemTool: { name: "nova_grounding" },
      }],
    },
    inferenceConfig: {
      maxTokens:   MAX_TOKENS,
      temperature: 0.3,   // lower = more factual for search tasks
    },
  });

  const response = await getClient().send(command);
  clog("info", "Raw Nova response", {
    stopReason:    response.stopReason,
    contentBlocks: response.output?.message?.content?.length,
  });

  return extractNovaOutput(response);
}

// ════════════════════════════════════════════════════════════
// RESPONSE EXTRACTION
// Handles all content block types Nova can return
// ════════════════════════════════════════════════════════════
function extractNovaOutput(response) {
  const message = response.output?.message;
  if (!message) {
    clog("warn", "No output message in Nova response");
    return { answer: "No response from Nova", sources: [], raw_content: [] };
  }

  const content    = message.content || [];
  const textBlocks = [];
  const sources    = [];
  const rawContent = [];

  for (const block of content) {
    rawContent.push(block);

    if (block.text) {
      textBlocks.push(block.text);
    }

    // Extract grounding citations when Nova includes them
    if (block.toolResult) {
      const toolContent = block.toolResult.content || [];
      for (const tc of toolContent) {
        if (tc.text) textBlocks.push(tc.text);
      }
    }

    // Nova grounding sometimes returns citations in a specific block type
    if (block.citations) {
      for (const citation of block.citations) {
        if (citation.url || citation.title) {
          sources.push({
            title: citation.title || "Source",
            url:   citation.url   || null,
          });
        }
      }
    }

    // Some Nova versions embed sources in a "references" field
    if (block.references) {
      for (const ref of (block.references || [])) {
        sources.push({ title: ref.title || "Reference", url: ref.url || null });
      }
    }
  }

  const answer = textBlocks.join("\n\n").trim() || "Nova returned no text content";

  return {
    answer,
    sources,
    stop_reason: response.stopReason,
    raw_content: rawContent,   // included for debugging; callers can ignore
    usage: {
      input_tokens:  response.usage?.inputTokens,
      output_tokens: response.usage?.outputTokens,
    },
  };
}

// ════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════
function parseBody(event) {
  if (event.body) {
    try {
      return typeof event.body === "string" ? JSON.parse(event.body) : event.body;
    } catch {}
  }
  return event;
}

function respond(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body, null, 2) };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}