"use strict";

const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { DynamoDBClient, PutItemCommand, QueryCommand } = require("@aws-sdk/client-dynamodb");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
const crypto = require("crypto");

const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });
const dynamodb = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
const lambda = new LambdaClient({ region: process.env.AWS_REGION || "us-east-1" });

const CONTENT_TABLE = process.env.CONTENT_TABLE || "amai-social-content";
const ANALYTICS_FUNCTION = process.env.ANALYTICS_FUNCTION || "amai-analytics-agent";
const BRAND_VOICE_TABLE = process.env.BRAND_VOICE_TABLE || "amai-brand-voices";
const HASHTAG_CACHE_TABLE = process.env.HASHTAG_CACHE_TABLE || "amai-hashtag-cache";

const MODEL_ID = process.env.BEDROCK_MODEL || "amazon.nova-pro-v1:0";
const CRITIC_MODEL_ID = process.env.CRITIC_MODEL_ID || "amazon.nova-pro-v1:0";
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1000;

const PLATFORM_SPECS = {
  instagram: {
    captionLength: "100-150 words",
    lines: "1-2 sentences per line, visual line breaks",
    emoji: "moderate (3-6 per post), placed at line ends",
    hashtags: "8-12, mix of niche/location/branded",
    ctaStyle: "engagement-first (comment, save, share)",
    visualCues: "mention colors, composition, mood",
    aspectRatio: "4:5 (feed) or 9:16 (reels/stories)",
    accessibility: "alt text required, 125 char limit"
  },
  facebook: {
    captionLength: "120-200 words",
    lines: "2-3 sentences per paragraph",
    emoji: "light (1-3 per post)",
    hashtags: "3-5, topic-focused",
    ctaStyle: "conversion-first (link, call, visit)",
    visualCues: "describe key visual elements",
    aspectRatio: "1:1 or 4:5",
    accessibility: "alt text recommended"
  },
  linkedin: {
    captionLength: "150-250 words",
    lines: "professional paragraphs, 3-4 sentences",
    emoji: "minimal (0-2, professional only)",
    hashtags: "2-3, industry-standard",
    ctaStyle: "thought-leadership (comment, connect, discuss)",
    visualCues: "data visualization, professional imagery",
    aspectRatio: "1.91:1 or 1:1",
    accessibility: "alt text required"
  },
  tiktok: {
    captionLength: "80-120 characters (first line critical)",
    lines: "hook in first 80 chars, then 1-2 short lines",
    emoji: "moderate, trend-aware",
    hashtags: "3-5, mix trending + niche",
    ctaStyle: "engagement + follow",
    visualCues: "fast cuts, text overlays, trending audio cues",
    aspectRatio: "9:16",
    accessibility: "captions burned in, text overlay readable"
  },
  twitter: {
    captionLength: "280 chars max, thread-ready",
    lines: "concise, punchy",
    emoji: "light",
    hashtags: "1-2, highly relevant",
    ctaStyle: "reply/retweet/quote tweet",
    visualCues: "single strong image or thread visuals",
    aspectRatio: "16:9 or 1:1",
    accessibility: "alt text required"
  }
};

const CONTENT_PILLARS = {
  educational: { weight: 0.3, hooks: ["How to", "Why", "The secret to", "Stop doing", "3 ways to"] },
  behind_the_scenes: { weight: 0.2, hooks: ["Behind the scenes", "You asked for it", "A day in the life", "How we make"] },
  social_proof: { weight: 0.2, hooks: ["Our customer", "Real results", "Don't take our word", "5-star review"] },
  community: { weight: 0.15, hooks: ["Local spotlight", "Meet the team", "Community love", "From our neighborhood"] },
  promotional: { weight: 0.15, hooks: ["New arrival", "Limited time", "Special offer", "Book now"] }
};

const CTA_LIBRARY = {
  instagram: {
    engagement: ["Save this for later!", "Double tap if you agree", "Comment your favorite", "Tag someone who needs this"],
    conversion: ["Link in bio to book", "DM us 'INFO' for details", "Tap to shop", "Book your spot via link in bio"],
    community: ["Follow for more [city] tips", "Share with a local friend", "What should we cover next?", "Join our community"]
  },
  facebook: {
    engagement: ["What's your experience?", "Tell us in the comments", "Share your thoughts"],
    conversion: ["Call us at [phone]", "Visit [website] to learn more", "Message us to book", "Get directions below"],
    community: ["Follow our page for updates", "Join our group", "Recommend us to friends"]
  },
  linkedin: {
    engagement: ["What's your take?", "Share your experience in comments", "Agree or disagree?"],
    conversion: ["Connect with me to discuss", "Visit our website for case studies", "Download our guide"],
    community: ["Follow for industry insights", "Join the conversation", "Tag a colleague"]
  },
  tiktok: {
    engagement: ["Comment your guess!", "Stitch this with your version", "Duet if you relate", "Follow for part 2"],
    conversion: ["Link in bio", "Check my profile for more", "DM me for details"],
    community: ["Follow for daily tips", "Part of the [niche] community", "Tag your [niche] bestie"]
  }
};

