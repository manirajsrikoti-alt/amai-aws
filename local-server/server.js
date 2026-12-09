"use strict";

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const { installShims, invokeLocalLambda, LAMBDA_REGISTRY, getPool } = require("../shared/runtime/node/aws-shims");
const { isAuthorizedAdmin, signOAuthState } = require("../shared/security/crypto-utils");
const { handleMcpJsonRpc } = require("../apps/control-plane/modules/mcp-api/mcp-server");
const { handleInboundLead, generateMondayRoiReport } = require("../apps/control-plane/modules/sales-closer/lead-closer");
const { runFanOutBatch } = require("../apps/control-plane/modules/workflows/fanout-batch");
installShims();

const express = require("express");
const cors = require("cors");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const PORT = parseInt(process.env.LOCAL_PORT || "3000", 10);

const app = express();
app.use(cors());
app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true }));

// Simple sliding-window per-IP rate limiter for /api/chat
const _rateHits = new Map();
function chatRateLimit(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxReq = parseInt(process.env.CHAT_RATE_LIMIT_PER_MIN || "30", 10);
  const hits = (_rateHits.get(ip) || []).filter((t) => now - t < windowMs);
  if (hits.length >= maxReq) {
    return res.status(429).json({ error: "Rate limit exceeded. Please wait a minute." });
  }
  hits.push(now);
  _rateHits.set(ip, hits);
  return next();
}

// Static Frontend + Local S3 assets (exclude private strategies unless accessed via signed/local dev route)
app.use("/", express.static(path.join(REPO_ROOT, "frontend")));
app.use("/s3", express.static(path.join(REPO_ROOT, "s3-assets")));

function toApiGatewayEvent(req) {
  return {
    httpMethod: req.method,
    path: req.path,
    headers: req.headers,
    queryStringParameters: req.query || {},
    body:
      req.method === "GET" || req.method === "HEAD"
        ? null
        : req.rawBody
        ? req.rawBody.toString("utf8")
        : JSON.stringify(req.body || {}),
    requestContext: { http: { method: req.method, path: req.path } },
  };
}

function sendLambdaResponse(res, result) {
  if (result && typeof result === "object" && "statusCode" in result) {
    if (result.headers) {
      for (const [k, v] of Object.entries(result.headers)) {
        res.setHeader(k, v);
      }
    }
    const status = result.statusCode || 200;
    const body = result.body;
    if (typeof body === "string") {
      try {
        return res.status(status).json(JSON.parse(body));
      } catch {
        return res.status(status).send(body);
      }
    }
    return res.status(status).json(body ?? {});
  }
  return res.json(result ?? {});
}

// Health check
app.get("/api/health", async (_req, res) => {
  let dbStatus = "disabled";
  if (process.env.DB_PROVIDER === "supabase") {
    try {
      const pool = getPool();
      const r = await pool.query(
        "SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = 'public'"
      );
      dbStatus = `supabase_ok (${r.rows[0].cnt} tables)`;
    } catch (err) {
      dbStatus = `supabase_error: ${err.message}`;
    }
  }
  res.json({
    ok: true,
    db_provider: process.env.DB_PROVIDER,
    storage_provider: process.env.STORAGE_PROVIDER,
    db_status: dbStatus,
    lambdas_loaded: Object.keys(LAMBDA_REGISTRY).length,
    lambdas: Object.keys(LAMBDA_REGISTRY).sort(),
  });
});

// Primary Chat Endpoint (supports optional ?stream=1 SSE mode)
app.all(["/api/chat", "/prod/chat", "/chat"], chatRateLimit, async (req, res) => {
  try {
    if (req.query.stream === "1" && req.method === "POST") {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.write(`event: progress\ndata: ${JSON.stringify({ stage: "orchestrating", message: "Analyzing your business..." })}\n\n`);
      const out = await invokeLocalLambda("amai-orchestrator-agent", toApiGatewayEvent(req));
      const payload = typeof out?.body === "string" ? JSON.parse(out.body) : out;
      res.write(`event: complete\ndata: ${JSON.stringify(payload)}\n\n`);
      return res.end();
    }
    const out = await invokeLocalLambda("amai-orchestrator-agent", toApiGatewayEvent(req));
    return sendLambdaResponse(res, out);
  } catch (err) {
    console.error("[/api/chat]", err);
    return res.status(500).json({ error: err.message });
  }
});

