"use strict";

const { generateMondayRoiReport } = require("../../apps/control-plane/modules/sales-closer/lead-closer");
const { isAuthorizedAdmin } = require("../../shared/security/crypto-utils");
require("../_bridge");

module.exports = async (req, res) => {
  if (!isAuthorizedAdmin(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const customerId = req.query.customerId;
    const days = parseInt(req.query.days || "7", 10);
    const out = await generateMondayRoiReport(customerId, days);
    return res.status(200).json(out);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
