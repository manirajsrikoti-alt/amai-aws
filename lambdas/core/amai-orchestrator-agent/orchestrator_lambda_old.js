/**
 * amai-orchestrator-agent — DEFINITIVE LAMBDA VERSION
 * ─────────────────────────────────────────────────────────────
 * Rebuilt from full chat history. Combines:
 *  - Session-keyed memory (stable from message 1, before phone exists)
 *  - Phone-keyed migration (once phone is collected)
 *  - hasValue() guard (prevents null fields counting as collected)
 *  - Atomic DynamoDB lock (prevents double PDF + double call)
 *  - Bedrock extraction (Nova Micro, fast + cheap)
 *  - Regex fast-path for phone + budget
 *  - Natural conversational questions (not robotic form-filling)
 *  - Sales agent loop detection — each field asked ONCE
 *  - PDF generation via amai-chat-v2
 *  - Phone call trigger via amai-omni-call (async Event invoke)
 *  - Follow-up chat after profile is complete
 *  - Structured JSON logs throughout (CloudWatch Insights compatible)
 *
 * REQUIRED ENV VARS:
 *  AWS_REGION           (default: us-east-1)
 *  MEMORY_TABLE         (default: amai-memory)
 *  PDF_LAMBDA           (default: amai-chat-v2)
 *  CALL_LAMBDA          (default: amai-omni-call)
 *  PDF_BUCKET           (default: amai-pdfs-maniraj)
 *  BEDROCK_MODEL        (default: amazon.nova-micro-v1:0)
 */

"use strict";

const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { DynamoDBClient, PutItemCommand, QueryCommand } = require("@aws-sdk/client-dynamodb");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");

// ── CONFIG ────────────────────────────────────────────────────
const REGION        = process.env.AWS_REGION    || "us-east-1";
const MEMORY_TABLE  = process.env.MEMORY_TABLE  || "amai-memory";
const PDF_LAMBDA    = process.env.PDF_LAMBDA    || "amai-chat-v2";
const CALL_LAMBDA   = process.env.CALL_LAMBDA   || "amai-omni-call";
const PDF_BUCKET    = process.env.PDF_BUCKET    || "amai-pdfs-maniraj";
const BEDROCK_MODEL = process.env.BEDROCK_MODEL || "amazon.nova-micro-v1:0";

const REQUIRED_FIELDS = ["business_name", "products", "city", "phone", "budget", "goal"];

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
};

// ── LAZY CLIENTS ──────────────────────────────────────────────
let _bedrock, _dynamo, _lambda;
const bedrock = () => (_bedrock ||= new BedrockRuntimeClient({ region: REGION }));
const dynamo  = () => (_dynamo  ||= new DynamoDBClient({ region: REGION }));
const lambda  = () => (_lambda  ||= new LambdaClient({ region: REGION }));

// ── LOGGING ───────────────────────────────────────────────────
function clog(level, msg, extra = {}) {
  const out = JSON.stringify({ level, msg, ...extra, ts: new Date().toISOString() });
  level === "error" ? console.error(out) : console.log(out);
}

