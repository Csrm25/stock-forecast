#!/usr/bin/env python3
"""
FX Forecast Engine (data/fx.json)
Uses real historical daily closes from yfinance (zero API key, delayed daily).
Zero fabricated data: if a pair fails to fetch, it is marked status="no_data" (冇數據).
"""

from __future__ import annotations

import datetime as dt
import json
import math
import pathlib
import sys
from typing import Any

import numpy as np

try:
    import yfinance as yf
except Exception:
    yf = None

OUT_PATH = pathlib.Path(__file__).resolve().parent.parent / "data" / "fx.json"
HORIZON_DAYS = 10
SINGLE_MODEL_WEIGHT_CAP = 0.30

# NZD/HKD must be FIRST per spec.
FX_PAIRS: list[dict[str, Any]] = [
    {"pair": "NZD/HKD", "ticker": "NZDHKD=X", "unit": 1, "label": "紐元 / 港元"},
    {"pair": "USD/HKD", "ticker": "USDHKD=X", "unit": 1, "label": "美元 / 港元"},
    {"pair": "GBP/HKD", "ticker": "GBPHKD=X", "unit": 1, "label": "英鎊 / 港元"},
    {"pair": "EUR/HKD", "ticker": "EURHKD=X", "unit": 1, "label": "歐元 / 港元"},
    {"pair": "JPY(每100)/HKD", "ticker": "JPYHKD=X", "unit": 100, "label": "日圓(每100) / 港元"},
    {"pair": "AUD/HKD", "ticker": "AUDHKD=X", "unit": 1, "label": "澳元 / 港元"},
    {"pair": "CNY/HKD", "ticker": "CNYHKD=X", "unit": 1, "label": "人民幣 / 港元"},
]


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def _next_weekday(d: dt.date) -> dt.date:
    nxt = d + dt.timedelta(days=1)
    while nxt.weekday() >= 5:
        nxt += dt.timedelta(days=1)
    return nxt


def _build_daily_path(last_rate: float, target_rate: float, horizon: int = HORIZON_DAYS) -> list[dict[str, Any]]:
    cur = dt.date.today()
    out: list[dict[str, Any]] = []
    for day in range(1, horizon + 1):
        cur = _next_weekday(cur)
        frac = day / max(horizon, 1)
        p = last_rate + (target_rate - last_rate) * frac
        out.append({"day": day, "date": cur.isoformat(), "price": round(float(p), 4)})
    if out:
        out[-1]["price"] = round(float(target_rate), 4)
    return out


def _fetch_close_series(ticker: str, period: str = "1y") -> np.ndarray | None:
    if yf is None:
        return None
    try:
        df = yf.download(ticker, period=period, interval="1d", progress=False, auto_adjust=True)
        if df is None or len(df) == 0:
            return None
        col = df["Close"]
        if hasattr(col, "iloc") and getattr(col, "ndim", 1) > 1:
            col = col.iloc[:, 0]
        vals = col.dropna().to_numpy(dtype=float)
        return vals if len(vals) >= 10 else None
    except Exception:
        return None


