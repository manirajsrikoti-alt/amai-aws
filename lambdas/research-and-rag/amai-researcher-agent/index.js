const { DynamoDBClient, PutItemCommand, QueryCommand, GetItemCommand, ScanCommand } = require("@aws-sdk/client-dynamodb");
const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const https = require('https');

// ── CLIENTS ────────────────────────────────────────────────────
const dynamodb = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });

const CONFIG = {
    RESEARCH_TABLE: process.env.RESEARCH_TABLE || "amai-research",
    MEMORY_TABLE: process.env.MEMORY_TABLE || "amai-memory",
    PERFORMANCE_TABLE: process.env.PERFORMANCE_TABLE || "amai-performance",
    BEDROCK_MODEL: process.env.BEDROCK_MODEL || "amazon.nova-micro-v1:0",
    SERPER_API_KEY: process.env.SERPER_API_KEY || "",
    MAX_SEARCH_RESULTS: parseInt(process.env.MAX_SEARCH_RESULTS || "10", 10),
    MAX_CONCURRENT_SEARCHES: parseInt(process.env.MAX_CONCURRENT_SEARCHES || "3", 10),
    SEARCH_RATE_LIMIT_MS: parseInt(process.env.SEARCH_RATE_LIMIT_MS || "300", 10),
    CACHE_TTL_MS: parseInt(process.env.CACHE_TTL_MS || "86400000", 10), // 24 hours
    MAX_RESEARCH_AGE_DAYS: parseInt(process.env.MAX_RESEARCH_AGE_DAYS || "30", 10),
    DEFAULT_COUNTRY: process.env.DEFAULT_COUNTRY || "in",
    DEFAULT_LANGUAGE: process.env.DEFAULT_LANGUAGE || "en",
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

class SearchEngine {
    constructor() {
        this.requestQueue = [];
        this.processing = false;
    }

    async search(query, options = {}) {
        const { numResults = CONFIG.MAX_SEARCH_RESULTS, country = CONFIG.DEFAULT_COUNTRY, type = 'search' } = options;

        if (!CONFIG.SERPER_API_KEY) {
            console.warn('⚠️ SERPER_API_KEY not set, returning mock data');
            return this.getMockResults(query, type);
        }

        return new Promise((resolve, reject) => {
            const payload = JSON.stringify({
                q: query,
                num: numResults,
                gl: country,
                hl: CONFIG.DEFAULT_LANGUAGE,
                type
            });

            const req = https.request({
                hostname: 'google.serper.dev',
                path: '/search',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-API-KEY': CONFIG.SERPER_API_KEY,
                    'Content-Length': Buffer.byteLength(payload)
                }
            }, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        if (res.statusCode !== 200) {
                            console.warn(`Serper API status ${res.statusCode}. Falling back to mock results.`);
                            resolve(this.getMockResults(query, type));
                            return;
                        }
                        const parsed = JSON.parse(data);
                        resolve(this.normalizeResults(parsed, type));
                    } catch (err) {
                        console.warn(`Failed to parse Serper response (${err.message}). Falling back to mock results.`);
                        resolve(this.getMockResults(query, type));
                    }
                });
            });

            req.on('error', (err) => {
                console.warn(`Serper HTTP request error (${err.message}). Falling back to mock results.`);
                resolve(this.getMockResults(query, type));
            });
            
            req.write(payload);
            req.end();
        });
    }

    normalizeResults(raw, type) {
        switch (type) {
            case 'news':
                return {
                    data_source: 'serper',
                    organic: (raw.news || []).map(item => ({
                        title: item.title,
                        snippet: item.snippet,
                        link: item.link,
                        source: item.source,
                        date: item.date,
                        type: 'news'
                    })),
                    peopleAlsoAsk: [],
                    relatedSearches: []
                };
            case 'places':
                return {
                    data_source: 'serper',
                    organic: (raw.places || []).map(item => ({
                        title: item.title,
                        snippet: item.address,
                        link: item.website || item.googleMapsUrl,
                        rating: item.rating,
                        reviews: item.reviews,
                        type: 'place'
                    })),
                    peopleAlsoAsk: [],
                    relatedSearches: []
                };
            default:
                return {
                    data_source: 'serper',
                    organic: (raw.organic || []).map(item => ({
                        title: item.title,
                        snippet: item.snippet,
                        link: item.link,
                        position: item.position,
                        type: 'organic'
                    })),
                    peopleAlsoAsk: (raw.peopleAlsoAsk || []).map(item => ({
                        question: item.question,
                        snippet: item.snippet,
                        title: item.title,
                        link: item.link
                    })),
                    relatedSearches: (raw.relatedSearches || []).map(item => item.query),
                    searchInformation: raw.searchInformation
                };
        }
    }

    getMockResults(query, type) {
        return {
            data_source: 'mock',
            organic: [
                { title: `${query} - Industry Trends 2026 (Placeholder)`, snippet: `Sample placeholder trend data for ${query}...`, link: 'https://example.com/placeholder-1', type },
                { title: `${query} Competitor Analysis (Placeholder)`, snippet: `Sample competitor insight snippet for ${query}...`, link: 'https://example.com/placeholder-2', type },
                { title: `${query} Best Practices (Placeholder)`, snippet: `Sample strategic best practices for ${query}...`, link: 'https://example.com/placeholder-3', type },
            ],
            peopleAlsoAsk: [
                { question: `What is ${query}?`, snippet: `Sample mock answer for ${query}...` },
                { question: `How to use ${query} for business?`, snippet: `Sample mock guide for ${query}...` },
            ],
            relatedSearches: [`${query} tips`, `${query} strategy`, `${query} examples`]
        };
    }

    async searchMultiple(queries, options = {}) {
        const results = [];
        const concurrency = Math.min(CONFIG.MAX_CONCURRENT_SEARCHES, queries.length);
        
        for (let i = 0; i < queries.length; i += concurrency) {
            const batch = queries.slice(i, i + concurrency);
            const batchResults = await Promise.allSettled(
                batch.map(q => this.search(q, options))
            );
            
            batchResults.forEach((result, idx) => {
                if (result.status === 'fulfilled') {
                    results.push({ query: batch[idx], ...result.value });
                } else {
                    console.warn(`Search failed for "${batch[idx]}":`, result.reason.message);
                    results.push({ 
                        query: batch[idx], 
                        error: result.reason.message, 
                        data_source: 'mock',
                        organic: [], 
                        peopleAlsoAsk: [], 
                        relatedSearches: [] 
                    });
                }
            });

            if (i + concurrency < queries.length) {
                await sleep(CONFIG.SEARCH_RATE_LIMIT_MS);
            }
        }
        return results;
    }
}

