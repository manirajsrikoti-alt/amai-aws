/**
 * AMAI Daily Content Batch — Auto-Post (No WhatsApp)
 * ─────────────────────────────────────────────────────────────
 * For every connected customer: generate content → POST DIRECTLY
 * to Instagram. No approval needed.
 */

const {
    DynamoDBClient,
    ScanCommand,
    GetItemCommand,
    UpdateItemCommand
} = require('@aws-sdk/client-dynamodb');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');

const dynamodb = new DynamoDBClient({ region: 'us-east-1' });
const lambda = new LambdaClient({ region: 'us-east-1' });

const USER_TOKEN_TABLE = process.env.USER_TOKEN_TABLE || 'amai-user-tokens';
const MEMORY_TABLE = process.env.MEMORY_TABLE || 'amai-memory';
const CONTENT_TABLE = process.env.CONTENT_TABLE || 'amai-social-content';
const PLANNER_FUNCTION = process.env.PLANNER_FUNCTION || 'amai-social-planner';
const WRITER_FUNCTION = process.env.WRITER_FUNCTION || 'amai-social-writer';
const POSTER_FUNCTION = process.env.POSTER_FUNCTION || 'amai-social-poster';
const DEFAULT_IMAGE_URL = process.env.DEFAULT_IMAGE_URL || 'https://picsum.photos/800/800';
const ANALYTICS_AGENT = process.env.ANALYTICS_AGENT || 'amai-analytics-agent';
const ENABLE_SMART_SCHEDULING = process.env.ENABLE_SMART_SCHEDULING !== 'false';
const TIMEZONE_OFFSET_HOURS = parseFloat(process.env.TIMEZONE_OFFSET_HOURS || '5.5');

const SKIP_USER_IDS = new Set(['test_user_001']);

exports.handler = async () => {
    console.log('🗓️ Daily content batch triggered (AUTO-POST)');

    const users = await getConnectedUsers();
    console.log(`Found ${users.length} connected user(s)`);

    const results = [];
    for (const user of users) {
        try {
            const result = await processUser(user.userId);
            results.push({ userId: user.userId, ...result });
        } catch (err) {
            console.error(`❌ Failed ${user.userId}:`, err.message);
            results.push({ userId: user.userId, success: false, error: err.message });
        }
    }

    console.log('Batch complete:', JSON.stringify(results));
    return { success: true, processed: results.length, results };
};

function getDayName(date) {
    return date.toLocaleString('en-US', { weekday: 'long' });
}

function parseHour(timeStr) {
    const match = timeStr.match(/(\d+):00\s*(AM|PM)/i);
    if (!match) return 18;
    let hour = parseInt(match[1]);
    if (match[2].toUpperCase() === 'PM' && hour !== 12) hour += 12;
    if (match[2].toUpperCase() === 'AM' && hour === 12) hour = 0;
    return hour;
}

function isTimeNearOptimal(currentHour, optimalHour, toleranceHours = 2) {
    const diff = Math.abs(currentHour - optimalHour);
    // Handle wrap-around (e.g., 11 PM to 1 AM)
    const wrapDiff = 24 - diff;
    return Math.min(diff, wrapDiff) <= toleranceHours;
}

// ── UPDATED processUser ──
async function processUser(customerId) {
    // ── Step 0: Check if we should post now ──
    if (ENABLE_SMART_SCHEDULING) {
        try {
            const scheduleResult = await invokeSync(ANALYTICS_AGENT, {
                action: 'get_optimal_schedule',
                data: { customerId, lookback_days: 30 }
            });

            if (scheduleResult.success && scheduleResult.optimal_schedule) {
                const schedule = scheduleResult.optimal_schedule;
                const now = new Date();
                const localNow = new Date(now.getTime() + (TIMEZONE_OFFSET_HOURS * 60 * 60 * 1000));
                const currentDay = getDayName(now);
                const currentHour = now.getHours();

                // ── Check if today is an optimal day ──
                const bestDays = schedule.best_days.map(d => d.day || d);
                if (!bestDays.includes(currentDay)) {
                    console.log(`⏰ Skipping ${customerId}: ${currentDay} not in best days (${bestDays.join(', ')})`);
                    return { 
                        success: false, 
                        skip: true, 
                        reason: `${currentDay} not optimal`,
                        schedule: schedule
                    };
                }

                // ── Check if current time is near optimal ──
                const bestHourStr = schedule.best_hours[0]?.hour || schedule.best_hours[0] || '6:00 PM';
                const bestHourNum = parseHour(bestHourStr);
                
                if (!isTimeNearOptimal(currentHour, bestHourNum, 2)) {
                    console.log(`⏰ Skipping ${customerId}: ${currentHour}:00 not near ${bestHourStr}`);
                    return { 
                        success: false, 
                        skip: true, 
                        reason: `Time ${currentHour}:00 not near ${bestHourStr}`,
                        schedule: schedule
                    };
                }

                // ── Get optimal theme from schedule ──
                const optimalTheme = schedule.top_themes[0]?.theme || null;
                console.log(`✅ Optimal conditions met for ${customerId} at ${currentHour}:00 on ${currentDay}`);
                
                // Store schedule info for later use
                const scheduleInfo = {
                    optimalTheme,
                    bestFormat: schedule.content_mix[0]?.format || null,
                    engagementRate: schedule.summary?.engagement_rate || null
                };
                
                // Continue with posting using optimized data
                return await postContent(customerId, scheduleInfo);
            }
        } catch (err) {
            console.warn(`⚠️ Could not get optimized schedule for ${customerId}:`, err.message);
            console.log(`📋 Falling back to default posting for ${customerId}`);
        }
    }

    // ── Fallback: Post without schedule check ──
    return await postContent(customerId, null);
}

