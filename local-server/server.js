"use strict";

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const { installShims, invokeLocalLambda, LAMBDA_REGISTRY, getPool } = require("../shared/runtime/node/aws-shims");
installShims();

const express = require("express");
const cors = require("cors");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const PORT = parseInt(process.env.LOCAL_PORT || "3000", 10);

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// Static Frontend + Local S3 assets
app.use("/", express.static(path.join(REPO_ROOT, "frontend")));
app.use("/s3", express.static(path.join(REPO_ROOT, "s3-assets")));

// Helper to translate Express req -> API Gateway Lambda proxy event
function toApiGatewayEvent(req) {
  return {
    httpMethod: req.method,
    path: req.path,
    headers: req.headers,
    queryStringParameters: req.query || {},
    body: req.method === "GET" || req.method === "HEAD" ? null : JSON.stringify(req.body || {}),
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

// Health check (Supabase + local Lambda registry)
app.get("/api/health", async (req, res) => {
  let dbStatus = "disabled";
  if (process.env.DB_PROVIDER === "supabase") {
    try {
      const pool = getPool();
      const r = await pool.query("SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = 'public'");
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

// Primary Chat Endpoint (matches API Gateway /prod/chat -> amai-orchestrator-agent)
app.all(["/api/chat", "/prod/chat", "/chat"], async (req, res) => {
  try {
    const out = await invokeLocalLambda("amai-orchestrator-agent", toApiGatewayEvent(req));
    return sendLambdaResponse(res, out);
  } catch (err) {
    console.error("[/api/chat]", err);
    return res.status(500).json({ error: err.message });
  }
});

// Instagram OAuth Callback (matches /auth/instagram/callback & Function URL -> amai-auth-handler)
app.get(["/api/auth/instagram/callback", "/prod/auth/instagram/callback", "/auth/instagram/callback"], async (req, res) => {
  try {
    const out = await invokeLocalLambda("amai-auth-handler", toApiGatewayEvent(req));
    return sendLambdaResponse(res, out);
  } catch (err) {
    console.error("[/api/auth/instagram/callback]", err);
    return res.status(500).json({ error: err.message });
  }
});

// WhatsApp Approval Webhook (matches Function URL -> amai-whatsapp-approval)
app.all(["/api/whatsapp/approval", "/whatsapp/approval"], async (req, res) => {
  try {
    const out = await invokeLocalLambda("amai-whatsapp-approval", toApiGatewayEvent(req));
    return sendLambdaResponse(res, out);
  } catch (err) {
    console.error("[/api/whatsapp/approval]", err);
    return res.status(500).json({ error: err.message });
  }
});

// Phone Call Request (matches phone_call.html -> amai-chime-call)
app.post(["/api/initiate-call", "/initiate-call"], async (req, res) => {
  try {
    const out = await invokeLocalLambda("amai-chime-call", toApiGatewayEvent(req));
    return sendLambdaResponse(res, out);
  } catch (err) {
    console.error("[/api/initiate-call]", err);
    return res.status(500).json({ error: err.message });
  }
});

// Generic local Lambda invoker for all 28 Lambdas (e.g. POST /api/lambda/amai-daily-batch)
app.post("/api/lambda/:name", async (req, res) => {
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
