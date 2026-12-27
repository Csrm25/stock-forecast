#!/usr/bin/env python3
"""
M9 Monte Carlo Statistical Engine (v3.0).

Shared by BOTH:
- scripts/validate_m9.py (multi-variant walk-forward research & calibration)
- scripts/run_forecast.py (daily deterministic production forecast)

Using a single shared module guarantees zero train/serve skew:
every historical walk-forward fold uses the exact same volatility model,
hygiene, drift shrinkage, block bootstrap, jump/event handling, and path math
as production.
"""

from __future__ import annotations

import datetime as dt
import math
import time
from typing import Any

import numpy as np

try:
    from arch import arch_model

    HAS_ARCH = True
except Exception:
    HAS_ARCH = False

MODEL_VERSION = "m9-v3.0-calibrated"

NYSE_HOLIDAYS: set[str] = {
    # 2026
    "2026-01-01",  # New Year's Day
    "2026-01-19",  # Martin Luther King, Jr. Day
    "2026-02-16",  # Presidents' Day
    "2026-04-03",  # Good Friday
    "2026-05-25",  # Memorial Day
    "2026-06-19",  # Juneteenth
    "2026-07-03",  # Independence Day (observed)
    "2026-09-07",  # Labor Day
    "2026-11-26",  # Thanksgiving Day
    "2026-12-25",  # Christmas Day
    # 2027
    "2027-01-01",  # New Year's Day
    "2027-01-18",  # Martin Luther King, Jr. Day
    "2027-02-15",  # Presidents' Day
    "2027-03-26",  # Good Friday
    "2027-05-31",  # Memorial Day
    "2027-06-18",  # Juneteenth (observed)
    "2027-07-05",  # Independence Day (observed)
    "2027-09-06",  # Labor Day
    "2027-11-25",  # Thanksgiving Day
    "2027-12-24",  # Christmas Day (observed)
}


HKEX_HOLIDAYS: set[str] = {
    # 2026 (Hong Kong general/public holidays affecting HKEX)
    "2026-01-01",  # New Year's Day
    "2026-02-17",  # Lunar New Year's Day
    "2026-02-18",  # Second day of LNY
    "2026-02-19",  # Third day of LNY
    "2026-04-03",  # Good Friday
    "2026-04-06",  # Easter Monday / Ching Ming substitute
    "2026-04-07",  # Day following Ching Ming
    "2026-05-01",  # Labour Day
    "2026-05-25",  # Day following Buddha's Birthday
    "2026-06-19",  # Tuen Ng Festival
    "2026-07-01",  # HKSAR Establishment Day
    "2026-09-26",  # Day following Mid-Autumn Festival (Sat)
    "2026-10-01",  # National Day
    "2026-10-19",  # Day following Chung Yeung Festival
    "2026-12-25",  # Christmas Day
    "2026-12-26",  # First weekday after Christmas (Sat)
    # 2027
    "2027-01-01",  # New Year's Day
    "2027-02-06",  # Lunar New Year's Day (Sat)
    "2027-02-08",  # Third day of LNY
    "2027-02-09",  # Substitute LNY holiday
    "2027-03-26",  # Good Friday
    "2027-03-29",  # Easter Monday
    "2027-04-05",  # Ching Ming Festival
    "2027-05-01",  # Labour Day (Sat)
    "2027-05-13",  # Buddha's Birthday
    "2027-06-09",  # Tuen Ng Festival
    "2027-07-01",  # HKSAR Establishment Day
    "2027-09-16",  # Day following Mid-Autumn Festival
    "2027-10-01",  # National Day
    "2027-10-08",  # Chung Yeung Festival
    "2027-12-27",  # First weekday after Christmas (observed)
}

NYSE_HALF_DAYS: set[str] = {
    "2026-11-27",  # Day after Thanksgiving
    "2026-12-24",  # Christmas Eve
    "2027-11-26",  # Day after Thanksgiving
}

HKEX_HALF_DAYS: set[str] = {
    "2026-02-16",  # LNY Eve
    "2026-12-24",  # Christmas Eve
    "2026-12-31",  # New Year's Eve
    "2027-02-05",  # LNY Eve
    "2027-12-24",  # Christmas Eve
    "2027-12-31",  # New Year's Eve
}


