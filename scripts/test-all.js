"use strict";

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const { installShims, invokeLocalLambda, getPool } = require("../shared/runtime/node/aws-shims");
installShims();

const { encryptToken, decryptToken, signOAuthState, verifyOAuthState, verifyMetaSignature } = require("../shared/security/crypto-utils");
const { renderStaticPost } = require("../apps/media-ml-worker/media/post-renderer");
const { renderReel } = require("../apps/media-ml-worker/media/reel-renderer");
const { handleMcpJsonRpc } = require("../apps/control-plane/modules/mcp-api/mcp-server");
const { scoreLeadHeuristic, generateMondayRoiReport } = require("../apps/control-plane/modules/sales-closer/lead-closer");
const { runFanOutBatch } = require("../apps/control-plane/modules/workflows/fanout-batch");

async function main() {
  console.log("=== 1. SECURITY HARDENING TESTS ===");
  const secret = "test-secret";
  const body = '{"entry":[]}';
  const validSig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
  assert.strictEqual(verifyMetaSignature(body, validSig, secret), true);
  assert.strictEqual(verifyMetaSignature(body, "sha256=deadbeef", secret), false);
  console.log("   ✓ Meta X-Hub-Signature-256 verification passed");

  // WhatsApp Lambda rejects invalid signature
  const waHandler = require("../lambdas/voice-and-messaging/amai-whatsapp-approval/index").handler;
  const badWa = await waHandler({ httpMethod: "POST", headers: { "x-hub-signature-256": "sha256=bad" }, body: "{}" });
  assert.strictEqual(badWa.statusCode, 401);
  console.log("   ✓ amai-whatsapp-approval rejects bad signature (401)");

  // Auth Handler escapes XSS & rejects forged state
  const authHandler = require("../lambdas/core/amai-auth-handler/index").handler;
  const xssRes = await authHandler({
    queryStringParameters: { error: "access_denied", error_description: "<script>alert(1)</script>" },
  });
  assert(!xssRes.body.includes("<script>alert(1)</script>"), "XSS payload must be escaped");
  assert(xssRes.body.includes("&lt;script&gt;"), "Escaped tag expected");
  const badStateRes = await authHandler({ queryStringParameters: { code: "abc", state: "forged_phone" } });
  assert.strictEqual(badStateRes.statusCode, 400);
  console.log("   ✓ amai-auth-handler escapes XSS and rejects forged OAuth state (400)");

  // Signed OAuth state + token encryption roundtrip
  const st = signOAuthState("+919876543210");
  assert.strictEqual(verifyOAuthState(st), "+919876543210");
  const enc = encryptToken("IG_TOKEN_ABC123");
  assert(enc.startsWith("enc:v1:"));
  assert.strictEqual(decryptToken(enc), "IG_TOKEN_ABC123");
  console.log("   ✓ Signed OAuth state & AES-256-GCM token encryption roundtrip passed");

  console.log("\n=== 2. CONTROL PLANE & MCP TESTS ===");
  const toolsList = await handleMcpJsonRpc({ id: 1, method: "tools/list" });
  assert(toolsList.result.tools.length >= 6);
  const roiRpc = await handleMcpJsonRpc({ id: 2, method: "tools/call", params: { name: "get_roi_report", arguments: { customer_id: "+919999999999", days: 7 } } });
  assert(roiRpc.result.content[0].text.includes("whatsapp_summary"));
  const leadCheck = scoreLeadHeuristic("Kitna price hai and can I book a slot today?");
  assert.strictEqual(leadCheck.label, "hot");
  const fanoutDry = await runFanOutBatch({ dryRun: true });
  assert.strictEqual(fanoutDry.success, true);
  console.log("   ✓ MCP JSON-RPC, Lead Closer heuristic, ROI report, and Fan-Out batch passed");

  console.log("\n=== 3. MEDIA ENGINE TESTS (PNG + FFmpeg REEL) ===");
  const postOut = await renderStaticPost({
    customer_id: "test_smoke",
    business_name: "Tea Sea Cafe",
    headline: "Weekend Filter Coffee + Bun Combo",
    offer_badge: "ONLY ₹149",
    cta: "DM COMBO to order",
  });
  assert(postOut.bytes > 10000 && fs.existsSync(postOut.output_path));
  console.log("   ✓ Static PNG poster rendered:", postOut.bytes, "bytes ->", postOut.url);

  const reelOut = await renderReel({
    customer_id: "test_smoke",
    business_name: "Tea Sea Cafe",
    hook_text: "Best Filter Coffee in Hyderabad",
    cta_text: "Visit Today!",
    source_path: postOut.output_path,
    duration_sec: 3,
  });
  assert(reelOut.bytes > 10000 && fs.existsSync(reelOut.output_path));
  console.log("   ✓ Vertical 1080x1920 MP4 Reel rendered:", reelOut.bytes, "bytes ->", reelOut.url);

  // Clean up test rendered media files
  try { fs.unlinkSync(postOut.output_path); fs.unlinkSync(reelOut.output_path); } catch {}

  console.log("\n=== 4. ML SERVICE TRAINING & INFERENCE TESTS ===");
  const pyCheck = spawnSync("python3", [
    "-c",
    "import sys; sys.path.insert(0, 'apps/media-ml-worker/ml'); "
    + "from train_models import train_all; m = train_all(); "
    + "from fastapi.testclient import TestClient; from app import app; c = TestClient(app); "
    + "r1 = c.post('/score/post', json={'is_reel':1,'caption':'Flat 20% off today! DM to book','hashtag_count':8}).json(); "
    + "r2 = c.post('/score/lead', json={'message':'What is the price to book a table?'}).json(); "
    + "r3 = c.post('/score/churn', json={'approvals_14d':1,'leads_14d':0,'posts_14d':1,'days_inactive':20}).json(); "
    + "r4 = c.post('/forecast/demand', json={'city':'Hyderabad','industry':'bakery','horizon_days':7}).json(); "
    + "r5 = c.post('/bandit/pick', json={'arms':[{'name':'offer','successes':8,'failures':2},{'name':'bts','successes':2,'failures':5}]}).json(); "
    + "assert 'score_0_100' in r1 and r2['intent_label']=='hot' and r3['risk_tier']=='high' and len(r4['forecast'])==7 and r5['selected_arm'] in ('offer','bts'); "
    + "print('ML OK:', r1['score_0_100'], r2['intent_label'], r3['risk_tier'], r4['peak_day'])"
  ], { cwd: path.resolve(__dirname, ".."), env: { ...process.env, OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1" }, encoding: "utf8", timeout: 120000 });
  if (pyCheck.status !== 0) {
    throw new Error("ML test failed: " + (pyCheck.stderr || pyCheck.stdout));
  }
  console.log("   ✓", pyCheck.stdout.trim().split("\n").pop());

  await getPool().end();
  console.log("\n🎉 ALL SECURITY, CONTROL PLANE, MEDIA, AND ML TESTS PASSED!");
}

main().catch((err) => {
  console.error("❌ Suite failed:", err);
  process.exit(1);
});