class ResearcherAgent {
    constructor() {
        this.name = "ResearcherAgent";
        this.version = "2.1.0";
        this.searchEngine = new SearchEngine();
        this.cache = new Map();
        this.businessContextCache = new Map();
    }

    async handle(event) {
        const startTime = Date.now();
        console.log(`🔬 ${this.name} v${this.version} invoked:`, JSON.stringify(event, null, 2));

        const { action, data, context } = event;

        if (!action) {
            return this.errorResponse('Action is required', 400);
        }

        let result;
        try {
            switch (action) {
                case 'search_competitors':
                    result = await this.searchCompetitors(data);
                    break;
                case 'search_trends':
                    result = await this.searchTrends(data);
                    break;
                case 'analyze_market':
                    result = await this.analyzeMarket(data);
                    break;
                case 'get_competitor_insights':
                    result = await this.getCompetitorInsights(data);
                    break;
                case 'find_content_gaps':
                    result = await this.findContentGaps(data);
                    break;
                case 'get_content_ideas':
                    result = await this.getContentIdeas(data);
                    break;
                case 'analyze_hashtags':
                    result = await this.analyzeHashtags(data);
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

    async getBusinessContext(customerId) {
        const cacheKey = generateCacheKey('business', customerId);
        const cached = this.businessContextCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < CONFIG.CACHE_TTL_MS) {
            return cached.data;
        }

        try {
            const [memoryResponse, performanceResponse] = await Promise.all([
                withRetry(() => dynamodb.send(new GetItemCommand({
                    TableName: CONFIG.MEMORY_TABLE,
                    Key: { primaryKey: { S: customerId } }
                }))),
                withRetry(() => dynamodb.send(new QueryCommand({
                    TableName: CONFIG.PERFORMANCE_TABLE,
                    KeyConditionExpression: 'customerId = :cid',
                    ExpressionAttributeValues: { ':cid': { S: customerId } },
                    ScanIndexForward: false,
                    Limit: 50
                })))
            ]);

            const businessInfo = memoryResponse.Item ? JSON.parse(memoryResponse.Item.businessInfo?.S || '{}') : {};
            const performanceData = (performanceResponse.Items || []).map(parseDynamoItem);

            const context = {
                business_name: businessInfo.business_name || 'Unknown Business',
                industry: businessInfo.products || businessInfo.industry || 'General',
                city: businessInfo.city || 'Unknown',
                phone: businessInfo.phone || '',
                goals: businessInfo.goal || '',
                budget: businessInfo.budget || '',
                recent_posts: performanceData.slice(0, 10).map(p => ({
                    theme: p.theme,
                    type: p.type,
                    engagement: parseInt(p.engagement || '0', 10),
                    reach: parseInt(p.reach || '0', 10),
                    hashtags: p.hashtags ? JSON.parse(p.hashtags) : [],
                    postedAt: p.postedAt
                })),
                top_themes: this.getTopThemes(performanceData),
                top_hashtags: this.getTopHashtags(performanceData)
            };

            this.businessContextCache.set(cacheKey, { data: context, timestamp: Date.now() });
            return context;
        } catch (err) {
            console.warn('Failed to get business context:', err.message);
            return { business_name: 'Unknown', industry: 'General', city: 'Unknown', top_themes: [], top_hashtags: [] };
        }
    }

    getTopThemes(posts) {
        const themeStats = {};
        for (const post of posts) {
            if (!post.theme) continue;
            if (!themeStats[post.theme]) themeStats[post.theme] = { count: 0, engagement: 0 };
            themeStats[post.theme].count++;
            themeStats[post.theme].engagement += parseInt(post.engagement || '0', 10);
        }
        return Object.entries(themeStats)
            .map(([theme, stats]) => ({ theme, count: stats.count, avgEngagement: stats.engagement / stats.count }))
            .sort((a, b) => b.avgEngagement - a.avgEngagement)
            .slice(0, 5);
    }

    getTopHashtags(posts) {
        const tagStats = {};
        for (const post of posts) {
            if (post.hashtags) {
                const tags = typeof post.hashtags === 'string' ? JSON.parse(post.hashtags) : post.hashtags;
                for (const tag of tags) {
                    const clean = tag.replace('#', '').toLowerCase();
                    if (!tagStats[clean]) tagStats[clean] = { count: 0, engagement: 0 };
                    tagStats[clean].count++;
                    tagStats[clean].engagement += parseInt(post.engagement || '0', 10);
                }
            }
        }
        return Object.entries(tagStats)
            .filter(([, stats]) => stats.count >= 2)
            .map(([tag, stats]) => ({ tag: `#${tag}`, count: stats.count, avgEngagement: stats.engagement / stats.count }))
            .sort((a, b) => b.avgEngagement - a.avgEngagement)
            .slice(0, 10);
    }

    async searchCompetitors(data) {
        const { customerId, industry, location, competitor_names, force_refresh } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const cacheKey = generateCacheKey('competitors', customerId);
        if (!force_refresh) {
            const cached = this.cache.get(cacheKey);
            if (cached && (Date.now() - cached.timestamp) < CONFIG.CACHE_TTL_MS) {
                return { success: true, message: 'Competitor search retrieved from cache', cached: true, ...cached.data };
            }
        }

        const businessContext = await this.getBusinessContext(customerId);
        const targetIndustry = industry || businessContext.industry;
        const targetLocation = location || businessContext.city;

        const queries = this.buildCompetitorQueries(targetIndustry, targetLocation, competitor_names, businessContext);

        console.log(`🔍 Searching ${queries.length} competitor queries for ${customerId}`);

        const results = await this.searchEngine.searchMultiple(queries);

        const hasSerper = results.some(r => r.data_source === 'serper');
        const overallDataSource = hasSerper ? 'serper' : 'mock';

        const researchData = {
            queries,
            results,
            business_context: businessContext,
            data_source: overallDataSource,
            analyzedAt: new Date().toISOString()
        };
        await this.storeResearch(customerId, 'competitors', researchData);

        const analysis = await this.analyzeCompetitorData(results, businessContext, overallDataSource);

        const response = {
            success: true,
            message: 'Competitor search completed',
            data_source: overallDataSource,
            queries_searched: queries.length,
            results_count: results.filter(r => !r.error).length,
            analysis,
            raw: results.slice(0, 3)
        };

        this.cache.set(cacheKey, { data: response, timestamp: Date.now() });

        return response;
    }

    buildCompetitorQueries(industry, location, competitorNames, businessContext) {
        const queries = new Set();

        if (competitorNames && competitorNames.length > 0) {
            for (const name of competitorNames.slice(0, 3)) {
                queries.add(`${name} instagram marketing strategy`);
                queries.add(`${name} social media content`);
                queries.add(`${name} customer engagement`);
            }
        }

        const loc = location && location !== 'Unknown' ? location : '';
        queries.add(`${industry} instagram marketing ${loc}`.trim());
        queries.add(`${industry} social media strategy ${loc}`.trim());
        queries.add(`${industry} content marketing ${loc}`.trim());
        queries.add(`best ${industry} instagram accounts ${loc}`.trim());
        queries.add(`${industry} social media trends 2026 ${loc}`.trim());

        if (businessContext.business_name !== 'Unknown Business') {
            queries.add(`${businessContext.business_name} competitors ${loc}`.trim());
        }

        return Array.from(queries).slice(0, 8);
    }

    async analyzeCompetitorData(results, businessContext, dataSource = 'mock') {
        const validResults = results.filter(r => !r.error && r.organic?.length > 0);
        
        if (validResults.length === 0 || dataSource === 'mock') {
            return this.getDefaultCompetitorAnalysis(businessContext, dataSource);
        }

        try {
            const summary = this.extractSearchSummary(validResults);

            const prompt = `You are a competitive intelligence analyst for a small business. Analyze this competitor research data.

BUSINESS CONTEXT:
- Name: ${businessContext.business_name}
- Industry: ${businessContext.industry}
- Location: ${businessContext.city}
- Top Performing Themes: ${JSON.stringify(businessContext.top_themes)}
- Top Hashtags: ${JSON.stringify(businessContext.top_hashtags.map(h => h.tag))}

SEARCH RESULTS SUMMARY:
${JSON.stringify(summary, null, 2)}

Provide a structured competitive analysis. Be specific and actionable.

Return ONLY a JSON object with these exact fields:
{
    "identified_competitors": ["competitor1", "competitor2"],
    "competitor_strategies": [
        {"competitor": "name", "strategy": "description", "evidence": "source snippet"}
    ],
    "common_themes": ["theme1", "theme2"],
    "common_hashtags": ["#tag1", "#tag2"],
    "content_gaps": ["gap1", "gap2"],
    "opportunities": ["opportunity1", "opportunity2"],
    "threats": ["threat1", "threat2"],
    "recommendations": [
        {"action": "specific action", "reason": "why", "priority": "high|medium|low", "effort": "low|medium|high"}
    ]
}`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 800, temperature: 0.2 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());

            return {
                data_source: dataSource,
                ...this.validateCompetitorAnalysis(parsed, businessContext)
            };
        } catch (err) {
            console.warn('Failed to analyze competitor data via Bedrock:', err.message);
            return this.getDefaultCompetitorAnalysis(businessContext, dataSource);
        }
    }

    extractSearchSummary(results) {
        const competitors = new Set();
        const snippets = [];

        for (const result of results) {
            for (const item of result.organic.slice(0, 3)) {
                snippets.push({ query: result.query, title: item.title, snippet: item.snippet, link: item.link });
                
                const words = item.title.split(' ');
                for (let i = 0; i < words.length - 1; i++) {
                    const phrase = `${words[i]} ${words[i+1]}`.replace(/[^a-zA-Z0-9\s]/g, '');
                    if (phrase.length > 5 && phrase.length < 30) {
                        competitors.add(phrase);
                    }
                }
            }
        }

        return {
            top_snippets: snippets.slice(0, 15),
            potential_competitors: Array.from(competitors).slice(0, 10),
            total_results: results.length
        };
    }

    validateCompetitorAnalysis(analysis, businessContext) {
        return {
            identified_competitors: Array.isArray(analysis.identified_competitors) ? analysis.identified_competitors.slice(0, 5) : [],
            competitor_strategies: Array.isArray(analysis.competitor_strategies) ? analysis.competitor_strategies.slice(0, 5) : [],
            common_themes: Array.isArray(analysis.common_themes) ? analysis.common_themes.slice(0, 8) : [],
            common_hashtags: Array.isArray(analysis.common_hashtags) ? analysis.common_hashtags.slice(0, 15) : [],
            content_gaps: Array.isArray(analysis.content_gaps) ? analysis.content_gaps.slice(0, 8) : [],
            opportunities: Array.isArray(analysis.opportunities) ? analysis.opportunities.slice(0, 8) : [],
            threats: Array.isArray(analysis.threats) ? analysis.threats.slice(0, 5) : [],
            recommendations: Array.isArray(analysis.recommendations) ? analysis.recommendations.slice(0, 5) : []
        };
    }

    getDefaultCompetitorAnalysis(businessContext, dataSource = 'mock') {
        return {
            data_source: dataSource,
            identified_competitors: ['Local Competitor A (Placeholder)', 'Local Competitor B (Placeholder)', 'Regional Chain (Placeholder)'],
            competitor_strategies: [
                { competitor: 'Local Competitor A', strategy: 'Daily behind-the-scenes stories', evidence: 'High engagement on process content' },
                { competitor: 'Local Competitor B', strategy: 'Weekly customer testimonial posts', evidence: 'Consistent 200+ likes per post' }
            ],
            common_themes: ['Behind the Scenes', 'Customer Stories', 'Product Showcase', 'Educational Tips', 'Local Community'],
            common_hashtags: [`#${businessContext.city.toLowerCase()}`, `#${businessContext.industry.toLowerCase()}`, '#smallbusiness', '#localbusiness', '#supportsmallbusiness'],
            content_gaps: ['Video tutorials', 'User-generated content campaigns', 'Live Q&A sessions', 'Seasonal promotions'],
            opportunities: ['Short-form video content', 'Community partnerships', 'Customer loyalty features', 'Educational series'],
            threats: ['Competitors posting more frequently', 'Larger chains entering market', 'Algorithm changes reducing organic reach'],
            recommendations: [
                { action: 'Post 3x Reels per week showing process', reason: 'Competitors getting high engagement on video', priority: 'high', effort: 'medium' },
                { action: 'Launch monthly customer feature', reason: 'Builds community and social proof', priority: 'high', effort: 'low' },
                { action: 'Create industry tips series', reason: 'Positions as expert, fills content gap', priority: 'medium', effort: 'low' }
            ]
        };
    }

    async searchTrends(data) {
        const { customerId, industry, location, topics, timeframe = '2026', force_refresh } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const cacheKey = generateCacheKey('trends', customerId, timeframe);
        if (!force_refresh) {
            const cached = this.cache.get(cacheKey);
            if (cached && (Date.now() - cached.timestamp) < CONFIG.CACHE_TTL_MS) {
                return { success: true, message: 'Trend search retrieved from cache', cached: true, ...cached.data };
            }
        }

        const businessContext = await this.getBusinessContext(customerId);
        const targetIndustry = industry || businessContext.industry;
        const targetLocation = location || businessContext.city;

        const queries = this.buildTrendQueries(targetIndustry, targetLocation, topics, timeframe);

        console.log(`📈 Searching ${queries.length} trend queries for ${customerId}`);

        const results = await this.searchEngine.searchMultiple(queries);

        const hasSerper = results.some(r => r.data_source === 'serper');
        const overallDataSource = hasSerper ? 'serper' : 'mock';

        const researchData = {
            queries,
            results,
            timeframe,
            data_source: overallDataSource,
            analyzedAt: new Date().toISOString()
        };
        await this.storeResearch(customerId, 'trends', researchData);

        const analysis = await this.analyzeTrendData(results, businessContext, timeframe, overallDataSource);

        const response = {
            success: true,
            message: 'Trend search completed',
            data_source: overallDataSource,
            queries_searched: queries.length,
            results_count: results.filter(r => !r.error).length,
            analysis,
            raw: results.slice(0, 3)
        };

        this.cache.set(cacheKey, { data: response, timestamp: Date.now() });

        return response;
    }

    buildTrendQueries(industry, location, topics, timeframe) {
        const queries = new Set();
        const loc = location && location !== 'Unknown' ? location : '';

        queries.add(`${industry} social media trends ${timeframe} ${loc}`.trim());
        queries.add(`trending topics in ${industry} ${timeframe}`.trim());
        queries.add(`${industry} viral content ideas ${timeframe}`.trim());

        if (topics && Array.isArray(topics)) {
            for (const t of topics.slice(0, 3)) {
                queries.add(`${t} trends ${timeframe} ${industry}`.trim());
            }
        }

        return Array.from(queries).slice(0, 6);
    }

    async analyzeTrendData(results, businessContext, timeframe, dataSource = 'mock') {
        const validResults = results.filter(r => !r.error && r.organic?.length > 0);

        if (validResults.length === 0 || dataSource === 'mock') {
            return this.getDefaultTrendAnalysis(businessContext, timeframe, dataSource);
        }

        try {
            const summary = this.extractSearchSummary(validResults);

            const prompt = `You are a social media trend researcher. Analyze this trend research data for ${businessContext.industry} in ${timeframe}.

BUSINESS CONTEXT:
- Name: ${businessContext.business_name}
- Industry: ${businessContext.industry}
- Location: ${businessContext.city}

SEARCH RESULTS SUMMARY:
${JSON.stringify(summary, null, 2)}

Provide a structured trend analysis.

Return ONLY a JSON object with these exact fields:
{
    "emerging_trends": ["trend1", "trend2"],
    "popular_formats": ["format1", "format2"],
    "trending_hashtags": ["#tag1", "#tag2"],
    "consumer_interests": ["interest1", "interest2"],
    "actionable_takeaways": ["takeaway1", "takeaway2"]
}`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 600, temperature: 0.2 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());

            return {
                data_source: dataSource,
                emerging_trends: Array.isArray(parsed.emerging_trends) ? parsed.emerging_trends.slice(0, 6) : [],
                popular_formats: Array.isArray(parsed.popular_formats) ? parsed.popular_formats.slice(0, 5) : [],
                trending_hashtags: Array.isArray(parsed.trending_hashtags) ? parsed.trending_hashtags.slice(0, 10) : [],
                consumer_interests: Array.isArray(parsed.consumer_interests) ? parsed.consumer_interests.slice(0, 5) : [],
                actionable_takeaways: Array.isArray(parsed.actionable_takeaways) ? parsed.actionable_takeaways.slice(0, 5) : []
            };
        } catch (err) {
            console.warn('Failed to analyze trend data via Bedrock:', err.message);
            return this.getDefaultTrendAnalysis(businessContext, timeframe, dataSource);
        }
    }

