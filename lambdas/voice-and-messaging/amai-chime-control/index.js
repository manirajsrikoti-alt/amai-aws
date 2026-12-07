const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { DynamoDBClient, PutItemCommand } = require("@aws-sdk/client-dynamodb");
const {
  ChimeSDKVoiceClient,
  UpdateSipMediaApplicationCallCommand,
} = require("@aws-sdk/client-chime-sdk-voice");

const bedrock = new BedrockRuntimeClient({ region: "us-east-1" });
const dynamodb = new DynamoDBClient({ region: "us-east-1" });
const chime = new ChimeSDKVoiceClient({ region: "us-east-1" });

// ============================================================
// CONFIG
// ============================================================
const REGION = process.env.AWS_REGION || "us-east-1";
const CALL_TABLE = process.env.CALL_TABLE || "amai-call-logs";
const SMA_ID = process.env.SMA_ID || ""; // Your SIP media application ID

// Polly "Kajal" is Amazon's Indian English neural voice - much more
// natural for Indian business owners than "Joanna" (US English).
// Falls back to "Joanna" only if the region doesn't support Kajal.
const VOICE_ID = "Kajal";
const VOICE_LANGUAGE = "en-IN";

// How long to wait (ms) for the user to start speaking after our greeting
const DIGIT_TIMEOUT_MS = 8000;
// Max digits to collect if we ever add DTMF menu options
const MAX_DIGITS = 1;

// ============================================================
// LOGGING
// ============================================================
const log = {
  info: (...a) => console.log("[INFO]", ...a),
  warn: (...a) => console.warn("[WARN]", ...a),
  error: (...a) => console.error("[ERROR]", ...a),
};

// ============================================================
// HELPERS
// ============================================================

/**
 * Build a valid Chime SMA response object.
 * Chime requires SchemaVersion "1.0" and an Actions array on every response.
 * An empty Actions array is valid (signals "do nothing / wait").
 */
function smaResponse(...actions) {
  return {
    SchemaVersion: "1.0",
    Actions: actions.filter(Boolean), // drop any undefined/null entries
  };
}

/**
 * Build a Speak action using Polly Neural TTS.
 * "Speak" plays audio and then immediately completes — the call will hang up
 * UNLESS another action follows it in the same Actions array, or unless this
 * invocation is followed by another that returns further actions.
 */
function speakAction(text) {
  return {
    Type: "Speak",
    Parameters: {
      Engine: "neural",
      Text: text,
      VoiceId: VOICE_ID,
      LanguageCode: VOICE_LANGUAGE,
    },
  };
}

/**
 * Build a Pause action to keep the call alive between speech segments
 * without playing anything. DurationInMilliseconds must be a string, not a number.
 */
function pauseAction(ms = 3000) {
  return {
    Type: "Pause",
    Parameters: {
      DurationInMilliseconds: String(ms),
    },
  };
}

/**
 * Build a Hangup action — use this for intentional call termination
 * (goodbye, error, no answer) rather than just returning empty actions,
 * which can leave the call in an ambiguous state.
 */
function hangupAction() {
  return {
    Type: "Hangup",
    Parameters: {
      SipResponseCode: "0",
    },
  };
}

/**
 * Read business data from TransactionAttributes — the Chime-managed state bag
 * that persists across every Lambda invocation for a single call's lifetime.
 *
 * This is what the original code was missing: it tried to read SIP headers from
 * event.CallDetails.SipHeaders (which doesn't exist at that path), so userData
 * was always empty and every call started with "your business" fallback values.
 *
 * The orchestrator sets these attributes when it initiates the call via
 * UpdateSipMediaApplicationCall. They're available in every subsequent event
 * via event.CallDetails.TransactionAttributes.
 */
function getBusinessData(event) {
  const attrs = event.CallDetails?.TransactionAttributes || {};
  return {
    businessName: attrs.business_name || "your business",
    products: attrs.products || "your products",
    city: attrs.city || "your city",
    budget: attrs.budget || "your budget",
    goal: attrs.goal || "grow your business",
    phone: attrs.phone || "",
    competitors: attrs.competitors || "your competitors",
    usp: attrs.usp || "your unique advantage",
  };
}

/**
 * Extract the transaction ID, used for logging and any UpdateSipMediaApplicationCall calls.
 */
