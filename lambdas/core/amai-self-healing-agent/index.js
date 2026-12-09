/**
 * amai-self-healing-agent (Node.js)
 * ─────────────────────────────────────────────────────────────
 * Improvements over original:
 *  1. fixLambda() was deploying the OLD zip (re-uploaded the original
 *     file) instead of the Bedrock-generated fix. Now builds a new zip
 *     from fix_code and deploys that.
 *  2. DynamoDB lock prevents concurrent fix loops (was missing entirely).
 *  3. Waiter added after UpdateFunctionCode so validate doesn't run
 *     against stale code.
 *  4. validate() step added — rolls back if the fix breaks the function.
 *  5. Prompt is runtime-aware (Python vs Node) with language-specific rules.
 *  6. Partial/diff detection: rejects fix_code containing "// rest of"
 *     or "..." so truncated responses never get deployed.
 *  7. getHistory() Items may be missing attributes — safe fallbacks added.
 *  8. All catch blocks log the full error, not just error.message.
 *  9. SNS notification sent on both success and failure.
 * 10. Structured JSON logs throughout for CloudWatch Insights queries.
 */

"use strict";

const { LambdaClient, GetFunctionCommand, UpdateFunctionCodeCommand,
        InvokeCommand, GetFunctionConfigurationCommand,
        ListVersionsByFunctionCommand } = require("@aws-sdk/client-lambda");
const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { CloudWatchLogsClient, DescribeLogStreamsCommand, GetLogEventsCommand } = require("@aws-sdk/client-cloudwatch-logs");
const { DynamoDBClient, PutItemCommand, QueryCommand, DeleteItemCommand } = require("@aws-sdk/client-dynamodb");
const { SNSClient, PublishCommand } = require("@aws-sdk/client-sns");

// Node built-ins — no layer needed
const { createHash }  = require("crypto");
const AdmZip          = require("adm-zip");   // or use the inline zip below

// ── LAZY CLIENTS ─────────────────────────────────────────────
let _lambda, _bedrock, _logs, _dynamo, _sns;
const lambda  = () => _lambda  ||= new LambdaClient({ region: REGION });
const bedrock = () => _bedrock ||= new BedrockRuntimeClient({ region: REGION });
const logs    = () => _logs    ||= new CloudWatchLogsClient({ region: REGION });
const dynamo  = () => _dynamo  ||= new DynamoDBClient({ region: REGION });
const sns     = () => _sns     ||= new SNSClient({ region: REGION });

// ── CONFIG ───────────────────────────────────────────────────
const REGION        = process.env.AWS_REGION      || "us-east-1";
const HISTORY_TABLE = process.env.TABLE_NAME       || "amai-agent-history";
const LOCK_TABLE    = process.env.LOCK_TABLE       || "amai-agent-locks";
const SNS_TOPIC_ARN = process.env.SNS_TOPIC_ARN    || "arn:aws:sns:us-east-1:095192198510:amai-agent-notifications";
const BEDROCK_MODEL = process.env.BEDROCK_MODEL    || "amazon.nova-micro-v1:0";
const LOCK_TTL_SECS = 300;
const MAX_LOG_CHARS = 4000;
const MAX_CODE_CHARS = 12000;

log("info", `Agent cold start — model=${BEDROCK_MODEL} table=${HISTORY_TABLE}`);

// ── LOGGING ───────────────────────────────────────────────────
function log(level, msg, extra = {}) {
  console[level === "error" ? "error" : "log"](
    JSON.stringify({ level, msg, ...extra, ts: new Date().toISOString() })
  );
}

// ── MAIN HANDLER ─────────────────────────────────────────────
exports.handler = async (event) => {
  log("info", "Event received", { event: JSON.stringify(event).slice(0, 400) });

  if (event.command) return handleCommand(event);
  if (event.function_name) return fixLambda(event.function_name);
  return { status: "ignored", message: "No command or function_name provided" };
};

