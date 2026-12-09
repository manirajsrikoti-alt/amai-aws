/**
 * AMAI WhatsApp Approval Handler — Meta WhatsApp Cloud API webhook
 * ─────────────────────────────────────────────────────────────
 * Receives the customer's WhatsApp reply (APPROVE / EDIT <notes> / SKIP)
 * to the draft sent by amai-daily-batch, and is the ONLY place in the
 * whole system that calls amai-social-poster. Nothing posts without an
 * explicit APPROVE from a real person.
 *
 * Configure this Lambda's Function URL as the Callback URL under
 * Meta App Dashboard → WhatsApp → Configuration → Webhook, subscribed
 * to the "messages" field. Meta calls this Lambda TWO different ways:
 *   - GET  (once, at setup time): the verification handshake
 *   - POST (ongoing): each incoming message/status event
 *
 * ENV VARS:
 *   CONTENT_TABLE:            amai-social-content
 *   POSTER_FUNCTION:          amai-social-poster
 *   WRITER_FUNCTION:          amai-social-writer
 *   MEMORY_TABLE:             amai-memory
 *   WHATSAPP_PHONE_NUMBER_ID: from Meta App Dashboard → WhatsApp → API Setup
 *   WHATSAPP_ACCESS_TOKEN:    permanent System User token
 *   WHATSAPP_VERIFY_TOKEN:    a string YOU make up, entered in the Meta
 *                             webhook config's "Verify Token" field — must
 *                             match exactly what's set here
 */

const https = require('https');
const crypto = require('crypto');
const { DynamoDBClient, QueryCommand, UpdateItemCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');

const dynamodb = new DynamoDBClient({ region: 'us-east-1' });
const lambda = new LambdaClient({ region: 'us-east-1' });

const CONTENT_TABLE = process.env.CONTENT_TABLE || 'amai-social-content';
const MEMORY_TABLE = process.env.MEMORY_TABLE || 'amai-memory';
const POSTER_FUNCTION = process.env.POSTER_FUNCTION || 'amai-social-poster';
const WRITER_FUNCTION = process.env.WRITER_FUNCTION || 'amai-social-writer';

exports.handler = async (event) => {
    console.log('📲 WhatsApp webhook triggered:', event.requestContext?.http?.method || event.httpMethod);

    // ── GET: Meta's one-time webhook verification handshake ──
    const method = event.requestContext?.http?.method || event.httpMethod;
    if (method === 'GET') {
        return handleVerification(event.queryStringParameters || {});
    }

    // ── POST: verify Meta X-Hub-Signature-256 before trusting webhook ──
    const appSecret = process.env.WHATSAPP_APP_SECRET || process.env.APP_SECRET;
    if (appSecret) {
        const sigHeader =
            event.headers?.['x-hub-signature-256'] ||
            event.headers?.['X-Hub-Signature-256'] ||
            '';
        const rawBody = event.isBase64Encoded
            ? Buffer.from(event.body || '', 'base64')
            : Buffer.from(typeof event.body === 'string' ? event.body : JSON.stringify(event.body || {}), 'utf8');
        if (!verifyHubSignature(rawBody, sigHeader, appSecret)) {
            console.warn('🚫 Rejected WhatsApp webhook: invalid X-Hub-Signature-256');
            return { statusCode: 401, body: 'Invalid signature' };
        }
    }

    // ── POST: an actual incoming message/status event ──
    const body = parseJsonBody(event);
    const message = extractIncomingMessage(body);

    if (!message) {
        // Status callbacks (delivered/read receipts) also arrive here with
        // no "messages" array — nothing to do, just acknowledge.
        return { statusCode: 200, body: 'EVENT_RECEIVED' };
    }

    const customerId = `+${message.from}`; // Meta sends digits only, no leading +
    const bodyText = (message.text?.body || '').trim();

    if (!bodyText) {
        return { statusCode: 200, body: 'EVENT_RECEIVED' };
    }

    const pending = await getLatestPendingContent(customerId);
    if (!pending) {
        await sendWhatsAppText(customerId, "I don't have a post waiting for your approval right now.");
        return { statusCode: 200, body: 'EVENT_RECEIVED' };
    }

    const reply = bodyText.toUpperCase();

    if (reply === 'APPROVE') {
        await handleApprove(customerId, pending);
    } else if (reply === 'SKIP') {
        await handleSkip(customerId, pending);
    } else if (reply.startsWith('EDIT')) {
        const notes = bodyText.slice(4).trim();
        await handleEdit(customerId, pending, notes);
    } else {
        await sendWhatsAppText(customerId, "Sorry, I didn't understand that. Reply APPROVE, EDIT <your notes>, or SKIP.");
    }

    return { statusCode: 200, body: 'EVENT_RECEIVED' };
};

function verifyHubSignature(rawBody, signatureHeader, secret) {
    if (!signatureHeader || !String(signatureHeader).startsWith('sha256=')) return false;
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(String(signatureHeader));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function handleVerification(params) {
    const mode = params['hub.mode'];
    const token = params['hub.verify_token'];
    const challenge = params['hub.challenge'];

    if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
        console.log('✅ Webhook verified successfully');
        return { statusCode: 200, body: challenge };
    }
    console.warn('⚠️ Webhook verification failed — token mismatch');
    return { statusCode: 403, body: 'Forbidden' };
}

// Meta's payload shape: { entry: [ { changes: [ { value: { messages: [...] } } ] } ] }
function extractIncomingMessage(body) {
    const messages = body?.entry?.[0]?.changes?.[0]?.value?.messages;
    return messages && messages[0] ? messages[0] : null;
}

function parseJsonBody(event) {
    let raw = event.body || '{}';
    if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf-8');
    try { return JSON.parse(raw); } catch { return {}; }
}

async function handleApprove(customerId, pending) {
    console.log(`✅ ${customerId} approved content_id=${pending.contentId}`);
    const result = await invokeSync(POSTER_FUNCTION, {
        customer_id: customerId,
        created_at: pending.createdAt,
        content_id: pending.contentId,
        image_url: pending.imageUrl,
        caption: pending.caption,
        hashtags: pending.hashtags
    });

    if (result.success) {
        await sendWhatsAppText(customerId, `🎉 Posted! Your Instagram post is live.`);
    } else {
        await sendWhatsAppText(customerId, `⚠️ Sorry, posting failed: ${result.error || 'unknown error'}. We'll look into it.`);
    }
}

async function handleSkip(customerId, pending) {
    await updateContentStatus(customerId, pending.createdAt, 'skipped');
    await sendWhatsAppText(customerId, `👍 Skipped today's post. We'll have a new one for you tomorrow.`);
}

async function handleEdit(customerId, pending, notes) {
    if (!notes) {
        await sendWhatsAppText(customerId, `Tell me what to change — reply "EDIT make it shorter" or similar.`);
        return;
    }

    const businessInfo = await getBusinessInfo(customerId);
    const revised = await invokeSync(WRITER_FUNCTION, {
        customer_id: customerId,
        business_info: businessInfo || {},
        theme: pending.theme,
        angle: `${pending.theme} — but revise based on this feedback: "${notes}"`,
        platform: 'instagram'
    });

    if (!revised.success) {
        await sendWhatsAppText(customerId, `⚠️ Couldn't generate a revision right now, please try again shortly.`);
        return;
    }

    // The writer created a NEW record (new createdAt) — carry the pending
    // status and image forward onto that new record.
    await updateContentStatus(customerId, revised.created_at, 'pending_approval', pending.imageUrl);
    // The old draft is superseded — mark it so it doesn't also count as "pending".
    await updateContentStatus(customerId, pending.createdAt, 'superseded');

    const hashtagLine = (revised.hashtags || []).map(h => `#${h}`).join(' ');
    await sendWhatsAppText(customerId,
        `📋 Here's the revised version:\n\n${revised.caption}\n\n${hashtagLine}\n\n` +
        `Reply APPROVE to post this, EDIT <notes> to revise again, or SKIP.`
    );
}

async function getLatestPendingContent(customerId) {
    const response = await dynamodb.send(new QueryCommand({
        TableName: CONTENT_TABLE,
        KeyConditionExpression: 'customerId = :cid',
        FilterExpression: '#s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
            ':cid': { S: customerId },
            ':pending': { S: 'pending_approval' }
        },
        ScanIndexForward: false, // newest first
        Limit: 5 // filter is applied after the initial fetch, so grab a few and take the first match
    }));

    const item = (response.Items || [])[0];
    if (!item) return null;

    return {
        contentId: item.contentId?.S,
        createdAt: item.createdAt?.S,
        theme: item.theme?.S,
        caption: item.caption?.S,
        hashtags: item.hashtags?.S ? JSON.parse(item.hashtags.S) : [],
        imageUrl: item.imageUrl?.S
    };
}

