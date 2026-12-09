const https = require("https");
const crypto = require("crypto");
const { DynamoDBClient, UpdateItemCommand, GetItemCommand } = require("@aws-sdk/client-dynamodb");

const dynamodb = new DynamoDBClient({ region: "us-east-1" });
const CONTENT_TABLE = "amai-social-content";
const USER_TOKEN_TABLE = process.env.USER_TOKEN_TABLE || "amai-user-tokens";
const GRAPH_HOST = "graph.instagram.com";

// Images publish almost instantly; Reels are processed asynchronously by
// Instagram and can take anywhere from ~30 seconds to a few minutes,
// so Reels get a much longer poll budget than images.
const IMAGE_MAX_POLLS = 6;
const IMAGE_POLL_INTERVAL_MS = 3000;   // 6 x 3s  = up to 18s
const REEL_MAX_POLLS = 40;
const REEL_POLL_INTERVAL_MS = 5000;    // 40 x 5s = up to ~3.3 min

// Instagram's documented limits for Reels published via the API — worth
// keeping visible here since violating them fails at Instagram's end with
// a not-very-descriptive error otherwise.
const REEL_MAX_DURATION_SECONDS = 90;   // API cap (Instagram's own app allows longer, API does not)
const REEL_MAX_SIZE_MB = 100;

exports.handler = async (event) => {
    console.log("📤 Instagram Poster triggered:", JSON.stringify(event));

    // These come from the writer Lambda's output, passed through by the
    // orchestrator after the customer replies APPROVE on WhatsApp.
    const {
        customer_id, created_at, content_id, caption, hashtags,
        image_url, video_url, media_type // media_type: "IMAGE" (default) or "REELS"
    } = event;

    const isReel = String(media_type).toUpperCase() === "REELS";

    if (!customer_id || !created_at) {
        return { success: false, error: "customer_id and created_at are required (identifies the DynamoDB record to update)" };
    }
    if (isReel && !video_url) {
        return { success: false, error: "video_url is required when media_type is REELS" };
    }
    if (!isReel && !image_url) {
        return { success: false, error: "image_url is required for static posts (pass media_type: 'REELS' + video_url for Reels)" };
    }
    if (!caption) {
        return { success: false, error: "caption is required" };
    }

    // Look up THIS customer's own Instagram token — not a single shared token.
    const userToken = await getUserToken(customer_id);
    if (!userToken) {
        return { success: false, error: `No Instagram token found for customer_id "${customer_id}" — they need to connect their account first` };
    }
    if (userToken.expiresAt && Date.now() / 1000 > userToken.expiresAt) {
        return { success: false, error: `Token for customer_id "${customer_id}" has expired — they need to reconnect their Instagram account` };
    }

    const { accessToken, igUserId } = userToken;
    const fullCaption = buildFullCaption(caption, hashtags);

    try {
        if (isReel) {
            await validateVideoUrl(video_url); // best-effort — logs a warning and proceeds if the check itself can't complete, since some CDNs block HEAD requests
        }

        const creationId = isReel
            ? await createReelContainer(igUserId, accessToken, video_url, fullCaption)
            : await createImageContainer(igUserId, accessToken, image_url, fullCaption);

        await waitUntilReady(creationId, accessToken, isReel);
        const postId = await publishContainer(igUserId, accessToken, creationId);

        await markPosted(customer_id, created_at, postId, creationId, isReel ? "REELS" : "IMAGE");

        return {
            success: true,
            content_id,
            customer_id,
            post_id: postId,
            creation_id: creationId,
            media_type: isReel ? "REELS" : "IMAGE",
            status: "posted"
        };
    } catch (err) {
        console.error("❌ Instagram publish failed:", err.message);
        await markFailed(customer_id, created_at, err.message);
        return { success: false, content_id, customer_id, error: err.message };
    }
};

function decryptToken(stored) {
    if (!stored || !String(stored).startsWith("enc:v1:")) return stored;
    const rawKey = process.env.TOKEN_ENCRYPTION_KEY || process.env.APP_SECRET || "";
    if (!rawKey) throw new Error("TOKEN_ENCRYPTION_KEY is required to decrypt stored token");
    const key = crypto.createHash("sha256").update(rawKey).digest();
    const [ivB64, tagB64, encB64] = String(stored).slice(7).split(".");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64url"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(encB64, "base64url")), decipher.final()]).toString("utf8");
}