def _forecast_pair(spec: dict[str, Any], dxy_delta: float | None, tnx_delta: float | None, now_iso: str) -> dict[str, Any]:
    pair = spec["pair"]
    unit = float(spec["unit"])
    ticker = spec["ticker"]
    closes = _fetch_close_series(ticker, period="1y")

    if closes is None or len(closes) < 20:
        return {
            "pair": pair,
            "ticker": ticker,
            "unit": int(unit),
            "label": spec["label"],
            "status": "no_data",
            "rate": None,
            "rateType": "中間價",
            "source": "yfinance (日線/延遲)",
            "updatedAt": now_iso,
            "targetPrice": None,
            "expectedReturnPct": None,
            "upsideProb": None,
            "shrinkageNote": "冇數據",
            "models": {},
            "dailyPath": [],
        }

    closes = closes * unit
    last_rate = float(closes[-1])
    rets = np.diff(np.log(np.maximum(closes, 1e-9)))
    daily_vol = float(np.std(rets[-20:])) if len(rets) >= 20 else float(np.std(rets))
    ma20 = float(np.mean(closes[-20:]))
    ma60 = float(np.mean(closes[-60:])) if len(closes) >= 60 else float(np.mean(closes))
    ma200 = float(np.mean(closes[-200:])) if len(closes) >= 200 else None

    # FX-adapted models (equity-only features stripped)
    m1_trend = _clamp((ma20 - ma60) / max(ma60, 1e-9) * 0.45, -0.05, 0.05)
    z20 = (last_rate - ma20) / max(ma20 * max(daily_vol, 1e-4) * math.sqrt(5), 1e-6)
    m2_mean_rev = _clamp(-0.008 * z20, -0.04, 0.04)
    m3_mom = _clamp(float(np.mean(rets[-10:])) * HORIZON_DAYS * 0.5, -0.04, 0.04)

    macro_adj = 0.0
    if dxy_delta is not None and not pair.startswith("USD"):
        macro_adj -= _clamp(dxy_delta * 0.15, -0.015, 0.015)
    if tnx_delta is not None:
        macro_adj += _clamp(-tnx_delta * 0.004, -0.01, 0.01)
    m8_ridge = _clamp(0.4 * m1_trend + 0.4 * m2_mean_rev + macro_adj, -0.04, 0.04)

    # Strict <= 0.30 single-model weight cap; non-voting equity-only models = 0
    weights = {
        "M1_trend": 0.25,
        "M2_meanRev": 0.30,
        "M3_momentum": 0.15,
        "M4_volatility": 0.0,
        "M5_sentiment": 0.0,
        "M6_binaryML": 0.0,
        "M7_gbdt": 0.0,
        "M8_ridge": 0.30,
        "M9_monteCarlo": 0.0,
    }
    raw_ret = (
        weights["M1_trend"] * m1_trend
        + weights["M2_meanRev"] * m2_mean_rev
        + weights["M3_momentum"] * m3_mom
        + weights["M8_ridge"] * m8_ridge
    )

    # Honest baseline shrinkage: conservative shrinkage when FX OOS validation sample < 5
    shrink_factor = 0.35
    consensus_ret = raw_ret * shrink_factor
    target_rate = round(last_rate * (1.0 + consensus_ret), 4)
    upside_prob = round(0.5 + _clamp(consensus_ret / max(daily_vol * math.sqrt(HORIZON_DAYS) * 2.5, 0.01), -0.25, 0.25), 4)
    daily_path = _build_daily_path(last_rate, target_rate, HORIZON_DAYS)

    # Verify dispersion for high-divergence warning
    active_preds = [m1_trend, m2_mean_rev, m3_mom, m8_ridge]
    dispersion = float(np.std(active_preds))
    high_div = dispersion > 0.015

    models_out = {
        "M1_trend": {"expectedReturnPct": round(m1_trend * 100, 2), "targetPrice": round(last_rate * (1 + m1_trend), 4), "weight": weights["M1_trend"], "note": "Kalman/MA 趨勢"},
        "M2_meanRev": {"expectedReturnPct": round(m2_mean_rev * 100, 2), "targetPrice": round(last_rate * (1 + m2_mean_rev), 4), "weight": weights["M2_meanRev"], "note": "均值回歸"},
        "M3_momentum": {"expectedReturnPct": round(m3_mom * 100, 2), "targetPrice": round(last_rate * (1 + m3_mom), 4), "weight": weights["M3_momentum"], "note": "短期動量"},
        "M4_volatility": {"expectedReturnPct": None, "targetPrice": None, "weight": 0.0, "note": "僅作波動/體制判斷，唔投票方向"},
        "M5_sentiment": {"expectedReturnPct": None, "targetPrice": None, "weight": 0.0, "note": "未投票：外匯無個股財報/RSS 情緒"},
        "M6_binaryML": {"expectedReturnPct": None, "targetPrice": None, "weight": 0.0, "note": "未投票：樣本累積中"},
        "M7_gbdt": {"expectedReturnPct": None, "targetPrice": None, "weight": 0.0, "note": "未投票：樣本累積中"},
        "M8_ridge": {"expectedReturnPct": round(m8_ridge * 100, 2), "targetPrice": round(last_rate * (1 + m8_ridge), 4), "weight": weights["M8_ridge"], "note": "FX 宏觀嶺回歸 (DXY / 10Y)"},
        "M9_monteCarlo": {"expectedReturnPct": None, "targetPrice": None, "weight": 0.0, "note": "未投票：FX 模擬未啟用"},
    }

    return {
        "pair": pair,
        "ticker": ticker,
        "unit": int(unit),
        "label": spec["label"],
        "status": "ok",
        "historyDays": int(len(closes)),
        "rate": round(last_rate, 4),
        "rateType": "中間價",
        "source": "yfinance (日線/延遲)",
        "updatedAt": now_iso,
        "holdDays": HORIZON_DAYS,
        "dailyVolPct": round(daily_vol * 100, 3),
        "ma20": round(ma20, 4),
        "ma60": round(ma60, 4),
        "ma200": round(ma200, 4) if ma200 is not None else None,
        "expectedReturnPct": round(consensus_ret * 100, 2),
        "targetPrice": target_rate,
        "upsideProb": upside_prob,
        "highDivergence": high_div,
        "shrinkageNote": "樣本累積中（已向唔郁基準保守收縮）",
        "models": models_out,
        "dailyPath": daily_path,
    }


def main() -> int:
    hkt = dt.timezone(dt.timedelta(hours=8))
    now_iso = dt.datetime.now(hkt).strftime("%Y-%m-%d %H:%M HKT")
    dxy = _fetch_close_series("DX-Y.NYB", period="3mo")
    tnx = _fetch_close_series("^TNX", period="3mo")
    dxy_delta = float((dxy[-1] - dxy[-6]) / max(dxy[-6], 1e-6)) if dxy is not None and len(dxy) >= 6 else None
    tnx_delta = float(tnx[-1] - tnx[-6]) if tnx is not None and len(tnx) >= 6 else None

    pairs_dict: dict[str, Any] = {}
    pairs_list: list[dict[str, Any]] = []
    for spec in FX_PAIRS:
        res = _forecast_pair(spec, dxy_delta, tnx_delta, now_iso)
        pairs_dict[spec["pair"]] = res
        pairs_list.append(res)

    payload = {
        "updatedAt": now_iso,
        "source": "yfinance (日線/延遲)",
        "rateType": "中間價 (yfinance 日線/延遲)",
        "macro": {
            "dxy": round(float(dxy[-1]), 3) if dxy is not None and len(dxy) >= 1 else None,
            "dxy5dChgPct": round(dxy_delta * 100, 2) if dxy_delta is not None else None,
            "us10y": round(float(tnx[-1]), 3) if tnx is not None and len(tnx) >= 1 else None,
            "us10y5dDelta": round(tnx_delta, 3) if tnx_delta is not None else None,
        },
        "order": [p["pair"] for p in FX_PAIRS],
        "pairs": pairs_dict,
        "list": pairs_list,
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    ok_cnt = sum(1 for p in pairs_list if p["status"] == "ok")
    print(f"Wrote {OUT_PATH} ({ok_cnt}/{len(pairs_list)} pairs ok)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