// Streamable HTTP MCP Server + REST Endpoints
app.post("/api/mcp", async (req, res) => {
  if (!isAuthorizedAdmin(req)) return res.status(401).json({ error: "Unauthorized" });
  try {
    return res.json(await handleMcpJsonRpc(req.body));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/leads/inbound", async (req, res) => {
  if (!isAuthorizedAdmin(req)) return res.status(401).json({ error: "Unauthorized" });
  try {
    return res.json(await handleInboundLead(req.body || {}));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.get("/api/roi/:customerId", async (req, res) => {
  if (!isAuthorizedAdmin(req)) return res.status(401).json({ error: "Unauthorized" });
  try {
    return res.json(await generateMondayRoiReport(req.params.customerId, parseInt(req.query.days || "7", 10)));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/workflows/daily-fanout", async (req, res) => {
  if (!isAuthorizedAdmin(req)) return res.status(401).json({ error: "Unauthorized" });
  try {
    return res.json(await runFanOutBatch(req.body || {}));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Instagram OAuth Start (returns signed state URL)
app.get("/api/auth/instagram/start", (req, res) => {
  const phone = String(req.query.phone || "").trim();
  if (!phone) return res.status(400).json({ error: "phone is required" });
  const appId = process.env.APP_ID || "886379964066320";
  const redirectUri = `http://localhost:${PORT}/api/auth/instagram/callback`;
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "instagram_business_basic,instagram_business_content_publish",
    state: signOAuthState(phone),
  });
  return res.json({
    auth_url: `https://www.instagram.com/oauth/authorize?${params.toString()}`,
    redirect_uri: redirectUri,
  });
});

// Instagram OAuth Callback
app.get(
  ["/api/auth/instagram/callback", "/prod/auth/instagram/callback", "/auth/instagram/callback"],
  async (req, res) => {
    try {
      const out = await invokeLocalLambda("amai-auth-handler", toApiGatewayEvent(req));
      return sendLambdaResponse(res, out);
    } catch (err) {
      console.error("[/api/auth/instagram/callback]", err);
      return res.status(500).json({ error: err.message });
    }
  }
);

// WhatsApp Approval Webhook (signature verified inside Lambda)
app.all(["/api/whatsapp/approval", "/whatsapp/approval"], async (req, res) => {
  try {
    const out = await invokeLocalLambda("amai-whatsapp-approval", toApiGatewayEvent(req));
    return sendLambdaResponse(res, out);
  } catch (err) {
    console.error("[/api/whatsapp/approval]", err);
    return res.status(500).json({ error: err.message });
  }
});

// Phone Call Request
app.post(["/api/initiate-call", "/initiate-call"], async (req, res) => {
  const hasAdmin = isAuthorizedAdmin(req);
  const body = req.body || {};
  if (!hasAdmin && (!body.phone || !body.business)) {
    return res.status(401).json({ error: "Unauthorized or missing required call fields" });
  }
  try {
    const out = await invokeLocalLambda("amai-chime-call", toApiGatewayEvent(req));
    return sendLambdaResponse(res, out);
  } catch (err) {
    console.error("[/api/initiate-call]", err);
    return res.status(500).json({ error: err.message });
  }
});

// Admin-protected Generic Local Lambda Invoker
app.post("/api/lambda/:name", async (req, res) => {
  if (!isAuthorizedAdmin(req)) {
    return res.status(401).json({ error: "Unauthorized: valid ADMIN_API_KEY Bearer token required" });
  }
  try {
    const out = await invokeLocalLambda(req.params.name, req.body || {});
    return sendLambdaResponse(res, out);
  } catch (err) {
    console.error(`[/api/lambda/${req.params.name}]`, err);
    return res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`\n🚀 AMAI Local Stack running at http://localhost:${PORT}`);
  console.log(`   Frontend:  http://localhost:${PORT}/index.html`);
  console.log(`   Chat UI:   http://localhost:${PORT}/chat.html`);
  console.log(`   Health:    http://localhost:${PORT}/api/health`);
  console.log(`   DB Mode:   ${process.env.DB_PROVIDER} | Storage: ${process.env.STORAGE_PROVIDER}\n`);
});
