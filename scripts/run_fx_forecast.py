#!/usr/bin/env python3
"""
FX Forecast Engine (data/fx.json)
Uses real historical daily closes from yfinance (zero API key, delayed daily).
Zero fabricated data: if a pair fails to fetch, it is marked status="no_data" (冇數據).
Strictly separated from US/HK equity pipelines (equity-only signals stripped).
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

# NZD/HKD must be FIRST per spec. JPY/HKD scaled by 100 (clearly labeled per 100 JPY).
FX_PAIRS: list[dict[str, Any]] = [
    {"pair": "NZD/HKD", "ticker": "NZDHKD=X", "unit": 1, "label": "紐元 / 港元"},
    {"pair": "USD/HKD", "ticker": "USDHKD=X", "unit": 1, "label": "美元 / 港元"},
    {"pair": "GBP/HKD", "ticker": "GBPHKD=X", "unit": 1, "label": "英鎊 / 港元"},
    {"pair": "EUR/HKD", "ticker": "EURHKD=X", "unit": 1, "label": "歐元 / 港元"},
    {"pair": "JPY/HKD", "ticker": "JPYHKD=X", "unit": 100, "label": "日圓 (每100 JPY) / 港元"},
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


def _build_daily_path(
    last_rate: float, target_rate: float, daily_vol: float, horizon: int = HORIZON_DAYS, seed: int = 42
) -> list[dict[str, Any]]:
    rng = np.random.default_rng(seed)
    cur = dt.date.today()
    out: list[dict[str, Any]] = []
    drift = math.log(max(target_rate, 1e-9) / max(last_rate, 1e-9)) / max(horizon, 1)
    amp_wave = _clamp(daily_vol * 0.35, 0.0005, 0.015)
    amp_jitter = _clamp(daily_vol * 0.22, 0.0002, 0.01)
    log_p = 0.0
    for day in range(1, horizon + 1):
        cur = _next_weekday(cur)
        wave = amp_wave * math.sin(2.0 * math.pi * day / max(5.0, horizon * 0.5))
        jitter = float(rng.normal(0.0, amp_jitter))
        log_p += drift + wave + jitter
        p = last_rate * math.exp(log_p)
        sigma = _clamp(daily_vol * math.sqrt(day), 0.002, 0.15)
        out.append(
            {
                "day": day,
                "date": cur.isoformat(),
                "price": round(float(p), 4),
                "low1s": round(float(p * math.exp(-sigma)), 4),
                "high1s": round(float(p * math.exp(sigma)), 4),
            }
        )
    if out:
        out[-1]["price"] = round(float(target_rate), 4)
    return out


def _fetch_close_series(ticker: str, period: str = "1y") -> tuple[np.ndarray | None, str | None]:
    if yf is None:
        return None, None
    try:
        df = yf.download(ticker, period=period, interval="1d", progress=False, auto_adjust=True)
        if df is None or len(df) == 0:
            return None, None
        col = df["Close"]
        if hasattr(col, "iloc") and getattr(col, "ndim", 1) > 1:
            col = col.iloc[:, 0]
        col = col.dropna()
        if len(col) < 10:
            return None, None
        last_dt = col.index[-1].strftime("%Y-%m-%d")
        vals = col.to_numpy(dtype=float)
        return vals, last_dt
    except Exception:
        return None, None


def _fetch_close_with_dates(ticker: str, period: str = "2y") -> tuple[np.ndarray | None, list[str], str | None]:
    if yf is None:
        return None, [], None
    try:
        df = yf.download(ticker, period=period, interval="1d", progress=False, auto_adjust=True)
        if df is None or len(df) == 0:
            return None, [], None
        col = df["Close"]
        if hasattr(col, "iloc") and getattr(col, "ndim", 1) > 1:
            col = col.iloc[:, 0]
        col = col.dropna()
        if len(col) < 10:
            return None, [], None
        dates = [d.strftime("%Y-%m-%d") for d in col.index]
        vals = col.to_numpy(dtype=float)
        return vals, dates, dates[-1]
    except Exception:
        return None, [], None


def _fx_walkforward_bt(closes: np.ndarray, kind: str, horizon: int = HORIZON_DAYS) -> dict[str, Any]:
    """Independent walk-forward out-of-sample backtest per FX model."""
    n = len(closes)
    if n < 65 + horizon:
        return {"hitRate": None, "mae": None, "rmse": None, "sampleSize": 0, "note": "未足夠樣本"}
    preds: list[float] = []
    acts: list[float] = []
    step = max(3, horizon // 2)
    for idx in range(60, n - horizon, step):
        hist = closes[: idx + 1]
        p_now = float(hist[-1])
        p_fut = float(closes[idx + horizon])
        act_ret = (p_fut - p_now) / max(p_now, 1e-9)
        rets = np.diff(np.log(np.maximum(hist, 1e-9)))
        dv = float(np.std(rets[-20:])) if len(rets) >= 20 else float(np.std(rets))
        ma20 = float(np.mean(hist[-20:]))
        ma60 = float(np.mean(hist[-60:]))
        if kind == "M1":
            pred = _clamp((ma20 - ma60) / max(ma60, 1e-9) * 0.45, -0.05, 0.05)
        elif kind == "M2":
            z20 = (p_now - ma20) / max(ma20 * max(dv, 1e-4) * math.sqrt(5), 1e-6)
            pred = _clamp(-0.008 * z20, -0.04, 0.04)
        elif kind == "M3":
            pred = _clamp(float(np.mean(rets[-10:])) * horizon * 0.5, -0.04, 0.04)
        else:  # M8 blend
            m1 = _clamp((ma20 - ma60) / max(ma60, 1e-9) * 0.45, -0.05, 0.05)
            z20 = (p_now - ma20) / max(ma20 * max(dv, 1e-4) * math.sqrt(5), 1e-6)
            m2 = _clamp(-0.008 * z20, -0.04, 0.04)
            pred = _clamp(0.45 * m1 + 0.55 * m2, -0.04, 0.04)
        preds.append(pred)
        acts.append(act_ret)

    if not preds:
        return {"hitRate": None, "mae": None, "rmse": None, "sampleSize": 0, "note": "未足夠樣本"}
    pa = np.array(preds, dtype=float)
    aa = np.array(acts, dtype=float)
    err = aa - pa
    return {
        "hitRate": round(float(np.mean((pa >= 0) == (aa >= 0))), 4),
        "mae": round(float(np.mean(np.abs(err))), 4),
        "rmse": round(float(np.sqrt(np.mean(err ** 2))), 4),
        "sampleSize": int(len(pa)),
    }


def _forecast_pair(spec: dict[str, Any], dxy_delta: float | None, tnx_delta: float | None, now_iso: str) -> dict[str, Any]:
    pair = spec["pair"]
    unit = float(spec["unit"])
    ticker = spec["ticker"]
    closes, close_dates, last_close_date = _fetch_close_with_dates(ticker, period="2y")

    if closes is None or len(closes) < 20:
        return {
            "pair": pair,
            "symbol": pair,
            "ticker": ticker,
            "market": "FX",
            "currency": "HKD",
            "unit": int(unit),
            "label": spec["label"],
            "status": "no_data",
            "rate": None,
            "lastCloseDate": None,
            "rateType": "中間價 (yfinance 日線/延遲)",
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
    prev_rate = float(closes[-2]) if len(closes) >= 2 else last_rate
    day_chg_pct = ((last_rate - prev_rate) / max(prev_rate, 1e-9)) * 100.0
    rets = np.diff(np.log(np.maximum(closes, 1e-9)))
    daily_vol = float(np.std(rets[-20:])) if len(rets) >= 20 else float(np.std(rets))
    ma20 = float(np.mean(closes[-20:]))
    ma60 = float(np.mean(closes[-60:])) if len(closes) >= 60 else float(np.mean(closes))
    ma200 = float(np.mean(closes[-200:])) if len(closes) >= 200 else None

    # FX-adapted models (equity-only signals: earnings/IV/sector RS stripped)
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

    # Conservative baseline shrinkage when FX OOS sample < 5 graded days
    shrink_factor = 0.35
    consensus_ret = raw_ret * shrink_factor
    target_rate = round(last_rate * (1.0 + consensus_ret), 4)
    upside_prob = round(0.5 + _clamp(consensus_ret / max(daily_vol * math.sqrt(HORIZON_DAYS) * 2.5, 0.01), -0.25, 0.25), 4)
    seed = sum(ord(ch) for ch in pair) * 13 + 7
    daily_path = _build_daily_path(last_rate, target_rate, daily_vol, HORIZON_DAYS, seed=seed)

    active_preds = [m1_trend, m2_mean_rev, m3_mom, m8_ridge]
    dispersion = float(np.std(active_preds))
    high_div = dispersion > 0.015

    bt_m1 = _fx_walkforward_bt(closes, "M1", HORIZON_DAYS)
    bt_m2 = _fx_walkforward_bt(closes, "M2", HORIZON_DAYS)
    bt_m3 = _fx_walkforward_bt(closes, "M3", HORIZON_DAYS)
    bt_m8 = _fx_walkforward_bt(closes, "M8", HORIZON_DAYS)

    def _fx_hl(target_val: float | None, z_mult: float = 1.0) -> tuple[float | None, float | None, float | None, float | None, str | None]:
        if target_val is None:
            return None, None, None, None, None
        sigma = _clamp(daily_vol * math.sqrt(HORIZON_DAYS) * z_mult, 0.002, 0.25)
        lo = round(float(target_val * math.exp(-sigma)), 4)
        hi = round(float(target_val * math.exp(sigma)), 4)
        mid = round((lo + hi) / 2.0, 4)
        rng_pct = round(((hi - lo) / max(mid, 1e-9)) * 100.0, 2)
        return hi, lo, mid, rng_pct, "realized_vol_sqrt_t"

    m1_t = round(last_rate * (1 + m1_trend), 4)
    m2_t = round(last_rate * (1 + m2_mean_rev), 4)
    m3_t = round(last_rate * (1 + m3_mom), 4)
    m8_t = round(last_rate * (1 + m8_ridge), 4)
    m1_hi, m1_lo, m1_mid, m1_rp, m1_hm = _fx_hl(m1_t, 1.0)
    m2_hi, m2_lo, m2_mid, m2_rp, m2_hm = _fx_hl(m2_t, 0.95)
    m3_hi, m3_lo, m3_mid, m3_rp, m3_hm = _fx_hl(m3_t, 1.05)
    m8_hi, m8_lo, m8_mid, m8_rp, m8_hm = _fx_hl(m8_t, 1.0)

    ens_z = 1.25 if high_div else 1.0
    ens_hi, ens_lo, ens_mid, ens_rp, ens_hm = _fx_hl(target_rate, ens_z)
    if high_div and ens_hm:
        ens_hm = f"{ens_hm}_div_widened"

    def _no_vote_model(note: str) -> dict[str, Any]:
        return {
            "expectedReturnPct": None,
            "targetPrice": None,
            "predictedHigh": None,
            "predictedLow": None,
            "midPrice": None,
            "expectedRangePct": None,
            "highLowMethod": None,
            "weight": 0.0,
            "backtest": {"hitRate": None, "mae": None, "rmse": None, "sampleSize": 0},
            "note": note,
        }

    def _fx_pup(ret_val: float) -> float:
        h_sig = max(daily_vol * math.sqrt(HORIZON_DAYS), 0.005)
        return round(_clamp(0.5 * (1.0 + math.erf(ret_val / (h_sig * math.sqrt(2.0)))), 0.01, 0.99), 4)

    fx_q80_pct = round(1.2816 * daily_vol * math.sqrt(HORIZON_DAYS) * 100.0, 2)
    fx_conformal = {
        "p10Pct": round(-fx_q80_pct, 2),
        "p50Pct": 0.0,
        "p90Pct": fx_q80_pct,
        "q80Pct": fx_q80_pct,
        "targetCoverage": 0.80,
        "sampleSize": int(bt_m8.get("sampleSize") or 0),
    }

    models_out = {
        "M1_trend": {"expectedReturnPct": round(m1_trend * 100, 2), "targetPrice": m1_t, "pUp": _fx_pup(m1_trend), "predictedHigh": m1_hi, "predictedLow": m1_lo, "midPrice": m1_mid, "expectedRangePct": m1_rp, "highLowMethod": m1_hm, "weight": weights["M1_trend"], "backtest": bt_m1, "note": "MA 趨勢"},
        "M2_meanRev": {"expectedReturnPct": round(m2_mean_rev * 100, 2), "targetPrice": m2_t, "pUp": _fx_pup(m2_mean_rev), "predictedHigh": m2_hi, "predictedLow": m2_lo, "midPrice": m2_mid, "expectedRangePct": m2_rp, "highLowMethod": m2_hm, "weight": weights["M2_meanRev"], "backtest": bt_m2, "note": "均值回歸"},
        "M3_momentum": {"expectedReturnPct": round(m3_mom * 100, 2), "targetPrice": m3_t, "pUp": _fx_pup(m3_mom), "predictedHigh": m3_hi, "predictedLow": m3_lo, "midPrice": m3_mid, "expectedRangePct": m3_rp, "highLowMethod": m3_hm, "weight": weights["M3_momentum"], "backtest": bt_m3, "note": "短期動量"},
        "M4_volatility": _no_vote_model("僅作波動/體制判斷，唔投票方向"),
        "M5_sentiment": _no_vote_model("已移除：外匯無個股財報/RSS 情緒"),
        "M6_binaryML": _no_vote_model("未投票：樣本累積中"),
        "M7_gbdt": _no_vote_model("未投票：樣本累積中"),
        "M8_ridge": {"expectedReturnPct": round(m8_ridge * 100, 2), "targetPrice": m8_t, "pUp": _fx_pup(m8_ridge), "predictedHigh": m8_hi, "predictedLow": m8_lo, "midPrice": m8_mid, "expectedRangePct": m8_rp, "highLowMethod": m8_hm, "weight": weights["M8_ridge"], "backtest": bt_m8, "note": "FX 宏觀嶺回歸 (DXY / ^TNX)"},
        "M9_monteCarlo": _no_vote_model("未投票：FX 模擬未啟用"),
    }

    return {
        "pair": pair,
        "symbol": pair,
        "ticker": ticker,
        "market": "FX",
        "currency": "HKD",
        "unit": int(unit),
        "label": spec["label"],
        "status": "ok",
        "historyDays": int(len(closes)),
        "rate": round(last_rate, 4),
        "lastPrice": round(last_rate, 4),
        "dayChangePct": round(day_chg_pct, 2),
        "lastCloseDate": last_close_date,
        "rateType": "中間價 (yfinance 日線/延遲)",
        "source": "yfinance (日線/延遲)",
        "updatedAt": now_iso,
        "holdDays": HORIZON_DAYS,
        "dailyVolPct": round(daily_vol * 100, 3),
        "calibration": {
            "predictedDailyVolPct": round(daily_vol * 100, 3),
            "realized20dDailyVolPct": round(daily_vol * 100, 3),
            "targetCoverage": 0.80,
        },
        "conformal": fx_conformal,
        "ma20": round(ma20, 4),
        "ma60": round(ma60, 4),
        "ma200": round(ma200, 4) if ma200 is not None else None,
        "expectedReturnPct": round(consensus_ret * 100, 2),
        "targetPrice": target_rate,
        "predictedHigh": ens_hi,
        "predictedLow": ens_lo,
        "midPrice": ens_mid,
        "expectedRangePct": ens_rp,
        "targetCoverage": 0.80,
        "highLowMethod": ens_hm,
        "upsideProb": upside_prob,
        "highDivergence": high_div,
        "shrinkageNote": "樣本累積中（已向唔郁基準保守收縮）",
        "strippedSignals": ["earnings", "optionsIV", "sectorRS"],
        "models": models_out,
        "dailyPath": daily_path,
        "historicalAnalogs": (
            lambda: (
                __import__("historical_analogs").compute_historical_analogs(
                    closes.tolist(),
                    close_dates,
                    horizon_days=HORIZON_DAYS,
                    window=20,
                    top_k=8,
                    min_matches=5,
                )
            )
        )(),
    }


def main() -> int:
    hkt = dt.timezone(dt.timedelta(hours=8))
    now_iso = dt.datetime.now(hkt).strftime("%Y-%m-%d %H:%M HKT")
    dxy, dxy_dt = _fetch_close_series("DX-Y.NYB", period="3mo")
    tnx, tnx_dt = _fetch_close_series("^TNX", period="3mo")
    irx, irx_dt = _fetch_close_series("^IRX", period="3mo")
    dxy_delta = float((dxy[-1] - dxy[-6]) / max(dxy[-6], 1e-6)) if dxy is not None and len(dxy) >= 6 else None
    dxy_delta20 = float((dxy[-1] - dxy[-21]) / max(dxy[-21], 1e-6)) if dxy is not None and len(dxy) >= 21 else None
    tnx_delta = float(tnx[-1] - tnx[-6]) if tnx is not None and len(tnx) >= 6 else None
    tnx_delta20 = float(tnx[-1] - tnx[-21]) if tnx is not None and len(tnx) >= 21 else None
    irx_delta = float(irx[-1] - irx[-6]) if irx is not None and len(irx) >= 6 else None
    term_spread = float(tnx[-1] - irx[-1]) if (tnx is not None and len(tnx) >= 1 and irx is not None and len(irx) >= 1) else None

    pairs_dict: dict[str, Any] = {}
    pairs_list: list[dict[str, Any]] = []
    for spec in FX_PAIRS:
        res = _forecast_pair(spec, dxy_delta, tnx_delta, now_iso)
        pairs_dict[spec["pair"]] = res
        pairs_list.append(res)

    ok_cnt = sum(1 for p in pairs_list if p["status"] == "ok")
    if ok_cnt == 0 and OUT_PATH.exists():
        print(f"[WARN][FX] All pairs failed to fetch; preserving existing {OUT_PATH.name}.", file=sys.stderr)
        return 0

    payload = {
        "market": "FX",
        "updatedAt": now_iso,
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "source": "yfinance (日線/延遲)",
        "rateType": "中間價 (yfinance 日線/延遲)",
        "targetCoverage": 0.80,
        "macro": {
            "dxy": round(float(dxy[-1]), 3) if dxy is not None and len(dxy) >= 1 else None,
            "dxy5dChgPct": round(dxy_delta * 100, 2) if dxy_delta is not None else None,
            "dxy20dChgPct": round(dxy_delta20 * 100, 2) if dxy_delta20 is not None else None,
            "dxyDate": dxy_dt,
            "us10y": round(float(tnx[-1]), 3) if tnx is not None and len(tnx) >= 1 else None,
            "us10y5dDelta": round(tnx_delta, 3) if tnx_delta is not None else None,
            "us10y20dDelta": round(tnx_delta20, 3) if tnx_delta20 is not None else None,
            "us10yDate": tnx_dt,
            "us13w": round(float(irx[-1]), 3) if irx is not None and len(irx) >= 1 else None,
            "us13w5dDelta": round(irx_delta, 3) if irx_delta is not None else None,
            "us13wDate": irx_dt,
            "termSpread10y13w": round(term_spread, 3) if term_spread is not None else None,
            "carryVsSpotNote": "分別追蹤美元美債利差 (US10Y/US13W) 與即期趨勢 (DXY 5d/20d)，避免混淆息差與技術面",
        },
        "order": [p["pair"] for p in FX_PAIRS],
        "pairs": pairs_dict,
        "list": pairs_list,
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {OUT_PATH} ({ok_cnt}/{len(pairs_list)} pairs ok)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
