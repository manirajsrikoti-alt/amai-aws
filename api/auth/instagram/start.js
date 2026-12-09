"use strict";

const { signOAuthState } = require("../../../shared/security/crypto-utils");

module.exports = async (req, res) => {
  const phone = String(req.query.phone || "").trim();
  if (!phone) {
    return res.status(400).json({ error: "phone is required" });
  }
  const appId = process.env.APP_ID || "886379964066320";
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || "https";
  const redirectUri =
    process.env.REDIRECT_URI && !process.env.REDIRECT_URI.includes("lambda-url")
      ? process.env.REDIRECT_URI
      : `${proto}://${host}/api/auth/instagram/callback`;

  const state = signOAuthState(phone);
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "instagram_business_basic,instagram_business_content_publish",
    state,
  });

  return res.status(200).json({
    auth_url: `https://www.instagram.com/oauth/authorize?${params.toString()}`,
    redirect_uri: redirectUri,
  });
};
