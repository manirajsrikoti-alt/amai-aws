"use strict";

const { invokeLocalLambda, getPool } = require("../../../../shared/runtime/node/aws-shims");
const { generateMondayRoiReport, handleInboundLead } = require("../sales-closer/lead-closer");
const { renderStaticPost } = require("../../../media-ml-worker/media/post-renderer");
const { renderReel } = require("../../../media-ml-worker/media/reel-renderer");
const { ingestMediaAsset } = require("../../../media-ml-worker/media/media-vault");

const MCP_TOOLS = [
  {
    name: "competitor_audit",
    description: "Analyze local competitors and market gaps for an SMB in a city.",
    inputSchema: {
      type: "object",
      required: ["business_name", "business_type", "city"],
      properties: {
        business_name: { type: "string" },
        business_type: { type: "string" },
        city: { type: "string" },
        products: { type: "string" },
      },
    },
  },
  {
    name: "upload_media_asset",
    description: "Register and tag a shop photo or video clip into the customer's Media Vault.",
    inputSchema: {
      type: "object",
      required: ["customer_id", "filename"],
      properties: {
        customer_id: { type: "string" },
        filename: { type: "string" },
        media_type: { type: "string", enum: ["image", "video"] },
        base64_data: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "generate_post",
    description: "Render a branded 1080x1350 static Instagram post PNG with crisp typography & offer badge.",
    inputSchema: {
      type: "object",
      required: ["customer_id", "headline"],
      properties: {
        customer_id: { type: "string" },
        business_name: { type: "string" },
        headline: { type: "string" },
        offer_badge: { type: "string" },
        cta: { type: "string" },
        brand_color: { type: "string" },
      },
    },
  },
  {
    name: "generate_reel",
    description: "Render a 1080x1920 vertical MP4 Reel from a shop photo/clip, hook text, and CTA.",
    inputSchema: {
      type: "object",
      required: ["customer_id", "hook_text"],
      properties: {
        customer_id: { type: "string" },
        hook_text: { type: "string" },
        cta_text: { type: "string" },
        source_path: { type: "string" },
        duration_sec: { type: "number" },
      },
    },
  },
  {
    name: "get_roi_report",
    description: "Return closed-loop reach, leads, bookings, and revenue ROI summary for a customer.",
    inputSchema: {
      type: "object",
      required: ["customer_id"],
      properties: {
        customer_id: { type: "string" },
        days: { type: "number" },
      },
    },
  },
  {
    name: "upsert_client_blueprint",
    description: "Create or update a field-deployed Client Blueprint (brandKit, connectors, quotas, approvalMode).",
    inputSchema: {
      type: "object",
      required: ["customer_id", "vertical"],
      properties: {
        customer_id: { type: "string" },
        vertical: { type: "string" },
        brand_kit: { type: "object" },
        connectors: { type: "object" },
        quotas: { type: "object" },
        approval_mode: { type: "string" },
      },
    },
  },
];

async function executeMcpTool(name, args = {}) {
  switch (name) {
    case "competitor_audit":
      return await invokeLocalLambda("amai-competitor-agent", args);
    case "upload_media_asset":
      return await ingestMediaAsset(args);
    case "generate_post":
      return await renderStaticPost(args);
    case "generate_reel":
      return await renderReel(args);
    case "get_roi_report":
      return await generateMondayRoiReport(args.customer_id, args.days || 7);
    case "upsert_client_blueprint": {
      const pool = getPool();
      await pool.query(
        `INSERT INTO public."amai-blueprints" ("customerId", vertical, "brandKit", connectors, quotas, "approvalMode", data, updated_at)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7::jsonb, NOW())
         ON CONFLICT ("customerId") DO UPDATE SET
           vertical = EXCLUDED.vertical,
           "brandKit" = EXCLUDED."brandKit",
           connectors = EXCLUDED.connectors,
           quotas = EXCLUDED.quotas,
           "approvalMode" = EXCLUDED."approvalMode",
           data = EXCLUDED.data,
           updated_at = NOW()`,
        [
          args.customer_id,
          args.vertical || "local_smb",
          JSON.stringify(args.brand_kit || {}),
          JSON.stringify(args.connectors || {}),
          JSON.stringify(args.quotas || { monthly_ai_videos: 4, daily_posts: 1 }),
          args.approval_mode || "whatsapp",
          JSON.stringify(args),
        ]
      );
      return { success: true, customer_id: args.customer_id, vertical: args.vertical };
    }
    case "handle_inbound_lead":
      return await handleInboundLead(args);
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

async function handleMcpJsonRpc(rpcBody) {
  const { id = null, method, params = {} } = rpcBody || {};
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        serverInfo: { name: "amai-mcp-server", version: "1.0.0" },
        capabilities: { tools: {} },
      },
    };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }
  if (method === "tools/call") {
    const out = await executeMcpTool(params.name, params.arguments || {});
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      },
    };
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

module.exports = {
  MCP_TOOLS,
  executeMcpTool,
  handleMcpJsonRpc,
};
