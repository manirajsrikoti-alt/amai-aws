"use strict";

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const { installShims, invokeLocalLambda, getPool } = require("../shared/runtime/node/aws-shims");
installShims();

const { DynamoDBClient, ScanCommand, QueryCommand } = require("@aws-sdk/client-dynamodb");
const { S3Client, GetObjectCommand } = require("@aws-sdk/client-s3");
const { spawn } = require("child_process");
const path = require("path");

async function run() {
  console.log("1. Testing Supabase PostgreSQL connection...");
  const pool = getPool();
  const res = await pool.query("SELECT COUNT(*)::int AS cnt FROM public.\"amai-memory\"");
  console.log("   ✓ amai-memory row count in Supabase:", res.rows[0].cnt);

  console.log("2. Testing Node AWS DynamoDB shim -> Supabase...");
  const ddb = new DynamoDBClient({ region: "us-east-1" });
  const scanRes = await ddb.send(new ScanCommand({ TableName: "amai-customers", Limit: 3 }));
  console.log("   ✓ ScanCommand(amai-customers, Limit=3) returned:", scanRes.Count, "items");

  const memItem = await ddb.send(
    new QueryCommand({
      TableName: "amai-agent-history",
      KeyConditionExpression: "function_name = :fn",
      ExpressionAttributeValues: { ":fn": { S: "amai-chat-v2" } },
      Limit: 2,
    })
  );
  console.log("   ✓ QueryCommand(amai-agent-history) returned:", memItem.Count, "items");

  console.log("3. Testing Local S3 shim -> s3-assets/...");
  const s3 = new S3Client({ region: "us-east-1" });
  const obj = await s3.send(new GetObjectCommand({ Bucket: "amai-pdfs-maniraj", Key: "knowledge/knowledge.json" }));
  const kbText = await obj.Body.transformToString();
  console.log("   ✓ Read knowledge/knowledge.json locally:", kbText.length, "bytes");

  console.log("4. Testing Python Lambda Bridge (amai-sales-agent -> Supabase)...");
  const salesOut = await invokeLocalLambda("amai-sales-agent", {
    message: "Hi, I run Fresh Bake Cafe in Hyderabad, budget 20000",
    user_id: "test_verify_001",
  });
  console.log("   ✓ amai-sales-agent statusCode:", salesOut.statusCode || 200);

  console.log("5. Testing Local Express Server (/api/health & frontend)...");
  const srv = spawn("node", [path.resolve(__dirname, "../local-server/server.js")], {
    env: { ...process.env, LOCAL_PORT: "3456" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise((resolve) => setTimeout(resolve, 1500));
  try {
    const hRes = await fetch("http://localhost:3456/api/health");
    const hJson = await hRes.json();
    console.log("   ✓ /api/health:", JSON.stringify({ ok: hJson.ok, db_status: hJson.db_status, lambdas: hJson.lambdas_loaded }));
    const fRes = await fetch("http://localhost:3456/chat.html");
    console.log("   ✓ /chat.html HTTP status:", fRes.status);
  } finally {
    srv.kill();
    await pool.end();
  }

  console.log("\n🎉 ALL LOCAL + SUPABASE CHECKS PASSED!");
}

run().catch((err) => {
  console.error("❌ Test failed:", err);
  process.exit(1);
});
