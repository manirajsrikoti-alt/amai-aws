/**
 * amai-chime-call
 * ─────────────────────────────────────────────────────────────
 * Initiates an outbound call via Amazon Chime SDK Voice
 * (SIP Media Application).
 *
 * Improvements vs original:
 *  1. normalizePhone() — robust E.164 formatting, same logic as
 *     orchestrator-v2 so +91 is never double-prefixed.
 *  2. Explicit env var validation with clear error messages.
 *  3. Retries: transient Chime errors (ThrottlingException,
 *     ServiceUnavailableException) are retried up to 3 times
 *     with exponential backoff before giving up.
 *  4. Arguments values cast to strings — Chime rejects non-string
 *     values in the Arguments map silently.
 *  5. Structured logging (JSON lines) for easy CloudWatch filtering.
 *  6. Mock mode preserved but clearly flagged in response.
 *  7. Response body always parsed consistently (was missing for
 *     success path in original — returned raw SDK object fields
 *     that may be undefined).
 */

const { ChimeSDKVoiceClient, CreateSipMediaApplicationCallCommand } = require("@aws-sdk/client-chime-sdk-voice");

// ── CONFIG ────────────────────────────────────────────────────
const REGION                 = process.env.AWS_REGION            || "us-east-1";
const SIP_MEDIA_APP_ID       = process.env.SIP_MEDIA_APPLICATION_ID;
const FROM_PHONE_NUMBER      = process.env.FROM_PHONE_NUMBER;
const MAX_RETRIES            = 3;

// Chime error codes that are worth retrying
const RETRYABLE_ERRORS = new Set([
  "ThrottlingException",
  "ServiceUnavailableException",
  "RequestLimitExceeded",
]);

const chime = new ChimeSDKVoiceClient({ region: REGION });

// ── LOGGING ───────────────────────────────────────────────────
const log = {
  info:  (msg, data) => console.log(JSON.stringify({ level: "INFO",  msg, ...data })),
  warn:  (msg, data) => console.warn(JSON.stringify({ level: "WARN",  msg, ...data })),
  error: (msg, data) => console.error(JSON.stringify({ level: "ERROR", msg, ...data })),
};

// ── MAIN HANDLER ──────────────────────────────────────────────
exports.handler = async (event) => {
  log.info("amai-chime-call triggered", { event });

  // ── Input validation ────────────────────────────────────────
  const rawPhone = event.primaryKey || event.phoneNumber || "";
  const userData = event.userData   || {};
  const language = event.language   || "english";

  if (!rawPhone) {
    return respond(400, { success: false, error: "primaryKey (phone number) is required" });
  }

  const toNumber = normalizePhone(rawPhone);
  if (!toNumber) {
    return respond(400, { success: false, error: `Invalid phone number: "${rawPhone}"` });
  }

  log.info("Calling", { toNumber, businessName: userData.business_name });

  // ── Mock mode (Chime not configured) ───────────────────────
  if (!SIP_MEDIA_APP_ID || !FROM_PHONE_NUMBER) {
    log.warn("Chime env vars not set — running in mock mode", {
      SIP_MEDIA_APPLICATION_ID: !!SIP_MEDIA_APP_ID,
      FROM_PHONE_NUMBER:        !!FROM_PHONE_NUMBER,
    });
    return respond(200, {
      success:     true,
      mock:        true,
      phoneNumber: toNumber,
      message:     "Mock mode: set SIP_MEDIA_APPLICATION_ID and FROM_PHONE_NUMBER to enable real calls.",
    });
  }

  // ── Build Chime arguments ───────────────────────────────────
  // All values MUST be strings — Chime silently rejects non-strings.
  const callArguments = {
    business_name: String(userData.business_name || ""),
    products:      String(userData.products      || ""),
    city:          String(userData.city          || ""),
    budget:        String(userData.budget        || ""),
    goal:          String(userData.goal          || ""),
    competitors:   String(userData.competitors   || ""),
    usp:           String(userData.usp           || ""),
    phone:         String(userData.phone         || rawPhone),
    language:      String(language),
  };

  // ── Call Chime with retry ───────────────────────────────────
  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const command = new CreateSipMediaApplicationCallCommand({
        FromPhoneNumber:      FROM_PHONE_NUMBER,
        ToPhoneNumber:        toNumber,
        SipMediaApplicationId: SIP_MEDIA_APP_ID,
        Arguments:            callArguments,
      });

      const res = await chime.send(command);

      log.info("Call initiated", {
        attempt,
        transactionId: res.SipMediaApplicationCall?.TransactionId,
        toNumber,
      });

      return respond(200, {
        success:       true,
        transactionId: res.SipMediaApplicationCall?.TransactionId || null,
        phoneNumber:   toNumber,
        message:       "Call initiated successfully.",
      });

    } catch (err) {
      lastError = err;
      const retryable = RETRYABLE_ERRORS.has(err.name);

      log.error("Chime error", {
        attempt,
        errorName:    err.name,
        errorMessage: err.message,
        retryable,
      });

      if (!retryable || attempt === MAX_RETRIES) break;

      // Exponential backoff: 500ms, 1000ms, 2000ms
      const delay = 500 * Math.pow(2, attempt - 1);
      log.info(`Retrying in ${delay}ms`, { attempt });
      await sleep(delay);
    }
  }

  // All retries exhausted
  return respond(500, {
    success:    false,
    error:      lastError?.message || "Unknown error",
    errorType:  lastError?.name    || "Error",
    retryable:  RETRYABLE_ERRORS.has(lastError?.name),
    phoneNumber: toNumber,
  });
};

// ── HELPERS ───────────────────────────────────────────────────

/**
 * normalizePhone
 * Accepts any Indian mobile number format and returns E.164.
 *   9182399929     → +919182399929
 *   +919182399929  → +919182399929  (no double-prefix)
 *   91 9182399929  → +919182399929
 * Returns null if the number can't be resolved to a valid
 * 10-digit Indian mobile (starting with 6-9).
 */
function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/[^\d]/g, "");
  const last10 = digits.slice(-10);
  if (last10.length !== 10 || !/^[6-9]/.test(last10)) return null;
  return `+91${last10}`;
}

function respond(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type":                "application/json",
      "Access-Control-Allow-Origin": "*",
    },
    body: JSON.stringify(body),
  };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
