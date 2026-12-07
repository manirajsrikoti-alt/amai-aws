const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { DynamoDBClient, GetItemCommand, QueryCommand } = require("@aws-sdk/client-dynamodb");

const bedrock = new BedrockRuntimeClient({ region: "us-east-1" });
const dynamodb = new DynamoDBClient({ region: "us-east-1" });

const MEMORY_TABLE = "amai-memory";
const CONTENT_TABLE = "amai-social-content";
const HISTORY_LOOKBACK = 10; // last N posts considered when picking today's theme

// Safe rotation used on cold start (no history yet) or if Bedrock/JSON parsing fails.
// Ordered by generally-highest-baseline-engagement for small local businesses.
const FALLBACK_THEMES = [
    { name: "Behind the Scenes", angle: "Show the process — how the product/service actually gets made or delivered. Builds trust fast." },
    { name: "Customer Story", angle: "Share a real (or realistic, anonymised) customer win or testimonial. Social proof." },
    { name: "Product Spotlight", angle: "Feature one specific product/service in detail — what it is, who it's for, why it's good." },
    { name: "Local Connection", angle: "Tie the business to the local community/city — makes it feel human and nearby." }
];

exports.handler = async (event) => {
    console.log("📋 Social Planner triggered:", JSON.stringify(event));

    const customerId = event.customer_id || event.phone || event.primaryKey;
    if (!customerId) {
        return { success: false, error: "customer_id (or phone) is required" };
    }

    const businessInfo = event.business_info || (await getBusinessInfo(customerId)) || {};
    const recentHistory = event.recent_history || (await getRecentHistory(customerId));

    const plan = await decideTheme(businessInfo, recentHistory);
    const contentType = decideContentType(event.force_content_type, recentHistory);

    return {
        success: true,
        customer_id: customerId,
        theme: plan.theme,
        angle: plan.angle,
        content_type: contentType, // "static" or "reel"
        rationale: plan.rationale
    };
};

// Decides static vs. Reel for today. A caller (e.g. the daily batch) can
// force one via `force_content_type`. Otherwise: default to a simple
// day-of-week rotation (roughly 3 Reels / week, matching the general
// "Reels get more reach, but not every single post needs to be one"
// guidance), and avoid two Reels back-to-back if history is available.
function decideContentType(forceType, recentHistory) {
    if (forceType === "reel" || forceType === "static") return forceType;

    const lastType = recentHistory?.[0]?.contentType;
    const REEL_DAYS = new Set([1, 3, 5]); // Mon, Wed, Fri (0=Sun ... 6=Sat)
    const today = new Date().getDay();

    if (REEL_DAYS.has(today) && lastType !== "reel") return "reel";
    return "static";
}

async function decideTheme(businessInfo, recentHistory) {
    // Cold start: no history at all — just rotate through the safe fallback list
    // deterministically (day-of-month based) so repeated cold-start calls don't
    // all pick the same theme.
    if (!recentHistory || recentHistory.length === 0) {
        const pick = FALLBACK_THEMES[new Date().getDate() % FALLBACK_THEMES.length];
        return {
            theme: pick.name,
            angle: pick.angle,
            rationale: "No posting history yet — starting with a proven baseline theme for this business type."
        };
    }

    const businessName = businessInfo.business_name || "the business";
    const products = businessInfo.products || "products/services";
    const city = businessInfo.city || "the local area";
    const goal = businessInfo.goal || "grow the business";

    const historyLines = recentHistory
        .slice(0, HISTORY_LOOKBACK)
        .map(h => `- ${h.theme} on ${h.posted_at || "unknown date"}: ${formatEngagement(h.engagement)}`)
        .join("\n");

    const prompt = `You are the strategic planner for a small business's social media.

Business: ${businessName}
Products/services: ${products}
City: ${city}
Goal: ${goal}

Recent post history (most recent first):
${historyLines}

Pick ONE theme for today's post. Prefer themes similar to whichever past post(s) had the
strongest engagement. If a theme was used in the last 2 posts, avoid repeating it today.
If there isn't enough engagement data to tell what's working, pick something not used recently.

Reply with ONLY a JSON object, no other text:
{
  "theme": "short theme name, e.g. Behind the Scenes",
  "angle": "one sentence on the specific angle to take today",
  "rationale": "one sentence on why, referencing the history if relevant"
}`;

    try {
        const response = await bedrock.send(new InvokeModelCommand({
            modelId: "amazon.nova-micro-v1:0",
            body: JSON.stringify({
                messages: [{ role: "user", content: [{ text: prompt }] }],
                inferenceConfig: { max_new_tokens: 250, temperature: 0.4 }
            }),
            contentType: "application/json",
            accept: "application/json"
        }));

        const body = JSON.parse(new TextDecoder().decode(response.body));
        const text = body.output?.message?.content?.[0]?.text || "";
        const parsed = JSON.parse(text.replace(/```json|```/g, "").trim());

        if (parsed.theme && parsed.angle) {
            return {
                theme: parsed.theme,
                angle: parsed.angle,
                rationale: parsed.rationale || "Selected based on recent post performance."
            };
        }
        throw new Error("Missing required fields in model output");
    } catch (err) {
        console.error("⚠️ Planner Bedrock/parse failed, using fallback rotation:", err);
        const pick = FALLBACK_THEMES[new Date().getDate() % FALLBACK_THEMES.length];
        return {
            theme: pick.name,
            angle: pick.angle,
            rationale: "Fallback theme used — planning model output could not be parsed."
        };
    }
}

function formatEngagement(engagement) {
    if (!engagement) return "no engagement data yet";
    const { likes, comments, reach } = engagement;
    return `${likes ?? 0} likes, ${comments ?? 0} comments, ${reach ?? "?"} reach`;
}

async function getBusinessInfo(customerId) {
    try {
        const response = await dynamodb.send(new GetItemCommand({
            TableName: MEMORY_TABLE,
            Key: { primaryKey: { S: customerId } }
        }));
        if (!response.Item) return null;
        return JSON.parse(response.Item.businessInfo?.S || "{}");
    } catch (err) {
        console.error("DynamoDB error (memory table):", err);
        return null;
    }
}

async function getRecentHistory(customerId) {
    try {
        const response = await dynamodb.send(new QueryCommand({
            TableName: CONTENT_TABLE,
            KeyConditionExpression: "customerId = :cid",
            ExpressionAttributeValues: { ":cid": { S: customerId } },
            ScanIndexForward: false, // newest first (sort key = timestamp)
            Limit: HISTORY_LOOKBACK
        }));
        if (!response.Items) return [];
        return response.Items.map(item => ({
            theme: item.theme?.S || "unknown",
            posted_at: item.postedAt?.S || item.createdAt?.S,
            engagement: item.engagement?.S ? JSON.parse(item.engagement.S) : null,
            contentType: item.mediaType?.S === "REELS" ? "reel" : "static"
        }));
    } catch (err) {
        console.error("DynamoDB error (content table) — treating as cold start:", err);
        return [];
    }
}