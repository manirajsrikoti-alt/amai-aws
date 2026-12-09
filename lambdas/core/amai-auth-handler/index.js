/**
 * AMAI Auth Handler — OAuth Callback for Instagram
 * ─────────────────────────────────────────────────────────────
 * Handles the Instagram Login OAuth callback, exchanges code for
 * a long-lived token, stores it in DynamoDB per user.
 *
 * IMPORTANT: This uses the Instagram API with Instagram Login track
 * (api.instagram.com / graph.instagram.com), matching the manually
 * tested flow that already works — NOT the classic Facebook Login
 * track (graph.facebook.com). These are separate products with
 * separate App ID/Secret pairs. Get these from:
 *   Meta App Dashboard → Instagram → API setup with Instagram login
 * (NOT from Settings → Basic, which is the Facebook App ID/Secret.)
 *
 * ENV VARS:
 *   APP_ID: Instagram App ID (from API setup with Instagram login)
 *   APP_SECRET: Instagram App Secret (same page)
 *   REDIRECT_URI: Your callback URL — must exactly match (incl. trailing
 *                 slash) what's registered on that same dashboard page
 *   USER_TOKEN_TABLE: amai-user-tokens
 */

const https = require('https');
const crypto = require('crypto');
const { DynamoDBClient, PutItemCommand } = require('@aws-sdk/client-dynamodb');

const dynamodb = new DynamoDBClient({ region: 'us-east-1' });
const TABLE_NAME = process.env.USER_TOKEN_TABLE || 'amai-user-tokens';
const APP_ID = process.env.APP_ID;
const APP_SECRET = process.env.APP_SECRET;
const REDIRECT_URI = process.env.REDIRECT_URI;

exports.handler = async (event) => {
    console.log('🔐 Auth handler invoked:', JSON.stringify(event));

    if (!APP_ID || !APP_SECRET || !REDIRECT_URI) {
        console.error('Missing required env vars: APP_ID, APP_SECRET, REDIRECT_URI must all be set');
        return { statusCode: 500, body: JSON.stringify({ error: 'Server misconfigured — missing env vars' }) };
    }

    const queryParams = event.queryStringParameters || {};
    const code = queryParams.code;
    const rawState = queryParams.state; // signed state or customer_id
    const oauthError = queryParams.error;

    if (oauthError) {
        // User cancelled, or denied a permission — fail gracefully, don't treat as a server error
        console.log('User declined or cancelled OAuth:', queryParams.error_description || oauthError);
        const safeErr = escapeHtml(queryParams.error_description || oauthError);
        return {
            statusCode: 200,
            headers: { 'Content-Type': 'text/html' },
            body: `<!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:60px;background:#080808;color:#f0ede8;">
                <h1 style="color:#ff4b2b;">Connection cancelled</h1>
                <p>${safeErr}</p>
            </body></html>`
        };
    }

    if (!code) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Missing authorization code' }) };
    }
    const state = verifyOAuthState(rawState);
    if (!state) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Invalid or expired OAuth state parameter' }) };
    }

    try {
        // Step 1: exchange the code for a short-lived token.
        // Instagram Login returns the Instagram user_id directly here —
        // no separate /me/accounts lookup needed, unlike the Facebook Login flow.
        const shortLived = await exchangeCodeForShortLivedToken(code);

        // Step 2: exchange the short-lived token for a 60-day long-lived one.
        const longLived = await exchangeForLongLivedToken(shortLived.access_token);

        // Step 3: VERIFY the ID actually works before trusting it — this is the
        // check that would have caught the off-by-one-digit ID bug immediately
        // at connect-time, instead of it surfacing later at posting time.
        const verifiedId = await verifyInstagramId(shortLived.user_id, longLived.access_token);

        await storeToken(state, {
            accessToken: longLived.access_token,
            igUserId: verifiedId,
            expiresInSeconds: longLived.expires_in,
            createdAt: new Date().toISOString()
        });

        return {
            statusCode: 200,
            headers: { 'Content-Type': 'text/html' },
            body: `<!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:60px;background:#080808;color:#f0ede8;">
                <h1 style="color:#22c55e;">✅ Instagram Connected!</h1>
                <p>Your account (ID: ${escapeHtml(verifiedId)}) is now linked to AMAI.</p>
                <p style="color:#888;font-size:0.9rem;">You can close this window and return to the chat.</p>
            </body></html>`
        };

    } catch (error) {
        console.error('❌ Auth handler error:', error.message);
        return {
            statusCode: 500,
            body: JSON.stringify({ error: 'Authentication failed', message: error.message })
        };
    }
};

