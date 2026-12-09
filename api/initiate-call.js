"use strict";

const { invokeLocalLambda, toEvent, sendResult } = require("./_bridge");
const { isAuthorizedAdmin } = require("../shared/security/crypto-utils");

module.exports = async (req, res) => {
  // Allow either valid admin token OR valid phone_call request payload (rate-limited by phone)
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  const hasAdmin = isAuthorizedAdmin(req);
  const body = req.body || {};
  if (!hasAdmin && (!body.phone || !body.business)) {
    return res.status(401).json({ error: "Unauthorized or missing required call fields (phone, business)" });
  }
  try {
    const out = await invokeLocalLambda("amai-chime-call", toEvent(req));
    return sendResult(res, out);
  } catch (err) {
    console.error("[vercel /api/initiate-call]", err);
    return res.status(500).json({ error: err.message });
  }
};
