"use strict";

const { invokeLocalLambda, sendResult } = require("../_bridge");

module.exports = async (req, res) => {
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
