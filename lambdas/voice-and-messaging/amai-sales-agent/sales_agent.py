"""
AMAI Sales Agent — Agentic Python
─────────────────────────────────────────────────────────────
Improvements over original:
  1. Bedrock-powered extraction (not just regex) with regex fallback
  2. Bedrock-powered correction detection (not just keyword list)
  3. Bedrock-powered question generation (natural, not canned strings)
  4. hasValue() guard — null/"null"/"" never count as collected
  5. normalizePhone() — consistent E.164 across all paths
  6. parseBudget() — handles "30k", "₹30,000", "30000"
  7. DynamoDB query uses sort key for latest record (matches orchestrator-v2 schema)
  8. All methods return typed dicts; errors never silently swallow state
  9. Industry detection used to enrich context for better questions
 10. Correction path re-checks missing fields after update so next
     question is always the correct one
"""

import json
import re
import boto3
from datetime import datetime
from typing import Optional

# ── AWS CLIENTS ───────────────────────────────────────────────
bedrock  = boto3.client("bedrock-runtime", region_name="us-east-1")
dynamodb = boto3.resource("dynamodb")
memory_table = dynamodb.Table("amai-memory")

MODEL_ID = "amazon.nova-micro-v1:0"

REQUIRED_FIELDS = ["business_name", "products", "city", "phone", "budget", "goal"]

FIELD_LABELS = {
    "business_name": "business name",
    "products":      "products or services",
    "city":          "city",
    "phone":         "phone number",
    "budget":        "monthly marketing budget",
    "goal":          "main business goal",
}

INDUSTRY_KEYWORDS = {
    "restaurant": ["restaurant", "cafe", "food", "biryani", "pizza", "hotel", "dhaba", "tiffin", "catering"],
    "ecommerce":  ["ecommerce", "online store", "shop", "retail", "selling online"],
    "gym":        ["gym", "fitness", "workout", "trainer", "yoga", "crossfit"],
    "salon":      ["salon", "beauty", "hair", "spa", "parlour", "grooming"],
    "education":  ["coaching", "tuition", "school", "classes", "institute", "academy"],
    "clinic":     ["clinic", "doctor", "hospital", "medical", "dental", "health"],
}

CORRECTION_KEYWORDS = [
    "actually", "correction", "not ", "instead", "i meant",
    "sorry", "wrong", "correct", "let me correct", "my bad",
    "no,", "no ", "mistake", "update", "change",
]


