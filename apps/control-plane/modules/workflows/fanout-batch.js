"use strict";

const crypto = require("crypto");
const { getPool, invokeLocalLambda } = require("../../../../shared/runtime/node/aws-shims");

/**
 * Checks per-tenant monthly quota against amai-usage-ledger before running paid generation.
 */
async function checkAndRecordUsage(customerId, category, units = 1, estimatedCostUsd = 0.01) {
  const pool = getPool();
  const monthKey = new Date().toISOString().slice(0, 7); // YYYY-MM

  // Check blueprint quota if present
  const bpRes = await pool.query(
    `SELECT quotas FROM public."amai-blueprints" WHERE "customerId" = $1 LIMIT 1`,
    [customerId]
  );
  const quotas = bpRes.rows[0]?.quotas || { monthly_ai_videos: 8, daily_posts: 2 };

  if (category === "ai_video") {
    const usedRes = await pool.query(
      `SELECT COALESCE(SUM(units), 0)::numeric AS total FROM public."amai-usage-ledger"
       WHERE "customerId" = $1 AND category = 'ai_video' AND "monthKey" = $2`,
      [customerId, monthKey]
    );
    const used = Number(usedRes.rows[0]?.total || 0);
    const limit = Number(quotas.monthly_ai_videos ?? 8);
    if (used + units > limit) {
      return { allowed: false, reason: `Monthly AI video quota reached (${used}/${limit})` };
    }
  }

  const usageId = `usg_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  await pool.query(
    `INSERT INTO public."amai-usage-ledger" ("usageId", "customerId", category, units, "estimatedCostUsd", "monthKey", data)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [usageId, customerId, category, units, estimatedCostUsd, monthKey, JSON.stringify({ recordedAt: new Date().toISOString() })]
  );
  return { allowed: true, usageId };
}

/**
 * Fan-out daily batch dispatcher with bounded concurrency and per-tenant error isolation.
 */
async function runFanOutBatch({ concurrency = 5, dryRun = false } = {}) {
  const pool = getPool();
  const usersRes = await pool.query(`SELECT "userId" FROM public."amai-user-tokens"`);
  const users = usersRes.rows.map((r) => r.userId).filter((id) => id && id !== "test_user_001");

  const results = [];
  const queue = [...users];

  async function worker() {
    while (queue.length > 0) {
      const customerId = queue.shift();
      if (!customerId) break;
      try {
        const quota = await checkAndRecordUsage(customerId, "daily_batch", 1, 0.005);
        if (!quota.allowed) {
          results.push({ customerId, skipped: true, reason: quota.reason });
          continue;
        }
        if (dryRun) {
          results.push({ customerId, dryRun: true, status: "queued" });
          continue;
        }
        const out = await invokeLocalLambda("amai-daily-batch", { customer_id: customerId });
        results.push({ customerId, success: true, out });
      } catch (err) {
        results.push({ customerId, success: false, error: err.message });
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, users.length)) }, () => worker());
  await Promise.all(workers);

  return {
    success: true,
    total_users: users.length,
    concurrency,
    results,
  };
}

module.exports = {
  checkAndRecordUsage,
  runFanOutBatch,
};
