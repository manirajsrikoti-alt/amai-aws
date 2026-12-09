"use strict";

const { invokeLocalLambda, sendResult } = require("../_bridge");
const { isAuthorizedAdmin } = require("../../shared/security/crypto-utils");

module.exports = async (req, res) => {
  if (!isAuthorizedAdmin(req)) {
    return res.status(401).json({ error: "Unauthorized: valid ADMIN_API_KEY Bearer token required" });
  }
  try {
    const fnName = req.query.name;
    if (!fnName) return res.status(400).json({ error: "Missing lambda name" });
    const out = await invokeLocalLambda(fnName, req.body || {});
    return sendResult(res, out);
  } catch (err) {
    console.error("[vercel /api/lambda]", err);
    return res.status(500).json({ error: err.message });
  }
};
