const { DynamoDBClient, PutItemCommand, QueryCommand, GetItemCommand, ScanCommand, UpdateItemCommand } = require("@aws-sdk/client-dynamodb");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");

// ── CLIENTS ────────────────────────────────────────────────────
const dynamodb = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
const lambda = new LambdaClient({ region: process.env.AWS_REGION || "us-east-1" });
const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });

// ── CONFIG ────────────────────────────────────────────────────
const CONFIG = {
    CRITIC_TABLE: process.env.CRITIC_TABLE || "amai-critic",
    MEMORY_TABLE: process.env.MEMORY_TABLE || "amai-memory",
    PERFORMANCE_TABLE: process.env.PERFORMANCE_TABLE || "amai-performance",
    CONTENT_TABLE: process.env.CONTENT_TABLE || "amai-social-content",
    STRATEGY_TABLE: process.env.STRATEGY_TABLE || "amai-strategy",
    BEDROCK_MODEL: process.env.BEDROCK_MODEL || "amazon.nova-micro-v1:0",
    MEMORY_AGENT: process.env.MEMORY_AGENT || "amai-memory-agent",
    RESEARCHER_AGENT: process.env.RESEARCHER_AGENT || "amai-researcher-agent",
    STRATEGIST_AGENT: process.env.STRATEGIST_AGENT || "amai-strategist-agent",
    MIN_SCORE_TO_PASS: parseInt(process.env.MIN_SCORE_TO_PASS || "70", 10),
    MIN_SCORE_TO_AUTO_APPROVE: parseInt(process.env.MIN_SCORE_TO_AUTO_APPROVE || "85", 10),
    CACHE_TTL_MS: parseInt(process.env.CACHE_TTL_MS || "3600000", 10), // 1 hour
    MAX_REVIEW_HISTORY: parseInt(process.env.MAX_REVIEW_HISTORY || "100", 10),
    ENABLE_AUTO_IMPROVE: process.env.ENABLE_AUTO_IMPROVE !== "false",
    BRAND_VOICE_WEIGHT: parseFloat(process.env.BRAND_VOICE_WEIGHT || "0.3"),
    PERFORMANCE_WEIGHT: parseFloat(process.env.PERFORMANCE_WEIGHT || "0.4"),
    BEST_PRACTICE_WEIGHT: parseFloat(process.env.BEST_PRACTICE_WEIGHT || "0.3"),
};

// ── UTILITIES ──────────────────────────────────────────────────
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const withRetry = async (fn, retries = 3, baseDelay = 100) => {
    try {
        return await fn();
    } catch (err) {
        if (retries === 0) throw err;
        await sleep(baseDelay);
        return withRetry(fn, retries - 1, baseDelay * 2);
    }
};

const toDynamoItem = (obj) => {
    const result = {};
    for (const [key, value] of Object.entries(obj)) {
        if (value === null || value === undefined) continue;
        if (typeof value === 'string') result[key] = { S: value };
        else if (typeof value === 'number') result[key] = { N: String(value) };
        else if (typeof value === 'boolean') result[key] = { BOOL: value };
        else if (Array.isArray(value) || typeof value === 'object') result[key] = { S: JSON.stringify(value) };
    }
    return result;
};

const parseDynamoItem = (item) => {
    if (!item) return null;
    const result = {};
    for (const [key, value] of Object.entries(item)) {
        const type = Object.keys(value)[0];
        result[key] = value[type];
    }
    return result;
};

const safeJsonParse = (text, fallback = null) => {
    try {
        const cleaned = text.replace(/```json|```/g, '').trim();
        return JSON.parse(cleaned);
    } catch (err) {
        console.warn('JSON parse failed:', err.message, 'Text preview:', text?.substring(0, 200));
        return fallback;
    }
};

