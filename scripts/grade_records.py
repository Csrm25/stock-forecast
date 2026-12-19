#!/usr/bin/env python3
"""
Persistent Forecast Ledger & Auto-Grading Engine.

Reads:  data/forecasts.json, data/records.json (if present)
Writes: data/records.json, data/model_weights.json

Design:
- Saves a snapshot record every time a new forecast is generated (deduped by symbol + forecastDate).
- Auto-grades any expired record (today >= endDate) using real yfinance closing prices.
- Feeds graded real-world errors back into data/model_weights.json via inverse-MAE softmax
  shrunk toward equal weights when n < 60.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import sys
from pathlib import Path
from typing import Any

import numpy as np
import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
FORECASTS_PATH = ROOT / "data" / "forecasts.json"
RECORDS_PATH = ROOT / "data" / "records.json"
WEIGHTS_PATH = ROOT / "data" / "model_weights.json"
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


def snapshots_from_forecast(t: dict[str, Any], forecast_date: str) -> list[dict[str, Any]]:
    """Save compact quick-check checkpoints (5d + 21d, hard-capped at 45d)."""
    if t.get("status") != "ok" or not t.get("dailyPath"):
        return []
    full_path = t["dailyPath"][:45]
    max_len = len(full_path)
    checkpoints = [cp for cp in (5, 21) if cp <= max_len]
    if not checkpoints:
        checkpoints = [max_len]

    out: list[dict[str, Any]] = []
    start_p = safe_float(t.get("lastPrice"), 2)
    for cp in checkpoints:
        sub_path = full_path[:cp]
        end_pt = sub_path[-1]
        end_date = end_pt["date"]
        target_p = safe_float(end_pt.get("price"), 2)
        exp_ret = (
            safe_float(((float(target_p) - float(start_p)) / max(float(start_p), 1e-6)) * 100.0, 2)
            if target_p is not None and start_p is not None
            else safe_float(t.get("expectedReturnPct"), 2)
        )
        models_snap = {}
        for mk, mv in (t.get("models") or {}).items():
            m_path = (mv.get("dailyPath") or [])[:cp]
            m_end = m_path[-1]["price"] if m_path else mv.get("targetPrice")
            models_snap[mk] = {
                "targetPrice": safe_float(m_end, 2),
                "expectedReturnPct": (
                    safe_float(((float(m_end) - float(start_p)) / max(float(start_p), 1e-6)) * 100.0, 2)
                    if m_end is not None and start_p is not None
                    else safe_float(mv.get("expectedReturnPct"), 2)
                ),
                "weight": safe_float(mv.get("weight"), 4),
            }
        out.append(
            {
                "id": f"{t['symbol']}_{forecast_date}_{cp}d",
                "symbol": t["symbol"],
                "checkpoint": f"{cp}d",
                "forecastDate": forecast_date,
                "endDate": end_date,
                "holdDays": cp,
                "startPrice": start_p,
                "targetPrice": target_p,
                "expectedReturnPct": exp_ret,
                "tightBand": {
                    "low1s": safe_float(end_pt.get("low1s"), 2),
                    "high1s": safe_float(end_pt.get("high1s"), 2),
                },
                "takeProfit": safe_float(t.get("takeProfit"), 2),
                "stopLoss": safe_float(t.get("stopLoss"), 2),
                "dailyPath": sub_path,
                "models": models_snap,
                "status": "active",
                "grade": None,
            }
        )
    return out


def grade_record(rec: dict[str, Any], today: dt.date) -> bool:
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

    symbol = rec["symbol"]
    try:
        df = yf.Ticker(symbol).history(
            start=(start_d - dt.timedelta(days=2)).isoformat(),
            end=(end_d + dt.timedelta(days=3)).isoformat(),
            auto_adjust=True,
        )
    except Exception:
        return False
    if df is None or df.empty or "Close" not in df:
        return False

    closes = df["Close"].dropna()
    if closes.empty:
        return False

    actual_end = float(closes.iloc[-1])
    start_p = float(rec["startPrice"])
    pred_end = float(rec["targetPrice"])
    err_dollar = actual_end - pred_end
    err_pct = (actual_end - pred_end) / max(pred_end, 1e-6) * 100.0
    actual_ret = (actual_end - start_p) / max(start_p, 1e-6)
    pred_ret = (pred_end - start_p) / max(start_p, 1e-6)
    dir_hit = (actual_ret >= 0) == (pred_ret >= 0)

    low1s = (rec.get("tightBand") or {}).get("low1s")
    high1s = (rec.get("tightBand") or {}).get("high1s")
    in_tight_band = (
        low1s is not None and high1s is not None and float(low1s) <= actual_end <= float(high1s)
    )

    hi_max = float(df["High"].max()) if "High" in df else float(closes.max())
    lo_min = float(df["Low"].min()) if "Low" in df else float(closes.min())
    tp_touched = rec.get("takeProfit") is not None and hi_max >= float(rec["takeProfit"])
    sl_touched = rec.get("stopLoss") is not None and lo_min <= float(rec["stopLoss"])

    # Daily direction accuracy (X / N matched)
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

    # Per-model grades (M1..M6)
    model_grades: dict[str, Any] = {}
    for mk, mv in (rec.get("models") or {}).items():
        mp = mv.get("targetPrice")
        if mp is None:
            continue
        mp_f = float(mp)
        m_err_pct = abs(actual_end - mp_f) / max(actual_end, 1e-6) * 100.0
        m_dir_hit = ((actual_end - start_p) >= 0) == ((mp_f - start_p) >= 0)
        model_grades[mk] = {
            "absErrPct": safe_float(m_err_pct, 2),
            "directionHit": bool(m_dir_hit),
        }

    rec["status"] = "graded"
    rec["grade"] = {
        "gradedDate": today.isoformat(),
        "actualEndPrice": safe_float(actual_end, 2),
        "errorDollar": safe_float(err_dollar, 2),
        "errorPct": safe_float(err_pct, 2),
        "absErrorPct": safe_float(abs(err_pct), 2),
        "directionHit": bool(dir_hit),
        "inTightBand": bool(in_tight_band),
        "tpTouched": bool(tp_touched),
        "slTouched": bool(sl_touched),
        "dailyMatched": matched,
        "dailyTotal": total_days,
        "modelGrades": model_grades,
    }
    return True


def compute_adaptive_weights(records: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute per-stock & global inverse-MAE softmax weights shrunk toward equal when n < 60."""
    by_sym: dict[str, dict[str, list[float]]] = {}
    global_errs: dict[str, list[float]] = {k: [] for k in MODEL_KEYS}
    global_hits: dict[str, list[int]] = {k: [] for k in MODEL_KEYS}

    for r in records:
        if r.get("status") != "graded" or not r.get("grade"):
            continue
        sym = r["symbol"]
        by_sym.setdefault(sym, {k: [] for k in MODEL_KEYS})
        mg = r["grade"].get("modelGrades") or {}
        for mk in MODEL_KEYS:
            if mk in mg and mg[mk].get("absErrPct") is not None:
                e = float(mg[mk]["absErrPct"])
                by_sym[sym][mk].append(e)
                global_errs[mk].append(e)
                global_hits[mk].append(1 if mg[mk].get("directionHit") else 0)

    def weights_from_errs(err_map: dict[str, list[float]]) -> dict[str, float]:
        eq = 1.0 / len(MODEL_KEYS)
        scores = []
        n_total = 0
        for mk in MODEL_KEYS:
            arr = err_map.get(mk) or []
            n_total = max(n_total, len(arr))
            mae = float(np.mean(arr)) if arr else 8.0
            scores.append(1.0 / max(mae, 0.5))
        raw = softmax(scores)
        shrink = min(1.0, n_total / 60.0)
        blended = [shrink * rw + (1.0 - shrink) * eq for rw in raw]
        s = sum(blended)
        return {mk: round(w / s, 4) for mk, w in zip(MODEL_KEYS, blended)}

    leaderboard = {}
    for mk in MODEL_KEYS:
        e_arr = global_errs[mk]
        h_arr = global_hits[mk]
        leaderboard[mk] = {
            "sampleSize": len(e_arr),
            "maePct": safe_float(float(np.mean(e_arr)), 2) if e_arr else None,
            "hitRate": safe_float(float(np.mean(h_arr)), 4) if h_arr else None,
        }

    return {
        "updatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "globalWeights": weights_from_errs(global_errs),
        "leaderboard": leaderboard,
        "perTicker": {sym: weights_from_errs(emap) for sym, emap in by_sym.items()},
    }


