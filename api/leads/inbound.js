"use strict";

const { handleInboundLead } = require("../../apps/control-plane/modules/sales-closer/lead-closer");
const { isAuthorizedAdmin } = require("../../shared/security/crypto-utils");
require("../_bridge");

module.exports = async (req, res) => {
  if (!isAuthorizedAdmin(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  try {
    const out = await handleInboundLead(req.body || {});
    return res.status(200).json(out);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
};