def is_market_holiday(d: dt.date, market: str = "US") -> bool:
    """Return True if date is a weekend or official holiday for US (NYSE) or HK (HKEX)."""
    if d.weekday() >= 5:
        return True
    iso = d.isoformat()
    mkt = str(market or "US").upper()
    if mkt == "HK":
        return iso in HKEX_HOLIDAYS
    return iso in NYSE_HOLIDAYS


def is_half_day(d: dt.date, market: str = "US") -> bool:
    iso = d.isoformat()
    mkt = str(market or "US").upper()
    if mkt == "HK":
        return iso in HKEX_HALF_DAYS
    return iso in NYSE_HALF_DAYS


def volume_half_day_factor(d: dt.date, market: str = "US") -> float:
    """Scale factor to annualize/normalize half-day volume to a full trading session."""
    if not is_half_day(d, market):
        return 1.0
    mkt = str(market or "US").upper()
    return 1.8 if mkt == "HK" else (6.5 / 3.5)


def next_trading_day(d: dt.date, market: str = "US") -> dt.date:
    """Advance date by at least one day, skipping weekends and market holidays."""
    nxt = d + dt.timedelta(days=1)
    while is_market_holiday(nxt, market):
        nxt += dt.timedelta(days=1)
    return nxt


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


def _safe_float(val: Any, digits: int = 4) -> float | None:
    if val is None:
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, digits)


def m9_hygiene(log_returns: np.ndarray) -> tuple[np.ndarray, dict[str, int]]:
    """Drop NaN/Inf and Winsorize only extreme bad-tick outliers (> 6.5*MAD, >= 35%)."""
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


def ewma_vol_series(rets: np.ndarray, lam: float = 0.94) -> np.ndarray:
    """Dynamic RiskMetrics EWMA daily volatility series."""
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


def estimate_vol_series(
    rets: np.ndarray,
    vol_model: str = "ewma",
) -> tuple[np.ndarray, float, str]:
    """
    Estimate historical daily volatility series and 1-step-ahead sigma_proj.
    Supports 'ewma' (λ=0.94) and 'garch11' (with graceful fallback to EWMA).
    """
    ewma_s = ewma_vol_series(rets, lam=0.94)
    sigma_ewma = max(float(ewma_s[-1]), 0.004) if len(ewma_s) else 0.02

    if vol_model == "garch11" and HAS_ARCH and len(rets) >= 120:
        try:
            scaled = rets[-500:] * 100.0
            am = arch_model(scaled, vol="GARCH", p=1, q=1, mean="Zero", dist="normal")
            res = am.fit(disp="off", show_warning=False)
            fc = res.forecast(horizon=5, reindex=False)
            var_mean = float(np.mean(fc.variance.values[-1]))
            sig_garch = math.sqrt(max(var_mean, 1e-8)) / 100.0
            cond_vol = np.asarray(res.conditional_volatility, dtype=float) / 100.0
            if 0.003 <= sig_garch <= 0.16 and np.all(np.isfinite(cond_vol)):
                # Stitch conditional vol onto tail of ewma_s so length matches rets
                stitched = ewma_s.copy()
                stitched[-len(cond_vol) :] = np.maximum(cond_vol, 0.004)
                return stitched, sig_garch, "garch11"
        except Exception:
            pass
    return ewma_s, sigma_ewma, "ewma"


def classify_vol_regime(vols: np.ndarray) -> str:
    """Classify current volatility into low / normal / high relative to own history."""
    if len(vols) < 20:
        return "normal"
    cur = float(vols[-1])
    p33, p67 = np.quantile(vols, [0.33, 0.67])
    if cur <= p33:
        return "low"
    if cur >= p67:
        return "high"
    return "normal"


