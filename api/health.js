"use strict";

const { getPool, LAMBDA_REGISTRY } = require("./_bridge");

module.exports = async (req, res) => {
  let dbStatus = "disabled";
  if (process.env.DB_PROVIDER === "supabase") {
    try {
      const r = await getPool().query(
        "SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = 'public'"
      );
      dbStatus = `supabase_ok (${r.rows[0].cnt} tables)`;
    } catch (err) {
      dbStatus = `supabase_error: ${err.message}`;
    }
  }
  res.status(200).json({
    ok: true,
    runtime: "vercel",
    db_provider: process.env.DB_PROVIDER || "supabase",
    db_status: dbStatus,
    lambdas_registered: Object.keys(LAMBDA_REGISTRY).length,
  });
};