def main() -> int:
    if not FORECASTS_PATH.exists():
        print(f"ERROR: {FORECASTS_PATH} not found.", file=sys.stderr)
        return 1

    forecasts = load_json(FORECASTS_PATH, {})
    ledger = load_json(RECORDS_PATH, {"records": []})
    records: list[dict[str, Any]] = ledger.get("records", [])
    existing_ids = {r.get("id") for r in records}

    gen_at = forecasts.get("generatedAt") or dt.datetime.now(dt.timezone.utc).isoformat()
    forecast_date = gen_at[:10]
    today = dt.date.today()

    added = 0
    for t in forecasts.get("tickers", []):
        for snap in snapshots_from_forecast(t, forecast_date):
            if snap["id"] not in existing_ids:
                records.append(snap)
                existing_ids.add(snap["id"])
                added += 1

    graded_today: list[str] = []
    for rec in records:
        if grade_record(rec, today):
            graded_today.append(rec["symbol"])

    out_ledger = {
        "updatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "gradedTodayCount": len(graded_today),
        "gradedTodaySymbols": graded_today,
        "totalRecords": len(records),
        "activeCount": sum(1 for r in records if r.get("status") == "active"),
        "gradedCount": sum(1 for r in records if r.get("status") == "graded"),
        "records": records,
    }

    RECORDS_PATH.parent.mkdir(parents=True, exist_ok=True)
    with RECORDS_PATH.open("w", encoding="utf-8") as f:
        json.dump(out_ledger, f, ensure_ascii=False, indent=2, allow_nan=False)

    weights_payload = compute_adaptive_weights(records)
    with WEIGHTS_PATH.open("w", encoding="utf-8") as f:
        json.dump(weights_payload, f, ensure_ascii=False, indent=2, allow_nan=False)

    print(
        f"[grade_records] Added {added} snapshots, graded {len(graded_today)} expired "
        f"(total={len(records)}). Updated {WEIGHTS_PATH.name}."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