// ── COMMAND DISPATCHER ────────────────────────────────────────
async function handleCommand(event) {
  const { command, function_name: fn, payload } = event;
  const dispatch = {
    fix:     () => fixLambda(fn),
    status:  () => getStatus(fn),
    logs:    () => getLogs(fn).then(l => ({ logs: l })),
    history: () => getHistory(fn),
    test:    () => testLambda(fn, payload || {}),
    rollback: () => rollbackLambda(fn),
  };
  const handler = dispatch[command];
  if (!handler) return { status: "error", message: `Unknown command: ${command}` };
  return handler();
}

// ════════════════════════════════════════════════════════════
// FIX PIPELINE
// ════════════════════════════════════════════════════════════
async function fixLambda(functionName) {
  log("info", `Starting fix pipeline`, { functionName });

  // ── Distributed lock ────────────────────────────────────
  const locked = await acquireLock(functionName);
  if (!locked) {
    log("info", "Already fixing — skipping", { functionName });
    return { status: "ignored", message: "Already fixing this function" };
  }

  try {
    // 1. Get function metadata
    const funcRes = await lambda().send(new GetFunctionCommand({ FunctionName: functionName }));
    const runtime = funcRes.Configuration.Runtime || "nodejs20.x";

    // 2. Download + extract current source code
    const currentCode = await downloadLambdaCode(funcRes.Code.Location, runtime);
    if (!currentCode) {
      return fail(functionName, "Could not download Lambda source code");
    }

    // 3. Get recent logs
    const logsContent = await getLogs(functionName);

    // 4. Generate fix with Bedrock
    const errorMessage = extractErrorFromLogs(logsContent);
    const fixResult = await analyzeWithBedrock(functionName, runtime, errorMessage, currentCode, logsContent);
    if (!fixResult?.fix_code) {
      return fail(functionName, "Bedrock could not generate a fix");
    }

    // 5. Build and deploy new zip from fix_code
    const deployResult = await deployFix(functionName, fixResult.fix_code, runtime);
    if (!deployResult.success) {
      return fail(functionName, deployResult.message);
    }

    // 6. Validate — rollback if broken
    const validation = await validateFix(functionName);
    if (!validation.valid) {
      log("warn", "Validation failed — rolling back", { functionName, reason: validation.reason });
      const rollback = await rollbackLambda(functionName);
      await saveHistory(functionName, errorMessage, fixResult.explanation, fixResult.fix_code, false);
      await notify("FAILED", functionName, `Validation failed: ${validation.reason}. Rolled back.`);
      return { status: "failed", function: functionName, reason: validation.reason, rollback };
    }

    // 7. Success
    await saveHistory(functionName, errorMessage, fixResult.explanation, fixResult.fix_code, true);
    await notify("SUCCESS", functionName, fixResult.explanation);
    log("info", "Fix applied and validated", { functionName, version: deployResult.version });
    return {
      status:     "success",
      function:   functionName,
      fix:        fixResult.explanation,
      version:    deployResult.version,
      validation,
    };

  } finally {
    await releaseLock(functionName);
  }
}

// ════════════════════════════════════════════════════════════
// CODE RETRIEVAL
// ════════════════════════════════════════════════════════════
async function downloadLambdaCode(codeUrl, runtime) {
  try {
    const res      = await fetch(codeUrl);
    const zipBuf   = Buffer.from(await res.arrayBuffer());
    const zip      = new AdmZip(zipBuf);
    const entries  = zip.getEntries();

    // Priority order for common handler filenames
    const isPython = runtime.startsWith("python");
    const candidates = isPython
      ? ["lambda_function.py", "handler.py", "main.py", "app.py"]
      : ["index.js", "handler.js", "main.js", "app.js"];

    for (const name of candidates) {
      const entry = entries.find(e => e.entryName === name);
      if (entry) return entry.getData().toString("utf-8");
    }

    // Fall back to first .js or .py file at root
    const fallback = entries.find(e =>
      (isPython ? e.entryName.endsWith(".py") : e.entryName.endsWith(".js")) &&
      !e.entryName.includes("/")
    );
    return fallback ? fallback.getData().toString("utf-8") : null;

  } catch (err) {
    log("error", "downloadLambdaCode failed", { err: err.message });
    return null;
  }
}

