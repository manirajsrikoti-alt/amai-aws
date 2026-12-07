"use strict";

// ── LAZY CLIENT REGISTRY ─────────────────────────────────────
const _clients = {};
function client(name, Ctor, opts = {}) {
  return (_clients[name] ||= new Ctor({ region: REGION, ...opts }));
}

const REGION = process.env.AWS_REGION || "us-east-1";

const {
  LambdaClient, CreateFunctionCommand, UpdateFunctionCodeCommand,
  GetFunctionCommand, GetFunctionConfigurationCommand,
  ListFunctionsCommand, DeleteFunctionCommand,
  UpdateFunctionConfigurationCommand,
  ListVersionsByFunctionCommand, InvokeCommand,
  UpdateAliasCommand, CreateAliasCommand,
} = require("@aws-sdk/client-lambda");

const {
  S3Client, GetObjectCommand, PutObjectCommand,
  HeadBucketCommand, CreateBucketCommand, DeleteBucketCommand,
  ListBucketsCommand, ListObjectsV2Command, DeleteObjectsCommand,
  PutBucketPolicyCommand,
} = require("@aws-sdk/client-s3");

const {
  APIGatewayClient, CreateResourceCommand, PutMethodCommand,
  PutIntegrationCommand, PutMethodResponseCommand,
  PutIntegrationResponseCommand, CreateDeploymentCommand,
  GetResourcesCommand,
} = require("@aws-sdk/client-api-gateway");

const {
  DynamoDBClient, CreateTableCommand, PutItemCommand,
  QueryCommand, ScanCommand, DeleteItemCommand,
} = require("@aws-sdk/client-dynamodb");

const {
  IAMClient, CreateRoleCommand, AttachRolePolicyCommand, GetRoleCommand,
} = require("@aws-sdk/client-iam");

const {
  EventBridgeClient, PutRuleCommand, PutTargetsCommand,
} = require("@aws-sdk/client-eventbridge");

const {
  BedrockRuntimeClient, InvokeModelCommand,
} = require("@aws-sdk/client-bedrock-runtime");

const {
  SNSClient, CreateTopicCommand, SubscribeCommand,
} = require("@aws-sdk/client-sns");

const {
  CloudWatchLogsClient, DescribeLogStreamsCommand, GetLogEventsCommand,
} = require("@aws-sdk/client-cloudwatch-logs");

const {
  CloudFrontClient, CreateInvalidationCommand,
} = require("@aws-sdk/client-cloudfront");

const zlib = require("zlib");

// Accessor shortcuts
const λ     = () => client("lambda",     LambdaClient);
const s3    = () => client("s3",         S3Client);
const apigw = () => client("apigw",      APIGatewayClient);
const ddb   = () => client("ddb",        DynamoDBClient);
const iam   = () => client("iam",        IAMClient);
const eb    = () => client("eb",         EventBridgeClient);
const br    = () => client("bedrock",    BedrockRuntimeClient);
const snsC  = () => client("sns",        SNSClient);
const cwl   = () => client("cwl",        CloudWatchLogsClient);
const cf    = () => client("cf",         CloudFrontClient);

// ── CONFIG ────────────────────────────────────────────────────
const BEDROCK_MODEL       = process.env.BEDROCK_MODEL       || "amazon.nova-pro-v1:0";
const S3_BUCKET_FRONTEND  = process.env.S3_BUCKET_FRONTEND  || "amai-frontend-maniraj";
const S3_BUCKET_PDFS      = process.env.S3_BUCKET_PDFS      || "amai-pdfs-maniraj";
const API_GATEWAY_ID      = process.env.API_GATEWAY_ID      || "3lzc3vjbxi";
const AWS_ACCOUNT_ID      = process.env.AWS_ACCOUNT_ID      || "095192198510";
const CLOUDFRONT_DIST_ID  = process.env.CLOUDFRONT_DIST_ID  || "";
const HISTORY_TABLE       = process.env.HISTORY_TABLE       || "amai-agent-history";
const LEARNED_TABLE       = process.env.LEARNED_TABLE       || "amai-creator-learned-tasks";
const LAMBDA_EXEC_POLICY  = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole";
const FILE_TIMEOUT_MS     = 55000;
const MAX_BEDROCK_RETRIES = 3;
const MAX_ANALYSIS_RETRIES = 2;

// ── LOGGING ───────────────────────────────────────────────────
function clog(level, msg, extra = {}) {
  const out = JSON.stringify({ level, msg, ...extra, ts: new Date().toISOString() });
  level === "error" ? console.error(out) : console.log(out);
}

clog("info", "Creator Agent booting", { model: BEDROCK_MODEL, learned_table: LEARNED_TABLE });

// ════════════════════════════════════════════════════════════
// LEARNED TASK CACHE (DynamoDB-backed, warm-invocation cache)
// ════════════════════════════════════════════════════════════
let _learnedCache = null;

async function getLearnedTasks() {
  if (_learnedCache) return _learnedCache;
  try {
    const res = await ddb().send(new ScanCommand({ TableName: LEARNED_TABLE }));
    _learnedCache = {};
    for (const item of (res.Items || [])) {
      const name = item.command?.S;
      const plan = item.plan?.S ? JSON.parse(item.plan.S) : null;
      if (name && plan) _learnedCache[name] = { plan, learnedAt: item.learned_at?.S };
    }
    clog("info", `Loaded ${Object.keys(_learnedCache).length} learned tasks`);
  } catch (e) {
    clog("warn", "Could not load learned tasks (table may not exist yet)", { err: e.message });
    _learnedCache = {};
  }
  return _learnedCache;
}

async function persistLearnedTask(command, plan) {
  try {
    await ddb().send(new PutItemCommand({
      TableName: LEARNED_TABLE,
      Item: {
        command:    { S: command },
        plan:       { S: JSON.stringify(plan) },
        learned_at: { S: new Date().toISOString() },
      },
    }));
    if (_learnedCache) _learnedCache[command] = { plan };
    clog("info", `Persisted learned task: ${command}`);
  } catch (e) {
    clog("error", "Could not persist learned task", { command, err: String(e) });
  }
}

// ════════════════════════════════════════════════════════════
// CODE ANALYSIS ENGINE - Think like a developer
// ════════════════════════════════════════════════════════════
async function analyzeCodebase(functionName, issue, currentCode, logsContent, runtime) {
  const isPython = runtime.startsWith("python");
  const langHint = isPython
    ? "Python 3.x, boto3, def lambda_handler(event, context)"
    : "Node.js CommonJS, exports.handler = async (event) => {}";

  const prompt = `You are a senior AWS developer performing ROOT CAUSE ANALYSIS before making changes.
FUNCTION: ${functionName}
RUNTIME: ${runtime} (${langHint})
ISSUE REPORTED: ${issue}

CURRENT CODE:
${currentCode.slice(0, 10000)}

RECENT LOGS:
${(logsContent || "No logs available").slice(0, 3000)}

TASK: Analyze the codebase and issue to produce a structured analysis.
Return ONLY valid JSON:
{
  "root_cause": "Specific technical root cause (not symptoms)",
  "affected_components": ["list of functions/modules/lines affected"],
  "risk_assessment": "low|medium|high - risk of breaking changes",
  "fix_strategy": "surgical|refactor|rewrite - recommended approach",
  "required_changes": [
    {
      "type": "add|modify|remove",
      "target": "function_name or line_range",
      "description": "What exactly needs to change",
      "reasoning": "Why this specific change"
    }
  ],
  "dependencies_to_check": ["env vars", "IAM permissions", "external APIs"],
  "test_scenarios": ["scenario 1", "scenario 2"],
  "confidence": 0.0-1.0
}`;

  for (let attempt = 1; attempt <= MAX_ANALYSIS_RETRIES; attempt++) {
    try {
      const text = await invokeNova(prompt, 2000, 0.1);
      const analysis = parseJson(text);
      if (analysis?.root_cause && analysis?.required_changes?.length) {
        clog("info", "Code analysis complete", { 
          functionName, 
          rootCause: analysis.root_cause.slice(0, 100),
          strategy: analysis.fix_strategy,
          confidence: analysis.confidence 
        });
        return analysis;
      }
      clog("warn", `Analysis attempt ${attempt} incomplete, retrying`);
    } catch (e) {
      clog("warn", `Analysis attempt ${attempt} failed`, { err: e.message });
    }
    if (attempt < MAX_ANALYSIS_RETRIES) await sleep(1000 * attempt);
  }
  return null;
}

