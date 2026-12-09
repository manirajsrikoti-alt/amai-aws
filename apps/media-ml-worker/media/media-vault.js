"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { getPool } = require("../../../shared/runtime/node/aws-shims");

const REPO_ROOT = path.resolve(__dirname, "../../..");

async function ingestMediaAsset({
  customer_id,
  filename = "upload.jpg",
  media_type = "image",
  base64_data = null,
  tags = [],
}) {
  if (!customer_id) throw new Error("customer_id is required");
  const safeName = String(filename).replace(/[^a-zA-Z0-9._-]/g, "_");
  const assetId = `ast_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const s3Key = `media-vault/${customer_id.replace(/[^a-zA-Z0-9+_-]/g, "_")}/${assetId}_${safeName}`;
  const bucket = process.env.PDF_BUCKET || "amai-pdfs-maniraj";

  if (base64_data) {
    const buf = Buffer.from(base64_data, "base64");
    const targetPath = path.join(REPO_ROOT, "s3-assets", bucket, s3Key);
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, buf);
    } catch {
      const tmpPath = path.join("/tmp", "s3-assets", bucket, s3Key);
      fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
      fs.writeFileSync(tmpPath, buf);
    }
  }

  const pool = getPool();
  await pool.query(
    `INSERT INTO public."amai-media-assets" ("assetId", "customerId", "mediaType", "s3Key", tags, data, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, NOW())`,
    [
      assetId,
      customer_id,
      media_type,
      s3Key,
      JSON.stringify(Array.isArray(tags) ? tags : []),
      JSON.stringify({ filename: safeName, bucket, createdAt: new Date().toISOString() }),
    ]
  );

  return {
    success: true,
    asset_id: assetId,
    customer_id,
    media_type,
    s3_key: s3Key,
    local_url: `/s3/${bucket}/${s3Key}`,
  };
}

module.exports = { ingestMediaAsset };