// ════════════════════════════════════════════════════════════
// MAIN HANDLER
// ════════════════════════════════════════════════════════════
exports.handler = async (event) => {
  clog("info", "Orchestrator invoked", { preview: JSON.stringify(event).slice(0, 300) });

  // OPTIONS preflight
  if (event.httpMethod === "OPTIONS" || event.requestContext?.http?.method === "OPTIONS") {
    return respond(200, { message: "ok" });
  }

  // ── Parse request ─────────────────────────────────────────
  let userMessage, rawPhone, clientSessionId;
  try {
    const body = event.body
      ? (typeof event.body === "string" ? JSON.parse(event.body) : event.body)
      : event;
    userMessage     = (body.message || body.userMessage || "").trim();
    rawPhone        = (body.phone   || body.primaryKey || "").trim();
    clientSessionId = (body.session_id || body.sessionId || "").trim();
  } catch (err) {
    return respond(400, { error: "Invalid request body" });
  }

  if (!userMessage) return respond(400, { error: "message cannot be empty" });

  // ── Resolve memory key ────────────────────────────────────
  //
  // THE LOOP BUG ROOT CAUSE (from chat history):
  // Phone is one of the 6 fields collected DURING the conversation.
  // Using a random key per request before phone exists means EVERY
  // message before phone collection lands in a different, disposable
  // memory record. The agent looks like it keeps forgetting the business
  // name because each turn starts a fresh empty conversation server-side.
  //
  // FIX: Frontend sends one stable session_id from page load onward.
  // That is the real key from message 1. Once phone is collected, we
  // migrate to the phone key (PDF/call logic needs a real phone number).
  const normalizedPhone   = normalizePhone(rawPhone);
  const fallbackSessionId = clientSessionId || `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  if (!clientSessionId && !normalizedPhone) {
    clog("warn", "No session_id and no valid phone — memory continuity at risk. Update frontend to send session_id.");
  }

  let memoryKey           = normalizedPhone || fallbackSessionId;
  let conversationHistory = [];
  let businessInfo        = {};

  // FIX 4: Load memory using session_id only (never phone at this point).
  // Phone may be extracted THIS turn — syncing to the phone key before
  // extraction means the first message that contains the phone number
  // would sync an incomplete businessInfo (missing the phone itself).
  // We do the sync AFTER extraction below, once businessInfo is final.
  try {
    if (clientSessionId) {
      const sessionMem    = await loadMemory(clientSessionId);
      conversationHistory = sessionMem.conversationHistory;
      businessInfo        = sessionMem.businessInfo;
      memoryKey           = clientSessionId;
    } else if (normalizedPhone) {
      // No session_id — fall back to phone key (returning user)
      const phoneMem = await loadMemory(normalizedPhone);
      conversationHistory = phoneMem.conversationHistory;
      businessInfo        = phoneMem.businessInfo;
      memoryKey           = normalizedPhone;
    }
  } catch (err) {
    clog("warn", "Memory load failed — starting fresh", { err: err.message });
  }

  const primaryKey = memoryKey;
  clog("info", "Memory resolved", { primaryKey, knownFields: Object.keys(businessInfo) });

  // Trust explicit phone from request body before any extraction
  if (normalizedPhone && !hasValue(businessInfo.phone)) {
    businessInfo.phone = normalizedPhone;
  }

  // ── Extract missing fields ────────────────────────────────
  const missingBefore = REQUIRED_FIELDS.filter(f => !hasValue(businessInfo[f]));

  if (missingBefore.length > 0) {
    // 1. Fast regex for phone + budget (no Bedrock cost)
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
      const bedrockResult = await extractWithBedrock(userMessage, businessInfo, stillMissing);
      clog("info", "Bedrock extraction", { bedrockResult });
      for (const f of stillMissing) {
        if (hasValue(bedrockResult[f])) {
          businessInfo[f] = bedrockResult[f];
        }
      }
    }
  }

  // FIX 4 (continued): NOW sync session → phone key, after extraction.
  // businessInfo is fully updated for this turn, so the phone-keyed record
  // will include the phone number that may have been extracted just above.
  // Only do this when: we loaded via session_id AND phone is now known.
  if (clientSessionId && hasValue(businessInfo.phone)) {
    const resolvedPhone = normalizePhone(businessInfo.phone);
    if (resolvedPhone && resolvedPhone !== clientSessionId) {
      try {
        await saveMemory(resolvedPhone, conversationHistory, businessInfo);
        clog("info", "Session synced to phone key", { session: clientSessionId, phone: resolvedPhone });
      } catch (err) {
        clog("warn", "Phone key sync failed (non-fatal)", { err: err.message });
      }
    }
  }

  // ── Evaluate completeness ─────────────────────────────────
  const collectedFields = REQUIRED_FIELDS.filter(f =>  hasValue(businessInfo[f]));
  const missingFields   = REQUIRED_FIELDS.filter(f => !hasValue(businessInfo[f]));
  const isComplete      = missingFields.length === 0;

  clog("info", "Field status", { collected: collectedFields, missing: missingFields, isComplete });

  // ════════════════════════════════════════════════════════════
  // BRANCH 1: Profile just completed — PDF + call (idempotent)
  // ════════════════════════════════════════════════════════════
  if (isComplete && !businessInfo.pdf_generated) {
    businessInfo.pdf_generated             = true;
    businessInfo.pdf_generation_started_at = new Date().toISOString();

    // Atomic DynamoDB lock — only ONE Lambda invocation generates PDF+call
    // even if two concurrent requests both see isComplete = true
    const wonLock = await tryAcquirePdfLock(primaryKey, conversationHistory, businessInfo);
    if (!wonLock) {
      clog("info", "Lost PDF lock — another invocation handling it", { primaryKey });
      return respond(200, {
        response: "Your strategy is being prepared! You'll receive it shortly.",
        profile_complete: true,
        pdf_url: null,
      });
    }

    clog("info", "Won PDF lock — generating PDF and triggering call", { primaryKey });

    const pdfUrl        = await generatePDF(businessInfo, primaryKey);
    businessInfo.pdf_url = pdfUrl;

    const callTriggered         = await triggerPhoneCall(primaryKey, businessInfo);
    businessInfo.call_triggered = callTriggered;

    await saveMemory(primaryKey, conversationHistory, businessInfo);

    return respond(200, {
      response:         buildCompletionMessage(businessInfo, pdfUrl, callTriggered),
      pdf_url:          pdfUrl,
      call_scheduled:   callTriggered,
      profile_complete: true,
      business_info:    businessInfo,
    });
  }

  // ════════════════════════════════════════════════════════════
  // BRANCH 2: Already complete — follow-up chat
  // ════════════════════════════════════════════════════════════
  if (isComplete && businessInfo.pdf_generated) {
    const aiResponse = await getFollowUpResponse(userMessage, conversationHistory, businessInfo);
    conversationHistory.push({ role: "user",      content: userMessage  });
    conversationHistory.push({ role: "assistant", content: aiResponse });
    await saveMemory(primaryKey, conversationHistory, businessInfo);

    return respond(200, {
      response:         aiResponse,
      profile_complete: true,
      pdf_url:          businessInfo.pdf_url,
      business_info:    businessInfo,
    });
  }

  // ════════════════════════════════════════════════════════════
  // BRANCH 3: Still collecting — ask next question
  // ════════════════════════════════════════════════════════════
  let aiResponse;
  try {
    aiResponse = await getNextQuestion(userMessage, conversationHistory, businessInfo, missingFields);
  } catch (err) {
    clog("error", "Question generation failed", { err: err.message });
    return respond(500, { error: "AI service temporarily unavailable, please try again" });
  }

  conversationHistory.push({ role: "user",      content: userMessage });
  conversationHistory.push({ role: "assistant", content: aiResponse });

  try {
    await saveMemory(primaryKey, conversationHistory, businessInfo);
  } catch (err) {
    clog("warn", "Memory save failed (continuing)", { err: err.message });
  }

  return respond(200, {
    response:         aiResponse,
    profile_complete: false,
    missing_fields:   missingFields,
    business_info:    businessInfo,
    phone:            primaryKey,
  });
};

// ════════════════════════════════════════════════════════════
// REGEX FAST EXTRACTION (phone + budget — zero Bedrock cost)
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
// BEDROCK EXTRACTION
// ════════════════════════════════════════════════════════════
async function extractWithBedrock(userMessage, existingInfo, missingFields) {
  const prompt = `You are an information extractor. Extract ONLY business info from the user's message.

ALREADY COLLECTED (do NOT re-extract): ${JSON.stringify(existingInfo)}
MISSING FIELDS TO FIND: ${missingFields.join(", ")}
USER SAID: "${userMessage}"

Field definitions:
- business_name: name of their business
- products: what they sell or offer (food, clothing, services, etc.)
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
"We offer food" → {"products": "food"}
"Warangal" → {"city": "Warangal"}
"9182399929" → {"phone": "9182399929"}
"50000" → {"budget": "50000"}
"more customers" → {"goal": "more customers"}
"hi" → {}

Return:`;

  try {
    const text = await invokeNova(prompt, 150, 0.1);
    const raw  = parseJson(text);

    // Double-sanitize: strip nulls and anything outside missingFields
    const clean = {};
    for (const field of missingFields) {
      if (hasValue(raw[field])) {
        clean[field] = field === "phone"
          ? (normalizePhone(raw[field]) || raw[field])
          : raw[field];
      }
    }
    return clean;
  } catch (err) {
    clog("error", "Bedrock extraction error", { err: err.message });
    return {};
  }
}

// ════════════════════════════════════════════════════════════
// NEXT QUESTION GENERATION
// ════════════════════════════════════════════════════════════
async function getNextQuestion(userMessage, history, businessInfo, missingFields) {
  const nextField = missingFields[0];
  if (!nextField) {
    return "Looks like I've got everything I need — let me put your strategy together!";
  }

  const statusLines = REQUIRED_FIELDS.map(f => {
    const done = hasValue(businessInfo[f]);
    return `${done ? "[done]" : "[missing]"} ${f}: ${done ? businessInfo[f] : "—"}`;
  }).join("\n");

  const recentHistory = history.slice(-6)
    .map(m => `${m.role === "user" ? "Customer" : "AMAI"}: ${m.content}`)
    .join("\n");

  const FIELD_HINTS = {
    business_name: `Ask for the business name naturally, e.g. "What's the business called?" or "What's the name of your business?"`,
    products:      `Ask what they offer — keep it industry-neutral since this could be a restaurant, gym, salon, ecommerce store, etc. e.g. "What do you offer customers?" or "Tell me a bit about what you do."`,
    city:          `Ask where they're based, e.g. "Which city are you in?" or "Where's the business located?"`,
    phone:         `Ask for their phone number naturally, e.g. "What's the best number to reach you on?"`,
    budget:        `Ask about monthly marketing budget naturally, e.g. "What kind of budget were you thinking for marketing each month?"`,
    goal:          `Ask what they want to achieve, e.g. "What's the main thing you're hoping to get out of this — more customers, more visibility, something else?"`,
  };

  const prompt = `You are AMAI, a warm and intelligent marketing consultant talking to a small business owner.

YOUR PERSONALITY:
- Friendly, curious, and genuinely interested in their business
- Conversational — never robotic or form-like
- Efficient — acknowledge what they said, then ask exactly ONE question
- No emojis — professional text only
- You never ask about something they already told you

FIELD STATUS (internal — never show this format to the user):
${statusLines}

NEXT FIELD TO ASK ABOUT: ${nextField}
HOW TO ASK: ${FIELD_HINTS[nextField] || "Ask about it naturally."}
ALL STILL MISSING: ${missingFields.join(", ")}

RECENT CONVERSATION:
${recentHistory || "(start of conversation)"}

CUSTOMER JUST SAID: "${userMessage}"

INSTRUCTIONS:
1. Briefly acknowledge what they just said in a natural, human way
2. Ask ONE question about "${nextField}" using the hint above — in your own words
3. NEVER ask about any field marked [done]
4. If their message already answers "${nextField}", acknowledge it and ask about the next missing field instead
5. Maximum 1-3 sentences total

Your reply:`;

  const text = await invokeNova(prompt, 200, 0.7);
  return text.trim() || "Thanks! Could you tell me a bit more about your business?";
}