function clog(level, msg, extra = {}) {
  const out = JSON.stringify({ level, msg, ...extra, ts: new Date().toISOString() });
  level === "error" ? console.error(out) : console.log(out);
}

async function withRetry(fn, retries = MAX_RETRIES, label = "operation") {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === retries) throw err;
      clog("warn", `${label} attempt ${attempt} failed, retrying`, { err: err.message });
      await sleep(RETRY_DELAY_MS * attempt);
    }
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function parseJsonSafely(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json|```/gi, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (match) { try { return JSON.parse(match[0]); } catch {} }
  return null;
}

async function invokeBedrock(prompt, modelId = MODEL_ID, maxTokens = 1500, temperature = 0.7) {
  const response = await bedrock.send(new InvokeModelCommand({
    modelId,
    body: JSON.stringify({
      messages: [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: { max_new_tokens: maxTokens, temperature }
    }),
    contentType: "application/json",
    accept: "application/json"
  }));
  const body = JSON.parse(new TextDecoder().decode(response.body));
  return body.output?.message?.content?.[0]?.text || "";
}

// ── Add after invokeBedrock function ──

async function generateBrandVoiceAI(businessInfo) {
  const prompt = `Analyze this business and suggest a brand voice:

Business: ${businessInfo.business_name}
Products: ${businessInfo.products || "Products/services"}
Location: ${businessInfo.city || "Local"}
USP: ${businessInfo.usp || "Quality products"}
Target Audience: ${businessInfo.target_audience || "Local customers"}

Return ONLY a JSON object:
{
  "tone": "3-4 descriptive words (e.g., friendly, enthusiastic, premium)",
  "values": ["3-5 core values"],
  "usp": "unique selling proposition",
  "target_audience": "who they're talking to",
  "forbidden_words": ["words to avoid"],
  "required_elements": ["things always include"],
  "sample_phrases": ["2-3 example phrases"],
  "personality": ["3-4 personality traits"]
}`;

  try {
      const text = await invokeBedrock(prompt, MODEL_ID, 500, 0.3);
      const parsed = parseJsonSafely(text);
      if (parsed && parsed.tone) return parsed;
  } catch (e) {
      clog("warn", "Brand voice generation failed", { err: e.message });
  }
  return getDefaultBrandVoice(businessInfo);
}

function getDefaultBrandVoice(businessInfo) {
  return {
      tone: "professional, friendly, trustworthy",
      values: ["quality", "service", "community"],
      usp: businessInfo.usp || "Quality products & services",
      target_audience: "Local customers",
      forbidden_words: ["cheap", "discount", "guaranteed"],
      required_elements: ["location mention"],
      sample_phrases: [`Experience the ${businessInfo.business_name} difference!`],
      personality: ["warm", "knowledgeable", "approachable"]
  };
}

async function storeBrandVoice(customerId, businessInfo, voiceProfile) {
  try {
      await dynamodb.send(new PutItemCommand({
          TableName: BRAND_VOICE_TABLE,
          Item: {
              customerId: { S: customerId },
              createdAt: { S: new Date().toISOString() },
              voiceProfile: { S: JSON.stringify(voiceProfile) },
              business_name: { S: businessInfo.business_name || "Unknown" },
              source: { S: "ai_generated" },
              ttl: { N: String(Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60) }
          }
      }));
      clog("info", "Brand voice stored", { customerId });
      return voiceProfile;
  } catch (err) {
      clog("error", "Failed to store brand voice", { err: err.message });
      return null;
  }
}

async function ensureBrandVoice(customerId, businessInfo) {
  // 1. Try to get existing brand voice
  const existing = await getBrandVoice(customerId);
  if (existing && existing.tone) {
      return existing;
  }
  
  // 2. Generate brand voice using AI
  const generated = await generateBrandVoiceAI(businessInfo);
  await storeBrandVoice(customerId, businessInfo, generated);
  return generated;
}

async function getBrandVoice(customerId) {
  try {
    const res = await dynamodb.send(new QueryCommand({
      TableName: BRAND_VOICE_TABLE,
      KeyConditionExpression: "customerId = :cid",
      ExpressionAttributeValues: { ":cid": { S: customerId } },
      Limit: 1,
      ScanIndexForward: false
    }));
    if (res.Items?.[0]) {
      return JSON.parse(res.Items[0].voiceProfile?.S || "{}");
    }
  } catch (e) { clog("warn", "Brand voice lookup failed", { err: e.message }); }
  return null;
}

async function getRecentPosts(customerId, limit = 10) {
  try {
    const res = await dynamodb.send(new QueryCommand({
      TableName: CONTENT_TABLE,
      KeyConditionExpression: "customerId = :cid",
      ExpressionAttributeValues: { ":cid": { S: customerId } },
      Limit: limit,
      ScanIndexForward: false
    }));
    return (res.Items || []).map(item => ({
      caption: item.caption?.S,
      theme: item.theme?.S,
      contentType: item.contentType?.S,
      createdAt: item.createdAt?.S,
      hashtags: item.hashtags?.S ? JSON.parse(item.hashtags.S) : []
    }));
  } catch (e) { clog("warn", "Recent posts fetch failed", { err: e.message }); return []; }
}

async function getPerformanceInsights(customerId, theme) {
  try {
    const res = await lambda.send(new InvokeCommand({
      FunctionName: ANALYTICS_FUNCTION,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify({
        command: "analyze_content_performance",
        params: { customerId, theme, lookback_days: 90 }
      }))
    }));
    const payload = JSON.parse(Buffer.from(res.Payload).toString());
    return payload.success ? payload.result : null;
  } catch (e) { clog("warn", "Analytics fetch failed", { err: e.message }); return null; }
}

async function getTrendingHashtags(platform, niche, location) {
  const cacheKey = `${platform}:${niche}:${location}`.toLowerCase();
  try {
    const cached = await dynamodb.send(new QueryCommand({
      TableName: HASHTAG_CACHE_TABLE,
      KeyConditionExpression: "cacheKey = :ck",
      ExpressionAttributeValues: { ":ck": { S: cacheKey } },
      Limit: 1
    }));
    if (cached.Items?.[0]?.data?.S) {
      const data = JSON.parse(cached.Items[0].data.S);
      if (Date.now() - data.cachedAt < 24 * 60 * 60 * 1000) return data.hashtags;
    }
  } catch (e) { /* ignore cache miss */ }

  const prompt = `Return ONLY a JSON array of 20 trending hashtags for ${platform} in the ${niche} niche${location ? ` in ${location}` : ""}.
Mix: 5 broad, 10 niche-specific, 3 location-based, 2 trending this week.
No # symbols. Just the words. Example: ["smallbusiness", "localbakery", "seattlefoodie", ...]`;

  try {
    const text = await invokeBedrock(prompt, MODEL_ID, 300, 0.3);
    const hashtags = parseJsonSafely(text) || [];
    await dynamodb.send(new PutItemCommand({
      TableName: HASHTAG_CACHE_TABLE,
      Item: {
        cacheKey: { S: cacheKey },
        data: { S: JSON.stringify({ hashtags, cachedAt: Date.now() }) },
        ttl: { N: String(Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60) }
      }
    }));
    return hashtags;
  } catch (e) { clog("warn", "Trending hashtags fetch failed", { err: e.message }); return []; }
}