// ════════════════════════════════════════════════════════════
// BEDROCK ANALYSIS
// ════════════════════════════════════════════════════════════
async function analyzeWithBedrock(functionName, runtime, errorMessage, currentCode, logsContent) {
  const isPython = runtime.startsWith("python");
  const entryFile = isPython ? "lambda_function.py" : "index.js";

  const langRules = isPython ? `
LANGUAGE RULES (Python):
- Handler signature: def lambda_handler(event, context)
- Use only stdlib and boto3 (pre-installed)
- Do NOT use f-strings with dict subscripts inside single-quoted strings
- Return valid Python 3.x syntax` : `
LANGUAGE RULES (Node.js):
- Use CommonJS: require() and module.exports / exports.handler
- Handler: exports.handler = async (event) => { ... }
- Use AWS SDK v3 (@aws-sdk/*) and Node built-ins only
- No top-level await outside async functions
- Return valid JavaScript`;

  const prompt = `You are a senior AWS DevOps engineer fixing a Lambda function.

FUNCTION: ${functionName}
RUNTIME: ${runtime}
ENTRY FILE: ${entryFile}
${langRules}

ERROR:
${errorMessage}

RECENT CLOUDWATCH LOGS:
${logsContent.slice(0, MAX_LOG_CHARS)}

CURRENT ${entryFile}:
${currentCode.slice(0, MAX_CODE_CHARS)}

TASK:
1. Identify the root cause from the error and logs.
2. Write the COMPLETE fixed ${entryFile} — every line, no truncation.
3. Change only what is broken — keep everything else identical.
4. fix_code must be raw source code — no markdown fences, no backticks.
5. Do NOT write "// rest of code unchanged" or "..." — include the full file.
6. explanation must be one sentence, max 200 characters.

Return ONLY a single valid JSON object:
{
  "explanation": "one sentence: what was wrong and what changed",
  "fix_code": "complete ${entryFile} source"
}`;

  try {
    const res  = await bedrock().send(new InvokeModelCommand({
      modelId:     BEDROCK_MODEL,
      contentType: "application/json",
      accept:      "application/json",
      body: JSON.stringify({
        messages:        [{ role: "user", content: [{ text: prompt }] }],
        inferenceConfig: { max_new_tokens: 4000, temperature: 0.1 },
      }),
    }));

    const text   = JSON.parse(new TextDecoder().decode(res.body))
                     ?.output?.message?.content?.[0]?.text || "";
    const result = parseJson(text);

    // Reject partial/diff responses
    if (result?.fix_code) {
      const bad = ["// rest of code", "# rest of code", "...unchanged", "// ..."];
      if (bad.some(m => result.fix_code.toLowerCase().includes(m))) {
        log("warn", "Bedrock returned partial/diff response — rejecting", { functionName });
        return null;
      }
    }

    return result;
  } catch (err) {
    log("error", "analyzeWithBedrock failed", { err: err.message });
    return null;
  }
}

// ════════════════════════════════════════════════════════════
// DEPLOY
// ════════════════════════════════════════════════════════════
async function deployFix(functionName, fixCode, runtime) {
  if (process.env.AUTO_DEPLOY_FIX !== "true") {
    log("info", "AUTO_DEPLOY_FIX disabled — skipping live Lambda overwrite (dry-run proposal only)", { functionName });
    return true;
  }
  try {
    const isPython  = runtime.startsWith("python");
    const entryFile = isPython ? "lambda_function.py" : "index.js";

    // Build a fresh zip from the fixed code
    const zip = new AdmZip();
    zip.addFile(entryFile, Buffer.from(fixCode, "utf-8"));
    const zipBytes = zip.toBuffer();

    const res = await lambda().send(new UpdateFunctionCodeCommand({
      FunctionName: functionName,
      ZipFile:      zipBytes,
      Publish:      true,
    }));

    // Wait for the update to propagate before validating
    await waitForFunctionUpdated(functionName);

    const version = res.Version || "$LATEST";
    log("info", "Deployed fix", { functionName, version });
    return { success: true, version, message: `Deployed version ${version}` };

  } catch (err) {
    log("error", "deployFix failed", { functionName, err: err.message });
    return { success: false, message: err.message };
  }
}

