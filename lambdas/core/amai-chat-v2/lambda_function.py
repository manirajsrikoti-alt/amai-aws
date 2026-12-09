import json
import boto3
import re
from datetime import datetime
import html
import os

dynamodb = boto3.resource('dynamodb')
s3 = boto3.client('s3')
customers_table = dynamodb.Table('amai-memory')
PDF_BUCKET = "amai-pdfs-maniraj"


def lambda_handler(event, context):
    """
    amai-chat-v2 - NOW ONLY FOR PDF GENERATION
    Called by orchestrator when profile is complete
    """
    try:
        action = event.get('action', '')
        business_info = event.get('business_info', {})
        primaryKey = event.get('phone', event.get('primaryKey', ''))

        if action == "generate_pdf_only":
            pdf_url = generate_pdf(business_info, primaryKey)
            return {
                'pdf_url': pdf_url,
                'success': True
            }

        return {
            'error': 'Action not specified. Use action="generate_pdf_only"',
            'success': False
        }

    except Exception as e:
        print(f"❌ Error: {str(e)}")
        import traceback
        traceback.print_exc()
        return {
            'error': str(e),
            'success': False
        }


def e(text):
    return html.escape(str(text))


def fmt_inr(n):
    """Format a number as compact Indian-rupee shorthand: 1.5L, 90K, etc."""
    try:
        n = float(n)
    except (TypeError, ValueError):
        return "—"
    if n >= 100000:
        return f"₹{n/100000:.1f}L"
    if n >= 1000:
        return f"₹{n/1000:.0f}K"
    return f"₹{n:.0f}"

def build_competitor_rows(business_info):
    competitors = business_info.get('location_competitors') or []
    source = business_info.get('competitor_source', 'none')
    if not isinstance(competitors, list) or not competitors:
        return (
            '<tr>'
            f'<td>{e(business_info.get("competitors", "local competitors"))}</td>'
            '<td>Established presence</td>'
            '<td>Manual, inconsistent marketing</td>'
            '<td>We will outpost &amp; outrank them</td>'
            '</tr>'
        )
    rows = []
    for c in competitors[:5]:
        name = e(c.get('name', 'Local competitor'))
        rating = c.get('rating')
        reviews = c.get('review_count', 0)
        has_site = c.get('has_website', False)

        if source == 'serper':
            strength = f"{rating}★ ({reviews} reviews)" if rating else "No rating on record"
            weakness = "No website" if not has_site else "Has a website — but no automation"
        else:
            # nova_grounding — lower confidence, phrase softly
            strength = f"Appears to have ~{rating}★" if rating else "Presence unclear"
            weakness = "Website status unverified"

        # Social media is ALWAYS unverified regardless of main source —
        # append as a soft badge, never asserted as fact.
        social = c.get('social') or {}
        social_bits = []
        if social.get('instagram'):
            social_bits.append('Instagram')
        if social.get('facebook'):
            social_bits.append('Facebook')
        social_note = f" (appears active on {', '.join(social_bits)} — unverified)" if social_bits else ""

        rows.append(
            f'<tr><td>{name}</td><td>{e(strength)}{e(social_note)}</td>'
            f'<td>{e(weakness)}</td><td>We will outpost &amp; outrank them</td></tr>'
        )
    return "\n".join(rows)