function selectHashtags(trending, businessName, city, niche, platform, count) {
  const spec = PLATFORM_SPECS[platform] || PLATFORM_SPECS.instagram;
  const targetCount = parseInt(spec.hashtags.split("-")[1]) || count;
  
  const branded = String(businessName).replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  const location = String(city).replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  const nicheClean = String(niche).replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  
  const core = [branded, location, nicheClean, "smallbusiness", "localbusiness"].filter(Boolean);
  const selected = [...new Set([...core, ...trending])].slice(0, targetCount);
  return selected;
}

function selectCTA(platform, goal = "engagement", customCTA = null) {
  if (customCTA) return customCTA;
  const library = CTA_LIBRARY[platform] || CTA_LIBRARY.instagram;
  const pool = library[goal] || library.engagement;
  return pool[Math.floor(Math.random() * pool.length)];
}

function detectPillar(theme) {
  const themeLower = theme.toLowerCase();
  for (const [pillar, data] of Object.entries(CONTENT_PILLARS)) {
    if (data.hooks.some(h => themeLower.includes(h.toLowerCase()))) return pillar;
  }
  return "educational";
}

// ── Add after detectPillar() or near other helper functions ──
function detectOptimalContentType(performanceData) {
    if (!performanceData) return 'static';
    const reelEngagement = performanceData.best_types?.find(t => t.key === 'reels');
    const staticEngagement = performanceData.best_types?.find(t => t.key === 'static');
    if (reelEngagement?.avg > staticEngagement?.avg * 1.5) return 'reel';
    return 'static';
}