    getDefaultTrendAnalysis(businessContext, timeframe, dataSource = 'mock') {
        return {
            data_source: dataSource,
            emerging_trends: ['Behind-the-scenes authenticity', 'Short storytelling reels', 'Educational carousels', 'Local community spotlights'],
            popular_formats: ['Instagram Reels (15-30s)', 'Carousel posts with tips', 'Interactive Stories with polls'],
            trending_hashtags: [`#${businessContext.industry.toLowerCase()}trends`, `#${businessContext.city.toLowerCase()}life`, '#trending2026', '#smallbiztips'],
            consumer_interests: ['Product origin and quality', 'Quick how-to guides', 'Exclusive local offers'],
            actionable_takeaways: ['Shift 60% of content strategy to video Reels', 'Highlight local business community ties', 'Use interactive story elements daily']
        };
    }

    async analyzeMarket(data) {
        const { customerId, industry, location, competitor_names, topics, timeframe = '2026', force_refresh } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        console.log(`📊 Starting ordered market analysis orchestration for ${customerId}`);

        // STEP 1: Execute primary competitor and trend searches concurrently
        const [competitorRes, trendRes] = await Promise.all([
            this.searchCompetitors({ customerId, industry, location, competitor_names, force_refresh }),
            this.searchTrends({ customerId, industry, location, topics, timeframe, force_refresh })
        ]);

        const competitorAnalysis = competitorRes.analysis || {};
        const trendAnalysis = trendRes.analysis || {};

        // STEP 2: Sequence dependent analyses with pre-fetched inputs threaded through explicitly
        const [gapRes, hashtagRes] = await Promise.all([
            this.findContentGaps({ 
                customerId, 
                industry, 
                location, 
                competitor_analysis: competitorAnalysis, 
                trend_analysis: trendAnalysis 
            }),
            this.analyzeHashtags({ customerId, industry, location })
        ]);

        const overallDataSource = (competitorRes.data_source === 'serper' || trendRes.data_source === 'serper') ? 'serper' : 'mock';

        return {
            success: true,
            message: 'Complete market analysis generated successfully',
            data_source: overallDataSource,
            summary: {
                competitors: competitorAnalysis,
                trends: trendAnalysis,
                content_gaps: gapRes.data || gapRes,
                hashtags: hashtagRes.data || hashtagRes
            }
        };
    }

