"use strict";

/**
 * AMAI Runtime Shims (Node.js)
 * ────────────────────────────
 * Intercepts AWS SDK v3 clients at require() time without modifying original Lambda files:
 *  - DB_PROVIDER=supabase      -> routes @aws-sdk/client-dynamodb to Supabase PostgreSQL
 *  - LOCAL_LAMBDA_BRIDGE=true  -> routes @aws-sdk/client-lambda InvokeCommand to local Node/Python Lambdas
 *  - STORAGE_PROVIDER=local    -> routes @aws-sdk/client-s3 GetObject/PutObject to ./s3-assets/
 */

const Module = require("module");
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { marshall, unmarshall } = require("@aws-sdk/util-dynamodb");
const { Pool } = require("pg");

const REPO_ROOT = path.resolve(__dirname, "../../..");
const TABLE_SCHEMAS = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../table-schemas.json"), "utf8")
);

// ── Shared Postgres Pool (Supabase) ─────────────────────────────────────────
let _pool = null;
function getPool() {
  if (!_pool) {
    const connStr = process.env.DATABASE_URL;
    if (!connStr) throw new Error("DATABASE_URL is required when DB_PROVIDER=supabase");
    _pool = new Pool({
      connectionString: connStr,
      ssl: { rejectUnauthorized: false },
      max: 10,
    });
  }
  return _pool;
}

// ── Helpers for DynamoDB expressions -> JS/SQL ──────────────────────────────
function unwrapVal(attrVal) {
  if (attrVal === undefined || attrVal === null) return attrVal;
  return unmarshall({ v: attrVal }).v;
}

function unwrapItem(attrMap) {
  if (!attrMap) return {};
  return unmarshall(attrMap);
}

function wrapItem(obj) {
  if (!obj) return undefined;
  return marshall(obj, { removeUndefinedValues: true });
}

function resolveName(token, names = {}) {
  return names[token] || token;
}

