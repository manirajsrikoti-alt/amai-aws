"use strict";

const { invokeLocalLambda, sendResult } = require("../_bridge");

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    if (typeof req.rawBody === "string" || Buffer.isBuffer(req.rawBody)) {
      return resolve(req.rawBody.toString("utf8"));
    }
    if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0 && req.readableEnded) {
      return resolve(JSON.stringify(req.body));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

module.exports = async (req, res) => {
  try {
    const rawBody = req.method === "GET" || req.method === "HEAD" ? null : await readRawBody(req);
    const event = {
      httpMethod: req.method,
      path: req.url,
      headers: req.headers,
      queryStringParameters: req.query || {},
      body: rawBody,
      requestContext: { http: { method: req.method, path: req.url } },
    };
    const out = await invokeLocalLambda("amai-whatsapp-approval", event);
    return sendResult(res, out);
  } catch (err) {
    console.error("[vercel /api/whatsapp/approval]", err);
    return res.status(500).json({ error: err.message });
  }
};
