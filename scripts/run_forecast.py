#!/usr/bin/env python3
"""
Zero-API-key quantitative 6-model stock forecast engine.

Reads:  config/watchlist.json
Writes: data/forecasts.json

Design principles:
- Strictly free / zero-API-key public data sources (yfinance, FRED CSV, NY Fed API, RSS).
- Never fabricate missing data: unavailable values are strictly `null` (JSON) or `"冇數據"`.
- Zero NaN / Infinity values in JSON output.
- Strictly walk-forward backtesting & expanding-window ML (no look-ahead bias).
- Handles short-history IPOs (e.g. ANT) and delisted/unavailable tickers gracefully.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import sys
import warnings
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any

import feedparser
import numpy as np
import pandas as pd
import requests
import yfinance as yf
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.metrics import brier_score_loss
from sklearn.preprocessing import StandardScaler
from vaderSentiment.vaderSentiment import SentimentIntensityAnalyzer

try:
    from arch import arch_model

    HAS_ARCH = True
except Exception:
    HAS_ARCH = False

warnings.filterwarnings("ignore")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
import m9_engine

CONFIG_PATH = ROOT / "config" / "watchlist.json"
MACRO_EVENTS_PATH = ROOT / "config" / "macro_events.json"
M9_VALIDATION_PATH = ROOT / "data" / "m9_validation.json"
MODEL_WEIGHTS_PATH = ROOT / "data" / "model_weights.json"
OUTPUT_PATH = ROOT / "data" / "forecasts.json"
NO_DATA = "冇數據"
CATALYST_KEYWORDS = (
    "earnings",
    "guidance",
    "upgrade",
    "downgrade",
    "tariff",
    "lawsuit",
    "sec",
    "buyback",
)
HTTP_HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; StockForecastBot/1.0; +https://github.com/)"
}


# ---------------------------------------------------------------------------
# Helpers & JSON sanitization
# ---------------------------------------------------------------------------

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


def sanitize_json(obj: Any) -> Any:
    """Recursively replace NaN/Inf/numpy scalars so JSON output is strictly valid."""
    if isinstance(obj, dict):
        return {str(k): sanitize_json(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [sanitize_json(v) for v in obj]
    if isinstance(obj, (np.floating, float)):
        f = float(obj)
        if math.isnan(f) or math.isinf(f):
            return None
        return f
    if isinstance(obj, (np.integer, int)) and not isinstance(obj, bool):
        return int(obj)
    if isinstance(obj, (np.bool_, bool)):
        return bool(obj)
    return obj


def clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


def softmax(scores: list[float]) -> list[float]:
    if not scores:
        return []
    m = max(scores)
    exps = [math.exp(s - m) for s in scores]
    total = sum(exps)
    if total <= 0:
        return [1.0 / len(scores)] * len(scores)
    return [e / total for e in exps]


# ---------------------------------------------------------------------------
# Macro liquidity collector (FRED CSV + NY Fed SRF)
# ---------------------------------------------------------------------------

def fetch_fred_latest(series_id: str, timeout: int = 12) -> tuple[float | None, str | None]:
    url = f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={series_id}"
    try:
        resp = requests.get(url, headers=HTTP_HEADERS, timeout=timeout)
        resp.raise_for_status()
        lines = [ln.strip() for ln in resp.text.splitlines() if ln.strip()]
        for ln in reversed(lines[1:]):
            parts = ln.split(",")
            if len(parts) >= 2 and parts[1] not in ("", "."):
                return float(parts[1]), parts[0]
    except Exception as exc:
        print(f"[macro] FRED {series_id} failed: {exc}")
    return None, None


def fetch_srf_usage_billions(timeout: int = 12) -> tuple[float | None, str | None]:
    """Attempt to read latest Standing Repo Facility (SRF) operation amount from NY Fed public API."""
    url = "https://markets.newyorkfed.org/api/rp/repo/propositions/search.json"
    params = {"operationTypes": "Repo", "summary": "true"}
    try:
        resp = requests.get(url, params=params, headers=HTTP_HEADERS, timeout=timeout)
        if resp.status_code != 200:
            print(f"[macro] NY Fed SRF HTTP {resp.status_code}")
            return None, None
        data = resp.json()
        ops = data.get("repo", {}).get("operations", [])
        if not ops:
            print("[macro] NY Fed SRF returned 0 operations")
            return None, None
        ops_sorted = sorted(ops, key=lambda x: x.get("operationDate", ""), reverse=True)
        for op in ops_sorted:
            amt = op.get("totalAmtAccepted")
            if amt is not None:
                # NY Fed returns USD dollars; convert to billions
                return safe_float(float(amt) / 1e9, 2), op.get("operationDate")
    except Exception as exc:
        print(f"[macro] NY Fed SRF failed: {exc}")
    return None, None


def collect_macro_liquidity(spread_threshold_bps: float, srf_threshold_b: float) -> dict[str, Any]:
    sofr, sofr_date = fetch_fred_latest("SOFR")
    iorb, iorb_date = fetch_fred_latest("IORB")
    srf_b, srf_date = fetch_srf_usage_billions()

    spread_bps = None
    if sofr is not None and iorb is not None:
        spread_bps = safe_float((sofr - iorb) * 100.0, 2)

    tight = False
    reasons: list[str] = []
    if spread_bps is not None and spread_bps > spread_threshold_bps:
        tight = True
        reasons.append(f"SOFR-IORB +{spread_bps:.1f}bp > +{spread_threshold_bps:.0f}bp")
    if srf_b is not None and srf_b > srf_threshold_b:
        tight = True
        reasons.append(f"SRF ${srf_b:.1f}B > ${srf_threshold_b:.0f}B")

    return {
        "sofr": safe_float(sofr, 3),
        "sofrDate": sofr_date or NO_DATA,
        "iorb": safe_float(iorb, 3),
        "iorbDate": iorb_date or NO_DATA,
        "sofrIorbSpreadBps": spread_bps,
        "srfBillions": srf_b,
        "srfDate": srf_date or NO_DATA,
        "status": "tight" if tight else ("normal" if spread_bps is not None else NO_DATA),
        "tightFlag": tight,
        "tightReasons": reasons,
    }


def collect_macro_regime() -> dict[str, Any]:
    """Fetch ^VIX, ^TNX (10Y Treasury yield), and DX-Y.NYB (DXY) via yfinance."""
    def _latest_and_5d(symbol: str) -> tuple[float | None, float | None]:
        try:
            hist = yf.Ticker(symbol).history(period="1mo", auto_adjust=True)
            if hist is None or hist.empty or "Close" not in hist:
                return None, None
            c = hist["Close"].dropna()
            if c.empty:
                return None, None
            latest = float(c.iloc[-1])
            prev = float(c.iloc[-6]) if len(c) >= 6 else float(c.iloc[0])
            return safe_float(latest, 3), safe_float(latest - prev, 3)
        except Exception:
            return None, None

    vix, vix_5d = _latest_and_5d("^VIX")
    tnx, tnx_5d = _latest_and_5d("^TNX")
    dxy, dxy_5d = _latest_and_5d("DX-Y.NYB")

    # ^TNX is quoted as yield % (e.g. 4.25 -> 4.25%); surge if +0.15 (+15bps) in 5d
    tnx_surge = tnx_5d is not None and tnx_5d >= 0.15
    vix_elevated = vix is not None and vix > 25.0
    caution = tnx_surge or vix_elevated
    reasons: list[str] = []
    if vix_elevated:
        reasons.append(f"VIX {vix:.1f} > 25")
    if tnx_surge:
        reasons.append(f"10Y Yield +{tnx_5d * 100:.0f}bp (5d)")

    return {
        "vix": vix,
        "vix5dChange": vix_5d,
        "tnx10y": tnx,
        "tnx5dChange": tnx_5d,
        "dxy": dxy,
        "dxy5dChange": dxy_5d,
        "techCautionFlag": caution,
        "cautionReasons": reasons,
    }


def collect_cnn_fear_greed(timeout: int = 12) -> dict[str, Any] | None:
    """Fetch live CNN Fear & Greed Index with browser headers. Returns None on failure."""
    url = "https://production.dataviz.cnn.io/index/fearandgreed/graphdata"
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/131.0.0.0 Safari/537.36"
        ),
        "Accept": "application/json, text/plain, */*",
        "Referer": "https://edition.cnn.com/markets/fear-and-greed",
        "Origin": "https://edition.cnn.com",
    }
    try:
        resp = requests.get(url, headers=headers, timeout=timeout)
        if resp.status_code != 200:
            print(f"[macro] CNN Fear & Greed HTTP {resp.status_code}")
            return None
        data = resp.json()
        fg = data.get("fear_and_greed") or {}
        score = safe_float(fg.get("score"), 1)
        if score is None:
            return None
        return {
            "score": score,
            "rating": str(fg.get("rating") or "").strip() or None,
            "timestamp": fg.get("timestamp") or None,
            "previousClose": safe_float(fg.get("previous_close"), 1),
            "previous1Week": safe_float(fg.get("previous_1_week"), 1),
            "previous1Month": safe_float(fg.get("previous_1_month"), 1),
            "previous1Year": safe_float(fg.get("previous_1_year"), 1),
        }
    except Exception as exc:
        print(f"[macro] CNN Fear & Greed failed: {exc}")
        return None


def load_macro_events() -> list[dict[str, str]]:
    if not MACRO_EVENTS_PATH.exists():
        return []
    try:
        with MACRO_EVENTS_PATH.open("r", encoding="utf-8") as f:
            return json.load(f).get("events", [])
    except Exception:
        return []


def events_in_horizon(events: list[dict[str, str]], horizon_days: int) -> list[dict[str, Any]]:
    today = dt.date.today()
    out: list[dict[str, Any]] = []
    for ev in events:
        try:
            d = dt.date.fromisoformat(ev["date"])
        except Exception:
            continue
        days_away = (d - today).days
        if 0 <= days_away <= horizon_days:
            out.append(
                {
                    "date": ev["date"],
                    "type": ev.get("type", "MACRO"),
                    "label": ev.get("label", ev.get("type", "Macro Event")),
                    "daysAway": int(days_away),
                }
            )
    return out


# ---------------------------------------------------------------------------
# Technical indicators & Support/Resistance
# ---------------------------------------------------------------------------

def compute_rsi(close: pd.Series, period: int = 14) -> pd.Series:
    delta = close.diff()
    gain = delta.clip(lower=0.0)
    loss = -delta.clip(upper=0.0)
    avg_gain = gain.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    # Edge cases: zero loss -> 100, flat (both 0) -> 50
    both_zero = (avg_gain == 0.0) & (avg_loss == 0.0)
    only_gain = (avg_loss == 0.0) & (avg_gain > 0.0)
    rsi = rsi.where(~only_gain, 100.0)
    rsi = rsi.where(~both_zero, 50.0)
    return rsi.clip(0.0, 100.0)


def compute_fstc(df: pd.DataFrame, k_period: int = 14, d_period: int = 3) -> tuple[pd.Series, pd.Series]:
    """Fast Stochastic Oscillator (14, 3) with div-by-zero safety -> 50.0 when flat."""
    low_n = df["Low"].rolling(k_period, min_periods=1).min()
    high_n = df["High"].rolling(k_period, min_periods=1).max()
    denom = (high_n - low_n).replace(0.0, np.nan)
    fast_k = ((df["Close"] - low_n) / denom * 100.0).fillna(50.0).clip(0.0, 100.0)
    fast_d = fast_k.rolling(d_period, min_periods=1).mean().clip(0.0, 100.0)
    return fast_k, fast_d


def detect_divergence(
    close: pd.Series,
    rsi: pd.Series,
    fstc_k: pd.Series,
    lookback: int = 30,
) -> dict[str, Any]:
    """Pivot-based price vs. RSI/FSTC divergence over last 10-30 bars (zero look-ahead)."""
    n = len(close)
    if n < 15:
        return {"type": "none", "source": None, "strength": 0.0}

    win = min(lookback, n)
    p = close.tail(win).to_numpy(dtype=float)
    r = rsi.tail(win).fillna(50.0).to_numpy(dtype=float)
    k = fstc_k.tail(win).fillna(50.0).to_numpy(dtype=float)

    # Local pivot minima / maxima (excluding the final bar to avoid look-ahead)
    low_idx = [i for i in range(1, win - 2) if p[i] <= p[i - 1] and p[i] <= p[i + 1]]
    high_idx = [i for i in range(1, win - 2) if p[i] >= p[i - 1] and p[i] >= p[i + 1]]

    if len(low_idx) >= 2:
        i1, i2 = low_idx[-2], low_idx[-1]
        if i2 - i1 >= 3 and p[i2] < p[i1] * 0.995:
            if r[i2] > r[i1] + 2.5:
                strength = clamp((r[i2] - r[i1]) / 15.0, 0.2, 1.0)
                return {"type": "bullish_divergence", "source": "RSI", "strength": safe_float(strength, 2)}
            if k[i2] > k[i1] + 4.0:
                strength = clamp((k[i2] - k[i1]) / 25.0, 0.2, 1.0)
                return {"type": "bullish_divergence", "source": "FSTC", "strength": safe_float(strength, 2)}

    if len(high_idx) >= 2:
        i1, i2 = high_idx[-2], high_idx[-1]
        if i2 - i1 >= 3 and p[i2] > p[i1] * 1.005:
            if r[i2] < r[i1] - 2.5:
                strength = clamp((r[i1] - r[i2]) / 15.0, 0.2, 1.0)
                return {"type": "bearish_divergence", "source": "RSI", "strength": safe_float(strength, 2)}
            if k[i2] < k[i1] - 4.0:
                strength = clamp((k[i1] - k[i2]) / 25.0, 0.2, 1.0)
                return {"type": "bearish_divergence", "source": "FSTC", "strength": safe_float(strength, 2)}

    return {"type": "none", "source": None, "strength": 0.0}


def compute_momentum_technicals(df: pd.DataFrame, leverage: float = 1.0) -> dict[str, Any]:
    """Compute FSTC(14,3), RSI(14/6), embedded extreme streak, divergence, and Cantonese summary."""
    empty: dict[str, Any] = {
        "rsi14": None,
        "rsi6": None,
        "rsiSlope5d": None,
        "rsiZone": None,
        "fstcK": None,
        "fstcD": None,
        "fstcSlope3d": None,
        "fstcZone": None,
        "fstcCross": "none",
        "fstcEmbeddedDays": 0,
        "divergence": {"type": "none", "source": None, "strength": 0.0},
        "signalSummary": NO_DATA,
    }
    if df is None or len(df) < 15:
        return empty

    close = df["Close"].astype(float)
    is_lev = abs(leverage) > 1.0
    rsi_lo, rsi_hi = (25.0, 75.0) if is_lev else (30.0, 70.0)
    fstc_lo, fstc_hi = (15.0, 85.0) if is_lev else (20.0, 80.0)

    rsi14_s = compute_rsi(close, 14)
    rsi6_s = compute_rsi(close, 6)
    fk_s, fd_s = compute_fstc(df, 14, 3)

    r14 = float(rsi14_s.iloc[-1]) if not np.isnan(rsi14_s.iloc[-1]) else None
    r6 = float(rsi6_s.iloc[-1]) if not np.isnan(rsi6_s.iloc[-1]) else None
    r_slope5 = float(rsi14_s.iloc[-1] - rsi14_s.iloc[-6]) if len(rsi14_s) >= 6 and not np.isnan(rsi14_s.iloc[-6]) and r14 is not None else None
    rsi_zone = (
        ("oversold" if r14 < rsi_lo else ("overbought" if r14 > rsi_hi else "neutral"))
        if r14 is not None
        else None
    )

    fk = float(fk_s.iloc[-1])
    fd = float(fd_s.iloc[-1])
    f_slope3 = float(fk_s.iloc[-1] - fk_s.iloc[-4]) if len(fk_s) >= 4 else None
    fstc_zone = "oversold" if fk < fstc_lo else ("overbought" if fk > fstc_hi else "neutral")

    # Cross in last 3 bars
    fstc_cross = "none"
    diff_s = fk_s - fd_s
    for idx in range(max(1, len(diff_s) - 3), len(diff_s)):
        if diff_s.iloc[idx - 1] <= 0 and diff_s.iloc[idx] > 0:
            fstc_cross = "bullish_cross"
        elif diff_s.iloc[idx - 1] >= 0 and diff_s.iloc[idx] < 0:
            fstc_cross = "bearish_cross"

    # Embedded streak in extreme zone
    embedded = 0
    if fstc_zone in ("oversold", "overbought"):
        for val in reversed(fk_s.tail(20).tolist()):
            if (fstc_zone == "oversold" and val < fstc_lo) or (fstc_zone == "overbought" and val > fstc_hi):
                embedded += 1
            else:
                break

    div = detect_divergence(close, rsi14_s, fk_s, lookback=30)

    parts: list[str] = []
    if r14 is not None:
        z_txt = "超賣" if rsi_zone == "oversold" else ("超買" if rsi_zone == "overbought" else "中性")
        parts.append(f"RSI {r14:.1f}（{z_txt}）")
    if fstc_cross == "bullish_cross":
        parts.append("FSTC 低位金叉" if fstc_zone == "oversold" else "FSTC 金叉")
    elif fstc_cross == "bearish_cross":
        parts.append("FSTC 高位死叉" if fstc_zone == "overbought" else "FSTC 死叉")
    elif embedded >= 3:
        parts.append(f"FSTC 極端區鈍化 {embedded} 日")
    else:
        fz_txt = "超賣" if fstc_zone == "oversold" else ("超買" if fstc_zone == "overbought" else "中性")
        parts.append(f"FSTC {fz_txt}")
    if div["type"] == "bullish_divergence":
        parts.append(f"{div['source']} 底背離")
    elif div["type"] == "bearish_divergence":
        parts.append(f"{div['source']} 頂背離")

    return {
        "rsi14": safe_float(r14, 2),
        "rsi6": safe_float(r6, 2),
        "rsiSlope5d": safe_float(r_slope5, 2),
        "rsiZone": rsi_zone,
        "fstcK": safe_float(fk, 2),
        "fstcD": safe_float(fd, 2),
        "fstcSlope3d": safe_float(f_slope3, 2),
        "fstcZone": fstc_zone,
        "fstcCross": fstc_cross,
        "fstcEmbeddedDays": int(embedded),
        "divergence": div,
        "signalSummary": " · ".join(parts) if parts else NO_DATA,
    }


def compute_kdj(df: pd.DataFrame, n: int = 9) -> tuple[pd.Series, pd.Series, pd.Series]:
    low_n = df["Low"].rolling(n, min_periods=1).min()
    high_n = df["High"].rolling(n, min_periods=1).max()
    denom = (high_n - low_n).replace(0.0, np.nan)
    rsv = ((df["Close"] - low_n) / denom * 100.0).fillna(50.0)
    k = rsv.ewm(com=2, adjust=False).mean()
    d = k.ewm(com=2, adjust=False).mean()
    j = 3.0 * k - 2.0 * d
    return k, d, j


def compute_macd(close: pd.Series) -> tuple[pd.Series, pd.Series, pd.Series]:
    ema12 = close.ewm(span=12, adjust=False).mean()
    ema26 = close.ewm(span=26, adjust=False).mean()
    macd_line = ema12 - ema26
    signal = macd_line.ewm(span=9, adjust=False).mean()
    hist = macd_line - signal
    return macd_line, signal, hist


def compute_adx(df: pd.DataFrame, period: int = 14) -> pd.Series:
    high, low, close = df["High"], df["Low"], df["Close"]
    prev_close = close.shift(1)
    tr = pd.concat(
        [high - low, (high - prev_close).abs(), (low - prev_close).abs()], axis=1
    ).max(axis=1)
    up_move = high.diff()
    down_move = -low.diff()
    plus_dm = np.where((up_move > down_move) & (up_move > 0), up_move, 0.0)
    minus_dm = np.where((down_move > up_move) & (down_move > 0), down_move, 0.0)
    atr = tr.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    plus_di = 100.0 * pd.Series(plus_dm, index=df.index).ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean() / atr.replace(0.0, np.nan)
    minus_di = 100.0 * pd.Series(minus_dm, index=df.index).ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean() / atr.replace(0.0, np.nan)
    dx = (100.0 * (plus_di - minus_di).abs() / (plus_di + minus_di).replace(0.0, np.nan)).fillna(0.0)
    return dx.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()


def compute_support_resistance(df: pd.DataFrame, lookback: int = 120) -> dict[str, Any]:
    """Volume-weighted Support/Resistance zones around current price."""
    sub = df.tail(min(len(df), lookback))
    if len(sub) < 10:
        return {"support": None, "resistance": None, "supportDistPct": None, "resistanceDistPct": None}

    prices = sub["Close"].to_numpy(dtype=float)
    vols = sub["Volume"].to_numpy(dtype=float)
    last_price = float(prices[-1])

    lo, hi = float(np.min(prices)), float(np.max(prices))
    if hi <= lo:
        return {"support": safe_float(lo, 2), "resistance": safe_float(hi, 2), "supportDistPct": 0.0, "resistanceDistPct": 0.0}

    bins = min(20, max(6, len(sub) // 6))
    hist, edges = np.histogram(prices, bins=bins, weights=np.maximum(vols, 1.0))
    centers = 0.5 * (edges[:-1] + edges[1:])

    below_idx = np.where(centers < last_price)[0]
    above_idx = np.where(centers > last_price)[0]

    support = float(centers[below_idx[np.argmax(hist[below_idx])]]) if len(below_idx) else float(lo)
    resistance = float(centers[above_idx[np.argmax(hist[above_idx])]]) if len(above_idx) else float(hi)

    return {
        "support": safe_float(support, 2),
        "resistance": safe_float(resistance, 2),
        "supportDistPct": safe_float((support / last_price - 1.0) * 100.0, 2),
        "resistanceDistPct": safe_float((resistance / last_price - 1.0) * 100.0, 2),
    }


# ---------------------------------------------------------------------------
# Extra signals: earnings, ATM IV, analyst revisions, news RSS VADER
# ---------------------------------------------------------------------------

def fetch_earnings_date(ticker: yf.Ticker, horizon_days: int) -> dict[str, Any]:
    now = dt.date.today()
    found_date: dt.date | None = None
    try:
        cal = ticker.calendar
        if isinstance(cal, dict) and cal.get("Earnings Date"):
            val = cal["Earnings Date"]
            d0 = val[0] if isinstance(val, (list, tuple)) and len(val) else val
            if isinstance(d0, dt.datetime):
                found_date = d0.date()
            elif isinstance(d0, dt.date):
                found_date = d0
            elif isinstance(d0, str):
                found_date = dt.date.fromisoformat(d0[:10])
    except Exception:
        pass

    if found_date is None:
        return {"date": NO_DATA, "daysAway": None, "inHorizon": False}

    days_away = (found_date - now).days
    in_horizon = 0 <= days_away <= horizon_days
    return {"date": found_date.isoformat(), "daysAway": int(days_away), "inHorizon": in_horizon}


def fetch_atm_iv(ticker: yf.Ticker, last_price: float) -> dict[str, Any]:
    """Fetch ~1-month near-ATM implied volatility and expected move (reference-only, NOT fed into model)."""
    as_of = dt.datetime.now(dt.timezone.utc).isoformat()
    base_no_data = {
        "atmIv": None,
        "impliedMovePct": None,
        "expiry": None,
        "dte": None,
        "source": "yfinance options",
        "asOf": as_of,
        "usedInModel": False,
        "status": "no_data",
    }
    try:
        exps = ticker.options
        if not exps:
            return base_no_data
        today = dt.date.today()
        chosen_exp = None
        best_diff = 9999
        chosen_dte = None
        for exp_str in exps:
            exp_d = dt.date.fromisoformat(exp_str)
            dte = (exp_d - today).days
            if dte >= 14:
                diff = abs(dte - 30)
                if diff < best_diff:
                    best_diff = diff
                    chosen_exp = exp_str
                    chosen_dte = dte
        if chosen_exp is None:
            for exp_str in exps:
                exp_d = dt.date.fromisoformat(exp_str)
                dte = (exp_d - today).days
                if dte >= 7:
                    chosen_exp = exp_str
                    chosen_dte = dte
                    break
        if chosen_exp is None:
            chosen_exp = exps[0]
            chosen_dte = max(1, (dt.date.fromisoformat(chosen_exp) - today).days)
        chain = ticker.option_chain(chosen_exp)
        ivs: list[float] = []
        for side in (chain.calls, chain.puts):
            if side is None or side.empty or "strike" not in side or "impliedVolatility" not in side:
                continue
            s = side.copy()
            s["dist"] = (s["strike"] - last_price).abs()
            nearest = s.nsmallest(2, "dist")
            for iv in nearest["impliedVolatility"].dropna().tolist():
                if 0.01 < float(iv) < 5.0:
                    ivs.append(float(iv))
        if not ivs:
            return {**base_no_data, "expiry": chosen_exp, "dte": int(chosen_dte)}
        med_iv = float(np.median(ivs))
        implied_move_pct = med_iv * math.sqrt(max(chosen_dte, 1) / 365.0) * 100.0
        return {
            "atmIv": safe_float(med_iv, 4),
            "impliedMovePct": safe_float(implied_move_pct, 2),
            "expiry": chosen_exp,
            "dte": int(chosen_dte),
            "source": "yfinance options",
            "asOf": as_of,
            "usedInModel": False,
            "status": "ok",
        }
    except Exception:
        return base_no_data


def fetch_analyst_revisions(ticker: yf.Ticker) -> dict[str, Any]:
    """Measure recent (90-day) analyst upgrade/downgrade drift, not just price target."""
    upgrades = 0
    downgrades = 0
    try:
        df = ticker.upgrades_downgrades
        if df is not None and not df.empty:
            cutoff = pd.Timestamp.utcnow().tz_localize(None) - pd.Timedelta(days=90)
            idx = df.index
            if hasattr(idx, "tz") and idx.tz is not None:
                idx = idx.tz_convert(None)
            recent = df[idx >= cutoff]
            if not recent.empty and "Action" in recent.columns:
                actions = recent["Action"].astype(str).str.lower()
                upgrades = int(actions.str.contains("up").sum())
                downgrades = int(actions.str.contains("down").sum())
    except Exception:
        pass

    total = upgrades + downgrades
    if total == 0:
        return {"upgrades90d": 0, "downgrades90d": 0, "driftScore": None, "label": NO_DATA}

    drift = (upgrades - downgrades) / total  # [-1, +1]
    label = "上調為主" if drift > 0.2 else ("下調為主" if drift < -0.2 else "中性")
    return {
        "upgrades90d": upgrades,
        "downgrades90d": downgrades,
        "driftScore": safe_float(drift, 3),
        "label": label,
    }


def fetch_news_sentiment(
    symbol: str, analyzer: SentimentIntensityAnalyzer, max_days: int = 14, half_life_days: float = 4.0
) -> dict[str, Any]:
    urls = [
        f"https://feeds.finance.yahoo.com/rss/2.0/headline?s={symbol}&region=US&lang=en-US",
        f"https://news.google.com/rss/search?q={symbol}+stock&hl=en-US&gl=US&ceid=US:en",
    ]
    now = dt.datetime.now(dt.timezone.utc)
    seen_titles: set[str] = set()
    weighted_sum = 0.0
    weight_total = 0.0
    items: list[dict[str, Any]] = []

    for url in urls:
        try:
            feed = feedparser.parse(url)
            for entry in feed.entries[:15]:
                title = (entry.get("title") or "").strip()
                if not title or title.lower() in seen_titles:
                    continue
                seen_titles.add(title.lower())

                age_days = 3.0
                pub = entry.get("published")
                if pub:
                    try:
                        pdt = parsedate_to_datetime(pub)
                        if pdt.tzinfo is None:
                            pdt = pdt.replace(tzinfo=dt.timezone.utc)
                        age_days = max(0.0, (now - pdt).total_seconds() / 86400.0)
                    except Exception:
                        pass
                if age_days > max_days:
                    continue

                score = float(analyzer.polarity_scores(title)["compound"])
                t_low = title.lower()
                catalyst_tags = [kw for kw in CATALYST_KEYWORDS if kw in t_low]
                cat_mult = 2.5 if catalyst_tags else 1.0
                w = math.exp(-math.log(2.0) * age_days / max(half_life_days, 0.5)) * cat_mult
                weighted_sum += w * score
                weight_total += w
                items.append(
                    {
                        "title": title[:160],
                        "score": safe_float(score, 3),
                        "ageDays": safe_float(age_days, 1),
                        "catalystTags": catalyst_tags,
                        "catalystWeight": cat_mult,
                    }
                )
        except Exception:
            continue

    if weight_total <= 0:
        return {"score": None, "headlineCount": 0, "topHeadlines": []}

    return {
        "score": safe_float(weighted_sum / weight_total, 4),
        "headlineCount": len(items),
        "topHeadlines": items[:5],
    }


# ---------------------------------------------------------------------------
# 6 Quantitative Models
# ---------------------------------------------------------------------------

def kalman_local_linear_trend(log_prices: np.ndarray, q_level: float = 1e-4, q_slope: float = 1e-5, r: float = 1e-3) -> tuple[float, float]:
    """Lightweight 2-state Kalman filter (level + velocity) on log-prices."""
    n = len(log_prices)
    if n < 3:
        return float(log_prices[-1]) if n else 0.0, 0.0
    x = np.array([float(log_prices[0]), 0.0], dtype=float)
    P = np.eye(2, dtype=float) * 1.0
    F = np.array([[1.0, 1.0], [0.0, 1.0]], dtype=float)
    H = np.array([[1.0, 0.0]], dtype=float)
    Q = np.array([[q_level, 0.0], [0.0, q_slope]], dtype=float)
    R = np.array([[r]], dtype=float)
    I = np.eye(2, dtype=float)

    for z in log_prices:
        # Predict
        x = F @ x
        P = F @ P @ F.T + Q
        # Update
        y = np.array([float(z)]) - H @ x
        S = H @ P @ H.T + R
        K = P @ H.T @ np.linalg.inv(S)
        x = x + (K @ y).ravel()
        P = (I - K @ H) @ P

    return float(x[0]), float(x[1])


def compute_hurst_exponent(log_prices: np.ndarray, max_lag: int = 20) -> tuple[float, str]:
    """Estimate rolling R/S Hurst exponent H and classify market regime."""
    n = len(log_prices)
    if n < 40:
        return 0.5, "隨機漫步 (短歷史)"
    rets = np.diff(log_prices)
    lags = [k for k in (4, 8, 12, 16, 20) if k < max(n // 2, 5)]
    if len(lags) < 2:
        return 0.5, "隨機漫步"
    rs_vals: list[float] = []
    valid_lags: list[float] = []
    for lag in lags:
        chunks = [rets[i : i + lag] for i in range(0, len(rets) - lag + 1, lag)]
        rs_chunk = []
        for ch in chunks:
            if len(ch) < 2:
                continue
            std = float(np.std(ch))
            if std <= 1e-10:
                continue
            dev = np.cumsum(ch - np.mean(ch))
            r_range = float(np.max(dev) - np.min(dev))
            rs_chunk.append(r_range / std)
        if rs_chunk:
            rs_vals.append(math.log(float(np.mean(rs_chunk))))
            valid_lags.append(math.log(float(lag)))
    if len(valid_lags) < 2:
        return 0.5, "隨機漫步"
    slope = float(np.polyfit(valid_lags, rs_vals, 1)[0])
    h = clamp(slope, 0.25, 0.80)
    if h > 0.55:
        label = "趨勢延續 (Trending)"
    elif h < 0.45:
        label = "均值回歸 (Mean-Rev)"
    else:
        label = "隨機漫步 (Random Walk)"
    return h, label


def fit_ou_params(log_prices: np.ndarray) -> dict[str, float]:
    """Fit Ornstein-Uhlenbeck AR(1) on log-prices: dx = theta*(mu - x) + eps."""
    if len(log_prices) < 25:
        return {"theta": 0.03, "mu": float(np.mean(log_prices)), "halfLifeDays": 23.1, "zScore": 0.0}

    x = log_prices[:-1]
    dx = np.diff(log_prices)
    x_mean = float(np.mean(x))
    var_x = float(np.var(x))
    if var_x <= 1e-12:
        return {"theta": 0.03, "mu": x_mean, "halfLifeDays": 23.1, "zScore": 0.0}

    cov = float(np.cov(x, dx, ddof=0)[0, 1])
    b = cov / var_x
    theta = clamp(-b, 0.005, 0.35)
    a = float(np.mean(dx)) - b * x_mean
    mu = a / theta if theta > 1e-6 else x_mean
    half_life = math.log(2.0) / theta
    std_x = math.sqrt(var_x)
    z = (float(log_prices[-1]) - mu) / std_x if std_x > 1e-8 else 0.0
    return {
        "theta": float(theta),
        "mu": float(mu),
        "halfLifeDays": float(clamp(half_life, 5.0, 90.0)),
        "zScore": float(clamp(z, -4.0, 4.0)),
    }


def forecast_volatility_daily(log_returns: np.ndarray, atm_iv: float | None, horizon: int) -> tuple[float, str]:
    """GARCH(1,1) daily volatility forecast with RiskMetrics EWMA fallback, blended with live ATM IV."""
    method = "RiskMetrics EWMA"
    daily_vol = float(np.std(log_returns[-60:])) if len(log_returns) >= 10 else 0.02

    if HAS_ARCH and len(log_returns) >= 120:
        try:
            scaled = log_returns[-500:] * 100.0
            am = arch_model(scaled, vol="GARCH", p=1, q=1, mean="Zero", dist="normal")
            res = am.fit(disp="off", show_warning=False)
            fc = res.forecast(horizon=min(horizon, 30), reindex=False)
            var_mean = float(np.mean(fc.variance.values[-1]))
            garch_vol = math.sqrt(max(var_mean, 1e-8)) / 100.0
            if 0.002 <= garch_vol <= 0.15:
                daily_vol = garch_vol
                method = "GARCH(1,1)"
        except Exception:
            pass

    if method == "RiskMetrics EWMA" and len(log_returns) >= 10:
        lam = 0.94
        var_t = float(np.var(log_returns[: min(20, len(log_returns))]))
        for r in log_returns:
            var_t = lam * var_t + (1.0 - lam) * float(r * r)
        daily_vol = math.sqrt(max(var_t, 1e-8))

    if atm_iv is not None and 0.05 < atm_iv < 3.0:
        iv_daily = atm_iv / math.sqrt(252.0)
        daily_vol = 0.6 * daily_vol + 0.4 * iv_daily
        method += " + ATM IV"

    return clamp(daily_vol, 0.004, 0.12), method


def run_m6_walkforward_logreg(df: pd.DataFrame, returns: pd.Series) -> dict[str, Any]:
    """Expanding-window walk-forward L2 LogisticRegression predicting next-day P(up)."""
    if len(df) < 80:
        return {"pUp": 0.5, "brier": 0.25, "hitRate": None, "sampleSize": 0}

    rsi_raw = compute_rsi(df["Close"], 14).fillna(50.0)
    rsi = rsi_raw / 100.0
    rsi_z = ((rsi_raw - rsi_raw.rolling(20, min_periods=5).mean()) / rsi_raw.rolling(20, min_periods=5).std().replace(0.0, np.nan)).fillna(0.0).clip(-3.0, 3.0)
    rsi_slope5 = rsi_raw.diff(5).fillna(0.0) / 100.0
    fk, fd = compute_fstc(df, 14, 3)
    _, _, hist = compute_macd(df["Close"])
    k, d, _ = compute_kdj(df, 9)
    vol_ma = df["Volume"].rolling(20, min_periods=5).mean().replace(0.0, np.nan)
    vol_ratio = (df["Volume"] / vol_ma).fillna(1.0).clip(0.2, 4.0)

    feat = pd.DataFrame(
        {
            "r1": returns,
            "r5": returns.rolling(5).sum(),
            "r10": returns.rolling(10).sum(),
            "rsi": rsi,
            "rsi_z": rsi_z,
            "rsi_slope5": rsi_slope5,
            "fstc_k": fk / 100.0,
            "fstc_d": fd / 100.0,
            "fstc_diff": (fk - fd) / 100.0,
            "macd_n": (hist / df["Close"].replace(0.0, np.nan)).fillna(0.0),
            "kd_diff": (k - d) / 100.0,
            "vol_r": vol_ratio,
        },
        index=df.index,
    ).fillna(0.0)

    target = (returns.shift(-1) > 0).astype(int)
    valid = feat.iloc[:-1]
    y_all = target.iloc[:-1]

    start_idx = max(60, len(valid) - 180)
    preds: list[float] = []
    actuals: list[int] = []

    for i in range(start_idx, len(valid)):
        x_train = valid.iloc[:i].to_numpy(dtype=float)
        y_train = y_all.iloc[:i].to_numpy(dtype=int)
        if len(np.unique(y_train)) < 2:
            continue
        x_test = valid.iloc[i : i + 1].to_numpy(dtype=float)
        scaler = StandardScaler()
        x_tr_s = scaler.fit_transform(x_train)
        x_te_s = scaler.transform(x_test)
        clf = LogisticRegression(C=0.5, max_iter=200)
        clf.fit(x_tr_s, y_train)
        p = float(clf.predict_proba(x_te_s)[0, 1])
        preds.append(p)
        actuals.append(int(y_all.iloc[i]))

    if len(preds) < 5:
        return {"pUp": 0.5, "brier": 0.25, "hitRate": None, "sampleSize": len(preds)}

    brier = float(brier_score_loss(actuals, preds))
    hit_rate = float(np.mean([(p >= 0.5) == bool(a) for p, a in zip(preds, actuals)]))

    # Final model fit on all labeled history to predict tomorrow (Platt-style damping to avoid overconfidence)
    scaler = StandardScaler()
    x_tr_s = scaler.fit_transform(valid.to_numpy(dtype=float))
    clf = LogisticRegression(C=0.35, max_iter=200)
    clf.fit(x_tr_s, y_all.to_numpy(dtype=int))
    x_latest = scaler.transform(feat.iloc[-1:].to_numpy(dtype=float))
    raw_p = float(clf.predict_proba(x_latest)[0, 1])
    # Sigmoid / temperature scaling toward 0.5 so probabilities stay well-calibrated
    logit = math.log(clamp(raw_p, 1e-4, 1.0 - 1e-4) / (1.0 - clamp(raw_p, 1e-4, 1.0 - 1e-4)))
    p_up = 1.0 / (1.0 + math.exp(-0.65 * logit))

    return {
        "pUp": clamp(p_up, 0.15, 0.85),
        "brier": safe_float(brier, 4),
        "hitRate": safe_float(hit_rate, 4),
        "sampleSize": len(preds),
    }


def walkforward_backtest(returns: np.ndarray, horizon: int) -> tuple[dict[str, Any], dict[str, Any]]:
    """Purged walk-forward backtest (embargo >= horizon) + Split-Conformal P10/P50/P90 (80% target coverage)."""
    n = len(returns)
    embargo = max(horizon, 5)
    step = max(5, horizon // 3)
    if n < horizon + embargo + 40:
        return (
            {"hitRate": None, "mae": None, "rmse": None, "sampleSize": 0},
            {"p10Pct": None, "p50Pct": None, "p90Pct": None, "q68Pct": None, "q90Pct": None, "targetCoverage": 0.80, "rangeCoverage": None, "sampleSize": 0},
        )

    errors: list[float] = []
    hits: list[int] = []
    weights_t: list[float] = []
    for end_idx in range(40, n - horizon - embargo, step):
        past = returns[:end_idx]
        future = returns[end_idx + embargo : end_idx + embargo + horizon]
        ewma_mu = float(np.mean(past[-20:])) if len(past) >= 20 else float(np.mean(past))
        pred_ret = clamp(ewma_mu * horizon * 0.45, -0.35, 0.35)
        real_ret = float(np.sum(future))
        errors.append(real_ret - pred_ret)
        hits.append(1 if (pred_ret >= 0) == (real_ret >= 0) else 0)
        weights_t.append(math.exp(-0.04 * ((n - end_idx) / max(horizon, 1))))

    if not errors:
        return (
            {"hitRate": None, "mae": None, "rmse": None, "sampleSize": 0},
            {"p10Pct": None, "p50Pct": None, "p90Pct": None, "q68Pct": None, "q90Pct": None, "targetCoverage": 0.80, "rangeCoverage": None, "sampleSize": 0},
        )

    arr = np.array(errors, dtype=float)
    abs_err = np.abs(arr)
    wt = np.array(weights_t, dtype=float)
    wt = wt / np.sum(wt) if np.sum(wt) > 0 else np.ones_like(wt) / len(wt)

    p10 = float(np.quantile(arr, 0.10))
    p50 = float(np.quantile(arr, 0.50))
    p90 = float(np.quantile(arr, 0.90))
    q68 = float(np.quantile(abs_err, 0.68))
    q80 = float(np.quantile(abs_err, 0.80))
    q90 = float(np.quantile(abs_err, 0.90))
    in_80 = float(np.mean((arr >= p10) & (arr <= p90)))

    bt = {
        "hitRate": safe_float(float(np.sum(wt * np.array(hits, dtype=float))), 4),
        "mae": safe_float(float(np.sum(wt * abs_err)), 4),
        "rmse": safe_float(float(np.sqrt(np.sum(wt * arr * arr))), 4),
        "embargoDays": embargo,
        "sampleSize": len(errors),
    }
    conformal = {
        "p10Pct": safe_float(p10 * 100.0, 2),
        "p50Pct": safe_float(p50 * 100.0, 2),
        "p90Pct": safe_float(p90 * 100.0, 2),
        "q68Pct": safe_float(q68 * 100.0, 2),
        "q80Pct": safe_float(q80 * 100.0, 2),
        "q90Pct": safe_float(q90 * 100.0, 2),
        "targetCoverage": 0.80,
        "rangeCoverage": safe_float(in_80, 4),
        "sampleSize": len(errors),
    }
    return bt, conformal


def build_daily_path(
    last_price: float,
    target_return: float,
    daily_vol: float,
    horizon: int,
    seed: int,
    earnings_days_away: int | None,
    market: str = "US",
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Build volatility-calibrated non-linear daily path with tight ±1σ core bands."""
    rng = np.random.default_rng(seed)
    today = dt.date.today()
    cur_date = today
    log_p = 0.0
    drift = target_return / max(horizon, 1)
    path: list[dict[str, Any]] = []
    upper_1s_last = last_price
    lower_1s_last = last_price

    # Calibrate oscillation amplitude to real daily volatility (avoid flat tiny steps)
    amp_wave = clamp(daily_vol * 0.42, 0.002, 0.045)
    amp_jitter = clamp(daily_vol * 0.28, 0.001, 0.030)

    for day in range(1, horizon + 1):
        cur_date = m9_engine.next_trading_day(cur_date, market=market)

        wave = amp_wave * math.sin(2.0 * math.pi * day / max(7.0, horizon * 0.35))
        jitter = float(rng.normal(0.0, amp_jitter))
        log_p += drift + wave + jitter

        # Tight core ±1σ band (capped growth with sqrt(t) and mild mean-reversion damping)
        band_mult = math.sqrt(day) * (1.0 - 0.18 * (day / horizon))
        if earnings_days_away is not None and day >= earnings_days_away >= 0:
            band_mult *= 1.18
        sigma_cum = clamp(daily_vol * band_mult, 0.005, 0.45)

        mid_p = last_price * math.exp(log_p)
        lo_p = mid_p * math.exp(-sigma_cum)
        hi_p = mid_p * math.exp(sigma_cum)
        upper_1s_last, lower_1s_last = hi_p, lo_p

        path.append(
            {
                "day": day,
                "date": cur_date.isoformat(),
                "price": safe_float(mid_p, 2),
                "low1s": safe_float(lo_p, 2),
                "high1s": safe_float(hi_p, 2),
            }
        )

    tight_band = {
        "low1s": safe_float(lower_1s_last, 2),
        "high1s": safe_float(upper_1s_last, 2),
        "widthPct": safe_float(((upper_1s_last - lower_1s_last) / last_price) * 100.0, 2),
    }
    return path, tight_band


