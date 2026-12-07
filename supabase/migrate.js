"use strict";

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const { unmarshall } = require("@aws-sdk/util-dynamodb");

const REPO_ROOT = path.resolve(__dirname, "..");
const TABLE_SCHEMAS = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "shared/runtime/table-schemas.json"), "utf8")
);

async function main() {
  const connStr = process.env.DATABASE_URL;
  if (!connStr) {
    console.error("Missing DATABASE_URL in .env");
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: connStr,
    ssl: { rejectUnauthorized: false },
  });

  // 1. Apply schema SQL
  const migDir = path.join(__dirname, "migrations");
  const sqlFiles = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of sqlFiles) {
    const sql = fs.readFileSync(path.join(migDir, f), "utf8");
    console.log(`Applying migration: ${f}...`);
    await pool.query(sql);
  }

  // 2. Import exported DynamoDB JSON data
  const dataDir = path.join(REPO_ROOT, "infra/dynamodb/data");
  let totalImported = 0;

  for (const [tableName, schema] of Object.entries(TABLE_SCHEMAS)) {
    const dataFile = path.join(dataDir, `${tableName}.json`);
    if (!fs.existsSync(dataFile)) continue;

    const raw = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    const items = (raw.Items || []).map((it) => unmarshall(it));
    if (items.length === 0) {
      console.log(`  - ${tableName}: 0 items (schema ready)`);
      continue;
    }

    const { pk, sk } = schema;
    for (const item of items) {
      const pkVal = String(item[pk]);
      const skVal = sk ? String(item[sk] ?? "") : null;
      if (sk) {
        await pool.query(
          `INSERT INTO public."${tableName}" ("${pk}", "${sk}", data, updated_at)
           VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT ("${pk}", "${sk}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [pkVal, skVal, JSON.stringify(item)]
        );
      } else {
        await pool.query(
          `INSERT INTO public."${tableName}" ("${pk}", data, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT ("${pk}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [pkVal, JSON.stringify(item)]
        );
      }
      totalImported++;
    }
    console.log(`  ✓ ${tableName}: ${items.length} items migrated`);
  }

  console.log(`\n✅ Migration complete! Total items migrated to Supabase: ${totalImported}`);
  await pool.end();
}

main().catch((err) => {
  console.error("❌ Migration failed:", err);
  process.exit(1);
});