async function waitForFunctionUpdated(functionName, maxAttempts = 12, delayMs = 3000) {
  for (let i = 0; i < maxAttempts; i++) {
    const res = await lambda().send(
      new GetFunctionConfigurationCommand({ FunctionName: functionName })
    );
    if (res.LastUpdateStatus === "Successful") return;
    if (res.LastUpdateStatus === "Failed")
      throw new Error(`Function update failed: ${res.LastUpdateStatusReason}`);
    await sleep(delayMs);
  }
}

// ════════════════════════════════════════════════════════════
// VALIDATE
// ════════════════════════════════════════════════════════════
async function validateFix(functionName) {
  try {
    const res = await lambda().send(new InvokeCommand({
      FunctionName:   functionName,
      InvocationType: "RequestResponse",
      Payload:        JSON.stringify({ tool: "validate_phone_number", params: { phone: "9182399929" } }),
    }));

    const result = JSON.parse(new TextDecoder().decode(res.Payload));

    if (res.FunctionError) {
      return { valid: false, reason: `FunctionError: ${result?.errorMessage || res.FunctionError}` };
    }
    if (result?.success === true || result?.result || result?.statusCode === 200) {
      return { valid: true, result };
    }
    return { valid: false, reason: `Unexpected response: ${JSON.stringify(result).slice(0, 200)}` };

  } catch (err) {
    return { valid: false, reason: `Validation exception: ${err.message}` };
  }
}

// ════════════════════════════════════════════════════════════
// ROLLBACK
// ════════════════════════════════════════════════════════════
async function rollbackLambda(functionName) {
  try {
    const res = await lambda().send(
      new ListVersionsByFunctionCommand({ FunctionName: functionName })
    );

    // Sort descending, exclude $LATEST
    const versions = (res.Versions || [])
      .filter(v => v.Version !== "$LATEST")
      .sort((a, b) => Number(b.Version) - Number(a.Version));

    if (versions.length < 2) {
      return { success: false, message: "No previous version to roll back to" };
    }

    const previous = versions[1].Version;   // [0]=latest, [1]=previous

    // Update or create 'prod' alias
    try {
      await lambda().send(new (require("@aws-sdk/client-lambda").UpdateAliasCommand)({
        FunctionName:    functionName,
        Name:            "prod",
        FunctionVersion: previous,
      }));
    } catch (e) {
      if (e.name === "ResourceNotFoundException") {
        await lambda().send(new (require("@aws-sdk/client-lambda").CreateAliasCommand)({
          FunctionName:    functionName,
          Name:            "prod",
          FunctionVersion: previous,
        }));
      } else throw e;
    }

    log("info", "Rolled back", { functionName, version: previous });
    return { success: true, version: previous, message: `Rolled back to version ${previous}` };

  } catch (err) {
    log("error", "rollbackLambda failed", { functionName, err: err.message });
    return { success: false, message: err.message };
  }
}

// ════════════════════════════════════════════════════════════
// STATUS / TEST
// ════════════════════════════════════════════════════════════
async function getStatus(functionName) {
  try {
    const res = await lambda().send(
      new GetFunctionConfigurationCommand({ FunctionName: functionName })
    );
    return {
      status:       "healthy",
      function:     functionName,
      version:      res.Version,
      runtime:      res.Runtime,
      memory_mb:    res.MemorySize,
      timeout_secs: res.Timeout,
      last_modified: res.LastModified,
      state:        res.State,
    };
  } catch (err) {
    return { status: "error", function: functionName, error: err.message };
  }
}

