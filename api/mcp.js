"use strict";

const { handleMcpJsonRpc } = require("../apps/control-plane/modules/mcp-api/mcp-server");
const { isAuthorizedAdmin } = require("../shared/security/crypto-utils");
require("./_bridge"); // ensures shims installed

module.exports = async (req, res) => {
  if (!isAuthorizedAdmin(req)) {
    return res.status(401).json({ error: "Unauthorized: valid ADMIN_API_KEY Bearer token required" });
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST JSON-RPC 2.0 required" });
  }
  try {
    const response = await handleMcpJsonRpc(req.body);
    return res.status(200).json(response);
  } catch (err) {
    console.error("[/api/mcp]", err);
    return res.status(500).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32603, message: err.message } });
  }
};