async function getUserToken(customerId) {
    try {
        const response = await dynamodb.send(new GetItemCommand({
            TableName: USER_TOKEN_TABLE,
            Key: { userId: { S: customerId } } // matches the key shape amai-auth-handler writes with
        }));
        if (!response.Item) return null;
        return {
            accessToken: decryptToken(response.Item.accessToken?.S),
            igUserId: response.Item.igUserId?.S,
            expiresAt: response.Item.expiresAt?.N ? Number(response.Item.expiresAt.N) : null
        };
    } catch (err) {
        console.error("DynamoDB error (user token table):", err);
        return null;
    }
}

// Instagram's real, documented hard limits — respecting these here means a
// clear, predictable trim instead of an opaque API rejection at post time.
const CAPTION_MAX_CHARS = 2200;
const HASHTAG_MAX_COUNT = 30;

function buildFullCaption(caption, hashtags) {
    const cappedHashtags = (Array.isArray(hashtags) ? hashtags : []).slice(0, HASHTAG_MAX_COUNT);
    const tags = cappedHashtags.length
        ? "\n\n" + cappedHashtags.map(h => `#${String(h).replace(/^#/, "")}`).join(" ")
        : "";

    let full = caption + tags;
    if (full.length > CAPTION_MAX_CHARS) {
        // Trim the caption body first, keep the hashtags intact — hashtags
        // drive discovery, losing the caption's tail is the lesser harm.
        const budget = CAPTION_MAX_CHARS - tags.length - 1; // -1 for the ellipsis
        const trimmedCaption = budget > 0 ? caption.slice(0, budget).trimEnd() + "…" : "";
        console.warn(`⚠️ Caption+hashtags exceeded ${CAPTION_MAX_CHARS} chars (${full.length}) — trimmed caption body to fit`);
        full = trimmedCaption + tags;
    }
    return full;
}

async function createImageContainer(igUserId, accessToken, imageUrl, caption) {
    const body = await graphRequest("POST", `/${igUserId}/media`, {
        image_url: imageUrl,
        caption,
        access_token: accessToken
    });
    if (!body.id) throw new Error(`No container id returned: ${JSON.stringify(body)}`);
    return body.id;
}

async function createReelContainer(igUserId, accessToken, videoUrl, caption) {
    const body = await graphRequest("POST", `/${igUserId}/media`, {
        media_type: "REELS",
        video_url: videoUrl,
        caption,
        access_token: accessToken
    });
    if (!body.id) throw new Error(`No container id returned: ${JSON.stringify(body)}`);
    return body.id;
}

// Best-effort check that the video URL looks postable BEFORE handing it to
// Instagram — catches the most common mistakes (wrong content-type, file
// too large, URL not publicly reachable) with a clear message instead of
// letting them surface as an opaque "ERROR" status_code after minutes of
// polling. Deliberately non-fatal on ambiguous results: some CDNs/hosts
// reject HEAD requests outright, and that alone shouldn't block a real post.
function validateVideoUrl(videoUrl) {
    return new Promise((resolve) => {
        let parsed;
        try {
            parsed = new URL(videoUrl);
        } catch {
            console.warn(`⚠️ video_url "${videoUrl}" is not a valid URL — proceeding anyway, Instagram will reject it if truly broken`);
            return resolve();
        }
        if (parsed.protocol !== "https:") {
            console.warn(`⚠️ video_url is not HTTPS (${parsed.protocol}) — Instagram requires a public HTTPS URL, this will likely fail`);
        }

        const req = https.request({ hostname: parsed.hostname, path: parsed.pathname + parsed.search, method: "HEAD" }, (res) => {
            const contentType = res.headers["content-type"] || "";
            const contentLength = Number(res.headers["content-length"] || 0);
            if (contentType && !contentType.startsWith("video/")) {
                console.warn(`⚠️ video_url content-type is "${contentType}", expected video/* — this will likely fail on Instagram's side`);
            }
            if (contentLength && contentLength > REEL_MAX_SIZE_MB * 1024 * 1024) {
                console.warn(`⚠️ video_url is ${(contentLength / 1024 / 1024).toFixed(1)}MB, over the ${REEL_MAX_SIZE_MB}MB API limit — this will likely fail`);
            }
            resolve();
        });
        req.on("error", (err) => {
            console.warn(`⚠️ Could not HEAD-check video_url (${err.message}) — some hosts block HEAD, proceeding anyway`);
            resolve();
        });
        req.setTimeout(4000, () => { req.destroy(); resolve(); });
        req.end();
    });
}

