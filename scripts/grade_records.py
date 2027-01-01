#!/usr/bin/env python3
"""
Persistent Forecast Ledger & Auto-Grading Engine (Strictly Separated US / HK / FX).

Usage:
  python scripts/grade_records.py --market us|hk|fx [--no-lock]
  python scripts/grade_records.py --all [--no-lock]

Strictly separated outputs:
  US: data/records_us.json, data/model_weights_us.json (+ mirrors records.json, model_weights.json)
  HK: data/records_hk.json, data/model_weights_hk.json
  FX: data/records_fx.json, data/model_weights_fx.json
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import sys
from pathlib import Path
from typing import Any

import numpy as np
import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"

MODEL_KEYS = [
    "M1_trend",
    "M2_meanRev",
    "M3_momentum",
    "M4_volStruct",
    "M5_newsMacro",
    "M6_binaryML",
    "M7_gbdt",
    "M8_ridge",
    "M9_monteCarlo",
]


def safe_float(val: Any, digits: int = 4) -> float | None:
    if val is None:
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, digits)


def softmax(scores: list[float]) -> list[float]:
    if not scores:
        return []
    m = max(scores)
    exps = [math.exp(s - m) for s in scores]
    tot = sum(exps)
    return [e / tot for e in exps] if tot > 0 else [1.0 / len(scores)] * len(scores)


def load_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    try:
        with path.open("r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _market_paths(market: str) -> dict[str, Path]:
    m = market.lower()
    if m == "hk":
        return {
            "forecast": DATA_DIR / "forecasts_hk.json",
            "records": DATA_DIR / "records_hk.json",
            "weights": DATA_DIR / "model_weights_hk.json",
        }
    if m == "fx":
        return {
            "forecast": DATA_DIR / "fx.json",
            "records": DATA_DIR / "records_fx.json",
            "weights": DATA_DIR / "model_weights_fx.json",
        }
    return {
        "forecast": DATA_DIR / "forecasts_us.json" if (DATA_DIR / "forecasts_us.json").exists() else DATA_DIR / "forecasts.json",
        "records": DATA_DIR / "records_us.json",
        "weights": DATA_DIR / "model_weights_us.json",
    }


def snapshots_from_item(t: dict[str, Any], forecast_date: str, market: str) -> list[dict[str, Any]]:
    """Save compact immutable checkpoints (5d + 21d for equities; 5d + 10d for FX)."""
    if t.get("status") != "ok" or not t.get("dailyPath"):
        return []
    is_fx = market.upper() == "FX"
    digits = 4 if is_fx else 2
    full_path = t["dailyPath"][:45]
    max_len = len(full_path)
    target_cps = (5, 10) if is_fx else (5, 21)
    checkpoints = [cp for cp in target_cps if cp <= max_len]
    if not checkpoints:
        checkpoints = [max_len]

    sym = t.get("pair") if is_fx else t.get("symbol")
    yf_ticker = t.get("ticker") if is_fx else sym
    start_raw = t.get("rate") if is_fx else t.get("lastPrice")
    start_p = safe_float(start_raw, digits)
    if not sym or start_p is None:
        return []

    out: list[dict[str, Any]] = []
    for cp in checkpoints:
        sub_path = full_path[:cp]
        end_pt = sub_path[-1]
        end_date = end_pt["date"]
        target_p = safe_float(end_pt.get("price"), digits)
        exp_ret = (
            safe_float(((float(target_p) - float(start_p)) / max(float(start_p), 1e-9)) * 100.0, 2)
            if target_p is not None
            else safe_float(t.get("expectedReturnPct"), 2)
        )
        models_snap = {}
        for mk, mv in (t.get("models") or {}).items():
            m_path = (mv.get("dailyPath") or [])[:cp]
            m_end = m_path[-1]["price"] if m_path else mv.get("targetPrice")
            if m_end is None:
                continue
            m_end_lo = m_path[-1].get("low1s") if m_path else mv.get("predictedLow")
            m_end_hi = m_path[-1].get("high1s") if m_path else mv.get("predictedHigh")
            m_pred_lo = safe_float(mv.get("predictedLow") if mv.get("predictedLow") is not None else m_end_lo, digits)
            m_pred_hi = safe_float(mv.get("predictedHigh") if mv.get("predictedHigh") is not None else m_end_hi, digits)
            m_mid = safe_float(mv.get("midPrice") if mv.get("midPrice") is not None else ((float(m_pred_lo) + float(m_pred_hi)) / 2.0 if m_pred_lo is not None and m_pred_hi is not None else None), digits)
            m_rp = safe_float(mv.get("expectedRangePct") if mv.get("expectedRangePct") is not None else (((float(m_pred_hi) - float(m_pred_lo)) / max(float(m_mid), 1e-9)) * 100.0 if m_mid and m_pred_lo is not None and m_pred_hi is not None else None), 2)
            models_snap[mk] = {
                "targetPrice": safe_float(m_end, digits),
                "expectedReturnPct": (
                    safe_float(((float(m_end) - float(start_p)) / max(float(start_p), 1e-9)) * 100.0, 2)
                    if m_end is not None
                    else safe_float(mv.get("expectedReturnPct"), 2)
                ),
                "pUp": safe_float(mv.get("pUp"), 4) if mv.get("pUp") is not None else None,
                "predictedHigh": m_pred_hi,
                "predictedLow": m_pred_lo,
                "midPrice": m_mid,
                "expectedRangePct": m_rp,
                "highLowMethod": mv.get("highLowMethod"),
                "weight": safe_float(mv.get("weight"), 4),
            }

        pred_lo = safe_float(end_pt.get("low1s") if end_pt.get("low1s") is not None else t.get("predictedLow"), digits)
        pred_hi = safe_float(end_pt.get("high1s") if end_pt.get("high1s") is not None else t.get("predictedHigh"), digits)
        if cp == len(full_path) and t.get("predictedLow") is not None and t.get("predictedHigh") is not None:
            pred_lo = safe_float(t.get("predictedLow"), digits)
            pred_hi = safe_float(t.get("predictedHigh"), digits)
        mid_p = safe_float((float(pred_lo) + float(pred_hi)) / 2.0, digits) if (pred_lo is not None and pred_hi is not None) else target_p
        exp_rng_pct = safe_float(((float(pred_hi) - float(pred_lo)) / max(float(mid_p), 1e-9)) * 100.0, 2) if (mid_p and pred_lo is not None and pred_hi is not None) else None

        out.append(
            {
                "id": f"{sym}_{forecast_date}_{cp}d",
                "market": market.upper(),
                "symbol": sym,
                "yfTicker": yf_ticker,
                "unit": int(t.get("unit", 1)) if is_fx else 1,
                "currency": t.get("currency", "HKD" if market.upper() in ("HK", "FX") else "USD"),
                "checkpoint": f"{cp}d",
                "forecastDate": forecast_date,
                "endDate": end_date,
                "holdDays": cp,
                "startPrice": start_p,
                "targetPrice": target_p,
                "expectedReturnPct": exp_ret,
                "predictedHigh": pred_hi,
                "predictedLow": pred_lo,
                "midPrice": mid_p,
                "expectedRangePct": exp_rng_pct,
                "highLowMethod": t.get("highLowMethod"),
                "tightBand": {
                    "low1s": safe_float(end_pt.get("low1s"), digits),
                    "high1s": safe_float(end_pt.get("high1s"), digits),
                },
                "takeProfit": safe_float(t.get("takeProfit"), digits),
                "stopLoss": safe_float(t.get("stopLoss"), digits),
                "dailyPath": sub_path,
                "models": models_snap,
                "status": "active",
                "grade": None,
            }
        )
    return out


def grade_record(rec: dict[str, Any], today: dt.date, market: str) -> bool:
    """Grade an active record if today >= endDate. Returns True if newly graded."""
    if rec.get("status") == "graded":
        return False
    try:
        end_d = dt.date.fromisoformat(rec["endDate"])
        start_d = dt.date.fromisoformat(rec["forecastDate"])
    except Exception:
        return False
    if today < end_d:
        return False

    is_fx = market.upper() == "FX"
    digits = 4 if is_fx else 2
    yf_symbol = rec.get("yfTicker") or rec["symbol"]
    unit = float(rec.get("unit", 1)) if is_fx else 1.0
    try:
        df = yf.Ticker(yf_symbol).history(
            start=(start_d - dt.timedelta(days=2)).isoformat(),
            end=(end_d + dt.timedelta(days=3)).isoformat(),
            auto_adjust=True,
        )
    except Exception:
        return False
    if df is None or df.empty or "Close" not in df:
        return False

    closes = df["Close"].dropna() * unit
    if closes.empty:
        return False

    actual_end = float(closes.iloc[-1])
    start_p = float(rec["startPrice"])
    pred_end = float(rec["targetPrice"])
    err_dollar = actual_end - pred_end
    err_pct = (actual_end - pred_end) / max(pred_end, 1e-6) * 100.0
    actual_ret = (actual_end - start_p) / max(start_p, 1e-6)
    pred_ret = (pred_end - start_p) / max(start_p, 1e-6)
    baseline_err_pct = abs(actual_end - start_p) / max(actual_end, 1e-6) * 100.0
    model_err_pct = abs(actual_end - pred_end) / max(actual_end, 1e-6) * 100.0
    dir_hit = (actual_ret >= 0) == (pred_ret >= 0)

    low1s = (rec.get("tightBand") or {}).get("low1s")
    high1s = (rec.get("tightBand") or {}).get("high1s")
    in_tight_band = (
        low1s is not None and high1s is not None and float(low1s) <= actual_end <= float(high1s)
    )

    hi_max = float(df["High"].max()) * unit if "High" in df else float(closes.max())
    lo_min = float(df["Low"].min()) * unit if "Low" in df else float(closes.min())
    tp_touched = rec.get("takeProfit") is not None and hi_max >= float(rec["takeProfit"])
    sl_touched = rec.get("stopLoss") is not None and lo_min <= float(rec["stopLoss"])

    rec_pred_lo = rec.get("predictedLow") if rec.get("predictedLow") is not None else low1s
    rec_pred_hi = rec.get("predictedHigh") if rec.get("predictedHigh") is not None else high1s
    actual_width_pct = (hi_max - lo_min) / max((hi_max + lo_min) / 2.0, 1e-6) * 100.0
    if rec_pred_lo is not None and rec_pred_hi is not None:
        p_lo_f = float(rec_pred_lo)
        p_hi_f = float(rec_pred_hi)
        range_hit = bool(p_lo_f <= lo_min and hi_max <= p_hi_f)
        pred_width_pct = (p_hi_f - p_lo_f) / max((p_hi_f + p_lo_f) / 2.0, 1e-6) * 100.0
        range_width_err = safe_float(pred_width_pct - actual_width_pct, 2)
    else:
        range_hit = None
        range_width_err = None

    idx_dates = [d.strftime("%Y-%m-%d") for d in closes.index]
    date_to_close = dict(zip(idx_dates, closes.tolist()))
    matched = 0
    total_days = 0
    prev_pred = start_p
    prev_act = start_p
    for step in rec.get("dailyPath") or []:
        dt_s = step.get("date")
        if dt_s in date_to_close:
            act_p = float(date_to_close[dt_s])
            pred_p = float(step["price"])
            if (act_p >= prev_act) == (pred_p >= prev_pred):
                matched += 1
            total_days += 1
            prev_act = act_p
            prev_pred = pred_p

    model_grades: dict[str, Any] = {}
    for mk, mv in (rec.get("models") or {}).items():
        mp = mv.get("targetPrice")
        if mp is None:
            continue
        mp_f = float(mp)
        m_err_pct = abs(actual_end - mp_f) / max(actual_end, 1e-6) * 100.0
        m_dir_hit = ((actual_end - start_p) >= 0) == ((mp_f - start_p) >= 0)
        m_lo = mv.get("predictedLow")
        m_hi = mv.get("predictedHigh")
        if m_lo is not None and m_hi is not None:
            m_lo_f, m_hi_f = float(m_lo), float(m_hi)
            m_rng_hit = bool(m_lo_f <= lo_min and hi_max <= m_hi_f)
            m_pred_w = (m_hi_f - m_lo_f) / max((m_hi_f + m_lo_f) / 2.0, 1e-6) * 100.0
            m_rng_err = safe_float(m_pred_w - actual_width_pct, 2)
        else:
            m_rng_hit = None
            m_rng_err = None
        m_pup = mv.get("pUp")
        actual_up = 1.0 if (actual_end - start_p) >= 0 else 0.0
        m_brier = safe_float((float(m_pup) - actual_up) ** 2, 4) if m_pup is not None else None
        model_grades[mk] = {
            "absErrPct": safe_float(m_err_pct, 2),
            "directionHit": bool(m_dir_hit),
            "pUp": safe_float(m_pup, 4) if m_pup is not None else None,
            "brierErr": m_brier,
            "rangeHit": m_rng_hit,
            "rangeWidthError": m_rng_err,
        }

    rec["status"] = "graded"
    rec["grade"] = {
        "gradedDate": today.isoformat(),
        "actualEndPrice": safe_float(actual_end, digits),
        "actualHigh": safe_float(hi_max, digits),
        "actualLow": safe_float(lo_min, digits),
        "rangeHit": range_hit,
        "rangeWidthError": range_width_err,
        "errorDollar": safe_float(err_dollar, digits),
        "errorPct": safe_float(err_pct, 2),
        "absErrorPct": safe_float(model_err_pct, 2),
        "baselineAbsErrorPct": safe_float(baseline_err_pct, 2),
        "directionHit": bool(dir_hit),
        "inTightBand": bool(in_tight_band),
        "tpTouched": bool(tp_touched),
        "slTouched": bool(sl_touched),
        "dailyMatched": matched,
        "dailyTotal": total_days,
        "modelGrades": model_grades,
    }
    return True


REGIME_KEYS = ("TREND_UP", "TREND_DOWN", "RANGE_LOW_VOL", "HIGH_VOL_STRESS")
SHRINKAGE_K = 35.0
TARGET_COVERAGE = 0.80


def _regime_priors() -> dict[str, dict[str, float]]:
    """Shrinkage-regularized priors per market regime."""
    return {
        "TREND_UP": {
            "M1_trend": 0.16, "M2_meanRev": 0.06, "M3_momentum": 0.16,
            "M4_volStruct": 0.08, "M5_newsMacro": 0.09, "M6_binaryML": 0.12,
            "M7_gbdt": 0.11, "M8_ridge": 0.12, "M9_monteCarlo": 0.10,
        },
        "TREND_DOWN": {
            "M1_trend": 0.15, "M2_meanRev": 0.07, "M3_momentum": 0.14,
            "M4_volStruct": 0.13, "M5_newsMacro": 0.11, "M6_binaryML": 0.10,
            "M7_gbdt": 0.09, "M8_ridge": 0.10, "M9_monteCarlo": 0.11,
        },
        "RANGE_LOW_VOL": {
            "M1_trend": 0.07, "M2_meanRev": 0.18, "M3_momentum": 0.08,
            "M4_volStruct": 0.11, "M5_newsMacro": 0.08, "M6_binaryML": 0.12,
            "M7_gbdt": 0.12, "M8_ridge": 0.13, "M9_monteCarlo": 0.11,
        },
        "HIGH_VOL_STRESS": {
            "M1_trend": 0.06, "M2_meanRev": 0.14, "M3_momentum": 0.06,
            "M4_volStruct": 0.19, "M5_newsMacro": 0.13, "M6_binaryML": 0.09,
            "M7_gbdt": 0.08, "M8_ridge": 0.10, "M9_monteCarlo": 0.15,
        },
    }


def compute_adaptive_weights(records: list[dict[str, Any]], market: str) -> dict[str, Any]:
    """Compute Bayesian-shrunk (k=35) per-ticker, global, and regime-aware weights.

    Prevents small-sample overfitting (e.g., n=20 at 85% hitRate cannot dominate).
    Keeps M10_geminiMacro strictly separated in shadowChallengers (0% live weight until n >= 30).
    """
    by_sym: dict[str, dict[str, list[float]]] = {}
    global_errs: dict[str, list[float]] = {k: [] for k in MODEL_KEYS}
    global_hits: dict[str, list[int]] = {k: [] for k in MODEL_KEYS}
    global_brier: dict[str, list[float]] = {k: [] for k in MODEL_KEYS}
    global_rng_hits: dict[str, list[int]] = {k: [] for k in MODEL_KEYS}
    m10_errs: list[float] = []
    m10_hits: list[int] = []
    m10_rng_hits: list[int] = []
    ensemble_errs: list[float] = []
    ensemble_rng_hits: list[int] = []
    baseline_errs: list[float] = []
    graded_dates: set[str] = set()

    for r in records:
        if r.get("status") != "graded" or not r.get("grade"):
            continue
        sym = r["symbol"]
        graded_dates.add(str(r.get("forecastDate") or ""))
        g = r["grade"]
        if g.get("absErrorPct") is not None:
            ensemble_errs.append(float(g["absErrorPct"]))
        if g.get("rangeHit") is not None:
            ensemble_rng_hits.append(1 if g["rangeHit"] else 0)
        if g.get("baselineAbsErrorPct") is not None:
            baseline_errs.append(float(g["baselineAbsErrorPct"]))
        elif r.get("startPrice") and g.get("actualEndPrice"):
            sp = float(r["startPrice"])
            ae = float(g["actualEndPrice"])
            baseline_errs.append(abs(ae - sp) / max(ae, 1e-6) * 100.0)
        by_sym.setdefault(sym, {k: [] for k in MODEL_KEYS})
        mg = g.get("modelGrades") or {}
        for mk in MODEL_KEYS:
            if mk in mg and mg[mk].get("absErrPct") is not None:
                e = float(mg[mk]["absErrPct"])
                by_sym[sym][mk].append(e)
                global_errs[mk].append(e)
                global_hits[mk].append(1 if mg[mk].get("directionHit") else 0)
                if mg[mk].get("brierErr") is not None:
                    global_brier[mk].append(float(mg[mk]["brierErr"]))
                if mg[mk].get("rangeHit") is not None:
                    global_rng_hits[mk].append(1 if mg[mk]["rangeHit"] else 0)
        if "M10_geminiMacro" in mg and mg["M10_geminiMacro"].get("absErrPct") is not None:
            m10_errs.append(float(mg["M10_geminiMacro"]["absErrPct"]))
            m10_hits.append(1 if mg["M10_geminiMacro"].get("directionHit") else 0)
            if mg["M10_geminiMacro"].get("rangeHit") is not None:
                m10_rng_hits.append(1 if mg["M10_geminiMacro"]["rangeHit"] else 0)

    def _shrunk_skill(raw_hit: float | None, n: int, baseline: float = 0.50) -> float:
        if raw_hit is None or n <= 0:
            return baseline
        return (n / (n + SHRINKAGE_K)) * raw_hit + (SHRINKAGE_K / (n + SHRINKAGE_K)) * baseline

    def weights_from_stats(
        err_map: dict[str, list[float]],
        hit_map: dict[str, list[int]] | None = None,
        prior_map: dict[str, float] | None = None,
    ) -> dict[str, float]:
        eq = 1.0 / len(MODEL_KEYS)
        raw_scores = []
        for mk in MODEL_KEYS:
            e_arr = err_map.get(mk) or []
            h_arr = (hit_map or {}).get(mk) or []
            n = max(len(e_arr), len(h_arr))
            prior_w = prior_map.get(mk, eq) if prior_map else eq
            if n == 0:
                raw_scores.append(prior_w)
                continue
            mae = float(np.mean(e_arr)) if e_arr else 8.0
            raw_hit = float(np.mean(h_arr)) if h_arr else 0.50
            skill = _shrunk_skill(raw_hit, n, 0.50)
            inv_mae = 1.0 / max(mae, 0.5)
            data_w = n / (n + SHRINKAGE_K)
            perf = skill * inv_mae
            raw_scores.append(data_w * perf + (1.0 - data_w) * prior_w)
        s = sum(raw_scores) or 1.0
        capped = [min(0.25, x / s) for x in raw_scores]
        cs = sum(capped) or 1.0
        return {mk: round(w / cs, 4) for mk, w in zip(MODEL_KEYS, capped)}

    leaderboard = {}
    for mk in MODEL_KEYS:
        e_arr = global_errs[mk]
        h_arr = global_hits[mk]
        b_arr = global_brier[mk]
        r_arr = global_rng_hits[mk]
        raw_hit = float(np.mean(h_arr)) if h_arr else None
        shrunk_hit = _shrunk_skill(raw_hit, len(h_arr), 0.50)
        brier_val = float(np.mean(b_arr)) if b_arr else None
        leaderboard[mk] = {
            "sampleSize": len(e_arr),
            "maePct": safe_float(float(np.mean(e_arr)), 2) if e_arr else None,
            "hitRate": safe_float(raw_hit, 4) if raw_hit is not None else None,
            "rawHitRate": safe_float(raw_hit, 4) if raw_hit is not None else None,
            "shrunkScore": safe_float(shrunk_hit, 4),
            "brierScore": safe_float(brier_val, 4) if brier_val is not None else None,
            "brierSampleSize": len(b_arr),
            "shrinkageK": int(SHRINKAGE_K),
            "rangeSampleSize": len(r_arr),
            "rangeCoveragePct": safe_float(float(np.mean(r_arr)) * 100.0, 1) if r_arr else None,
        }

    # Build regime-aware weight matrices regularized toward domain priors
    priors = _regime_priors()
    weights_by_regime: dict[str, dict[str, float]] = {}
    for reg_key in REGIME_KEYS:
        weights_by_regime[reg_key] = weights_from_stats(global_errs, global_hits, priors[reg_key])

    ens_cov = float(np.mean(ensemble_rng_hits)) if ensemble_rng_hits else None
    cov_scale = 1.0
    if ens_cov is not None and len(ensemble_rng_hits) >= 10:
        cov_err = TARGET_COVERAGE - ens_cov
        cov_scale = max(0.80, min(1.40, 1.0 + cov_err * 0.85))

    m10_n = len(m10_errs)
    m10_raw_hit = float(np.mean(m10_hits)) if m10_hits else None
    shadow_challengers = {
        "M10_geminiMacro": {
            "mode": "shadow",
            "activeWeight": 0.0,
            "requiredSamples": 30,
            "sampleSize": m10_n,
            "maePct": safe_float(float(np.mean(m10_errs)), 2) if m10_errs else None,
            "hitRate": safe_float(m10_raw_hit, 4) if m10_raw_hit is not None else None,
            "rawHitRate": safe_float(m10_raw_hit, 4) if m10_raw_hit is not None else None,
            "shrunkScore": safe_float(_shrunk_skill(m10_raw_hit, m10_n, 0.50), 4),
            "rangeSampleSize": len(m10_rng_hits),
            "rangeCoveragePct": safe_float(float(np.mean(m10_rng_hits)) * 100.0, 1) if m10_rng_hits else None,
        }
    }

    return {
        "market": market.upper(),
        "updatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "shrinkageK": int(SHRINKAGE_K),
        "targetCoverage": TARGET_COVERAGE,
        "conformalScaleFactor": round(cov_scale, 3),
        "gradedDaysCount": len([d for d in graded_dates if d]),
        "ensembleMaePct": safe_float(float(np.mean(ensemble_errs)), 2) if ensemble_errs else None,
        "ensembleRangeCoveragePct": safe_float(ens_cov * 100.0, 1) if ens_cov is not None else None,
        "baselineMaePct": safe_float(float(np.mean(baseline_errs)), 2) if baseline_errs else None,
        "globalWeights": weights_from_stats(global_errs, global_hits),
        "weightsByRegime": weights_by_regime,
        "leaderboard": leaderboard,
        "shadowChallengers": shadow_challengers,
        "perTicker": {sym: weights_from_stats(emap) for sym, emap in by_sym.items()},
    }


def process_market(market: str, lock_snapshots: bool = True) -> int:
    m = market.upper()
    paths = _market_paths(m)
    forecasts_path = paths["forecast"]
    records_path = paths["records"]
    weights_path = paths["weights"]

    if not forecasts_path.exists():
        print(f"[grade_records][{m}] Skipping: {forecasts_path.name} not found.")
        return 0

    forecasts = load_json(forecasts_path, {})
    # Seed US records from legacy data/records.json if records_us.json doesn't exist yet
    if m == "US" and not records_path.exists() and (DATA_DIR / "records.json").exists():
        ledger = load_json(DATA_DIR / "records.json", {"records": []})
    else:
        ledger = load_json(records_path, {"records": []})

    records: list[dict[str, Any]] = list(ledger.get("records", []))
    existing_ids = {r.get("id") for r in records}

    gen_at = forecasts.get("generatedAt") or dt.datetime.now(dt.timezone.utc).isoformat()
    forecast_date = str(gen_at)[:10]
    today = dt.date.today()

    added = 0
    if lock_snapshots:
        m10_data = load_json(DATA_DIR / "ai-m10-forecasts.json", {})
        m10_mkt = (m10_data.get("markets") or {}).get(m, {}) if isinstance(m10_data, dict) else {}
        items = forecasts.get("list", []) if m == "FX" else forecasts.get("tickers", [])
        for item in items:
            for snap in snapshots_from_item(item, forecast_date, m):
                if snap["id"] not in existing_ids:
                    sym = snap["symbol"]
                    m10_entry = m10_mkt.get(sym) if isinstance(m10_mkt, dict) else None
                    if isinstance(m10_entry, dict) and m10_entry.get("targetPrice") is not None:
                        digits = 4 if m == "FX" else 2
                        sp = float(snap["startPrice"])
                        tp = safe_float(m10_entry.get("targetPrice"), digits)
                        p_lo = safe_float(m10_entry.get("predictedLow"), digits)
                        p_hi = safe_float(m10_entry.get("predictedHigh"), digits)
                        mid = safe_float((float(p_lo) + float(p_hi)) / 2.0, digits) if (p_lo is not None and p_hi is not None) else tp
                        rp = safe_float(((float(p_hi) - float(p_lo)) / max(float(mid), 1e-9)) * 100.0, 2) if (mid and p_lo is not None and p_hi is not None) else None
                        snap["models"]["M10_geminiMacro"] = {
                            "targetPrice": tp,
                            "expectedReturnPct": safe_float(((float(tp) - sp) / max(sp, 1e-9)) * 100.0, 2) if tp is not None else None,
                            "predictedHigh": p_hi,
                            "predictedLow": p_lo,
                            "midPrice": mid,
                            "expectedRangePct": rp,
                            "highLowMethod": "gemini_shadow_macro",
                            "weight": 0.0,
                            "mode": "shadow",
                        }
                    records.append(snap)
                    existing_ids.add(snap["id"])
                    added += 1

    graded_today: list[str] = []
    for rec in records:
        if grade_record(rec, today, m):
            graded_today.append(rec["symbol"])

    out_ledger = {
        "market": m,
        "updatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "gradedTodayCount": len(graded_today),
        "gradedTodaySymbols": graded_today,
        "totalRecords": len(records),
        "activeCount": sum(1 for r in records if r.get("status") == "active"),
        "gradedCount": sum(1 for r in records if r.get("status") == "graded"),
        "records": records,
    }

    records_path.parent.mkdir(parents=True, exist_ok=True)
    with records_path.open("w", encoding="utf-8") as f:
        json.dump(out_ledger, f, ensure_ascii=False, indent=2, allow_nan=False)

    weights_payload = compute_adaptive_weights(records, m)
    with weights_path.open("w", encoding="utf-8") as f:
        json.dump(weights_payload, f, ensure_ascii=False, indent=2, allow_nan=False)

    # Backwards-compat mirrors for US
    if m == "US":
        with (DATA_DIR / "records.json").open("w", encoding="utf-8") as f:
            json.dump(out_ledger, f, ensure_ascii=False, indent=2, allow_nan=False)
        with (DATA_DIR / "model_weights.json").open("w", encoding="utf-8") as f:
            json.dump(weights_payload, f, ensure_ascii=False, indent=2, allow_nan=False)

    print(
        f"[grade_records][{m}] Added {added} snapshots (lock={lock_snapshots}), "
        f"graded {len(graded_today)} expired (total={len(records)})."
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Grade separated US / HK / FX forecast ledgers.")
    parser.add_argument("--market", choices=["us", "hk", "fx", "US", "HK", "FX"], default="us")
    parser.add_argument("--all", action="store_true", help="Grade all three markets (US, HK, FX)")
    parser.add_argument("--no-lock", action="store_true", help="Do not lock new official snapshots (midday/manual runs)")
    args = parser.parse_args()

    skip_env = os.environ.get("SKIP_RECORD_LOCK", "").strip() in ("1", "true", "yes")
    lock_snapshots = not (args.no_lock or skip_env)

    markets = ["US", "HK", "FX"] if args.all else [args.market.upper()]
    for m in markets:
        process_market(m, lock_snapshots=lock_snapshots)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
