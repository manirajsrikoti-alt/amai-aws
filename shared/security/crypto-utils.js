"use strict";

const crypto = require("crypto");

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getEncryptionKey() {
  const raw = process.env.TOKEN_ENCRYPTION_KEY || process.env.APP_SECRET || "";
  if (!raw) return null;
  return crypto.createHash("sha256").update(raw).digest();
}

function encryptToken(plaintext) {
  if (!plaintext || String(plaintext).startsWith("enc:v1:")) return plaintext;
  const key = getEncryptionKey();
  if (!key) return plaintext;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

function decryptToken(stored) {
  if (!stored || !String(stored).startsWith("enc:v1:")) return stored;
  const key = getEncryptionKey();
  if (!key) throw new Error("TOKEN_ENCRYPTION_KEY is required to decrypt stored tokens");
  const parts = String(stored).slice(7).split(".");
  if (parts.length !== 3) throw new Error("Malformed encrypted token");
  const iv = Buffer.from(parts[0], "base64url");
  const tag = Buffer.from(parts[1], "base64url");
  const enc = Buffer.from(parts[2], "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

function getStateSecret() {
  return process.env.OAUTH_STATE_SECRET || process.env.APP_SECRET || "";
}

function signOAuthState(customerId) {
  const secret = getStateSecret();
  const ts = Date.now().toString();
  const payload = Buffer.from(`${customerId}|${ts}`, "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyOAuthState(state, maxAgeMs = 15 * 60 * 1000) {
  if (!state) return null;
  const secret = getStateSecret();
  if (!secret || !String(state).includes(".")) {
    return process.env.ALLOW_UNSIGNED_OAUTH_STATE === "true" ? String(state) : null;
  }
  const [payload, sig] = String(state).split(".");
  if (!payload || !sig) return null;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const decoded = Buffer.from(payload, "base64url").toString("utf8");
  const idx = decoded.lastIndexOf("|");
  if (idx === -1) return null;
  const customerId = decoded.slice(0, idx);
  const ts = Number(decoded.slice(idx + 1));
  if (!Number.isFinite(ts) || Date.now() - ts > maxAgeMs) return null;
  return customerId;
}

function verifyMetaSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader || !String(signatureHeader).startsWith("sha256=")) {
    return false;
  }
  const expected =
    "sha256=" +
    crypto
      .createHmac("sha256", secret)
      .update(Buffer.isBuffer(rawBody) ? rawBody : String(rawBody || ""), "utf8")
      .digest("hex");
  const a = Buffer.from(String(signatureHeader));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isAuthorizedAdmin(req) {
  const expected = process.env.ADMIN_API_KEY;
  if (!expected) return false;
  const auth = req.headers?.authorization || req.headers?.Authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : req.headers?.["x-admin-key"] || "";
  if (!token) return false;
  const a = Buffer.from(String(token));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  escapeHtml,
  encryptToken,
  decryptToken,
  signOAuthState,
  verifyOAuthState,
  verifyMetaSignature,
  isAuthorizedAdmin,
};