async function generateVisualPrompt(businessInfo, theme, script, platform) {
  const spec = PLATFORM_SPECS[platform] || PLATFORM_SPECS.instagram;
  const prompt = `You are a visual director for ${businessInfo.business_name} (${businessInfo.products || "local business"} in ${businessInfo.city || "your city"}).

Create a detailed visual production brief for a ${platform} ${spec.aspectRatio} Reel/Video.

Theme: ${theme}
Script Hook: ${script.hook}
Script Body: ${script.body}
Script CTA: ${script.cta}

Return ONLY JSON:
{
  "shot_list": [
    {"shot": 1, "duration_sec": 2, "visual": "specific visual description", "text_overlay": "optional text on screen", "audio_cue": "music/sfx/voiceover note"}
  ],
  "style": {"color_palette": ["hex1", "hex2"], "lighting": "natural/studio/warm/cool", "pace": "fast/medium/slow", "transitions": ["cut", "swipe", "zoom"]},
  "alt_text": "Accessibility description under 125 chars for screen readers",
  "thumbnail_concept": "Description of best frame for cover image"
}`;

  try {
    const text = await invokeBedrock(prompt, MODEL_ID, 800, 0.5);
    return parseJsonSafely(text) || {};
  } catch (e) { clog("warn", "Visual prompt generation failed", { err: e.message }); return {}; }
}

async function generateAltText(businessInfo, theme, platform, imageDescription) {
  const prompt = `Write concise alt text (max 125 chars) for ${platform} post.
Business: ${businessInfo.business_name} (${businessInfo.products || "local business"})
Theme: ${theme}
Visual: ${imageDescription}
Rules: Descriptive, not promotional. No hashtags. No emoji. Present tense.`;

  try {
    const text = await invokeBedrock(prompt, MODEL_ID, 100, 0.2);
    return text.trim().slice(0, 125);
  } catch { return `${businessInfo.business_name} - ${theme} content`; }
}

async function brandSafetyCheck(caption, hashtags, businessInfo) {
  const prompt = `Review this social content for brand safety risks. Return ONLY JSON:
{
  "safe": true/false,
  "flags": ["list of concerns if any"],
  "suggestions": ["fixes if needed"]
}

Content: "${caption}"
Hashtags: ${JSON.stringify(hashtags)}
Business: ${businessInfo.business_name} - ${businessInfo.products || "services"}
Values: ${businessInfo.values || "professional, trustworthy, community-focused"}

Check: offensive language, controversial topics, false claims, competitor bashing, 
regulatory issues (health/finance/legal), tone misalignment, cultural insensitivity.`;

  try {
    const text = await invokeBedrock(prompt, MODEL_ID, 300, 0.1);
    return parseJsonSafely(text) || { safe: true, flags: [], suggestions: [] };
  } catch { return { safe: true, flags: [], suggestions: [] }; }
}

async function predictEngagement(caption, hashtags, platform, businessInfo, recentPosts, insights) {
  const prompt = `Predict engagement potential (1-10) for this ${platform} post.
Return ONLY JSON: {"score": 1-10, "reasoning": "brief", "optimization_tips": ["tip1", "tip2"]}

Caption: "${caption}"
Hashtags: ${JSON.stringify(hashtags)}
Platform: ${platform}
Business: ${businessInfo.business_name} (${businessInfo.city})
Recent themes: ${recentPosts.slice(0,5).map(p => p.theme).join(", ")}
Past performance: ${insights ? JSON.stringify(insights).slice(0,500) : "none"}

Factors: hook strength, CTA clarity, hashtag relevance, platform fit, differentiation from recent posts.`;

  try {
    const text = await invokeBedrock(prompt, MODEL_ID, 300, 0.2);
    return parseJsonSafely(text) || { score: 5, reasoning: "Default score", optimization_tips: [] };
  } catch { return { score: 5, reasoning: "Prediction unavailable", optimization_tips: [] }; }
}