const generateCacheKey = (prefix, ...parts) => `${prefix}_${parts.join('_').toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;

const countWords = (text) => text?.trim().split(/\s+/).filter(Boolean).length || 0;
const countSentences = (text) => text?.split(/[.!?]+/).filter(s => s.trim().length > 0).length || 0;
const getReadingTime = (text) => Math.ceil(countWords(text) / 200); // minutes

// ── INVOKE OTHER AGENTS ──────────────────────────────────────
async function invokeAgent(functionName, payload) {
    try {
        const response = await lambda.send(new InvokeCommand({
            FunctionName: functionName,
            InvocationType: 'RequestResponse',
            Payload: Buffer.from(JSON.stringify(payload))
        }));
        const raw = Buffer.from(response.Payload).toString('utf-8');
        return JSON.parse(raw);
    } catch (err) {
        console.warn(`Failed to invoke ${functionName}:`, err.message);
        return null;
    }
}

// ── AGENT DEFINITION ──────────────────────────────────────────
class CriticAgent {
    constructor() {
        this.name = "CriticAgent";
        this.version = "2.0.0";
        this.cache = new Map();
        this.brandVoiceCache = new Map();
        this.scoringWeights = {
            hook: 0.15,
            structure: 0.15,
            cta: 0.15,
            hashtags: 0.10,
            brand_voice: 0.15,
            platform_fit: 0.10,
            readability: 0.10,
            engagement_potential: 0.10
        };
    }

    async handle(event) {
        const startTime = Date.now();
        console.log(`🔍 ${this.name} v${this.version} invoked:`, JSON.stringify(event, null, 2));

        const { action, data, context } = event;

        if (!action) {
            return this.errorResponse('Action is required', 400);
        }

        let result;
        try {
            switch (action) {
                case 'review_content':
                    result = await this.reviewContent(data);
                    break;
                case 'review_batch':
                    result = await this.reviewBatch(data);
                    break;
                case 'improve_content':
                    result = await this.improveContent(data);
                    break;
                case 'score_content':
                    result = await this.scoreContent(data);
                    break;
                case 'check_brand_voice':
                    result = await this.checkBrandVoice(data);
                    break;
                case 'get_critic_insights':
                    result = await this.getCriticInsights(data);
                    break;
                case 'get_review_history':
                    result = await this.getReviewHistory(data);
                    break;
                case 'health_check':
                    result = await this.healthCheck();
                    break;
                default:
                    return this.errorResponse(`Unknown action: ${action}`, 400);
            }
        } catch (err) {
            console.error(`❌ Action ${action} failed:`, err);
            return this.errorResponse(err.message, 500);
        }

        const duration = Date.now() - startTime;
        console.log(`✅ ${action} completed in ${duration}ms`);

        return {
            success: true,
            duration_ms: duration,
            timestamp: new Date().toISOString(),
            ...result
        };
    }

    errorResponse(message, statusCode = 500) {
        return {
            success: false,
            error: message,
            statusCode,
            timestamp: new Date().toISOString()
        };
    }

    // ═══════════════════════════════════════════════════════════
    // PERCEPTION — Load Brand Voice & Best Practices
    // ═══════════════════════════════════════════════════════════
    async loadBrandVoice(customerId) {
        const cacheKey = generateCacheKey('brand_voice', customerId);
        const cached = this.brandVoiceCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < CONFIG.CACHE_TTL_MS) {
            return cached.data;
        }

        try {
            // Get business info from memory
            const memoryResponse = await withRetry(() => dynamodb.send(new GetItemCommand({
                TableName: CONFIG.MEMORY_TABLE,
                Key: { primaryKey: { S: customerId } }
            })));

            const businessInfo = memoryResponse.Item ? JSON.parse(memoryResponse.Item.businessInfo?.S || '{}') : {};

            // Get best practices from memory agent
            const memoryResult = await invokeAgent(CONFIG.MEMORY_AGENT, {
                action: 'get_best_practices',
                data: { customerId }
            });

            // Get strategy for brand guidelines
            const strategyResult = await invokeAgent(CONFIG.STRATEGIST_AGENT, {
                action: 'get_strategy_history',
                data: { customerId, limit: 1, type: 'strategy' }
            });

            const latestStrategy = strategyResult?.history?.[0]?.strategy;

            const brandVoice = {
                business_name: businessInfo.business_name || 'Unknown Business',
                industry: businessInfo.products || businessInfo.industry || 'General',
                city: businessInfo.city || 'Unknown',
                tone: businessInfo.tone || 'friendly',
                values: businessInfo.values || [],
                usp: businessInfo.usp || '',
                target_audience: businessInfo.target_audience || 'Local customers',
                forbidden_words: businessInfo.forbidden_words || [],
                required_elements: businessInfo.required_elements || [],
                best_practices: memoryResult?.data?.recommendations || [],
                strategy_pillars: latestStrategy?.content_pillars || [],
                theme_rotation: latestStrategy?.theme_rotation || [],
                hashtag_strategy: latestStrategy?.hashtag_strategy || {}
            };

            this.brandVoiceCache.set(cacheKey, { data: brandVoice, timestamp: Date.now() });
            return brandVoice;
        } catch (err) {
            console.warn('Failed to load brand voice:', err.message);
            return this.getDefaultBrandVoice();
        }
    }

    getDefaultBrandVoice() {
        return {
            business_name: 'Local Business',
            industry: 'General',
            city: 'Local',
            tone: 'friendly',
            values: ['quality', 'service', 'community'],
            usp: 'Personalized service',
            target_audience: 'Local community',
            forbidden_words: ['cheap', 'discount', 'guaranteed'],
            required_elements: ['location mention', 'contact info'],
            best_practices: [
                'Use strong hooks in first sentence',
                'Include a clear call-to-action',
                'Use 3-5 relevant hashtags',
                'Post at optimal times'
            ],
            strategy_pillars: [],
            theme_rotation: [],
            hashtag_strategy: {}
        };
    }

    // ═══════════════════════════════════════════════════════════
    // REASONING — Score Content (Multi-dimensional)
    // ═══════════════════════════════════════════════════════════
    async scoreContent(data) {
        const { caption, hashtags, theme, format, platform = 'instagram', customerId } = data;

        if (!caption && !hashtags) {
            return this.errorResponse('At least caption or hashtags required', 400);
        }

        const brandVoice = customerId ? await this.loadBrandVoice(customerId) : this.getDefaultBrandVoice();

        // Run AI-powered scoring
        const aiScore = await this.getAIScore({ caption, hashtags, theme, format, platform, brandVoice });

        // Run rule-based scoring as backup/validation
        const ruleScore = this.getRuleBasedScore({ caption, hashtags, theme, format, platform, brandVoice });

        // Combine scores (weighted average)
        const finalScore = Math.round(aiScore.score * 0.7 + ruleScore.score * 0.3);
        const passed = finalScore >= CONFIG.MIN_SCORE_TO_PASS;
        const autoApprove = finalScore >= CONFIG.MIN_SCORE_TO_AUTO_APPROVE;

        // Merge details
        const details = {
            ...ruleScore.details,
            ai_analysis: aiScore.details,
            brand_voice_alignment: aiScore.brand_voice_alignment,
            performance_prediction: aiScore.performance_prediction
        };

        return {
            score: Math.min(100, Math.max(0, finalScore)),
            passed,
            auto_approve: autoApprove,
            details,
            weights_used: this.scoringWeights,
            brand_voice: {
                tone: brandVoice.tone,
                industry: brandVoice.industry
            }
        };
    }

    async getAIScore(data) {
        const { caption, hashtags, theme, format, platform, brandVoice } = data;

        try {
            const prompt = `You are an expert social media content critic. Score this content across multiple dimensions.

CONTENT TO REVIEW:
- Platform: ${platform}
- Format: ${format || 'post'}
- Theme: ${theme || 'Not specified'}
- Caption: "${caption || 'No caption provided'}"
- Hashtags: ${JSON.stringify(hashtags || [])}

BRAND VOICE:
- Business: ${brandVoice.business_name} (${brandVoice.industry}, ${brandVoice.city})
- Tone: ${brandVoice.tone}
- Values: ${JSON.stringify(brandVoice.values)}
- USP: ${brandVoice.usp}
- Target Audience: ${brandVoice.target_audience}
- Forbidden Words: ${JSON.stringify(brandVoice.forbidden_words)}
- Strategy Pillars: ${JSON.stringify(brandVoice.strategy_pillars?.map(p => p.pillar) || [])}