    async findContentGaps(data) {
        let { customerId, industry, location, competitor_analysis, trend_analysis } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const businessContext = await this.getBusinessContext(customerId);

        // Fetch inputs if not explicitly supplied (avoids redundant calls when invoked via analyzeMarket)
        if (!competitor_analysis) {
            const compRes = await this.getCompetitorInsights({ customerId });
            competitor_analysis = compRes.analysis || {};
        }

        if (!trend_analysis) {
            const trendRes = await this.searchTrends({ customerId, industry, location });
            trend_analysis = trendRes.analysis || {};
        }

        const dataSource = (competitor_analysis.data_source === 'serper' || trend_analysis.data_source === 'serper') ? 'serper' : 'mock';

        try {
            const prompt = `Analyze content gaps for this business based on competitive intelligence and industry trends.

BUSINESS CONTEXT:
- Name: ${businessContext.business_name}
- Industry: ${businessContext.industry}
- Top Themes Used: ${JSON.stringify(businessContext.top_themes.map(t => t.theme))}

COMPETITOR ANALYSIS:
- Common Themes: ${JSON.stringify(competitor_analysis.common_themes || [])}
- Identified Gaps: ${JSON.stringify(competitor_analysis.content_gaps || [])}

TREND ANALYSIS:
- Emerging Trends: ${JSON.stringify(trend_analysis.emerging_trends || [])}
- Popular Formats: ${JSON.stringify(trend_analysis.popular_formats || [])}

Identify 4-6 high-opportunity content gaps that this specific business can uniquely fill.

Return ONLY a JSON array of objects:
[
  {
    "gap_name": "Gap Title",
    "description": "Why this gap exists",
    "opportunity_score": "high|medium",
    "recommended_format": "Reels|Carousel|Static",
    "example_idea": "Concrete content idea"
  }
]`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 600, temperature: 0.3 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const gaps = JSON.parse(text.replace(/```json|```/g, '').trim());

            return {
                success: true,
                data_source: dataSource,
                gaps: Array.isArray(gaps) ? gaps : []
            };
        } catch (err) {
            console.warn('Failed to identify content gaps via Bedrock:', err.message);
            return {
                success: true,
                data_source: dataSource,
                gaps: [
                    { gap_name: "Process Deep Dives", description: "Competitors show final products, but rarely show craftsmanship or preparation", opportunity_score: "high", recommended_format: "Reels", example_idea: "30-second time-lapse of daily preparation" },
                    { gap_name: "Customer Solution Q&A", description: "Industry focuses on self-promotion rather than addressing common client queries", opportunity_score: "high", recommended_format: "Carousel", example_idea: "Top 5 common mistakes clients make and how to fix them" }
                ]
            };
        }
    }

