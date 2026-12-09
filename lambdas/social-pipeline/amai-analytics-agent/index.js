const { DynamoDBClient, PutItemCommand, QueryCommand, GetItemCommand, ScanCommand, UpdateItemCommand } = require("@aws-sdk/client-dynamodb");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");

// ── CLIENTS ────────────────────────────────────────────────────
const dynamodb = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
const lambda = new LambdaClient({ region: process.env.AWS_REGION || "us-east-1" });
const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });

// ── CONFIG ────────────────────────────────────────────────────
const CONFIG = {
    ANALYTICS_TABLE: process.env.ANALYTICS_TABLE || "amai-analytics",
    MEMORY_TABLE: process.env.MEMORY_TABLE || "amai-memory",
    PERFORMANCE_TABLE: process.env.PERFORMANCE_TABLE || "amai-performance",
    CONTENT_TABLE: process.env.CONTENT_TABLE || "amai-social-content",
    STRATEGY_TABLE: process.env.STRATEGY_TABLE || "amai-strategy",
    CRITIC_TABLE: process.env.CRITIC_TABLE || "amai-critic",
    RESEARCH_TABLE: process.env.RESEARCH_TABLE || "amai-research",
    BEDROCK_MODEL_ANALYTICS: process.env.BEDROCK_MODEL_ANALYTICS || "nvidia.nemotron-nano-3-30b",
    BEDROCK_MODEL_FALLBACK: process.env.BEDROCK_MODEL_FALLBACK || "amazon.nova-lite-v1:0",
    MEMORY_AGENT: process.env.MEMORY_AGENT || "amai-memory-agent",
    RESEARCHER_AGENT: process.env.RESEARCHER_AGENT || "amai-researcher-agent",
    STRATEGIST_AGENT: process.env.STRATEGIST_AGENT || "amai-strategist-agent",
    CRITIC_AGENT: process.env.CRITIC_AGENT || "amai-critic-agent",
    CACHE_TTL_MS: parseInt(process.env.CACHE_TTL_MS || "1800000", 10), // 30 minutes
    DEFAULT_LOOKBACK_DAYS: parseInt(process.env.DEFAULT_LOOKBACK_DAYS || "30", 10),
    MAX_LOOKBACK_DAYS: parseInt(process.env.MAX_LOOKBACK_DAYS || "365", 10),
    MIN_POSTS_FOR_ANALYSIS: parseInt(process.env.MIN_POSTS_FOR_ANALYSIS || "3", 10),
    ANOMALY_THRESHOLD: parseFloat(process.env.ANOMALY_THRESHOLD || "2.0"),
    PREDICTION_CONFIDENCE_DAYS: parseInt(process.env.PREDICTION_CONFIDENCE_DAYS || "14", 10),
    HEALTH_SCORE_WEIGHTS: {
        volume: 0.20,
        engagement: 0.25,
        engagement_rate: 0.20,
        quality: 0.20,
        consistency: 0.15
    }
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

const calculateStats = (values) => {
    if (!values.length) return { mean: 0, median: 0, std: 0, min: 0, max: 0, sum: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    const mean = sum / sorted.length;
    const median = sorted.length % 2 === 0
        ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
        : sorted[Math.floor(sorted.length / 2)];
    const variance = sorted.reduce((acc, val) => acc + Math.pow(val - mean, 2), 0) / sorted.length;
    const std = Math.sqrt(variance);
    return { mean, median, std, min: sorted[0], max: sorted[sorted.length - 1], sum };
};

const detectAnomalies = (values, threshold = CONFIG.ANOMALY_THRESHOLD) => {
    const { mean, std } = calculateStats(values);
    if (std === 0) return [];
    return values.map((v, i) => ({ index: i, value: v, zScore: (v - mean) / std }))
        .filter(p => Math.abs(p.zScore) > threshold)
        .map(p => ({ ...p, type: p.zScore > 0 ? 'spike' : 'drop' }));
};

const getDateRange = (days) => {
    const end = new Date();
    const start = new Date();
    start.setDate(start.getDate() - days);
    return { start: start.toISOString().split('T')[0], end: end.toISOString().split('T')[0] };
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
class AnalyticsAgent {
    constructor() {
        this.name = "AnalyticsAgent";
        this.version = "2.1.0";
        this.cache = new Map();
        this.reportCache = new Map();
        this.insightCache = new Map();
    }

    async handle(event) {
        const startTime = Date.now();
        console.log(`📊 ${this.name} v${this.version} invoked:`, JSON.stringify(event, null, 2));

        const { action, data, context } = event;

        if (!action) {
            return this.errorResponse('Action is required', 400);
        }

        let result;
        try {
            switch (action) {
                case 'generate_report':
                    result = await this.generateReport(data);
                    break;
                case 'get_performance_dashboard':
                    result = await this.getPerformanceDashboard(data);
                    break;
                case 'analyze_content_performance':
                    result = await this.analyzeContentPerformance(data);
                    break;
                case 'analyze_audience':
                    result = await this.analyzeAudience(data);
                    break;
                case 'calculate_roi':
                    result = await this.calculateROI(data);
                    break;
                case 'detect_anomalies':
                    result = await this.detectAnomalies(data);
                    break;
                case 'predict_performance':
                    result = await this.predictPerformance(data);
                    break;
                case 'get_optimal_schedule':
                    result = await this.getOptimalSchedule(data);
                    break;    
                case 'compare_periods':
                    result = await this.comparePeriods(data);
                    break;
                case 'get_insights_summary':
                    result = await this.getInsightsSummary(data);
                    break;
                case 'export_data':
                    result = await this.exportData(data);
                    break;
                case 'get_content_lifecycle':
                    result = await this.getContentLifecycle(data);
                    break;
                case 'get_hashtag_analytics':
                    result = await this.getHashtagAnalytics(data);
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

    // ════════════════════════════════════════════════════════════════════════════════
    // NEW METHOD: getOptimalSchedule
    // ════════════════════════════════════════════════════════════════════════════════

    async getOptimalSchedule(data) {
        const { customerId, lookback_days = 30 } = data;
        
        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }
        
        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const posts = analyticsData.raw_posts;
        
        // ── Not enough data — return default schedule ──
        if (posts.length < 3) {
            return {
                success: true,
                message: 'Not enough data yet. Using default schedule.',
                optimal_schedule: {
                    best_hours: ['6:00 PM', '12:00 PM', '8:00 AM'],
                    best_days: ['Wednesday', 'Friday', 'Sunday'],
                    content_mix: [
                        { format: 'reels', count: 3 },
                        { format: 'carousel', count: 2 },
                        { format: 'static', count: 2 }
                    ],
                    top_themes: ['Customer Story', 'Behind the Scenes', 'Product Spotlight'],
                    total_posts: posts.length,
                    data_quality: 'insufficient'
                }
            };
        }
        
        // ── Calculate performance metrics ──
        const hourPerformance = this.getHourPerformance(posts);
        const dayPerformance = this.getDayPerformance(posts);
        const formatPerformance = this.getFormatPerformance(posts);
        const themePerformance = this.getThemePerformance(posts);
        
        // ── Calculate engagement rate ──
        const totalEngagement = posts.reduce((sum, p) => sum + (p.engagement || 0), 0);
        const totalReach = posts.reduce((sum, p) => sum + (p.reach || 0), 0);
        const engagementRate = totalReach > 0 ? (totalEngagement / totalReach) * 100 : 0;
        
        return {
            success: true,
            message: 'Optimal schedule generated from performance data',
            optimal_schedule: {
                best_hours: hourPerformance.slice(0, 3).map(h => ({
                    hour: h.hour_formatted,
                    avg_engagement: h.avg_engagement,
                    count: h.count
                })),
                best_days: dayPerformance.slice(0, 3).map(d => ({
                    day: d.day_name,
                    avg_engagement: d.avg_engagement,
                    count: d.count
                })),
                content_mix: formatPerformance.slice(0, 3).map(f => ({
                    format: f.format,
                    avg_engagement: f.avg_engagement,
                    count: f.count,
                    engagement_rate: f.engagement_rate || 0
                })),
                top_themes: themePerformance.slice(0, 3).map(t => ({
                    theme: t.theme,
                    avg_engagement: t.avg_engagement,
                    count: t.count,
                    formats_used: t.formats_used || []
                })),
                summary: {
                    total_posts: posts.length,
                    total_engagement: totalEngagement,
                    avg_engagement: Math.round(totalEngagement / posts.length),
                    total_reach: totalReach,
                    engagement_rate: Math.round(engagementRate * 100) / 100,
                    data_quality: posts.length >= 10 ? 'good' : posts.length >= 5 ? 'fair' : 'limited'
                }
            }
        };
    }

    // ═══════════════════════════════════════════════════════════
    // PERCEPTION — Gather All Data from Sources
    // ═══════════════════════════════════════════════════════════
    async gatherAnalyticsData(customerId, lookbackDays = CONFIG.DEFAULT_LOOKBACK_DAYS, forceRefresh = false) {
        const cacheKey = generateCacheKey('analytics_data', customerId, lookbackDays);
        if (!forceRefresh) {
            const cached = this.cache.get(cacheKey);
            if (cached && (Date.now() - cached.timestamp) < CONFIG.CACHE_TTL_MS) {
                console.log(`📊 Using cached analytics data for ${customerId}`);
                return cached.data;
            }
        }
    
        const lookback = Math.min(lookbackDays, CONFIG.MAX_LOOKBACK_DAYS);
        const { start, end } = getDateRange(lookback);
    
        console.log(`📊 Gathering analytics data for ${customerId} (${lookback} days)`);
        console.log(`📅 Date range: ${start} to ${end}`);
    
        try {
            // Get business info
            const memoryResponse = await withRetry(() => dynamodb.send(new GetItemCommand({
                TableName: CONFIG.MEMORY_TABLE,
                Key: { primaryKey: { S: customerId } }
            })));
    
            const businessInfo = memoryResponse.Item 
                ? JSON.parse(memoryResponse.Item.businessInfo?.S || '{}') 
                : {};
    
            // ✅ FIX: Query CONTENT TABLE directly
            console.log(`🔍 Querying CONTENT_TABLE for ${customerId}`);
            const contentResponse = await withRetry(() => dynamodb.send(new QueryCommand({
                TableName: CONFIG.CONTENT_TABLE,
                KeyConditionExpression: 'customerId = :cid AND createdAt BETWEEN :start AND :end',
                ExpressionAttributeValues: {
                    ':cid': { S: customerId },
                    ':start': { S: start },
                    ':end': { S: end }
                },
                ScanIndexForward: false
            })));
    
            console.log(`📦 Found ${contentResponse.Items?.length || 0} items in CONTENT_TABLE`);
    
            // Parse content items and normalize
            const contentItems = (contentResponse.Items || []).map(item => {
                const parsed = parseDynamoItem(item);
                console.log(`📝 Item: contentId=${parsed.contentId}, status=${parsed.status}, createdAt=${parsed.createdAt}`);
                return {
                    ...parsed,
                    contentId: parsed.contentId,
                    postedAt: parsed.createdAt,
                    engagement: parseInt(parsed.engagement || '0', 10),
                    reach: parseInt(parsed.reach || '0', 10),
                    likes: parseInt(parsed.likes || '0', 10),
                    comments: parseInt(parsed.comments || '0', 10),
                    shares: parseInt(parsed.shares || '0', 10),
                    hashtags: parsed.hashtags ? (Array.isArray(parsed.hashtags) ? parsed.hashtags : JSON.parse(parsed.hashtags)) : [],
                    type: parsed.type || 'static',
                    theme: parsed.theme || 'General'
                };
            });
    
            console.log(`📊 Content items after normalization: ${contentItems.length}`);
    
            // Filter posted content
            const postedItems = contentItems.filter(item => item.status === 'posted');
            console.log(`✅ Posted items: ${postedItems.length}`);
    
            // Also try to get performance data from memory agent
            const performanceResult = await invokeAgent(CONFIG.MEMORY_AGENT, {
                action: 'get_insights',
                data: { customerId, include_raw: true }
            });
    
            const rawPosts = performanceResult?.value?.raw_short_term || [];
            console.log(`📊 Performance posts: ${rawPosts.length}`);
    
            // ✅ COMBINE both sources
            const allPosts = [...postedItems, ...rawPosts];
            console.log(`📊 Total posts: ${allPosts.length}`);
    
            // Filter by date range using postedAt
            const periodPosts = allPosts.filter(p => 
                p.postedAt && p.postedAt >= start && p.postedAt <= end
            );
            console.log(`📊 Period posts: ${periodPosts.length}`);
    
            // Also get other agent data
            const [strategyResult, criticResult, researchResult] = await Promise.all([
                invokeAgent(CONFIG.STRATEGIST_AGENT, {
                    action: 'get_strategy_history',
                    data: { customerId, limit: 10 }
                }),
                invokeAgent(CONFIG.CRITIC_AGENT, {
                    action: 'get_critic_insights',
                    data: { customerId, limit: 50, period_days: lookback }
                }),
                invokeAgent(CONFIG.RESEARCHER_AGENT, {
                    action: 'get_competitor_insights',
                    data: { customerId }
                })
            ]);
    
            const performance = performanceResult?.value?.insights || null;
            const strategies = strategyResult?.value?.history || [];
            const criticInsights = criticResult?.value?.stats || null;
            const competitorData = researchResult?.value?.data || null;
    
            const analyticsData = {
                customerId,
                business_context: {
                    name: businessInfo.business_name || 'Unknown Business',
                    industry: businessInfo.products || businessInfo.industry || 'General',
                    city: businessInfo.city || 'Unknown',
                    phone: businessInfo.phone || '',
                    goals: businessInfo.goal || '',
                    budget: businessInfo.budget || '',
                    usp: businessInfo.usp || ''
                },
                period: { start, end, days: lookback },
                performance,
                raw_posts: periodPosts,
                content_items: postedItems,
                strategies: strategies.map(s => ({ timestamp: s.timestamp, ...s.strategy })),
                critic_insights: criticInsights,
                competitor_data: competitorData,
                gatheredAt: new Date().toISOString()
            };
    
            this.cache.set(cacheKey, { data: analyticsData, timestamp: Date.now() });
            return analyticsData;
        } catch (err) {
            console.warn('Failed to gather analytics data:', err.message);
            return {
                customerId,
                business_context: { name: 'Unknown', industry: 'General', city: 'Unknown' },
                period: { start, end, days: lookback },
                performance: null,
                raw_posts: [],
                content_items: [],
                strategies: [],
                critic_insights: null,
                competitor_data: null
            };
        }
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Generate Comprehensive Report
    // ═══════════════════════════════════════════════════════════
    async generateReport(data) {
        const { customerId, lookback_days = 30, report_type = 'comprehensive', format = 'json' } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const cacheKey = generateCacheKey('report', customerId, lookback_days, report_type);
        const cached = this.reportCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < CONFIG.CACHE_TTL_MS) {
            return { success: true, message: 'Report retrieved from cache', cached: true, ...cached.data };
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days, true);

        const totalPosts = analyticsData.raw_posts.length + analyticsData.content_items.length;
        if (totalPosts < CONFIG.MIN_POSTS_FOR_ANALYSIS) {
            return {
                success: true,
                message: 'Insufficient data for comprehensive report',
                report: this.getDefaultReport(analyticsData),
                data_quality: 'insufficient',
                posts_analyzed: analyticsData.raw_posts.length,
                min_required: CONFIG.MIN_POSTS_FOR_ANALYSIS
            };
        }

        const report = await this.generateAIReport(analyticsData, report_type);
        await this.storeReport(customerId, { ...report, report_type, lookback_days });

        const response = {
            success: true,
            message: 'Analytics report generated',
            report,
            data_quality: 'sufficient',
            posts_analyzed: analyticsData.raw_posts.length,
            period: analyticsData.period
        };

        this.reportCache.set(cacheKey, { data: response, timestamp: Date.now() });
        return response;
    }

    async generateAIReport(analyticsData, reportType) {
        try {
            const { business_context, raw_posts, performance, critic_insights, competitor_data, period } = analyticsData;

            const prompt = `You are a senior marketing analytics expert. Create a ${reportType} analytics report for a small business.

BUSINESS:
- Name: ${business_context.name}
- Industry: ${business_context.industry}
- Location: ${business_context.city}
- Goals: ${business_context.goals}
- USP: ${business_context.usp}

PERIOD: ${period.days} days (${period.start} to ${period.end})
POSTS ANALYZED: ${raw_posts.length}

PERFORMANCE DATA:
${performance ? JSON.stringify({
    total_posts: performance.total_posts,
    avg_engagement: Math.round(performance.avg_engagement),
    engagement_rate: performance.overall_engagement_rate ? Math.round(performance.overall_engagement_rate * 10000) / 100 : 'N/A',
    total_reach: performance.total_reach,
    best_themes: performance.best_themes?.slice(0, 5),
    best_types: performance.best_types?.slice(0, 3),
    best_hours: performance.best_hours?.slice(0, 5),
    best_days: performance.best_days?.slice(0, 3),
    top_hashtags: performance.best_hashtags?.slice(0, 10)
}, null, 2) : 'No performance insights available'}

RAW POSTS SAMPLE (last 10):
${JSON.stringify(raw_posts.slice(0, 10).map(p => ({
    theme: p.theme,
    type: p.type,
    engagement: p.engagement,
    reach: p.reach,
    postedAt: p.postedAt,
    hashtags: p.hashtags?.slice(0, 5)
})), null, 2)}

CRITIC INSIGHTS:
${critic_insights ? JSON.stringify({
    avg_score: critic_insights.average_score,
    pass_rate: critic_insights.pass_rate,
    auto_approve_rate: critic_insights.auto_approve_rate,
    common_issues: critic_insights.common_issues?.slice(0, 5),
    trend: critic_insights.trend
}, null, 2) : 'No critic data'}

COMPETITOR DATA:
${competitor_data ? JSON.stringify({
    common_themes: competitor_data.common_themes?.slice(0, 5),
    content_gaps: competitor_data.content_gaps?.slice(0, 5),
    opportunities: competitor_data.opportunities?.slice(0, 5)
}, null, 2) : 'No competitor data'}

REPORT TYPE: ${reportType}

Create a comprehensive, actionable analytics report. Return ONLY a JSON object:
{
    "executive_summary": "2-3 sentence high-level summary",
    "key_metrics": {
        "total_posts": 0,
        "total_engagement": 0,
        "avg_engagement_per_post": 0,
        "engagement_rate": 0,
        "total_reach": 0,
        "avg_reach_per_post": 0,
        "follower_growth_estimate": 0,
        "content_velocity": "posts per week"
    },
    "performance_analysis": {
        "top_performing_content": [
            {"theme": "", "format": "", "engagement": 0, "reach": 0, "why_it_worked": ""}
        ],
        "underperforming_content": [
            {"theme": "", "format": "", "engagement": 0, "reach": 0, "likely_cause": ""}
        ],
        "best_posting_times": [{"day": "", "hour": "", "avg_engagement": 0}],
        "optimal_content_mix": {"reels": 0, "carousel": 0, "static": 0, "stories": 0},
        "hashtag_effectiveness": [{"hashtag": "", "avg_engagement": 0, "posts_used": 0}]
    },
    "audience_insights": {
        "most_active_times": [],
        "preferred_content_types": [],
        "engagement_patterns": "",
        "growth_indicators": []
    },
    "competitive_position": {
        "market_position": "leader|challenger|follower|niche",
        "gaps_vs_competitors": [],
        "opportunities": []
    },
    "content_quality": {
        "avg_critic_score": 0,
        "pass_rate": 0,
        "common_issues": [],
        "improvement_potential": ""
    },
    "trends": {
        "engagement_trend": "improving|stable|declining",
        "reach_trend": "improving|stable|declining",
        "posting_consistency": "high|medium|low",
        "emerging_patterns": []
    },
    "recommendations": [
        {
            "priority": "high|medium|low",
            "category": "content|timing|hashtags|quality|strategy",
            "action": "Specific actionable recommendation",
            "expected_impact": "Quantified impact estimate",
            "effort": "low|medium|high",
            "timeline": "immediate|this_week|this_month|this_quarter"
        }
    ],
    "kpis_to_track": ["metric1", "metric2", "metric3"],
    "next_review_date": "YYYY-MM-DD"
}`;

            // ── USE NEMOTRON WITH FALLBACK ──
            let text = "";
            let modelUsed = "";
            const modelId = CONFIG.BEDROCK_MODEL_ANALYTICS || "nvidia.nemotron-nano-3-30b";
            const fallbackModel = CONFIG.BEDROCK_MODEL_FALLBACK || "amazon.nova-lite-v1:0";

            try {
                // Try Nemotron first
                console.log(`🧠 Using ${modelId} for report generation`);
                const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                    modelId: modelId,
                    body: JSON.stringify({
                        messages: [{ role: 'user', content: [{ text: prompt }] }],
                        inferenceConfig: { max_new_tokens: 2500, temperature: 0.2 }
                    }),
                    contentType: 'application/json',
                    accept: 'application/json'
                })));

                const body = JSON.parse(new TextDecoder().decode(response.body));
                text = body.output?.message?.content?.[0]?.text || '';
                modelUsed = modelId;
    
                if (!text || text.trim() === "") {
                    console.warn(`⚠️ ${modelId} returned empty, falling back to ${fallbackModel}`);
                    const fallbackResponse = await withRetry(() => bedrock.send(new InvokeModelCommand({
                        modelId: fallbackModel,
                        body: JSON.stringify({
                            messages: [{ role: 'user', content: [{ text: prompt }] }],
                            inferenceConfig: { max_new_tokens: 2500, temperature: 0.2 }
                        }),
                        contentType: 'application/json',
                        accept: 'application/json'
                    })));
                    const fallbackBody = JSON.parse(new TextDecoder().decode(fallbackResponse.body));
                    text = fallbackBody.output?.message?.content?.[0]?.text || '';
                    modelUsed = fallbackModel;
                }
    
                console.log(`✅ Used ${modelUsed} for report generation`);
    
            } catch (err) {
                console.warn(`⚠️ ${modelId} failed: ${err.message}, falling back to ${fallbackModel}`);
                const fallbackResponse = await withRetry(() => bedrock.send(new InvokeModelCommand({
                    modelId: fallbackModel,
                    body: JSON.stringify({
                        messages: [{ role: 'user', content: [{ text: prompt }] }],
                        inferenceConfig: { max_new_tokens: 2500, temperature: 0.2 }
                    }),
                    contentType: 'application/json',
                    accept: 'application/json'
                })));
                const fallbackBody = JSON.parse(new TextDecoder().decode(fallbackResponse.body));
                text = fallbackBody.output?.message?.content?.[0]?.text || '';
                modelUsed = fallbackModel;
            }

            const parsed = safeJsonParse(text);

            if (!parsed) throw new Error('Failed to parse AI report');

            return this.validateReport(parsed, analyticsData);
        } catch (err) {
            console.warn('Failed to generate AI report:', err.message);
            return this.getDefaultReport(analyticsData);
        }
    }

    validateReport(report, analyticsData) {
        const posts = analyticsData.raw_posts;
        const totalEngagement = posts.reduce((sum, p) => sum + (p.engagement || 0), 0);
        const totalReach = posts.reduce((sum, p) => sum + (p.reach || 0), 0);

        return {
            executive_summary: report.executive_summary || `Analyzed ${posts.length} posts over ${analyticsData.period.days} days. Average engagement: ${Math.round(totalEngagement / Math.max(1, posts.length))}.`,
            key_metrics: {
                total_posts: posts.length,
                total_engagement: totalEngagement,
                avg_engagement_per_post: posts.length > 0 ? Math.round(totalEngagement / posts.length) : 0,
                engagement_rate: totalReach > 0 ? Math.round((totalEngagement / totalReach) * 10000) / 100 : 0,
                total_reach: totalReach,
                avg_reach_per_post: posts.length > 0 ? Math.round(totalReach / posts.length) : 0,
                follower_growth_estimate: Math.round(posts.length * 2.5),
                content_velocity: `${Math.round(posts.length / Math.max(1, analyticsData.period.days / 7))} posts/week`,
                ...report.key_metrics
            },
            performance_analysis: report.performance_analysis || {},
            audience_insights: report.audience_insights || {},
            competitive_position: report.competitive_position || {},
            content_quality: report.content_quality || {},
            trends: report.trends || {},
            recommendations: Array.isArray(report.recommendations) ? report.recommendations.slice(0, 10) : [],
            kpis_to_track: Array.isArray(report.kpis_to_track) ? report.kpis_to_track.slice(0, 5) : ['engagement_rate', 'reach', 'posting_frequency', 'content_quality_score', 'follower_growth'],
            next_review_date: report.next_review_date || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
        };
    }

    getDefaultReport(analyticsData) {
        const posts = analyticsData.raw_posts;
        const totalEngagement = posts.reduce((sum, p) => sum + (p.engagement || 0), 0);
        const totalReach = posts.reduce((sum, p) => sum + (p.reach || 0), 0);

        return {
            executive_summary: `Insufficient data for full analysis. ${posts.length} posts found in ${analyticsData.period.days} days.`,
            key_metrics: {
                total_posts: posts.length,
                total_engagement: totalEngagement,
                avg_engagement_per_post: posts.length > 0 ? Math.round(totalEngagement / posts.length) : 0,
                engagement_rate: totalReach > 0 ? Math.round((totalEngagement / totalReach) * 10000) / 100 : 0,
                total_reach: totalReach,
                avg_reach_per_post: posts.length > 0 ? Math.round(totalReach / posts.length) : 0,
                content_velocity: 'N/A'
            },
            performance_analysis: { top_performing_content: [], underperforming_content: [] },
            audience_insights: {},
            competitive_position: {},
            content_quality: {},
            trends: {},
            recommendations: [
                { priority: 'high', category: 'strategy', action: 'Post consistently to gather more data (minimum 5 posts)', expected_impact: 'Enables analytics', effort: 'low', timeline: 'immediate' }
            ],
            kpis_to_track: ['posts_per_week', 'engagement_rate', 'reach'],
            next_review_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
        };
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Performance Dashboard
    // ═══════════════════════════════════════════════════════════
    async getPerformanceDashboard(data) {
        const { customerId, lookback_days = 30 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const posts = analyticsData.raw_posts;

        if (posts.length === 0) {
            return {
                success: true,
                message: 'No posts in period',
                dashboard: this.getEmptyDashboard(analyticsData.period)
            };
        }

        const engagements = posts.map(p => p.engagement || 0);
        const reaches = posts.map(p => p.reach || 0);
        const engagementStats = calculateStats(engagements);
        const reachStats = calculateStats(reaches);

        const dailyData = this.aggregateDaily(posts);
        const weeklyData = this.aggregateWeekly(posts);

        const formatPerformance = this.getFormatPerformance(posts);
        const themePerformance = this.getThemePerformance(posts);
        const hourPerformance = this.getHourPerformance(posts);
        const dayPerformance = this.getDayPerformance(posts);

        const hashtagPerformance = this.getHashtagPerformance(posts);

        const engagementAnomalies = detectAnomalies(engagements);
        const reachAnomalies = detectAnomalies(reaches);

        const postsPerWeek = posts.length / Math.max(1, analyticsData.period.days / 7);

        const criticTrend = analyticsData.critic_insights?.trend || 'unknown';

        return {
            success: true,
            message: 'Performance dashboard generated',
            period: analyticsData.period,
            overview: {
                total_posts: posts.length,
                posts_per_week: Math.round(postsPerWeek * 10) / 10,
                total_engagement: engagementStats.sum,
                avg_engagement: Math.round(engagementStats.mean),
                median_engagement: Math.round(engagementStats.median),
                engagement_std: Math.round(engagementStats.std * 10) / 10,
                total_reach: reachStats.sum,
                avg_reach: Math.round(reachStats.mean),
                engagement_rate: reachStats.sum > 0 ? Math.round((engagementStats.sum / reachStats.sum) * 10000) / 100 : 0,
                best_post_engagement: engagementStats.max,
                worst_post_engagement: engagementStats.min
            },
            time_series: {
                daily: dailyData.slice(-30),
                weekly: weeklyData.slice(-12)
            },
            content_breakdown: {
                by_format: formatPerformance,
                by_theme: themePerformance.slice(0, 10),
                by_hour: hourPerformance.slice(0, 12),
                by_day: dayPerformance
            },
            hashtag_performance: hashtagPerformance.slice(0, 15),
            anomalies: {
                engagement_spikes: engagementAnomalies.filter(a => a.type === 'spike').length,
                engagement_drops: engagementAnomalies.filter(a => a.type === 'drop').length,
                reach_spikes: reachAnomalies.filter(a => a.type === 'spike').length,
                reach_drops: reachAnomalies.filter(a => a.type === 'drop').length,
                details: [...engagementAnomalies, ...reachAnomalies].slice(0, 10)
            },
            quality_metrics: {
                avg_critic_score: analyticsData.critic_insights?.average_score || 0,
                pass_rate: analyticsData.critic_insights?.pass_rate || 0,
                auto_approve_rate: analyticsData.critic_insights?.auto_approve_rate || 0,
                critic_trend: criticTrend
            },
            posting_consistency: this.calculateConsistency(posts, analyticsData.period.days)
        };
    }

    getEmptyDashboard(period) {
        return {
            period,
            overview: { total_posts: 0, posts_per_week: 0, total_engagement: 0, avg_engagement: 0, total_reach: 0, avg_reach: 0, engagement_rate: 0 },
            time_series: { daily: [], weekly: [] },
            content_breakdown: { by_format: [], by_theme: [], by_hour: [], by_day: [] },
            hashtag_performance: [],
            anomalies: { engagement_spikes: 0, engagement_drops: 0, reach_spikes: 0, reach_drops: 0, details: [] },
            quality_metrics: { avg_critic_score: 0, pass_rate: 0, auto_approve_rate: 0, critic_trend: 'unknown' },
            posting_consistency: { score: 0, pattern: 'no_data' }
        };
    }

    aggregateDaily(posts) {
        const daily = {};
        for (const post of posts) {
            const date = post.postedAt?.split('T')[0];
            if (!date) continue;
            if (!daily[date]) daily[date] = { posts: 0, engagement: 0, reach: 0 };
            daily[date].posts++;
            daily[date].engagement += post.engagement || 0;
            daily[date].reach += post.reach || 0;
        }
        return Object.entries(daily)
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([date, data]) => ({ date, ...data, engagement_rate: data.reach > 0 ? Math.round((data.engagement / data.reach) * 10000) / 100 : 0 }));
    }

    aggregateWeekly(posts) {
        const weekly = {};
        for (const post of posts) {
            const date = new Date(post.postedAt);
            const weekStart = new Date(date);
            weekStart.setDate(date.getDate() - date.getDay());
            const weekKey = weekStart.toISOString().split('T')[0];
            if (!weekly[weekKey]) weekly[weekKey] = { posts: 0, engagement: 0, reach: 0 };
            weekly[weekKey].posts++;
            weekly[weekKey].engagement += post.engagement || 0;
            weekly[weekKey].reach += post.reach || 0;
        }
        return Object.entries(weekly)
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([week_start, data]) => ({ week_start, ...data, engagement_rate: data.reach > 0 ? Math.round((data.engagement / data.reach) * 10000) / 100 : 0 }));
    }

    getFormatPerformance(posts) {
        const formats = {};
        for (const post of posts) {
            const format = post.type || 'unknown';
            if (!formats[format]) formats[format] = { count: 0, engagement: [], reach: [] };
            formats[format].count++;
            formats[format].engagement.push(post.engagement || 0);
            formats[format].reach.push(post.reach || 0);
        }
        return Object.entries(formats).map(([format, data]) => {
            const engStats = calculateStats(data.engagement);
            const reachStats = calculateStats(data.reach);
            return {
                format,
                count: data.count,
                avg_engagement: Math.round(engStats.mean),
                median_engagement: Math.round(engStats.median),
                avg_reach: Math.round(reachStats.mean),
                engagement_rate: reachStats.sum > 0 ? Math.round((engStats.sum / reachStats.sum) * 10000) / 100 : 0,
                best_engagement: engStats.max,
                consistency_score: engStats.std > 0 ? Math.round((engStats.mean / engStats.std) * 100) / 100 : 100
            };
        }).sort((a, b) => b.avg_engagement - a.avg_engagement);
    }

    getThemePerformance(posts) {
        const themes = {};
        for (const post of posts) {
            const theme = post.theme || 'unknown';
            if (!themes[theme]) themes[theme] = { count: 0, engagement: [], reach: [], formats: new Set() };
            themes[theme].count++;
            themes[theme].engagement.push(post.engagement || 0);
            themes[theme].reach.push(post.reach || 0);
            themes[theme].formats.add(post.type || 'unknown');
        }
        return Object.entries(themes).map(([theme, data]) => {
            const engStats = calculateStats(data.engagement);
            const reachStats = calculateStats(data.reach);
            return {
                theme,
                count: data.count,
                formats_used: Array.from(data.formats),
                avg_engagement: Math.round(engStats.mean),
                median_engagement: Math.round(engStats.median),
                avg_reach: Math.round(reachStats.mean),
                engagement_rate: reachStats.sum > 0 ? Math.round((engStats.sum / reachStats.sum) * 10000) / 100 : 0,
                best_engagement: engStats.max,
                consistency_score: engStats.std > 0 ? Math.round((engStats.mean / engStats.std) * 100) / 100 : 100
            };
        }).sort((a, b) => b.avg_engagement - a.avg_engagement);
    }

    getHourPerformance(posts) {
        const hours = {};
        for (const post of posts) {
            if (!post.postedAt) continue;
            const hour = new Date(post.postedAt).getHours();
            if (!hours[hour]) hours[hour] = { count: 0, engagement: [], reach: [] };
            hours[hour].count++;
            hours[hour].engagement.push(post.engagement || 0);
            hours[hour].reach.push(post.reach || 0);
        }
        return Object.entries(hours)
            .filter(([, data]) => data.count >= 2)
            .map(([hour, data]) => {
                const engStats = calculateStats(data.engagement);
                const reachStats = calculateStats(data.reach);
                return {
                    hour: parseInt(hour),
                    hour_formatted: `${hour}:00`,
                    count: data.count,
                    avg_engagement: Math.round(engStats.mean),
                    avg_reach: Math.round(reachStats.mean),
                    engagement_rate: reachStats.sum > 0 ? Math.round((engStats.sum / reachStats.sum) * 10000) / 100 : 0
                };
            })
            .sort((a, b) => b.avg_engagement - a.avg_engagement);
    }

    getDayPerformance(posts) {
        const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const days = {};
        for (const post of posts) {
            if (!post.postedAt) continue;
            const day = new Date(post.postedAt).getDay();
            if (!days[day]) days[day] = { count: 0, engagement: [], reach: [] };
            days[day].count++;
            days[day].engagement.push(post.engagement || 0);
            days[day].reach.push(post.reach || 0);
        }
        return Object.entries(days)
            .map(([day, data]) => {
                const engStats = calculateStats(data.engagement);
                const reachStats = calculateStats(data.reach);
                return {
                    day: parseInt(day),
                    day_name: dayNames[day],
                    count: data.count,
                    avg_engagement: Math.round(engStats.mean),
                    avg_reach: Math.round(reachStats.mean),
                    engagement_rate: reachStats.sum > 0 ? Math.round((engStats.sum / reachStats.sum) * 10000) / 100 : 0
                };
            })
            .sort((a, b) => b.avg_engagement - a.avg_engagement);
    }

    getHashtagPerformance(posts) {
        const hashtags = {};
        for (const post of posts) {
            if (!post.hashtags) continue;
            const tags = Array.isArray(post.hashtags) ? post.hashtags : (typeof post.hashtags === 'string' ? JSON.parse(post.hashtags) : []);
            for (const tag of tags) {
                const clean = tag.replace('#', '').toLowerCase();
                if (!hashtags[clean]) hashtags[clean] = { count: 0, engagement: [], reach: [] };
                hashtags[clean].count++;
                hashtags[clean].engagement.push(post.engagement || 0);
                hashtags[clean].reach.push(post.reach || 0);
            }
        }
        return Object.entries(hashtags)
            .filter(([, data]) => data.count >= 2)
            .map(([tag, data]) => {
                const engStats = calculateStats(data.engagement);
                const reachStats = calculateStats(data.reach);
                return {
                    hashtag: `#${tag}`,
                    count: data.count,
                    avg_engagement: Math.round(engStats.mean),
                    avg_reach: Math.round(reachStats.mean),
                    engagement_rate: reachStats.sum > 0 ? Math.round((engStats.sum / reachStats.sum) * 10000) / 100 : 0,
                    total_engagement: engStats.sum
                };
            })
            .sort((a, b) => b.avg_engagement - a.avg_engagement);
    }

    calculateConsistency(posts, periodDays) {
        if (posts.length === 0) return { score: 0, pattern: 'no_data' };
        
        const dailyCounts = {};
        for (const post of posts) {
            const date = post.postedAt?.split('T')[0];
            if (date) dailyCounts[date] = (dailyCounts[date] || 0) + 1;
        }
        
        const daysWithPosts = Object.keys(dailyCounts).length;
        const consistencyScore = Math.round((daysWithPosts / periodDays) * 100);
        
        let pattern = 'irregular';
        if (consistencyScore >= 80) pattern = 'daily';
        else if (consistencyScore >= 50) pattern = 'regular';
        else if (consistencyScore >= 25) pattern = 'weekly';
        
        return { score: consistencyScore, pattern, days_with_posts: daysWithPosts, total_days: periodDays };
    }

    // ═══════════════════════════════════════════════════════════
    // ACTION — Analyze Content Performance (Deep Dive)
    // ═══════════════════════════════════════════════════════════
    async analyzeContentPerformance(data) {
        const { customerId, content_id, lookback_days = 90 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const posts = analyticsData.raw_posts;

        if (content_id) {
            const post = posts.find(p => p.contentId === content_id);
            if (!post) {
                return this.errorResponse('Content not found', 404);
            }
            return {
                success: true,
                message: 'Content performance analysis',
                analysis: this.analyzeSinglePost(post, posts)
            };
        }

        return {
            success: true,
            message: 'Content performance analysis complete',
            analysis: {
                top_performers: this.getTopPerformers(posts, 10),
                bottom_performers: this.getBottomPerformers(posts, 5),
                format_analysis: this.getFormatPerformance(posts),
                theme_analysis: this.getThemePerformance(posts),
                hashtag_analysis: this.getHashtagPerformance(posts),
                timing_analysis: {
                    by_hour: this.getHourPerformance(posts),
                    by_day: this.getDayPerformance(posts)
                },
                engagement_distribution: this.getEngagementDistribution(posts),
                content_lifecycle: this.analyzeContentLifecycle(posts),
                recommendations: this.generateContentRecommendations(posts)
            }
        };
    }

    analyzeSinglePost(post, allPosts) {
        const allEngagements = allPosts.map(p => p.engagement || 0);
        const allReaches = allPosts.map(p => p.reach || 0);
        const engStats = calculateStats(allEngagements);
        const reachStats = calculateStats(allReaches);

        const percentile = allEngagements.filter(e => e <= (post.engagement || 0)).length / allEngagements.length * 100;
        const reachPercentile = allReaches.filter(r => r <= (post.reach || 0)).length / allReaches.length * 100;

        return {
            content_id: post.contentId,
            theme: post.theme,
            format: post.type,
            posted_at: post.postedAt,
            engagement: post.engagement || 0,
            reach: post.reach || 0,
            engagement_rate: post.reach > 0 ? Math.round((post.engagement / post.reach) * 10000) / 100 : 0,
            hashtags: post.hashtags || [],
            percentile_rank: Math.round(percentile),
            reach_percentile: Math.round(reachPercentile),
            vs_average: {
                engagement_diff: (post.engagement || 0) - engStats.mean,
                engagement_pct: engStats.mean > 0 ? Math.round(((post.engagement || 0) - engStats.mean) / engStats.mean * 100) : 0,
                reach_diff: (post.reach || 0) - reachStats.mean,
                reach_pct: reachStats.mean > 0 ? Math.round(((post.reach || 0) - reachStats.mean) / reachStats.mean * 100) : 0
            },
            performance_tier: this.getPerformanceTier(post.engagement || 0, engStats),
            similar_posts: this.findSimilarPosts(post, allPosts).slice(0, 5)
        };
    }

    getPerformanceTier(engagement, stats) {
        if (engagement >= stats.mean + stats.std) return 'viral';
        if (engagement >= stats.mean) return 'above_average';
        if (engagement >= stats.mean - stats.std) return 'average';
        return 'below_average';
    }

    findSimilarPosts(targetPost, allPosts) {
        return allPosts
            .filter(p => p.contentId !== targetPost.contentId)
            .map(p => ({
                contentId: p.contentId,
                theme: p.theme,
                format: p.type,
                engagement: p.engagement || 0,
                similarity: this.calculateSimilarity(targetPost, p)
            }))
            .sort((a, b) => b.similarity - a.similarity);
    }

    calculateSimilarity(post1, post2) {
        let score = 0;
        if (post1.theme === post2.theme) score += 0.4;
        if (post1.type === post2.type) score += 0.3;
        const tags1 = new Set((post1.hashtags || []).map(t => t.toLowerCase()));
        const tags2 = new Set((post2.hashtags || []).map(t => t.toLowerCase()));
        const intersection = new Set([...tags1].filter(x => tags2.has(x)));
        const union = new Set([...tags1, ...tags2]);
        if (union.size > 0) score += 0.3 * (intersection.size / union.size);
        return score;
    }

    getTopPerformers(posts, limit) {
        return [...posts]
            .sort((a, b) => (b.engagement || 0) - (a.engagement || 0))
            .slice(0, limit)
            .map(p => ({
                content_id: p.contentId,
                theme: p.theme,
                format: p.type,
                engagement: p.engagement || 0,
                reach: p.reach || 0,
                engagement_rate: p.reach > 0 ? Math.round((p.engagement / p.reach) * 10000) / 100 : 0,
                posted_at: p.postedAt,
                hashtags: p.hashtags?.slice(0, 5) || []
            }));
    }

    getBottomPerformers(posts, limit) {
        return [...posts]
            .sort((a, b) => (a.engagement || 0) - (b.engagement || 0))
            .slice(0, limit)
            .map(p => ({
                content_id: p.contentId,
                theme: p.theme,
                format: p.type,
                engagement: p.engagement || 0,
                reach: p.reach || 0,
                posted_at: p.postedAt
            }));
    }

    getEngagementDistribution(posts) {
        const engagements = posts.map(p => p.engagement || 0).sort((a, b) => a - b);
        const stats = calculateStats(engagements);
        const ranges = [
            { range: '0-10', count: 0 },
            { range: '11-25', count: 0 },
            { range: '26-50', count: 0 },
            { range: '51-100', count: 0 },
            { range: '101-200', count: 0 },
            { range: '201-500', count: 0 },
            { range: '500+', count: 0 }
        ];
        for (const e of engagements) {
            if (e <= 10) ranges[0].count++;
            else if (e <= 25) ranges[1].count++;
            else if (e <= 50) ranges[2].count++;
            else if (e <= 100) ranges[3].count++;
            else if (e <= 200) ranges[4].count++;
            else if (e <= 500) ranges[5].count++;
            else ranges[6].count++;
        }
        return { stats, distribution: ranges };
    }

    analyzeContentLifecycle(posts) {
        const withDates = posts.filter(p => p.postedAt).sort((a, b) => new Date(a.postedAt) - new Date(b.postedAt));
        if (withDates.length < 5) return { message: 'Insufficient data for lifecycle analysis' };

        const now = new Date();
        const ageGroups = {};
        for (const post of withDates) {
            const ageDays = Math.floor((now - new Date(post.postedAt)) / (1000 * 60 * 60 * 24));
            const bucket = ageDays <= 1 ? '0-1' : ageDays <= 3 ? '2-3' : ageDays <= 7 ? '4-7' : ageDays <= 14 ? '8-14' : '15+';
            if (!ageGroups[bucket]) ageGroups[bucket] = { count: 0, totalEngagement: 0, totalReach: 0 };
            ageGroups[bucket].count++;
            ageGroups[bucket].totalEngagement += post.engagement || 0;
            ageGroups[bucket].totalReach += post.reach || 0;
        }

        return Object.entries(ageGroups).map(([age_range, data]) => ({
            age_range,
            posts: data.count,
            avg_engagement: Math.round(data.totalEngagement / data.count),
            avg_reach: Math.round(data.totalReach / data.count),
            engagement_rate: data.totalReach > 0 ? Math.round((data.totalEngagement / data.totalReach) * 10000) / 100 : 0
        })).sort((a, b) => a.age_range.localeCompare(b.age_range));
    }

    generateContentRecommendations(posts) {
        const recommendations = [];
        const formatPerf = this.getFormatPerformance(posts);
        const themePerf = this.getThemePerformance(posts);
        const hourPerf = this.getHourPerformance(posts);

        if (formatPerf.length > 0) {
            const bestFormat = formatPerf[0];
            const worstFormat = formatPerf[formatPerf.length - 1];
            if (bestFormat.avg_engagement > worstFormat.avg_engagement * 2) {
                recommendations.push({
                    priority: 'high',
                    action: `Increase ${bestFormat.format} content (${bestFormat.avg_engagement} avg engagement vs ${worstFormat.avg_engagement} for ${worstFormat.format})`,
                    category: 'format'
                });
            }
        }

        if (themePerf.length > 0) {
            const bestTheme = themePerf[0];
            recommendations.push({
                priority: 'high',
                action: `Create more "${bestTheme.theme}" content (${bestTheme.avg_engagement} avg engagement)`,
                category: 'theme'
            });
        }

        if (hourPerf.length > 0) {
            const bestHour = hourPerf[0];
            recommendations.push({
                priority: 'medium',
                action: `Post at ${bestHour.hour_formatted} (${bestHour.avg_engagement} avg engagement)`,
                category: 'timing'
            });
        }

        return recommendations;
    }

    // ══════════════════════════════════════════════════════════
    // ACTION — Analyze Audience
    // ══════════════════════════════════════════════════════════
    async analyzeAudience(data) {
        const { customerId, lookback_days = 60 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const posts = analyticsData.raw_posts;

        if (posts.length < 5) {
            return {
                success: true,
                message: 'Insufficient data for audience analysis',
                analysis: { message: 'Need at least 5 posts for audience insights' }
            };
        }

        const hourAnalysis = this.getHourPerformance(posts);
        const dayAnalysis = this.getDayPerformance(posts);
        const formatAnalysis = this.getFormatPerformance(posts);
        const themeAnalysis = this.getThemePerformance(posts);

        const engagementTypes = this.analyzeEngagementTypes(posts);
        const activityPatterns = this.inferActivityPatterns(hourAnalysis, dayAnalysis);
        const contentPreferences = this.inferContentPreferences(formatAnalysis, themeAnalysis);
        const growthIndicators = this.calculateGrowthIndicators(posts);

        return {
            success: true,
            message: 'Audience analysis complete',
            analysis: {
                activity_patterns: activityPatterns,
                content_preferences: contentPreferences,
                engagement_behavior: engagementTypes,
                growth_indicators: growthIndicators,
                optimal_posting_schedule: this.generateOptimalSchedule(hourAnalysis, dayAnalysis),
                audience_segments: this.identifySegments(posts),
                recommendations: this.generateAudienceRecommendations(activityPatterns, contentPreferences, growthIndicators)
            }
        };
    }

    analyzeEngagementTypes(posts) {
        const totalEngagement = posts.reduce((sum, p) => sum + (p.engagement || 0), 0);
        const totalReach = posts.reduce((sum, p) => sum + (p.reach || 0), 0);
        const avgEngagementRate = totalReach > 0 ? (totalEngagement / totalReach) * 100 : 0;

        const allHashtags = posts.flatMap(p => p.hashtags || []);
        const uniqueHashtags = new Set(allHashtags.map(t => t.toLowerCase())).size;

        return {
            total_engagement: totalEngagement,
            total_reach: totalReach,
            avg_engagement_rate: Math.round(avgEngagementRate * 100) / 100,
            unique_hashtags_used: uniqueHashtags,
            hashtag_diversity: uniqueHashtags / Math.max(1, posts.length),
            posts_with_hashtags: posts.filter(p => p.hashtags && p.hashtags.length > 0).length,
            avg_hashtags_per_post: allHashtags.length / Math.max(1, posts.length)
        };
    }

    inferActivityPatterns(hourAnalysis, dayAnalysis) {
        const topHours = hourAnalysis.slice(0, 3).map(h => h.hour);
        const topDays = dayAnalysis.slice(0, 3).map(d => d.day_name);

        return {
            most_active_hours: topHours,
            most_active_days: topDays,
            peak_engagement_window: `${topHours[0] || 'N/A'}:00 - ${(topHours[0] || 0) + 2}:00`,
            weekend_vs_weekday: this.compareWeekendWeekday(dayAnalysis),
            consistency: hourAnalysis.length > 12 ? 'broad' : 'focused'
        };
    }

    compareWeekendWeekday(dayAnalysis) {
        const weekend = dayAnalysis.filter(d => ['Saturday', 'Sunday'].includes(d.day_name));
        const weekday = dayAnalysis.filter(d => !['Saturday', 'Sunday'].includes(d.day_name));
        
        const weekendAvg = weekend.length > 0 ? weekend.reduce((s, d) => s + d.avg_engagement, 0) / weekend.length : 0;
        const weekdayAvg = weekday.length > 0 ? weekday.reduce((s, d) => s + d.avg_engagement, 0) / weekday.length : 0;

        return {
            weekend_avg_engagement: Math.round(weekendAvg),
            weekday_avg_engagement: Math.round(weekdayAvg),
            preference: weekendAvg > weekdayAvg * 1.2 ? 'weekend' : weekdayAvg > weekendAvg * 1.2 ? 'weekday' : 'balanced'
        };
    }

    inferContentPreferences(formatAnalysis, themeAnalysis) {
        return {
            preferred_formats: formatAnalysis.slice(0, 3).map(f => ({
                format: f.format,
                engagement_score: f.avg_engagement,
                reach_score: f.avg_reach
            })),
            preferred_themes: themeAnalysis.slice(0, 5).map(t => ({
                theme: t.theme,
                engagement_score: t.avg_engagement,
                reach_score: t.avg_reach,
                consistency: t.consistency_score
            })),
            format_diversity: formatAnalysis.length,
            theme_diversity: themeAnalysis.length
        };
    }

    calculateGrowthIndicators(posts) {
        if (posts.length < 10) return { message: 'Need more data for growth analysis' };

        const sorted = [...posts].sort((a, b) => new Date(a.postedAt) - new Date(b.postedAt));
        const mid = Math.floor(sorted.length / 2);
        const firstHalf = sorted.slice(0, mid);
        const secondHalf = sorted.slice(mid);

        const firstAvgEng = firstHalf.reduce((s, p) => s + (p.engagement || 0), 0) / firstHalf.length;
        const secondAvgEng = secondHalf.reduce((s, p) => s + (p.engagement || 0), 0) / secondHalf.length;
        const firstAvgReach = firstHalf.reduce((s, p) => s + (p.reach || 0), 0) / firstHalf.length;
        const secondAvgReach = secondHalf.reduce((s, p) => s + (p.reach || 0), 0) / secondHalf.length;

        const engGrowth = firstAvgEng > 0 ? ((secondAvgEng - firstAvgEng) / firstAvgEng) * 100 : 0;
        const reachGrowth = firstAvgReach > 0 ? ((secondAvgReach - firstAvgReach) / firstAvgReach) * 100 : 0;
        const freqGrowth = (secondHalf.length / firstHalf.length - 1) * 100;

        return {
            engagement_growth_pct: Math.round(engGrowth * 10) / 10,
            reach_growth_pct: Math.round(reachGrowth * 10) / 10,
            frequency_growth_pct: Math.round(freqGrowth * 10) / 10,
            trend: engGrowth > 10 ? 'growing' : engGrowth < -10 ? 'declining' : 'stable',
            posts_first_half: firstHalf.length,
            posts_second_half: secondHalf.length
        };
    }

    generateOptimalSchedule(hourAnalysis, dayAnalysis) {
        const topHours = hourAnalysis.slice(0, 3).map(h => h.hour);
        const topDays = dayAnalysis.slice(0, 3).map(d => d.day_name);

        const schedule = [];
        for (const day of topDays) {
            for (const hour of topHours) {
                schedule.push({ day, hour: `${hour}:00`, priority: 'high' });
            }
        }
        return schedule.slice(0, 7);
    }

    identifySegments(posts) {
        const engagements = posts.map(p => p.engagement || 0);
        const stats = calculateStats(engagements);
        
        const highEngagers = posts.filter(p => (p.engagement || 0) >= stats.mean + stats.std);
        const avgEngagers = posts.filter(p => (p.engagement || 0) >= stats.mean - stats.std && (p.engagement || 0) < stats.mean + stats.std);
        const lowEngagers = posts.filter(p => (p.engagement || 0) < stats.mean - stats.std);

        return {
            high_engagement: { count: highEngagers.length, themes: [...new Set(highEngagers.map(p => p.theme))], formats: [...new Set(highEngagers.map(p => p.type))] },
            average_engagement: { count: avgEngagers.length, themes: [...new Set(avgEngagers.map(p => p.theme))], formats: [...new Set(avgEngagers.map(p => p.type))] },
            low_engagement: { count: lowEngagers.length, themes: [...new Set(lowEngagers.map(p => p.theme))], formats: [...new Set(lowEngagers.map(p => p.type))] }
        };
    }

    generateAudienceRecommendations(activityPatterns, contentPreferences, growthIndicators) {
        const recs = [];

        if (activityPatterns.peak_engagement_window) {
            recs.push({
                priority: 'high',
                action: `Schedule posts during peak window: ${activityPatterns.peak_engagement_window}`,
                category: 'timing'
            });
        }

        if (contentPreferences.preferred_formats.length > 0) {
            const topFormat = contentPreferences.preferred_formats[0];
            recs.push({
                priority: 'high',
                action: `Focus on ${topFormat.format} format (${topFormat.engagement_score} avg engagement)`,
                category: 'format'
            });
        }

        if (growthIndicators.trend === 'declining') {
            recs.push({
                priority: 'high',
                action: 'Engagement declining - test new content themes and formats',
                category: 'strategy'
            });
        } else if (growthIndicators.trend === 'growing') {
            recs.push({
                priority: 'medium',
                action: 'Engagement growing - double down on current strategy',
                category: 'strategy'
            });
        }

        if (activityPatterns.weekend_vs_weekday.preference === 'weekend') {
            recs.push({
                priority: 'medium',
                action: 'Audience more active on weekends - increase weekend posting',
                category: 'timing'
            });
        }

        return recs;
    }

    // ══════════════════════════════════════════════════════════
    // ACTION — Calculate ROI
    // ══════════════════════════════════════════════════════════
    async calculateROI(data) {
        const { customerId, lookback_days = 90, budget, revenue_per_engagement, revenue_per_follower } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const posts = analyticsData.raw_posts;

        if (posts.length === 0) {
            return { success: true, message: 'No posts to calculate ROI', roi: null };
        }

        const totalEngagement = posts.reduce((sum, p) => sum + (p.engagement || 0), 0);
        const totalReach = posts.reduce((sum, p) => sum + (p.reach || 0), 0);
        const estimatedFollowers = Math.round(posts.length * 3);

        const revPerEngagement = revenue_per_engagement || 0.50;
        const revPerFollower = revenue_per_follower || 5.00;
        const totalBudget = budget || posts.length * 10;

        const engagementRevenue = totalEngagement * revPerEngagement;
        const followerRevenue = estimatedFollowers * revPerFollower;
        const totalRevenue = engagementRevenue + followerRevenue;
        const roi = totalBudget > 0 ? ((totalRevenue - totalBudget) / totalBudget) * 100 : 0;
        const roas = totalBudget > 0 ? totalRevenue / totalBudget : 0;

        const costPerEngagement = totalEngagement > 0 ? totalBudget / totalEngagement : 0;
        const costPerReach = totalReach > 0 ? totalBudget / totalReach : 0;
        const costPerPost = posts.length > 0 ? totalBudget / posts.length : 0;

        return {
            success: true,
            message: 'ROI calculation complete',
            period: analyticsData.period,
            investment: {
                total_budget: totalBudget,
                posts_count: posts.length,
                cost_per_post: Math.round(costPerPost * 100) / 100
            },
            returns: {
                total_engagement: totalEngagement,
                estimated_followers_gained: estimatedFollowers,
                engagement_revenue: Math.round(engagementRevenue * 100) / 100,
                follower_revenue: Math.round(followerRevenue * 100) / 100,
                total_revenue: Math.round(totalRevenue * 100) / 100
            },
            metrics: {
                roi_pct: Math.round(roi * 100) / 100,
                roas: Math.round(roas * 100) / 100,
                cost_per_engagement: Math.round(costPerEngagement * 100) / 100,
                cost_per_reach: Math.round(costPerReach * 10000) / 10000,
                revenue_per_post: Math.round((totalRevenue / posts.length) * 100) / 100
            },
            assumptions: {
                revenue_per_engagement: revPerEngagement,
                revenue_per_follower: revPerFollower,
                note: 'Defaults used - provide actual values for accurate ROI'
            },
            recommendations: this.generateROIRecommendations(roi, costPerEngagement, costPerReach)
        };
    }

    generateROIRecommendations(roi, costPerEngagement, costPerReach) {
        const recs = [];
        if (roi < 0) {
            recs.push({ priority: 'high', action: 'Negative ROI - reduce content costs or improve engagement quality', category: 'budget' });
        } else if (roi < 50) {
            recs.push({ priority: 'medium', action: 'Low ROI - optimize content strategy for better engagement', category: 'optimization' });
        } else if (roi > 200) {
            recs.push({ priority: 'low', action: 'Excellent ROI - consider increasing content budget', category: 'scaling' });
        }
        if (costPerEngagement > 5) {
            recs.push({ priority: 'medium', action: `High cost per engagement ($${costPerEngagement.toFixed(2)}) - improve content quality`, category: 'efficiency' });
        }
        return recs;
    }

    // ══════════════════════════════════════════════════════════
    // ACTION — Detect Anomalies
    // ══════════════════════════════════════════════════════════
    async detectAnomalies(data) {
        const { customerId, lookback_days = 60, metrics = ['engagement', 'reach', 'frequency'] } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const posts = analyticsData.raw_posts;

        if (posts.length < 10) {
            return { success: true, message: 'Insufficient data for anomaly detection', anomalies: [] };
        }

        const anomalies = [];

        if (metrics.includes('engagement')) {
            const engagements = posts.map(p => p.engagement || 0);
            const engAnomalies = detectAnomalies(engagements);
            for (const a of engAnomalies) {
                const post = posts[a.index];
                anomalies.push({
                    metric: 'engagement',
                    type: a.type,
                    severity: Math.abs(a.zScore) > 3 ? 'critical' : 'warning',
                    z_score: Math.round(a.zScore * 100) / 100,
                    value: a.value,
                    expected_range: this.getExpectedRange(engagements),
                    post: { content_id: post.contentId, theme: post.theme, format: post.type, posted_at: post.postedAt },
                    recommendation: a.type === 'spike' ? 'Analyze what caused this spike and replicate' : 'Investigate cause of drop'
                });
            }
        }

        if (metrics.includes('reach')) {
            const reaches = posts.map(p => p.reach || 0);
            const reachAnomalies = detectAnomalies(reaches);
            for (const a of reachAnomalies) {
                const post = posts[a.index];
                anomalies.push({
                    metric: 'reach',
                    type: a.type,
                    severity: Math.abs(a.zScore) > 3 ? 'critical' : 'warning',
                    z_score: Math.round(a.zScore * 100) / 100,
                    value: a.value,
                    expected_range: this.getExpectedRange(reaches),
                    post: { content_id: post.contentId, theme: post.theme, format: post.type, posted_at: post.postedAt },
                    recommendation: a.type === 'spike' ? 'Content went viral - analyze and replicate' : 'Reach dropped - check for shadowban or content issues'
                });
            }
        }

        if (metrics.includes('frequency')) {
            const freqAnomalies = this.detectFrequencyAnomalies(posts);
            anomalies.push(...freqAnomalies);
        }

        return {
            success: true,
            message: `Anomaly detection complete: ${anomalies.length} anomalies found`,
            period: analyticsData.period,
            total_posts_analyzed: posts.length,
            anomalies: anomalies.sort((a, b) => Math.abs(b.z_score || 0) - Math.abs(a.z_score || 0)),
            summary: {
                critical: anomalies.filter(a => a.severity === 'critical').length,
                warning: anomalies.filter(a => a.severity === 'warning').length,
                by_metric: this.groupBy(anomalies, 'metric'),
                by_type: this.groupBy(anomalies, 'type')
            }
        };
    }

    getExpectedRange(values) {
        const { mean, std } = calculateStats(values);
        return {
            min: Math.max(0, Math.round(mean - 2 * std)),
            max: Math.round(mean + 2 * std),
            mean: Math.round(mean)
        };
    }

    detectFrequencyAnomalies(posts) {
        const anomalies = [];
        const sorted = [...posts].sort((a, b) => new Date(a.postedAt) - new Date(b.postedAt));
        
        const gaps = [];
        for (let i = 1; i < sorted.length; i++) {
            const prev = new Date(sorted[i - 1].postedAt);
            const curr = new Date(sorted[i].postedAt);
            const gapDays = (curr - prev) / (1000 * 60 * 60 * 24);
            gaps.push({ gap: gapDays, from: sorted[i - 1].postedAt, to: sorted[i].postedAt });
        }

        const gapStats = calculateStats(gaps.map(g => g.gap));
        for (const g of gaps) {
            const zScore = gapStats.std > 0 ? (g.gap - gapStats.mean) / gapStats.std : 0;
            if (Math.abs(zScore) > 2) {
                anomalies.push({
                    metric: 'frequency',
                    type: zScore > 0 ? 'gap' : 'burst',
                    severity: Math.abs(zScore) > 3 ? 'critical' : 'warning',
                    z_score: Math.round(zScore * 100) / 100,
                    value: Math.round(g.gap * 10) / 10,
                    expected_range: { min: Math.round(Math.max(0, gapStats.mean - 2 * gapStats.std)), max: Math.round(gapStats.mean + 2 * gapStats.std) },
                    period: { from: g.from, to: g.to },
                    recommendation: zScore > 0 ? 'Long posting gap detected - maintain consistent schedule' : 'Posting burst detected - space out content'
                });
            }
        }
        return anomalies;
    }

    groupBy(array, key) {
        const groups = {};
        for (const item of array) {
            const k = item[key];
            groups[k] = (groups[k] || 0) + 1;
        }
        return groups;
    }

    // ══════════════════════════════════════════════════════════
    // ACTION — Predict Performance
    // ══════════════════════════════════════════════════════════
    async predictPerformance(data) {
        const { customerId, content_plan, lookback_days = 90 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const posts = analyticsData.raw_posts;

        if (posts.length < CONFIG.MIN_POSTS_FOR_ANALYSIS) {
            return { success: true, message: 'Insufficient data for predictions', predictions: null };
        }

        if (content_plan && Array.isArray(content_plan)) {
            const predictions = [];
            for (const item of content_plan) {
                predictions.push(await this.predictSingleContent(item, analyticsData));
            }
            return { success: true, message: 'Content predictions generated', predictions };
        }

        return {
            success: true,
            message: 'Performance predictions generated',
            predictions: this.generateWeeklyPredictions(analyticsData)
        };
    }

    async predictSingleContent(plannedContent, analyticsData) {
        const { theme, format, hashtags, day, hour } = plannedContent;
        const posts = analyticsData.raw_posts;

        const similar = posts.filter(p => 
            (theme ? p.theme === theme : true) && 
            (format ? p.type === format : true)
        );

        let predictedEngagement = 0;
        let predictedReach = 0;
        let confidence = 'low';

        if (similar.length >= 3) {
            const eng = similar.map(p => p.engagement || 0);
            const reach = similar.map(p => p.reach || 0);
            predictedEngagement = Math.round(eng.reduce((a, b) => a + b, 0) / eng.length);
            predictedReach = Math.round(reach.reduce((a, b) => a + b, 0) / reach.length);
            confidence = similar.length >= 10 ? 'high' : 'medium';
        } else if (posts.length > 0) {
            predictedEngagement = Math.round(posts.reduce((s, p) => s + (p.engagement || 0), 0) / posts.length);
            predictedReach = Math.round(posts.reduce((s, p) => s + (p.reach || 0), 0) / posts.length);
            confidence = 'low';
        }

        if (day && hour) {
            const timingBoost = this.getTimingBoost(analyticsData, day, hour);
            predictedEngagement = Math.round(predictedEngagement * timingBoost);
            predictedReach = Math.round(predictedReach * timingBoost);
        }

        if (hashtags && hashtags.length > 0) {
            const hashtagBoost = this.getHashtagBoost(analyticsData, hashtags);
            predictedEngagement = Math.round(predictedEngagement * hashtagBoost);
        }

        return {
            planned_content: plannedContent,
            predicted_engagement: predictedEngagement,
            predicted_reach: predictedReach,
            predicted_engagement_rate: predictedReach > 0 ? Math.round((predictedEngagement / predictedReach) * 10000) / 100 : 0,
            confidence,
            similar_posts_count: similar.length,
            factors: {
                theme_match: similar.filter(p => p.theme === theme).length,
                format_match: similar.filter(p => p.type === format).length,
                timing_optimized: !!day && !!hour,
                hashtag_optimized: !!hashtags && hashtags.length >= 3
            },
            recommendation: this.getPredictionRecommendation(predictedEngagement, confidence)
        };
    }

    getTimingBoost(analyticsData, day, hour) {
        const hourPerf = this.getHourPerformance(analyticsData.raw_posts);
        const dayPerf = this.getDayPerformance(analyticsData.raw_posts);
        
        const hourData = hourPerf.find(h => h.hour === hour);
        const dayData = dayPerf.find(d => d.day_name === day);
        
        let boost = 1.0;
        if (hourData && hourData.avg_engagement > 0) {
            const overallAvg = hourPerf.reduce((s, h) => s + h.avg_engagement, 0) / hourPerf.length;
            boost *= hourData.avg_engagement / overallAvg;
        }
        if (dayData && dayData.avg_engagement > 0) {
            const overallAvg = dayPerf.reduce((s, d) => s + d.avg_engagement, 0) / dayPerf.length;
            boost *= dayData.avg_engagement / overallAvg;
        }
        return Math.max(0.5, Math.min(2.0, boost));
    }

    getHashtagBoost(analyticsData, hashtags) {
        const tagPerf = this.getHashtagPerformance(analyticsData.raw_posts);
        let boost = 1.0;
        let count = 0;
        for (const tag of hashtags) {
            const clean = tag.replace('#', '').toLowerCase();
            const data = tagPerf.find(t => t.hashtag.toLowerCase() === `#${clean}`);
            if (data && data.avg_engagement > 0) {
                const overallAvg = tagPerf.reduce((s, t) => s + t.avg_engagement, 0) / tagPerf.length;
                boost *= data.avg_engagement / overallAvg;
                count++;
            }
        }
        return count > 0 ? Math.max(0.7, Math.min(1.5, boost)) : 1.0;
    }

    generateWeeklyPredictions(analyticsData) {
        const posts = analyticsData.raw_posts;
        const recentTrend = this.calculateRecentTrend(posts);
        
        const avgEngagement = posts.length > 0 ? posts.reduce((s, p) => s + (p.engagement || 0), 0) / posts.length : 0;
        const avgReach = posts.length > 0 ? posts.reduce((s, p) => s + (p.reach || 0), 0) / posts.length : 0;
        const postsPerWeek = posts.length / Math.max(1, analyticsData.period.days / 7);

        return {
            next_week: {
                predicted_posts: Math.round(postsPerWeek),
                predicted_total_engagement: Math.round(avgEngagement * postsPerWeek * recentTrend.engagement_multiplier),
                predicted_total_reach: Math.round(avgReach * postsPerWeek * recentTrend.reach_multiplier),
                predicted_avg_engagement: Math.round(avgEngagement * recentTrend.engagement_multiplier),
                confidence: posts.length >= 20 ? 'medium' : 'low'
            },
            trend_analysis: recentTrend,
            key_factors: [
                `Current posting velocity: ${postsPerWeek.toFixed(1)} posts/week`,
                `Engagement trend: ${recentTrend.engagement_trend}`,
                `Reach trend: ${recentTrend.reach_trend}`,
                `Data quality: ${posts.length >= 20 ? 'Good' : posts.length >= 10 ? 'Fair' : 'Limited'}`
            ]
        };
    }

    calculateRecentTrend(posts) {
        if (posts.length < 6) {
            return { engagement_trend: 'unknown', reach_trend: 'unknown', engagement_multiplier: 1.0, reach_multiplier: 1.0 };
        }

        const sorted = [...posts].sort((a, b) => new Date(a.postedAt) - new Date(b.postedAt));
        const mid = Math.floor(sorted.length / 2);
        const firstHalf = sorted.slice(0, mid);
        const secondHalf = sorted.slice(mid);

        const firstEng = firstHalf.reduce((s, p) => s + (p.engagement || 0), 0) / firstHalf.length;
        const secondEng = secondHalf.reduce((s, p) => s + (p.engagement || 0), 0) / secondHalf.length;
        const firstReach = firstHalf.reduce((s, p) => s + (p.reach || 0), 0) / firstHalf.length;
        const secondReach = secondHalf.reduce((s, p) => s + (p.reach || 0), 0) / secondHalf.length;

        const engMultiplier = firstEng > 0 ? secondEng / firstEng : 1.0;
        const reachMultiplier = firstReach > 0 ? secondReach / firstReach : 1.0;

        return {
            engagement_trend: engMultiplier > 1.1 ? 'improving' : engMultiplier < 0.9 ? 'declining' : 'stable',
            reach_trend: reachMultiplier > 1.1 ? 'improving' : reachMultiplier < 0.9 ? 'declining' : 'stable',
            engagement_multiplier: Math.max(0.5, Math.min(2.0, engMultiplier)),
            reach_multiplier: Math.max(0.5, Math.min(2.0, reachMultiplier))
        };
    }

    getPredictionRecommendation(predictedEngagement, confidence) {
        if (confidence === 'low') return 'Prediction based on limited data - treat as rough estimate';
        if (predictedEngagement > 200) return 'High engagement predicted - good candidate for boosting';
        if (predictedEngagement > 100) return 'Solid engagement expected';
        if (predictedEngagement > 50) return 'Moderate engagement - consider optimizing hook or CTA';
        return 'Low engagement predicted - review content strategy before posting';
    }

    // ══════════════════════════════════════════════════════════
    // ACTION — Compare Periods
    // ══════════════════════════════════════════════════════════
    async comparePeriods(data) {
        const { customerId, current_days = 30, previous_days = 30, offset_days = 0 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const currentEnd = new Date();
        currentEnd.setDate(currentEnd.getDate() - offset_days);
        const currentStart = new Date(currentEnd);
        currentStart.setDate(currentStart.getDate() - current_days);

        const previousEnd = new Date(currentStart);
        previousEnd.setDate(previousEnd.getDate() - 1);
        const previousStart = new Date(previousEnd);
        previousStart.setDate(previousStart.getDate() - previous_days);

        const [currentData, previousData] = await Promise.all([
            this.gatherAnalyticsDataForRange(customerId, currentStart.toISOString().split('T')[0], currentEnd.toISOString().split('T')[0]),
            this.gatherAnalyticsDataForRange(customerId, previousStart.toISOString().split('T')[0], previousEnd.toISOString().split('T')[0])
        ]);

        const comparison = this.comparePeriodData(currentData, previousData, 'current', 'previous');

        return {
            success: true,
            message: 'Period comparison complete',
            current_period: { start: currentStart.toISOString().split('T')[0], end: currentEnd.toISOString().split('T')[0], days: current_days },
            previous_period: { start: previousStart.toISOString().split('T')[0], end: previousEnd.toISOString().split('T')[0], days: previous_days },
            comparison
        };
    }

    async gatherAnalyticsDataForRange(customerId, start, end) {
        try {
            // Get business info
            const memoryResponse = await withRetry(() => dynamodb.send(new GetItemCommand({
                TableName: CONFIG.MEMORY_TABLE,
                Key: { primaryKey: { S: customerId } }
            })));
    
            const businessInfo = memoryResponse.Item 
                ? JSON.parse(memoryResponse.Item.businessInfo?.S || '{}') 
                : {};
    
            // Get content items from content table
            const contentResponse = await withRetry(() => dynamodb.send(new QueryCommand({
                TableName: CONFIG.CONTENT_TABLE,
                KeyConditionExpression: 'customerId = :cid AND createdAt BETWEEN :start AND :end',
                ExpressionAttributeValues: {
                    ':cid': { S: customerId },
                    ':start': { S: start },
                    ':end': { S: end }
                },
                ScanIndexForward: false
            })));
    
            const contentItems = (contentResponse.Items || []).map(item => {
                const parsed = parseDynamoItem(item);
                return {
                    ...parsed,
                    contentId: parsed.contentId,
                    postedAt: parsed.createdAt,
                    engagement: parsed.engagement || 0,
                    reach: parsed.reach || 0,
                    likes: parsed.likes || 0,
                    comments: parsed.comments || 0,
                    shares: parsed.shares || 0,
                    hashtags: parsed.hashtags ? (Array.isArray(parsed.hashtags) ? parsed.hashtags : JSON.parse(parsed.hashtags)) : [],
                    type: parsed.type || 'static',
                    theme: parsed.theme || 'General'
                };
            }).filter(item => item.status === 'posted');
    
            // Get performance data from memory agent
            const performanceResult = await invokeAgent(CONFIG.MEMORY_AGENT, {
                action: 'get_insights',
                data: { customerId, include_raw: true }
            });
    
            const rawPosts = performanceResult?.value?.raw_short_term || [];
            const periodPosts = rawPosts.filter(p => p.postedAt >= start && p.postedAt <= end);
    
            return {
                business_context: businessInfo,
                posts: [...contentItems, ...periodPosts],
                content_items: contentItems,
                period: { start, end }
            };
        } catch (err) {
            console.warn('Failed to gather range data:', err.message);
            return { business_context: {}, posts: [], content_items: [], period: { start, end } };
        }
    }

    comparePeriodData(current, previous, currentLabel, previousLabel) {
        const currPosts = current.posts;
        const prevPosts = previous.posts;

        const currEng = currPosts.reduce((s, p) => s + (p.engagement || 0), 0);
        const prevEng = prevPosts.reduce((s, p) => s + (p.engagement || 0), 0);
        const currReach = currPosts.reduce((s, p) => s + (p.reach || 0), 0);
        const prevReach = prevPosts.reduce((s, p) => s + (p.reach || 0), 0);

        const currAvgEng = currPosts.length > 0 ? currEng / currPosts.length : 0;
        const prevAvgEng = prevPosts.length > 0 ? prevEng / prevPosts.length : 0;
        const currAvgReach = currPosts.length > 0 ? currReach / currPosts.length : 0;
        const prevAvgReach = prevPosts.length > 0 ? prevReach / prevPosts.length : 0;
        const currEngRate = currReach > 0 ? (currEng / currReach) * 100 : 0;
        const prevEngRate = prevReach > 0 ? (prevEng / prevReach) * 100 : 0;

        return {
            volume: {
                [currentLabel]: { posts: currPosts.length, total_engagement: currEng, total_reach: currReach },
                [previousLabel]: { posts: prevPosts.length, total_engagement: prevEng, total_reach: prevReach },
                change_pct: {
                    posts: prevPosts.length > 0 ? Math.round(((currPosts.length - prevPosts.length) / prevPosts.length) * 100) : 0,
                    engagement: prevEng > 0 ? Math.round(((currEng - prevEng) / prevEng) * 100) : 0,
                    reach: prevReach > 0 ? Math.round(((currReach - prevReach) / prevReach) * 100) : 0
                }
            },
            averages: {
                [currentLabel]: { avg_engagement: Math.round(currAvgEng), avg_reach: Math.round(currAvgReach), engagement_rate: Math.round(currEngRate * 100) / 100 },
                [previousLabel]: { avg_engagement: Math.round(prevAvgEng), avg_reach: Math.round(prevAvgReach), engagement_rate: Math.round(prevEngRate * 100) / 100 },
                change_pct: {
                    avg_engagement: prevAvgEng > 0 ? Math.round(((currAvgEng - prevAvgEng) / prevAvgEng) * 100) : 0,
                    avg_reach: prevAvgReach > 0 ? Math.round(((currAvgReach - prevAvgReach) / prevAvgReach) * 100) : 0,
                    engagement_rate: prevEngRate > 0 ? Math.round(((currEngRate - prevEngRate) / prevEngRate) * 100) : 0
                }
            },
            content_mix: {
                [currentLabel]: this.getFormatPerformance(currPosts),
                [previousLabel]: this.getFormatPerformance(prevPosts)
            },
            top_themes: {
                [currentLabel]: this.getThemePerformance(currPosts).slice(0, 5),
                [previousLabel]: this.getThemePerformance(prevPosts).slice(0, 5)
            },
            best_performing: {
                [currentLabel]: this.getTopPerformers(currPosts, 3),
                [previousLabel]: this.getTopPerformers(prevPosts, 3)
            },
            insights: this.generateComparisonInsights(currPosts, prevPosts, currentLabel, previousLabel)
        };
    }

    generateComparisonInsights(currPosts, prevPosts, currentLabel, previousLabel) {
        const insights = [];
        
        if (currPosts.length === 0 && prevPosts.length === 0) {
            return ['No data in either period'];
        }
        if (currPosts.length === 0) {
            return ['No posts in current period - publishing stopped'];
        }
        if (prevPosts.length === 0) {
            return ['First period with data - establish baseline'];
        }

        const currEng = currPosts.reduce((s, p) => s + (p.engagement || 0), 0) / currPosts.length;
        const prevEng = prevPosts.reduce((s, p) => s + (p.engagement || 0), 0) / prevPosts.length;
        const engChange = ((currEng - prevEng) / prevEng) * 100;

        if (engChange > 20) insights.push(`📈 Engagement improved ${Math.round(engChange)}% vs previous period`);
        else if (engChange < -20) insights.push(`📉 Engagement dropped ${Math.round(Math.abs(engChange))}% vs previous period`);
        else insights.push(`➡️ Engagement stable (${engChange > 0 ? '+' : ''}${Math.round(engChange)}%)`);

        const currFreq = currPosts.length / Math.max(1, (new Date(current.period.end) - new Date(current.period.start)) / (1000 * 60 * 60 * 24) / 7);
        const prevFreq = prevPosts.length / Math.max(1, (new Date(previous.period.end) - new Date(previous.period.start)) / (1000 * 60 * 60 * 24) / 7);
        
        if (currFreq > prevFreq * 1.2) insights.push(`📝 Posting frequency increased (${currFreq.toFixed(1)} vs ${prevFreq.toFixed(1)} posts/week)`);
        else if (currFreq < prevFreq * 0.8) insights.push(`📝 Posting frequency decreased (${currFreq.toFixed(1)} vs ${prevFreq.toFixed(1)} posts/week)`);

        const currFormats = this.getFormatPerformance(currPosts);
        const prevFormats = this.getFormatPerformance(prevPosts);
        if (currFormats.length && prevFormats.length) {
            const currTop = currFormats[0].format;
            const prevTop = prevFormats[0].format;
            if (currTop !== prevTop) insights.push(`🔄 Top format shifted from ${prevTop} to ${currTop}`);
        }

        return insights;
    }

    // ══════════════════════════════════════════════════════════
    // ACTION — Get Insights Summary
    // ══════════════════════════════════════════════════════════
    async getInsightsSummary(data) {
        const { customerId, lookback_days = 30 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const posts = analyticsData.raw_posts;

        if (posts.length === 0) {
            return { success: true, message: 'No data for insights', summary: this.getEmptySummary() };
        }

        const dashboard = await this.getPerformanceDashboard({ customerId, lookback_days });
        const audience = await this.analyzeAudience({ customerId, lookback_days });
        const anomalies = await this.detectAnomalies({ customerId, lookback_days });

        return {
            success: true,
            message: 'Insights summary generated',
            period: analyticsData.period,
            health_score: this.calculateHealthScore(dashboard, audience, anomalies),
            key_highlights: this.extractKeyHighlights(dashboard, audience, anomalies),
            critical_alerts: this.extractCriticalAlerts(dashboard, anomalies),
            opportunities: this.extractOpportunities(dashboard, audience),
            quick_wins: this.extractQuickWins(dashboard, audience),
            strategic_priorities: this.extractStrategicPriorities(dashboard, audience, analyticsData)
        };
    }

    getEmptySummary() {
        return {
            health_score: 0,
            key_highlights: ['No posts in period'],
            critical_alerts: ['Start posting to generate analytics'],
            opportunities: ['Begin consistent posting schedule'],
            quick_wins: ['Post first content piece'],
            strategic_priorities: ['Establish content baseline']
        };
    }

    calculateHealthScore(dashboard, audience, anomalies) {
        let score = 50;

        if (dashboard.overview.posts_per_week >= 5) score += 15;
        else if (dashboard.overview.posts_per_week >= 3) score += 10;
        else if (dashboard.overview.posts_per_week >= 1) score += 5;

        if (dashboard.overview.engagement_rate > 5) score += 15;
        else if (dashboard.overview.engagement_rate > 3) score += 10;
        else if (dashboard.overview.engagement_rate > 1) score += 5;

        if (dashboard.posting_consistency.score >= 70) score += 10;
        else if (dashboard.posting_consistency.score >= 40) score += 5;

        if (dashboard.quality_metrics.avg_critic_score >= 80) score += 10;
        else if (dashboard.quality_metrics.avg_critic_score >= 70) score += 5;

        if (anomalies.summary.critical > 0) score -= 10;
        if (anomalies.summary.warning > 3) score -= 5;

        if (audience.analysis.growth_indicators?.trend === 'growing') score += 10;
        else if (audience.analysis.growth_indicators?.trend === 'declining') score -= 10;

        return Math.max(0, Math.min(100, score));
    }

    extractKeyHighlights(dashboard, audience, anomalies) {
        const highlights = [];
        
        if (dashboard.overview.total_posts > 0) {
            highlights.push(`${dashboard.overview.total_posts} posts published (${dashboard.overview.posts_per_week}/week)`);
        }
        if (dashboard.overview.engagement_rate > 0) {
            highlights.push(`${dashboard.overview.engagement_rate}% avg engagement rate`);
        }
        if (dashboard.content_breakdown.by_format.length > 0) {
            const topFormat = dashboard.content_breakdown.by_format[0];
            highlights.push(`Top format: ${topFormat.format} (${topFormat.avg_engagement} avg engagement)`);
        }
        if (dashboard.content_breakdown.by_theme.length > 0) {
            const topTheme = dashboard.content_breakdown.by_theme[0];
            highlights.push(`Top theme: ${topTheme.theme} (${topTheme.avg_engagement} avg engagement)`);
        }
        if (audience.analysis.growth_indicators?.trend === 'growing') {
            highlights.push(`📈 Engagement growing ${audience.analysis.growth_indicators.engagement_growth_pct}%`);
        }
        if (anomalies.summary.critical === 0 && anomalies.summary.warning === 0) {
            highlights.push('✅ No critical anomalies detected');
        }

        return highlights.slice(0, 6);
    }

    extractCriticalAlerts(dashboard, anomalies) {
        const alerts = [];
        
        if (anomalies.summary.critical > 0) {
            alerts.push(`${anomalies.summary.critical} critical anomalies detected`);
        }
        if (dashboard.overview.posts_per_week < 2) {
            alerts.push('Posting frequency critically low (<2/week)');
        }
        if (dashboard.overview.engagement_rate < 1) {
            alerts.push('Engagement rate below 1% - content not resonating');
        }
        if (dashboard.quality_metrics.avg_critic_score < 60) {
            alerts.push('Content quality scores below threshold');
        }
        if (dashboard.posting_consistency.score < 30) {
            alerts.push('Highly inconsistent posting schedule');
        }
        if (anomalies.anomalies.some(a => a.metric === 'frequency' && a.type === 'gap' && a.severity === 'critical')) {
            alerts.push('Extended posting gap detected (>1 week without posts)');
        }

        return alerts;
    }

    extractOpportunities(dashboard, audience) {
        const opps = [];
        
        if (dashboard.content_breakdown.by_format.length > 1) {
            const bestFormat = dashboard.content_breakdown.by_format[0];
            const worstFormat = dashboard.content_breakdown.by_format[dashboard.content_breakdown.by_format.length - 1];
            if (bestFormat.avg_engagement > worstFormat.avg_engagement * 2) {
                opps.push(`Shift more resources to ${bestFormat.format} (${bestFormat.avg_engagement} vs ${worstFormat.avg_engagement} engagement)`);
            }
        }

        if (audience.analysis.optimal_posting_schedule.length > 0) {
            const topSlot = audience.analysis.optimal_posting_schedule[0];
            opps.push(`Post at ${topSlot.day} ${topSlot.hour} for maximum engagement`);
        }

        if (dashboard.content_breakdown.hashtag_performance.length > 0) {
            const topTag = dashboard.content_breakdown.hashtag_performance[0];
            opps.push(`Leverage #${topTag.hashtag.replace('#', '')} (${topTag.avg_engagement} avg engagement)`);
        }

        if (audience.analysis.growth_indicators?.trend === 'growing') {
            opps.push('Momentum building - increase content velocity to capitalize');
        }

        return opps.slice(0, 5);
    }

    extractQuickWins(dashboard, audience) {
        const wins = [];
        
        if (dashboard.quality_metrics.pass_rate < 80) {
            wins.push('Run content through Critic Agent before posting to improve quality scores');
        }
        if (dashboard.content_breakdown.hashtag_performance.length < 10) {
            wins.push('Add 3-5 relevant hashtags to every post');
        }
        if (dashboard.overview.posts_per_week < 5) {
            wins.push('Add 1-2 more posts per week to improve algorithm favorability');
        }
        if (audience.analysis.activity_patterns.most_active_hours.length > 0) {
            const hour = audience.analysis.activity_patterns.most_active_hours[0];
            wins.push(`Shift posting to ${hour}:00 for immediate reach boost`);
        }
        if (dashboard.content_breakdown.by_theme.length > 0) {
            const topTheme = dashboard.content_breakdown.by_theme[0];
            wins.push(`Create one more "${topTheme.theme}" post this week`);
        }

        return wins.slice(0, 5);
    }

    extractStrategicPriorities(dashboard, audience, analyticsData) {
        const priorities = [];
        
        if (dashboard.overview.posts_per_week < 3) {
            priorities.push({ priority: 1, focus: 'Consistency', action: 'Establish 3+ posts/week baseline', timeline: '2 weeks' });
        }
        
        if (dashboard.quality_metrics.avg_critic_score < 75) {
            priorities.push({ priority: 2, focus: 'Quality', action: 'Implement mandatory Critic review for all content', timeline: '1 week' });
        }
        
        if (dashboard.content_breakdown.by_format.length > 0) {
            const topFormat = dashboard.content_breakdown.by_format[0];
            if (topFormat.format !== 'reels' && dashboard.overview.posts_per_week >= 3) {
                priorities.push({ priority: 3, focus: 'Format', action: 'Introduce Reels to content mix (algorithm priority)', timeline: '2 weeks' });
            }
        }
        
        if (audience.analysis.growth_indicators?.trend === 'stable' && dashboard.overview.posts_per_week >= 3) {
            priorities.push({ priority: 4, focus: 'Growth', action: 'Launch UGC campaign or contest to boost engagement', timeline: '1 month' });
        }

        return priorities;
    }

    // ══════════════════════════════════════════════════════════
    // ACTION — Export Data
    // ══════════════════════════════════════════════════════════
    async exportData(data) {
        const { customerId, lookback_days = 90, format = 'json', include_raw = true } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days, true);
        const posts = analyticsData.raw_posts;

        const exportData = {
            metadata: {
                customer_id: customerId,
                business_name: analyticsData.business_context.name,
                export_date: new Date().toISOString(),
                period: analyticsData.period,
                total_posts: posts.length
            },
            summary: {
                total_engagement: posts.reduce((s, p) => s + (p.engagement || 0), 0),
                total_reach: posts.reduce((s, p) => s + (p.reach || 0), 0),
                avg_engagement: posts.length > 0 ? Math.round(posts.reduce((s, p) => s + (p.engagement || 0), 0) / posts.length) : 0,
                avg_reach: posts.length > 0 ? Math.round(posts.reduce((s, p) => s + (p.reach || 0), 0) / posts.length) : 0
            }
        };

        if (include_raw) {
            exportData.posts = posts.map(p => ({
                content_id: p.contentId,
                theme: p.theme,
                format: p.type,
                caption: p.caption,
                hashtags: p.hashtags,
                engagement: p.engagement || 0,
                reach: p.reach || 0,
                likes: p.likes || 0,
                comments: p.comments || 0,
                shares: p.shares || 0,
                posted_at: p.postedAt,
                engagement_rate: p.reach > 0 ? Math.round((p.engagement / p.reach) * 10000) / 100 : 0
            }));
        }

        if (format === 'csv' && include_raw) {
            const headers = ['content_id', 'theme', 'format', 'engagement', 'reach', 'likes', 'comments', 'shares', 'engagement_rate', 'hashtags', 'posted_at'];
            const rows = exportData.posts.map(p => 
                headers.map(h => {
                    const val = p[h];
                    return typeof val === 'string' && val.includes(',') ? `"${val}"` : val;
                }).join(',')
            );
            return {
                success: true,
                message: 'Data exported as CSV',
                format: 'csv',
                data: [headers.join(','), ...rows].join('\n')
            };
        }

        return {
            success: true,
            message: 'Data exported',
            format,
            data: exportData
        };
    }

    // ═════════════════════════════════════════════════════════
    // ACTION — Get Content Lifecycle
    // ═════════════════════════════════════════════════════════
    async getContentLifecycle(data) {
        const { customerId, lookback_days = 90 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const lifecycle = this.analyzeContentLifecycle(analyticsData.raw_posts);

        return {
            success: true,
            message: 'Content lifecycle analysis complete',
            lifecycle,
            period: analyticsData.period
        };
    }

    // ═════════════════════════════════════════════════════════
    // ACTION — Get Hashtag Analytics
    // ════════════════════════════════════════════════════════
    async getHashtagAnalytics(data) {
        const { customerId, lookback_days = 60, top_n = 20 } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const analyticsData = await this.gatherAnalyticsData(customerId, lookback_days);
        const hashtagPerformance = this.getHashtagPerformance(analyticsData.raw_posts);

        // Get hashtag trends over time
        const hashtagTrends = this.getHashtagTrends(analyticsData.raw_posts);

        return {
            success: true,
            message: 'Hashtag analytics complete',
            period: analyticsData.period,
            top_hashtags: hashtagPerformance.slice(0, top_n),
            hashtag_trends: hashtagTrends,
            recommendations: this.generateHashtagRecommendations(hashtagPerformance)
        };
    }

    getHashtagTrends(posts) {
        const hashtagByWeek = {};
        for (const post of posts) {
            if (!post.hashtags || !post.postedAt) continue;
            const weekStart = new Date(post.postedAt);
            weekStart.setDate(weekStart.getDate() - weekStart.getDay());
            const weekKey = weekStart.toISOString().split('T')[0];
            
            const tags = Array.isArray(post.hashtags) ? post.hashtags : (typeof post.hashtags === 'string' ? JSON.parse(post.hashtags) : []);
            for (const tag of tags) {
                const clean = tag.replace('#', '').toLowerCase();
                if (!hashtagByWeek[clean]) hashtagByWeek[clean] = {};
                if (!hashtagByWeek[clean][weekKey]) hashtagByWeek[clean][weekKey] = { count: 0, totalEngagement: 0 };
                hashtagByWeek[clean][weekKey].count++;
                hashtagByWeek[clean][weekKey].totalEngagement += post.engagement || 0;
            }
        }

        return Object.entries(hashtagByWeek)
            .map(([tag, weeks]) => {
                const weeklyData = Object.entries(weeks)
                    .sort((a, b) => a[0].localeCompare(b[0]))
                    .map(([week, data]) => ({
                        week,
                        count: data.count,
                        avg_engagement: Math.round(data.totalEngagement / data.count)
                    }));
                return { hashtag: `#${tag}`, weekly_data: weeklyData };
            })
            .filter(h => h.weekly_data.length >= 2)
            .slice(0, 15);
    }

    generateHashtagRecommendations(hashtagPerformance) {
        const recs = [];
        const topTags = hashtagPerformance.slice(0, 5);
        
        if (topTags.length > 0) {
            recs.push(`Use top performing hashtags: ${topTags.map(t => t.hashtag).join(', ')}`);
        }
        
        const lowCompetition = hashtagPerformance.filter(t => t.count >= 2 && t.avg_engagement > 0 && t.count < 5);
        if (lowCompetition.length > 0) {
            recs.push(`Test niche hashtags with high engagement: ${lowCompetition.slice(0, 3).map(t => t.hashtag).join(', ')}`);
        }

        return recs;
    }

    // ═════════════════════════════════════════════════════════
    // MEMORY — Store Report
    // ═════════════════════════════════════════════════════════
    async storeReport(customerId, report) {
        const item = toDynamoItem({
            customerId,
            timestamp: new Date().toISOString(),
            report: JSON.stringify(report),
            report_type: report.report_type || 'comprehensive',
            period_days: report.lookback_days || 30,
            ttl: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60
        });

        await withRetry(() => dynamodb.send(new PutItemCommand({
            TableName: CONFIG.ANALYTICS_TABLE,
            Item: item
        })));

        console.log(`📊 Report stored for ${customerId}: ${report.report_type}`);
    }

    // ═════════════════════════════════════════════════════════
    // HEALTH CHECK
    // ════════════════════════════════════════════════════════
    async healthCheck() {
        const checks = {
            dynamodb: false,
            bedrock: false,
            memory_agent: false,
            strategist_agent: false,
            critic_agent: false,
            researcher_agent: false,
            tables: {},
            cache_stats: {
                analytics_cache: this.cache.size,
                report_cache: this.reportCache.size,
                insight_cache: this.insightCache.size
            }
        };

        try {
            for (const table of [CONFIG.ANALYTICS_TABLE, CONFIG.MEMORY_TABLE, CONFIG.PERFORMANCE_TABLE, CONFIG.CONTENT_TABLE, CONFIG.STRATEGY_TABLE, CONFIG.CRITIC_TABLE, CONFIG.RESEARCH_TABLE]) {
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

            const agents = [
                { name: 'memory_agent', fn: CONFIG.MEMORY_AGENT },
                { name: 'strategist_agent', fn: CONFIG.STRATEGIST_AGENT },
                { name: 'critic_agent', fn: CONFIG.CRITIC_AGENT },
                { name: 'researcher_agent', fn: CONFIG.RESEARCHER_AGENT }
            ];

            for (const agent of agents) {
                const result = await invokeAgent(agent.fn, { action: 'health_check' });
                checks[agent.name] = result?.success || false;
            }

        } catch (err) {
            console.warn('Health check partial failure:', err.message);
        }

        const healthy = checks.dynamodb && checks.bedrock && checks.memory_agent;

        return {
            success: true,
            message: healthy ? 'All analytics systems operational' : 'Some analytics systems degraded',
            status: healthy ? 'healthy' : 'degraded',
            checks,
            version: this.version,
            config: {
                analytics_table: CONFIG.ANALYTICS_TABLE,
                min_posts_for_analysis: CONFIG.MIN_POSTS_FOR_ANALYSIS,
                default_lookback_days: CONFIG.DEFAULT_LOOKBACK_DAYS,
                anomaly_threshold: CONFIG.ANOMALY_THRESHOLD,
                prediction_confidence_days: CONFIG.PREDICTION_CONFIDENCE_DAYS
            }
        };
    }
}

// ── HANDLER ────────────────────────────────────────────────────
const analyticsAgent = new AnalyticsAgent();

exports.handler = async (event) => {
    console.log('📊 Analytics Agent Lambda invoked:', JSON.stringify(event, null, 2));

    try {
        const isApiGateway = Boolean(event.httpMethod || (event.requestContext?.http));

        let payload = event;
        if (event.body) {
            payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
        }

        const result = await analyticsAgent.handle(payload);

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