def simulate_m9_paths(
    clean_rets: np.ndarray,
    last_price: float,
    horizon: int,
    seed: int,
    n_paths: int = 10000,
    vol_model: str = "ewma",
    block_length: int = 5,
    antithetic: bool | None = None,
    drift_shrink: float = 0.20,
    vix_val: float | None = None,
    earnings_in_horizon: bool = False,
    sigma_proj_override: float | None = None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """
    Core vectorized path generator used identically by BOTH validate_m9.py and run_forecast.py.

    Key statistical choice on antithetic variates:
    - For empirical block bootstrap (asymmetric equity returns), mirroring shocks (-z_t)
      DESTROYS negative crash skewness. So default is antithetic=False for bootstrap.
    - For symmetric Student-t fallback (short-history IPOs < 60 bars), antithetic=True
      reduces Monte Carlo variance cleanly with zero skewness distortion.
    """
    n = len(clean_rets)
    rng = np.random.default_rng(seed)
    vols, sigma_est, used_vol_model = estimate_vol_series(clean_rets, vol_model=vol_model)
    sigma_now = max(float(vols[-1]), 0.004) if len(vols) else 0.02
    sigma_proj = max(float(sigma_proj_override), 0.004) if sigma_proj_override is not None else sigma_est
    regime = classify_vol_regime(vols)

    # Conservative drift shrinkage toward 0.0 to avoid extrapolating rallies/crashes
    raw_mu = float(np.mean(clean_rets[-min(n, 60) :])) if n >= 5 else 0.0
    shrunk_mu = _clamp(drift_shrink * raw_mu, -0.0025, 0.0025)

    # Explicit VIX / Earnings tail dispersion multiplier
    tail_mult = 1.0
    if vix_val is not None and vix_val > 25.0:
        tail_mult *= _clamp(1.0 + (float(vix_val) - 25.0) * 0.012, 1.0, 1.25)
    eff_sigma = sigma_proj * tail_mult

    # Determine sampling method & antithetic usage
    if n < 60:
        sampling_method = "student_t_short_history"
        use_antithetic = True if antithetic is None else bool(antithetic)
        n_gen = max(1, n_paths // 2) if use_antithetic else n_paths
        df_t = 5.0
        scale_t = eff_sigma * math.sqrt((df_t - 2.0) / df_t)
        raw_shocks = rng.standard_t(df=df_t, size=(n_gen, horizon)) * scale_t
    else:
        sampling_method = "filtered_block_bootstrap"
        use_antithetic = False if antithetic is None else bool(antithetic)
        n_gen = max(1, n_paths // 2) if use_antithetic else n_paths
        mu_hist = float(np.mean(clean_rets))
        z = (clean_rets - mu_hist) / np.maximum(vols, 1e-4)
        z = np.clip(z, -6.5, 6.5)

        # Recency decay * Gaussian volatility-regime similarity kernel
        ages = np.arange(n - 1, -1, -1, dtype=float)
        w_rec = np.exp(-ages / 90.0)
        bw = max(float(np.std(vols)), 0.004)
        w_vol = np.exp(-0.5 * ((vols - sigma_now) / bw) ** 2)
        w_comb = np.maximum(w_rec * w_vol, 1e-8)

        blk_len = max(1, min(int(block_length), max(1, n // 4)))
        max_start = max(1, n - blk_len)
        blk_w = w_comb[:max_start]
        blk_p = blk_w / np.sum(blk_w)
        n_blks = (horizon + blk_len - 1) // blk_len
        starts = rng.choice(max_start, size=(n_gen, n_blks), replace=True, p=blk_p)

        raw_shocks = np.empty((n_gen, horizon), dtype=float)
        offs = np.arange(blk_len, dtype=int)[None, :]
        for b_i in range(n_blks):
            pos = b_i * blk_len
            take = min(blk_len, horizon - pos)
            if take <= 0:
                break
            pick_idx = np.clip(starts[:, b_i : b_i + 1] + offs[:, :take], 0, n - 1)
            raw_shocks[:, pos : pos + take] = z[pick_idx] * eff_sigma

    # Explicit historical jump/event overlay when earnings falls inside horizon
    if earnings_in_horizon and n >= 60:
        # Draw empirical large shocks (|z| >= 2.5) once per path on a random day inside horizon
        mu_hist = float(np.mean(clean_rets))
        z_all = (clean_rets - mu_hist) / np.maximum(vols, 1e-4)
        jump_pool = z_all[np.abs(z_all) >= 2.5]
        if len(jump_pool) >= 3:
            jump_vals = rng.choice(jump_pool, size=raw_shocks.shape[0], replace=True) * eff_sigma * 0.65
            jump_days = rng.integers(0, horizon, size=raw_shocks.shape[0])
            raw_shocks[np.arange(raw_shocks.shape[0]), jump_days] += jump_vals
        else:
            raw_shocks *= 1.12

    if use_antithetic:
        shocks_all = np.vstack([raw_shocks, -raw_shocks]) + shrunk_mu
    else:
        shocks_all = raw_shocks + shrunk_mu

    cum_logs = np.clip(np.cumsum(shocks_all, axis=1), -2.0, 2.0)
    sim_paths = last_price * np.exp(cum_logs)

    meta = {
        "samplingMethod": sampling_method,
        "volModel": used_vol_model,
        "volRegime": regime,
        "blockLength": int(block_length) if sampling_method == "filtered_block_bootstrap" else None,
        "antitheticUsed": use_antithetic,
        "paths": int(sim_paths.shape[0]),
        "sigmaProj": _safe_float(eff_sigma, 5),
        "shrunkMu": _safe_float(shrunk_mu, 6),
    }
    return sim_paths, meta


def run_m9_production(
    log_returns: np.ndarray,
    last_price: float,
    horizon: int,
    take_profit: float,
    stop_loss: float,
    seed: int,
    config: dict[str, Any] | None = None,
    vix_val: float | None = None,
    earnings_in_horizon: bool = False,
    sigma_proj_override: float | None = None,
    is_leveraged_etf: bool = False,
    validation_entry: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run production M9 Monte Carlo using validated per-ticker config (zero bloat JSON output)."""
    t0 = time.perf_counter()
    cfg = config or {}
    clean_rets, hygiene = m9_hygiene(log_returns)
    n = len(clean_rets)
    if n < 10 or last_price <= 0:
        return {"ret": 0.0, "probHitTP": None, "probHitSL": None, "dailyPath": [], "summary": None}

    vol_model = str(cfg.get("volModel", "ewma"))
    block_length = int(cfg.get("blockLength", 5))
    n_paths = int(cfg.get("paths", 20000))
    antithetic = cfg.get("antithetic", None)

    sim_paths, meta = simulate_m9_paths(
        clean_rets=clean_rets,
        last_price=last_price,
        horizon=horizon,
        seed=seed,
        n_paths=n_paths,
        vol_model=vol_model,
        block_length=block_length,
        antithetic=antithetic,
        vix_val=vix_val,
        earnings_in_horizon=earnings_in_horizon,
        sigma_proj_override=sigma_proj_override,
    )

    actual_paths = sim_paths.shape[0]
    q_mat = np.quantile(sim_paths, [0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95], axis=0)
    p5_arr = [_safe_float(v, 2) for v in q_mat[0]]
    p10_arr = [_safe_float(v, 2) for v in q_mat[1]]
    p50_arr = [_safe_float(v, 2) for v in q_mat[3]]
    p90_arr = [_safe_float(v, 2) for v in q_mat[5]]
    p95_arr = [_safe_float(v, 2) for v in q_mat[6]]

    term = sim_paths[:, -1]
    term_ret = (term - last_price) / last_price
    prob_pos = float(np.mean(term > last_price) * 100.0)
    prob_loss_5 = float(np.mean(term_ret < -0.05) * 100.0)
    prob_loss_10 = float(np.mean(term_ret < -0.10) * 100.0)
    prob_loss_20 = float(np.mean(term_ret < -0.20) * 100.0)

    # Monte Carlo estimation SE of probPositive (distinct from model uncertainty)
    p_frac = prob_pos / 100.0
    mc_se_prob_pos = math.sqrt(max(p_frac * (1.0 - p_frac), 0.0) / max(actual_paths, 1)) * 100.0

    var95 = float(np.quantile(term_ret, 0.05))
    tail95 = term_ret[term_ret <= var95]
    cvar95 = float(np.mean(tail95) * 100.0) if len(tail95) else 0.0

    # CVaR 99% only when statistically supportable (at least 100 tail paths and >= 120 history bars)
    cvar99 = None
    cvar99_note = None
    if n >= 120 and actual_paths >= 10000:
        var99 = float(np.quantile(term_ret, 0.01))
        tail99 = term_ret[term_ret <= var99]
        if len(tail99) >= 50:
            cvar99 = _safe_float(float(np.mean(tail99) * 100.0), 2)
    else:
        cvar99_note = "歷史樣本不足 (<120日)，不提供 CVaR 99%"

    # Intra-path peak-to-trough max drawdown
    running_max = np.maximum.accumulate(
        np.hstack([np.full((actual_paths, 1), last_price), sim_paths]), axis=1
    )[:, 1:]
    drawdowns = (sim_paths - running_max) / np.maximum(running_max, 1e-6)
    max_dd = np.min(drawdowns, axis=1) * 100.0
    med_mdd = float(np.median(max_dd))
    p95_mdd = float(np.quantile(max_dd, 0.05))

    # Barrier hit probabilities (distinct from terminal-date losses!)
    hit_tp = float(np.mean(np.max(sim_paths, axis=1) >= take_profit))
    hit_sl = float(np.mean(np.min(sim_paths, axis=1) <= stop_loss))

    low_conf = n < 120
    warn_msg = (
        f"短歷史樣本（僅 {n} 個交易日），採用保守 Student-t 抽樣，覆蓋率不可作精確保證"
        if low_conf
        else (
            "3X 槓桿 ETF 含每日重平衡及波動損耗，極端回撤風險顯著高於普通股票"
            if is_leveraged_etf
            else None
        )
    )

    # Build backward-compatible dailyPath
    cur_date = dt.date.today()
    daily_path: list[dict[str, Any]] = []
    for d in range(horizon):
        cur_date = next_trading_day(cur_date)
        daily_path.append({"day": d + 1, "date": cur_date.isoformat(), "price": p50_arr[d]})

    runtime_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    med_end = float(q_mat[3, -1])

    val_metrics = validation_entry.get("metrics") if validation_entry else None
    val_n = val_metrics.get("nFolds") if val_metrics else 0

    summary = {
        # Existing backward-compatible fields (consumed by js/app.js)
        "paths": meta["paths"],
        "samplingMode": meta["samplingMethod"],
        "runtimeMs": runtime_ms,
        "hygiene": hygiene,
        "probPositive": _safe_float(prob_pos, 1),
        "cvar95": _safe_float(cvar95, 2),
        "medianMaxDrawdown": _safe_float(med_mdd, 2),
        "p95MaxDrawdown": _safe_float(p95_mdd, 2),
        "probHitTP": _safe_float(hit_tp, 4),
        "probHitSL": _safe_float(hit_sl, 4),
        "quantiles": {
            "p5": p5_arr,
            "p10": p10_arr,
            "p50": p50_arr,
            "p90": p90_arr,
            "p95": p95_arr,
        },
        "backtest": val_metrics,
        # Additive v3.0 statistical fields
        "modelVersion": MODEL_VERSION,
        "samplingMethod": meta["samplingMethod"],
        "volModel": meta["volModel"],
        "volRegime": meta["volRegime"],
        "blockLength": meta["blockLength"],
        "antitheticUsed": meta["antitheticUsed"],
        "isLeveragedEtf": bool(is_leveraged_etf),
        "lowConfidence": bool(low_conf),
        "validationSampleWarning": warn_msg,
        "validationSampleSize": int(val_n or 0),
        "validationMetrics": val_metrics,
        "terminalQuantiles": {
            "p5": _safe_float(q_mat[0, -1], 2),
            "p10": _safe_float(q_mat[1, -1], 2),
            "p25": _safe_float(q_mat[2, -1], 2),
            "p50": _safe_float(q_mat[3, -1], 2),
            "p75": _safe_float(q_mat[4, -1], 2),
            "p90": _safe_float(q_mat[5, -1], 2),
            "p95": _safe_float(q_mat[6, -1], 2),
        },
        "probLossGt5": _safe_float(prob_loss_5, 1),
        "probLossGt10": _safe_float(prob_loss_10, 1),
        "probLossGt20": _safe_float(prob_loss_20, 1),
        "cvar99": cvar99,
        "cvar99Note": cvar99_note,
        "probTouchStopLoss": _safe_float(hit_sl, 4),
        "probTouchTakeProfit": _safe_float(hit_tp, 4),
        "mcStandardError": {
            "probPositivePct": _safe_float(mc_se_prob_pos, 2),
            "note": "僅反映模擬路徑數嘅抽樣誤差，唔代表真實市場模型誤差",
        },
    }

    return {
        "ret": _clamp((med_end - last_price) / max(last_price, 1e-6), -0.45, 0.45),
        "probHitTP": _safe_float(hit_tp, 4),
        "probHitSL": _safe_float(hit_sl, 4),
        "dailyPath": daily_path,
        "summary": summary,
    }