function evalFilterOrCondition(item, expr, names = {}, values = {}) {
  if (!expr) return true;
  const parts = expr.split(/\s+AND\s+/i);
  for (const rawPart of parts) {
    const part = rawPart.trim();
    let m;
    if ((m = part.match(/^attribute_exists\(([^)]+)\)$/i))) {
      const col = resolveName(m[1].trim(), names);
      if (item[col] === undefined || item[col] === null) return false;
    } else if ((m = part.match(/^attribute_not_exists\(([^)]+)\)$/i))) {
      const col = resolveName(m[1].trim(), names);
      if (item[col] !== undefined && item[col] !== null) return false;
    } else if ((m = part.match(/^([#\w.]+)\s*(=|>=|<=|>|<|<>)\s*(:\w+)$/))) {
      const col = resolveName(m[1], names);
      const op = m[2];
      const expected = unwrapVal(values[m[3]]);
      const actual = item[col];
      if (actual === undefined || actual === null) return false;
      if (op === "=" && actual != expected) return false;
      if (op === "<>" && actual == expected) return false;
      if (op === ">=" && !(actual >= expected)) return false;
      if (op === "<=" && !(actual <= expected)) return false;
      if (op === ">" && !(actual > expected)) return false;
      if (op === "<" && !(actual < expected)) return false;
    } else if ((m = part.match(/^([#\w.]+)\s+BETWEEN\s+(:\w+)\s+AND\s+(:\w+)$/i))) {
      const col = resolveName(m[1], names);
      const lo = unwrapVal(values[m[2]]);
      const hi = unwrapVal(values[m[3]]);
      const actual = item[col];
      if (actual === undefined || actual < lo || actual > hi) return false;
    }
  }
  return true;
}

function applyUpdateExpression(existing, expr, names = {}, values = {}) {
  const item = { ...(existing || {}) };
  if (!expr) return item;
  const setMatch = expr.match(/^\s*SET\s+(.+)$/i);
  if (setMatch) {
    // Split on commas not inside parentheses
    const assignments = setMatch[1].split(/,(?![^(]*\))/);
    for (const assign of assignments) {
      const m = assign.trim().match(/^([#\w.]+)\s*=\s*(.+)$/);
      if (!m) continue;
      const col = resolveName(m[1], names);
      const rhs = m[2].trim();
      const fnMatch = rhs.match(/^if_not_exists\(\s*[^,]+,\s*(:\w+)\s*\)$/i);
      if (fnMatch) {
        if (item[col] === undefined || item[col] === null) {
          item[col] = unwrapVal(values[fnMatch[1]]);
        }
      } else if (rhs.startsWith(":")) {
        item[col] = unwrapVal(values[rhs]);
      }
    }
  }
  return item;
}

// ── Supabase-backed DynamoDB Client ─────────────────────────────────────────
class SupabaseDynamoDBClient {
  async send(command) {
    const name = command.constructor.name;
    const input = command.input || {};
    const tableName = input.TableName;
    const schema = TABLE_SCHEMAS[tableName];
    if (!schema) {
      throw new Error(`Unknown table "${tableName}" in TABLE_SCHEMAS`);
    }
    const pool = getPool();
    const { pk, sk } = schema;

    if (name === "GetItemCommand") {
      const keyObj = unwrapItem(input.Key);
      let res;
      if (sk) {
        res = await pool.query(
          `SELECT data FROM "${tableName}" WHERE "${pk}" = $1 AND "${sk}" = $2 LIMIT 1`,
          [String(keyObj[pk]), String(keyObj[sk])]
        );
      } else {
        res = await pool.query(
          `SELECT data FROM "${tableName}" WHERE "${pk}" = $1 LIMIT 1`,
          [String(keyObj[pk])]
        );
      }
      return res.rows[0] ? { Item: wrapItem(res.rows[0].data) } : {};
    }

    if (name === "PutItemCommand") {
      const item = unwrapItem(input.Item);
      const pkVal = String(item[pk]);
      const skVal = sk ? String(item[sk] ?? "") : null;

      if (input.ConditionExpression && /attribute_not_exists/i.test(input.ConditionExpression)) {
        const conflictCols = sk ? `"${pk}", "${sk}"` : `"${pk}"`;
        const sql = sk
          ? `INSERT INTO "${tableName}" ("${pk}", "${sk}", data, updated_at) VALUES ($1, $2, $3::jsonb, NOW()) ON CONFLICT (${conflictCols}) DO NOTHING RETURNING "${pk}"`
          : `INSERT INTO "${tableName}" ("${pk}", data, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (${conflictCols}) DO NOTHING RETURNING "${pk}"`;
        const params = sk ? [pkVal, skVal, JSON.stringify(item)] : [pkVal, JSON.stringify(item)];
        const res = await pool.query(sql, params);
        if (res.rowCount === 0) {
          const err = new Error("The conditional request failed");
          err.name = "ConditionalCheckFailedException";
          throw err;
        }
        return {};
      }

      if (sk) {
        await pool.query(
          `INSERT INTO "${tableName}" ("${pk}", "${sk}", data, updated_at)
           VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT ("${pk}", "${sk}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [pkVal, skVal, JSON.stringify(item)]
        );
      } else {
        await pool.query(
          `INSERT INTO "${tableName}" ("${pk}", data, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT ("${pk}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [pkVal, JSON.stringify(item)]
        );
      }
      return {};
    }

    if (name === "UpdateItemCommand") {
      const keyObj = unwrapItem(input.Key);
      const pkVal = String(keyObj[pk]);
      const skVal = sk ? String(keyObj[sk] ?? "") : null;
      const existingRes = sk
        ? await pool.query(`SELECT data FROM "${tableName}" WHERE "${pk}" = $1 AND "${sk}" = $2`, [pkVal, skVal])
        : await pool.query(`SELECT data FROM "${tableName}" WHERE "${pk}" = $1`, [pkVal]);
      const current = existingRes.rows[0]?.data || { ...keyObj };
      const updated = applyUpdateExpression(
        current,
        input.UpdateExpression,
        input.ExpressionAttributeNames,
        input.ExpressionAttributeValues
      );
      if (sk) {
        await pool.query(
          `INSERT INTO "${tableName}" ("${pk}", "${sk}", data, updated_at)
           VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT ("${pk}", "${sk}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [pkVal, skVal, JSON.stringify(updated)]
        );
      } else {
        await pool.query(
          `INSERT INTO "${tableName}" ("${pk}", data, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT ("${pk}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [pkVal, JSON.stringify(updated)]
        );
      }
      return { Attributes: wrapItem(updated) };
    }

    if (name === "DeleteItemCommand") {
      const keyObj = unwrapItem(input.Key);
      if (sk) {
        await pool.query(`DELETE FROM "${tableName}" WHERE "${pk}" = $1 AND "${sk}" = $2`, [
          String(keyObj[pk]),
          String(keyObj[sk]),
        ]);
      } else {
        await pool.query(`DELETE FROM "${tableName}" WHERE "${pk}" = $1`, [String(keyObj[pk])]);
      }
      return {};
    }

    if (name === "QueryCommand") {
      const names = input.ExpressionAttributeNames || {};
      const vals = input.ExpressionAttributeValues || {};
      // Extract pk value from KeyConditionExpression
      let pkVal = null;
      const kce = input.KeyConditionExpression || "";
      const pkMatch = kce.match(new RegExp(`(?:#\\w+|${pk})\\s*=\\s*(:\\w+)`));
      if (pkMatch && vals[pkMatch[1]]) {
        pkVal = String(unwrapVal(vals[pkMatch[1]]));
      } else {
        // Fallback: first value
        const firstKey = Object.keys(vals)[0];
        if (firstKey) pkVal = String(unwrapVal(vals[firstKey]));
      }

      const orderDir = input.ScanIndexForward === false ? "DESC" : "ASC";
      const orderClause = sk ? `ORDER BY "${sk}" ${orderDir}` : `ORDER BY updated_at ${orderDir}`;
      const res = pkVal !== null
        ? await pool.query(`SELECT data FROM "${tableName}" WHERE "${pk}" = $1 ${orderClause}`, [pkVal])
        : await pool.query(`SELECT data FROM "${tableName}" ${orderClause}`);

      let rows = res.rows.map((r) => r.data);
      // Apply sort key range conditions & FilterExpression in JS for exact DynamoDB semantics
      const parts = kce.split(/\s+AND\s+/i).slice(1);
      if (parts.length > 0) {
        rows = rows.filter((item) => evalFilterOrCondition(item, parts.join(" AND "), names, vals));
      }
      if (input.FilterExpression) {
        rows = rows.filter((item) => evalFilterOrCondition(item, input.FilterExpression, names, vals));
      }
      if (input.Limit && rows.length > input.Limit) {
        rows = rows.slice(0, input.Limit);
      }
      return { Items: rows.map(wrapItem), Count: rows.length };
    }

    if (name === "ScanCommand") {
      const res = await pool.query(`SELECT data FROM "${tableName}"`);
      let rows = res.rows.map((r) => r.data);
      if (input.FilterExpression) {
        rows = rows.filter((item) =>
          evalFilterOrCondition(
            item,
            input.FilterExpression,
            input.ExpressionAttributeNames,
            input.ExpressionAttributeValues
          )
        );
      }
      if (input.Limit && rows.length > input.Limit) {
        rows = rows.slice(0, input.Limit);
      }
      return { Items: rows.map(wrapItem), Count: rows.length };
    }

    throw new Error(`Unsupported DynamoDB command in Supabase shim: ${name}`);
  }
}

// ── Local Lambda Bridge ─────────────────────────────────────────────────────
function findLambdaRegistry() {
  const reg = {};
  const lambdasRoot = path.join(REPO_ROOT, "lambdas");
  const infraDir = path.join(REPO_ROOT, "infra");
  for (const grp of fs.readdirSync(lambdasRoot)) {
    const grpPath = path.join(lambdasRoot, grp);
    if (!fs.statSync(grpPath).isDirectory()) continue;
    for (const fnName of fs.readdirSync(grpPath)) {
      const fnDir = path.join(grpPath, fnName);
      if (!fs.statSync(fnDir).isDirectory()) continue;
      const cfgPath = path.join(infraDir, `lambda-${fnName}.json`);
      let runtime = "nodejs20.x";
      let handler = "index.handler";
      let env = {};
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")).Configuration;
        runtime = cfg.Runtime || runtime;
        handler = cfg.Handler || handler;
        env = cfg.Environment?.Variables || {};
      }
      reg[fnName] = { dir: fnDir, runtime, handler, group: grp, env };
    }
  }
  return reg;
}

const LAMBDA_REGISTRY = findLambdaRegistry();

const VERCEL_SKIP_ENV = new Set(["SALES_AGENT", "RAG_AGENT", "PDF_AGENT", "CALL_AGENT", "REDIRECT_URI"]);

function getPerLambdaOverrides(meta) {
  const overrides = {};
  for (const [k, v] of Object.entries(meta.env || {})) {
    if (!v || String(v).startsWith("<REDACTED")) continue;
    if (process.env.VERCEL && VERCEL_SKIP_ENV.has(k)) continue;
    overrides[k] = v;
  }
  return overrides;
}

async function invokeLocalLambda(functionName, payloadObj) {
  const fnName = String(functionName).split(":").pop();
  const meta = LAMBDA_REGISTRY[fnName];
  if (!meta) {
    throw new Error(`Local Lambda "${fnName}" not found in registry`);
  }

  const overrides = getPerLambdaOverrides(meta);

  if (meta.runtime.startsWith("nodejs")) {
    const [fileBase, exportName] = meta.handler.split(".");
    const entryPath = path.join(meta.dir, `${fileBase}.js`);
    const prev = {};
    for (const [k, v] of Object.entries(overrides)) {
      prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
      process.env[k] = v;
    }
    try {
      const mod = require(entryPath);
      const fn = mod[exportName || "handler"];
      if (typeof fn !== "function") {
        throw new Error(`Handler ${meta.handler} not exported in ${entryPath}`);
      }
      return await fn(payloadObj, { functionName: fnName });
    } finally {
      for (const [k, oldVal] of Object.entries(prev)) {
        if (oldVal === undefined) delete process.env[k];
        else process.env[k] = oldVal;
      }
    }
  }

  if (meta.runtime.startsWith("python")) {
    const runnerPath = path.join(REPO_ROOT, "local-server", "py_runner.py");
    const proc = spawnSync(
      "python3",
      [runnerPath, meta.dir, meta.handler],
      {
        input: JSON.stringify(payloadObj || {}),
        encoding: "utf8",
        env: {
          ...process.env,
          ...overrides,
          PYTHONPATH: `${meta.dir}:${path.join(REPO_ROOT, "shared", "runtime", "python")}:${process.env.PYTHONPATH || ""}`,
        },
        timeout: 120000,
      }
    );
    if (proc.error && fnName === "amai-chat-v2") {
      // Serverless Node fallback (e.g. Vercel) when python3 binary is unavailable: render template.html directly
      const info = payloadObj?.business_info || {};
      const name = (info.business_name || "Your_Business").replace(/[^a-zA-Z0-9]/g, "_");
      const key = `strategies/${name}_${Date.now()}.html`;
      const tplPath = path.join(REPO_ROOT, "lambdas", "core", "amai-chat-v2", "template.html");
      let html = fs.existsSync(tplPath)
        ? fs.readFileSync(tplPath, "utf8")
        : `<!DOCTYPE html><html><body><h1>AMAI Strategy — ${info.business_name || "Business"}</h1></body></html>`;
      const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const reps = {
        "{{business_name}}": esc(info.business_name || "Your Business"),
        "{{city}}": esc(info.city || "Your City"),
        "{{budget}}": esc(info.budget || "15000"),
        "{{goal}}": esc(info.goal || "Grow business"),
        "{{products}}": esc(info.products || "Products & Services"),
        "{{phone}}": esc(info.phone || payloadObj?.phone || ""),
        "{{competitors}}": esc(info.competitors || "Local competitors"),
        "{{usp}}": esc(info.usp || "Quality service"),
        "{{customers_find}}": esc(info.customers_find || "Online & local search"),
      };
      for (const [k, v] of Object.entries(reps)) html = html.split(k).join(v);
      const bucket = process.env.PDF_BUCKET || "amai-pdfs-maniraj";
      const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");
      const s3 = new S3Client({ region: process.env.AWS_REGION || "us-east-1" });
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: html, ContentType: "text/html" }));
      return {
        success: true,
        pdf_url: process.env.STORAGE_PROVIDER === "s3"
          ? await require("@aws-sdk/s3-request-presigner").getSignedUrl(
              s3,
              new (require("@aws-sdk/client-s3").GetObjectCommand)({ Bucket: bucket, Key: key }),
              { expiresIn: 86400 }
            )
          : `/s3/${bucket}/${key}`,
      };
    }
    if (proc.status !== 0) {
      throw new Error(`Python Lambda ${fnName} failed: ${proc.stderr || proc.stdout || proc.error?.message}`);
    }
    const lines = proc.stdout.trim().split("\n");
    const lastLine = lines[lines.length - 1];
    return JSON.parse(lastLine);
  }

  throw new Error(`Unsupported runtime ${meta.runtime} for ${fnName}`);
}

class LocalLambdaClient {
  async send(command) {
    const input = command.input || {};
    const payload = input.Payload
      ? JSON.parse(Buffer.isBuffer(input.Payload) ? input.Payload.toString("utf8") : String(input.Payload))
      : {};
    if (input.InvocationType === "Event") {
      // Async fire-and-forget
      invokeLocalLambda(input.FunctionName, payload).catch((err) =>
        console.error(`[LocalLambda async error] ${input.FunctionName}:`, err)
      );
      return { StatusCode: 202 };
    }
    const result = await invokeLocalLambda(input.FunctionName, payload);
    return {
      StatusCode: 200,
      Payload: Buffer.from(JSON.stringify(result)),
    };
  }
}

// ── Local S3 Storage Shim ───────────────────────────────────────────────────
class LocalS3Client {
  async send(command) {
    const name = command.constructor.name;
    const input = command.input || {};
    const filePath = path.join(REPO_ROOT, "s3-assets", input.Bucket, input.Key);

    if (name === "GetObjectCommand") {
      if (!fs.existsSync(filePath)) {
        const err = new Error(`NoSuchKey: ${input.Bucket}/${input.Key}`);
        err.name = "NoSuchKey";
        throw err;
      }
      const data = fs.readFileSync(filePath);
      return {
        Body: {
          transformToString: async () => data.toString("utf8"),
          transformToByteArray: async () => new Uint8Array(data),
        },
      };
    }

    if (name === "PutObjectCommand") {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, input.Body);
      } catch {
        const tmpPath = path.join("/tmp", "s3-assets", input.Bucket, input.Key);
        fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
        fs.writeFileSync(tmpPath, input.Body);
      }
      return { ETag: '"local"' };
    }

    throw new Error(`Unsupported S3 command in local shim: ${name}`);
  }
}

// ── Install require() hook ──────────────────────────────────────────────────
let _installed = false;
function installShims() {
  if (_installed) return;
  _installed = true;

  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const loaded = originalLoad.apply(this, arguments);

    if (request === "@aws-sdk/client-dynamodb" && process.env.DB_PROVIDER === "supabase") {
      return { ...loaded, DynamoDBClient: SupabaseDynamoDBClient };
    }
    if (request === "@aws-sdk/client-lambda" && process.env.LOCAL_LAMBDA_BRIDGE === "true") {
      return { ...loaded, LambdaClient: LocalLambdaClient };
    }
    if (request === "@aws-sdk/client-s3" && process.env.STORAGE_PROVIDER === "local") {
      return { ...loaded, S3Client: LocalS3Client };
    }
    return loaded;
  };
}

module.exports = {
  installShims,
  invokeLocalLambda,
  LAMBDA_REGISTRY,
  getPool,
  TABLE_SCHEMAS,
};