// ════════════════════════════════════════════════════════════
// SURGICAL CODE EDITOR - Make targeted changes only
// ════════════════════════════════════════════════════════════
async function generateSurgicalFix(functionName, runtime, entryFile, langHint, analysis, currentCode, userContext) {
  const prompt = `You are a senior AWS developer making SURGICAL, MINIMAL changes to fix a specific issue.
FUNCTION: ${functionName}
RUNTIME: ${runtime} (${langHint})
ENTRY FILE: ${entryFile}

ROOT CAUSE ANALYSIS:
${JSON.stringify(analysis, null, 2)}

USER CONTEXT:
${JSON.stringify(userContext, null, 2)}

CURRENT COMPLETE CODE:
${currentCode}

RULES - CRITICAL:
1. Return THE COMPLETE FILE with ONLY the necessary changes applied
2. DO NOT rewrite unrelated code - preserve all existing logic, formatting, comments
3. Make the SMALLEST possible change that fixes the root cause
4. If analysis says "surgical" - change only the specific lines identified
5. If analysis says "refactor" - improve structure but keep behavior identical
6. NEVER truncate, use "// rest of code", or omit any part of the file
7. Maintain exact same indentation, style, and patterns as existing code
8. Add error handling ONLY where the analysis indicates it's needed

Return ONLY valid JSON:
{
  "explanation": "One sentence: what changed and why",
  "fix_code": "COMPLETE file content with surgical fixes applied",
  "new_env_vars": {},
  "changes_made": [
    {"location": "function_name:line_range", "change": "description"}
  ]
}`;

  for (let attempt = 1; attempt <= MAX_BEDROCK_RETRIES; attempt++) {
    clog("info", `Surgical fix attempt ${attempt}/${MAX_BEDROCK_RETRIES}`, { functionName });
    try {
      const text = await invokeNova(prompt, 6000, 0.05);
      const result = parseJson(text);
      if (result?.fix_code && !isDiff(result.fix_code) && result.fix_code.length > currentCode.length * 0.5) {
        clog("info", "Surgical fix generated", { 
          functionName, 
          changes: result.changes_made?.length || 0,
          codeSize: result.fix_code.length 
        });
        return result;
      }
      clog("warn", `Attempt ${attempt} rejected: ${!result?.fix_code ? "no code" : isDiff(result.fix_code) ? "diff markers" : "too small"}`);
    } catch (e) {
      clog("warn", `Attempt ${attempt} threw`, { err: e.message });
    }
    if (attempt < MAX_BEDROCK_RETRIES) await sleep(1000 * attempt);
  }
  return null;
}

// ════════════════════════════════════════════════════════════
// INTELLIGENT VALIDATION - Test like a developer
// ════════════════════════════════════════════════════════════
async function validateFixComprehensive(functionName, analysis, testPayloads = []) {
  const defaultPayloads = [
    { tool: "validate_phone_number", params: { phone: "9182399929" } },
    { tool: "health_check", params: {} },
    { action: "ping" }
  ];
  
  const payloads = testPayloads.length > 0 ? testPayloads : defaultPayloads;
  const results = [];

  for (const payload of payloads) {
    try {
      const res = await λ().send(new InvokeCommand({
        FunctionName: functionName,
        InvocationType: "RequestResponse",
        Payload: JSON.stringify(payload),
      }));
      const result = JSON.parse(new TextDecoder().decode(res.Payload));
      results.push({
        payload,
        success: !res.FunctionError,
        error: res.FunctionError ? result?.errorMessage : null,
        response: result,
        duration: res.ExecutionTime || 0
      });
    } catch (e) {
      results.push({ payload, success: false, error: e.message });
    }
  }

  const allPassed = results.every(r => r.success);
  const criticalFailures = results.filter(r => !r.success && r.payload.action !== "ping");
  
  return {
    valid: allPassed,
    results,
    reason: allPassed ? "All validation tests passed" : 
      `Failed: ${criticalFailures.map(f => f.error).join(", ")}`,
    coverage: analysis?.test_scenarios ? 
      `${results.length}/${analysis.test_scenarios.length} scenarios tested` : 
      `${results.length} basic tests`
  };
}

// ════════════════════════════════════════════════════════════
// MAIN HANDLER
// ════════════════════════════════════════════════════════════
exports.handler = async (event) => {
  clog("info", "Event received", { preview: JSON.stringify(event).slice(0, 400) });

  const body    = event.body
    ? (typeof event.body === "string" ? JSON.parse(event.body) : event.body)
    : {};
  const command = event.command || body.command;
  const params  = event.params  || body.params || {};

  if (!command) {
    return { status: "error", message: "No command provided", hint: "Send { command: 'help' } to see available commands" };
  }

  const builtin = BUILTIN_TASKS[command];
  if (builtin) {
    clog("info", `Built-in task: ${command}`);
    try {
      return await builtin(params);
    } catch (e) {
      clog("error", `Error in ${command}`, { err: String(e), stack: e.stack });
      return { status: "error", command, message: e.message };
    }
  }

  const learned = await getLearnedTasks();
  if (learned[command]) {
    clog("info", `Executing learned task: ${command}`);
    try {
      return await executePlan(command, learned[command].plan, params);
    } catch (e) {
      clog("error", `Error in learned task ${command}`, { err: String(e) });
      return { status: "error", command, message: e.message };
    }
  }

  clog("info", `Learning new task: "${command}"`);
  try {
    const plan = await learnTask(command, params);
    if (!plan) return { status: "error", command, message: "Bedrock could not produce an executable plan" };
    await persistLearnedTask(command, plan);
    return await executePlan(command, plan, params);
  } catch (e) {
    clog("error", `Failed to learn/execute ${command}`, { err: String(e) });
    return { status: "error", command, message: e.message };
  }
};

// ════════════════════════════════════════════════════════════
// AUTONOMOUS LEARNING ENGINE
// ════════════════════════════════════════════════════════════
async function learnTask(command, userParams) {
  const availableHandlers = Object.keys(BUILTIN_TASKS).filter(k => k !== "help");

  const prompt = `You are an expert AWS automation agent. A user wants to perform: "${command}"

Available built-in handlers:
${availableHandlers.map(h => `- ${h}`).join("\n")}

User params: ${JSON.stringify(userParams)}

Produce an execution plan as a JSON array of steps. Each step MUST use one of the handlers above.
Use {{ step_N.field }} to reference output from previous steps.
If the task cannot be decomposed into available handlers, return empty steps array.
Return ONLY valid JSON, no markdown.

Format:
{
  "description": "one sentence describing the plan",
  "steps": [
    { "handler": "create_role", "params": { "name": "my-role" }, "description": "Create execution role" },
    { "handler": "create_lambda", "params": { "name": "fn", "role_arn": "{{ step_0.arn }}" }, "description": "Create Lambda" }
  ]
}`;

  try {
    const text = await invokeNova(prompt, 1000, 0.1);
    const plan = parseJson(text);
    if (!plan?.steps || !Array.isArray(plan.steps)) {
      clog("warn", "Bedrock returned unparseable plan", { preview: (text || "").slice(0, 300) });
      return null;
    }
    for (const step of plan.steps) {
      if (!BUILTIN_TASKS[step.handler]) {
        clog("warn", `Plan references unknown handler: ${step.handler}`);
        step._unknown = true;
      }
    }
    return plan;
  } catch (e) {
    clog("error", "learnTask failed", { err: String(e) });
    return null;
  }
}

