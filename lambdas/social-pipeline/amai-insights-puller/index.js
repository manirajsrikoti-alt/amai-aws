/**
 * AMAI Insights Puller — EventBridge-triggered
 * ─────────────────────────────────────────────────────────────
 * The missing link in the pipeline: pulls real engagement data from
 * Instagram for posted content and feeds it into the Memory Agent's
 * record_performance action, which writes to amai-performance —
 * the table every downstream analytics agent (Memory, Researcher,
 * Strategist, Analytics) depends on but that nothing currently writes to.
 *
 * Deliberately pulls a SNAPSHOT each run rather than assuming engagement
 * is final — Instagram engagement keeps growing after posting, so this
 * re-pulls and re-records for any post still within the tracking window,
 * and record_performance's overwrite-by-contentId semantics keep only
 * the latest snapshot per post (not a growing duplicate history).
 *
 * ENV VARS:
 *   CONTENT_TABLE:   amai-social-content
 *   USER_TOKEN_TABLE: amai-user-tokens
 *   MEMORY_AGENT:    amai-memory-agent
 *   TRACKING_WINDOW_DAYS: how many days after posting to keep re-pulling
 *                          engagement for (default 14 — most engagement
 *                          growth happens in the first 1-2 weeks)
 */

const https = require('https');
const crypto = require('crypto');
const { DynamoDBClient, ScanCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');

const dynamodb = new DynamoDBClient({ region: 'us-east-1' });
const lambda = new LambdaClient({ region: 'us-east-1' });

const CONTENT_TABLE = process.env.CONTENT_TABLE || 'amai-social-content';
const USER_TOKEN_TABLE = process.env.USER_TOKEN_TABLE || 'amai-user-tokens';
const MEMORY_AGENT = process.env.MEMORY_AGENT || 'amai-memory-agent';
const TRACKING_WINDOW_DAYS = parseInt(process.env.TRACKING_WINDOW_DAYS || '14', 10);
const GRAPH_HOST = 'graph.instagram.com';

// Metric sets Meta has renamed/deprecated multiple times (impressions and
// video_views were both dropped in v22.0, replaced by "views"). Try the
// current best-known set first; if the API rejects an unsupported metric
// for this media type, fall back to a smaller, safer set rather than
// failing the whole post's tracking.
const INSIGHTS_METRICS_PRIMARY = 'reach,saved,shares,likes,comments,views';
const INSIGHTS_METRICS_FALLBACK = 'reach,saved,likes,comments';

exports.handler = async () => {
    console.log('📈 Insights puller triggered');

    const trackablePosts = await getTrackablePosts();
    console.log(`Found ${trackablePosts.length} posted item(s) within the ${TRACKING_WINDOW_DAYS}-day tracking window`);

    const results = [];
    for (const post of trackablePosts) {
        try {
            const result = await trackOnePost(post);
            results.push({ contentId: post.contentId, customerId: post.customerId, ...result });
        } catch (err) {
            console.error(`❌ Failed tracking ${post.contentId} for ${post.customerId}:`, err.message);
            results.push({ contentId: post.contentId, customerId: post.customerId, success: false, error: err.message });
        }
    }

    console.log('Insights pull complete:', JSON.stringify(results));
    return { success: true, tracked: results.length, results };
};

// Finds all content records that are posted, have a real graphPostId, and
// are still within the tracking window — older posts stop being re-pulled
// since most engagement growth happens early and Instagram's own rate
// limits make indefinite re-polling wasteful.
async function getTrackablePosts() {
    const cutoff = new Date(Date.now() - TRACKING_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // Scan is acceptable here — this runs on a schedule (not per-request),
    // and amai-social-content doesn't have a GSI on status, so a targeted
    // Query isn't available without a schema change. Revisit if the table
    // grows large enough for Scan cost/latency to matter.
    const response = await dynamodb.send(new ScanCommand({
        TableName: CONTENT_TABLE,
        FilterExpression: '#s = :posted AND postedAt >= :cutoff AND attribute_exists(graphPostId)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
            ':posted': { S: 'posted' },
            ':cutoff': { S: cutoff }
        }
    }));

    return (response.Items || []).map(item => ({
        customerId: item.customerId?.S,
        contentId: item.contentId?.S,
        createdAt: item.createdAt?.S,
        graphPostId: item.graphPostId?.S,
        theme: item.theme?.S,
        caption: item.caption?.S,
        hashtags: item.hashtags?.S ? JSON.parse(item.hashtags.S) : [],
        contentType: item.contentType?.S || (item.mediaType?.S === 'REELS' ? 'reel' : 'static'),
        postedAt: item.postedAt?.S || item.createdAt?.S
    }));
}

async function trackOnePost(post) {
    const userToken = await getUserToken(post.customerId);
    if (!userToken) {
        return { success: false, error: `No token for ${post.customerId} — cannot pull insights` };
    }

    const baseFields = await fetchBaseFields(post.graphPostId, userToken.accessToken);
    const insights = await fetchInsights(post.graphPostId, userToken.accessToken);

    // A single "engagement" number is what Memory/Analytics agents bucket
    // and rank by — likes + comments + saves + shares is the standard,
    // simple definition used consistently across this pipeline.
    const likes = insights.likes ?? baseFields.like_count ?? 0;
    const comments = insights.comments ?? baseFields.comments_count ?? 0;
    const saves = insights.saved ?? 0;
    const shares = insights.shares ?? 0;
    const reach = insights.reach ?? 0;
    const engagement = likes + comments + saves + shares;

    // Record performance in Writer Agent for feedback loop
    try {
        await lambda.send(new InvokeCommand({
            FunctionName: process.env.WRITER_FUNCTION || 'amai-social-writer',
            InvocationType: 'Event',
            Payload: Buffer.from(JSON.stringify({
                action: 'record_performance',
                data: { 
                    customerId: post.customerId, 
                    contentId: post.contentId, 
                    engagement,
                    reach,
                    likes,
                    comments,
                    shares,
                    recordedAt: new Date().toISOString()
                }
            }))
        }));
        console.log(`📊 Writer performance recorded for ${post.customerId}: ${post.contentId} (${engagement} engagement)`);
    } catch (err) {
        console.warn(`⚠️ Failed to record writer performance:`, err.message);
    }

    const recordResult = await invokeSync(MEMORY_AGENT, {
        action: 'record_performance',
        data: {
            customerId: post.customerId,
            contentId: post.contentId,
            type: post.contentType,
            theme: post.theme,
            caption: post.caption,
            hashtags: post.hashtags,
            engagement,
            likes,
            comments,
            shares,
            reach,
            postedAt: post.postedAt,
            metadata: { saves, views: insights.views ?? null, graphPostId: post.graphPostId }
        }
    });

    return { success: !!recordResult?.success, engagement, likes, comments, reach };
}

function decryptToken(stored) {
    if (!stored || !String(stored).startsWith('enc:v1:')) return stored;
    const rawKey = process.env.TOKEN_ENCRYPTION_KEY || process.env.APP_SECRET || '';
    if (!rawKey) throw new Error('TOKEN_ENCRYPTION_KEY is required to decrypt stored token');
    const key = crypto.createHash('sha256').update(rawKey).digest();
    const [ivB64, tagB64, encB64] = String(stored).slice(7).split('.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(encB64, 'base64url')), decipher.final()]).toString('utf8');
}

async function getUserToken(customerId) {
    try {
        const response = await dynamodb.send(new GetItemCommand({
            TableName: USER_TOKEN_TABLE,
            Key: { userId: { S: customerId } }
        }));
        if (!response.Item) return null;
        return { accessToken: decryptToken(response.Item.accessToken?.S) };
    } catch (err) {
        console.error('DynamoDB error (user token table):', err);
        return null;
    }
}

// like_count/comments_count on the media node itself are stable across API
// versions and don't require the 1,000-follower threshold some insights
// metrics need — a reliable floor even if the insights call below fails.
async function fetchBaseFields(mediaId, accessToken) {
    try {
        return await graphRequest(mediaId, { fields: 'like_count,comments_count', access_token: accessToken });
    } catch (err) {
        console.warn(`⚠️ Could not fetch base fields for ${mediaId}: ${err.message}`);
        return {};
    }
}

async function fetchInsights(mediaId, accessToken) {
    try {
        const raw = await graphRequest(`${mediaId}/insights`, { metric: INSIGHTS_METRICS_PRIMARY, access_token: accessToken });
        return flattenInsights(raw);
    } catch (primaryErr) {
        console.warn(`⚠️ Primary insights metric set failed for ${mediaId} (${primaryErr.message}) — trying fallback set`);
        try {
            const raw = await graphRequest(`${mediaId}/insights`, { metric: INSIGHTS_METRICS_FALLBACK, access_token: accessToken });
            return flattenInsights(raw);
        } catch (fallbackErr) {
            console.warn(`⚠️ Fallback insights also failed for ${mediaId} (${fallbackErr.message}) — proceeding with base fields only`);
            return {};
        }
    }
}

function flattenInsights(raw) {
    const out = {};
    for (const entry of raw.data || []) {
        const value = entry.values?.[0]?.value;
        if (value !== undefined) out[entry.name] = value;
    }
    return out;
}

function graphRequest(path, params) {
    const query = new URLSearchParams(params).toString();
    return new Promise((resolve, reject) => {
        const req = https.request({ hostname: GRAPH_HOST, path: `/${path}?${query}`, method: 'GET' }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                let parsed;
                try { parsed = JSON.parse(data); } catch { return reject(new Error(`Non-JSON response: ${data}`)); }
                if (parsed.error) return reject(new Error(parsed.error.message || JSON.stringify(parsed.error)));
                resolve(parsed);
            });
        });
        req.on('error', reject);
        req.end();
    });
}

async function invokeSync(functionName, payload) {
    const response = await lambda.send(new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify(payload))
    }));
    return JSON.parse(Buffer.from(response.Payload).toString('utf-8'));
}