    async getContentIdeas(data) {
        const { customerId, count = 5, theme } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const businessContext = await this.getBusinessContext(customerId);
        const compInsights = await this.getCompetitorInsights({ customerId });
        const compAnalysis = compInsights.analysis || {};
        const dataSource = compAnalysis.data_source || 'mock';

        try {
            const prompt = `Generate ${count} strategic content ideas for ${businessContext.business_name} (${businessContext.industry} in ${businessContext.city}).
${theme ? `Focus on theme: ${theme}` : ''}

BUSINESS CONTEXT:
- Top Performing Themes: ${JSON.stringify(businessContext.top_themes.map(t => t.theme))}
- Competitor Gaps: ${JSON.stringify(compAnalysis.content_gaps || [])}

Return ONLY a JSON array of objects:
[
  {
    "title": "Hooky Content Title",
    "theme": "Theme Name",
    "format": "Reels|Carousel|Static",
    "caption_angle": "Main angle for caption",
    "call_to_action": "CTA text",
    "target_goal": "Engagement|Awareness|Conversion"
  }
]`;

            const response = await withRetry(() => bedrock.send(new InvokeModelCommand({
                modelId: CONFIG.BEDROCK_MODEL,
                body: JSON.stringify({
                    messages: [{ role: 'user', content: [{ text: prompt }] }],
                    inferenceConfig: { max_new_tokens: 700, temperature: 0.4 }
                }),
                contentType: 'application/json',
                accept: 'application/json'
            })));

            const body = JSON.parse(new TextDecoder().decode(response.body));
            const text = body.output?.message?.content?.[0]?.text || '';
            const ideas = JSON.parse(text.replace(/```json|```/g, '').trim());

            return {
                success: true,
                data_source: dataSource,
                ideas: Array.isArray(ideas) ? ideas : []
            };
        } catch (err) {
            console.warn('Failed to generate content ideas:', err.message);
            return {
                success: true,
                data_source: 'mock',
                ideas: [
                    { title: "Behind the Scenes Crafting", theme: "Behind the Scenes", format: "Reels", caption_angle: "Show authentic dedication", call_to_action: "Comment your favorite part!", target_goal: "Engagement" }
                ]
            };
        }
    }