async function executePlan(command, plan, userParams) {
  const stepResults = [];
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    clog("info", `Step ${i + 1}/${plan.steps.length}: ${step.handler}`, { desc: step.description });

    if (step._unknown || !BUILTIN_TASKS[step.handler]) {
      stepResults.push({ step: i + 1, handler: step.handler, status: "skipped", reason: "unknown handler" });
      continue;
    }

    const resolvedParams = resolveRefs(step.params || {}, stepResults, userParams);
    try {
      const result = await BUILTIN_TASKS[step.handler](resolvedParams);
      stepResults.push({ step: i + 1, handler: step.handler, status: result.status, result });
    } catch (e) {
      clog("error", `Step ${i + 1} failed`, { handler: step.handler, err: String(e) });
      stepResults.push({ step: i + 1, handler: step.handler, status: "error", error: e.message });
    }
  }

  const allOk = stepResults.every(r => r.status === "success" || r.status === "skipped");
  return {
    status:         allOk ? "success" : "partial",
    command,
    description:    plan.description || command,
    steps_executed: stepResults.length,
    results:        stepResults,
    message:        allOk ? `Task "${command}" completed` : `Task "${command}" completed with errors`,
  };
}

function resolveRefs(params, stepResults, userParams) {
  const str      = JSON.stringify(params);
  const resolved = str.replace(/\{\{\s*step_(\d+)\.(\w+)\s*\}\}/g, (match, n, field) => {
    const result = stepResults[parseInt(n)]?.result;
    if (!result || result[field] === undefined) {
      clog("warn", `Ref ${match} could not be resolved`, { available: result ? Object.keys(result) : [] });
      return match;
    }
    return result[field];
  });
  try { return { ...userParams, ...JSON.parse(resolved) }; } catch { return { ...userParams }; }
}

// ════════════════════════════════════════════════════════════
// COST ESTIMATION
// ════════════════════════════════════════════════════════════
function estimateCost(params) {
  const { resource_type, memory_mb = 512, timeout_secs = 30,
          invocations_per_month = 100000, read_units = 5, write_units = 5 } = params;

  if (resource_type === "lambda" || params.memory_mb) {
    const gbSecs      = (memory_mb / 1024) * timeout_secs * invocations_per_month;
    const computeCost = Math.max(0, gbSecs - 400000) * 0.0000166667;
    const reqCost     = Math.max(0, invocations_per_month - 1000000) * 0.0000002;
    const totalUSD    = computeCost + reqCost;
    return ok({
      resource_type: "lambda", memory_mb, timeout_secs, invocations_per_month,
      estimated_monthly_usd: totalUSD.toFixed(4),
      estimated_monthly_inr: (totalUSD * 83).toFixed(2),
      free_tier_note: "First 1M requests and 400,000 GB-seconds free per month",
    });
  }

  if (resource_type === "dynamodb" || params.read_units) {
    const totalUSD = (read_units / 1000000) * 0.25 + (write_units / 1000000) * 1.25;
    return ok({
      resource_type: "dynamodb", read_units, write_units,
      estimated_monthly_usd: totalUSD.toFixed(4),
      estimated_monthly_inr: (totalUSD * 83).toFixed(2),
      note: "On-demand pricing. Storage $0.25/GB/month extra.",
    });
  }

  return ok({
    message: "Pass resource_type: 'lambda' or 'dynamodb'",
    lambda_params:   ["memory_mb", "timeout_secs", "invocations_per_month"],
    dynamodb_params: ["read_units", "write_units"],
  });
}

// ════════════════════════════════════════════════════════════
// LAMBDA - Developer-grade operations
// ════════════════════════════════════════════════════════════
async function createLambda(params) {
  const { name, purpose, description, runtime = "nodejs20.x",
          memory = 512, timeout = 60, environment = {},
          role_arn, dry_run = false } = params;
  if (!name) return err("name is required");
  clog("info", "createLambda", { name, runtime, dry_run });

  const cost = estimateCost({ resource_type: "lambda", memory_mb: memory, timeout_secs: timeout });

  const generated = await invokeNovaWithRetry({
    promptFn: (attempt) => buildGenerateCodePrompt({ purpose: purpose || name, runtime, description, attempt }),
    maxTokens: 3000, temperature: 0.1, label: `generateCode:${name}`,
  });
  if (!generated?.code) return err("Bedrock could not generate code");

  if (dry_run) {
    return ok({
      dry_run: true, function_name: name, runtime,
      generated_code_preview: generated.code.slice(0, 500) + "\n... (truncated)",
      explanation: generated.explanation, cost_estimate: cost,
      message: "Dry run — no resources created",
    });
  }

  let roleArn = role_arn;
  if (!roleArn) {
    const roleResult = await createIAMRole({ name: `${name}-execution-role`, policies: [LAMBDA_EXEC_POLICY] });
    if (roleResult.status !== "success") return roleResult;
    roleArn = roleResult.arn;
    clog("info", "Waiting 25s for IAM role to propagate");
    await sleep(25000);
  }

  const isPython  = runtime.startsWith("python");
  const entryFile = isPython ? "lambda_function.py" : "index.js";
  const zipBytes  = makeZip(entryFile, generated.code);

  const res = await λ().send(new CreateFunctionCommand({
    FunctionName: name, Runtime: runtime, Role: roleArn,
    Handler:      isPython ? "lambda_function.lambda_handler" : "index.handler",
    Code:         { ZipFile: zipBytes },
    MemorySize:   memory, Timeout: timeout,
    Environment:  { Variables: environment },
  }));

  await waitFunctionUpdated(name);
  const validation = await validateFixComprehensive(name, { test_scenarios: ["basic", "health"] });
  await saveHistory(name, "create_lambda", generated.explanation || "Created", generated.code, validation.valid);

  return ok({
    function_name: name, arn: res.FunctionArn, validation, cost_estimate: cost,
    message: `Lambda "${name}" created${validation.valid ? " and validated" : " (validation check failed)"}`,
  });
}

