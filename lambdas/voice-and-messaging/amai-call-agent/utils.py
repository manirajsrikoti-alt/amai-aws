# utils.py - Shared utilities
import re

def normalizePhone(raw):
    if not raw:
        return None
    # Skip session IDs
    if re.match(r'^(session_|web_|anon_)', str(raw)):
        return None
    digits = re.sub(r'[^\d]', '', str(raw))
    last10 = digits[-10:]
    if len(last10) != 10 or not re.match(r'^[6-9]', last10):
        return None
    return f'+91{last10}'

def parseBudget(raw):
    if not raw:
        return None
    s = str(raw).lower().replace('₹', '').replace(',', '').replace(' ', '')
    k_match = re.search(r'(\d+(?:\.\d+)?)k', s)
    if k_match:
        return str(int(float(k_match.group(1)) * 1000))
    num_match = re.search(r'(\d+)', s)
    if num_match:
        return num_match.group(1)
    return None