async function waitUntilReady(creationId, accessToken, isReel) {
    const maxPolls = isReel ? REEL_MAX_POLLS : IMAGE_MAX_POLLS;
    const intervalMs = isReel ? REEL_POLL_INTERVAL_MS : IMAGE_POLL_INTERVAL_MS;

    for (let i = 0; i < maxPolls; i++) {
        const body = await graphRequest("GET", `/${creationId}`, {
            fields: "status_code",
            access_token: accessToken
        });
        if (body.status_code === "FINISHED") return;
        if (body.status_code === "ERROR") {
            throw new Error(
                isReel
                    ? "Reel processing failed — check the video meets Instagram's requirements " +
                      `(MP4/MOV, H.264+AAC, max ${REEL_MAX_DURATION_SECONDS}s via API, max ${REEL_MAX_SIZE_MB}MB, public URL)`
                    : "Media container processing failed (status_code=ERROR)"
            );
        }
        await sleep(intervalMs);
    }
    console.warn(`⚠️ Container status never reached FINISHED within poll budget (${isReel ? "reel" : "image"}) — attempting publish anyway`);
}

async function publishContainer(igUserId, accessToken, creationId) {
    const body = await graphRequest("POST", `/${igUserId}/media_publish`, {
        creation_id: creationId,
        access_token: accessToken
    });
    if (!body.id) throw new Error(`No post id returned on publish: ${JSON.stringify(body)}`);
    return body.id;
}

// Minimal dependency-free HTTPS POST/GET against the Graph API — avoids pulling
// in axios just for this. Swap for axios if the rest of the codebase standardizes on it.
function graphRequest(method, path, params) {
    return new Promise((resolve, reject) => {
        const query = new URLSearchParams(params).toString();
        const options = {
            hostname: GRAPH_HOST,
            path: method === "GET" ? `${path}?${query}` : path,
            method,
            headers: method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}
        };

        const req = https.request(options, (res) => {
            let data = "";
            res.on("data", chunk => data += chunk);
            res.on("end", () => {
                let parsed;
                try {
                    parsed = JSON.parse(data);
                } catch {
                    return reject(new Error(`Non-JSON response from Graph API: ${data}`));
                }
                if (parsed.error) {
                    return reject(new Error(parsed.error.message || JSON.stringify(parsed.error)));
                }
                resolve(parsed);
            });
        });

        req.on("error", reject);
        if (method === "POST") req.write(query);
        req.end();
    });
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function markPosted(customerId, createdAt, postId, creationId, mediaType) {
    try {
        await dynamodb.send(new UpdateItemCommand({
            TableName: CONTENT_TABLE,
            Key: { customerId: { S: customerId }, createdAt: { S: createdAt } },
            UpdateExpression: "SET #s = :posted, graphPostId = :pid, creationId = :cid, postedAt = :now, mediaType = :mt",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: {
                ":posted": { S: "posted" },
                ":pid": { S: postId },
                ":cid": { S: creationId },
                ":now": { S: new Date().toISOString() },
                ":mt": { S: mediaType || "IMAGE" }
            }
        }));
    } catch (err) {
        console.error("⚠️ Published successfully but failed to update DynamoDB status:", err);
    }
}

async function markFailed(customerId, createdAt, errorMessage) {
    try {
        await dynamodb.send(new UpdateItemCommand({
            TableName: CONTENT_TABLE,
            Key: { customerId: { S: customerId }, createdAt: { S: createdAt } },
            UpdateExpression: "SET #s = :failed, lastError = :err",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: {
                ":failed": { S: "failed" },
                ":err": { S: errorMessage.slice(0, 500) }
            }
        }));
    } catch (err) {
        console.error("⚠️ Also failed to record failure status in DynamoDB:", err);
    }
}