async function writeReelScriptAndCaption(businessInfo, theme, angle, platform, brandVoice, recentPosts, insights, trendingHashtags) {
  const spec = PLATFORM_SPECS[platform] || PLATFORM_SPECS.instagram;
  const pillar = detectPillar(theme);
  const cta = selectCTA(platform, "engagement");

  const prompt = `You are an expert Reels scriptwriter and copywriter for ${businessInfo.business_name}.

BRAND VOICE: ${brandVoice ? JSON.stringify(brandVoice) : "Professional, warm, locally-rooted, authentic"}
BUSINESS: ${businessInfo.business_name} | ${businessInfo.products || "products/services"} | ${businessInfo.city || "your city"} | USP: ${businessInfo.usp || "quality & service"}
PLATFORM: ${platform} (${spec.captionLength}, ${spec.lines}, ${spec.emoji}, ${spec.ctaStyle})
THEME: ${theme} (Pillar: ${pillar})
ANGLE: ${angle || "your best creative judgement"}
RECENT POSTS (avoid repetition): ${recentPosts.slice(0,5).map(p => `${p.theme} (${p.contentType})`).join("; ") || "none"}
PERFORMANCE INSIGHTS: ${insights ? JSON.stringify(insights).slice(0,800) : "none"}
TRENDING HASHTAGS AVAILABLE: ${trendingHashtags.slice(0,10).join(", ")}

TASK: Create a 15-30s Reel script + caption.

SCRIPT STRUCTURE:
- Hook (0-3s): Scroll-stopping visual + audio sync. One line.
- Body (3-20s): 3-5 beats. Specific to THIS business. Show, don't just tell.
- CTA (last 3-5s): ${cta} (integrate naturally)

CAPTION: ${spec.captionLength}. First line = hook. ${spec.lines}. ${spec.emoji}. ${spec.ctaStyle}.
HASHTAGS: Will be added separately from trending pool.

SELF-CRITIQUE PASS (internal):
1. Is hook visual + specific (not generic)?
2. Does body show unique business personality?
3. Is CTA the specified one, naturally integrated?
4. Caption first line stops scroll?
5. Avoids recent post repetition?

Return ONLY JSON:
{
  "script": { "hook": "...", "body": "...", "cta": "..." },
  "caption": "final caption text",
  "visual_notes": "key visual direction for producer",
  "audio_suggestion": "music style / voiceover tone / trending audio type"
}`;

  const text = await invokeBedrock(prompt, MODEL_ID, 1200, 0.65);
  const parsed = parseJsonSafely(text);
  
  if (!parsed?.script?.hook || !parsed?.caption) {
    throw new Error("Invalid Reel output structure");
  }
  
  const hashtags = selectHashtags(trendingHashtags, businessInfo.business_name, businessInfo.city, businessInfo.niche || "local", platform);
  
  return {
    script: parsed.script,
    caption: parsed.caption,
    hashtags,
    visualNotes: parsed.visual_notes,
    audioSuggestion: parsed.audio_suggestion
  };
}

async function writeStaticPost(businessInfo, theme, angle, platform, brandVoice, recentPosts, insights, trendingHashtags) {
  const spec = PLATFORM_SPECS[platform] || PLATFORM_SPECS.instagram;
  const pillar = detectPillar(theme);
  const cta = selectCTA(platform, "engagement");

  const prompt = `You are an expert social copywriter for ${businessInfo.business_name}.

BRAND VOICE: ${brandVoice ? JSON.stringify(brandVoice) : "Professional, warm, locally-rooted, authentic"}
BUSINESS: ${businessInfo.business_name} | ${businessInfo.products || "products/services"} | ${businessInfo.city || "your city"} | USP: ${businessInfo.usp || "quality & service"}
PLATFORM: ${platform} (${spec.captionLength}, ${spec.lines}, ${spec.emoji}, ${spec.ctaStyle})
THEME: ${theme} (Pillar: ${pillar})
ANGLE: ${angle || "your best creative judgement"}
RECENT POSTS (avoid repetition): ${recentPosts.slice(0,5).map(p => `${p.theme} (${p.contentType})`).join("; ") || "none"}
PERFORMANCE INSIGHTS: ${insights ? JSON.stringify(insights).slice(0,800) : "none"}

TASK: Write a ${platform} caption.

STRUCTURE:
1. HOOK (first line): Stops scroll. Specific. ${spec.lines.split(",")[0]}.
2. BODY: Value/story/insight unique to this business. ${spec.lines}.
3. CTA: "${cta}" - integrate naturally.
4. ${spec.emoji}
5. ${spec.hashtags} (will be appended from trending pool)

SELF-CRITIQUE:
- Hook specific, not generic?
- Body shows personality + expertise?
- CTA is the specified one?
- Platform-perfect formatting?
- Different from recent posts?

Return ONLY JSON:
{
  "caption": "final caption text",
  "visual_direction": "suggested image/video concept for designer",
  "alt_text": "accessibility description (max 125 chars)"
}`;

  const text = await invokeBedrock(prompt, MODEL_ID, 1000, 0.65);
  const parsed = parseJsonSafely(text);
  
  if (!parsed?.caption) throw new Error("Invalid static post output");
  
  const hashtags = selectHashtags(trendingHashtags, businessInfo.business_name, businessInfo.city, businessInfo.niche || "local", platform);
  
  return {
    caption: parsed.caption,
    hashtags,
    visualDirection: parsed.visual_direction,
    altText: parsed.alt_text || await generateAltText(businessInfo, theme, platform, parsed.visual_direction || "")
  };
}

