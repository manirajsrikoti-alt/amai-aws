"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { Resvg } = require("@resvg/resvg-js");
const { buildPosterSvg } = require("./post-renderer");

const REPO_ROOT = path.resolve(__dirname, "../../..");

/**
 * Renders a 1080x1920 vertical Instagram Reel MP4 using FFmpeg + Resvg transparent/branded overlay.
 * Works with a shop photo/video clip OR generates a branded animated Reel cleanly without GPU.
 */
async function renderReel({
  customer_id = "demo",
  business_name = "AMAI Partner",
  hook_text = "Watch how we make it fresh!",
  cta_text = "DM OFFER to book today",
  brand_color = "#ff4b2b",
  source_path = null,
  duration_sec = 5,
} = {}) {
  const bucket = process.env.PDF_BUCKET || "amai-pdfs-maniraj";
  const safeCust = String(customer_id).replace(/[^a-zA-Z0-9_-]/g, "_");
  const baseName = `reels/${safeCust}_${Date.now()}`;
  const outRel = `${baseName}.mp4`;

  let outDir = path.join(REPO_ROOT, "s3-assets", bucket, "reels");
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch {
    outDir = path.join("/tmp", "s3-assets", bucket, "reels");
    fs.mkdirSync(outDir, { recursive: true });
  }
  const outMp4 = path.join(outDir, path.basename(outRel));
  const overlayPng = path.join("/tmp", `${safeCust}_overlay_${Date.now()}.png`);

  // Render crisp 1080x1920 poster/hook overlay frame via Resvg
  const svg = buildPosterSvg({
    business_name,
    headline: hook_text,
    offer_badge: "NEW REEL",
    cta: cta_text,
    brand_color,
    width: 1080,
    height: 1920,
  });
  const pngBuffer = new Resvg(svg, { fitTo: { mode: "width", value: 1080 } }).render().asPng();
  fs.writeFileSync(overlayPng, pngBuffer);

  const dur = Math.min(30, Math.max(3, Number(duration_sec) || 5));
  let ffmpegArgs;

  if (source_path && fs.existsSync(source_path)) {
    const isImage = /\.(png|jpe?g|webp)$/i.test(source_path);
    if (isImage) {
      ffmpegArgs = [
        "-y",
        "-loop", "1", "-t", String(dur), "-i", source_path,
        "-i", overlayPng,
        "-filter_complex", "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920[bg];[1:v]format=rgba,colorchannelmixer=aa=0.55[ov];[bg][ov]overlay=0:0",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30", "-t", String(dur), outMp4,
      ];
    } else {
      ffmpegArgs = [
        "-y",
        "-t", String(dur), "-i", source_path,
        "-i", overlayPng,
        "-filter_complex", "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920[bg];[1:v]format=rgba,colorchannelmixer=aa=0.45[ov];[bg][ov]overlay=0:0",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", outMp4,
      ];
    }
  } else {
    ffmpegArgs = [
      "-y",
      "-loop", "1", "-t", String(dur), "-i", overlayPng,
      "-vf", "scale=1080:1920,zoompan=z='min(zoom+0.001,1.08)':d=150:s=1080x1920",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30", "-t", String(dur), outMp4,
    ];
  }

  const proc = spawnSync("ffmpeg", ffmpegArgs, { encoding: "utf8", timeout: 60000 });
  try { fs.unlinkSync(overlayPng); } catch {}

  if (proc.status !== 0) {
    throw new Error(`FFmpeg Reel render failed: ${proc.stderr || proc.error?.message}`);
  }

  const stat = fs.statSync(outMp4);
  return {
    success: true,
    media_type: "REELS",
    duration_sec: dur,
    bytes: stat.size,
    output_path: outMp4,
    url: `/s3/${bucket}/${outRel}`,
  };
}

/**
 * Pluggable AI Image-to-Video provider adapter (Amazon Nova Reel / Higgsfield / fal.ai).
 */
async function startAiVideoJob({ provider = "nova_reel", prompt, image_base64 = null, s3_output_bucket }) {
  if (provider === "nova_reel") {
    const { BedrockRuntimeClient, StartAsyncInvokeCommand } = require("@aws-sdk/client-bedrock-runtime");
    const br = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });
    const modelInput = {
      taskType: "TEXT_VIDEO",
      textToVideoParams: {
        text: prompt,
        ...(image_base64 ? { images: [{ format: "png", source: { bytes: image_base64 } }] } : {}),
      },
      videoGenerationConfig: { durationSeconds: 6, fps: 24, dimension: "1280x720" },
    };
    const outBucket = s3_output_bucket || "bedrock-video-generation-us-east-1-wu3att";
    const res = await br.send(
      new StartAsyncInvokeCommand({
        modelId: "amazon.nova-reel-v1:0",
        modelInput,
        outputDataConfig: { s3OutputDataConfig: { s3Uri: `s3://${outBucket}/` } },
      })
    );
    return { provider: "nova_reel", invocationArn: res.invocationArn, status: "started" };
  }
  throw new Error(`Configure ${provider} API key in .env to enable ${provider} provider`);
}

module.exports = { renderReel, startAiVideoJob };