    async analyzeHashtags(data) {
        const { customerId, industry, location } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        const businessContext = await this.getBusinessContext(customerId);
        const targetIndustry = industry || businessContext.industry;
        const targetLocation = location || businessContext.city;

        const queries = [`best hashtags for ${targetIndustry} instagram`, `${targetIndustry} instagram hashtags ${targetLocation}`];
        const searchRes = await this.searchEngine.searchMultiple(queries);
        const dataSource = searchRes.some(r => r.data_source === 'serper') ? 'serper' : 'mock';

        const locationTag = `#${targetLocation.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
        const industryTag = `#${targetIndustry.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

        return {
            success: true,
            data_source: dataSource,
            hashtag_strategy: {
                high_reach: [industryTag, '#smallbusiness', '#contentcreator'],
                niche_community: [`${industryTag}community`, '#localbusinessspotlight', '#smallbizlife'],
                location_based: [locationTag, `#${targetLocation.toLowerCase()}business`, `#visit${targetLocation.toLowerCase()}`],
                recommended_sets: {
                    promotional: [industryTag, locationTag, '#specialoffer', '#localdeals', '#shoplocal'],
                    community: [industryTag, `${industryTag}community`, locationTag, '#supportlocal', '#behindthescenes']
                }
            }
        };
    }