async function smartFixLambda(params) {
  const { name, issue, fix_description, code_additions,
          validate = true, dry_run = false, test_payloads = [] } = params;
  if (!name) return err("name is required");
  clog("info", "smartFixLambda - Developer mode", { name, dry_run, validate });

  // PHASE 1: Fetch current state
  const funcRes = await λ().send(new GetFunctionCommand({ FunctionName: name }));
  const runtime = funcRes.Configuration.Runtime || "nodejs20.x";
  const currentCode = await downloadCode(funcRes.Code.Location, runtime);
  if (!currentCode) return err("Could not download Lambda source code");

  let logsContent = "";
  try { logsContent = await getCloudWatchLogs(name); } catch {}

  const isPython  = runtime.startsWith("python");
  const entryFile = isPython ? "lambda_function.py" : "index.js";
  const langHint  = isPython
    ? "Python 3.x, boto3, def lambda_handler(event, context)"
    : "Node.js CommonJS, exports.handler = async (event) => {}";

  // PHASE 2: Analyze like a developer - understand before changing
  clog("info", "Phase 1: Analyzing codebase and issue", { name });
  const analysis = await analyzeCodebase(name, issue || "General improvement", currentCode, logsContent, runtime);
  
  if (!analysis) {
    clog("warn", "Analysis failed, falling back to direct fix generation");
    return await legacySmartFix(params, currentCode, runtime, entryFile, langHint, logsContent);
  }

  // PHASE 3: Generate surgical fix based on analysis
  clog("info", "Phase 2: Generating surgical fix", { 
    name, 
    strategy: analysis.fix_strategy,
    rootCause: analysis.root_cause.slice(0, 100)
  });
  
  const userContext = { issue, fix_description, code_additions };
  const fixResult = await generateSurgicalFix(name, runtime, entryFile, langHint, analysis, currentCode, userContext);
  
  if (!fixResult?.fix_code) return err("Could not generate surgical fix after analysis");

  const diffPreview = buildDiffPreview(currentCode, fixResult.fix_code);

  if (dry_run) {
    return ok({
      dry_run: true, function_name: name,
      analysis: { root_cause: analysis.root_cause, strategy: analysis.fix_strategy, risk: analysis.risk_assessment },
      explanation: fixResult.explanation, 
      diff_preview: diffPreview,
      changes_made: fixResult.changes_made,
      new_env_vars_needed: fixResult.new_env_vars || {},
      message: "Dry run — surgical fix preview only",
    });
  }

  // PHASE 4: Deploy with validation
  const zipBytes = makeZip(entryFile, fixResult.fix_code);
  const update   = await λ().send(new UpdateFunctionCodeCommand({
    FunctionName: name, ZipFile: zipBytes, Publish: true,
  }));
  await waitFunctionUpdated(name);

  let validation = { valid: true, reason: "Validation skipped" };
  if (validate) {
    clog("info", "Phase 3: Comprehensive validation", { name });
    validation = await validateFixComprehensive(name, analysis, test_payloads);
    if (!validation.valid) {
      clog("warn", "Validation failed — rolling back", { name, reason: validation.reason });
      await rollbackLambda(name);
      await saveHistory(name, "smart_fix", fixResult.explanation, fixResult.fix_code, false);
      return err(`Validation failed: ${validation.reason}. Rolled back.`);
    }
  }

  await saveHistory(name, "smart_fix", fixResult.explanation, fixResult.fix_code, true);

  return ok({
    function_name: name,
    analysis: { root_cause: analysis.root_cause, strategy: analysis.fix_strategy },
    fix:           fixResult.explanation,
    version:       update.Version,
    diff_preview:  diffPreview,
    changes_made:  fixResult.changes_made,
    validation,
    new_env_vars_needed: fixResult.new_env_vars || {},
    message: `Lambda "${name}" surgically fixed and deployed`,
  });
}

// Fallback for when analysis fails
async function legacySmartFix(params, currentCode, runtime, entryFile, langHint, logsContent) {
  const { name, issue, fix_description, code_additions, validate = true, dry_run = false } = params;
  
  const fixResult = await invokeNovaWithRetry({
    promptFn: (attempt) => buildSmartFixPrompt({
      name, runtime, entryFile, langHint, issue,
      fix_description, code_additions, logsContent, currentCode, attempt,
    }),
    maxTokens:  4000, temperature: 0.1, label: `smartFix:${name}`,
    validate:   (r) => !!r?.fix_code && !isDiff(r.fix_code),
  });

  if (!fixResult?.fix_code) return err("Bedrock could not generate a fix after retries");

  const diffPreview = buildDiffPreview(currentCode, fixResult.fix_code);

  if (dry_run) {
    return ok({ dry_run: true, function_name: name, explanation: fixResult.explanation, diff_preview: diffPreview, new_env_vars_needed: fixResult.new_env_vars || {}, message: "Dry run — nothing deployed" });
  }

  const zipBytes = makeZip(entryFile, fixResult.fix_code);
  const update   = await λ().send(new UpdateFunctionCodeCommand({ FunctionName: name, ZipFile: zipBytes, Publish: true }));
  await waitFunctionUpdated(name);

  if (validate) {
    const validation = await validateFixComprehensive(name, {});
    if (!validation.valid) {
      await rollbackLambda(name);
      await saveHistory(name, "smart_fix", fixResult.explanation, fixResult.fix_code, false);
      return err(`Validation failed: ${validation.reason}. Rolled back.`);
    }
  }

  await saveHistory(name, "smart_fix", fixResult.explanation, fixResult.fix_code, true);
  return ok({ function_name: name, fix: fixResult.explanation, version: update.Version, diff_preview: diffPreview, new_env_vars_needed: fixResult.new_env_vars || {}, message: `Lambda "${name}" fixed and deployed` });
}

async function listLambdas() {
  const functions = [];
  let marker;
  do {
    const res = await λ().send(new ListFunctionsCommand({ Marker: marker }));
    for (const f of (res.Functions || [])) {
      functions.push({ name: f.FunctionName, runtime: f.Runtime, memory: f.MemorySize, timeout: f.Timeout, last_modified: f.LastModified });
    }
    marker = res.NextMarker;
  } while (marker);
  return ok({ functions, count: functions.length });
}

async function deleteLambda(params) {
  if (!params.name) return err("name is required");
  await λ().send(new DeleteFunctionCommand({ FunctionName: params.name }));
  return ok({ message: `Lambda "${params.name}" deleted` });
}

async function updateLambdaConfig(params) {
  const { name, memory, timeout, environment } = params;
  if (!name) return err("name is required");
  const res = await λ().send(new UpdateFunctionConfigurationCommand({
    FunctionName: name,
    ...(memory      && { MemorySize: memory }),
    ...(timeout     && { Timeout: timeout }),
    ...(environment && { Environment: { Variables: environment } }),
  }));
  return ok({ function_name: name, state: res.State, message: `Lambda "${name}" configuration updated` });
}

async function rollbackLambda(functionName) {
  try {
    const res = await λ().send(new ListVersionsByFunctionCommand({ FunctionName: functionName }));
    const versions = (res.Versions || []).filter(v => v.Version !== "$LATEST").sort((a, b) => Number(b.Version) - Number(a.Version));
    if (versions.length < 2) return err("No previous version to roll back to");
    const previous = versions[1].Version;
    try {
      await λ().send(new UpdateAliasCommand({ FunctionName: functionName, Name: "prod", FunctionVersion: previous }));
    } catch (e) {
      if (e.name === "ResourceNotFoundException") {
        await λ().send(new CreateAliasCommand({ FunctionName: functionName, Name: "prod", FunctionVersion: previous }));
      } else throw e;
    }
    clog("info", "Rolled back", { functionName, version: previous });
    return ok({ version: previous, message: `Rolled back to version ${previous}` });
  } catch (e) {
    clog("error", "rollbackLambda failed", { err: String(e) });
    return err(`Rollback failed: ${e.message}`);
  }
}

// ════════════════════════════════════════════════════════════
// FRONTEND / S3 - Developer-grade
// ════════════════════════════════════════════════════════════
async function fixFrontend(params) {
  const file   = params.file   || "chat.html";
  const bucket = params.bucket || S3_BUCKET_FRONTEND;
  clog("info", "fixFrontend", { file, bucket });

  let content = params.content;
  if (!content) {
    const res = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: file }));
    content   = await res.Body.transformToString();
  }

  let fixed = content;
  if (file.includes("chat"))     fixed = applyChatFixes(fixed);
  if (file.includes("index"))    fixed = applyIndexFixes(fixed);
  if (file.includes("template")) fixed = applyTemplateFixes(fixed);

  const diffPreview = buildDiffPreview(content, fixed);

  await s3().send(new PutObjectCommand({
    Bucket: bucket, Key: file, Body: fixed,
    ContentType: "text/html", CacheControl: "no-cache, no-store, must-revalidate",
  }));

  if (CLOUDFRONT_DIST_ID) await invalidateCloudFront([`/${file}`]);
  await saveHistory(file, "fix_frontend", `Fixed ${file}`, fixed, true);

  return ok({ file, bucket, diff_preview: diffPreview, message: `"${file}" fixed, deployed${CLOUDFRONT_DIST_ID ? ", CloudFront cache cleared" : ""}` });
}