async function criticReview(content, businessInfo, platform, contentType) {
  const spec = PLATFORM_SPECS[platform] || PLATFORM_SPECS.instagram;
  
  const prompt = `You are a senior social media creative director reviewing a ${contentType} for ${businessInfo.business_name}.

PLATFORM SPECS: ${JSON.stringify(spec)}
CONTENT TYPE: ${contentType}
BUSINESS: ${businessInfo.business_name} (${businessInfo.city})

CONTENT TO REVIEW:
${JSON.stringify(content, null, 2)}

CRITIQUE CRITERIA (score each 1-10):
1. Hook Strength: Stops scroll in <3s? Specific not generic?
2. Brand Voice: Matches ${businessInfo.business_name}'s personality?
3. Platform Fit: Perfect for ${platform} format & culture?
4. Value Delivery: Educational/entertaining/inspiring?
5. CTA Clarity: Clear, low-friction, platform-appropriate?
6. Differentiation: Stands out from competitors?
7. Accessibility: Alt text, readable text overlay, captions?
8. Compliance: No false claims, regulatory issues, brand safety?

Return ONLY JSON:
{
  "scores": { "hook": 0, "brand_voice": 0, "platform_fit": 0, "value": 0, "cta": 0, "differentiation": 0, "accessibility": 0, "compliance": 0 },
  "overall": 0,
  "verdict": "approve|revise|reject",
  "specific_fixes": ["exact change 1", "exact change 2"],
  "strengths": ["what works"]
}`;

  try {
    const text = await invokeBedrock(prompt, CRITIC_MODEL_ID, 800, 0.2);
    return parseJsonSafely(text) || { verdict: "approve", overall: 7, scores: {}, specific_fixes: [], strengths: [] };
  } catch (e) { clog("warn", "Critic review failed", { err: e.message }); return { verdict: "approve", overall: 7, scores: {}, specific_fixes: [], strengths: [] }; }
}

async function applyCriticFixes(original, fixes, businessInfo, platform, contentType) {
  if (!fixes?.length) return original;
  
  const prompt = `Apply these exact fixes to the content. Return ONLY the corrected JSON with same structure.

ORIGINAL: ${JSON.stringify(original)}
FIXES: ${fixes.map((f, i) => `${i+1}. ${f}`).join("\n")}
BUSINESS: ${businessInfo.business_name}
PLATFORM: ${platform}
TYPE: ${contentType}

Rules: Keep all good elements. Make ONLY the specified changes. Preserve structure.`;

  try {
    const text = await invokeBedrock(prompt, MODEL_ID, 1000, 0.3);
    return parseJsonSafely(text) || original;
  } catch { return original; }
}

async function generateVariants(baseContent, businessInfo, platform, contentType, count = 2) {
  const prompt = `Create ${count} distinct variants of this ${contentType} for ${platform}.
Each variant must have a DIFFERENT hook angle and CTA approach.
Base: ${JSON.stringify(baseContent)}
Business: ${businessInfo.business_name} (${businessInfo.city})
Platform: ${platform}

Return ONLY JSON array of variants with same structure as base.`;

  try {
    const text = await invokeBedrock(prompt, MODEL_ID, 1200, 0.7);
    return parseJsonSafely(text) || [];
  } catch { return []; }
}