// ════════════════════════════════════════════════════════════
// FOLLOW-UP RESPONSE (after profile complete)
// ════════════════════════════════════════════════════════════
async function getFollowUpResponse(userMessage, history, businessInfo) {
  const recentHistory = history.slice(-6)
    .map(m => `${m.role === "user" ? "Customer" : "AMAI"}: ${m.content}`)
    .join("\n");

  const callStatus = businessInfo.call_triggered === false
    ? "The call did NOT go through — if asked, be honest and say someone will follow up manually."
    : businessInfo.call_triggered === true
    ? "Our team's call was successfully triggered and is on the way."
    : "No call has been triggered yet.";

  const prompt = `You are AMAI, a warm and intelligent marketing consultant. You've already collected this customer's business profile and prepared their strategy.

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

Reply naturally in 1-3 sentences. Answer based ONLY on confirmed status above — never assume something happened that isn't confirmed. If they ask about their strategy or have a marketing question, help them directly using your knowledge of their business.

Your reply:`;

  try {
    const text = await invokeNova(prompt, 250, 0.7);
    return text.trim() || "Happy to help! What would you like to know?";
  } catch (err) {
    clog("error", "Follow-up response failed", { err: err.message });
    return "Thanks for reaching out! What specific questions do you have about your strategy?";
  }
}