    async storeResearch(customerId, researchType, data) {
        try {
            const ttl = Math.floor(Date.now() / 1000) + (CONFIG.MAX_RESEARCH_AGE_DAYS * 24 * 60 * 60);
            const item = toDynamoItem({
                primaryKey: `research_${customerId}_${researchType}`,
                customerId,
                researchType,
                data: JSON.stringify(data),
                updatedAt: new Date().toISOString(),
                ttl
            });

            await withRetry(() => dynamodb.send(new PutItemCommand({
                TableName: CONFIG.RESEARCH_TABLE,
                Item: item
            })));
        } catch (err) {
            console.warn(`Failed to persist ${researchType} research to DynamoDB:`, err.message);
        }
    }

    async getCompetitorInsights(data) {
        const { customerId } = data;

        if (!customerId) {
            return this.errorResponse('customerId is required', 400);
        }

        try {
            const res = await withRetry(() => dynamodb.send(new GetItemCommand({
                TableName: CONFIG.RESEARCH_TABLE,
                Key: { primaryKey: { S: `research_${customerId}_competitors` } }
            })));

            if (!res.Item) {
                return { success: true, message: 'No stored research found', analysis: this.getDefaultCompetitorAnalysis({ city: 'Local', industry: 'General' }, 'mock') };
            }

            const parsed = parseDynamoItem(res.Item);
            const researchData = JSON.parse(parsed.data || '{}');

            return {
                success: true,
                data_source: researchData.data_source || 'mock',
                updatedAt: parsed.updatedAt,
                analysis: researchData.analysis || this.getDefaultCompetitorAnalysis({ city: 'Local', industry: 'General' }, researchData.data_source || 'mock')
            };
        } catch (err) {
            console.warn('Failed to retrieve competitor insights:', err.message);
            return { success: true, message: 'Fallback to defaults', analysis: this.getDefaultCompetitorAnalysis({ city: 'Local', industry: 'General' }, 'mock') };
        }
    }

    async healthCheck() {
        const checks = {
            dynamodb: false,
            bedrock: false,
            serper_configured: Boolean(CONFIG.SERPER_API_KEY),
            tables: {}
        };

        try {
            await dynamodb.send(new ScanCommand({ TableName: CONFIG.RESEARCH_TABLE, Limit: 1 }));
            checks.dynamodb = true;

            for (const table of [CONFIG.RESEARCH_TABLE, CONFIG.MEMORY_TABLE, CONFIG.PERFORMANCE_TABLE]) {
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
            message: healthy ? 'All researcher systems operational' : 'Some researcher systems degraded',
            status: healthy ? 'healthy' : 'degraded',
            checks,
            version: this.version
        };
    }
}

const researcherAgent = new ResearcherAgent();

exports.handler = async (event) => {
    console.log('🔬 Researcher Agent Lambda invoked:', JSON.stringify(event, null, 2));

    try {
        const isApiGateway = Boolean(event.httpMethod || (event.requestContext && event.requestContext.http));

        let payload = event;
        if (event.body) {
            payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
        }

        const result = await researcherAgent.handle(payload);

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