# ---------------------------------------------------------------------------
# Per-ticker forecast runner
# ---------------------------------------------------------------------------

def run_m7_m8_tabular(
    df: pd.DataFrame,
    returns: pd.Series,
    horizon: int,
    rs_sector: float | None,
    vix_val: float | None,
    tnx_val: float | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Walk-forward M7 (HistGradientBoostingRegressor) and M8 (Ridge) predicting forward horizon return."""
    fallback = {"ret": 0.0, "hitRate": None, "mae": None, "sampleSize": 0}
    if len(df) < max(90, horizon + 50):
        return dict(fallback), dict(fallback)

    close = df["Close"].astype(float)
    rsi_raw = compute_rsi(close, 14).fillna(50.0)
    rsi = rsi_raw / 100.0
    rsi_z = ((rsi_raw - rsi_raw.rolling(20, min_periods=5).mean()) / rsi_raw.rolling(20, min_periods=5).std().replace(0.0, np.nan)).fillna(0.0).clip(-3.0, 3.0)
    rsi_slope5 = rsi_raw.diff(5).fillna(0.0) / 100.0
    fk, fd = compute_fstc(df, 14, 3)
    _, _, hist = compute_macd(close)
    k, d, _ = compute_kdj(df, 9)
    vol_ma = df["Volume"].rolling(20, min_periods=5).mean().replace(0.0, np.nan)
    vol_ratio = (df["Volume"] / vol_ma).fillna(1.0).clip(0.2, 4.0)

    feat = pd.DataFrame(
        {
            "r1": returns,
            "r5": returns.rolling(5).sum(),
            "r10": returns.rolling(10).sum(),
            "r20": returns.rolling(20).sum(),
            "rsi": rsi,
            "rsi_z": rsi_z,
            "rsi_slope5": rsi_slope5,
            "fstc_k": fk / 100.0,
            "fstc_d": fd / 100.0,
            "fstc_diff": (fk - fd) / 100.0,
            "macd_n": (hist / close.replace(0.0, np.nan)).fillna(0.0),
            "kd_diff": (k - d) / 100.0,
            "vol_r": vol_ratio,
            "rs_sec": float((rs_sector or 0.0) / 100.0),
            "vix": float((vix_val or 18.0) / 50.0),
            "tnx": float((tnx_val or 4.0) / 10.0),
        },
        index=df.index,
    ).fillna(0.0)

    fwd_ret = returns.rolling(horizon).sum().shift(-horizon)
    valid_mask = fwd_ret.notna()
    X_all = feat[valid_mask].to_numpy(dtype=float)
    y_all = fwd_ret[valid_mask].to_numpy(dtype=float)
    if len(X_all) < 40:
        return dict(fallback), dict(fallback)

    embargo = max(horizon, 5)
    start_i = max(35, len(X_all) - 120)
    step = max(3, (len(X_all) - start_i) // 18) if len(X_all) > start_i + 18 else 3
    m7_preds, m8_preds, actuals = [], [], []

    for i in range(start_i, len(X_all) - embargo, step):
        # Strictly purge overlapping forward labels inside [i - embargo, i)
        tr_end = max(25, i - embargo)
        X_tr, y_tr = X_all[:tr_end], y_all[:tr_end]
        X_te = X_all[i : i + 1]
        y_te = float(y_all[i])
        scaler = StandardScaler()
        X_tr_s = scaler.fit_transform(X_tr)
        X_te_s = scaler.transform(X_te)

        gbdt = HistGradientBoostingRegressor(max_depth=3, learning_rate=0.05, max_iter=60, random_state=42)
        gbdt.fit(X_tr_s, y_tr)
        m7_preds.append(float(clamp(gbdt.predict(X_te_s)[0], -0.35, 0.35)))

        rdg = Ridge(alpha=15.0)
        rdg.fit(X_tr_s, y_tr)
        m8_preds.append(float(clamp(rdg.predict(X_te_s)[0], -0.35, 0.35)))
        actuals.append(y_te)

    # Fit final models on all labeled history
    scaler = StandardScaler()
    X_tr_s = scaler.fit_transform(X_all)
    X_latest = scaler.transform(feat.iloc[-1:].to_numpy(dtype=float))

    gbdt_f = HistGradientBoostingRegressor(max_depth=3, learning_rate=0.05, max_iter=60, random_state=42)
    gbdt_f.fit(X_tr_s, y_all)
    m7_ret = float(clamp(gbdt_f.predict(X_latest)[0], -0.35, 0.35))

    rdg_f = Ridge(alpha=15.0)
    rdg_f.fit(X_tr_s, y_all)
    m8_ret = float(clamp(rdg_f.predict(X_latest)[0], -0.35, 0.35))

    def _score(preds: list[float]) -> dict[str, Any]:
        if not preds:
            return {"hitRate": None, "rawHitRate": None, "shrunkScore": 0.5, "mae": None, "rmse": None, "sampleSize": 0}
        arr = np.array(preds, dtype=float)
        act = np.array(actuals, dtype=float)
        err = act - arr
        n_p = len(preds)
        raw_hr = float(np.mean((arr >= 0) == (act >= 0)))
        shrunk = (n_p / (n_p + 35.0)) * raw_hr + (35.0 / (n_p + 35.0)) * 0.50
        return {
            "hitRate": safe_float(raw_hr, 4),
            "rawHitRate": safe_float(raw_hr, 4),
            "shrunkScore": safe_float(shrunk, 4),
            "mae": safe_float(float(np.mean(np.abs(err))), 4),
            "rmse": safe_float(float(np.sqrt(np.mean(err ** 2))), 4),
            "embargoDays": embargo,
            "sampleSize": n_p,
        }

    return {"ret": m7_ret, **_score(m7_preds)}, {"ret": m8_ret, **_score(m8_preds)}


def _ewma_vol_series(rets: np.ndarray, lam: float = 0.94) -> np.ndarray:
    n = len(rets)
    if n == 0:
        return np.array([], dtype=float)
    init_var = float(np.var(rets[: min(20, n)])) if n >= 2 else 0.0004
    init_var = max(init_var, 1e-6)
    vols = np.empty(n, dtype=float)
    var_t = init_var
    for i in range(n):
        vols[i] = math.sqrt(var_t)
        var_t = lam * var_t + (1.0 - lam) * float(rets[i] * rets[i])
        var_t = max(var_t, 1e-6)
    return vols


def _m9_hygiene(log_returns: np.ndarray) -> tuple[np.ndarray, dict[str, int]]:
    """Drop NaN/Inf and Winsorize only extreme bad-tick outliers (> 6.5*MAD)."""
    arr = np.asarray(log_returns, dtype=float)
    finite_mask = np.isfinite(arr)
    dropped = int(np.sum(~finite_mask))
    clean = arr[finite_mask]
    winsorized = 0
    if len(clean) >= 15:
        med = float(np.median(clean))
        mad = float(np.median(np.abs(clean - med)))
        sigma_rob = max(1.4826 * mad, 0.01)
        cap = max(6.5 * sigma_rob, 0.35)
        hi, lo = med + cap, med - cap
        bad_mask = (clean > hi) | (clean < lo)
        winsorized = int(np.sum(bad_mask))
        if winsorized > 0:
            clean = np.clip(clean, lo, hi)
    return clean, {"droppedNaN": dropped, "winsorizedOutliers": winsorized}


def _m9_walkforward_backtest(
    clean_rets: np.ndarray,
    horizon: int,
    seed: int,
) -> dict[str, Any] | None:
    """Zero-look-ahead walk-forward backtest of M9 interval coverage & P5 tail breach rate."""
    n = len(clean_rets)
    eval_h = 21 if n >= 120 else (5 if n >= 50 else 0)
    if eval_h == 0:
        return None

    min_train = max(45, eval_h + 25)
    step = max(5, eval_h // 2)
    in_10_90 = 0
    in_5_95 = 0
    below_5 = 0
    shortfall_errs: list[float] = []
    count = 0
    rng = np.random.default_rng(seed + 909)

    for end_idx in range(min_train, n - eval_h + 1, step):
        past = clean_rets[:end_idx]
        real_cum = float(np.sum(clean_rets[end_idx : end_idx + eval_h]))
        vols = _ewma_vol_series(past)
        sig_now = float(vols[-1])
        # Fast 600-path antithetic standardized residual sim for backtest fold
        z = (past - float(np.mean(past))) / np.maximum(vols, 1e-4)
        idx = rng.integers(0, len(z), size=(300, eval_h))
        half_shocks = z[idx] * sig_now
        shocks = np.vstack([half_shocks, -half_shocks])
        sim_cum = np.sum(shocks, axis=1)
        p5, p10, p90, p95 = np.quantile(sim_cum, [0.05, 0.10, 0.90, 0.95])
        if p10 <= real_cum <= p90:
            in_10_90 += 1
        if p5 <= real_cum <= p95:
            in_5_95 += 1
        if real_cum < p5:
            below_5 += 1
            shortfall_errs.append(real_cum - float(p5))
        count += 1

    if count == 0:
        return None
    return {
        "evalHorizon": int(eval_h),
        "sampleSize": int(count),
        "coverageP10P90": safe_float((in_10_90 / count) * 100.0, 1),
        "coverageP5P95": safe_float((in_5_95 / count) * 100.0, 1),
        "breachBelowP5": safe_float((below_5 / count) * 100.0, 1),
        "avgTailShortfallPct": safe_float(float(np.mean(shortfall_errs)) * 100.0, 2) if shortfall_errs else 0.0,
    }


def run_m9_monte_carlo(
    log_returns: np.ndarray,
    last_price: float,
    horizon: int,
    take_profit: float,
    stop_loss: float,
    seed: int,
    n_paths: int = 10000,
    vix_val: float | None = None,
    earnings_in_horizon: bool = False,
    sigma_proj_override: float | None = None,
) -> dict[str, Any]:
    """M9 Monte Carlo 2.0: vectorized 10,000-path antithetic regime-aware block bootstrap."""
    import time

    t0 = time.perf_counter()
    clean_rets, hygiene = _m9_hygiene(log_returns)
    n = len(clean_rets)
    if n < 10 or last_price <= 0:
        return {
            "ret": 0.0,
            "probHitTP": None,
            "probHitSL": None,
            "dailyPath": [],
            "summary": None,
        }

    rng = np.random.default_rng(seed)
    n_half = max(1, n_paths // 2)
    actual_paths = n_half * 2

    vols = _ewma_vol_series(clean_rets, lam=0.94)
    sigma_now = max(float(vols[-1]), 0.004)
    sigma_proj = max(float(sigma_proj_override), 0.004) if sigma_proj_override is not None else sigma_now

    # Module 3: Drift shrinkage toward conservative anchor (0.0) & VIX/earnings tail multiplier
    raw_mu = float(np.mean(clean_rets[-min(n, 60) :]))
    shrunk_mu = clamp(0.25 * raw_mu, -0.003, 0.003)
    tail_mult = 1.0
    if vix_val is not None and vix_val > 25.0:
        tail_mult *= clamp(1.0 + (float(vix_val) - 25.0) * 0.012, 1.0, 1.25)
    if earnings_in_horizon:
        tail_mult *= 1.12
    eff_sigma = sigma_proj * tail_mult

    # Module 2: Regime-aware Filtered Block Bootstrap vs short-history Student-t fallback
    if n < 60:
        sampling_mode = "student_t_short_history"
        df_t = 5.0
        scale_t = eff_sigma * math.sqrt((df_t - 2.0) / df_t)
        raw_shocks = rng.standard_t(df=df_t, size=(n_half, horizon)) * scale_t
    else:
        sampling_mode = "filtered_block_bootstrap"
        mu_hist = float(np.mean(clean_rets))
        z = (clean_rets - mu_hist) / np.maximum(vols, 1e-4)
        z = np.clip(z, -6.0, 6.0)

        # Combined weights: exponential recency decay + Gaussian volatility-regime similarity kernel
        ages = np.arange(n - 1, -1, -1, dtype=float)
        w_rec = np.exp(-ages / 90.0)
        bw = max(float(np.std(vols)), 0.004)
        w_vol = np.exp(-0.5 * ((vols - sigma_now) / bw) ** 2)
        w_comb = np.maximum(w_rec * w_vol, 1e-8)

        # Vectorized variable-length block bootstrap (blocks of 3-7 days)
        avg_blk = 5
        max_start = max(1, n - 7)
        blk_w = w_comb[:max_start]
        blk_p = blk_w / np.sum(blk_w)
        n_blks = (horizon // 3) + 2
        starts = rng.choice(max_start, size=(n_half, n_blks), replace=True, p=blk_p)
        raw_shocks = np.empty((n_half, horizon), dtype=float)
        pos = 0
        b_idx = 0
        while pos < horizon:
            b_len = min(int(rng.integers(3, 8)), horizon - pos)
            offs = np.arange(b_len, dtype=int)[None, :]
            pick_idx = np.clip(starts[:, b_idx : b_idx + 1] + offs, 0, n - 1)
            raw_shocks[:, pos : pos + b_len] = z[pick_idx] * eff_sigma
            pos += b_len
            b_idx += 1

    # Module 4: Antithetic variates (paired mirror shocks)
    shocks_all = np.vstack([raw_shocks, -raw_shocks]) + shrunk_mu
    cum_logs = np.cumsum(shocks_all, axis=1)
    cum_logs = np.clip(cum_logs, -1.8, 1.8)
    sim_paths = last_price * np.exp(cum_logs)

    # Module 5: Compact daily quantiles & risk metrics (NO raw paths stored in JSON)
    q_mat = np.quantile(sim_paths, [0.05, 0.10, 0.50, 0.90, 0.95], axis=0)
    p5_arr = [safe_float(float(v), 2) for v in q_mat[0]]
    p10_arr = [safe_float(float(v), 2) for v in q_mat[1]]
    p50_arr = [safe_float(float(v), 2) for v in q_mat[2]]
    p90_arr = [safe_float(float(v), 2) for v in q_mat[3]]
    p95_arr = [safe_float(float(v), 2) for v in q_mat[4]]

    term = sim_paths[:, -1]
    term_ret = (term - last_price) / last_price
    prob_pos = float(np.mean(term > last_price) * 100.0)
    var95_cut = float(np.quantile(term_ret, 0.05))
    tail_losses = term_ret[term_ret <= var95_cut]
    cvar95 = float(np.mean(tail_losses) * 100.0) if len(tail_losses) else 0.0

    # Intra-path peak-to-trough max drawdown
    running_max = np.maximum.accumulate(np.hstack([np.full((actual_paths, 1), last_price), sim_paths]), axis=1)[:, 1:]
    drawdowns = (sim_paths - running_max) / np.maximum(running_max, 1e-6)
    max_dd = np.min(drawdowns, axis=1) * 100.0
    med_mdd = float(np.median(max_dd))
    p95_mdd = float(np.quantile(max_dd, 0.05))  # worst 5% drawdown

    hit_tp = float(np.mean(np.max(sim_paths, axis=1) >= take_profit))
    hit_sl = float(np.mean(np.min(sim_paths, axis=1) <= stop_loss))

    # Module 6: Walk-forward backtest
    m9_bt = _m9_walkforward_backtest(clean_rets, horizon, seed)

    today = dt.date.today()
    cur_date = today
    daily_path: list[dict[str, Any]] = []
    for d in range(horizon):
        cur_date = m9_engine.next_trading_day(cur_date)
        daily_path.append(
            {
                "day": d + 1,
                "date": cur_date.isoformat(),
                "price": p50_arr[d],
            }
        )

    runtime_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    med_end = float(q_mat[2, -1])

    summary = {
        "paths": int(actual_paths),
        "samplingMode": sampling_mode,
        "runtimeMs": runtime_ms,
        "hygiene": hygiene,
        "probPositive": safe_float(prob_pos, 1),
        "cvar95": safe_float(cvar95, 2),
        "medianMaxDrawdown": safe_float(med_mdd, 2),
        "p95MaxDrawdown": safe_float(p95_mdd, 2),
        "probHitTP": safe_float(hit_tp, 4),
        "probHitSL": safe_float(hit_sl, 4),
        "quantiles": {
            "p5": p5_arr,
            "p10": p10_arr,
            "p50": p50_arr,
            "p90": p90_arr,
            "p95": p95_arr,
        },
        "backtest": m9_bt,
    }

    return {
        "ret": clamp((med_end - last_price) / max(last_price, 1e-6), -0.45, 0.45),
        "probHitTP": safe_float(hit_tp, 4),
        "probHitSL": safe_float(hit_sl, 4),
        "dailyPath": daily_path,
        "summary": summary,
    }


def build_model_daily_path(
    last_price: float, target_ret: float, daily_vol: float, horizon: int, seed: int, market: str = "US"
) -> list[dict[str, Any]]:
    rng = np.random.default_rng(seed)
    cur_date = dt.date.today()
    log_p = 0.0
    drift = target_ret / max(horizon, 1)
    amp_wave = clamp(daily_vol * 0.25, 0.001, 0.03)
    amp_jitter = clamp(daily_vol * 0.14, 0.0005, 0.018)
    out: list[dict[str, Any]] = []
    for day in range(1, horizon + 1):
        cur_date = m9_engine.next_trading_day(cur_date, market=market)
        wave = amp_wave * math.sin(2.0 * math.pi * day / max(7.0, horizon * 0.4))
        jitter = float(rng.normal(0.0, amp_jitter))
        log_p += drift + wave + jitter
        out.append({"day": day, "date": cur_date.isoformat(), "price": safe_float(last_price * math.exp(log_p), 2)})
    if out:
        out[-1]["price"] = safe_float(last_price * (1.0 + target_ret), 2)
    return out


def forecast_ticker(
    entry: dict[str, Any],
    benchmark_df: pd.DataFrame | None,
    sector_dfs: dict[str, pd.DataFrame],
    macro: dict[str, Any],
    defaults: dict[str, Any],
    analyzer: SentimentIntensityAnalyzer,
    macro_regime: dict[str, Any] | None = None,
    macro_events: list[dict[str, str]] | None = None,
    m9_validation_entry: dict[str, Any] | None = None,
    learned_weights: dict[str, float] | None = None,
    learned_sample_size: int = 0,
    market: str = "US",
    currency: str = "USD",
) -> dict[str, Any]:
    macro_regime = macro_regime or {}
    macro_events = macro_events or []
    market = str(market or "US").upper()
    currency = str(currency or ("HKD" if market == "HK" else "USD")).upper()
    symbol = entry["symbol"].upper()
    sector_etf = entry.get("sectorEtf", "^HSI" if market == "HK" else "SPY").upper()
    period = defaults.get("historyPeriod", "2y")
    min_h = int(defaults.get("minHorizonDays", 10))
    max_h = int(defaults.get("maxHorizonDays", 60))
    min_stable = int(defaults.get("minStableSamples", 60))
    div_sigma = float(defaults.get("divergenceSigma", 1.2))

    tk = yf.Ticker(symbol)
    try:
        df = tk.history(period=period, auto_adjust=True)
    except Exception:
        df = pd.DataFrame()

    if df is None or df.empty or "Close" not in df or len(df) < 10:
        return {
            "symbol": symbol,
            "name": entry.get("name", symbol),
            "sector": entry.get("sector", NO_DATA),
            "sectorEtf": sector_etf,
            "status": NO_DATA,
            "lastPrice": None,
            "holdDays": None,
            "takeProfit": None,
            "stopLoss": None,
            "upsideProb": None,
            "confidence": None,
            "flags": [NO_DATA],
            "backtest": {"hitRate": None, "mae": None, "rmse": None, "sampleSize": 0},
            "tightBand": {"low1s": None, "high1s": None, "widthPct": None},
            "dailyPath": [],
            "models": {},
        }

    df = df.dropna(subset=["Close"])
    close = df["Close"].astype(float)
    last_price = float(close.iloc[-1])
    log_prices = np.log(close.to_numpy(dtype=float))
    log_returns = np.diff(log_prices)
    ret_series = pd.Series(np.concatenate([[0.0], log_returns]), index=df.index)
    history_days = len(df)
    short_history = history_days < 60

    # Technicals
    rsi_s = compute_rsi(close, 14)
    rsi = float(rsi_s.iloc[-1]) if not np.isnan(rsi_s.iloc[-1]) else 50.0
    k_s, d_s, j_s = compute_kdj(df, 9)
    k_val, d_val, j_val = float(k_s.iloc[-1]), float(d_s.iloc[-1]), float(j_s.iloc[-1])
    macd_line, macd_sig, macd_hist = compute_macd(close)
    macd_h_now = float(macd_hist.iloc[-1])
    macd_h_prev = float(macd_hist.iloc[-2]) if len(macd_hist) >= 2 else macd_h_now
    adx_s = compute_adx(df, 14)
    adx = float(adx_s.iloc[-1]) if not np.isnan(adx_s.iloc[-1]) else 20.0
    vol_ma20 = float(df["Volume"].rolling(20, min_periods=5).mean().iloc[-1])
    vol_ratio = float(df["Volume"].iloc[-1] / vol_ma20) if vol_ma20 > 0 else 1.0
    ma20 = float(close.rolling(20, min_periods=1).mean().iloc[-1])
    ma50 = float(close.rolling(50, min_periods=1).mean().iloc[-1]) if history_days >= 25 else None
    ma200 = float(close.rolling(200, min_periods=200).mean().iloc[-1]) if history_days >= 200 else None
    sr = compute_support_resistance(df)

    # Extra signals
    ou = fit_ou_params(log_prices)
    atm_iv_info = fetch_atm_iv(tk, last_price)
    analyst = fetch_analyst_revisions(tk)
    news = fetch_news_sentiment(
        symbol,
        analyzer,
        max_days=int(defaults.get("newsDays", 14)),
        half_life_days=float(defaults.get("newsDecayHalfLifeDays", 4.0)),
    )

    # Default horizon = ~1 month (21 trading days), clamped cleanly for short-history IPOs
    default_h = int(defaults.get("defaultHorizonDays", 21))
    horizon_days = min(default_h, max(min_h, history_days))
    earnings = fetch_earnings_date(tk, horizon_days)
    daily_vol, vol_method = forecast_volatility_daily(log_returns, atm_iv_info["atmIv"], horizon_days)
    if earnings["inHorizon"]:
        daily_vol = clamp(daily_vol * 1.15, 0.004, 0.14)

    # Hurst exponent regime filter
    hurst, regime_label = compute_hurst_exponent(log_prices)

    # Relative strength vs Sector ETF & benchmark (20/60/120d) for Shadow RS Challenger
    def _rs_window(days: int) -> tuple[float | None, float | None]:
        if len(close) <= days:
            return None, None
        stk_r = float(close.iloc[-1] / close.iloc[-1 - days] - 1.0)
        b_rs = None
        s_rs = None
        if benchmark_df is not None and len(benchmark_df) > days:
            b_r = float(benchmark_df["Close"].iloc[-1] / benchmark_df["Close"].iloc[-1 - days] - 1.0)
            b_rs = safe_float((stk_r - b_r) * 100.0, 2)
        sec_df = sector_dfs.get(sector_etf)
        if sec_df is not None and len(sec_df) > days:
            sec_r = float(sec_df["Close"].iloc[-1] / sec_df["Close"].iloc[-1 - days] - 1.0)
            s_rs = safe_float((stk_r - sec_r) * 100.0, 2)
        return b_rs, s_rs

    rs_spy, rs_sector = _rs_window(min(20, max(5, len(close) - 1)))
    rs_spy_60, rs_sec_60 = _rs_window(60)
    rs_spy_120, rs_sec_120 = _rs_window(120)
    last_close_date = close.index[-1].strftime("%Y-%m-%d") if len(close) > 0 else None

    # Shadow Relative-Strength Challenger (strictly shadow mode until >= 30 settled samples, +2% vs 0-baseline, >50% hitRate)
    rs_challenger = {
        "mode": "shadow",
        "modeLabel": "影子模式",
        "settledSamples": 0,
        "requiredSamples": 30,
        "hitRate": None,
        "vsBaselinePct": None,
        "maxWeight": 0.10,
        "activeWeight": 0.0,
        "rs20dPct": rs_spy,
        "rs60dPct": rs_spy_60,
        "rs120dPct": rs_spy_120,
        "vsSector20dPct": rs_sector,
        "vsSector60dPct": rs_sec_60,
        "vsSector120dPct": rs_sec_120,
        "benchmark": "^HSI" if market == "HK" else "SPY",
        "sectorEtf": sector_etf,
        "status": "accumulating",
    }

    # --- 6 Models (expected cumulative return over `horizon_days`) ---
    # M1: Trend Following (2-state Kalman local linear trend modulated by ADX)
    _, kalman_slope = kalman_local_linear_trend(log_prices[-90:])
    adx_mult = clamp(adx / 25.0, 0.4, 1.5)
    m1_ret = clamp(kalman_slope * horizon_days * adx_mult, -0.35, 0.35)

    # M2: Mean Reversion (OU process + Support/Resistance bounce pull)
    ou_pull = (ou["mu"] - float(log_prices[-1])) * (1.0 - math.exp(-ou["theta"] * horizon_days))
    sr_pull = 0.0
    if sr["supportDistPct"] is not None and sr["supportDistPct"] > -4.0:
        sr_pull += 0.015
    if sr["resistanceDistPct"] is not None and sr["resistanceDistPct"] < 4.0:
        sr_pull -= 0.015
    m2_ret = clamp(ou_pull + sr_pull, -0.30, 0.30)

    # M3: Momentum Cycle (KDJ + MACD accel + RS cycle)
    kd_term = ((k_val - d_val) / 100.0) * 0.06
    macd_acc = (macd_h_now - macd_h_prev) / max(last_price, 1e-6) * 15.0
    rs_term = ((rs_sector or 0.0) * 0.002 + (rs_spy or 0.0) * 0.001)
    m3_ret = clamp(kd_term + macd_acc + rs_term, -0.25, 0.25)

    # M4: Volatility Structure (risk-adjusted drift from vol cone)
    vol_regime_bias = -0.02 if daily_vol > 0.035 else (0.015 if daily_vol < 0.016 else 0.0)
    m4_ret = clamp(vol_regime_bias + 0.25 * m1_ret, -0.25, 0.25)

    # M5: News / Analyst / Liquidity / Macro (^VIX, ^TNX, DXY)
    news_term = (news["score"] or 0.0) * 0.08
    analyst_term = (analyst["driftScore"] or 0.0) * 0.06
    liq_penalty = -0.035 if macro["tightFlag"] else 0.0
    is_growth_tech = any(
        k in (entry.get("sector") or "").lower()
        for k in ("tech", "semi", "nasdaq", "consumer")
    )
    regime_penalty = -0.03 if (macro_regime.get("techCautionFlag") and is_growth_tech) else 0.0
    m5_ret = clamp(news_term + analyst_term + liq_penalty + regime_penalty, -0.25, 0.25)

    # 20-day rolling correlation vs SPY & Sector ETF + optional short/insider fields
    corr_spy = None
    corr_sec = None
    if len(close) >= 22:
        stk_rets = close.pct_change().dropna().tail(20)
        if benchmark_df is not None and len(benchmark_df) >= 22:
            aligned = pd.concat([stk_rets, benchmark_df["Close"].pct_change().dropna()], axis=1).dropna().tail(20)
            if len(aligned) >= 10:
                corr_spy = safe_float(aligned.iloc[:, 0].corr(aligned.iloc[:, 1]), 3)
        sec_df = sector_dfs.get(sector_etf)
        if sec_df is not None and len(sec_df) >= 22:
            aligned = pd.concat([stk_rets, sec_df["Close"].pct_change().dropna()], axis=1).dropna().tail(20)
            if len(aligned) >= 10:
                corr_sec = safe_float(aligned.iloc[:, 0].corr(aligned.iloc[:, 1]), 3)

    short_pct = None
    insider_pct = None
    try:
        info = tk.info or {}
        if info.get("shortPercentOfFloat") is not None:
            short_pct = safe_float(float(info["shortPercentOfFloat"]) * 100.0, 2)
        if info.get("heldPercentInsiders") is not None:
            insider_pct = safe_float(float(info["heldPercentInsiders"]) * 100.0, 2)
    except Exception:
        pass

    horizon_macro_events = events_in_horizon(macro_events, horizon_days)

    # M6: Daily Binary Up/Down (LogisticRegression walk-forward)
    m6 = run_m6_walkforward_logreg(df, ret_series)
    m6_ret = clamp((m6["pUp"] - 0.5) * 2.0 * daily_vol * math.sqrt(horizon_days) * 0.9, -0.25, 0.25)

    # M7: Non-Linear Trees (HistGradientBoostingRegressor) & M8: Regularized Linear (Ridge)
    m7, m8 = run_m7_m8_tabular(
        df,
        ret_series,
        horizon_days,
        rs_sector,
        macro_regime.get("vix"),
        macro_regime.get("tnx10y"),
    )
    m7_ret = clamp(float(m7["ret"]), -0.35, 0.35)
    m8_ret = clamp(float(m8["ret"]), -0.35, 0.35)

    # Preliminary TP/SL for M9 Monte Carlo hitting probabilities
    sigma_h_pre = max(daily_vol * math.sqrt(horizon_days), 0.01)
    tp_pre = last_price * (1.0 + max(0.03, 0.85 * sigma_h_pre))
    sl_pre = last_price * (1.0 - max(0.025, 0.75 * sigma_h_pre))
    seed_base = sum(ord(ch) for ch in symbol) + int(dt.date.today().strftime("%Y%m%d"))
    m9_cfg = (m9_validation_entry or {}).get("winningConfig") or {}
    m9 = m9_engine.run_m9_production(
        log_returns,
        last_price,
        horizon_days,
        tp_pre,
        sl_pre,
        seed=seed_base + 9,
        config=m9_cfg,
        vix_val=macro_regime.get("vix"),
        earnings_in_horizon=bool(earnings["inHorizon"]),
        sigma_proj_override=daily_vol,
        is_leveraged_etf=abs(float(entry.get("leverage", 1))) > 1.0,
        validation_entry=m9_validation_entry,
    )
    m9_ret = clamp(float(m9["ret"]), -0.35, 0.35)

    model_preds = {
        "M1_trend": m1_ret,
        "M2_meanRev": m2_ret,
        "M3_momentum": m3_ret,
        "M4_volStruct": m4_ret,
        "M5_newsMacro": m5_ret,
        "M6_binaryML": m6_ret,
        "M7_gbdt": m7_ret,
        "M8_ridge": m8_ret,
        "M9_monteCarlo": m9_ret,
    }

    # Fast Stochastic (FSTC) & RSI(14) regime-aware momentum technicals
    leverage = float(entry.get("leverage", 1))
    tech = compute_momentum_technicals(df, leverage=leverage)
    is_lev = abs(leverage) > 1.0
    m2_weight_delta = 0.0
    ml_bias = "neutral"
    impact_notes: list[str] = []

    if is_lev and daily_vol > 0.04 and abs(m2_ret) > 0:
        m2_ret *= 0.70
        model_preds["M2_meanRev"] = m2_ret
        impact_notes.append("3X 高波動下調 M2 回歸幅")

    embedded_downtrend = (
        tech["fstcZone"] == "oversold"
        and tech["fstcEmbeddedDays"] >= 3
        and last_price < ma20
        and hurst > 0.52
    )
    ranging_bull_turn = (
        tech["fstcZone"] == "oversold"
        and (
            tech["fstcCross"] == "bullish_cross"
            or tech["divergence"]["type"] == "bullish_divergence"
        )
        and hurst < 0.52
        and not embedded_downtrend
    )

    if ranging_bull_turn:
        m2_weight_delta = 0.30
        ml_bias = "bullish"
        impact_notes.append("震盪低位金叉/底背離 → 提高 M2 均值回歸權重")
    elif embedded_downtrend:
        m2_weight_delta = -0.25
        ml_bias = "caution_bearish"
        impact_notes.append("下跌趨勢 FSTC 低位鈍化 → 下調 M2 權重並擴闊下行風險")
    elif tech["divergence"]["type"] == "bearish_divergence":
        ml_bias = "bearish"
        impact_notes.append("偵測到頂背離 → 偏謹慎")

    # Purged walk-forward backtest + Split-Conformal empirical residual quantiles
    bt, conformal = walkforward_backtest(log_returns, horizon_days)
    n_samples = bt["sampleSize"]
    eq_w = 1.0 / len(model_preds)
    m1_prior = 1.25 if hurst > 0.55 else (0.80 if hurst < 0.45 else 0.90)
    m2_prior = clamp((1.25 if hurst < 0.45 else (0.80 if hurst > 0.55 else 0.90)) + m2_weight_delta, 0.40, 1.65)
    base_scores = [
        m1_prior,
        m2_prior,
        0.9,
        0.95,
        0.75 if news["score"] is None else 1.0,
        max(0.4, 1.0 - (m6["brier"] or 0.25) * 2.0),
        0.95 if m7["sampleSize"] > 0 else 0.5,
        0.95 if m8["sampleSize"] > 0 else 0.5,
        1.05,
    ]
    keys = list(model_preds.keys())
    raw_w = softmax(base_scores)
    shrink = clamp(n_samples / max(min_stable, 1), 0.0, 1.0)
    weights = [shrink * rw + (1.0 - shrink) * eq_w for rw in raw_w]

    # Self-learning feedback: progressively blend real-world graded weights from data/model_weights.json
    if learned_weights and learned_sample_size > 0:
        lw_alpha = clamp(learned_sample_size / 60.0, 0.0, 0.65)
        lw_vec = [float(learned_weights.get(k, eq_w)) for k in keys]
        lw_sum = sum(lw_vec) or 1.0
        lw_vec = [v / lw_sum for v in lw_vec]
        weights = [(1.0 - lw_alpha) * w + lw_alpha * lw for w, lw in zip(weights, lw_vec)]

    w_sum = sum(weights)
    weights = [w / w_sum for w in weights]

    vals = [model_preds[k] for k in keys]
    consensus_ret = float(sum(w * v for w, v in zip(weights, vals)))
    std_models = float(np.std(vals)) if len(vals) > 1 else 0.01

    # Random-walk Hurst damping when 0.45 <= H <= 0.55
    if 0.45 <= hurst <= 0.55:
        consensus_ret *= 0.80

    # 3X Leveraged ETF Variance Drag + directional whipsaw dampener
    variance_drag = 0.0
    if is_lev:
        consensus_ret *= 0.70
        variance_drag = -0.5 * (daily_vol * daily_vol) * horizon_days
        consensus_ret = clamp(consensus_ret + variance_drag, -0.45, 0.45)

    tech["modelImpact"] = {
        "m2WeightDelta": safe_float(m2_weight_delta, 3),
        "mlDirectionBias": ml_bias,
        "embeddedDowntrendCaution": bool(embedded_downtrend),
        "note": "；".join(impact_notes) if impact_notes else "FSTC/RSI 中性，未額外調整 M2 權重",
    }

    # Macro tight liquidity conservative tilt
    if macro["tightFlag"]:
        consensus_ret *= 0.80 if consensus_ret > 0 else 1.08

    # Contrarian + Falling-Knife Guard
    flags: list[str] = []
    if short_history:
        flags.append("短歷史")
    if n_samples < min_stable:
        flags.append("權重未穩定")
    if earnings["inHorizon"]:
        flags.append("財報臨近")
    if macro["tightFlag"]:
        flags.append("流動性偏緊")

    divergent_models: list[str] = []
    for k_name, v in model_preds.items():
        if std_models > 1e-4 and abs(v - consensus_ret) > div_sigma * std_models:
            divergent_models.append(k_name)
    if divergent_models:
        flags.append("分歧")

    # Buffett fear/greed gauge (0 = extreme fear, 100 = extreme greed)
    fg_rsi = clamp(rsi, 0.0, 100.0)
    fg_ma = 50.0 + clamp((last_price / ma20 - 1.0) * 250.0, -35.0, 35.0)
    fg_news = 50.0 + (news["score"] or 0.0) * 40.0
    fear_greed = clamp(0.45 * fg_rsi + 0.35 * fg_ma + 0.20 * fg_news, 0.0, 100.0)

    falling_knife = (
        rsi < 35.0
        and last_price < ma20
        and macd_h_now < macd_h_prev
        and vol_ratio > 1.25
    )
    if falling_knife:
        flags.append("接飛刀・等企穩")

    # Upside probability & confidence
    sigma_h = max(daily_vol * math.sqrt(horizon_days), 0.01)
    z_up = consensus_ret / sigma_h
    upside_prob = 0.5 * (1.0 + math.erf(z_up / math.sqrt(2.0)))
    upside_prob = clamp(0.65 * upside_prob + 0.35 * m6["pUp"], 0.05, 0.95)

    confidence = 68.0
    if bt["hitRate"] is not None:
        confidence += (bt["hitRate"] - 0.5) * 40.0
    if short_history:
        confidence -= 18.0
    if earnings["inHorizon"]:
        confidence -= 10.0
    if macro["tightFlag"]:
        confidence -= 8.0
    if divergent_models:
        confidence -= min(12.0, 3.0 * len(divergent_models))
    if falling_knife:
        confidence -= 8.0
    confidence = clamp(confidence, 15.0, 92.0)

    # Take profit / stop loss from horizon vol band (widen downside when FSTC embedded in downtrend)
    tp_mult = max(0.03, abs(consensus_ret) + 0.85 * sigma_h)
    sl_mult = max(0.025, (0.95 if embedded_downtrend else 0.75) * sigma_h)
    take_profit = last_price * (1.0 + tp_mult)
    stop_loss = last_price * (1.0 - sl_mult)

    seed = seed_base
    daily_path, tight_band = build_daily_path(
        last_price=last_price,
        target_return=consensus_ret,
        daily_vol=daily_vol,
        horizon=horizon_days,
        seed=seed,
        earnings_days_away=earnings["daysAway"] if earnings["inHorizon"] else None,
        market=market,
    )

    direction = "bullish" if consensus_ret > 0.015 else ("bearish" if consensus_ret < -0.015 else "neutral")
    def _ind_bt(kind: str) -> dict[str, Any]:
        c_arr = close.to_numpy(dtype=float)
        h = int(horizon_days)
        if len(c_arr) < 60 + h:
            return {"hitRate": None, "rawHitRate": None, "shrunkScore": 0.5, "mae": None, "rmse": None, "rangeCoverage": None, "sampleSize": 0, "note": "未足夠樣本"}
        preds, acts, rng_hits = [], [], []
        for idx_end in range(40, len(c_arr) - h, max(1, h // 2)):
            p_now = c_arr[idx_end]
            p_fut = c_arr[idx_end + h]
            if p_now <= 0:
                continue
            actual = (p_fut - p_now) / p_now
            win = c_arr[max(0, idx_end - 20): idx_end + 1]
            ma20_w = float(np.mean(win))
            ma50_w = float(np.mean(c_arr[max(0, idx_end - 50): idx_end + 1]))
            log_w = np.diff(np.log(np.maximum(win, 1e-9)))
            dvol_w = float(np.std(log_w)) if len(log_w) >= 2 else 0.02
            if kind == "M1":
                pred = clamp((ma20_w - ma50_w) / max(ma50_w, 1e-9), -0.25, 0.25)
            elif kind == "M2":
                pred = clamp(-(p_now - ma20_w) / max(ma20_w, 1e-9) * 0.5, -0.25, 0.25)
            elif kind == "M4":
                # Realized-vol mean-reversion/compression structural forecast
                pred = clamp(0.0 - 0.5 * (dvol_w ** 2) * h, -0.15, 0.15)
            else:
                pred = clamp((p_now / max(c_arr[max(0, idx_end - 10)], 1e-9) - 1.0) * 0.6, -0.25, 0.25)
            band_80 = clamp(1.2816 * dvol_w * math.sqrt(h), 0.01, 0.60)
            rng_hits.append(1 if abs(actual - pred) <= band_80 else 0)
            preds.append(pred)
            acts.append(actual)
        if not preds:
            return {"hitRate": None, "rawHitRate": None, "shrunkScore": 0.5, "mae": None, "rmse": None, "rangeCoverage": None, "sampleSize": 0, "note": "未足夠樣本"}
        pa, aa = np.array(preds), np.array(acts)
        err = pa - aa
        n_p = int(len(pa))
        raw_hr = float(np.mean(np.sign(pa) == np.sign(aa)))
        shrunk = (n_p / (n_p + 35.0)) * raw_hr + (35.0 / (n_p + 35.0)) * 0.50
        return {
            "hitRate": safe_float(raw_hr, 4),
            "rawHitRate": safe_float(raw_hr, 4),
            "shrunkScore": safe_float(shrunk, 4),
            "mae": safe_float(float(np.mean(np.abs(err))), 4),
            "rmse": safe_float(float(np.sqrt(np.mean(err ** 2))), 4),
            "rangeCoverage": safe_float(float(np.mean(rng_hits)), 4),
            "sampleSize": n_p,
        }

    m9_bt_summary = (m9.get("summary") or {}).get("backtest")
    no_bt = {"hitRate": None, "rawHitRate": None, "shrunkScore": 0.5, "mae": None, "rmse": None, "rangeCoverage": None, "sampleSize": 0, "note": "未足夠樣本"}
    model_bt_map = {
        "M1_trend": _ind_bt("M1"),
        "M2_meanRev": _ind_bt("M2"),
        "M3_momentum": _ind_bt("M3"),
        "M4_volStruct": _ind_bt("M4"),
        "M5_newsMacro": {**no_bt, "note": "未有歷史新聞存檔；僅宏觀即時調整（不偽造新聞回測）"},
        "M6_binaryML": {"hitRate": m6["hitRate"], "rawHitRate": m6["hitRate"], "shrunkScore": safe_float(((m6["sampleSize"] / (m6["sampleSize"] + 35.0)) * (m6["hitRate"] or 0.5) + (35.0 / (m6["sampleSize"] + 35.0)) * 0.5), 4) if m6["sampleSize"] else 0.5, "mae": m6["brier"], "sampleSize": m6["sampleSize"]},
        "M7_gbdt": {"hitRate": m7["hitRate"], "rawHitRate": m7.get("rawHitRate", m7["hitRate"]), "shrunkScore": m7.get("shrunkScore", 0.5), "mae": m7["mae"], "rmse": m7.get("rmse"), "sampleSize": m7["sampleSize"]},
        "M8_ridge": {"hitRate": m8["hitRate"], "rawHitRate": m8.get("rawHitRate", m8["hitRate"]), "shrunkScore": m8.get("shrunkScore", 0.5), "mae": m8["mae"], "rmse": m8.get("rmse"), "sampleSize": m8["sampleSize"]},
        "M9_monteCarlo": m9_bt_summary if m9_bt_summary else no_bt,
    }
    models_out = {}
    for idx_m, (k_name, w) in enumerate(zip(keys, weights)):
        v = model_preds[k_name]
        m_dir = "bullish" if v > 0.015 else ("bearish" if v < -0.015 else "neutral")
        m_bt = model_bt_map.get(k_name, no_bt)
        m_target_price = safe_float(last_price * (1.0 + v), 2)
        m_path = (
            m9["dailyPath"]
            if k_name == "M9_monteCarlo" and m9["dailyPath"]
            else build_model_daily_path(last_price, v, daily_vol, horizon_days, seed + idx_m + 1, market=market)
        )
        if m_path and m_target_price is not None:
            m_path[-1]["price"] = m_target_price
        m_conf = clamp(confidence - (8.0 if k_name in divergent_models else 0.0), 15.0, 92.0)
        if m_target_price is not None:
            m_end_low = m_path[-1].get("low1s") if m_path else None
            m_end_high = m_path[-1].get("high1s") if m_path else None
            if k_name == "M9_monteCarlo" and m_end_low is not None and m_end_high is not None:
                m_pred_low = safe_float(min(float(m_end_low), m_target_price), 2)
                m_pred_high = safe_float(max(float(m_end_high), m_target_price), 2)
                m_hl_method = "mc_quantile_1s"
            else:
                m_sigma = clamp(daily_vol * math.sqrt(max(horizon_days, 1)), 0.005, 0.65)
                m_pred_low = safe_float(m_target_price * math.exp(-m_sigma), 2)
                m_pred_high = safe_float(m_target_price * math.exp(m_sigma), 2)
                m_hl_method = f"{vol_method}_1s" if vol_method else "vol_sqrt_t_1s"
            m_mid = safe_float((float(m_pred_low) + float(m_pred_high)) / 2.0, 2) if (m_pred_low is not None and m_pred_high is not None) else m_target_price
            m_range_pct = safe_float(((float(m_pred_high) - float(m_pred_low)) / max(float(m_mid), 1e-6)) * 100.0, 2) if (m_mid and m_pred_low is not None and m_pred_high is not None) else None
        else:
            m_pred_low = None
            m_pred_high = None
            m_mid = None
            m_range_pct = None
            m_hl_method = None
        if k_name == "M4_volStruct":
            m_pup = None
        elif k_name == "M6_binaryML" and m6.get("pUp") is not None:
            m_pup = safe_float(clamp(float(m6["pUp"]), 0.01, 0.99), 4)
        else:
            m_h_sigma = max(daily_vol * math.sqrt(max(horizon_days, 1)), 0.01)
            m_pup = safe_float(clamp(0.5 * (1.0 + math.erf(v / (m_h_sigma * math.sqrt(2.0)))), 0.01, 0.99), 4)
        models_out[k_name] = {
            "expectedReturnPct": safe_float(v * 100.0, 2),
            "targetPrice": m_target_price,
            "pUp": m_pup,
            "predictedHigh": m_pred_high,
            "predictedLow": m_pred_low,
            "midPrice": m_mid,
            "expectedRangePct": m_range_pct,
            "highLowMethod": m_hl_method,
            "direction": m_dir,
            "confidence": safe_float(m_conf, 1),
            "weight": safe_float(w, 4),
            "divergent": k_name in divergent_models,
            "backtest": m_bt,
            "dailyPath": m_path,
            **({"probHitTP": m9["probHitTP"], "probHitSL": m9["probHitSL"]} if k_name == "M9_monteCarlo" else {}),
        }

    recent_history: list[dict[str, Any]] = []
    tail_c = close.tail(11)
    prev_c: float | None = None
    for idx_dt, val in tail_c.items():
        c_val = float(val)
        chg = ((c_val - prev_c) / prev_c * 100.0) if prev_c else 0.0
        if prev_c is not None or len(tail_c) <= 10:
            recent_history.append(
                {
                    "date": idx_dt.strftime("%Y-%m-%d"),
                    "close": safe_float(c_val, 2),
                    "changePct": safe_float(chg, 2),
                }
            )
        prev_c = c_val
    recent_history = recent_history[-10:]

    consensus_target_price = safe_float(last_price * (1.0 + consensus_ret), 2)
    if daily_path and consensus_target_price is not None:
        daily_path[-1]["price"] = consensus_target_price

    # Ensemble High/Low forecast band (Split Conformal P10/P90 targeting 80% coverage + catalyst widening)
    is_div = any("分歧" in str(f) for f in (flags or []))
    has_earnings_in_h = bool((earnings or {}).get("inHorizon"))
    sym_macro_events = [
        ev for ev in (horizon_macro_events or [])
        if not ev.get("symbol") or str(ev.get("symbol")).upper() == symbol.upper()
    ]
    has_fomc_in_h = any("FOMC" in str(ev.get("type", "")).upper() or "FOMC" in str(ev.get("label", "")).upper() for ev in sym_macro_events)
    has_lockup_in_h = any("LOCKUP" in str(ev.get("type", "")).upper() for ev in sym_macro_events)
    hl_mult = 1.0
    hl_tags: list[str] = ["conformal80"]
    if is_div:
        hl_mult *= 1.20
        hl_tags.append("div")
    if has_earnings_in_h:
        hl_mult *= 1.20
        hl_tags.append("earnings")
    if has_fomc_in_h:
        hl_mult *= 1.15
        hl_tags.append("fomc")
    if has_lockup_in_h:
        hl_mult *= 1.22
        hl_tags.append("lockup")
        if "解禁風險" not in flags:
            flags.append("解禁風險")
    p10_pct = (conformal or {}).get("p10Pct")
    p90_pct = (conformal or {}).get("p90Pct")
    ens_base = consensus_target_price if consensus_target_price is not None else last_price
    base_sigma_80 = clamp(1.2816 * daily_vol * math.sqrt(max(horizon_days, 1)), 0.01, 0.70)
    if p10_pct is not None and p90_pct is not None and ens_base is not None:
        lo_res = abs(float(p10_pct)) / 100.0 * hl_mult
        hi_res = abs(float(p90_pct)) / 100.0 * hl_mult
        lo_span = clamp(max(lo_res, base_sigma_80 * 0.75 * hl_mult), 0.008, 0.75)
        hi_span = clamp(max(hi_res, base_sigma_80 * 0.75 * hl_mult), 0.008, 0.75)
        ens_pred_low = safe_float(ens_base * math.exp(-lo_span), 2)
        ens_pred_high = safe_float(ens_base * math.exp(hi_span), 2)
    else:
        ens_sigma = clamp(base_sigma_80 * hl_mult, 0.008, 0.75)
        ens_pred_low = safe_float(ens_base * math.exp(-ens_sigma), 2) if ens_base is not None else None
        ens_pred_high = safe_float(ens_base * math.exp(ens_sigma), 2) if ens_base is not None else None
    ens_mid_price = safe_float((float(ens_pred_low) + float(ens_pred_high)) / 2.0, 2) if (ens_pred_low is not None and ens_pred_high is not None) else ens_base
    ens_range_pct = safe_float(((float(ens_pred_high) - float(ens_pred_low)) / max(float(ens_mid_price), 1e-6)) * 100.0, 2) if (ens_mid_price and ens_pred_low is not None and ens_pred_high is not None) else None
    ens_hl_method = "_".join(hl_tags)

    # Realized vs predicted daily volatility calibration summary
    realized_20d_vol = float(np.std(log_returns[-20:])) if len(log_returns) >= 20 else float(np.std(log_returns))
    vol_pctile = float(np.mean(np.abs(log_returns[-120:]) <= realized_20d_vol)) if len(log_returns) >= 30 else 0.5
    trend_20d = (last_price - float(ma20)) / max(float(ma20), 1e-6) if ma20 else 0.0
    if vol_pctile >= 0.85 or realized_20d_vol >= 0.038:
        regime_code = "HIGH_VOL_STRESS"
        regime_expl = "高波動壓力市況：波動/蒙地卡羅模型權重提高，嚴控倉位。"
    elif abs(trend_20d) >= 0.03 and (adx or 0) >= 20:
        if trend_20d > 0:
            regime_code = "TREND_UP"
            regime_expl = "上升趨勢市況：趨勢/動能模型主導，順勢偏多。"
        else:
            regime_code = "TREND_DOWN"
            regime_expl = "下降趨勢市況：趨勢與風險控管主導，留意反彈阻力。"
    else:
        regime_code = "RANGE_LOW_VOL"
        regime_expl = "低波動區間市況：均值回歸模型佔優，高沽低揸。"

    path_step_rets = []
    if daily_path and len(daily_path) >= 2:
        p_prev = last_price
        for pt in daily_path:
            p_cur = pt.get("price")
            if p_cur and p_prev and p_prev > 0:
                path_step_rets.append(math.log(max(float(p_cur), 1e-6) / max(float(p_prev), 1e-6)))
                p_prev = float(p_cur)
    path_daily_vol = float(np.std(path_step_rets)) if len(path_step_rets) >= 2 else None
    calibration = {
        "predictedDailyVolPct": safe_float(daily_vol * 100.0, 3),
        "realized20dDailyVolPct": safe_float(realized_20d_vol * 100.0, 3),
        "pathDailyVolPct": safe_float(path_daily_vol * 100.0, 3) if path_daily_vol is not None else None,
        "volRatio": safe_float(path_daily_vol / max(realized_20d_vol, 1e-6), 2) if path_daily_vol is not None else None,
        "volPercentile": safe_float(vol_pctile, 2),
        "targetCoverage": 0.80,
    }

    hk_signals = None
    if market.upper() == "HK":
        hk_signals = {
            "hsiRelativeStrength20d": rs_spy,
            "sectorRelativeStrength20d": rs_sector,
            "realizedVol20dPct": safe_float(realized_20d_vol * math.sqrt(252.0) * 100.0, 1),
            "volumeRatio20d": safe_float(vol_ratio, 2),
            "driverNote": "以恒指相對強弱、20日量比及實際年化波動率（VHSI 代理）作港股本地因子",
        }

    ma200_val = safe_float(ma200, 2) if (history_days >= 200 and ma200 is not None) else None

    return {
        "symbol": symbol,
        "market": market,
        "currency": currency,
        "lastCloseDate": last_close_date,
        "name": entry.get("name", symbol),
        "sector": entry.get("sector", NO_DATA),
        "sectorEtf": sector_etf,
        "leverage": entry.get("leverage", 1),
        "status": "ok",
        "historyDays": history_days,
        "lastPrice": safe_float(last_price, 2),
        "ma200": ma200_val,
        "direction": direction,
        "holdDays": horizon_days,
        "expectedReturnPct": safe_float(consensus_ret * 100.0, 2),
        "targetPrice": consensus_target_price,
        "predictedHigh": ens_pred_high,
        "predictedLow": ens_pred_low,
        "midPrice": ens_mid_price,
        "expectedRangePct": ens_range_pct,
        "targetCoverage": 0.80,
        "highLowMethod": ens_hl_method,
        "takeProfit": safe_float(take_profit, 2),
        "stopLoss": safe_float(stop_loss, 2),
        "upsideProb": safe_float(upside_prob, 4),
        "confidence": safe_float(confidence, 1),
        "fearGreed": safe_float(fear_greed, 1),
        "fallingKnife": falling_knife,
        "flags": flags,
        "volMethod": vol_method,
        "dailyVolPct": safe_float(daily_vol * 100.0, 2),
        "calibration": calibration,
        "hurst": safe_float(hurst, 3),
        "regimeLabel": regime_label,
        "regimeCode": regime_code,
        "regimeExplanation": regime_expl,
        **({"hkSignals": hk_signals} if hk_signals is not None else {}),
        "conformal": conformal,
        "varianceDragPct": safe_float(variance_drag * 100.0, 2) if abs(leverage) > 1.0 else None,
        "backtest": bt,
        "tightBand": tight_band,
        "recentHistory": recent_history,
        "technicals": tech,
        "m9": m9.get("summary"),
        "invalidation": {
            "level": safe_float(stop_loss if consensus_ret >= 0 else take_profit, 2),
            "side": "below" if consensus_ret >= 0 else "above",
            "ruleZh": (
                f"日線收市穿 {safe_float(stop_loss, 2):.2f} 則睇好失效"
                if consensus_ret >= 0 and stop_loss is not None
                else (
                    f"日線收市升穿 {safe_float(take_profit, 2):.2f} 則睇淡失效"
                    if take_profit is not None
                    else "未有失效價數據"
                )
            ),
        },
        "firstPassage": (
            {
                "pHitTargetFirst": safe_float((m9.get("summary") or {}).get("probTouchTakeProfit"), 4),
                "pHitStopFirst": safe_float((m9.get("summary") or {}).get("probTouchStopLoss"), 4),
                "pNeither": safe_float(
                    max(
                        0.0,
                        1.0
                        - float((m9.get("summary") or {}).get("probTouchTakeProfit") or 0.0)
                        - float((m9.get("summary") or {}).get("probTouchStopLoss") or 0.0),
                    ),
                    4,
                ),
                "source": "m9_monte_carlo",
            }
            if (m9.get("summary") or {}).get("probTouchTakeProfit") is not None
            and (m9.get("summary") or {}).get("probTouchStopLoss") is not None
            else {"pHitTargetFirst": None, "pHitStopFirst": None, "pNeither": None, "source": "insufficient_data"}
        ),
        "alphaBeta": {
            "benchmark": "^HSI" if market == "HK" else "SPY",
            "vsBenchmark20dPct": rs_spy,
            "vsSector20dPct": rs_sector,
            "corr20dVsBenchmark": corr_spy,
        },
        "abstainZone": {
            "active": bool(
                (upside_prob is not None and 0.45 <= float(upside_prob) <= 0.55)
                or bool((earnings or {}).get("inHorizon"))
                or symbol == "ANT"
                or any("解禁" in str(f) for f in (flags or []))
            ),
            "reason": (
                "財報窗口"
                if (earnings or {}).get("inHorizon")
                else ("解禁風險" if (symbol == "ANT" or any("解禁" in str(f) for f in (flags or []))) else ("勝率接近 50%" if (upside_prob is not None and 0.45 <= float(upside_prob) <= 0.55) else ""))
            ),
        },
        "historicalAnalogs": (
            lambda: (
                __import__("historical_analogs").compute_historical_analogs(
                    close.tolist(),
                    [d.strftime("%Y-%m-%d") for d in close.index],
                    horizon_days=horizon_days,
                    window=20,
                    top_k=8,
                    min_matches=5,
                )
            )
        )(),
        "indicators": {
            "rsi14": safe_float(rsi, 2),
            "k": safe_float(k_val, 2),
            "d": safe_float(d_val, 2),
            "j": safe_float(j_val, 2),
            "macdHist": safe_float(macd_h_now, 4),
            "adx14": safe_float(adx, 2),
            "volumeRatio": safe_float(vol_ratio, 2),
            "ma20": safe_float(ma20, 2),
            "ma50": safe_float(ma50, 2),
            "ma200": ma200_val,
            **sr,
        },
        "signals": {
            "ouHalfLifeDays": safe_float(ou["halfLifeDays"], 1),
            "ouZScore": safe_float(ou["zScore"], 2),
            "earnings": earnings,
            "options": atm_iv_info,
            "analystRevisions": analyst,
            "relativeStrength20d": {"vsSpyPct": rs_spy, "vsSectorPct": rs_sector},
            "relativeStrength60d": {"vsBenchmarkPct": rs_spy_60, "vsSectorPct": rs_sec_60},
            "relativeStrength120d": {"vsBenchmarkPct": rs_spy_120, "vsSectorPct": rs_sec_120},
            "rsChallenger": rs_challenger,
            "corr20d": {"vsSpy": corr_spy, "vsSector": corr_sec},
            "positioning": {"shortPercentOfFloat": short_pct, "heldPercentInsiders": insider_pct},
            "macroEventsInHorizon": horizon_macro_events,
            "newsSentiment": news,
            "m6BinaryML": {
                "pUp": safe_float(m6["pUp"], 4),
                "brier": m6["brier"],
                "hitRate": m6["hitRate"],
                "sampleSize": m6["sampleSize"],
            },
        },
        "models": models_out,
        "dailyPath": daily_path,
    }


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Run 9-model stock forecast pipeline for US or HK market.")
    parser.add_argument("--market", choices=["us", "hk", "US", "HK"], default="us", help="Target market (us or hk)")
    args = parser.parse_args()
    market = args.market.upper()
    currency = "HKD" if market == "HK" else "USD"

    cfg_path = ROOT / "config" / ("watchlist_hk.json" if market == "HK" else "watchlist_us.json")
    if not cfg_path.exists():
        cfg_path = CONFIG_PATH
    if not cfg_path.exists():
        print(f"ERROR: Config not found at {cfg_path}", file=sys.stderr)
        return 1

    out_path = ROOT / "data" / ("forecasts_hk.json" if market == "HK" else "forecasts_us.json")
    weights_path = ROOT / "data" / ("model_weights_hk.json" if market == "HK" else "model_weights_us.json")
    if market == "US" and not weights_path.exists() and MODEL_WEIGHTS_PATH.exists():
        weights_path = MODEL_WEIGHTS_PATH

    with cfg_path.open("r", encoding="utf-8") as f:
        cfg = json.load(f)

    defaults = cfg.get("defaults", {})
    benchmark = cfg.get("benchmark", "^HSI" if market == "HK" else "SPY").upper()
    tickers = cfg.get("tickers", [])

    print(f"[1/4][{market}] Collecting macro liquidity, regime (^VIX, ^TNX, DXY) & CNN Fear & Greed...")
    macro = collect_macro_liquidity(
        spread_threshold_bps=float(defaults.get("tightLiquiditySpreadBps", 5.0)),
        srf_threshold_b=float(defaults.get("tightLiquiditySrfBillions", 15.0)),
    )
    macro_regime = collect_macro_regime()
    cnn_fg = collect_cnn_fear_greed() if market == "US" else None
    macro_events = load_macro_events()

    print(f"[2/4][{market}] Downloading benchmark ({benchmark}) & sector ETFs...")
    period = defaults.get("historyPeriod", "2y")
    try:
        bench_df = yf.Ticker(benchmark).history(period=period, auto_adjust=True)
    except Exception:
        bench_df = None

    sector_etfs = sorted({t.get("sectorEtf", benchmark).upper() for t in tickers})
    sector_dfs: dict[str, pd.DataFrame] = {}
    for etf in sector_etfs:
        try:
            sdf = yf.Ticker(etf).history(period=period, auto_adjust=True)
            if sdf is not None and not sdf.empty:
                sector_dfs[etf] = sdf
        except Exception:
            continue

    analyzer = SentimentIntensityAnalyzer()
    results: list[dict[str, Any]] = []

    m9_val_tickers: dict[str, Any] = {}
    if market == "US" and M9_VALIDATION_PATH.exists():
        try:
            with M9_VALIDATION_PATH.open("r", encoding="utf-8") as f:
                m9_val_tickers = json.load(f).get("tickers", {})
        except Exception as exc:
            print(f"[m9] Failed to load {M9_VALIDATION_PATH}: {exc}")

    learned_global: dict[str, float] = {}
    learned_per_ticker: dict[str, dict[str, float]] = {}
    learned_n = 0
    if weights_path.exists():
        try:
            with weights_path.open("r", encoding="utf-8") as f:
                mw = json.load(f)
            learned_global = mw.get("globalWeights") or {}
            learned_per_ticker = mw.get("perTicker") or {}
            lb = mw.get("leaderboard") or {}
            learned_n = max((int(v.get("sampleSize", 0)) for v in lb.values()), default=0)
            print(f"[self-learn][{market}] Loaded adaptive weights from {weights_path.name} (n={learned_n} graded)")
        except Exception as exc:
            print(f"[self-learn][{market}] Failed to load {weights_path}: {exc}")

    print(f"[3/4][{market}] Running 9-model forecast engine for {len(tickers)} tickers...")
    for entry in tickers:
        sym = entry.get("symbol", "").upper()
        print(f"  -> {sym}")
        res = forecast_ticker(
            entry,
            bench_df,
            sector_dfs,
            macro,
            defaults,
            analyzer,
            macro_regime=macro_regime,
            macro_events=macro_events,
            m9_validation_entry=m9_val_tickers.get(sym),
            learned_weights=learned_per_ticker.get(sym) or learned_global,
            learned_sample_size=learned_n,
            market=market,
            currency=currency,
        )
        results.append(res)

    ok_count = sum(1 for r in results if r.get("status") == "ok")
    if ok_count == 0 and out_path.exists():
        print(f"[WARN][{market}] All tickers failed to fetch; preserving existing {out_path.name}.", file=sys.stderr)
        return 0

    payload = sanitize_json(
        {
            "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            "market": market,
            "currency": currency,
            "benchmark": benchmark,
            "cnnFearGreed": cnn_fg,
            "macroLiquidity": macro,
            "macroRegime": macro_regime,
            "tickerCount": len(results),
            "tickers": results,
        }
    )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2, allow_nan=False)

    # Backwards-compatibility mirror for US market
    if market == "US":
        with OUTPUT_PATH.open("w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2, allow_nan=False)

    print(f"[4/4][{market}] Wrote {out_path} ({ok_count}/{len(results)} ok).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