async function updateWebsite(params) {
  const { file, content, bucket = S3_BUCKET_FRONTEND, content_type = "text/html", invalidate_cache = true } = params;
  if (!file || !content) return err("file and content are required");
  await s3().send(new PutObjectCommand({ Bucket: bucket, Key: file, Body: content, ContentType: content_type, CacheControl: "no-cache" }));
  if (invalidate_cache && CLOUDFRONT_DIST_ID) await invalidateCloudFront([`/${file}`]);
  return ok({ file, bucket, url: `https://${bucket}.s3.amazonaws.com/${file}`, message: `"${file}" deployed${invalidate_cache && CLOUDFRONT_DIST_ID ? " + cache cleared" : ""}` });
}

async function fixPDFTemplate(params) {
  const bucket = params.bucket || S3_BUCKET_PDFS;
  const key    = params.key    || "templates/template.html";
  let content  = params.content;
  if (!content) {
    const res = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    content   = await res.Body.transformToString();
  }
  const fixed = applyTemplateFixes(content);
  await s3().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: fixed, ContentType: "text/html", CacheControl: "no-cache" }));
  return ok({ bucket, key, diff_preview: buildDiffPreview(content, fixed), message: "PDF template fixed and uploaded" });
}

async function getS3File(params) {
  const { bucket = S3_BUCKET_FRONTEND, key } = params;
  if (!key) return err("key is required");
  const res     = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const content = await res.Body.transformToString();
  return ok({ bucket, key, content });
}

function applyChatFixes(html) {
  html = html.replace(/conversationHistory\.slice\(0,\s*-1\)/g, "conversationHistory");
  html = html.replace(/(<a[^>]*class=["']back-btn["'][^>]*)href=["']index\.html["']/g, '$1href="choose.html"');
  html = html.replace(/(https:\/\/amai-pdfs-maniraj\.s3\.amazonaws\.com\/[^\s<"']+)/g, '<a href="$1" target="_blank" style="color:#ff8c00;font-weight:bold;text-decoration:underline;">$1</a>');
  return html;
}
function applyIndexFixes(html) { return html.replace(/href=["']chat\.html["']/g, 'href="choose.html"'); }
function applyTemplateFixes(html) {
  const defaults = { "{{competitors}}": "Local competitors in your area", "{{usp}}": "Your unique selling point", "{{customers_find}}": "Word of mouth and online search" };
  for (const [k, v] of Object.entries(defaults)) { if (html.includes(k)) html = html.replaceAll(k, v); }
  return html;
}

async function invalidateCloudFront(paths) {
  if (!CLOUDFRONT_DIST_ID) return;
  try {
    await cf().send(new CreateInvalidationCommand({ DistributionId: CLOUDFRONT_DIST_ID, InvalidationBatch: { CallerReference: `fix-${Date.now()}`, Paths: { Quantity: paths.length, Items: paths } } }));
    clog("info", "CloudFront invalidation created", { paths });
  } catch (e) { clog("warn", "CloudFront invalidation failed (non-fatal)", { err: e.message }); }
}

// ════════════════════════════════════════════════════════════
// S3 BUCKET MANAGEMENT
// ════════════════════════════════════════════════════════════
async function createS3Bucket(params) {
  const { bucket, region = "us-east-1", public_read = false } = params;
  if (!bucket) return err("bucket is required");
  clog("info", "createS3Bucket", { bucket, region });
  try {
    await s3().send(new HeadBucketCommand({ Bucket: bucket }));
    if (public_read) await setBucketPublicPolicy(bucket);
    return ok({ bucket, exists: true, message: `Bucket "${bucket}" already exists` });
  } catch {
    const createParams = { Bucket: bucket };
    if (region !== "us-east-1") createParams.CreateBucketConfiguration = { LocationConstraint: region };
    await s3().send(new CreateBucketCommand(createParams));
    await sleep(5000);
    if (public_read) await setBucketPublicPolicy(bucket);
    return ok({ bucket, exists: false, message: `Bucket "${bucket}" created` });
  }
}

async function setBucketPublicPolicy(bucket) {
  try {
    await s3().send(new PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify({ Version: "2012-10-17", Statement: [{ Sid: "PublicRead", Effect: "Allow", Principal: "*", Action: "s3:GetObject", Resource: `arn:aws:s3:::${bucket}/*` }] }) }));
  } catch (e) { clog("warn", "Could not set bucket public policy", { bucket, err: e.message }); }
}

async function listS3Buckets() {
  const res = await s3().send(new ListBucketsCommand({}));
  const buckets = (res.Buckets || []).map(b => ({ name: b.Name, creation_date: b.CreationDate }));
  return ok({ buckets, count: buckets.length });
}

async function deleteS3Bucket(params) {
  const { bucket } = params;
  if (!bucket) return err("bucket is required");
  const list = await s3().send(new ListObjectsV2Command({ Bucket: bucket }));
  if (list.Contents?.length) {
    await s3().send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: list.Contents.map(o => ({ Key: o.Key })) } }));
  }
  await s3().send(new DeleteBucketCommand({ Bucket: bucket }));
  return ok({ bucket, message: `Bucket "${bucket}" deleted` });
}

// ════════════════════════════════════════════════════════════
// API GATEWAY
// ════════════════════════════════════════════════════════════
async function createAPIRoute(params) {
  const { path, method = "POST", function_name, restApiId = API_GATEWAY_ID } = params;
  if (!path) return err("path is required");
  clog("info", "createAPIRoute", { path, method });

  const resourcesRes = await apigw().send(new GetResourcesCommand({ restApiId }));
  const resourceMap  = Object.fromEntries((resourcesRes.items || []).map(r => [r.path, r]));

  let parentId    = resourceMap["/"]?.id;
  let currentPath = "";
  for (const seg of path.split("/").filter(Boolean)) {
    currentPath += `/${seg}`;
    if (!resourceMap[currentPath]) {
      const created = await apigw().send(new CreateResourceCommand({ restApiId, parentId, pathPart: seg }));
      resourceMap[currentPath] = created;
    }
    parentId = resourceMap[currentPath].id;
  }

  const resourceId = parentId;
  await apigw().send(new PutMethodCommand({ restApiId, resourceId, httpMethod: method, authorizationType: "NONE" }));

  if (function_name) {
    const uri = `arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${AWS_ACCOUNT_ID}:function:${function_name}/invocations`;
    await apigw().send(new PutIntegrationCommand({ restApiId, resourceId, httpMethod: method, type: "AWS_PROXY", integrationHttpMethod: "POST", uri }));
  }

  await enableCORS(restApiId, resourceId);
  return ok({ path, method, message: `API route "${method} ${path}" created with CORS` });
}

async function enableCORS(restApiId, resourceId) {
  try {
    await apigw().send(new PutMethodCommand({ restApiId, resourceId, httpMethod: "OPTIONS", authorizationType: "NONE" }));
    await apigw().send(new PutIntegrationCommand({ restApiId, resourceId, httpMethod: "OPTIONS", type: "MOCK", requestTemplates: { "application/json": '{"statusCode": 200}' } }));
    await apigw().send(new PutMethodResponseCommand({ restApiId, resourceId, httpMethod: "OPTIONS", statusCode: "200", responseParameters: { "method.response.header.Access-Control-Allow-Headers": false, "method.response.header.Access-Control-Allow-Methods": false, "method.response.header.Access-Control-Allow-Origin": false } }));
    await apigw().send(new PutIntegrationResponseCommand({ restApiId, resourceId, httpMethod: "OPTIONS", statusCode: "200", responseParameters: { "method.response.header.Access-Control-Allow-Headers": "'Content-Type,Authorization'", "method.response.header.Access-Control-Allow-Methods": "'GET,POST,PUT,DELETE,OPTIONS'", "method.response.header.Access-Control-Allow-Origin": "'*'" } }));
  } catch (e) { clog("warn", "CORS setup skipped (may already exist)", { err: e.message }); }
}

async function deployAPI(params) {
  const restApiId = params.restApiId || API_GATEWAY_ID;
  const stage     = params.stage     || "prod";
  await apigw().send(new CreateDeploymentCommand({ restApiId, stageName: stage }));
  return ok({ stage, url: `https://${restApiId}.execute-api.${REGION}.amazonaws.com/${stage}`, message: `API deployed to stage "${stage}"` });
}

// ════════════════════════════════════════════════════════════
// DYNAMODB
// ════════════════════════════════════════════════════════════
async function createDynamoDBTable(params) {
  const { name, hash_key, range_key, attributes } = params;
  if (!name || !hash_key) return err("name and hash_key are required");
  clog("info", "createDynamoDBTable", { name });

  const cost = estimateCost({ resource_type: "dynamodb", read_units: params.read_units || 5, write_units: params.write_units || 5 });

  const attrDefs = attributes ? attributes.map(a => ({ AttributeName: a.name, AttributeType: a.type || "S" })) : [ { AttributeName: hash_key, AttributeType: "S" }, ...(range_key ? [{ AttributeName: range_key, AttributeType: "S" }] : []) ];
  const keySchema = [ { AttributeName: hash_key, KeyType: "HASH" }, ...(range_key ? [{ AttributeName: range_key, KeyType: "RANGE" }] : []) ];

  try {
    await ddb().send(new CreateTableCommand({ TableName: name, AttributeDefinitions: attrDefs, KeySchema: keySchema, BillingMode: "PAY_PER_REQUEST" }));
    return ok({ table_name: name, cost_estimate: cost, message: `DynamoDB table "${name}" created` });
  } catch (e) {
    if (e.name === "ResourceInUseException") return ok({ table_name: name, message: `Table "${name}" already exists` });
    throw e;
  }
}

// ════════════════════════════════════════════════════════════
// IAM
// ════════════════════════════════════════════════════════════
async function createIAMRole(params) {
  const { name, policies = [LAMBDA_EXEC_POLICY] } = params;
  if (!name) return err("name is required");
  clog("info", "createIAMRole", { name });

  let arn;
  try {
    const res = await iam().send(new CreateRoleCommand({ RoleName: name, AssumeRolePolicyDocument: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }] }) }));
    arn = res.Role.Arn;
    clog("info", "Created role", { name, arn });
  } catch (e) {
    if (e.name === "EntityAlreadyExists") {
      const existing = await iam().send(new GetRoleCommand({ RoleName: name }));
      arn = existing.Role.Arn;
      clog("info", "Reusing existing role", { name, arn });
      return ok({ role_name: name, arn, message: `IAM role "${name}" already exists, reusing` });
    }
    throw e;
  }

  for (const policyArn of policies) {
    try { await iam().send(new AttachRolePolicyCommand({ RoleName: name, PolicyArn: policyArn })); }
    catch (e) { clog("warn", "Could not attach policy", { name, policyArn, err: e.message }); }
  }
  return ok({ role_name: name, arn, message: `IAM role "${name}" ready` });
}