// ── EXTRACTED POST CONTENT LOGIC ──
async function postContent(customerId, scheduleInfo) {
    try {
        // Step 1: Get business info
        const businessInfo = await getBusinessInfo(customerId);
        if (!businessInfo) {
            return { success: false, error: 'No business info' };
        }

        // Step 2: Planner (with optional forced theme)
        const planPayload = {
            customer_id: customerId,
            business_info: businessInfo
        };
        
        // If we have an optimal theme, suggest it to the planner
        if (scheduleInfo?.optimalTheme) {
            planPayload.suggested_theme = scheduleInfo.optimalTheme;
        }
        
        const plan = await invokeSync(PLANNER_FUNCTION, planPayload);
        if (!plan.success) throw new Error(`Planner failed: ${plan.error}`);

        // Step 3: Writer
        const draft = await invokeSync(WRITER_FUNCTION, {
            customer_id: customerId,
            business_info: businessInfo,
            theme: plan.theme,
            angle: plan.angle,
            platform: 'instagram'
        });
        if (!draft.success) throw new Error(`Writer failed: ${draft.error}`);

        // Step 4: Save as "posted" (no approval)
        await markPosted(customerId, draft.created_at);

        // Step 5: POST DIRECTLY TO INSTAGRAM
        const result = await invokeSync(POSTER_FUNCTION, {
            customer_id: customerId,
            created_at: draft.created_at,
            content_id: draft.content_id,
            image_url: DEFAULT_IMAGE_URL,
            caption: draft.caption,
            hashtags: draft.hashtags
        });

        if (result.success) {
            console.log(`✅ Posted for ${customerId}`);
        } else {
            console.error(`❌ Failed for ${customerId}:`, result.error);
        }

        return {
            success: true,
            content_id: draft.content_id,
            theme: plan.theme,
            status: result.success ? 'posted' : 'failed',
            schedule_used: scheduleInfo || null
        };
    } catch (err) {
        console.error(`❌ Error posting for ${customerId}:`, err.message);
        return { success: false, error: err.message };
    }
}

// ── GET CONNECTED USERS ──
async function getConnectedUsers() {
    const response = await dynamodb.send(new ScanCommand({ TableName: USER_TOKEN_TABLE }));
    return (response.Items || [])
        .map(item => ({ userId: item.userId?.S }))
        .filter(u => u.userId && !SKIP_USER_IDS.has(u.userId));
}

// ── GET BUSINESS INFO ──
async function getBusinessInfo(customerId) {
    try {
        const response = await dynamodb.send(new GetItemCommand({
            TableName: MEMORY_TABLE,
            Key: { primaryKey: { S: customerId } }
        }));
        if (!response.Item) return null;
        return JSON.parse(response.Item.businessInfo?.S || '{}');
    } catch (err) {
        console.error(`DynamoDB error:`, err);
        return null;
    }
}

// ── INVOKE SYNC ──
async function invokeSync(functionName, payload) {
    const response = await lambda.send(new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify(payload))
    }));
    const raw = Buffer.from(response.Payload).toString('utf-8');
    return JSON.parse(raw);
}

// ── MARK POSTED ──
async function markPosted(customerId, createdAt) {
    await dynamodb.send(new UpdateItemCommand({
        TableName: CONTENT_TABLE,
        Key: { customerId: { S: customerId }, createdAt: { S: createdAt } },
        UpdateExpression: 'SET #s = :status',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':status': { S: 'posted' } }
    }));
}

// ── MAIN HANDLER ──
exports.handler = async () => {
    console.log('🗓️ Daily content batch triggered (AUTO-POST)');
    console.log(`🧠 Smart scheduling: ${ENABLE_SMART_SCHEDULING ? 'ENABLED' : 'DISABLED'}`);

    const users = await getConnectedUsers();
    console.log(`Found ${users.length} connected user(s)`);

    const results = [];
    for (const user of users) {
        try {
            const result = await processUser(user.userId);
            results.push({ userId: user.userId, ...result });
        } catch (err) {
            console.error(`❌ Failed ${user.userId}:`, err.message);
            results.push({ userId: user.userId, success: false, error: err.message });
        }
    }

    console.log('Batch complete:', JSON.stringify(results));
    return { success: true, processed: results.length, results };
};