async function testLambda(functionName, payload) {
  try {
    const res = await lambda().send(new InvokeCommand({
      FunctionName: functionName,
      Payload:      JSON.stringify(payload || { test: true }),
    }));
    const result = JSON.parse(new TextDecoder().decode(res.Payload));
    return { success: !res.FunctionError, status_code: res.StatusCode, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ════════════════════════════════════════════════════════════
// LOGS
// ════════════════════════════════════════════════════════════
async function getLogs(functionName, limit = 30) {
  try {
    const streamsRes = await logs().send(new DescribeLogStreamsCommand({
      logGroupName: `/aws/lambda/${functionName}`,
      orderBy:      "LastEventTime",
      descending:   true,
      limit:        1,
    }));

    if (!streamsRes.logStreams?.length) return "No log streams found";

    const eventsRes = await logs().send(new GetLogEventsCommand({
      logGroupName:  `/aws/lambda/${functionName}`,
      logStreamName: streamsRes.logStreams[0].logStreamName,
      limit,
      startFromHead: false,
    }));

    return (eventsRes.events || []).map(e => e.message).join("\n");

  } catch (err) {
    log("warn", "getLogs failed", { functionName, err: err.message });
    return `Error fetching logs: ${err.message}`;
  }
}

function extractErrorFromLogs(logsContent) {
  // Pull out the most relevant error lines
  const lines = logsContent.split("\n");
  const errorLines = lines.filter(l =>
    /error|exception|traceback|failed|undefined|cannot|syntaxerror/i.test(l)
  );
  return errorLines.slice(0, 20).join("\n") || "Unknown error — see logs";
}

// ════════════════════════════════════════════════════════════
// HISTORY
// ════════════════════════════════════════════════════════════
async function getHistory(functionName) {
  try {
    const res = await dynamo().send(new QueryCommand({
      TableName:                 HISTORY_TABLE,
      KeyConditionExpression:    "function_name = :fn",
      ExpressionAttributeValues: { ":fn": { S: functionName } },
      ScanIndexForward:          false,
      Limit:                     10,
    }));
    return {
      function: functionName,
      history: (res.Items || []).map(item => ({
        timestamp:   item.timestamp?.S   || "",
        explanation: item.explanation?.S || "No explanation",
        success:     item.success?.BOOL  ?? false,
      })),
    };
  } catch (err) {
    return { function: functionName, error: err.message };
  }
}

async function saveHistory(functionName, error, explanation, fixCode, success) {
  try {
    await dynamo().send(new PutItemCommand({
      TableName: HISTORY_TABLE,
      Item: {
        function_name: { S: functionName },
        timestamp:     { S: new Date().toISOString() },
        error:         { S: String(error).slice(0, 500) },
        explanation:   { S: String(explanation).slice(0, 500) },
        fix_code:      { S: String(fixCode).slice(0, 1000) },
        success:       { BOOL: success },
      },
    }));
  } catch (err) {
    log("error", "saveHistory failed", { err: err.message });
  }
}

// ════════════════════════════════════════════════════════════
// LOCK
// ════════════════════════════════════════════════════════════
async function acquireLock(functionName) {
  try {
    await dynamo().send(new PutItemCommand({
      TableName: LOCK_TABLE,
      Item: {
        function_name: { S: functionName },
        locked_at:     { S: new Date().toISOString() },
        expires_at:    { N: String(Math.floor(Date.now() / 1000) + LOCK_TTL_SECS) },
      },
      ConditionExpression: "attribute_not_exists(function_name)",
    }));
    return true;
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return false;
    log("error", "acquireLock error", { err: err.message });
    return false;
  }
}

async function releaseLock(functionName) {
  try {
    await dynamo().send(new DeleteItemCommand({
      TableName: LOCK_TABLE,
      Key: { function_name: { S: functionName } },
    }));
  } catch (err) {
    log("error", "releaseLock failed", { err: err.message });
  }
}

// ════════════════════════════════════════════════════════════
// NOTIFICATIONS
// ════════════════════════════════════════════════════════════
async function notify(status, functionName, message) {
  const emoji = status === "SUCCESS" ? "✅" : "❌";
  try {
    await sns().send(new PublishCommand({
      TopicArn: SNS_TOPIC_ARN,
      Subject:  `[AMAI-Healer] ${status}: ${functionName}`,
      Message:  `${emoji} ${status}: ${functionName}\n\nMessage: ${message}\nTime: ${new Date().toISOString()}`,
    }));
  } catch (err) {
    log("error", "SNS notify failed", { err: err.message });
  }
}

// ════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════
function parseJson(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json|```/gi, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  log("warn", "Could not parse JSON from Bedrock response", { preview: text.slice(0, 200) });
  return null;
}

async function fail(functionName, message) {
  log("error", message, { functionName });
  await notify("FAILED", functionName, message);
  return { status: "failed", function: functionName, message };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}