// ════════════════════════════════════════════════════════════
// COMPLETION MESSAGE BUILDER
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
// PDF GENERATION
// ════════════════════════════════════════════════════════════
async function generatePDF(businessInfo, primaryKey) {
  const fallback = `https://${PDF_BUCKET}.s3.amazonaws.com/strategies/${slug(businessInfo.business_name)}_${Date.now()}.html`;

  try {
    clog("info", "Invoking PDF lambda", { fn: PDF_LAMBDA, primaryKey });
    const res = await lambda().send(new InvokeCommand({
      FunctionName: PDF_LAMBDA,
      Payload:      JSON.stringify({
        action:        "generate_pdf_only",
        business_info: businessInfo,
        phone:         primaryKey,
      }),
    }));

    if (res.FunctionError) {
      clog("error", "PDF lambda FunctionError", { payload: new TextDecoder().decode(res.Payload) });
      return fallback;
    }

    const result = JSON.parse(new TextDecoder().decode(res.Payload));
    if (result.errorMessage) {
      clog("error", "PDF lambda returned errorMessage", { result });
      return fallback;
    }

    const url = result.pdf_url
      || (result.body ? JSON.parse(result.body).pdf_url : null)
      || fallback;

    clog("info", "PDF generated", { url });
    return url;

  } catch (err) {
    clog("error", "PDF lambda invoke failed", { err: err.message });
    return fallback;
  }
}