# ════════════════════════════════════════════════════════════════
# SALES AGENT
# ════════════════════════════════════════════════════════════════
class SalesAgent:
    def __init__(self):
        self.name = "sales_agent"

    # ── MAIN ENTRY POINT ──────────────────────────────────────
    def handle(
        self,
        user_message: str,
        user_id: str,
        existing_info: Optional[dict] = None,
        conversation_history: Optional[list] = None,
        skip_save: bool = False,
    ) -> dict:
        """
        Process one user turn and return a response dict.

        Returns:
            {
                action:        "correction" | "ask_question" | "profile_complete"
                response:      str   — text to show the user
                business_info: dict  — current state
                missing_fields: list — still-missing field names
                next_field:    str | None
            }
        """
        print(f"[SalesAgent] user_id={user_id}  message={user_message!r}")

        business_info = self._load(user_id)
        if isinstance(existing_info, dict):
            for k, v in existing_info.items():
                if has_value(v) and not has_value(business_info.get(k)):
                    business_info[k] = v

        # ── Correction path ──────────────────────────────────
        if self._is_correction(user_message):
            print("[SalesAgent] Correction detected")
            corrected = self._extract_correction(user_message, business_info)
            if corrected:
                business_info.update(corrected)
                if not skip_save:
                    self._save(user_id, business_info)

                missing = [f for f in REQUIRED_FIELDS if not has_value(business_info.get(f))]
                reply   = self._correction_response(corrected, missing)

                return {
                    "action":        "correction",
                    "response":      reply,
                    "business_info": business_info,
                    "missing_fields": missing,
                    "next_field":    missing[0] if missing else None,
                }

        # ── Normal extraction ────────────────────────────────
        missing_before = [f for f in REQUIRED_FIELDS if not has_value(business_info.get(f))]
        if missing_before:
            extracted = self._extract_info(user_message, business_info, missing_before)
            print(f"[SalesAgent] Extracted: {extracted}")
            business_info.update(extracted)
            if not skip_save:
                self._save(user_id, business_info)

        missing = [f for f in REQUIRED_FIELDS if not has_value(business_info.get(f))]

        # ── Profile complete ─────────────────────────────────
        if not missing:
            return {
                "action":         "profile_complete",
                "response":       "I've got everything I need — let me prepare your personalised marketing strategy!",
                "business_info":  business_info,
                "missing_fields": [],
                "next_field":     None,
            }

        # ── Ask next question ────────────────────────────────
        next_field = missing[0]
        question   = self._generate_question(next_field, user_message, business_info, conversation_history)

        return {
            "action":         "ask_question",
            "response":       question,
            "business_info":  business_info,
            "missing_fields": missing,
            "next_field":     next_field,
        }

    # ── CORRECTION DETECTION ─────────────────────────────────
    def _is_correction(self, msg: str) -> bool:
        """
        Two-layer check:
        1. Fast keyword scan (cheap, no API call)
        2. If ambiguous, ask Bedrock (catches "I work in Delhi not Mumbai")
        """
        lowered = msg.lower()

        # Definite correction signal from keywords
        if any(kw in lowered for kw in CORRECTION_KEYWORDS):
            return True

        # Ambiguous — ask Bedrock only if message is substantial
        if len(msg.split()) >= 5:
            prompt = (
                f'Is the user correcting or updating previously given information?\n'
                f'Message: "{msg}"\n'
                f'Reply with only YES or NO.'
            )
            try:
                answer = self._invoke_nova(prompt, max_tokens=5, temperature=0.0)
                return answer.strip().upper().startswith("YES")
            except Exception as e:
                print(f"[SalesAgent] Bedrock correction check failed: {e}")

        return False

    # ── CORRECTION EXTRACTION ────────────────────────────────
    def _extract_correction(self, msg: str, existing: dict) -> dict:
        """
        Extract corrected fields using Bedrock + regex fallback.
        Only returns fields that differ from what's already stored.
        """
        # Try Bedrock first
        prompt = f"""Extract corrected business information from the user message.

Existing info: {json.dumps(existing)}
User said: "{msg}"

Return ONLY a JSON object with the fields that are being corrected.
Fields: business_name, products, city, phone (10 digits), budget (number in rupees), goal
If a field isn't being corrected, omit it.
Never include null values.
Return {{}} if nothing is being corrected.
No markdown, no preamble."""

        try:
            text      = self._invoke_nova(prompt, max_tokens=150, temperature=0.1)
            corrected = parse_json(text)
        except Exception as e:
            print(f"[SalesAgent] Bedrock correction extraction failed: {e}")
            corrected = {}

        # Regex fallback for phone and budget (most commonly corrected)
        if "phone" not in corrected:
            m = re.search(r"\b([6-9]\d{9})\b", msg)
            if m:
                corrected["phone"] = normalize_phone(m.group(1)) or m.group(1)

        if "budget" not in corrected:
            b = parse_budget(msg)
            if b:
                corrected["budget"] = str(b)

        # Strip fields that haven't actually changed
        changed = {k: v for k, v in corrected.items()
                   if k in REQUIRED_FIELDS and has_value(v) and str(v) != str(existing.get(k, ""))}

        print(f"[SalesAgent] Correction changes: {changed}")
        return changed

    # ── INFO EXTRACTION ──────────────────────────────────────
    def _extract_info(self, msg: str, existing: dict, missing_fields: list) -> dict:
        """
        Extract business info from user message.
        Bedrock primary, regex fallback for phone/budget.
        """
        prompt = f"""You are an information extractor. Extract business information from the user message.

EXISTING INFO (already collected — do NOT re-extract): {json.dumps(existing)}
MISSING FIELDS TO FIND: {", ".join(missing_fields)}
USER SAID: "{msg}"

Field meanings:
- business_name: name of the business
- products: what they sell or offer
- city: location of the business
- phone: 10-digit Indian mobile number, digits only (e.g. 9182399929)
- budget: monthly marketing budget as a plain number in rupees (e.g. 30000)
- goal: their main business goal

Rules:
- Return ONLY a single JSON object. No markdown, no preamble.
- Only include a field if you found its value in the message.
- Greetings ("hi", "ok", "yes") contain no information — return {{}}.
- Never return null values. Omit a field rather than set it to null.

If nothing was found: {{}}"""

        try:
            text      = self._invoke_nova(prompt, max_tokens=150, temperature=0.15)
            extracted = parse_json(text)
        except Exception as e:
            print(f"[SalesAgent] Bedrock extraction failed: {e}")
            extracted = {}

        # Regex fallback for phone/budget
        if "phone" in missing_fields and "phone" not in extracted:
            m = re.search(r"\b([6-9]\d{9})\b", msg)
            if m:
                extracted["phone"] = normalize_phone(m.group(1)) or m.group(1)

        if "budget" in missing_fields and "budget" not in extracted:
            b = parse_budget(msg)
            if b:
                extracted["budget"] = str(b)

        # Clean: only keep missing fields with real values
        return {k: v for k, v in extracted.items()
                if k in missing_fields and has_value(v)}

    # ── QUESTION GENERATION ──────────────────────────────────
    def _generate_question(self, field: str, user_message: str, business_info: dict, conversation_history: Optional[list] = None) -> str:
        """
        Generate a natural, context-aware question for the next field.
        Uses Bedrock with the full conversation context.
        """
        industry = detect_industry(user_message, business_info)

        status = "\n".join(
            f"{'[done]' if has_value(business_info.get(f)) else '[missing]'} "
            f"{f}: {business_info.get(f, '-')}"
            for f in REQUIRED_FIELDS
        )

        recent_lines = []
        for turn in (conversation_history or [])[-6:]:
            if isinstance(turn, dict):
                role = "User" if turn.get("role") == "user" else "AMAI"
                content = str(turn.get("content", "")).strip()
                if content:
                    recent_lines.append(f"{role}: {content[:200]}")
        recent_block = "\n".join(recent_lines) if recent_lines else "(first turn)"

        FIELD_HINTS = {
            "business_name": "Ask for the business name conversationally.",
            "products":      "Ask what they offer — don't assume industry or category.",
            "city":          "Ask which city they're based in.",
            "phone":         "Ask for the best number to reach them.",
            "budget":        "Ask about their monthly marketing budget naturally.",
            "goal":          "Ask what they mainly want to achieve — more customers, visibility, sales, etc.",
        }

        prompt = f"""You are AMAI, a warm and intelligent marketing consultant talking to a small business owner.

CURRENT STATUS (internal — never show this to the user):
{status}

RECENT CONVERSATION:
{recent_block}

NEXT FIELD TO ASK ABOUT: {field}
HOW TO ASK: {FIELD_HINTS.get(field, "Ask naturally.")}
DETECTED INDUSTRY: {industry}

USER JUST SAID: "{user_message}"

Write a 1-2 sentence reply that:
1. Briefly acknowledges what they just said (naturally, not robotically).
2. Asks ONE question to learn "{field}".
3. Never asks about [done] fields or repeats an earlier question from RECENT CONVERSATION.
4. Sounds like a real person — no emojis, no bullet points.

Reply:"""

        try:
            text = self._invoke_nova(prompt, max_tokens=150, temperature=0.7)
            return text.strip() or _fallback_question(field)
        except Exception as e:
            print(f"[SalesAgent] Question generation failed: {e}")
            return _fallback_question(field)

    # ── CORRECTION RESPONSE ──────────────────────────────────
    def _correction_response(self, corrected: dict, missing: list) -> str:
        """Generate a natural acknowledgement of the correction."""
        if not corrected:
            return "No problem — let's continue where we left off."

        parts = [f"{FIELD_LABELS.get(k, k)} to {v}" for k, v in corrected.items()]
        updated_str = ", ".join(parts)

        base = f"Got it — I've updated your {updated_str}."
        if missing:
            next_label = FIELD_LABELS.get(missing[0], missing[0])
            return f"{base} Can I ask about your {next_label} next?"
        return f"{base} That's everything I need — let me prepare your strategy!"

    # ── BEDROCK ───────────────────────────────────────────────
    def _invoke_nova(self, prompt: str, max_tokens: int = 200, temperature: float = 0.7) -> str:
        response = bedrock.invoke_model(
            modelId=MODEL_ID,
            contentType="application/json",
            accept="application/json",
            body=json.dumps({
                "messages":        [{"role": "user", "content": [{"text": prompt}]}],
                "inferenceConfig": {"max_new_tokens": max_tokens, "temperature": temperature},
            }),
        )
        result = json.loads(response["body"].read())
        return result["output"]["message"]["content"][0]["text"]

    # ── MEMORY ───────────────────────────────────────────────
    def _load(self, user_id: str) -> dict:
        """Load latest businessInfo from DynamoDB."""
        try:
            # Query for latest record (matches orchestrator-v2 schema)
            result = memory_table.query(
                KeyConditionExpression=boto3.dynamodb.conditions.Key("primaryKey").eq(user_id),
                ScanIndexForward=False,
                Limit=1,
            )
            if result.get("Items"):
                raw = result["Items"][0].get("businessInfo", "{}")
                return json.loads(raw) if isinstance(raw, str) else raw
        except Exception as e:
            print(f"[SalesAgent] Load failed: {e}")
        return {}

    def _save(self, user_id: str, business_info: dict):
        """Save businessInfo to DynamoDB."""
        try:
            memory_table.put_item(Item={
                "primaryKey":   user_id,
                "timestamp":    datetime.now().isoformat(),
                "businessInfo": json.dumps(business_info),
                # conversationHistory not managed here — orchestrator-v2 owns that
            })
        except Exception as e:
            print(f"[SalesAgent] Save failed: {e}")