SCORING DIMENSIONS (0-100 each):
1. HOOK (15%): First sentence grabs attention, creates curiosity
2. STRUCTURE (15%): Logical flow, readable, appropriate length
3. CTA (15%): Clear, compelling call-to-action
4. HASHTAGS (10%): Relevant, right quantity (3-10), mix of niche/broad
5. BRAND VOICE (15%): Matches tone, values, speaks to target audience
6. PLATFORM FIT (10%): Optimized for ${platform} ${format ? `(${format})` : ''}
7. READABILITY (10%): Easy to read, good sentence variety, appropriate emojis
8. ENGAGEMENT POTENTIAL (10%): Likely to generate comments, shares, saves

Return ONLY a JSON object:
{
    "score": 75,
    "details": {
        "hook": {"score": 80, "feedback": "Strong opening question"},
        "structure": {"score": 70, "feedback": "Good flow but could use line breaks"},
        "cta": {"score": 60, "feedback": "CTA present but weak"},
        "hashtags": {"score": 85, "feedback": "Good mix of local and industry tags"},
        "brand_voice": {"score": 75, "feedback": "Matches friendly tone"},
        "platform_fit": {"score": 80, "feedback": "Optimized for Reels"},
        "readability": {"score": 90, "feedback": "Easy to read, good emoji use"},
        "engagement_potential": {"score": 70, "feedback": "Question at end encourages comments"}
    },
    "brand_voice_alignment": {
        "tone_match": true,
        "values_reflected": ["quality", "community"],
        "forbidden_words_used": [],
        "missing_required": []
    },
    "performance_prediction": {
        "estimated_engagement_rate": "3-5%",
        "estimated_reach": "1000-2000",
        "confidence": "medium"
    }
}`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 1200, temperature: 0.2 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const parsed = safeJsonParse(text);

            if (!parsed) throw new Error('Failed to parse AI score');

            return this.validateAIScore(parsed);
        } catch (err) {
            console.warn('AI scoring failed, using rule-based only:', err.message);
            return { score: 50, details: {}, brand_voice_alignment: {}, performance_prediction: {} };
        }
    }

    validateAIScore(parsed) {
        const defaultDetails = {
            hook: { score: 50, feedback: 'Not analyzed' },
            structure: { score: 50, feedback: 'Not analyzed' },
            cta: { score: 50, feedback: 'Not analyzed' },
            hashtags: { score: 50, feedback: 'Not analyzed' },
            brand_voice: { score: 50, feedback: 'Not analyzed' },
            platform_fit: { score: 50, feedback: 'Not analyzed' },
            readability: { score: 50, feedback: 'Not analyzed' },
            engagement_potential: { score: 50, feedback: 'Not analyzed' }
        };

        return {
            score: Math.min(100, Math.max(0, parsed.score || 50)),
            details: { ...defaultDetails, ...(parsed.details || {}) },
            brand_voice_alignment: parsed.brand_voice_alignment || {},
            performance_prediction: parsed.performance_prediction || {}
        };
    }

    getRuleBasedScore(data) {
        const { caption, hashtags, theme, format, platform, brandVoice } = data;
        let score = 0;
        const details = {};

        // 1. Caption Length & Structure (15 pts)
        if (caption) {
            const wordCount = countWords(caption);
            const sentenceCount = countSentences(caption);
            const readingTime = getReadingTime(caption);

            if (wordCount >= 30 && wordCount <= 300) {
                score += 15;
                details.structure = { score: 15, message: `Good length (${wordCount} words, ~${readingTime} min read)` };
            } else if (wordCount > 0 && wordCount < 30) {
                score += 5;
                details.structure = { score: 5, message: `Too short (${wordCount} words)` };
            } else if (wordCount > 300) {
                score += 10;
                details.structure = { score: 10, message: `Long but acceptable (${wordCount} words)` };
            } else {
                details.structure = { score: 0, message: 'No caption' };
            }

            // 2. Hook (15 pts)
            const firstSentence = caption.split(/[.!?]/)[0]?.trim() || '';
            const hasQuestion = firstSentence.includes('?');
            const hasExclamation = firstSentence.includes('!');
            const addressesReader = /\b(you|your|yours)\b/i.test(firstSentence);
            const hasNumber = /\d/.test(firstSentence);
            const startsWithVerb = /^(discover|learn|get|find|see|watch|read|try|join|grab|save)/i.test(firstSentence);

            let hookScore = 0;
            if (hasQuestion) hookScore += 5;
            if (hasExclamation) hookScore += 3;
            if (addressesReader) hookScore += 4;
            if (hasNumber) hookScore += 3;
            if (startsWithVerb) hookScore += 5;

            score += Math.min(15, hookScore);
            details.hook = { 
                score: Math.min(15, hookScore), 
                message: hookScore >= 10 ? 'Strong hook detected' : 'Weak hook - consider question or direct address' 
            };

            // 3. CTA (15 pts)
            const ctaPatterns = [
                { pattern: /comment|share your|tell us|what do you think/i, weight: 5, type: 'engagement' },
                { pattern: /save this|bookmark|pin for later/i, weight: 5, type: 'save' },
                { pattern: /tag a|tag someone|share with/i, weight: 5, type: 'share' },
                { pattern: /link in bio|click link|visit|shop|buy|order/i, weight: 5, type: 'conversion' },
                { pattern: /follow|subscribe|join/i, weight: 3, type: 'follow' },
                { pattern: /dm|message|contact/i, weight: 3, type: 'direct' }
            ];

            let ctaScore = 0;
            const foundCTAs = [];
            for (const { pattern, weight, type } of ctaPatterns) {
                if (pattern.test(caption)) {
                    ctaScore += weight;
                    foundCTAs.push(type);
                }
            }

            score += Math.min(15, ctaScore);
            details.cta = { 
                score: Math.min(15, ctaScore), 
                message: foundCTAs.length > 0 ? `CTA found: ${foundCTAs.join(', ')}` : 'No clear CTA detected' 
            };

            // 4. Readability (10 pts)
            let readabilityScore = 5;
            if (sentenceCount >= 3 && sentenceCount <= 10) readabilityScore += 2;
            if (/[\u{1F300}-\u{1F9FF}]/u.test(caption)) readabilityScore += 2; // emojis
            if (!/[A-Z]{3,}/.test(caption)) readabilityScore += 1; // not all caps
            if (caption.includes('\n')) readabilityScore += 1; // line breaks

            score += Math.min(10, readabilityScore);
            details.readability = { 
                score: Math.min(10, readabilityScore), 
                message: readabilityScore >= 8 ? 'Good readability' : 'Could improve formatting' 
            };
        } else {
            details.structure = { score: 0, message: 'No caption provided' };
            details.hook = { score: 0, message: 'No caption for hook analysis' };
            details.cta = { score: 0, message: 'No caption for CTA analysis' };
            details.readability = { score: 0, message: 'No caption' };
        }

        // 5. Hashtags (10 pts)
        if (hashtags && hashtags.length > 0) {
            const tagCount = hashtags.length;
            const hasLocation = hashtags.some(t => t.toLowerCase().includes('local') || t.toLowerCase().includes('city'));
            const hasIndustry = hashtags.some(t => t.length > 3);
            const hasBranded = hashtags.some(t => t.toLowerCase().includes('brand') || t.toLowerCase().includes('business'));

            let tagScore = 0;
            if (tagCount >= 3 && tagCount <= 10) tagScore += 5;
            else if (tagCount >= 1 && tagCount < 3) tagScore += 2;
            else if (tagCount > 10) tagScore += 1;

            if (hasLocation) tagScore += 2;
            if (hasIndustry) tagScore += 2;
            if (hasBranded) tagScore += 1;

            score += Math.min(10, tagScore);
            details.hashtags = { 
                score: Math.min(10, tagScore), 
                message: `${tagCount} hashtags${hasLocation ? ' + location' : ''}${hasIndustry ? ' + industry' : ''}` 
            };
        } else {
            details.hashtags = { score: 0, message: 'No hashtags provided' };
        }

        // 6. Brand Voice (15 pts) - simplified rule-based
        let brandScore = 10; // base
        if (caption) {
            const lowerCaption = caption.toLowerCase();
            const forbiddenUsed = brandVoice.forbidden_words.filter(w => lowerCaption.includes(w.toLowerCase()));
            if (forbiddenUsed.length === 0) brandScore += 3;
            else brandScore -= forbiddenUsed.length * 2;

            const valuesReflected = brandVoice.values.filter(v => lowerCaption.includes(v.toLowerCase()));
            brandScore += Math.min(2, valuesReflected.length);

            const requiredMissing = brandVoice.required_elements.filter(r => !lowerCaption.includes(r.toLowerCase()));
            brandScore -= requiredMissing.length;
        }
        score += Math.max(0, Math.min(15, brandScore));
        details.brand_voice = { 
            score: Math.max(0, Math.min(15, brandScore)), 
            message: brandScore >= 12 ? 'Good brand alignment' : 'Review brand guidelines' 
        };

        // 7. Platform Fit (10 pts)
        let platformScore = 5;
        if (format === 'reels' && caption && caption.length < 200) platformScore += 3;
        if (format === 'carousel' && caption && caption.includes('\n')) platformScore += 2;
        if (format === 'stories' && caption && caption.length < 100) platformScore += 3;
        if (platform === 'instagram' && hashtags && hashtags.length >= 3) platformScore += 2;

        score += Math.min(10, platformScore);
        details.platform_fit = { 
            score: Math.min(10, platformScore), 
            message: platformScore >= 8 ? `Well optimized for ${format || 'feed'}` : 'Consider platform-specific optimization' 
        };

        // 8. Engagement Potential (10 pts) - heuristic
        let engagementScore = 5;
        if (caption) {
            const lower = caption.toLowerCase();
            if (/\?/.test(caption)) engagementScore += 2; // questions drive comments
            if (/\b(this or that|choose|pick|vote|poll)\b/i.test(caption)) engagementScore += 3;
            if (/\b(agree|disagree|true|false|yes|no)\b/i.test(lower)) engagementScore += 1;
            if (caption.length > 100 && caption.length < 300) engagementScore += 1; // sweet spot
        }
        score += Math.min(10, engagementScore);
        details.engagement_potential = { 
            score: Math.min(10, engagementScore), 
            message: engagementScore >= 8 ? 'High engagement potential' : 'Standard engagement potential' 
        };

        return {
            score: Math.min(100, Math.max(0, score)),
            details,
            passed: score >= CONFIG.MIN_SCORE_TO_PASS
        };
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Review Content
    // ═══════════════════════════════════════════════════════════
    async reviewContent(data) {
        const { customerId, content_id, caption, hashtags, theme, format, platform = 'instagram', auto_improve } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        // Score the content
        const scoring = await this.scoreContent({ caption, hashtags, theme, format, platform, customerId });

        // Get improvements if score is low or requested
        let improvements = null;
        if (!scoring.passed || auto_improve || CONFIG.ENABLE_AUTO_IMPROVE) {
            improvements = await this.generateImprovements({
                customerId,
                caption,
                hashtags,
                theme,
                format,
                platform,
                score: scoring.score,
                brand_voice: scoring.brand_voice
            });
        }

        // Store the review
        const reviewRecord = {
            content_id,
            caption,
            hashtags,
            theme,
            format,
            platform,
            score: scoring.score,
            passed: scoring.passed,
            auto_approve: scoring.auto_approve,
            details: scoring.details,
            improvements,
            reviewedAt: new Date().toISOString()
        };

        await this.storeReview(customerId, reviewRecord);

        // Determine status
        let status = 'needs_improvement';
        if (scoring.auto_approve) status = 'auto_approved';
        else if (scoring.passed) status = 'approved';
        else if (scoring.score >= 50) status = 'needs_polish';

        return {
            success: true,
            content_id,
            score: scoring.score,
            passed: scoring.passed,
            auto_approve: scoring.auto_approve,
            status,
            details: scoring.details,
            improvements,
            message: this.getStatusMessage(status, scoring.score),
            brand_voice: scoring.brand_voice
        };
    }

    getStatusMessage(status, score) {
        const messages = {
            auto_approved: `Excellent! Score: ${score}/100 - Auto-approved for publishing`,
            approved: `Good! Score: ${score}/100 - Approved for publishing`,
            needs_polish: `Score: ${score}/100 - Minor improvements recommended`,
            needs_improvement: `Score: ${score}/100 - Significant improvements needed before publishing`
        };
        return messages[status] || `Score: ${score}/100`;
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Batch Review
    // ═══════════════════════════════════════════════════════════
    async reviewBatch(data) {
        const { customerId, contents, auto_improve = false } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        if (!contents || !Array.isArray(contents) || contents.length === 0) {
            return this.errorResponse('contents array is required', 400);
        }

        if (contents.length > 20) {
            return this.errorResponse('Maximum 20 items per batch', 400);
        }

        const results = [];
        for (const content of contents) {
            try {
                const result = await this.reviewContent({
                    customerId,
                    content_id: content.content_id || `batch_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                    caption: content.caption,
                    hashtags: content.hashtags,
                    theme: content.theme,
                    format: content.format,
                    platform: content.platform || 'instagram',
                    auto_improve
                });
                results.push({ content_id: content.content_id, ...result });
            } catch (err) {
                results.push({ 
                    content_id: content.content_id, 
                    success: false, 
                    error: err.message 
                });
            }
        }

        const passed = results.filter(r => r.passed).length;
        const avgScore = results.reduce((sum, r) => sum + (r.score || 0), 0) / results.length;

        return {
            success: true,
            message: `Batch review complete: ${passed}/${results.length} passed`,
            total_reviewed: results.length,
            passed_count: passed,
            failed_count: results.length - passed,
            average_score: Math.round(avgScore),
            results
        };
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Generate Improvements
    // ═══════════════════════════════════════════════════════════
    async generateImprovements(data) {
        const { customerId, caption, hashtags, theme, format, platform, score, brand_voice } = data;

        try {
            const brandVoice = brand_voice || await this.loadBrandVoice(customerId);
            const bestPractices = brandVoice.best_practices;

            const prompt = `You are a content optimization expert. Improve this content based on the score and brand voice.

ORIGINAL CONTENT:
- Theme: ${theme || 'General'}
- Format: ${format || 'post'}
- Platform: ${platform}
- Caption: "${caption || 'No caption provided'}"
- Hashtags: ${JSON.stringify(hashtags || [])}
- Current Score: ${score}/100

BRAND VOICE:
- Tone: ${brandVoice.tone}
- Values: ${JSON.stringify(brandVoice.values)}
- USP: ${brandVoice.usp}
- Target Audience: ${brandVoice.target_audience}
- Forbidden Words: ${JSON.stringify(brandVoice.forbidden_words)}
- Strategy Pillars: ${JSON.stringify(brandVoice.strategy_pillars?.map(p => p.pillar) || [])}

BEST PRACTICES:
${JSON.stringify(bestPractices, null, 2)}

IMPROVEMENT PRIORITIES:
${score < 50 ? 'CRITICAL: Major structural fixes needed' : score < 70 ? 'HIGH: Fix hook, CTA, and structure' : 'MEDIUM: Polish and optimize'}

Return ONLY a JSON object:
{
    "critical_improvements": ["Specific fix 1", "Specific fix 2"],
    "suggestions": ["Polish suggestion 1", "Polish suggestion 2"],
    "improved_caption": "Complete rewritten caption with all improvements",
    "improved_hashtags": ["#optimized", "#hashtags"],
    "rationale": "Why these changes will improve the score",
    "estimated_new_score": 85,
    "changes_made": ["Added hook", "Strengthened CTA", "Added location hashtags"]
}`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 1000, temperature: 0.3 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const parsed = safeJsonParse(text);

            if (!parsed) throw new Error('Failed to parse improvements');

            return {
                critical_improvements: parsed.critical_improvements || [],
                suggestions: parsed.suggestions || [],
                improved_caption: parsed.improved_caption || caption,
                improved_hashtags: parsed.improved_hashtags || hashtags,
                rationale: parsed.rationale || 'Improvements based on best practices',
                estimated_new_score: parsed.estimated_new_score || Math.min(100, (score || 50) + 20),
                changes_made: parsed.changes_made || []
            };
        } catch (err) {
            console.warn('Failed to generate improvements via AI:', err.message);
            return this.getDefaultImprovements(caption, hashtags, score);
        }
    }

    getDefaultImprovements(caption, hashtags, score) {
        const improvements = [];
        const suggestions = [];
        let improvedCaption = caption || '';
        let improvedHashtags = hashtags || [];

        if (!caption || caption.length < 30) {
            improvements.push('Add a compelling caption (30-300 words)');
            improvedCaption = 'Discover what makes our service unique! 🌟';
        } else {
            if (!/\?/.test(caption)) {
                suggestions.push('Add a question to encourage comments');
                improvedCaption += '\n\nWhat do you think? Let us know in the comments! 👇';
            }
            if (!/comment|share|save|tag|follow|visit|shop|dm/i.test(caption)) {
                improvements.push('Add a clear call-to-action');
                improvedCaption += '\n\nFollow for more tips! 👉';
            }
            if (!/[\u{1F300}-\u{1F9FF}]/u.test(caption)) {
                suggestions.push('Add emojis for personality');
                improvedCaption = improvedCaption.replace('.', ' ✨');
            }
        }

        if (!hashtags || hashtags.length < 3) {
            improvements.push('Add 3-5 relevant hashtags');
            improvedHashtags = ['#localbusiness', '#smallbusiness', '#community', '#supportlocal', '#quality'];
        } else if (hashtags.length > 10) {
            suggestions.push('Reduce hashtags to 10 or fewer');
            improvedHashtags = hashtags.slice(0, 10);
        }

        return {
            critical_improvements: improvements,
            suggestions,
            improved_caption: improvedCaption,
            improved_hashtags: improvedHashtags,
            rationale: 'Standard improvements for better engagement and brand alignment',
            estimated_new_score: Math.min(100, (score || 50) + 25),
            changes_made: [...improvements, ...suggestions]
        };
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Improve Content (Full Rewrite)
    // ═══════════════════════════════════════════════════════════
    async improveContent(data) {
        const { customerId, caption, hashtags, theme, format, platform = 'instagram', style = 'friendly', preserve_core_message = true } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        try {
            const brandVoice = await this.loadBrandVoice(customerId);

            const prompt = `You are a professional social media copywriter. Rewrite this content to maximize engagement while maintaining brand voice.

ORIGINAL:
- Theme: ${theme || 'General'}
- Format: ${format || 'post'}
- Platform: ${platform}
- Style: ${style}
- Preserve Core Message: ${preserve_core_message}
- Caption: "${caption || 'No caption provided'}"
- Hashtags: ${JSON.stringify(hashtags || [])}

BRAND VOICE:
- Business: ${brandVoice.business_name}
- Industry: ${brandVoice.industry}
- Location: ${brandVoice.city}
- Tone: ${brandVoice.tone}
- Values: ${JSON.stringify(brandVoice.values)}
- USP: ${brandVoice.usp}
- Target Audience: ${brandVoice.target_audience}
- Forbidden Words: ${JSON.stringify(brandVoice.forbidden_words)}

FORMAT REQUIREMENTS:
${format === 'reels' ? '- Short, punchy, visual-first caption (under 150 chars ideal)\n- Strong hook in first 3 words\n- Clear CTA for engagement' : 
  format === 'carousel' ? '- Structured with clear sections/bullets\n- Educational value\n- "Save this" CTA' : 
  format === 'stories' ? '- Very short (under 100 chars)\n- Interactive (poll, question, slider)\n- Direct address' : 
  '- Clear, engaging, well-formatted\n- Hook + Value + CTA'}

Return ONLY a JSON object:
{
    "improved_caption": "Complete rewritten caption",
    "improved_hashtags": ["#optimized", "#hashtag", "#mix"],
    "key_changes": ["Specific change 1", "Specific change 2"],
    "expected_impact": "How this improves performance",
    "alternative_versions": [
        {"style": "professional", "caption": "Professional version"},
        {"style": "casual", "caption": "Casual version"},
        {"style": "urgent", "caption": "FOMO/urgency version"}
    ],
    "format_tips": ["Tip 1 for this format", "Tip 2"]
}`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 1200, temperature: 0.4 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const parsed = safeJsonParse(text);

            if (!parsed) throw new Error('Failed to parse improved content');

            return {
                success: true,
                original_caption: caption,
                original_hashtags: hashtags,
                improved_caption: parsed.improved_caption || caption,
                improved_hashtags: parsed.improved_hashtags || hashtags,
                key_changes: parsed.key_changes || [],
                expected_impact: parsed.expected_impact || 'Optimized for engagement and brand alignment',
                alternative_versions: parsed.alternative_versions || [],
                format_tips: parsed.format_tips || []
            };
        } catch (err) {
            console.warn('Failed to improve content via AI:', err.message);
            return this.getFallbackImprovement(caption, hashtags, format);
        }
    }

    getFallbackImprovement(caption, hashtags, format) {
        const base = caption || 'Check out our latest update!';
        const hooks = ['🚀 ', '✨ ', '💡 ', '🔥 ', '💪 '];
        const ctas = ['\n\nWhat do you think? Comment below! 👇', '\n\nSave this for later! 💾', '\n\nTag someone who needs this! 👥', '\n\nFollow for more! 👉'];
        
        return {
            success: true,
            original_caption: caption,
            original_hashtags: hashtags,
            improved_caption: `${hooks[Math.floor(Math.random() * hooks.length)]}${base}${ctas[Math.floor(Math.random() * ctas.length)]}`,
            improved_hashtags: hashtags && hashtags.length > 0 ? [...hashtags, '#engagement', '#community'] : ['#smallbusiness', '#localbusiness', '#community', '#engagement', '#quality'],
            key_changes: ['Added engaging hook', 'Added clear CTA', 'Added emojis', 'Optimized hashtags'],
            expected_impact: 'Improved engagement through better structure and calls-to-action',
            alternative_versions: [],
            format_tips: [`Optimize for ${format || 'feed'} format`]
        };
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Check Brand Voice
    // ═══════════════════════════════════════════════════════════
    async checkBrandVoice(data) {
        const { customerId, caption, hashtags } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        if (!caption) {
            return this.errorResponse('caption is required for brand voice check', 400);
        }

        const brandVoice = await this.loadBrandVoice(customerId);
        const lowerCaption = caption.toLowerCase();

        const violations = [];
        const alignments = [];

        // Check forbidden words
        for (const word of brandVoice.forbidden_words) {
            if (lowerCaption.includes(word.toLowerCase())) {
                violations.push({ type: 'forbidden_word', word, severity: 'high' });
            }
        }

        // Check required elements
        for (const element of brandVoice.required_elements) {
            if (!lowerCaption.includes(element.toLowerCase())) {
                violations.push({ type: 'missing_required', element, severity: 'medium' });
            }
        }

        // Check values reflection
        for (const value of brandVoice.values) {
            if (lowerCaption.includes(value.toLowerCase())) {
                alignments.push({ type: 'value_reflected', value });
            }
        }

        // Check tone alignment (simplified)
        const toneMarkers = {
            friendly: ['you', 'your', 'we', 'our', 'love', 'happy', 'excited', 'welcome'],
            professional: ['we provide', 'our service', 'expertise', 'quality', 'solution', 'deliver'],
            casual: ['hey', 'guys', 'awesome', 'cool', 'check out', 'grab'],
            authoritative: ['proven', 'leading', 'expert', 'best', 'top', 'industry']
        };

        const targetTone = brandVoice.tone.toLowerCase();
        const markers = toneMarkers[targetTone] || toneMarkers.friendly;
        const toneMatches = markers.filter(m => lowerCaption.includes(m));
        
        if (toneMatches.length > 0) {
            alignments.push({ type: 'tone_match', tone: targetTone, markers: toneMatches });
        } else {
            violations.push({ type: 'tone_mismatch', expected: targetTone, severity: 'low' });
        }

        // Check USP mention
        if (brandVoice.usp && !lowerCaption.includes(brandVoice.usp.toLowerCase().substring(0, 20))) {
            violations.push({ type: 'usp_missing', severity: 'low' });
        }

        const score = Math.max(0, 100 - violations.filter(v => v.severity === 'high').length * 20 
            - violations.filter(v => v.severity === 'medium').length * 10 
            - violations.filter(v => v.severity === 'low').length * 5);

        return {
            success: true,
            score,
            passed: score >= 70,
            violations,
            alignments,
            brand_voice: {
                tone: brandVoice.tone,
                values: brandVoice.values,
                usp: brandVoice.usp
            },
            recommendations: violations.map(v => 
                v.type === 'forbidden_word' ? `Remove "${v.word}"` :
                v.type === 'missing_required' ? `Add ${v.element}` :
                v.type === 'tone_mismatch' ? `Use more ${v.expected} language` :
                v.type === 'usp_missing' ? 'Mention your unique value proposition' : 'Review brand guidelines'
            )
        };
    }

    // ═══════════════════════════════════════════════════════════
    // MEMORY — Store Review
    // ═══════════════════════════════════════════════════════════
    async storeReview(customerId, review) {
        const item = toDynamoItem({
            customerId,
            timestamp: new Date().toISOString(),
            review: JSON.stringify(review),
            score: review.score,
            status: review.status || 'reviewed',
            ttl: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60
        });

        await withRetry(() => dynamodb.send(new PutItemCommand({
            TableName: CONFIG.CRITIC_TABLE,
            Item: item
        })));

        console.log(`📝 Review stored for ${customerId}: ${review.content_id || 'unknown'} (Score: ${review.score})`);
    }

    // ═══════════════════════════════════════════════════════════
    // MEMORY — Get Critic Insights
    // ═══════════════════════════════════════════════════════════
    async getCriticInsights(data) {
        const { customerId, limit = 50, period_days = 30 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        try {
            const cutoffDate = new Date(Date.now() - period_days * 24 * 60 * 60 * 1000).toISOString();
            
            const response = await withRetry(() => dynamodb.send(new QueryCommand({
                TableName: CONFIG.CRITIC_TABLE,
                KeyConditionExpression: 'customerId = :cid AND #ts >= :cutoff',
                ExpressionAttributeNames: { '#ts': 'timestamp' },
                ExpressionAttributeValues: { 
                    ':cid': { S: customerId },
                    ':cutoff': { S: cutoffDate }
                },
                ScanIndexForward: false,
                Limit: limit
            })));

            const reviews = (response.Items || []).map(item => {
                const parsed = parseDynamoItem(item);
                return {
                    timestamp: parsed.timestamp,
                    ...JSON.parse(parsed.review || '{}'),
                    score: parseInt(parsed.score || '0', 10)
                };
            });

            if (reviews.length === 0) {
                return {
                    success: true,
                    message: 'No reviews in period',
                    reviews: [],
                    stats: null,
                    period_days
                };
            }

            // Calculate comprehensive stats
            const scores = reviews.map(r => r.score || 0);
            const statuses = reviews.map(r => r.status || 'unknown');
            const formats = reviews.map(r => r.format || 'unknown');
            const themes = reviews.map(r => r.theme || 'unknown');

            const stats = {
                total_reviews: reviews.length,
                average_score: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
                median_score: this.getMedian(scores),
                pass_rate: Math.round((scores.filter(s => s >= CONFIG.MIN_SCORE_TO_PASS).length / scores.length) * 100),
                auto_approve_rate: Math.round((reviews.filter(r => r.auto_approve).length / reviews.length) * 100),
                min_score: Math.min(...scores),
                max_score: Math.max(...scores),
                score_distribution: this.getScoreDistribution(scores),
                status_breakdown: this.getBreakdown(statuses),
                format_breakdown: this.getBreakdown(formats),
                theme_breakdown: this.getBreakdown(themes),
                trend: this.calculateTrend(reviews),
                common_issues: this.getCommonIssues(reviews),
                improvement_impact: this.getImprovementImpact(reviews)
            };

            return {
                success: true,
                message: 'Critic insights retrieved',
                reviews: reviews.slice(0, 20),
                stats,
                period_days
            };
        } catch (err) {
            console.warn('Failed to get critic insights:', err.message);
            return { success: true, message: 'No critic data found', reviews: [], stats: null };
        }
    }

    getMedian(arr) {
        if (!arr.length) return 0;
        const sorted = [...arr].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }

    getScoreDistribution(scores) {
        const ranges = { '90-100': 0, '80-89': 0, '70-79': 0, '60-69': 0, '50-59': 0, '0-49': 0 };
        for (const score of scores) {
            if (score >= 90) ranges['90-100']++;
            else if (score >= 80) ranges['80-89']++;
            else if (score >= 70) ranges['70-79']++;
            else if (score >= 60) ranges['60-69']++;
            else if (score >= 50) ranges['50-59']++;
            else ranges['0-49']++;
        }
        return ranges;
    }

    getBreakdown(arr) {
        const counts = {};
        for (const item of arr) {
            counts[item] = (counts[item] || 0) + 1;
        }
        return Object.entries(counts)
            .sort((a, b) => b[1] - a[1])
            .map(([key, count]) => ({ key, count, percentage: Math.round((count / arr.length) * 100) }));
    }

    calculateTrend(reviews) {
        if (reviews.length < 4) return 'insufficient_data';
        
        const sorted = [...reviews].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        const mid = Math.floor(sorted.length / 2);
        const firstHalf = sorted.slice(0, mid);
        const secondHalf = sorted.slice(mid);
        
        const firstAvg = firstHalf.reduce((sum, r) => sum + (r.score || 0), 0) / firstHalf.length;
        const secondAvg = secondHalf.reduce((sum, r) => sum + (r.score || 0), 0) / secondHalf.length;
        
        const change = ((secondAvg - firstAvg) / firstAvg) * 100;
        
        if (change > 10) return 'improving';
        if (change < -10) return 'declining';
        return 'stable';
    }

    getCommonIssues(reviews) {
        const issues = {};
        for (const review of reviews) {
            if (review.details) {
                for (const [dimension, detail] of Object.entries(review.details)) {
                    if (detail.score !== undefined && detail.score < 10) {
                        issues[dimension] = (issues[dimension] || 0) + 1;
                    }
                }
            }
            if (review.improvements?.critical_improvements) {
                for (const imp of review.improvements.critical_improvements) {
                    const key = imp.toLowerCase().substring(0, 30);
                    issues[key] = (issues[key] || 0) + 1;
                }
            }
        }
        return Object.entries(issues)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([issue, count]) => ({ issue, count }));
    }

    getImprovementImpact(reviews) {
        const withImprovements = reviews.filter(r => r.improvements?.estimated_new_score && r.score);
        if (withImprovements.length === 0) return null;
        
        const avgImprovement = withImprovements.reduce((sum, r) => 
            sum + (r.improvements.estimated_new_score - r.score), 0) / withImprovements.length;
        
        return {
            average_score_boost: Math.round(avgImprovement),
            samples: withImprovements.length,
            projected_pass_rate: Math.round(
                (withImprovements.filter(r => r.improvements.estimated_new_score >= CONFIG.MIN_SCORE_TO_PASS).length / withImprovements.length) * 100
            )
        };
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Get Review History
    // ═══════════════════════════════════════════════════════════
    async getReviewHistory(data) {
        const { customerId, limit = CONFIG.MAX_REVIEW_HISTORY, status, min_score, max_score, start_date, end_date } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        try {
            let filterExpression = '';
            const expressionAttributeValues = { ':cid': { S: customerId } };
            const expressionAttributeNames = { '#ts': 'timestamp' };

            const conditions = ['customerId = :cid'];
            
            if (status) {
                conditions.push('#st = :status');
                expressionAttributeNames['#st'] = 'status';
                expressionAttributeValues[':status'] = { S: status };
            }
            if (min_score !== undefined) {
                conditions.push('score >= :minScore');
                expressionAttributeValues[':minScore'] = { N: String(min_score) };
            }
            if (max_score !== undefined) {
                conditions.push('score <= :maxScore');
                expressionAttributeValues[':maxScore'] = { N: String(max_score) };
            }
            if (start_date) {
                conditions.push('#ts >= :startDate');
                expressionAttributeValues[':startDate'] = { S: start_date };
            }
            if (end_date) {
                conditions.push('#ts <= :endDate');
                expressionAttributeValues[':endDate'] = { S: end_date };
            }

            filterExpression = conditions.join(' AND ');

            const response = await withRetry(() => dynamodb.send(new QueryCommand({
                TableName: CONFIG.CRITIC_TABLE,
                KeyConditionExpression: filterExpression,
                ExpressionAttributeNames: expressionAttributeNames,
                ExpressionAttributeValues: expressionAttributeValues,
                ScanIndexForward: false,
                Limit: limit
            })));

            const reviews = (response.Items || []).map(item => {
                const parsed = parseDynamoItem(item);
                return {
                    timestamp: parsed.timestamp,
                    ...JSON.parse(parsed.review || '{}'),
                    score: parseInt(parsed.score || '0', 10)
                };
            });

            return {
                success: true,
                message: 'Review history retrieved',
                reviews,
                count: reviews.length,
                filters: { status, min_score, max_score, start_date, end_date }
            };
        } catch (err) {
            console.warn('Failed to get review history:', err.message);
            return { success: true, message: 'Could not retrieve review history', reviews: [], count: 0 };
        }
    }

    // ═══════════════════════════════════════════════════════════
    // HEALTH CHECK
    // ═══════════════════════════════════════════════════════════
    async healthCheck() {
        const checks = {
            dynamodb: false,
            bedrock: false,
            memory_agent: false,
            strategist_agent: false,
            tables: {},
            cache_stats: {
                brand_voice_cache: this.brandVoiceCache.size,
                review_cache: this.cache.size
            }
        };

        try {
            for (const table of [CONFIG.CRITIC_TABLE, CONFIG.MEMORY_TABLE, CONFIG.PERFORMANCE_TABLE, CONFIG.CONTENT_TABLE, CONFIG.STRATEGY_TABLE]) {
                try {
                    await dynamodb.send(new ScanCommand({ TableName: table, Limit: 1 }));
                    checks.tables[table] = 'healthy';
                } catch (e) {
                    checks.tables[table] = 'unhealthy';
                }
            }
            checks.dynamodb = Object.values(checks.tables).every(v => v === 'healthy');

            await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: 'ping' }] }],
                    inferenceConfig: { max_new_tokens: 5 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));
            checks.bedrock = true;

            const memoryResult = await invokeAgent(CONFIG.MEMORY_AGENT, { action: 'health_check' });
            checks.memory_agent = memoryResult?.success || false;

            const strategistResult = await invokeAgent(CONFIG.STRATEGIST_AGENT, { action: 'health_check' });
            checks.strategist_agent = strategistResult?.success || false;

        } catch (err) {
            console.warn('Health check partial failure:', err.message);
        }

        const healthy = checks.dynamodb && checks.bedrock && checks.memory_agent;

        return {
            success: true,
            message: healthy ? 'All critic systems operational' : 'Some critic systems degraded',
            status: healthy ? 'healthy' : 'degraded',
            checks,
            version: this.version,
            config: {
                critic_table: CONFIG.CRITIC_TABLE,
                min_score_to_pass: CONFIG.MIN_SCORE_TO_PASS,
                min_score_to_auto_approve: CONFIG.MIN_SCORE_TO_AUTO_APPROVE,
                enable_auto_improve: CONFIG.ENABLE_AUTO_IMPROVE,
                memory_agent: CONFIG.MEMORY_AGENT,
                strategist_agent: CONFIG.STRATEGIST_AGENT
            }
        };
    }
}

// ── HANDLER ────────────────────────────────────────────────────
const criticAgent = new CriticAgent();

exports.handler = async (event) => {
    console.log('🔍 Critic Agent Lambda invoked:', JSON.stringify(event, null, 2));

    try {
        const isApiGateway = Boolean(event.httpMethod || (event.requestContext?.http));

        let payload = event;
        if (event.body) {
            payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
        }

        const result = await criticAgent.handle(payload);

        if (isApiGateway) {
            const statusCode = result.statusCode || (result.success ? 200 : 400);
            return {
                statusCode,
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
                    'Access-Control-Allow-Methods': 'OPTIONS,POST,GET'
                },
                body: JSON.stringify(result)
            };
        }

        return result;
    } catch (err) {
        console.error('❌ Unhandled handler exception:', err);
        const errorBody = {
            success: false,
            error: err.message || 'Internal server error',
            timestamp: new Date().toISOString()
        };

        if (event.httpMethod || (event.requestContext && event.requestContext.http)) {
            return {
                statusCode: 500,
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                },
                body: JSON.stringify(errorBody)
            };
        }

        return errorBody;
    }
};
