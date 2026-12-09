"""
AMAI ML Scoring & Forecasting Service (FastAPI)
───────────────────────────────────────────────
Endpoints:
  GET  /health
  POST /score/post      -> LightGBM predicted reach multiplier + SHAP feature reasons
  POST /score/lead      -> XGBoost lead conversion probability (hot / warm / cold)
  POST /score/churn     -> XGBoost 30-day SMB churn risk score
  POST /forecast/demand -> Prophet local demand & seasonality forecast
  POST /bandit/pick     -> Thompson Sampling selector for A/B creative angles
  POST /train           -> Retrain models from Supabase outcomes
"""

import json
import pickle
from datetime import datetime, timedelta
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np
import pandas as pd
import shap
from fastapi import FastAPI
from pydantic import BaseModel

from train_models import ARTIFACTS_DIR, INDUSTRIES, train_all

app = FastAPI(title="AMAI ML & Forecasting Service", version="1.0.0")

_CACHE = {}


def load_artifact(name: str):
    if name not in _CACHE:
        p = ARTIFACTS_DIR / f"{name}.pkl"
        if not p.exists():
            train_all()
        with open(p, "rb") as f:
            _CACHE[name] = pickle.load(f)
    return _CACHE[name]


class PostScoreReq(BaseModel):
    is_reel: int = 1
    caption: str = ""
    hashtag_count: int = 8
    hour_of_day: int = 19
    day_of_week: int = 5
    industry: str = "restaurant"


class LeadScoreReq(BaseModel):
    message: str
    channel: str = "whatsapp"
    response_delay_sec: int = 15


class ChurnScoreReq(BaseModel):
    approvals_14d: int = 4
    leads_14d: int = 10
    posts_14d: int = 6
    days_inactive: int = 2


class ForecastReq(BaseModel):
    city: str = "Hyderabad"
    industry: str = "restaurant"
    horizon_days: int = 14
    historical_daily: Optional[List[float]] = None


class BanditArm(BaseModel):
    name: str
    successes: int = 1
    failures: int = 1


class BanditReq(BaseModel):
    arms: List[BanditArm]


@app.get("/health")
def health():
    meta_path = ARTIFACTS_DIR / "metadata.json"
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else {}
    return {"ok": True, "models_loaded": ["post_scorer", "lead_scorer", "churn_scorer"], "metadata": meta}


@app.post("/score/post")
def score_post(req: PostScoreReq):
    art = load_artifact("post_scorer")
    cap = req.caption.lower()
    row = pd.DataFrame([{
        "is_reel": int(req.is_reel),
        "caption_length": len(req.caption),
        "hashtag_count": int(req.hashtag_count),
        "has_offer": 1 if any(w in cap for w in ("off", "₹", "free", "combo", "discount")) else 0,
        "has_cta": 1 if any(w in cap for w in ("dm", "book", "visit", "call", "link", "save")) else 0,
        "hour_of_day": int(req.hour_of_day),
        "day_of_week": int(req.day_of_week),
        "industry_idx": INDUSTRIES.index(req.industry) if req.industry in INDUSTRIES else len(INDUSTRIES) - 1,
    }])
    pred = float(art["model"].predict(row)[0])
    explainer = shap.TreeExplainer(art["model"])
    shap_vals = explainer.shap_values(row)[0]
    reasons = sorted(
        [{"feature": col, "impact": round(float(val), 3)} for col, val in zip(art["features"], shap_vals)],
        key=lambda x: abs(x["impact"]),
        reverse=True,
    )[:4]
    score_100 = int(min(99, max(10, round((pred / 2.6) * 100))))
    return {
        "score_0_100": score_100,
        "predicted_reach_multiplier": round(pred, 2),
        "recommendation": "ready_to_post" if score_100 >= 65 else "strengthen_hook_and_cta",
        "top_shap_drivers": reasons,
    }


@app.post("/score/lead")
def score_lead(req: LeadScoreReq):
    art = load_artifact("lead_scorer")
    t = req.message.lower()
    ch_map = {"whatsapp": 0, "instagram_dm": 1, "web": 2}
    row = pd.DataFrame([{
        "has_price_kw": 1 if any(w in t for w in ("price", "cost", "rate", "kitna", "₹", "menu")) else 0,
        "has_booking_kw": 1 if any(w in t for w in ("book", "order", "slot", "appointment", "buy", "confirm")) else 0,
        "has_location_kw": 1 if any(w in t for w in ("address", "location", "where", "open", "timing")) else 0,
        "msg_length": len(req.message),
        "channel_idx": ch_map.get(req.channel, 0),
        "response_delay_sec": int(req.response_delay_sec),
    }])
    prob = float(art["model"].predict_proba(row)[0][1])
    label = "hot" if prob >= 0.7 else "warm" if prob >= 0.4 else "cold"
    return {"conversion_probability": round(prob, 3), "intent_label": label}


@app.post("/score/churn")
def score_churn(req: ChurnScoreReq):
    art = load_artifact("churn_scorer")
    row = pd.DataFrame([{
        "approvals_14d": req.approvals_14d,
        "leads_14d": req.leads_14d,
        "posts_14d": req.posts_14d,
        "days_inactive": req.days_inactive,
    }])
    prob = float(art["model"].predict_proba(row)[0][1])
    risk = "high" if prob >= 0.65 else "medium" if prob >= 0.35 else "low"
    return {"churn_probability": round(prob, 3), "risk_tier": risk}


@app.post("/forecast/demand")
def forecast_demand(req: ForecastReq):
    from prophet import Prophet
    today = datetime.utcnow().date()
    history_vals = req.historical_daily or [
        100 + (18 if (today - timedelta(days=i)).weekday() in (4, 5, 6) else 0) + (i % 7) * 2
        for i in range(60, 0, -1)
    ]
    dates = [today - timedelta(days=len(history_vals) - i) for i in range(len(history_vals))]
    df = pd.DataFrame({"ds": dates, "y": history_vals})
    m = Prophet(daily_seasonality=False, yearly_seasonality=False, weekly_seasonality=True)
    m.fit(df)
    future = m.make_future_dataframe(periods=req.horizon_days)
    fc = m.predict(future).tail(req.horizon_days)
    points = [
        {"date": str(r.ds.date()), "predicted_index": round(float(r.yhat), 1)}
        for r in fc.itertuples()
    ]
    peak = max(points, key=lambda x: x["predicted_index"])
    return {"city": req.city, "industry": req.industry, "peak_day": peak, "forecast": points}


@app.post("/bandit/pick")
def pick_bandit_arm(req: BanditReq):
    rng = np.random.default_rng()
    best = None
    best_sample = -1.0
    for arm in req.arms:
        sample = float(rng.beta(max(1, arm.successes), max(1, arm.failures)))
        if sample > best_sample:
            best_sample = sample
            best = arm.name
    return {"selected_arm": best, "sampled_score": round(best_sample, 4)}


@app.post("/train")
def retrain():
    _CACHE.clear()
    meta = train_all()
    return {"status": "retrained", "metadata": meta}
