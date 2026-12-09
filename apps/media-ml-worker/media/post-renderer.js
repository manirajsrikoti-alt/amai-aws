"use strict";

const fs = require("fs");
const path = require("path");
const { Resvg } = require("@resvg/resvg-js");

const REPO_ROOT = path.resolve(__dirname, "../../..");

function escXml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function wrapLines(text, maxChars = 22) {
  const words = String(text || "").split(/\s+/);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > maxChars && cur) {
      lines.push(cur);
      cur = w;
    } else {
      cur = (cur + " " + w).trim();
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 4);
}

function buildPosterSvg({
  business_name = "AMAI Partner",
  headline = "Fresh Daily Specials",
  offer_badge = "LIMITED OFFER",
  cta = "DM us or Visit Today",
  brand_color = "#ff4b2b",
  width = 1080,
  height = 1350,
}) {
  const lines = wrapLines(headline, 20);
  const lineSpans = lines
    .map((ln, idx) => `<text x="90" y="${430 + idx * 96}" font-family="Arial, Helvetica, sans-serif" font-size="78" font-weight="800" fill="#f5f2ed">${escXml(ln)}</text>`)
    .join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0b0b0f"/>
      <stop offset="100%" stop-color="#191318"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${escXml(brand_color)}"/>
      <stop offset="100%" stop-color="#ff8c00"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bg)"/>
  <circle cx="920" cy="180" r="240" fill="${escXml(brand_color)}" opacity="0.14"/>
  <circle cx="140" cy="1180" r="280" fill="#ff8c00" opacity="0.10"/>

  <!-- Brand Header -->
  <rect x="90" y="95" width="12" height="44" rx="6" fill="url(#accent)"/>
  <text x="120" y="130" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700" fill="#f0ede8">${escXml(business_name.toUpperCase())}</text>

  <!-- Offer Pill -->
  <rect x="90" y="210" width="380" height="64" rx="32" fill="url(#accent)"/>
  <text x="280" y="253" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="28" font-weight="800" fill="#ffffff">${escXml(offer_badge.toUpperCase())}</text>

  <!-- Main Headline -->
  ${lineSpans}

  <!-- Divider Card -->
  <rect x="90" y="880" width="900" height="210" rx="24" fill="#141419" stroke="#2c2c35" stroke-width="2"/>
  <text x="140" y="965" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="600" fill="#b8b3ac">Tap the link or message us on WhatsApp</text>
  <rect x="140" y="1000" width="460" height="62" rx="12" fill="url(#accent)"/>
  <text x="370" y="1041" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="28" font-weight="800" fill="#ffffff">${escXml(cta)}</text>

  <!-- Footer -->
  <text x="90" y="1260" font-family="Arial, Helvetica, sans-serif" font-size="24" fill="#6d6a65">Powered by AMAI Growth OS</text>
</svg>`;
}

async function renderStaticPost(opts = {}) {
  const bucket = process.env.PDF_BUCKET || "amai-pdfs-maniraj";
  const safeCust = String(opts.customer_id || "demo").replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `posts/${safeCust}_${Date.now()}.png`;
  const svg = buildPosterSvg(opts);

  const resvg = new Resvg(svg, { fitTo: { mode: "width", value: opts.width || 1080 } });
  const pngData = resvg.render().asPng();

  let outPath = path.join(REPO_ROOT, "s3-assets", bucket, filename);
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, pngData);
  } catch {
    outPath = path.join("/tmp", "s3-assets", bucket, filename);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, pngData);
  }

  return {
    success: true,
    media_type: "IMAGE",
    width: opts.width || 1080,
    height: opts.height || 1350,
    bytes: pngData.length,
    output_path: outPath,
    url: `/s3/${bucket}/${filename}`,
  };
}

module.exports = { renderStaticPost, buildPosterSvg };