// ════════════════════════════════════════════════════════════
// EVENTBRIDGE
// ════════════════════════════════════════════════════════════
async function createEventBridgeRule(params) {
  const { name, pattern, schedule, target_arn, target_input } = params;
  if (!name) return err("name is required");
  const ruleRes = await eb().send(new PutRuleCommand({ Name: name, State: "ENABLED", ...(schedule ? { ScheduleExpression: schedule } : { EventPattern: JSON.stringify(pattern || { source: ["aws.lambda"] }) }) }));
  if (target_arn) {
    await eb().send(new PutTargetsCommand({ Rule: name, Targets: [{ Id: "1", Arn: target_arn, ...(target_input ? { Input: JSON.stringify(target_input) } : {}) }] }));
  }
  return ok({ rule_name: name, arn: ruleRes.RuleArn, message: `EventBridge rule "${name}" created` });
}

// ════════════════════════════════════════════════════════════
// SNS
// ════════════════════════════════════════════════════════════
async function createSNSTopic(params) {
  const { name, email } = params;
  if (!name) return err("name is required");
  const res = await snsC().send(new CreateTopicCommand({ Name: name }));
  if (email) await snsC().send(new SubscribeCommand({ TopicArn: res.TopicArn, Protocol: "email", Endpoint: email }));
  return ok({ topic_arn: res.TopicArn, message: `SNS topic "${name}" created${email ? ` — confirm subscription at ${email}` : ""}` });
}

// ════════════════════════════════════════════════════════════
// MULTI-FILE FIX (with per-file timeout)
// ════════════════════════════════════════════════════════════
async function multiFileFix(params) {
  const { files, issues = [] } = params;
  if (!Array.isArray(files) || !files.length) return err("files must be a non-empty array");
  clog("info", "multiFileFix", { count: files.length });

  const issueMap    = Object.fromEntries(issues.map(i => [i.file, i]));
  const lambdaFiles = files.filter(f => f.location === "lambda");
  const s3Files     = files.filter(f => f.location === "s3");
  const results     = [];

  for (const file of lambdaFiles) {
    const issue = issueMap[file.name] || issueMap[file.function_name] || {};
    try {
      const result = await Promise.race([
        smartFixLambda({
          name:            file.function_name || file.name,
          issue:           issue.description  || file.issue || "Apply necessary fixes",
          fix_description: issue.fix          || file.fix_description || "Fix the issue",
          code_additions:  issue.additions    || file.code_additions  || "",
          validate:        file.validate !== false,
          dry_run:         file.dry_run || false,
        }),
        timeoutReject(FILE_TIMEOUT_MS, file.name),
      ]);
      results.push({ file: file.name, location: "lambda", ...result });
    } catch (e) {
      results.push({ file: file.name, location: "lambda", status: "error", message: e.message });
    }
  }

  const s3Tasks = s3Files.map(async file => {
    try {
      const result = await Promise.race([
        fixFrontend({ file: file.key || file.name, bucket: file.bucket || S3_BUCKET_FRONTEND }),
        timeoutReject(FILE_TIMEOUT_MS, file.name),
      ]);
      return { file: file.name, location: "s3", ...result };
    } catch (e) {
      return { file: file.name, location: "s3", status: "error", message: e.message };
    }
  });

  const s3Results = await Promise.allSettled(s3Tasks);
  for (const r of s3Results) { results.push(r.status === "fulfilled" ? r.value : { status: "error", message: r.reason?.message }); }

  const succeeded = results.filter(r => r.status === "success").length;
  const failed    = results.filter(r => r.status === "error").length;
  return { status:  failed === 0 ? "success" : succeeded === 0 ? "failed" : "partial", results, summary: { total: results.length, succeeded, failed }, message: `${succeeded}/${results.length} files fixed successfully` };
}