// Confirms the ID returned by the code exchange actually resolves against
// graph.instagram.com BEFORE we store it and tell the user they're connected.
// If it doesn't resolve, falls back to asking /me directly for the ID —
// and if THAT disagrees with what the exchange returned, we trust /me's
// answer (it's the more authoritative, real-time source) and log the
// mismatch loudly so it's visible in CloudWatch rather than silently wrong.
async function verifyInstagramId(candidateId, accessToken) {
    try {
        const check = await graphRequest('GET', `/${candidateId}`, {
            fields: 'id,username',
            access_token: accessToken
        });
        if (check.id) {
            console.log(`✅ Verified ID ${candidateId} resolves correctly (username: ${check.username || 'n/a'})`);
            return String(check.id);
        }
        throw new Error('Verification call succeeded but returned no id field');
    } catch (verifyErr) {
        console.warn(`⚠️ Candidate ID ${candidateId} failed verification (${verifyErr.message}) — falling back to /me`);
        const me = await graphRequest('GET', '/me', { fields: 'id,username', access_token: accessToken });
        if (!me.id) {
            throw new Error(`Could not verify any working Instagram ID for this token: ${verifyErr.message}`);
        }
        if (String(me.id) !== String(candidateId)) {
            console.error(`🔴 MISMATCH: code-exchange returned user_id=${candidateId} but /me returned id=${me.id} — using /me's value`);
        }
        return String(me.id);
    }
}
 
// Minimal GET helper against graph.instagram.com specifically (distinct from
// makeRequest, which takes a full URL for the two different oauth hosts above).
function graphRequest(method, path, params) {
    const query = new URLSearchParams(params).toString();
    return makeRequest(method, `https://graph.instagram.com${path}?${query}`);
}

// POST https://api.instagram.com/oauth/access_token
// Returns: { access_token, user_id }  (short-lived, ~1 hour)
async function exchangeCodeForShortLivedToken(code) {
    const params = new URLSearchParams({
        client_id: APP_ID,
        client_secret: APP_SECRET,
        grant_type: 'authorization_code',
        redirect_uri: REDIRECT_URI,
        code: code
    });
    return await makeRequest('POST', 'https://api.instagram.com/oauth/access_token', params);
}

// GET https://graph.instagram.com/access_token?grant_type=ig_exchange_token
// Returns: { access_token, token_type, expires_in }  (long-lived, ~60 days)
async function exchangeForLongLivedToken(shortLivedToken) {
    const url = `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${APP_SECRET}&access_token=${shortLivedToken}`;
    return await makeRequest('GET', url);
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function verifyOAuthState(rawState, maxAgeMs = 15 * 60 * 1000) {
    if (!rawState) return null;
    const secret = process.env.OAUTH_STATE_SECRET || process.env.APP_SECRET || '';
    if (!String(rawState).includes('.')) {
        return process.env.ALLOW_UNSIGNED_OAUTH_STATE === 'true' ? String(rawState) : null;
    }
    if (!secret) return null;
    const [payload, sig] = String(rawState).split('.');
    if (!payload || !sig) return null;
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const decoded = Buffer.from(payload, 'base64url').toString('utf8');
    const idx = decoded.lastIndexOf('|');
    if (idx === -1) return null;
    const customerId = decoded.slice(0, idx);
    const ts = Number(decoded.slice(idx + 1));
    if (!Number.isFinite(ts) || Date.now() - ts > maxAgeMs) return null;
    return customerId;
}

function encryptToken(plaintext) {
    const rawKey = process.env.TOKEN_ENCRYPTION_KEY || process.env.APP_SECRET || '';
    if (!plaintext || !rawKey || String(plaintext).startsWith('enc:v1:')) return plaintext;
    const key = crypto.createHash('sha256').update(rawKey).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

async function storeToken(customerId, tokenData) {
    const now = Math.floor(Date.now() / 1000);
    const expiresAtSeconds = now + (tokenData.expiresInSeconds || 60 * 24 * 60 * 60);
    const encryptedAccessToken = encryptToken(tokenData.accessToken);

    await dynamodb.send(new PutItemCommand({
        TableName: TABLE_NAME,
        Item: {
            userId: { S: customerId },
            accessToken: { S: encryptedAccessToken },
            igUserId: { S: tokenData.igUserId },
            expiresAt: { N: String(expiresAtSeconds) }, // unix seconds — check against this before every post
            createdAt: { S: tokenData.createdAt },
            ttl: { N: String(expiresAtSeconds) } // DynamoDB TTL auto-cleans expired rows if TTL is enabled on this attribute
        }
    }));

    console.log(`✅ Token stored for customer: ${customerId}, ig_user_id: ${tokenData.igUserId}`);
}

function makeRequest(method, url, body = null) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url);
        const options = {
            hostname: parsedUrl.hostname,
            path: parsedUrl.pathname + parsedUrl.search,
            method: method,
            headers: method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}
        };

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    if (parsed.error_message || parsed.error) {
                        reject(new Error(parsed.error_message || parsed.error?.message || JSON.stringify(parsed)));
                    } else {
                        resolve(parsed);
                    }
                } catch (e) {
                    reject(new Error('Failed to parse response: ' + data));
                }
            });
        });

        req.on('error', reject);
        if (body) req.write(body.toString());
        req.end();
    });
}