def build_rag_fields(business_info, budget):
    """
    Extract real RAG-calculated metrics (channel budgets, ROI, CAC, LTV,
    seasonal adjustment) into template placeholders. Degrades gracefully
    to em-dashes if rag_insights is missing or empty — the section still
    renders, just without numbers, rather than leaving raw {{...}} tags.
    """
    rag = business_info.get('rag_insights') or {}
    channels = rag.get('channels', {}) if isinstance(rag, dict) else {}
    paid_summary = rag.get('paid_channels_summary', {}) if isinstance(rag, dict) else {}
    seasonal = rag.get('seasonal', {}) if isinstance(rag, dict) else {}

    google = channels.get('google_ads', {}) if isinstance(channels, dict) else {}
    meta = channels.get('meta_ads', {}) if isinstance(channels, dict) else {}

    def pct(v):
        try:
            return f"{float(v):.0f}%"
        except (TypeError, ValueError):
            return "—"

    def ratio(v):
        try:
            return f"{float(v):.1f}x"
        except (TypeError, ValueError):
            return "—"

    return {
        '{{google_ads_budget}}':    fmt_inr(google.get('budget', 0)),
        '{{google_ads_customers}}': str(google.get('customers', '—')),
        '{{google_ads_roi}}':       pct(google.get('roi_pct')),
        '{{meta_ads_budget}}':      fmt_inr(meta.get('budget', 0)),
        '{{meta_ads_customers}}':   str(meta.get('customers', '—')),
        '{{meta_ads_roi}}':         pct(meta.get('roi_pct')),
        '{{real_cac}}':             fmt_inr(paid_summary.get('cac', 0)) if paid_summary.get('cac') else '—',
        '{{real_ltv_cac_ratio}}':   ratio(paid_summary.get('ltv_cac_ratio')),
        '{{real_customers_total}}': str(paid_summary.get('customers', '—')),
        '{{real_revenue}}':         fmt_inr(paid_summary.get('revenue', 0)),
        '{{seasonal_period}}':      seasonal.get('matched_period') or 'Standard',
        '{{seasonal_note}}':        seasonal.get('note') or 'No seasonal adjustment needed this month.',
        '{{seasonal_budget}}':      fmt_inr(seasonal.get('seasonally_adjusted_budget_suggestion', budget)),
    }