async function updateContentStatus(customerId, createdAt, status, imageUrl) {
    let updateExpr = 'SET #s = :status';
    const attrValues = { ':status': { S: status } };
    if (imageUrl) {
        updateExpr += ', imageUrl = :img';
        attrValues[':img'] = { S: imageUrl };
    }
    await dynamodb.send(new UpdateItemCommand({
        TableName: CONTENT_TABLE,
        Key: { customerId: { S: customerId }, createdAt: { S: createdAt } },
        UpdateExpression: updateExpr,
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: attrValues
    }));
}

async function getBusinessInfo(customerId) {
    try {
        const response = await dynamodb.send(new GetItemCommand({
            TableName: MEMORY_TABLE,
            Key: { primaryKey: { S: customerId } }
        }));
        if (!response.Item) return null;
        return JSON.parse(response.Item.businessInfo?.S || '{}');
    } catch (err) {
        console.error(`DynamoDB error (${MEMORY_TABLE}):`, err);
        return null;
    }
}

async function invokeSync(functionName, payload) {
    const response = await lambda.send(new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify(payload))
    }));
    return JSON.parse(Buffer.from(response.Payload).toString('utf-8'));
}

// Sends a free-form text reply via Meta's Cloud API. Only valid because this
// is called in RESPONSE to a customer message — free text is allowed within
// the 24-hour customer-service window that a customer-initiated message opens.
async function sendWhatsAppText(toPhoneE164, text) {
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;

    if (!phoneNumberId || !accessToken) {
        console.warn('⚠️ WhatsApp env vars not set — cannot send reply message');
        return;
    }

    const payload = {
        messaging_product: 'whatsapp',
        to: toPhoneE164.replace(/^\+/, ''),
        type: 'text',
        text: { body: text }
    };

    await new Promise((resolve, reject) => {
        const body = JSON.stringify(payload);
        const req = https.request({
            hostname: 'graph.facebook.com',
            path: `/v21.0/${phoneNumberId}/messages`,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${accessToken}`,
                'Content-Length': Buffer.byteLength(body)
            }
        }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
                else reject(new Error(`WhatsApp API error ${res.statusCode}: ${data}`));
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}