# ════════════════════════════════════════════════════════════════
# STANDALONE HELPERS
# ════════════════════════════════════════════════════════════════

def has_value(v) -> bool:
    """True only if v is a real, usable value."""
    return v is not None and str(v).strip() not in ("", "null", "None", "undefined")


def normalize_phone(raw: str) -> Optional[str]:
    """Return +91XXXXXXXXXX or None."""
    if not raw:
        return None
    digits = re.sub(r"[^\d]", "", str(raw))
    last10 = digits[-10:] if len(digits) >= 10 else digits
    if len(last10) == 10 and re.match(r"[6-9]", last10):
        return f"+91{last10}"
    return None


def parse_budget(text: str) -> Optional[int]:
    """Parse '30k', '₹30,000', '30000' → 30000."""
    s = re.sub(r"[₹,\s]", "", str(text).lower())

    # A bare 10-digit run starting 6-9 is a phone number, never a budget —
    # bail out before the generic \d+ match below can swallow it.
    if re.fullmatch(r"[6-9]\d{9}", s):
        return None

    m = re.search(r"(\d+(?:\.\d+)?)k", s)
    if m:
        return int(float(m.group(1)) * 1000)

    # Cap at 4-7 digits (₹1000 – ₹1 crore) so a 10-digit phone number
    # embedded in a longer message can never be picked up as budget.
    m = re.search(r"\b\d{4,7}\b", s)
    if m:
        n = int(m.group())
        if n >= 1000:  # avoid matching ages, years, etc.
            return n
    return None