def generate_pdf(business_info, primaryKey):
    """Generate PDF strategy using template.html"""
    try:
        business_name = business_info.get('business_name', 'Your Business')
        city = business_info.get('city', 'your city')
        budget = business_info.get('budget', '50000')
        goal = business_info.get('goal', 'grow business')
        products = business_info.get('products', 'products/services')
        phone = business_info.get('phone', primaryKey or 'your number')

        # ---- Competitors / USP ----
        competitors = business_info.get('competitors', 'local competitors')
        usp = business_info.get('usp', 'your unique advantage')

        if competitors == 'local competitors' and business_info.get('rag_insights'):
            rag_insights = business_info.get('rag_insights', {})
            if isinstance(rag_insights, dict):
                if rag_insights.get('top_competitors'):
                    competitors = rag_insights.get('top_competitors')
                elif rag_insights.get('competitors'):
                    competitors = rag_insights.get('competitors')

        if usp == 'your unique advantage':
            usp = f"{business_name} offers quality {products} in {city}"
            if goal:
                usp += f", helping customers {goal}"

        if isinstance(competitors, list):
            competitors = ', '.join(competitors[:3])

        customers_find = f"Customers in {city} searching for {products} online"

        # ---- Read template (single read — no duplication) ----
        template_path = os.path.join(os.path.dirname(__file__), 'template.html')
        try:
            with open(template_path, 'r', encoding='utf-8') as f:
                html_content = f.read()
        except FileNotFoundError:
            html_content = get_fallback_template()

        # ---- Core placeholders ----
        replacements = {
            '{{business_name}}': e(business_name),
            '{{city}}': e(city),
            '{{budget}}': e(budget),
            '{{goal}}': e(goal),
            '{{products}}': e(products),
            '{{phone}}': e(phone),
            '{{competitors}}': e(competitors),
            '{{usp}}': e(usp),
            '{{customers_find}}': e(customers_find),
            '{{competitor_rows}}': build_competitor_rows(business_info),
        }

        # Calculate competitor stats for Before/After section
        competitors_data = business_info.get('location_competitors') or []
        competitors_with_web = []
        competitors_without_website = []

        for c in competitors_data:
            wp = c.get('web_presence', {})
            if wp.get('found'):
                competitors_with_web.append(c)
                if not wp.get('has_website'):
                    competitors_without_website.append(c)

        total_with_web = len(competitors_with_web)
        total_without = len(competitors_without_website)

        if total_with_web > 0:
            competitors_without_website_text = f"{total_without} of {total_with_web}"
        else:
            competitors_without_website_text = "most"

        # Market insight
        market_insight = business_info.get('market_insight') or \
            f"Your competitors in {city} are not using autonomous AI marketing. That's {business_name}'s single biggest advantage right now."

        # Add to replacements
        replacements['{{competitors_without_website}}'] = competitors_without_website_text
        replacements['{{competitive_edge_quote}}'] = market_insight 

        replacements['{{market_insight_note}}'] = e(
            "verified from live Google Maps data" if business_info.get('competitor_source') == 'serper'
            else "estimated from web research" if business_info.get('competitor_source') == 'nova_grounding'
            else "general industry benchmark"
        )

        user_listing = business_info.get('user_business_listing') or {}
        replacements['{{user_listing_status}}'] = e(
            f"Found — {user_listing.get('rating', 'unrated')}★, {user_listing.get('review_count', 0)} reviews, "
            f"{'has' if user_listing.get('has_website') else 'no'} website"
            if user_listing.get('found')
            else "No Google Maps / online listing found yet — this is your biggest quick win"
        )

        gaps = business_info.get('competitor_gaps') or []
        replacements['{{competitor_gaps_list}}'] = "".join(f"<li>{e(g)}</li>" for g in gaps) or "<li>No specific gaps identified</li>"

        opportunities = business_info.get('competitor_opportunities') or []
        replacements['{{competitor_opportunities_list}}'] = "".join(f"<li>{e(o)}</li>" for o in opportunities) or "<li>Consistent marketing execution</li>"   

        is_local = business_info.get('is_location_bound', True)

        replacements['{{competitor_scope_label}}'] = e(
            f"your local competitors in {city}" if is_local
            else "competitors in the online marketplace"
        )

        replacements['{{competitor_no_presence_phrase}}'] = e(
            "outside business hours" if is_local
            else "across search and social while competitors run ads constantly"
        )

        replacements['{{competitor_market_phrase}}'] = e(
            f"{city} market" if is_local
            else "real customer and category trends"
        )

        # ---- RAG insight card placeholders ----
        rag_fields = build_rag_fields(business_info, budget)
        for placeholder, value in rag_fields.items():
            replacements[placeholder] = e(value)

        for placeholder, value in replacements.items():
            html_content = html_content.replace(placeholder, value)

        safe_name = re.sub(r'[^a-zA-Z0-9]', '_', business_name)
        key = f"strategies/{safe_name}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.html"
        s3.put_object(Bucket=PDF_BUCKET, Key=key, Body=html_content.encode('utf-8'), ContentType='text/html')
        if os.environ.get('STORAGE_PROVIDER') == 'local':
            return f"/s3/{PDF_BUCKET}/{key}"
        return s3.generate_presigned_url(
            'get_object',
            Params={'Bucket': PDF_BUCKET, 'Key': key},
            ExpiresIn=86400,
        )

    except Exception as exc:
        print(f"PDF generation error: {exc}")
        return None


def get_fallback_template():
    """Fallback HTML template if template.html doesn't exist"""
    return """<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>AMAI Strategy</title>
<style>
body { font-family: Arial; margin: 40px; background: #0a0a0a; color: #f0ede8; }
h1 { color: #ff4b2b; }
.info { background: #111; padding: 15px; margin: 20px 0; border: 1px solid #1e1e1e; border-radius: 8px; }
</style>
</head>
<body>
<h1>🔥 AMAI Marketing Strategy</h1>
<h2>{{business_name}}</h2>
<div class="info">
<p><strong>📍 Location:</strong> {{city}}</p>
<p><strong>💰 Budget:</strong> ₹{{budget}}</p>
<p><strong>🎯 Goal:</strong> {{goal}}</p>
<p><strong>📦 Products:</strong> {{products}}</p>
</div>
<h2>Recommended Strategy</h2>
<ul>
<li>Daily social media posts</li>
<li>₹{{budget}}/month local ads</li>
<li>Google My Business optimization</li>
<li>WhatsApp marketing automation</li>
</ul>
<p><strong>Next Steps:</strong> Our receptionist will call you shortly.</p>
<p>© 2026 AMAI</p>
</body>
</html>"""