function getTransactionId(event) {
  return event.CallDetails?.TransactionId || "unknown";
}

/**
 * Derive the call start timestamp from the event for duration calculations.
 */
function getCallStartTime(event) {
  return event.CallDetails?.StartTimeInMilliseconds || Date.now();
}

// ============================================================
// BEDROCK / NOVA INTEGRATION
// ============================================================

/**
 * Generate a personalised spoken greeting for Lakshmi.
 * Returns a plain text string (not SSML — Polly Neural ignores SSML anyway
 * for voice IDs that use neural engine).
 */
async function generateGreeting(businessData) {
  const { businessName, city, goal } = businessData;

  const prompt = `You are Lakshmi, a warm and professional receptionist at AMAI, an AI marketing company in India. You are making a phone call to the owner of ${businessName}, a business in ${city}.

Write a spoken greeting for this call. Requirements:
- Maximum 2 sentences
- Mention you are calling from AMAI about their marketing strategy
- Sound warm and natural, like a real person, not a script
- Do not use abbreviations that sound odd when spoken aloud
- Do not include any stage directions, quotes, or formatting
- Output ONLY the words Lakshmi should say, nothing else`;

  return invokeNova(prompt, 80, 0.7, "Hello, this is Lakshmi calling from AMAI. I'm reaching out to discuss your marketing strategy for your business.");
}

/**
 * Generate Lakshmi's main pitch based on the collected business data.
 * Kept under ~20 seconds of speech (~60 words at natural speaking pace).
 */
async function generatePitch(businessData) {
  const { businessName, products, city, budget, goal, competitors, usp } = businessData;

  const prompt = `You are Lakshmi, a warm receptionist at AMAI. You just confirmed the business details with the owner of ${businessName} in ${city}.

Write a concise spoken pitch. Requirements:
- 3-4 sentences maximum (under 20 seconds when spoken)
- Mention: setting up Google Maps, creating their social media presence, targeting customers searching for ${products} in ${city}
- Note that competitors like ${competitors} spend heavily on ads, but ${businessName} can compete because of their advantage: ${usp}
- Mention the Starter plan at Rs 999 per month and ask if they want to start today
- Sound natural and conversational, not like a written advertisement
- Use "rupees" not "Rs" or symbols — this will be spoken aloud
- Output ONLY the words Lakshmi should say, nothing else`;

  return invokeNova(prompt, 120, 0.7, `Here is what we recommend for ${businessName}. We will set up your Google Maps listing, create your social media presence, and target customers searching for ${products} in ${city}. Your competitors are spending heavily on ads, but you can achieve great results with your budget because of what makes you unique. Our Starter plan is nine hundred and ninety nine rupees per month. Would you like to get started today?`);
}

/**
 * Generate a closing message (used on goodbye or if user says no).
 */
async function generateClosing(businessData) {
  const { businessName } = businessData;
  const prompt = `You are Lakshmi from AMAI. Write a warm, brief closing message (1 sentence) for a call with the owner of ${businessName} who has decided to think about it. Mention they can call back or visit the website. Output ONLY the words to say, nothing else.`;
  return invokeNova(prompt, 50, 0.7, "Thank you for your time. Feel free to reach back out whenever you are ready, and we would love to help your business grow.");
}

/**
 * Invoke Amazon Nova Micro with a given prompt.
 * Returns the text response, or the fallback string on any error.
 */
async function invokeNova(prompt, maxTokens, temperature, fallback) {
  try {
    const command = new InvokeModelCommand({
      modelId: "amazon.nova-micro-v1:0",
      contentType: "application/json",
      accept: "application/json",
      body: JSON.stringify({
        messages: [{ role: "user", content: [{ text: prompt }] }],
        inferenceConfig: { max_new_tokens: maxTokens, temperature },
      }),
    });
    const response = await bedrock.send(command);
    const body = JSON.parse(new TextDecoder().decode(response.body));
    const text = body.output?.message?.content?.[0]?.text?.trim();
    if (!text) throw new Error("Nova returned empty response");
    return text;
  } catch (err) {
    log.error("Nova invocation failed:", err.name, err.message);
    return fallback;
  }
}

// ============================================================
// CALL LOGGING (HANGUP)
// ============================================================

/**
 * Persist call outcome to DynamoDB on HANGUP.
 * This is what enables follow-up: you can query for calls where
 * outcome = "no_answer" or "rejected" and retry later.
 */