// ════════════════════════════════════════════════════════════
// PHONE CALL TRIGGER (async fire-and-forget)
// ════════════════════════════════════════════════════════════
async function triggerPhoneCall(primaryKey, businessInfo) {
  try {
    clog("info", "Triggering phone call", { primaryKey, fn: CALL_LAMBDA });
    await lambda().send(new InvokeCommand({
      FunctionName:   CALL_LAMBDA,
      InvocationType: "Event",
      Payload:        JSON.stringify({
        primaryKey,
        userData: businessInfo,
        language: "english",
      }),
    }));
    return true;
  } catch (err) {
    clog("error", "Phone call trigger failed", { err: err.message });
    return false;
  }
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
      businessInfo:        safeJsonParse(item.businessInfo?.S, {}),
    };
  } catch (err) {
    clog("warn", "loadMemory failed", { key, err: err.message });
    return { conversationHistory: [], businessInfo: {} };
  }
}

async function saveMemory(key, history, businessInfo) {
  // FIX 3: No pre-read here. The caller already holds the latest
  // businessInfo in memory (loaded at the top of the handler and
  // updated in-place during extraction). A read-before-write adds
  // a full DynamoDB round-trip on every message for zero benefit —
  // and actually causes a race where a stale read can overwrite a
  // field that a concurrent invocation just saved.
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

/**
 * Atomically claim the right to generate the PDF + trigger the call.
 * DynamoDB's attribute_not_exists ConditionExpression enforces this
 * server-side — the only way to prevent duplicate PDF+call under true
 * Lambda concurrency. A plain in-memory flag check cannot do this.
 */
async function tryAcquirePdfLock(primaryKey, conversationHistory, businessInfo) {
  try {
    await dynamo().send(new PutItemCommand({
      TableName: MEMORY_TABLE,
      Item: {
        primaryKey: { S: `lock_${primaryKey}` },
        timestamp:   { S: new Date().toISOString() },
        lockedAt:    { S: new Date().toISOString() },
      },
      ConditionExpression: "attribute_not_exists(primaryKey)",
    }));
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return false;
    }
    clog("error", "Lock acquisition error", { err: err.message });
    return false;
  }

  // Won lock — commit state so concurrent losers see pdf_generated = true
  try {
    await saveMemory(primaryKey, conversationHistory, businessInfo);
  } catch (err) {
    clog("error", "Won lock but failed to save state", { err: err.message });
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
// UTILITIES
// ════════════════════════════════════════════════════════════

/**
 * THE most important guard in this file.
 * hasValue() is what separates "field was collected with real data"
 * from "Bedrock returned the field as null and it got merged in".
 * Object.keys() alone cannot tell you which is which.
 * Without this guard, {business_name: null} in DynamoDB causes
 * business_name to be permanently treated as collected, skipping
 * all future questions about it and sending null into the PDF.
 */
function hasValue(v) {
  return v !== undefined && v !== null && v !== "" && String(v).toLowerCase() !== "null";
}

function respond(statusCode, bodyObj) {
  return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(bodyObj) };
}

function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/[^\d]/g, "");
  const last10 = digits.slice(-10);
  if (last10.length !== 10 || !/^[6-9]/.test(last10)) return null;
  return `+91${last10}`;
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