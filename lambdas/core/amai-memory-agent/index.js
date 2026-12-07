const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { 
    DynamoDBClient, 
    PutItemCommand, 
    QueryCommand, 
    ScanCommand, 
    UpdateItemCommand, 
    GetItemCommand, 
    BatchWriteItemCommand 
} = require("@aws-sdk/client-dynamodb");

const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });
const dynamodb = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });

const CONFIG = {
    PERFORMANCE_TABLE: process.env.PERFORMANCE_TABLE || "amai-performance",
    INSIGHTS_TABLE: process.env.INSIGHTS_TABLE || "amai-insights",
    MEMORY_TABLE: process.env.MEMORY_TABLE || "amai-memory",
    BEDROCK_MODEL: process.env.BEDROCK_MODEL || "amazon.nova-micro-v1:0",
    SHORT_TERM_DAYS: parseInt(process.env.SHORT_TERM_DAYS || "30", 10),
    MIN_POSTS_FOR_INSIGHTS: parseInt(process.env.MIN_POSTS_FOR_INSIGHTS || "5", 10),
    MAX_HISTORY_ITEMS: parseInt(process.env.MAX_HISTORY_ITEMS || "500", 10),
    CACHE_TTL_MS: parseInt(process.env.CACHE_TTL_MS || "300000", 10), // 5 minutes
    TIMEZONE_OFFSET_HOURS: parseFloat(process.env.TIMEZONE_OFFSET_HOURS || "5.5"), // IST (UTC+5:30) by default
};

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