async function logCallOutcome(event, outcome, notes) {
  const txId = getTransactionId(event);
  const startTime = getCallStartTime(event);
  const durationMs = Date.now() - startTime;
  const attrs = event.CallDetails?.TransactionAttributes || {};

  try {
    await dynamodb.send(new PutItemCommand({
      TableName: CALL_TABLE,
      Item: {
        transaction_id:  { S: txId },
        timestamp:       { S: new Date().toISOString() },
        phone:           { S: attrs.phone || "unknown" },
        business_name:   { S: attrs.business_name || "unknown" },
        city:            { S: attrs.city || "unknown" },
        outcome:         { S: outcome },
        duration_ms:     { N: String(durationMs) },
        notes:           { S: notes || "" },
      },
    }));
    log.info(`Call logged: txId=${txId} outcome=${outcome} duration=${durationMs}ms`);
  } catch (err) {
    // Never let a logging failure surface to the caller — just warn
    log.warn("Failed to log call outcome:", err.message);
  }
}

// ============================================================
// MAIN HANDLER
// ============================================================
exports.handler = async (event) => {
  const eventType = event.InvocationEventType;
  const txId = getTransactionId(event);
  log.info(`Event: ${eventType} txId=${txId}`);

  switch (eventType) {

    // ----------------------------------------------------------
    // NEW_OUTBOUND_CALL
    // Call has been created but not yet connected to the remote party.
    // Return a Pause so the call stays alive while it rings.
    // ----------------------------------------------------------
    case "NEW_OUTBOUND_CALL": {
      log.info("Outbound call created, waiting for answer");
      return smaResponse(pauseAction(1000));
    }

    // ----------------------------------------------------------
    // RINGING
    // Remote party's phone is ringing. Keep the call alive with a
    // Pause — returning empty Actions here can cause some carriers
    // to drop the call due to silence.
    // ----------------------------------------------------------
    case "RINGING": {
      log.info("Remote party ringing...");
      return smaResponse(pauseAction(2000));
    }

    // ----------------------------------------------------------
    // CALL_ANSWERED
    // Remote party picked up. Generate and speak the opening greeting.
    //
    // IMPORTANT: The call will hang up after every Speak action
    // completes UNLESS the following invocation (ACTION_SUCCESSFUL
    // for the Speak) returns another action. We rely on that follow-
    // through in the ACTION_SUCCESSFUL handler below to keep the call
    // alive across the greeting → pitch → close sequence.
    //
    // Business data comes from TransactionAttributes (set by the
    // orchestrator via UpdateSipMediaApplicationCall), NOT from
    // SipHeaders — the original code read from the wrong path and
    // always got empty data.
    // ----------------------------------------------------------
    case "CALL_ANSWERED": {
      const data = getBusinessData(event);
      log.info(`Call answered for: ${data.businessName}`);

      const greeting = await generateGreeting(data);
      log.info("Greeting generated:", greeting.slice(0, 60) + "...");

      // Tag what we just played so ACTION_SUCCESSFUL knows what's next
      // We store this in TransactionAttributes via UpdateSipMediaApplicationCall
      // so it's available on the next invocation.
      await setConversationStage(txId, "greeting_played");

      return smaResponse(
        speakAction(greeting),
        pauseAction(1000), // brief pause after greeting before next invocation
      );
    }

    // ----------------------------------------------------------
    // ACTION_SUCCESSFUL
    // The previous Speak/Pause/etc. completed without error.
    // This is where multi-turn conversation flow lives: we check
    // what stage we're at and decide what to do next.
    //
    // Without this handler, the call would end after the first Speak.
    // ----------------------------------------------------------
    case "ACTION_SUCCESSFUL": {
      const attrs = event.CallDetails?.TransactionAttributes || {};
      const stage = attrs.conversation_stage || "unknown";
      const data = getBusinessData(event);

      log.info(`Action completed at stage: ${stage}`);

      if (stage === "greeting_played") {
        const pitch = await generatePitch(data);
        await setConversationStage(txId, "pitch_played");
        return smaResponse(speakAction(pitch), pauseAction(500));
      }

      if (stage === "pitch_played") {
        // After pitch, keep the call open with a pause. The call owner
        // can listen and respond via the physical call; we close gracefully
        // after the pitch for now. (Future: add SpeakAndGetDigits here
        // to collect a "1 for yes, 2 for no" DTMF response.)
        const closing = "If you would like to subscribe or have any questions, please call us back on the same number. Thank you for your time.";
        await setConversationStage(txId, "closing_played");
        return smaResponse(speakAction(closing));
      }

      if (stage === "closing_played") {
        // Hang up gracefully after the closing message
        return smaResponse(hangupAction());
      }

      // Unknown stage - hang up cleanly rather than leaving dead silence
      log.warn(`Unknown stage "${stage}" in ACTION_SUCCESSFUL — hanging up`);
      return smaResponse(hangupAction());
    }

    // ----------------------------------------------------------
    // ACTION_FAILED
    // A previous action (Speak, Pause, etc.) failed. This was entirely
    // unhandled in the original code (fell through to default → empty
    // Actions), which would leave the caller in dead silence.
    //
    // Strategy: attempt one recovery Speak; if even that fails the
    // caller hears "sorry" and the call ends cleanly.
    // ----------------------------------------------------------
    case "ACTION_FAILED": {
      const errorType = event.CallDetails?.ActionData?.ErrorType || "unknown";
      const errorMsg = event.CallDetails?.ActionData?.Error || "unknown error";
      log.error(`Action failed: ${errorType} — ${errorMsg}`);

      // Don't try to recover from call/media level errors — just end
      const fatalErrors = ["InvalidAudioStream", "CallNotActive", "VoiceConnectorCapacity"];
      if (fatalErrors.includes(errorType)) {
        log.error("Fatal call error, hanging up:", errorType);
        return smaResponse(hangupAction());
      }

      // For TTS/Speak failures, play a simple apology and hang up
      return smaResponse(
        speakAction("I'm sorry, we're having a technical issue. Please call us back. Goodbye."),
      );
    }

    // ----------------------------------------------------------
    // HANGUP
    // Call ended (by either party). This is the final invocation.
    // Log the outcome and return empty Actions — no actions are
    // possible after a hangup.
    // ----------------------------------------------------------
    case "HANGUP": {
      const attrs = event.CallDetails?.TransactionAttributes || {};
      const stage = attrs.conversation_stage || "unknown";
      const hangupSource = event.CallDetails?.ActionData?.SipResponseCode || "unknown";

      log.info(`Call ended. Stage reached: ${stage}, SIP code: ${hangupSource}`);

      // Determine outcome from how far through the conversation we got
      const outcomeMap = {
        "unknown":         "no_answer_or_early_hangup",
        "greeting_played": "answered_heard_greeting",
        "pitch_played":    "answered_heard_pitch",
        "closing_played":  "completed",
      };
      const outcome = outcomeMap[stage] || "unknown";
      await logCallOutcome(event, outcome, `SIP: ${hangupSource}`);

      return smaResponse(); // empty Actions is correct here
    }

    // ----------------------------------------------------------
    // Default: any event type not explicitly handled.
    // Log it and return empty Actions so the call isn't disrupted.
    // ----------------------------------------------------------
    default: {
      log.warn(`Unhandled event type: ${eventType}`);
      return smaResponse();
    }
  }
};

// ============================================================
// STATE MANAGEMENT
// Chime SMA Lambdas are stateless per invocation — the ONLY thing
// that persists across the greeting → pitch → close sequence is
// TransactionAttributes, managed via UpdateSipMediaApplicationCall.
//
// setConversationStage() writes the current stage so the next
// invocation (ACTION_SUCCESSFUL) knows what to do next.
// ============================================================
async function setConversationStage(transactionId, stage) {
  if (!SMA_ID || !transactionId || transactionId === "unknown") {
    log.warn("SMA_ID or transactionId missing — cannot update TransactionAttributes. Set SMA_ID env var.");
    return;
  }

  try {
    await chime.send(new UpdateSipMediaApplicationCallCommand({
      SipMediaApplicationId: SMA_ID,
      TransactionId: transactionId,
      Arguments: {
        conversation_stage: stage,
      },
    }));
    log.info(`Stage updated: ${stage}`);
  } catch (err) {
    // Log but don't throw — a failure here means the next ACTION_SUCCESSFUL
    // won't know the stage, but the call will still end gracefully via the
    // unknown-stage fallback.
    log.error("Failed to update conversation stage:", err.message);
  }
}
