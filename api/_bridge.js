"use strict";

const { installShims, invokeLocalLambda, LAMBDA_REGISTRY, getPool } = require("../shared/runtime/node/aws-shims");
installShims();

function toEvent(req) {
  return {
    httpMethod: req.method,
    path: req.url,
    headers: req.headers,
    queryStringParameters: req.query || {},
    body: req.method === "GET" || req.method === "HEAD" ? null : JSON.stringify(req.body || {}),
    requestContext: { http: { method: req.method, path: req.url } },
  };
}

function sendResult(res, result) {
  if (result && typeof result === "object" && "statusCode" in result) {
    if (result.headers) {
      for (const [k, v] of Object.entries(result.headers)) {
        res.setHeader(k, v);
      }
    }
    const status = result.statusCode || 200;
    if (typeof result.body === "string") {
      try {
        return res.status(status).json(JSON.parse(result.body));
      } catch {
        return res.status(status).send(result.body);
      }
    }
    return res.status(status).json(result.body ?? {});
  }
  return res.status(200).json(result ?? {});
}

module.exports = {
  installShims,
  invokeLocalLambda,
  LAMBDA_REGISTRY,
  getPool,
  toEvent,
  sendResult,
};
