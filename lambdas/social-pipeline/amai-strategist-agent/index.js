const { DynamoDBClient, PutItemCommand, QueryCommand, GetItemCommand, ScanCommand } = require("@aws-sdk/client-dynamodb");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");

// ── CLIENTS ────────────────────────────────────────────────────
const dynamodb = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
const lambda = new LambdaClient({ region: process.env.AWS_REGION || "us-east-1" });
const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });

// ── CONFIG ────────────────────────────────────────────────────
const CONFIG = {
    STRATEGY_TABLE: process.env.STRATEGY_TABLE || "amai-strategy",
    MEMORY_TABLE: process.env.MEMORY_TABLE || "amai-memory",
    PERFORMANCE_TABLE: process.env.PERFORMANCE_TABLE || "amai-performance",
    RESEARCH_TABLE: process.env.RESEARCH_TABLE || "amai-research",
    CONTENT_TABLE: process.env.CONTENT_TABLE || "amai-social-content",
    BEDROCK_MODEL: process.env.BEDROCK_MODEL || "amazon.nova-micro-v1:0",
    MEMORY_AGENT: process.env.MEMORY_AGENT || "amai-memory-agent",
    RESEARCHER_AGENT: process.env.RESEARCHER_AGENT || "amai-researcher-agent",
    MAX_STRATEGY_HISTORY: parseInt(process.env.MAX_STRATEGY_HISTORY || "30", 10),
    CACHE_TTL_MS: parseInt(process.env.CACHE_TTL_MS || "3600000", 10), // 1 hour
    MIN_POSTS_FOR_STRATEGY: parseInt(process.env.MIN_POSTS_FOR_STRATEGY || "5", 10),
    DEFAULT_POSTS_PER_WEEK: parseInt(process.env.DEFAULT_POSTS_PER_WEEK || "7", 10),
    STRATEGY_REFRESH_DAYS: parseInt(process.env.STRATEGY_REFRESH_DAYS || "7", 10),
    TIMEZONE_OFFSET_HOURS: parseFloat(process.env.TIMEZONE_OFFSET_HOURS || "5.5"), // Default IST (UTC+5:30)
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

const generateCacheKey = (prefix, ...parts) => `${prefix}_${parts.join('_').toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;

const safeJsonParse = (text, fallback = null) => {
    try {
        const cleaned = text.replace(/```json|```/g, '').trim();
        return JSON.parse(cleaned);
    } catch (err) {
        console.warn('JSON parse failed:', err.message, 'Text:', text.substring(0, 200));
        return fallback;
    }
};

const getDayName = (dateStr) => new Date(dateStr).toLocaleString('en-US', { weekday: 'long' });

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
class StrategistAgent {
    constructor() {
        this.name = "StrategistAgent";
        this.version = "2.1.0";
        this.cache = new Map();
        this.strategyCache = new Map();
    }

    async handle(event) {
        const startTime = Date.now();
        console.log(`🎯 ${this.name} v${this.version} invoked:`, JSON.stringify(event, null, 2));

        const { action, data, context } = event;

        if (!action) {
            return this.errorResponse('Action is required', 400);
        }

        let result;
        try {
            switch (action) {
                case 'generate_strategy':
                    result = await this.generateStrategy(data);
                    break;
                case 'get_daily_plan':
                    result = await this.getDailyPlan(data);
                    break;
                case 'evaluate_strategy':
                    result = await this.evaluateStrategy(data);
                    break;
                case 'adjust_strategy':
                    result = await this.adjustStrategy(data);
                    break;
                case 'get_strategy_history':
                    result = await this.getStrategyHistory(data);
                    break;
                case 'get_content_calendar':
                    result = await this.getContentCalendar(data);
                    break;
                case 'optimize_schedule':
                    result = await this.optimizeSchedule(data);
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
    // PERCEPTION — Gather all data for strategy
    // ═══════════════════════════════════════════════════════════
    async gatherStrategyData(customerId, forceRefresh = false) {
        const cacheKey = generateCacheKey('strategy_data', customerId);
        if (!forceRefresh) {
            const cached = this.cache.get(cacheKey);
            if (cached && (Date.now() - cached.timestamp) < CONFIG.CACHE_TTL_MS) {
                console.log(`📊 Using cached strategy data for ${customerId}`);
                return cached.data;
            }
        }

        console.log(`📊 Gathering strategy data for ${customerId}`);

        try {
            // Parallel data fetching across dependent services
            const [memoryResponse, memoryResult, researchResult, contentResult] = await Promise.allSettled([
                withRetry(() => dynamodb.send(new GetItemCommand({
                    TableName: CONFIG.MEMORY_TABLE,
                    Key: { primaryKey: { S: customerId } }
                }))),
                invokeAgent(CONFIG.MEMORY_AGENT, {
                    action: 'get_insights',
                    data: { customerId, include_raw: true }
                }),
                invokeAgent(CONFIG.RESEARCHER_AGENT, {
                    action: 'get_competitor_insights',
                    data: { customerId }
                }),
                withRetry(() => dynamodb.send(new QueryCommand({
                    TableName: CONFIG.CONTENT_TABLE,
                    KeyConditionExpression: 'customerId = :cid',
                    ExpressionAttributeValues: { ':cid': { S: customerId } },
                    ScanIndexForward: false,
                    Limit: 20
                })))
            ]);

            const businessInfo = memoryResponse.status === 'fulfilled' && memoryResponse.value.Item
                ? JSON.parse(memoryResponse.value.Item.businessInfo?.S || '{}')
                : {};

            const performance = memoryResult.status === 'fulfilled' ? memoryResult.value?.insights : null;
            const shortTermMemory = memoryResult.status === 'fulfilled' ? memoryResult.value?.raw_short_term || [] : [];
            const research = researchResult.status === 'fulfilled' ? researchResult.value?.analysis : null;
            const pendingContent = contentResult.status === 'fulfilled'
                ? (contentResult.value.Items || []).map(parseDynamoItem).filter(p => p.status === 'pending_approval')
                : [];

            const strategyData = {
                customerId,
                business_context: {
                    name: businessInfo.business_name || 'Unknown Business',
                    industry: businessInfo.products || businessInfo.industry || 'General',
                    city: businessInfo.city || 'Unknown',
                    phone: businessInfo.phone || '',
                    goals: businessInfo.goal || 'Increase brand awareness and engagement',
                    budget: businessInfo.budget || '',
                    usp: businessInfo.usp || ''
                },
                performance,
                short_term_memory: shortTermMemory,
                research,
                pending_content: pendingContent,
                gatheredAt: new Date().toISOString()
            };

            this.cache.set(cacheKey, { data: strategyData, timestamp: Date.now() });
            return strategyData;
        } catch (err) {
            console.warn('Failed to gather strategy data:', err.message);
            return {
                customerId,
                business_context: { name: 'Unknown', industry: 'General', city: 'Unknown', goals: '' },
                performance: null,
                short_term_memory: [],
                research: null,
                pending_content: []
            };
        }
    }

    // ═══════════════════════════════════════════════════════════
    // REASONING — Generate strategy
    // ═══════════════════════════════════════════════════════════
    async generateStrategy(data) {
        const { customerId, force_refresh = false, timeframes = 7, posts_per_week } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const strategyData = await this.gatherStrategyData(customerId, force_refresh);
        const targetPostsPerWeek = posts_per_week || CONFIG.DEFAULT_POSTS_PER_WEEK;

        // Check if we have a recent valid strategy
        const existingStrategy = await this.getLatestStrategy(customerId);
        if (!force_refresh && existingStrategy && this.isStrategyFresh(existingStrategy)) {
            console.log(`📋 Returning existing fresh strategy for ${customerId}`);
            return {
                success: true,
                message: 'Existing strategy retrieved (fresh)',
                data_source: 'cached',
                strategy: existingStrategy.strategy,
                status: 'fresh_cached',
                generated_at: existingStrategy.timestamp
            };
        }

        // Fall back to default strategy if insufficient historical data exists
        const hasEnoughData = strategyData.performance && strategyData.short_term_memory.length >= CONFIG.MIN_POSTS_FOR_STRATEGY;
        
        let strategy;
        if (!hasEnoughData) {
            strategy = this.getDefaultStrategy(strategyData.business_context, targetPostsPerWeek);
            await this.storeStrategy(customerId, strategy);
            return {
                success: true,
                message: 'Default strategy generated (insufficient historical data)',
                data_source: 'default',
                strategy,
                status: 'insufficient_data',
                posts_analyzed: strategyData.short_term_memory.length,
                min_required: CONFIG.MIN_POSTS_FOR_STRATEGY
            };
        }

        // Generate AI-powered strategy based on collected memory & research
        strategy = await this.generateAIStrategy(strategyData, timeframes, targetPostsPerWeek);
        await this.storeStrategy(customerId, strategy);

        return {
            success: true,
            message: 'Strategy generated successfully',
            data_source: 'ai',
            strategy,
            based_on: {
                posts_analyzed: strategyData.short_term_memory.length,
                research_available: !!strategyData.research,
                pending_content: strategyData.pending_content.length
            }
        };
    }

    isStrategyFresh(existingStrategy) {
        const strategyDate = new Date(existingStrategy.timestamp);
        const ageDays = (Date.now() - strategyDate.getTime()) / (1000 * 60 * 60 * 24);
        return ageDays < CONFIG.STRATEGY_REFRESH_DAYS;
    }

    async getLatestStrategy(customerId) {
        try {
            const response = await withRetry(() => dynamodb.send(new QueryCommand({
                TableName: CONFIG.STRATEGY_TABLE,
                KeyConditionExpression: 'customerId = :cid',
                ExpressionAttributeValues: { ':cid': { S: customerId } },
                ScanIndexForward: false,
                Limit: 1
            })));
            const items = (response.Items || []).map(parseDynamoItem);
            if (items.length === 0) return null;
            return {
                timestamp: items[0].timestamp,
                strategy: JSON.parse(items[0].strategy || '{}')
            };
        } catch (err) {
            console.warn('Failed to get latest strategy:', err.message);
            return null;
        }
    }

    async generateAIStrategy(strategyData, timeframes, postsPerWeek) {
        try {
            const performance = strategyData.performance;
            const research = strategyData.research;
            const business = strategyData.business_context;
            const pending = strategyData.pending_content;

            const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
            const postsPerDay = Math.ceil(postsPerWeek / 7);

            const prompt = `You are a senior social media strategist. Create a ${timeframes}-day strategic content plan.

BUSINESS:
- Name: ${business.name}
- Industry: ${business.industry}
- Location: ${business.city}
- USP: ${business.usp || 'Not specified'}
- Goals: ${business.goals}
- Budget: ${business.budget || 'Not specified'}

PERFORMANCE INSIGHTS (Last 30 days):
- Total Posts: ${performance?.total_posts || 0}
- Avg Engagement: ${Math.round(performance?.avg_engagement || 0)}
- Engagement Rate: ${performance?.overall_engagement_rate ? Math.round(performance.overall_engagement_rate * 100) / 100 : 'N/A'}%
- Best Themes: ${JSON.stringify(performance?.best_themes?.slice(0, 5) || [])}
- Best Content Types: ${JSON.stringify(performance?.best_types?.slice(0, 3) || [])}
- Best Hours: ${JSON.stringify(performance?.best_hours?.slice(0, 5) || [])}
- Best Days: ${JSON.stringify(performance?.best_days?.slice(0, 3) || [])}
- Top Hashtags: ${JSON.stringify(performance?.best_hashtags?.slice(0, 8) || [])}
- Optimal Caption Length: ${JSON.stringify(performance?.caption_length?.slice(0, 2) || [])}

RESEARCH INSIGHTS:
- Competitor Themes: ${JSON.stringify(research?.common_themes?.slice(0, 5) || [])}
- Content Gaps: ${JSON.stringify(research?.content_gaps?.slice(0, 5) || [])}
- Opportunities: ${JSON.stringify(research?.opportunities?.slice(0, 5) || [])}
- Trending Topics: ${JSON.stringify(research?.trending_topics?.slice(0, 5) || [])}

PENDING CONTENT (awaiting approval): ${pending.length} items

REQUIREMENTS:
- ${postsPerWeek} posts per week (${postsPerDay} per day max)
- Mix themes based on performance data
- Prioritize high-performing formats and themes
- Fill content gaps identified in research
- Leverage trending topics
- Include specific posting times based on best_hours data
- Provide hashtag strategy

Return ONLY a JSON object:
{
    "strategy_name": "Descriptive name",
    "overall_goal": "Primary goal for this period",
    "theme_rotation": ["Theme1", "Theme2", "Theme3", "Theme4"],
    "content_mix": {
        "reels": 40,
        "carousel": 30,
        "static": 20,
        "stories": 10
    },
    "schedule": [
        {
            "day": "Monday",
            "posts": [
                {
                    "theme": "Theme name",
                    "format": "reels|carousel|static|stories",
                    "suggested_time": "HH:MM AM/PM",
                    "hashtag_set": ["#tag1", "#tag2", "#tag3"],
                    "purpose": "Engagement|Awareness|Conversion|Education",
                    "caption_angle": "Specific angle for this post",
                    "priority": "high|medium|low"
                }
            ]
        }
    ],
    "hashtag_strategy": {
        "primary": ["#tag1", "#tag2", "#tag3"],
        "secondary": ["#tag4", "#tag5"],
        "community": ["#tag6", "#tag7"],
        "trending": ["#tag8", "#tag9"]
    },
    "weekly_goals": {
        "target_engagement": 500,
        "target_reach": 10000,
        "target_posts": 7,
        "target_new_followers": 50
    },
    "content_pillars": [
        {"pillar": "Pillar name", "percentage": 30, "themes": ["Theme1", "Theme2"]}
    ],
    "rationale": "Strategic reasoning for choices"
}`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 2000, temperature: 0.3 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const parsed = safeJsonParse(text);

            if (!parsed) throw new Error('Failed to parse AI response');

            return this.validateStrategy(parsed, days, postsPerWeek);
        } catch (err) {
            console.warn('Failed to generate AI strategy:', err.message);
            return this.getDefaultStrategy(strategyData.business_context, postsPerWeek);
        }
    }

    validateStrategy(strategy, days, postsPerWeek) {
        const defaultPost = { 
            theme: 'Behind the Scenes', 
            format: 'reels', 
            suggested_time: '6:00 PM', 
            hashtag_set: ['#local', '#smallbusiness'], 
            purpose: 'Engagement', 
            caption_angle: 'Authentic content showing business personality',
            priority: 'medium'
        };

        const postsPerDay = Math.ceil(postsPerWeek / 7);

        return {
            strategy_name: strategy.strategy_name || 'Strategic Content Plan',
            overall_goal: strategy.overall_goal || 'Increase engagement and brand awareness',
            theme_rotation: Array.isArray(strategy.theme_rotation) ? strategy.theme_rotation.slice(0, 6) : ['Behind the Scenes', 'Customer Stories', 'Product Spotlight', 'Educational Tips'],
            content_mix: {
                reels: Math.max(0, Math.min(100, strategy.content_mix?.reels || 40)),
                carousel: Math.max(0, Math.min(100, strategy.content_mix?.carousel || 30)),
                static: Math.max(0, Math.min(100, strategy.content_mix?.static || 20)),
                stories: Math.max(0, Math.min(100, strategy.content_mix?.stories || 10))
            },
            schedule: Array.isArray(strategy.schedule) ? strategy.schedule.map(day => ({
                day: days.includes(day.day) ? day.day : days[0],
                posts: Array.isArray(day.posts) ? day.posts.slice(0, postsPerDay).map(p => ({
                    theme: p.theme || 'Behind the Scenes',
                    format: ['reels', 'carousel', 'static', 'stories'].includes(p.format) ? p.format : 'reels',
                    suggested_time: p.suggested_time || '6:00 PM',
                    hashtag_set: Array.isArray(p.hashtag_set) ? p.hashtag_set.slice(0, 8) : ['#local'],
                    purpose: ['Engagement', 'Awareness', 'Conversion', 'Education'].includes(p.purpose) ? p.purpose : 'Engagement',
                    caption_angle: p.caption_angle || 'Authentic content',
                    priority: ['high', 'medium', 'low'].includes(p.priority) ? p.priority : 'medium'
                })) : [defaultPost]
            })) : days.map(day => ({ day, posts: [defaultPost] })),
            hashtag_strategy: {
                primary: Array.isArray(strategy.hashtag_strategy?.primary) ? strategy.hashtag_strategy.primary.slice(0, 5) : ['#smallbusiness'],
                secondary: Array.isArray(strategy.hashtag_strategy?.secondary) ? strategy.hashtag_strategy.secondary.slice(0, 5) : ['#localbusiness'],
                community: Array.isArray(strategy.hashtag_strategy?.community) ? strategy.hashtag_strategy.community.slice(0, 5) : ['#community'],
                trending: Array.isArray(strategy.hashtag_strategy?.trending) ? strategy.hashtag_strategy.trending.slice(0, 5) : ['#trending']
            },
            weekly_goals: {
                target_engagement: strategy.weekly_goals?.target_engagement || 500,
                target_reach: strategy.weekly_goals?.target_reach || 5000,
                target_posts: postsPerWeek,
                target_new_followers: strategy.weekly_goals?.target_new_followers || 25
            },
            content_pillars: Array.isArray(strategy.content_pillars) ? strategy.content_pillars : [
                { pillar: 'Brand Story', percentage: 30, themes: ['Behind the Scenes'] },
                { pillar: 'Product & Service', percentage: 40, themes: ['Product Spotlight'] },
                { pillar: 'Customer Success', percentage: 30, themes: ['Customer Stories'] }
            ],
            rationale: strategy.rationale || 'Balanced strategy based on industry best practices'
        };
    }

    getDefaultStrategy(businessContext, postsPerWeek = 7) {
        const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
        const cityTag = `#${(businessContext.city || 'local').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
        const industryTag = `#${(businessContext.industry || 'business').toLowerCase().replace(/[^a-z0-9]/g, '')}`;

        const defaultPosts = [
            { theme: 'Behind the Scenes', format: 'reels', suggested_time: '6:00 PM', hashtag_set: [industryTag, cityTag, '#behindthescenes'], purpose: 'Engagement', caption_angle: 'Show authentic process and workspace', priority: 'high' },
            { theme: 'Customer Stories', format: 'carousel', suggested_time: '7:00 PM', hashtag_set: [industryTag, cityTag, '#customerreview'], purpose: 'Conversion', caption_angle: 'Share real customer feedback and transformation', priority: 'high' },
            { theme: 'Product Spotlight', format: 'static', suggested_time: '12:00 PM', hashtag_set: [industryTag, cityTag, '#productshowcase'], purpose: 'Awareness', caption_angle: 'Highlight key product benefit or feature', priority: 'medium' },
            { theme: 'Educational Tips', format: 'carousel', suggested_time: '6:30 PM', hashtag_set: [industryTag, '#tipsandtricks', '#knowledgeshare'], purpose: 'Education', caption_angle: 'Provide quick actionable value for customer', priority: 'medium' },
            { theme: 'Local Community', format: 'stories', suggested_time: '10:00 AM', hashtag_set: [cityTag, '#supportlocal', '#communityfirst'], purpose: 'Engagement', caption_angle: 'Connect with local partners and events', priority: 'low' },
            { theme: 'Weekly FAQ', format: 'reels', suggested_time: '5:00 PM', hashtag_set: [industryTag, '#faq', '#answers'], purpose: 'Education', caption_angle: 'Answer top customer question directly', priority: 'medium' },
            { theme: 'Special Offer / CTA', format: 'carousel', suggested_time: '7:30 PM', hashtag_set: [industryTag, cityTag, '#specialoffer'], purpose: 'Conversion', caption_angle: 'Drive immediate action with time-sensitive value', priority: 'high' }
        ];

        return {
            strategy_name: 'Default Small Business Growth Strategy',
            overall_goal: 'Build authentic local audience and drive consistent engagement',
            theme_rotation: ['Behind the Scenes', 'Customer Stories', 'Product Spotlight', 'Educational Tips', 'Local Community'],
            content_mix: { reels: 40, carousel: 30, static: 20, stories: 10 },
            schedule: days.map((day, idx) => ({
                day,
                posts: [defaultPosts[idx % defaultPosts.length]]
            })),
            hashtag_strategy: {
                primary: [industryTag, cityTag, '#smallbusiness'],
                secondary: ['#localbusiness', '#supportsmallbusiness'],
                community: ['#communityfirst', '#shoplocal'],
                trending: ['#trending', '#viralreels']
            },
            weekly_goals: {
                target_engagement: 300,
                target_reach: 3000,
                target_posts: postsPerWeek,
                target_new_followers: 15
            },
            content_pillars: [
                { pillar: 'Authenticity & Storytelling', percentage: 35, themes: ['Behind the Scenes', 'Local Community'] },
                { pillar: 'Value & Education', percentage: 35, themes: ['Educational Tips', 'Weekly FAQ'] },
                { pillar: 'Conversion & Trust', percentage: 30, themes: ['Customer Stories', 'Product Spotlight', 'Special Offer / CTA'] }
            ],
            rationale: 'Standard baseline growth strategy optimized for small business engagement'
        };
    }

    async storeStrategy(customerId, strategy) {
        try {
            const timestamp = new Date().toISOString();
            const item = toDynamoItem({
                customerId,
                timestamp,
                strategy: JSON.stringify(strategy),
                ttl: Math.floor(Date.now() / 1000) + (90 * 24 * 60 * 60) // 90 days retention
            });

            await withRetry(() => dynamodb.send(new PutItemCommand({
                TableName: CONFIG.STRATEGY_TABLE,
                Item: item
            })));
            console.log(`💾 Persisted updated strategy for ${customerId}`);
        } catch (err) {
            console.warn('Failed to store strategy in DynamoDB:', err.message);
        }
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Get Daily Execution Plan
    // ═══════════════════════════════════════════════════════════
    async getDailyPlan(data) {
        const { customerId, date } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const targetDate = date || new Date().toISOString().split('T')[0];
        const dayName = getDayName(targetDate);

        const latestStrategy = await this.getLatestStrategy(customerId);
        let strategy = latestStrategy?.strategy;

        if (!strategy) {
            const generated = await this.generateStrategy({ customerId });
            strategy = generated.strategy;
        }

        const daySchedule = strategy.schedule?.find(s => s.day.toLowerCase() === dayName.toLowerCase());

        return {
            success: true,
            date: targetDate,
            day_of_week: dayName,
            planned_posts: daySchedule ? daySchedule.posts : [],
            strategy_name: strategy.strategy_name,
            overall_goal: strategy.overall_goal,
            hashtag_suggestions: strategy.hashtag_strategy?.primary || []
        };
    }

    // ═══════════════════════════════════════════════════════════
    // EVALUATION — Evaluate Current Strategy Performance
    // ═══════════════════════════════════════════════════════════
    async evaluateStrategy(data) {
        const { customerId } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const strategyData = await this.gatherStrategyData(customerId, true);
        const latestStrategy = await this.getLatestStrategy(customerId);

        if (!latestStrategy) {
            return {
                success: true,
                message: 'No active strategy to evaluate',
                evaluation: null
            };
        }

        const posts = strategyData.short_term_memory || [];
        const strategy = latestStrategy.strategy;

        if (posts.length === 0) {
            return {
                success: true,
                message: 'Insufficient post performance data for evaluation',
                status: 'insufficient_data',
                evaluation: {
                    posts_analyzed: 0,
                    overall_score: 50,
                    alignment: 'untested',
                    recommendations: ['Post at least 5 pieces of content to unlock performance evaluation.']
                }
            };
        }

        // Calculate performance metrics
        const themePerformance = this.getThemePerformance(posts);
        const formatPerformance = this.getFormatPerformance(posts);

        // FIX 1 & 2: Timezone-corrected time performance calculation
        const timePerformance = this.getTimePerformance(posts);

        const score = this.calculateStrategyScore(posts, strategy);

        const evaluation = {
            evaluated_at: new Date().toISOString(),
            posts_analyzed: posts.length,
            overall_score: score,
            alignment: score > 75 ? 'excellent' : score > 50 ? 'moderate' : 'needs_adjustment',
            theme_performance: themePerformance,
            format_performance: formatPerformance,
            time_performance: timePerformance,

            // FIX 2: Fixed dead/wrong code bug. Dynamic recommendations referencing best hours & days.
            recommendations: this.generateEvaluationRecommendations(evaluation, timePerformance)
        };

        return {
            success: true,
            evaluation
        };
    }

    getThemePerformance(posts) {
        const stats = {};
        for (const post of posts) {
            const theme = post.theme || 'Unknown';
            if (!stats[theme]) stats[theme] = { count: 0, totalEngagement: 0 };
            stats[theme].count++;
            stats[theme].totalEngagement += parseInt(post.engagement || '0', 10);
        }
        return Object.entries(stats)
            .map(([theme, val]) => ({
                theme,
                count: val.count,
                avg_engagement: Math.round(val.totalEngagement / val.count)
            }))
            .sort((a, b) => b.avg_engagement - a.avg_engagement);
    }

    getFormatPerformance(posts) {
        const stats = {};
        for (const post of posts) {
            const format = post.type || 'static';
            if (!stats[format]) stats[format] = { count: 0, totalEngagement: 0 };
            stats[format].count++;
            stats[format].totalEngagement += parseInt(post.engagement || '0', 10);
        }
        return Object.entries(stats)
            .map(([format, val]) => ({
                format,
                count: val.count,
                avg_engagement: Math.round(val.totalEngagement / val.count)
            }))
            .sort((a, b) => b.avg_engagement - a.avg_engagement);
    }

    /* FIX 1: Timezone offset fix applied to get local hour/day performance correctly */
    getTimePerformance(posts) {
        const stats = {
            by_hour: {},
            by_day: {}
        };

        for (const post of posts) {
            if (!post.postedAt) continue;
            const timestamp = new Date(post.postedAt).getTime();
            if (isNaN(timestamp)) continue;

            // Apply configured timezone offset (e.g., +5.5 hours for IST) before extracting hour & day
            const localTime = new Date(timestamp + (CONFIG.TIMEZONE_OFFSET_HOURS * 60 * 60 * 1000));
            const day = localTime.getUTCDay();
            const hour = localTime.getUTCHours();
            const engagement = parseInt(post.engagement || '0', 10);

            if (!stats.by_day[day]) stats.by_day[day] = { count: 0, totalEngagement: 0 };
            stats.by_day[day].count++;
            stats.by_day[day].totalEngagement += engagement;

            if (!stats.by_hour[hour]) stats.by_hour[hour] = { count: 0, totalEngagement: 0 };
            stats.by_hour[hour].count++;
            stats.by_hour[hour].totalEngagement += engagement;
        }

        const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

        const formattedHour = Object.entries(stats.by_hour)
            .map(([hourStr, val]) => {
                const hourNum = parseInt(hourStr, 10);
                const period = hourNum >= 12 ? 'PM' : 'AM';
                const hour12 = hourNum % 12 || 12;
                return {
                    hour: hourNum,
                    formatted: `${hour12}:00 ${period}`,
                    avg_engagement: Math.round(val.totalEngagement / val.count),
                    count: val.count
                };
            })
            .sort((a, b) => b.avg_engagement - a.avg_engagement);

        const formattedDay = Object.entries(stats.by_day)
            .map(([dayStr, val]) => {
                const dayNum = parseInt(dayStr, 10);
                return {
                    day: dayNames[dayNum],
                    day_num: dayNum,
                    avg_engagement: Math.round(val.totalEngagement / val.count),
                    count: val.count
                };
            })
            .sort((a, b) => b.avg_engagement - a.avg_engagement);

        return {
            best_hours: formattedHour,
            best_days: formattedDay
        };
    }

    calculateStrategyScore(posts, strategy) {
        if (!posts.length) return 50;
        const totalEngagement = posts.reduce((sum, p) => sum + parseInt(p.engagement || '0', 10), 0);
        const avgEngagement = totalEngagement / posts.length;

        const target = strategy.weekly_goals?.target_engagement || 300;
        const score = Math.min(100, Math.round((avgEngagement / (target / 7)) * 50 + 40));
        return Math.max(10, score);
    }

    /* FIX 2: Corrected dead/wrong code bug. Built dynamic recommendations from actual timePerformance data */
    generateEvaluationRecommendations(evaluation, timePerformance) {
        const recommendations = [];

        // Analyze theme performance
        const topTheme = evaluation?.theme_performance?.[0];
        const bottomTheme = evaluation?.theme_performance?.[evaluation?.theme_performance?.length - 1];

        if (topTheme) {
            recommendations.push({
                priority: 'high',
                action: `Increase content volume for top-performing theme: "${topTheme.theme}"`,
                reason: `Averaging ${topTheme.avg_engagement} engagement per post (${topTheme.count} posts analyzed)`
            });
        }

        if (bottomTheme && bottomTheme.count >= 2 && bottomTheme.avg_engagement < (topTheme?.avg_engagement || 0) * 0.5) {
            recommendations.push({
                priority: 'medium',
                action: `Refine or pivot angle for low-performing theme: "${bottomTheme.theme}"`,
                reason: `Averaging only ${bottomTheme.avg_engagement} engagement per post`
            });
        }

        // Properly reference best hours & best days from timePerformance
        const bestHour = timePerformance?.best_hours?.[0];
        const bestDay = timePerformance?.best_days?.[0];

        if (bestHour) {
            recommendations.push({
                priority: 'medium',
                action: `Shift primary publishing to peak local window at ${bestHour.formatted}`,
                reason: `Peak engagement window averaging ${bestHour.avg_engagement} engagement across ${bestHour.count} posts`
            });
        }

        if (bestDay) {
            recommendations.push({
                priority: 'medium',
                action: `Align key promotional and high-priority content with ${bestDay.day}s`,
                reason: `Highest performing day of the week averaging ${bestDay.avg_engagement} engagement`
            });
        }

        // Analyze format mix
        const topFormat = evaluation?.format_performance?.[0];
        if (topFormat) {
            recommendations.push({
                priority: 'medium',
                action: `Increase content allocation towards "${topFormat.format}" format`,
                reason: `Outperforming other formats with ${topFormat.avg_engagement} avg engagement`
            });
        }

        return recommendations;
    }

    // ═══════════════════════════════════════════════════════════
    // RE-PLANNING — Adjust Strategy Based on Feedback & Evaluation
    // ═══════════════════════════════════════════════════════════
    async adjustStrategy(data) {
        const { customerId, feedback, force_adjustment = false } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const latestStrategyObj = await this.getLatestStrategy(customerId);
        if (!latestStrategyObj) {
            return this.errorResponse('No active strategy found to adjust. Run generate_strategy first.', 404);
        }

        const currentStrategy = latestStrategyObj.strategy;
        const evaluationRes = await this.evaluateStrategy({ customerId });
        const evaluation = evaluationRes.evaluation;

        // DESIGN CHOICE / BOUNDED UPDATE:
        // Constrain Bedrock prompt to prevent runaway strategy rewrites. Max +/- 15% shift in mix.
        const prompt = `You are a social media strategist adjusting an existing strategy based on performance evaluation and user feedback.

CURRENT STRATEGY:
${JSON.stringify(currentStrategy, null, 2)}

PERFORMANCE EVALUATION:
${JSON.stringify(evaluation, null, 2)}

USER FEEDBACK / ADJUSTMENT REQUEST:
${feedback || "Optimize schedule and theme mix based on performance evaluation data."}

CONSTRAINTS FOR ADJUSTMENT:
1. Do NOT drastically alter the entire strategy. Keep structural pillars intact unless engagement is extremely low.
2. Max shift for any content format in content_mix is +/- 15%. Total must sum to 100%.
3. Update posting times in the schedule to align with time_performance.best_hours.
4. Replace underperforming themes with high-opportunity gaps or top-performing themes.
5. Provide a clear summary of specific changes made in the delta log.

Return ONLY a JSON object with:
{
    "adjusted_strategy": { ...same structure as current strategy... },
    "audit_delta": {
        "changes_made": ["change1", "change2"],
        "reasoning": "Explanation of changes"
    }
}`;

        try {
            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 2200, temperature: 0.2 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const parsed = safeJsonParse(text);

            if (!parsed || !parsed.adjusted_strategy) {
                throw new Error('Failed to parse adjusted strategy payload');
            }

            const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
            const validated = this.validateStrategy(parsed.adjusted_strategy, days, CONFIG.DEFAULT_POSTS_PER_WEEK);

            // Flag as requiring approval if applied automatically or by default
            const adjustedPayload = {
                strategy: validated,
                audit_delta: parsed.audit_delta || { changes_made: ['Updated schedule timing'], reasoning: 'Automated performance adjustment' },
                requires_approval: true, // Governance requirement: human review before applying strategy shift
                status: 'pending_review',
                adjustedAt: new Date().toISOString()
            };

            // If forced or confirmed, store immediately
            if (force_adjustment) {
                adjustedPayload.status = 'approved_and_applied';
                await this.storeStrategy(customerId, validated);
            }

            return {
                success: true,
                message: force_adjustment ? 'Strategy adjusted and applied.' : 'Adjusted strategy proposal created. Review required before applying.',
                requires_approval: !force_adjustment,
                ...adjustedPayload
            };
        } catch (err) {
            console.warn('Failed to adjust strategy via AI:', err.message);
            return this.errorResponse(`Strategy adjustment failed: ${err.message}`, 500);
        }
    }

    // ═══════════════════════════════════════════════════════════
    // UTILITIES & CALENDAR
    // ═══════════════════════════════════════════════════════════
    async getContentCalendar(data) {
        const { customerId, start_date, days = 14 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const startDate = start_date ? new Date(start_date) : new Date();
        const latestStrategy = await this.getLatestStrategy(customerId);
        let strategy = latestStrategy?.strategy;

        if (!strategy) {
            const generated = await this.generateStrategy({ customerId });
            strategy = generated.strategy;
        }

        const calendar = [];
        for (let i = 0; i < days; i++) {
            const currentDate = new Date(startDate);
            currentDate.setDate(startDate.getDate() + i);

            const dateStr = currentDate.toISOString().split('T')[0];
            const dayName = getDayName(dateStr);

            const daySchedule = strategy.schedule?.find(s => s.day.toLowerCase() === dayName.toLowerCase());

            calendar.push({
                date: dateStr,
                day_of_week: dayName,
                planned_posts: daySchedule ? daySchedule.posts : []
            });
        }

        return {
            success: true,
            start_date: startDate.toISOString().split('T')[0],
            days_count: days,
            calendar
        };
    }

    async getStrategyHistory(data) {
        const { customerId, limit = 10 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        try {
            const response = await withRetry(() => dynamodb.send(new QueryCommand({
                TableName: CONFIG.STRATEGY_TABLE,
                KeyConditionExpression: 'customerId = :cid',
                ExpressionAttributeValues: { ':cid': { S: customerId } },
                ScanIndexForward: false,
                Limit: Math.min(limit, CONFIG.MAX_STRATEGY_HISTORY)
            })));

            const history = (response.Items || []).map(parseDynamoItem).map(item => ({
                timestamp: item.timestamp,
                strategy_name: JSON.parse(item.strategy || '{}').strategy_name,
                overall_goal: JSON.parse(item.strategy || '{}').overall_goal
            }));

            return {
                success: true,
                count: history.length,
                history
            };
        } catch (err) {
            console.warn('Failed to fetch strategy history:', err.message);
            return this.errorResponse(err.message, 500);
        }
    }

    async optimizeSchedule(data) {
        const { customerId } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const strategyData = await this.gatherStrategyData(customerId);
        const timePerf = this.getTimePerformance(strategyData.short_term_memory || []);

        const topHours = timePerf.best_hours.slice(0, 3).map(h => h.formatted);
        const topDays = timePerf.best_days.slice(0, 3).map(d => d.day);

        return {
            success: true,
            optimized_slots: {
                recommended_posting_hours: topHours.length > 0 ? topHours : ['6:00 PM', '12:00 PM', '8:00 AM'],
                recommended_high_priority_days: topDays.length > 0 ? topDays : ['Wednesday', 'Friday', 'Sunday'],
                timezone_offset_hours: CONFIG.TIMEZONE_OFFSET_HOURS
            }
        };
    }

    async healthCheck() {
        const checks = {
            dynamodb: false,
            bedrock: false,
            tables: {}
        };

        try {
            await dynamodb.send(new ScanCommand({ TableName: CONFIG.STRATEGY_TABLE, Limit: 1 }));
            checks.dynamodb = true;

            for (const table of [CONFIG.STRATEGY_TABLE, CONFIG.MEMORY_TABLE, CONFIG.PERFORMANCE_TABLE, CONFIG.RESEARCH_TABLE, CONFIG.CONTENT_TABLE]) {
                try {
                    await dynamodb.send(new ScanCommand({ TableName: table, Limit: 1 }));
                    checks.tables[table] = 'healthy';
                } catch (e) {
                    checks.tables[table] = 'unhealthy';
                }
            }

            await bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({ messages: [{ role: 'user', content: [{ text: 'ping' }] }], inferenceConfig: { max_new_tokens: 5 } }),
                contentType: 'application/json',
                accept: 'application/json'
            }));
            checks.bedrock = true;
        } catch (err) {
            console.warn('Health check partial failure:', err.message);
        }

        const healthy = checks.dynamodb && checks.bedrock && Object.values(checks.tables).every(v => v === 'healthy');

        return {
            success: true,
            message: healthy ? 'All strategist systems operational' : 'Some strategist systems degraded',
            status: healthy ? 'healthy' : 'degraded',
            checks,
            version: this.version
        };
    }
}

// ── HANDLER EXPORT ─────────────────────────────────────────────
const strategistAgent = new StrategistAgent();

exports.handler = async (event) => {
    console.log('🎯 Strategist Agent Lambda invoked:', JSON.stringify(event, null, 2));

    try {
        const isApiGateway = Boolean(event.httpMethod || (event.requestContext && event.requestContext.http));

        let payload = event;
        if (event.body) {
            payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
        }

        const result = await strategistAgent.handle(payload);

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