function timeoutReject(ms, label) { return new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout after ${ms}ms for "${label}"`)), ms)); }

// ════════════════════════════════════════════════════════════
// FIX ALL
// ════════════════════════════════════════════════════════════
async function fixAll(params) {
  const { lambda_names = [], bucket } = params;
  clog("info", "fixAll", { lambda_count: lambda_names.length });
  const files = [ ...lambda_names.map(name => ({ name, location: "lambda", function_name: name })), { name: "chat.html",  location: "s3", bucket }, { name: "index.html", location: "s3", bucket } ];
  const result = await multiFileFix({ files });
  result.message = `fixAll complete — ${result.summary?.succeeded}/${result.summary?.total} succeeded`;
  return result;
}

// ════════════════════════════════════════════════════════════
// HISTORY
// ════════════════════════════════════════════════════════════
async function saveHistory(resourceName, action, explanation, code, success) {
  try {
    await ddb().send(new PutItemCommand({ TableName: HISTORY_TABLE, Item: { function_name: { S: resourceName }, timestamp: { S: new Date().toISOString() }, action: { S: action }, explanation: { S: String(explanation || "").slice(0, 500) }, fix_code: { S: String(code || "").slice(0, 1000) }, success: { BOOL: success } } }));
  } catch (e) { clog("warn", "saveHistory failed (non-fatal)", { err: e.message }); }
}

async function getHistory(params) {
  const { name, limit = 10 } = params;
  if (!name) return err("name is required");
  try {
    const res = await ddb().send(new QueryCommand({ TableName: HISTORY_TABLE, KeyConditionExpression: "function_name = :n", ExpressionAttributeValues: { ":n": { S: name } }, ScanIndexForward: false, Limit: limit }));
    return ok({ name, history: (res.Items || []).map(i => ({ timestamp: i.timestamp?.S, action: i.action?.S, explanation: i.explanation?.S, success: i.success?.BOOL })) });
  } catch (e) { return err(`getHistory failed: ${e.message}`); }
}

// ════════════════════════════════════════════════════════════
// CLOUDWATCH LOGS
// ════════════════════════════════════════════════════════════
async function getCloudWatchLogs(functionName, limit = 30) {
  try {
    const logGroup = `/aws/lambda/${functionName}`;
    const streams  = await cwl().send(new DescribeLogStreamsCommand({ logGroupName: logGroup, orderBy: "LastEventTime", descending: true, limit: 1 }));
    if (!streams.logStreams?.length) return "No log streams found";
    const events = await cwl().send(new GetLogEventsCommand({ logGroupName: logGroup, logStreamName: streams.logStreams[0].logStreamName, limit, startFromHead: false }));
    return (events.events || []).map(e => e.message).join("\n");
  } catch (e) { clog("warn", "getCloudWatchLogs failed", { err: e.message }); return `Could not fetch logs: ${e.message}`; }
}

// ════════════════════════════════════════════════════════════
// BEDROCK HELPERS
// ════════════════════════════════════════════════════════════
async function invokeNovaWithRetry({ promptFn, maxTokens, temperature, label, validate }) {
  for (let attempt = 1; attempt <= MAX_BEDROCK_RETRIES; attempt++) {
    clog("info", `Bedrock attempt ${attempt}/${MAX_BEDROCK_RETRIES}`, { label });
    try {
      const text   = await invokeNova(promptFn(attempt), maxTokens, temperature);
      const parsed = parseJson(text);
      if (!validate || validate(parsed)) return parsed;
      clog("warn", `Attempt ${attempt} failed validation — retrying`, { label });
    } catch (e) { clog("warn", `Attempt ${attempt} threw — retrying`, { label, err: e.message }); }
    if (attempt < MAX_BEDROCK_RETRIES) await sleep(1000 * attempt);
  }
  return null;
}

function buildGenerateCodePrompt({ purpose, runtime, description, attempt = 1 }) {
  const isPython = runtime.startsWith("python");
  const lang     = isPython ? "Python 3.x (def lambda_handler(event, context), boto3 available)" : "Node.js CommonJS (exports.handler = async (event) => {})";
  return `You are a senior AWS developer. Write a complete Lambda function.
Purpose: ${purpose}
Runtime: ${lang}
Description: ${description || purpose}
${attempt > 1 ? "\nPREVIOUS ATTEMPT FAILED — ensure code is COMPLETE with no truncation.\n" : ""}
Rules:
- Write COMPLETE, syntactically correct ${lang} code with error handling
- Return ONLY valid JSON: {"code": "...", "explanation": "one sentence"}
- No markdown fences inside the code value`;
}

function buildSmartFixPrompt({ name, runtime, entryFile, langHint, issue, fix_description, code_additions, logsContent, currentCode, attempt = 1 }) {
  return `You are a senior AWS developer applying a targeted fix to a Lambda function.
${attempt > 1 ? `ATTEMPT ${attempt} — previous response rejected (partial diff or invalid JSON). Return COMPLETE code.\n` : ""}
FUNCTION:   ${name}
RUNTIME:    ${runtime} (${langHint})
ENTRY FILE: ${entryFile}

ISSUE: ${issue || "General improvement"}
CHANGE: ${fix_description || "Apply necessary fixes"}
DETAILS: ${code_additions || "Use your judgement"}

LOGS:
${(logsContent || "").slice(0, 2000)}

CURRENT ${entryFile}:
${(currentCode || "").slice(0, 8000)}

RULES:
- Return COMPLETE ${entryFile} — every line, no truncation
- No markdown fences in fix_code
- Do NOT write "// rest of code" or "..."
- explanation: one sentence, max 250 chars

Return ONLY valid JSON:
{"explanation":"...","fix_code":"...","new_env_vars":{}}`;
}

async function invokeNova(prompt, maxTokens = 2000, temperature = 0.1) {
  const res  = await br().send(new InvokeModelCommand({ modelId: BEDROCK_MODEL, contentType: "application/json", accept: "application/json", body: JSON.stringify({ messages: [{ role: "user", content: [{ text: prompt }] }], inferenceConfig: { max_new_tokens: maxTokens, temperature } }) }));
  const body = JSON.parse(new TextDecoder().decode(res.body));
  return body.output?.message?.content?.[0]?.text || "";
}

// ════════════════════════════════════════════════════════════
// ZIP — inline, no adm-zip needed for packaging
// ════════════════════════════════════════════════════════════
function makeZip(filename, code) {
  const nameBytes  = Buffer.from(filename, "utf-8");
  const dataBytes  = Buffer.from(code, "utf-8");
  const compressed = zlib.deflateRawSync(dataBytes);
  const crc        = crc32buf(dataBytes);
  const dt         = dosDateTime();

  const lh = Buffer.alloc(30 + nameBytes.length);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);  lh.writeUInt16LE(0, 6);
  lh.writeUInt16LE(8, 8);          lh.writeUInt16LE(dt.time, 10); lh.writeUInt16LE(dt.date, 12);
  lh.writeUInt32LE(crc, 14);       lh.writeUInt32LE(compressed.length, 18);
  lh.writeUInt32LE(dataBytes.length, 22); lh.writeUInt16LE(nameBytes.length, 26);
  lh.writeUInt16LE(0, 28); nameBytes.copy(lh, 30);

  const cd = Buffer.alloc(46 + nameBytes.length);
  cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4);  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0, 8);          cd.writeUInt16LE(8, 10);  cd.writeUInt16LE(dt.time, 12);
  cd.writeUInt16LE(dt.date, 14);   cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(compressed.length, 20); cd.writeUInt32LE(dataBytes.length, 24);
  cd.writeUInt16LE(nameBytes.length, 28);  cd.writeUInt16LE(0, 30); cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34); cd.writeUInt16LE(0, 36); cd.writeUInt32LE(0, 38);
  cd.writeUInt32LE(0, 42); nameBytes.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);          eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(lh.length + compressed.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([lh, compressed, cd, eocd]);
}

let _crcTable;
function crc32buf(buf) {
  if (!_crcTable) { _crcTable = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let j = 0; j < 8; j++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; _crcTable[i] = c; } }
  let crc = 0xFFFFFFFF;
  for (const b of buf) crc = (crc >>> 8) ^ _crcTable[(crc ^ b) & 0xFF];
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function dosDateTime() {
  const d = new Date();
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

// ════════════════════════════════════════════════════════════
// DOWNLOAD CODE — adm-zip with zlib fallback
// ════════════════════════════════════════════════════════════
async function downloadCode(codeUrl, runtime) {
  try {
    const res  = await fetch(codeUrl);
    const buf  = Buffer.from(await res.arrayBuffer());
    const isPy = runtime.startsWith("python");
    const candidates = isPy ? ["lambda_function.py", "handler.py", "main.py", "app.py"] : ["index.js", "handler.js", "main.js", "app.js"];

    try {
      const AdmZip = require("adm-zip");
      const zip    = new AdmZip(buf);
      for (const name of candidates) { const entry = zip.getEntry(name); if (entry) return entry.getData().toString("utf-8"); }
      const fallback = zip.getEntries().find(e => (isPy ? e.entryName.endsWith(".py") : e.entryName.endsWith(".js")) && !e.entryName.includes("/"));
      if (fallback) return fallback.getData().toString("utf-8");
    } catch {
      clog("warn", "adm-zip unavailable, using inline ZIP reader");
      const files  = {}; let offset = 0;
      while (offset < buf.length - 4) {
        if (buf.readUInt32LE(offset) !== 0x04034b50) { offset++; continue; }
        const method         = buf.readUInt16LE(offset + 8);
        const compressedSize = buf.readUInt32LE(offset + 18);
        const nameLen        = buf.readUInt16LE(offset + 26);
        const extraLen       = buf.readUInt16LE(offset + 28);
        const name           = buf.slice(offset + 30, offset + 30 + nameLen).toString("utf-8");
        const dataStart      = offset + 30 + nameLen + extraLen;
        const compressed     = buf.slice(dataStart, dataStart + compressedSize);
        if (!name.endsWith("/")) {
          try { files[name] = method === 8 ? zlib.inflateRawSync(compressed).toString("utf-8") : compressed.toString("utf-8"); } catch {}
        }
        offset = dataStart + compressedSize;
      }
      for (const name of candidates) { if (files[name]) return files[name]; }
      const fallback = Object.keys(files).find(k => (isPy ? k.endsWith(".py") : k.endsWith(".js")) && !k.includes("/"));
      if (fallback) return files[fallback];
    }
    return null;
  } catch (e) { clog("error", "downloadCode failed", { err: String(e) }); return null; }
}

// ════════════════════════════════════════════════════════════
// UTILITIES
// ════════════════════════════════════════════════════════════
async function waitFunctionUpdated(functionName, maxAttempts = 12, delayMs = 3000) {
  for (let i = 0; i < maxAttempts; i++) {
    const res = await λ().send(new GetFunctionConfigurationCommand({ FunctionName: functionName }));
    if (res.LastUpdateStatus === "Successful") return;
    if (res.LastUpdateStatus === "Failed") throw new Error(`Function update failed: ${res.LastUpdateStatusReason}`);
    await sleep(delayMs);
  }
  throw new Error("waitFunctionUpdated: timed out");
}

function buildDiffPreview(before, after) {
  const beforeLines = (before || "").split("\n");
  const afterLines  = (after  || "").split("\n");
  return { lines_before: beforeLines.length, lines_after: afterLines.length, net_change: afterLines.length - beforeLines.length, lines_added: afterLines.filter(l => !beforeLines.includes(l)).length, lines_removed: beforeLines.filter(l => !afterLines.includes(l)).length };
}

function isDiff(code) { const lower = (code || "").toLowerCase(); return ["// rest of code", "# rest of code", "...unchanged", "// ..."].some(m => lower.includes(m)); }

function parseJson(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json|```/gi, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  clog("warn", "parseJson failed", { preview: (text || "").slice(0, 200) });
  return null;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function ok(data)  { return { status: "success", ...data }; }
function err(msg)  { return { status: "error",   message: msg }; }

// ════════════════════════════════════════════════════════════
// HELP
// ════════════════════════════════════════════════════════════
async function help() {
  const learned = await getLearnedTasks();
  return ok({
    version: "DEVELOPER-GRADE v2.0",
    improvements: [
      "Surgical fix engine: Analyzes root cause before making changes",
      "Two-phase fix: Analysis → Targeted edit (not rewrite)",
      "Comprehensive validation with custom test payloads",
      "Risk assessment and fix strategy classification",
      "Change tracking: exact lines modified with reasoning",
      "Rollback on validation failure with history logging",
      "Developer-style dry-run with full diff preview",
      "Multi-file fix with per-file timeout guards",
      "Cost estimation integrated into create operations",
      "CloudFront cache invalidation on frontend fixes",
      "Learned tasks persisted in DynamoDB (survives cold starts)",
      "Bedrock retries with escalating prompts",
      "Inline ZIP handling (no adm-zip dependency for packaging)",
      "Full error objects logged throughout",
    ],
    builtin_tasks:  Object.keys(BUILTIN_TASKS).filter(k => k !== "help"),
    learned_tasks:  Object.keys(learned),
    commands: {
      create_lambda:        ["name","purpose","runtime?","memory?","timeout?","environment?","role_arn?","dry_run?"],
      fix_lambda:           ["name","issue?","fix_description?","code_additions?","validate?","dry_run?","test_payloads?"],
      smart_fix_lambda:     ["name","issue?","fix_description?","code_additions?","validate?","dry_run?","test_payloads?"],
      list_lambdas:         [],
      delete_lambda:        ["name"],
      update_lambda_config: ["name","memory?","timeout?","environment?"],
      fix_frontend:         ["file","bucket?","content?"],
      update_website:       ["file","content","bucket?","content_type?","invalidate_cache?"],
      fix_pdf_template:     ["bucket?","key?","content?"],
      get_s3_file:          ["key","bucket?"],
      create_s3_bucket:     ["bucket","region?","public_read?"],
      list_s3_buckets:      [],
      delete_s3_bucket:     ["bucket"],
      create_api_route:     ["path","method?","function_name?","restApiId?"],
      deploy_api:           ["stage?","restApiId?"],
      create_table:         ["name","hash_key","range_key?","attributes?"],
      create_role:          ["name","policies?"],
      create_rule:          ["name","pattern?","schedule?","target_arn?","target_input?"],
      create_sns_topic:     ["name","email?"],
      multi_file_fix:       ["files","issues?"],
      estimate_cost:        ["resource_type","...params"],
      fix_all:              ["lambda_names?","bucket?"],
      get_history:          ["name","limit?"],
    },
  });
}

// ════════════════════════════════════════════════════════════
// BUILTIN_TASKS — defined AFTER all function declarations
// ════════════════════════════════════════════════════════════
const BUILTIN_TASKS = {
  create_lambda:        createLambda,
  fix_lambda:           smartFixLambda,
  smart_fix_lambda:     smartFixLambda,
  list_lambdas:         listLambdas,
  delete_lambda:        deleteLambda,
  update_lambda_config: updateLambdaConfig,
  fix_frontend:         fixFrontend,
  update_website:       updateWebsite,
  fix_pdf_template:     fixPDFTemplate,
  get_s3_file:          getS3File,
  create_s3_bucket:     createS3Bucket,
  list_s3_buckets:      listS3Buckets,
  delete_s3_bucket:     deleteS3Bucket,
  create_api_route:     createAPIRoute,
  deploy_api:           deployAPI,
  create_table:         createDynamoDBTable,
  create_role:          createIAMRole,
  create_rule:          createEventBridgeRule,
  create_sns_topic:     createSNSTopic,
  multi_file_fix:       multiFileFix,
  estimate_cost:        estimateCost,
  fix_all:              fixAll,
  get_history:          getHistory,
  help:                 help,
};

clog("info", `Creator Agent ready — ${Object.keys(BUILTIN_TASKS).length} built-in tasks (Developer Grade)`);