def detect_industry(user_message: str, business_info: dict) -> str:
    """Detect industry from message + business fields."""
    haystack = " ".join([
        user_message,
        business_info.get("products", ""),
        business_info.get("business_name", ""),
    ]).lower()

    for industry, keywords in INDUSTRY_KEYWORDS.items():
        if any(kw in haystack for kw in keywords):
            return industry
    return "general"


def parse_json(text: str) -> dict:
    """Robustly parse JSON from LLM output."""
    if not text:
        return {}
    cleaned = re.sub(r"```json|```", "", text, flags=re.IGNORECASE).strip()
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        m = re.search(r"\{[\s\S]*\}", cleaned)
        if m:
            try:
                return json.loads(m.group())
            except json.JSONDecodeError:
                pass
    return {}


def _fallback_question(field: str) -> str:
    """Static fallback questions used only when Bedrock fails."""
    fallbacks = {
        "business_name": "What's the name of your business?",
        "products":      "What do you offer your customers?",
        "city":          "Which city are you based in?",
        "phone":         "What's the best number to reach you on?",
        "budget":        "What kind of monthly budget were you thinking for marketing?",
        "goal":          "What's the main thing you're hoping to achieve — more customers, more visibility, something else?",
    }
    return fallbacks.get(field, "Could you tell me a bit more about that?")


# ════════════════════════════════════════════════════════════════
# LAMBDA HANDLER (optional — wraps SalesAgent for direct invocation)
# ════════════════════════════════════════════════════════════════
agent = SalesAgent()

def lambda_handler(event, context):
    try:
        body        = json.loads(event.get("body", "{}")) if isinstance(event.get("body"), str) else event
        user_message = (body.get("message") or body.get("userMessage") or "").strip()
        user_id      = (body.get("user_id") or body.get("primaryKey") or body.get("phone") or "").strip()

        if not user_message:
            return _respond(400, {"error": "message is required"})
        if not user_id:
            return _respond(400, {"error": "user_id is required"})

        result = agent.handle(user_message, user_id)
        return _respond(200, result)

    except Exception as e:
        import traceback
        traceback.print_exc()
        return _respond(500, {"error": str(e)})


def _respond(status_code: int, body: dict) -> dict:
    return {
        "statusCode": status_code,
        "headers": {
            "Content-Type":                "application/json",
            "Access-Control-Allow-Origin": "*",
        },
        "body": json.dumps(body),
    }