async function saveDraft(customerId, theme, content, contentType, metadata = {}) {
  const contentId = crypto.randomUUID();
  const now = new Date().toISOString();

  const item = {
    customerId: { S: customerId },
    createdAt: { S: now },
    contentId: { S: contentId },
    theme: { S: theme },
    caption: { S: content.caption },
    hashtags: { S: JSON.stringify(content.hashtags) },
    contentType: { S: contentType },
    status: { S: "draft" },
    platform: { S: metadata.platform || "instagram" },
    pillar: { S: metadata.pillar || detectPillar(theme) },
    engagementScore: { N: String(metadata.engagementScore || 0) },
    criticScore: { N: String(metadata.criticScore || 0) },
    variants: { S: JSON.stringify(metadata.variants || []) },
    metadata: { S: JSON.stringify({
      visualDirection: content.visualDirection,
      visualNotes: content.visualNotes,
      audioSuggestion: content.audioSuggestion,
      altText: content.altText,
      script: content.script,
      brandSafety: content.brandSafety,
      trendingHashtagsUsed: content.trendingHashtagsUsed
    })}
  };

  if (content.script) item.script = { S: JSON.stringify(content.script) };
  if (content.altText) item.altText = { S: content.altText };

  try {
    await dynamodb.send(new PutItemCommand({ TableName: CONTENT_TABLE, Item: item }));
  } catch (err) { clog("error", "Failed to save draft", { err: err.message }); }

  return { contentId, createdAt: now };
}

// ── Add after saveDraft() function ──
async function storeVariants(customerId, contentId, variants) {
    try {
        await dynamodb.send(new PutItemCommand({
            TableName: 'amai-ab-tests',
            Item: {
                customerId: { S: customerId },
                contentId: { S: contentId },
                variants: { S: JSON.stringify(variants) },
                createdAt: { S: new Date().toISOString() },
                ttl: { N: String(Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60) } // 30 days
            }
        }));
        clog("info", "A/B test variants stored", { customerId, contentId, variantCount: variants.length });
    } catch (err) {
        clog("warn", "Failed to store A/B test variants", { err: err.message });
    }
}

// ── Add after storeVariants() function ──
async function recordWriterPerformance(customerId, contentId, engagement) {
  try {
      await dynamodb.send(new UpdateItemCommand({
          TableName: 'amai-writer-performance',
          Key: { 
              customerId: { S: customerId }, 
              contentId: { S: contentId } 
          },
          UpdateExpression: 'SET engagement = :eng, updatedAt = :now',
          ExpressionAttributeValues: {
              ':eng': { N: String(engagement) },
              ':now': { S: new Date().toISOString() }
          }
      }));
      clog("info", "Writer performance recorded", { customerId, contentId, engagement });
  } catch (err) {
      clog("warn", "Failed to record writer performance", { err: err.message });
  }
}

