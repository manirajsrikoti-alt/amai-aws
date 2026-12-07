"use strict";

const { invokeLocalLambda, toEvent, sendResult } = require("../../_bridge");

module.exports = async (req, res) => {
  try {
    const out = await invokeLocalLambda("amai-whatsapp-approval", toEvent(req));
    return sendResult(res, out);
  } catch (err) {
    console.error("[vercel /api/whatsapp/approval]", err);
    return res.status(500).json({ error: err.message });
  }
};