const parseDynamoItem = (item) => {
    if (!item) return null;
    const result = {};
    for (const [key, value] of Object.entries(item)) {
        const type = Object.keys(value)[0];
        result[key] = value[type];
    }
    return result;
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

class MemoryAgent {
    constructor() {
        this.name = "MemoryAgent";
        this.version = "2.0.0";
        this.state = {
            customerId: null,
            shortTermMemory: [],
            longTermMemory: [],
            insights: null,
            lastUpdated: null,
            loadedAt: null
        };
        this.cache = new Map();
    }

    async handle(event) {
        const startTime = Date.now();
        console.log(`🧠 ${this.name} v${this.version} invoked:`, JSON.stringify(event, null, 2));

        const { action, data, context } = event;

        if (!action) {
            return this.errorResponse('Action is required', 400);
        }

        const customerId = data?.customerId || context?.customerId;
        if (customerId) {
            await this.loadState(customerId);
        }

        let result;
        try {
            switch (action) {
                case 'record_performance':
                    result = await this.recordPerformance(data);
                    break;
                case 'get_best_practices':
                    result = await this.getBestPractices(data);
                    break;
                case 'get_insights':
                    result = await this.getInsights(data);
                    break;
                case 'analyze_and_learn':
                    result = await this.analyzeAndLearn(data);
                    break;
                case 'reflect':
                    result = await this.reflect(data);
                    break;
                case 'get_trending':
                    result = await this.getTrending(data);
                    break;
                case 'get_recommendations':
                    result = await this.getRecommendations(data);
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

    async loadState(customerId, forceRefresh = false) {
        if (!customerId) return;
        
        const cacheKey = `state_${customerId}`;
        const cached = this.cache.get(cacheKey);
        if (cached && !forceRefresh && (Date.now() - cached.loadedAt) < CONFIG.CACHE_TTL_MS) {
            this.state = cached.state;
            console.log(`🧠 Using cached state for ${customerId}`);
            return;
        }
        
        this.state.customerId = customerId;
        this.state.loadedAt = Date.now();
        
        try {
            const [memoryResponse, insightsResponse] = await Promise.all([
                this.safeGetItem(CONFIG.MEMORY_TABLE, { primaryKey: { S: `memory_${customerId}` } }),
                this.safeGetItem(CONFIG.INSIGHTS_TABLE, { customerId: { S: customerId } })
            ]);
            
            if (memoryResponse.Item) {
                this.state.longTermMemory = JSON.parse(memoryResponse.Item.memory?.S || '[]');
                this.state.insights = JSON.parse(memoryResponse.Item.insights?.S || 'null');
                this.state.lastUpdated = memoryResponse.Item.updatedAt?.S;
            }
            
            if (insightsResponse.Item) {
                this.state.insights = { ...this.state.insights, ...JSON.parse(insightsResponse.Item.insights?.S || '{}') };
            }
            
            await this.loadShortTermMemory(customerId);
            
            this.cache.set(cacheKey, { state: { ...this.state }, loadedAt: Date.now() });
            
            console.log(`🧠 Memory loaded: ${this.state.shortTermMemory.length} short-term, ${this.state.longTermMemory.length} long-term posts`);
        } catch (err) {
            console.warn('Could not load memory state:', err.message);
            this.state.shortTermMemory = [];
            this.state.longTermMemory = [];
            this.state.insights = null;
        }
    }

    async loadShortTermMemory(customerId) {
        try {
            const cutoff = new Date(Date.now() - CONFIG.SHORT_TERM_DAYS * 24 * 60 * 60 * 1000).toISOString();
            const response = await this.safeQuery(CONFIG.PERFORMANCE_TABLE, {
                KeyConditionExpression: 'customerId = :cid AND postedAt >= :cutoff',
                ExpressionAttributeValues: {
                    ':cid': { S: customerId },
                    ':cutoff': { S: cutoff }
                },
                ScanIndexForward: false,
                Limit: 100
            });
            
            this.state.shortTermMemory = (response.Items || []).map(item => {
                const parsed = parseDynamoItem(item);
                return {
                    contentId: parsed.contentId,
                    type: parsed.type,
                    theme: parsed.theme,
                    caption: parsed.caption,
                    hashtags: parsed.hashtags ? JSON.parse(parsed.hashtags) : [],
                    engagement: parseInt(parsed.engagement || '0', 10),
                    likes: parseInt(parsed.likes || '0', 10),
                    comments: parseInt(parsed.comments || '0', 10),
                    shares: parseInt(parsed.shares || '0', 10),
                    reach: parseInt(parsed.reach || '0', 10),
                    postedAt: parsed.postedAt
                };
            });
        } catch (err) {
            console.warn('Could not load short-term memory:', err.message);
            this.state.shortTermMemory = [];
        }
    }

    async safeGetItem(tableName, key) {
        return withRetry(() => dynamodb.send(new GetItemCommand({ TableName: tableName, Key: key })));
    }

    async safeQuery(tableName, params) {
        return withRetry(() => dynamodb.send(new QueryCommand({ TableName: tableName, ...params })));
    }

    async safePutItem(tableName, item) {
        return withRetry(() => dynamodb.send(new PutItemCommand({ TableName: tableName, Item: item })));
    }

    async safeUpdateItem(tableName, params) {
        return withRetry(() => dynamodb.send(new UpdateItemCommand({ TableName: tableName, ...params })));
    }

    async recordPerformance(data) {
        const { customerId, contentId, type, theme, caption, hashtags,
                engagement, likes, comments, shares, reach, postedAt, metadata } = data;
        
        if (!customerId || !contentId) {
            return this.errorResponse('customerId and contentId are required', 400);
        }
        
        const performance = {
            customerId,
            contentId,
            type: type || 'static',
            theme: theme || 'unknown',
            caption: caption || '',
            hashtags: hashtags || [],
            engagement: engagement || 0,
            likes: likes || 0,
            comments: comments || 0,
            shares: shares || 0,
            reach: reach || 0,
            postedAt: postedAt || new Date().toISOString(),
            metadata: metadata || {}
        };
        
        await this.storePerformance(performance);
        
        await this.loadState(customerId, true);
        await this.extractInsights(customerId);
        await this.updateLongTermMemory(customerId);
        
        this.cache.delete(`state_${customerId}`);
        
        console.log(`✅ Recorded performance for ${customerId}: ${contentId} (engagement: ${performance.engagement})`);
        
        return {
            success: true,
            message: 'Performance recorded and analyzed',
            performance
        };
    }

    async storePerformance(performance) {
        const ttl = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60; // 90 days
        const item = toDynamoItem({
            customerId: performance.customerId,
            postedAt: performance.postedAt,
            contentId: performance.contentId,
            type: performance.type,
            theme: performance.theme,
            caption: performance.caption.slice(0, 500),
            hashtags: JSON.stringify(performance.hashtags),
            engagement: performance.engagement,
            likes: performance.likes,
            comments: performance.comments,
            shares: performance.shares,
            reach: performance.reach,
            metadata: JSON.stringify(performance.metadata),
            ttl
        });

        await this.safePutItem(CONFIG.PERFORMANCE_TABLE, item);
    }

    async extractInsights(customerId) {
        const history = this.state.shortTermMemory;
        if (history.length < CONFIG.MIN_POSTS_FOR_INSIGHTS) {
            console.log(`Not enough data for insights (${history.length}/${CONFIG.MIN_POSTS_FOR_INSIGHTS} posts)`);
            return;
        }

        const insights = this.calculateInsights(history);
        await this.storeInsights(customerId, insights);
        const recommendations = await this.generateRecommendations(customerId, insights);

        this.state.insights = { ...insights, recommendations, generatedAt: new Date().toISOString() };
        console.log(`🧠 Insights generated for ${customerId}:`, {
            total_posts: insights.total_posts,
            avg_engagement: Math.round(insights.avg_engagement),
            best_theme: insights.best_themes?.[0]?.key,
            best_type: insights.best_types?.[0]?.key
        });
    }

    calculateInsights(history) {
        const stats = {
            typePerformance: {},
            themePerformance: {},
            dayPerformance: {},
            hourPerformance: {},
            hashtagPerformance: {},
            captionLengthPerformance: { short: { count: 0, total: 0 }, medium: { count: 0, total: 0 }, long: { count: 0, total: 0 } }
        };

        for (const post of history) {
            const engagement = post.engagement || 0;
            const type = post.type || 'static';
            const theme = post.theme || 'unknown';

            if (!stats.typePerformance[type]) stats.typePerformance[type] = { count: 0, totalEngagement: 0, totalReach: 0 };
            stats.typePerformance[type].count++;
            stats.typePerformance[type].totalEngagement += engagement;
            stats.typePerformance[type].totalReach += post.reach || 0;

            if (!stats.themePerformance[theme]) stats.themePerformance[theme] = { count: 0, totalEngagement: 0, totalReach: 0 };
            stats.themePerformance[theme].count++;
            stats.themePerformance[theme].totalEngagement += engagement;
            stats.themePerformance[theme].totalReach += post.reach || 0;

            if (post.postedAt) {
                const timestamp = new Date(post.postedAt).getTime();
                if (!isNaN(timestamp)) {
                    // Shift timestamp by target timezone offset (e.g. +5.5 hours for IST) and extract UTC day/hour
                    const localTime = new Date(timestamp + (CONFIG.TIMEZONE_OFFSET_HOURS * 60 * 60 * 1000));
                    const day = localTime.getUTCDay();
                    const hour = localTime.getUTCHours();

                    if (!stats.dayPerformance[day]) stats.dayPerformance[day] = { count: 0, totalEngagement: 0 };
                    stats.dayPerformance[day].count++;
                    stats.dayPerformance[day].totalEngagement += engagement;

                    if (!stats.hourPerformance[hour]) stats.hourPerformance[hour] = { count: 0, totalEngagement: 0 };
                    stats.hourPerformance[hour].count++;
                    stats.hourPerformance[hour].totalEngagement += engagement;
                }
            }

            if (post.hashtags?.length) {
                for (const tag of post.hashtags) {
                    const cleanTag = tag.replace('#', '').toLowerCase();
                    if (!stats.hashtagPerformance[cleanTag]) stats.hashtagPerformance[cleanTag] = { count: 0, totalEngagement: 0 };
                    stats.hashtagPerformance[cleanTag].count++;
                    stats.hashtagPerformance[cleanTag].totalEngagement += engagement;
                }
            }

            const captionLen = (post.caption || '').length;
            let lenCategory = 'medium';
            if (captionLen < 100) lenCategory = 'short';
            else if (captionLen > 300) lenCategory = 'long';
            stats.captionLengthPerformance[lenCategory].count++;
            stats.captionLengthPerformance[lenCategory].total += engagement;
        }

        const getAvg = (data, minCount = 1) => {
            return Object.entries(data)
                .filter(([, val]) => val.count >= minCount)
                .map(([key, val]) => ({
                    key,
                    avg: val.totalEngagement / val.count,
                    count: val.count,
                    avgReach: val.totalReach ? val.totalReach / val.count : 0,
                    engagementRate: val.totalReach ? (val.totalEngagement / val.totalReach) * 100 : 0
                }))
                .sort((a, b) => b.avg - a.avg);
        };

        const totalEngagement = history.reduce((sum, p) => sum + (p.engagement || 0), 0);
        const totalReach = history.reduce((sum, p) => sum + (p.reach || 0), 0);

        return {
            best_types: getAvg(stats.typePerformance),
            best_themes: getAvg(stats.themePerformance),
            best_days: getAvg(stats.dayPerformance),
            best_hours: getAvg(stats.hourPerformance),
            best_hashtags: getAvg(stats.hashtagPerformance, 2).slice(0, 10),
            caption_length: getAvg(stats.captionLengthPerformance),
            total_posts: history.length,
            total_engagement: totalEngagement,
            total_reach: totalReach,
            avg_engagement: totalEngagement / history.length,
            avg_reach: totalReach / history.length,
            overall_engagement_rate: totalReach > 0 ? (totalEngagement / totalReach) * 100 : 0,
            period_days: CONFIG.SHORT_TERM_DAYS
        };
    }

    async storeInsights(customerId, insights) {
        const item = toDynamoItem({
            customerId,
            updatedAt: new Date().toISOString(),
            insights: JSON.stringify(insights),
            ttl: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60 // 30 days
        });

        await this.safePutItem(CONFIG.INSIGHTS_TABLE, item);
    }

    async getBestPractices(data) {
        const { customerId } = data;
        await this.loadState(customerId);

        if (this.state.shortTermMemory.length === 0) {
            return {
                success: true,
                message: 'Not enough data yet. Keep posting!',
                recommendations: this.getDefaultRecommendations(),
                data: { total_posts: 0, status: 'insufficient_data' }
            };
        }

        const insights = this.calculateInsights(this.state.shortTermMemory);
        const recommendations = await this.generateRecommendations(customerId, insights);

        return {
            success: true,
            message: 'Best practices generated',
            data: {
                insights: this.sanitizeInsights(insights),
                recommendations,
                summary: {
                    total_posts: this.state.shortTermMemory.length,
                    total_engagement: insights.total_engagement,
                    avg_engagement: Math.round(insights.avg_engagement),
                    engagement_rate: Math.round(insights.overall_engagement_rate * 100) / 100,
                    top_theme: insights.best_themes[0]?.key,
                    top_type: insights.best_types[0]?.key,
                    best_hour: insights.best_hours[0]?.key,
                    best_day: insights.best_days[0]?.key
                }
            }
        };
    }

    sanitizeInsights(insights) {
        const { best_types, best_themes, best_days, best_hours, best_hashtags, caption_length, ...rest } = insights;
        return {
            ...rest,
            best_types: best_types?.slice(0, 5),
            best_themes: best_themes?.slice(0, 5),
            best_days: best_days?.slice(0, 3),
            best_hours: best_hours?.slice(0, 5),
            best_hashtags: best_hashtags?.slice(0, 10),
            caption_length
        };
    }

    getDefaultRecommendations() {
        return [
            'Post consistently 3-5 times per week to build audience expectation',
            'Experiment with Reels for higher reach and engagement',
            'Use 5-10 relevant local/industry hashtags per post',
            'Post during peak hours (typically 7-9 PM local time)',
            'Include clear calls-to-action in captions',
            'Share behind-the-scenes content to build authenticity',
            'Feature customer testimonials and user-generated content'
        ];
    }

    async reflect(data) {
        const { customerId, period_days = 30 } = data;
        await this.loadState(customerId);

        const history = this.state.shortTermMemory;
        if (history.length === 0) {
            return {
                success: true,
                message: 'Not enough data for reflection',
                reflection: 'Keep posting to gather data for reflection',
                data: { total_posts: 0 }
            };
        }

        const sortedByEngagement = [...history].sort((a, b) => (b.engagement || 0) - (a.engagement || 0));
        const bestPost = sortedByEngagement[0];
        const worstPost = sortedByEngagement[sortedByEngagement.length - 1];

        const insights = this.calculateInsights(history);
        const recommendations = await this.generateRecommendations(customerId, insights);

        const reflection = {
            period: `Last ${period_days} days`,
            total_posts: history.length,
            engagement_summary: {
                total: insights.total_engagement,
                average: Math.round(insights.avg_engagement),
                median: this.calculateMedian(history.map(p => p.engagement)),
                best: bestPost.engagement,
                worst: worstPost.engagement
            },
            best_post: {
                contentId: bestPost.contentId,
                theme: bestPost.theme,
                type: bestPost.type,
                engagement: bestPost.engagement,
                reach: bestPost.reach,
                postedAt: bestPost.postedAt,
                hashtags: bestPost.hashtags?.slice(0, 5)
            },
            worst_post: {
                contentId: worstPost.contentId,
                theme: worstPost.theme,
                type: worstPost.type,
                engagement: worstPost.engagement,
                reach: worstPost.reach,
                postedAt: worstPost.postedAt
            },
            key_learnings: [
                `${insights.best_types[0]?.key || 'Reels'} posts perform best (${Math.round(insights.best_types[0]?.avg || 0)} avg engagement)`,
                `${insights.best_themes[0]?.key || 'Customer Stories'} themes work best (${Math.round(insights.best_themes[0]?.avg || 0)} avg engagement)`,
                `Best posting time: ${insights.best_hours[0]?.key || '19'}:00 (${Math.round(insights.best_hours[0]?.avg || 0)} avg engagement)`,
                `Best day: ${this.dayName(insights.best_days[0]?.key)} (${Math.round(insights.best_days[0]?.avg || 0)} avg engagement)`,
                `Optimal caption length: ${insights.caption_length[0]?.key || 'medium'} (${Math.round(insights.caption_length[0]?.avg || 0)} avg engagement)`,
                `Overall engagement rate: ${Math.round(insights.overall_engagement_rate * 100) / 100}%`
            ],
            improvement_areas: recommendations.slice(0, 3),
            trending_hashtags: insights.best_hashtags?.slice(0, 5).map(h => h.key) || []
        };

        await this.storeReflection(customerId, reflection);

        return {
            success: true,
            message: 'Reflection complete',
            reflection
        };
    }

    calculateMedian(arr) {
        if (!arr.length) return 0;
        const sorted = [...arr].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }

    dayName(dayNum) {
        const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        return days[dayNum] || 'Unknown';
    }

    async storeReflection(customerId, reflection) {
        const item = toDynamoItem({
            primaryKey: `reflection_${customerId}`,
            timestamp: new Date().toISOString(),
            reflection: JSON.stringify(reflection),
            ttl: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60
        });

        await this.safePutItem(CONFIG.MEMORY_TABLE, item);
    }

    async generateRecommendations(customerId, insights) {
        try {
            const businessInfo = await this.getBusinessInfo(customerId);

            const prompt = `You are an expert social media strategist for a small business. Analyze this performance data and give 3-5 specific, actionable recommendations.

BUSINESS CONTEXT:
- Name: ${businessInfo?.business_name || 'Unknown'}
- Industry: ${businessInfo?.products || 'Unknown'}
- Location: ${businessInfo?.city || 'Unknown'}

PERFORMANCE DATA (Last ${insights.period_days} days):
- Total Posts: ${insights.total_posts}
- Average Engagement: ${Math.round(insights.avg_engagement)}
- Engagement Rate: ${Math.round(insights.overall_engagement_rate * 100) / 100}%
- Total Reach: ${insights.total_reach}

TOP PERFORMERS:
- Best Content Types: ${JSON.stringify(insights.best_types?.slice(0, 3))}
- Best Themes: ${JSON.stringify(insights.best_themes?.slice(0, 3))}
- Best Hours: ${JSON.stringify(insights.best_hours?.slice(0, 3))}
- Best Days: ${JSON.stringify(insights.best_days?.slice(0, 3))}
- Top Hashtags: ${JSON.stringify(insights.best_hashtags?.slice(0, 5))}
- Optimal Caption Length: ${JSON.stringify(insights.caption_length?.slice(0, 2))}

REQUIREMENTS:
1. Be specific to this business type and location
2. Reference actual data points from above
3. Include WHY each recommendation works
4. Make them actionable (what to do, when, how)
5. Prioritize by impact

Return ONLY a JSON array of strings:
["Specific recommendation 1 with reasoning", "Specific recommendation 2 with reasoning", ...]`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 500, temperature: 0.3 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());

            return Array.isArray(parsed) ? parsed : this.getDefaultRecommendations();
        } catch (err) {
            console.warn('Failed to generate AI recommendations:', err.message);
            return this.getDefaultRecommendations();
        }
    }

    async getBusinessInfo(customerId) {
        try {
            const response = await this.safeGetItem(CONFIG.MEMORY_TABLE, { primaryKey: { S: customerId } });
            if (!response.Item) return null;
            return JSON.parse(response.Item.businessInfo?.S || '{}');
        } catch (err) {
            return null;
        }
    }

    async updateLongTermMemory(customerId) {
        try {
            const response = await this.safeQuery(CONFIG.PERFORMANCE_TABLE, {
                KeyConditionExpression: 'customerId = :cid',
                ExpressionAttributeValues: { ':cid': { S: customerId } },
                ScanIndexForward: false,
                Limit: CONFIG.MAX_HISTORY_ITEMS
            });

            const allPosts = (response.Items || []).map(item => {
                const parsed = parseDynamoItem(item);
                return {
                    type: parsed.type,
                    theme: parsed.theme,
                    engagement: parseInt(parsed.engagement || '0', 10),
                    reach: parseInt(parsed.reach || '0', 10),
                    postedAt: parsed.postedAt
                };
            });

            const longTermInsights = this.calculateInsights(allPosts);

            const item = toDynamoItem({
                primaryKey: `memory_${customerId}`,
                updatedAt: new Date().toISOString(),
                memory: JSON.stringify(allPosts.slice(0, 100)),
                insights: JSON.stringify(longTermInsights),
                ttl: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60 // 1 year
            });

            await this.safePutItem(CONFIG.MEMORY_TABLE, item);
            console.log(`💾 Long-term memory updated for ${customerId} (${allPosts.length} posts)`);
        } catch (err) {
            console.warn('Failed to update long-term memory:', err.message);
        }
    }

    async getInsights(data) {
        const { customerId, include_raw = false } = data;
        await this.loadState(customerId);

        if (!this.state.insights) {
            return {
                success: true,
                message: 'No insights available yet. Keep posting!',
                insights: null,
                status: 'insufficient_data'
            };
        }

        return {
            success: true,
            message: 'Insights retrieved',
            insights: this.sanitizeInsights(this.state.insights),
            short_term_summary: {
                posts_analyzed: this.state.shortTermMemory.length,
                date_range: this.state.shortTermMemory.length > 0 ? {
                    from: this.state.shortTermMemory[this.state.shortTermMemory.length - 1]?.postedAt,
                    to: this.state.shortTermMemory[0]?.postedAt
                } : null
            },
            long_term_memory_count: this.state.longTermMemory.length,
            last_updated: this.state.lastUpdated,
            ...(include_raw && { raw_short_term: this.state.shortTermMemory.slice(0, 20) })
        };
    }

    async getTrending(data) {
        const { customerId, limit = 10 } = data;
        await this.loadState(customerId);

        const history = this.state.shortTermMemory;
        const themeStats = {};

        for (const post of history) {
            if (!post.theme) continue;
            if (!themeStats[post.theme]) {
                themeStats[post.theme] = { count: 0, totalEngagement: 0, totalReach: 0, lastUsed: null };
            }
            themeStats[post.theme].count++;
            themeStats[post.theme].totalEngagement += post.engagement || 0;
            themeStats[post.theme].totalReach += post.reach || 0;
            if (!themeStats[post.theme].lastUsed || post.postedAt > themeStats[post.theme].lastUsed) {
                themeStats[post.theme].lastUsed = post.postedAt;
            }
        }

        const trending = Object.entries(themeStats)
            .map(([theme, stats]) => ({
                theme,
                frequency: stats.count,
                avg_engagement: Math.round(stats.totalEngagement / stats.count),
                avg_reach: Math.round(stats.totalReach / stats.count),
                engagement_rate: stats.totalReach > 0 ? Math.round((stats.totalEngagement / stats.totalReach) * 10000) / 100 : 0,
                last_used: stats.lastUsed,
                momentum: this.calculateMomentum(stats, history)
            }))
            .sort((a, b) => b.momentum - a.momentum)
            .slice(0, limit);

        return {
            success: true,
            message: 'Trending topics identified',
            trending: trending.length > 0 ? trending : this.getDefaultTrending(),
            total_posts_analyzed: history.length
        };
    }

    calculateMomentum(stats, history) {
        const recentCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        const recentPosts = history.filter(p => p.postedAt >= recentCutoff);
        const recentThemePosts = recentPosts.filter(p => p.theme === stats.theme);

        if (recentThemePosts.length === 0) return 0;

        const recentAvg = recentThemePosts.reduce((sum, p) => sum + p.engagement, 0) / recentThemePosts.length;
        const overallAvg = stats.totalEngagement / stats.count;

        return recentAvg / (overallAvg || 1);
    }

    getDefaultTrending() {
        return [
            { theme: 'Behind the Scenes', frequency: 0, avg_engagement: 0, momentum: 1 },
            { theme: 'Customer Stories', frequency: 0, avg_engagement: 0, momentum: 1 },
            { theme: 'Product Spotlight', frequency: 0, avg_engagement: 0, momentum: 1 },
            { theme: 'Local Community', frequency: 0, avg_engagement: 0, momentum: 1 },
            { theme: 'Tips & Education', frequency: 0, avg_engagement: 0, momentum: 1 }
        ];
    }

    async getRecommendations(data) {
        const { customerId } = data;
        await this.loadState(customerId);

        if (this.state.shortTermMemory.length < CONFIG.MIN_POSTS_FOR_INSIGHTS) {
            return {
                success: true,
                message: 'Not enough data for personalized recommendations',
                recommendations: this.getDefaultRecommendations(),
                data: { total_posts: this.state.shortTermMemory.length, min_required: CONFIG.MIN_POSTS_FOR_INSIGHTS }
            };
        }

        const insights = this.calculateInsights(this.state.shortTermMemory);
        const recommendations = await this.generateRecommendations(customerId, insights);

        return {
            success: true,
            message: 'Personalized recommendations generated',
            recommendations,
            based_on: {
                posts_analyzed: insights.total_posts,
                period_days: insights.period_days,
                avg_engagement: Math.round(insights.avg_engagement)
            }
        };
    }

    async analyzeAndLearn(data) {
        const { customerId, contentId } = data;
        await this.loadState(customerId);

        const content = this.state.shortTermMemory.find(p => p.contentId === contentId);
        if (!content) {
            return this.errorResponse('Content not found in memory', 404);
        }

        const insights = this.calculateInsights(this.state.shortTermMemory);
        const avgEngagement = insights.avg_engagement || 0;
        const diff = content.engagement - avgEngagement;

        const reflection = {
            content_id: contentId,
            theme: content.theme,
            type: content.type,
            engagement: content.engagement,
            reach: content.reach,
            engagement_rate: content.reach > 0 ? Math.round((content.engagement / content.reach) * 10000) / 100 : 0,
            compared_to_average: Math.round(diff),
            compared_to_average_pct: avgEngagement > 0 ? Math.round((diff / avgEngagement) * 100) : 0,
            ranking: diff > 0 ? 'above_average' : diff < 0 ? 'below_average' : 'average',
            percentile: this.calculatePercentile(content.engagement, this.state.shortTermMemory.map(p => p.engagement))
        };

        const learnings = [];
        if (reflection.ranking === 'above_average') {
            learnings.push(`✅ ${content.theme} (${content.type}) performed ${Math.abs(reflection.compared_to_average_pct)}% above average (${content.engagement} engagement)`);
            learnings.push(`💡 Double down on ${content.theme} content with similar format`);
            if (content.hashtags?.length) {
                learnings.push(`🏷️ Effective hashtags: ${content.hashtags.slice(0, 5).join(', ')}`);
            }
        } else {
            learnings.push(`❌ ${content.theme} (${content.type}) performed ${Math.abs(reflection.compared_to_average_pct)}% below average (${content.engagement} engagement)`);
            learnings.push(`💡 Try different angle or format for ${content.theme} theme`);
            learnings.push(`🔄 Consider ${insights.best_themes[0]?.key || 'alternative theme'} instead`);
        }

        await this.storeLearning(customerId, {
            contentId,
            learnings,
            reflection,
            timestamp: new Date().toISOString()
        });

        return {
            success: true,
            message: 'Analysis complete',
            reflection,
            learnings,
            context: {
                avg_engagement: Math.round(avgEngagement),
                best_theme: insights.best_themes[0]?.key || 'unknown',
                best_type: insights.best_types[0]?.key || 'unknown',
                total_posts_analyzed: insights.total_posts
            }
        };
    }

    calculatePercentile(value, arr) {
        if (!arr.length) return 50;
        const sorted = [...arr].sort((a, b) => a - b);
        const count = sorted.filter(v => v <= value).length;
        return Math.round((count / sorted.length) * 100);
    }

    async storeLearning(customerId, learning) {
        const item = toDynamoItem({
            primaryKey: `learning_${customerId}`,
            timestamp: new Date().toISOString(),
            learning: JSON.stringify(learning),
            ttl: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60
        });

        await this.safePutItem(CONFIG.MEMORY_TABLE, item);
    }

    async healthCheck() {
        const checks = {
            dynamodb: false,
            bedrock: false,
            tables: {}
        };

        try {
            await dynamodb.send(new ScanCommand({ TableName: CONFIG.PERFORMANCE_TABLE, Limit: 1 }));
            checks.dynamodb = true;

            for (const table of [CONFIG.PERFORMANCE_TABLE, CONFIG.INSIGHTS_TABLE, CONFIG.MEMORY_TABLE]) {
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

        const allHealthy = checks.dynamodb && checks.bedrock && Object.values(checks.tables).every(v => v === 'healthy');

        return {
            success: true,
            message: allHealthy ? 'All systems operational' : 'Some systems degraded',
            status: allHealthy ? 'healthy' : 'degraded',
            checks,
            version: this.version,
            config: {
                performance_table: CONFIG.PERFORMANCE_TABLE,
                insights_table: CONFIG.INSIGHTS_TABLE,
                memory_table: CONFIG.MEMORY_TABLE,
                bedrock_model: CONFIG.BEDROCK_MODEL
            }
        };
    }
}

const memoryAgent = new MemoryAgent();

exports.handler = async (event) => {
    console.log('🧠 Memory Agent Lambda invoked:', JSON.stringify(event, null, 2));

    try {
        const isApiGateway = Boolean(event.httpMethod || (event.requestContext && event.requestContext.http));

        let payload = event;
        if (event.body) {
            payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
        }

        const result = await memoryAgent.handle(payload);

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