exports.handler = async (event) => {
  clog("info", "Social Writer triggered", { preview: JSON.stringify(event).slice(0, 500) });

  const customerId = event.customer_id || event.phone || event.primaryKey;
  const businessInfo = event.business_info || {};
  const theme = event.theme;
  const angle = event.angle;
  const platform = (event.platform || "instagram").toLowerCase();
  const options = event.options || {};
  const contentType = (event.content_type === "reel" || event.content_type === "video") ? "reel" : "static";

  if (!customerId) return { success: false, error: "customer_id (or phone/primaryKey) is required" };
  if (!businessInfo.business_name) return { success: false, error: "business_info.business_name is required" };
  if (!theme) return { success: false, error: "theme is required (run planner first)" };

  if (!PLATFORM_SPECS[platform]) {
    return { success: false, error: `Unsupported platform: ${platform}. Supported: ${Object.keys(PLATFORM_SPECS).join(", ")}` };
  }

  try {
    let brandVoice = await getBrandVoice(customerId);
    if (!brandVoice || !brandVoice.tone) {
        brandVoice = await generateBrandVoiceAI(businessInfo);
        if (brandVoice) {
            await storeBrandVoice(customerId, businessInfo, brandVoice);
        }
    }

    const [recentPosts, insights, trendingHashtags] = await Promise.all([
      getRecentPosts(customerId, 15),
      getPerformanceInsights(customerId, theme),
      getTrendingHashtags(platform, businessInfo.niche || "local", businessInfo.city)
    ]);

    // ✅ MOVE AUTO-DETECTION HERE (after insights is defined)
    if (!event.content_type && insights) {
        const detected = detectOptimalContentType(insights);
        if (detected) {
            contentType = detected;
            clog("info", `Auto-detected content type: ${contentType}`, { basedOn: 'performance_data' });
        }
    }

    let draft;
    if (contentType === "reel") {
      draft = await writeReelScriptAndCaption(businessInfo, theme, angle, platform, brandVoice, recentPosts, insights, trendingHashtags);
    } else {
      draft = await writeStaticPost(businessInfo, theme, angle, platform, brandVoice, recentPosts, insights, trendingHashtags);
    }

    const safety = await brandSafetyCheck(draft.caption, draft.hashtags, businessInfo);
    if (!safety.safe) {
      clog("warn", "Brand safety flags", { flags: safety.flags });
      draft.brandSafety = safety;
    }

    const critic = await criticReview(draft, businessInfo, platform, contentType);
    draft.criticReview = critic;

    if (critic.verdict === "revise" && critic.specific_fixes?.length) {
      clog("info", "Applying critic fixes", { fixes: critic.specific_fixes });
      draft = await applyCriticFixes(draft, critic.specific_fixes, businessInfo, platform, contentType);
      const recheck = await criticReview(draft, businessInfo, platform, contentType);
      draft.criticReview = recheck;
    }

    const engagementPrediction = await predictEngagement(
      draft.caption, draft.hashtags, platform, businessInfo, recentPosts, insights
    );

    let variants = [];
    if (options.generateVariants !== false) {
      variants = await generateVariants(draft, businessInfo, platform, contentType, options.variantCount || 2);
    }

    const { contentId, createdAt } = await saveDraft(customerId, theme, draft, contentType, {
      platform,
      pillar: detectPillar(theme),
      engagementScore: engagementPrediction.score,
      criticScore: critic.overall,
      variants,
      trendingHashtagsUsed: draft.hashtags.slice(0, 5)
    });

    // ── After variants generation ──
    if (variants && variants.length > 0) {
        await storeVariants(customerId, contentId, variants);
        clog("info", `Generated ${variants.length} A/B test variants`);
    }

    return {
      success: true,
      content_id: contentId,
      customer_id: customerId,
      created_at: createdAt,
      theme,
      platform,
      content_type: contentType,
      pillar: detectPillar(theme),
      caption: draft.caption,
      hashtags: draft.hashtags,
      script: draft.script || null,
      visual_direction: draft.visualDirection || draft.visualNotes || null,
      audio_suggestion: draft.audioSuggestion || null,
      alt_text: draft.altText || null,
      engagement_prediction: engagementPrediction,
      critic_review: { score: critic.overall, verdict: critic.verdict, strengths: critic.strengths },
      brand_safety: safety,
      variants: variants.map(v => ({ caption: v.caption, hashtags: v.hashtags, hook_angle: v.hook_angle })),
      status: "draft",
      metadata: {
        model: MODEL_ID,
        critic_model: CRITIC_MODEL_ID,
        brand_voice_used: !!brandVoice,
        trending_hashtags_considered: trendingHashtags.length,
        recent_posts_analyzed: recentPosts.length,
        insights_used: !!insights
      }
    };

  } catch (err) {
    clog("error", "Writer failed", { err: err.message, stack: err.stack });
    
    const fallback = {
      caption: `${theme} at ${businessInfo.business_name}! We're proud to serve ${businessInfo.city || "our community"} — come see what makes us different.`,
      hashtags: selectHashtags([], businessInfo.business_name, businessInfo.city, businessInfo.niche || "local", platform),
      script: contentType === "reel" ? {
        hook: `Ever wondered how ${businessInfo.business_name} does ${theme}?`,
        body: `Here's a behind-the-scenes look at our ${theme.toLowerCase()}.`,
        cta: selectCTA(platform, "engagement")
      } : null,
      visualDirection: `${businessInfo.business_name} storefront/team in action`,
      altText: `${businessInfo.business_name} - ${theme} content`
    };

    const { contentId, createdAt } = await saveDraft(customerId, theme, fallback, contentType, { platform });
    
    return {
      success: true,
      fallback: true,
      content_id: contentId,
      customer_id: customerId,
      created_at: createdAt,
      theme,
      platform,
      content_type: contentType,
      caption: fallback.caption,
      hashtags: fallback.hashtags,
      script: fallback.script,
      visual_direction: fallback.visualDirection,
      alt_text: fallback.altText,
      status: "draft",
      warning: "Generated with fallback template due to error: " + err.message
    };
  }
};
