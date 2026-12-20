#!/usr/bin/env python3
"""
Standalone Walk-Forward Calibration & Research Script for M9 Monte Carlo v3.0.

Reads:  config/watchlist.json + live yfinance 2y OHLCV
Writes: data/m9_validation.json

- Uses scripts/m9_engine.py directly so validation & production share identical math.
- Evaluates vol models (EWMA vs GARCH(1,1)), block lengths (3, 5, 10, 20), and
  antithetic variates (False vs True) on identical chronological walk-forward folds.
- Separates Monte Carlo estimation SE (10k/20k/50k convergence) from model uncertainty.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import sys
import time
import warnings
from pathlib import Path
from typing import Any

import numpy as np
import yfinance as yf

sys.path.insert(0, str(Path(__file__).resolve().parent))
import m9_engine as m9

warnings.filterwarnings("ignore")

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "config" / "watchlist.json"
OUTPUT_PATH = ROOT / "data" / "m9_validation.json"
HORIZON = 21
STEP = 10  # ~2-week stride
EMBARGO = 5  # embargo gap between train end and eval window start


def evaluate_variant(
    clean_rets: np.ndarray,
    vol_model: str,
    block_length: int,
    antithetic: bool,
    seed: int,
    eval_paths: int = 2500,
) -> dict[str, Any] | None:
    """Chronological purged walk-forward evaluation on identical historical windows."""
    n = len(clean_rets)
    min_train = 120
    if n < min_train + EMBARGO + HORIZON + 20:
        return None

    in_10_90 = 0
    in_5_95 = 0
    below_5 = 0
    pred_cvar95_list: list[float] = []
    real_tail_losses: list[float] = []
    regime_hits: dict[str, list[int]] = {"low": [], "normal": [], "high": []}
    fold_skews: list[float] = []
    n_folds = 0

    for end_idx in range(min_train, n - EMBARGO - HORIZON + 1, STEP):
        past = clean_rets[:end_idx]
        future = clean_rets[end_idx + EMBARGO : end_idx + EMBARGO + HORIZON]
        real_ret = float(math.exp(float(np.sum(future))) - 1.0)

        sim_paths, meta = m9.simulate_m9_paths(
            clean_rets=past,
            last_price=100.0,
            horizon=HORIZON,
            seed=seed + end_idx,
            n_paths=eval_paths,
            vol_model=vol_model,
            block_length=block_length,
            antithetic=antithetic,
        )
        term_ret = (sim_paths[:, -1] - 100.0) / 100.0
        p5, p10, p90, p95 = np.quantile(term_ret, [0.05, 0.10, 0.90, 0.95])
        tail95 = term_ret[term_ret <= p5]
        pred_cvar95_list.append(float(np.mean(tail95)) if len(tail95) else float(p5))

        hit_80 = 1 if p10 <= real_ret <= p90 else 0
        in_10_90 += hit_80
        in_5_95 += 1 if p5 <= real_ret <= p95 else 0
        if real_ret < p5:
            below_5 += 1
            real_tail_losses.append(real_ret)

        regime = meta.get("volRegime", "normal")
        regime_hits.setdefault(regime, []).append(hit_80)

        # Track simulated skewness to verify antithetic doesn't erase crash asymmetry
        s_std = float(np.std(term_ret))
        if s_std > 1e-8:
            skew = float(np.mean(((term_ret - np.mean(term_ret)) / s_std) ** 3))
            fold_skews.append(skew)
        n_folds += 1

    if n_folds == 0:
        return None

    cov_80 = (in_10_90 / n_folds) * 100.0
    cov_90 = (in_5_95 / n_folds) * 100.0
    breach_5 = (below_5 / n_folds) * 100.0
    cal_loss = abs(cov_80 - 80.0) + abs(cov_90 - 90.0) + 1.5 * abs(breach_5 - 5.0)
    eff_indep = max(1, (n - min_train - EMBARGO) // HORIZON)

    regime_cov = {
        k: round(float(np.mean(v)) * 100.0, 1) for k, v in regime_hits.items() if v
    }

    return {
        "volModel": vol_model,
        "blockLength": block_length,
        "antithetic": antithetic,
        "nFolds": int(n_folds),
        "effectiveIndependentPeriods": int(eff_indep),
        "evalHorizon": HORIZON,
        "coverageP10P90": round(cov_80, 1),
        "coverageP5P95": round(cov_90, 1),
        "breachBelowP5": round(breach_5, 1),
        "avgPredictedCvar95Pct": round(float(np.mean(pred_cvar95_list)) * 100.0, 2),
        "realizedTailShortfallPct": round(float(np.mean(real_tail_losses)) * 100.0, 2) if real_tail_losses else None,
        "avgSkewness": round(float(np.mean(fold_skews)), 3) if fold_skews else None,
        "regimeCoverageP10P90": regime_cov,
        "calibrationScore": round(cal_loss, 2),
    }


def run_convergence_check(clean_rets: np.ndarray, last_price: float, seed: int) -> list[dict[str, Any]]:
    """Measure Monte Carlo estimation SE at 10k, 20k, and 50k paths."""
    out = []
    for n_p in (10000, 20000, 50000):
        t0 = time.perf_counter()
        sim_paths, _ = m9.simulate_m9_paths(
            clean_rets=clean_rets,
            last_price=last_price,
            horizon=HORIZON,
            seed=seed,
            n_paths=n_p,
            vol_model="ewma",
            block_length=5,
            antithetic=False,
        )
        rt = round((time.perf_counter() - t0) * 1000.0, 1)
        term = (sim_paths[:, -1] - last_price) / last_price
        p5, p50, p95 = np.quantile(term, [0.05, 0.50, 0.95])
        prob_pos = float(np.mean(term > 0))
        mc_se = math.sqrt(prob_pos * (1.0 - prob_pos) / n_p) * 100.0
        out.append(
            {
                "paths": n_p,
                "probPositivePct": round(prob_pos * 100.0, 2),
                "mcSeProbPosPct": round(mc_se, 3),
                "p5Pct": round(float(p5) * 100.0, 2),
                "p50Pct": round(float(p50) * 100.0, 2),
                "p95Pct": round(float(p95) * 100.0, 2),
                "runtimeMs": rt,
            }
        )
    return out


def main() -> int:
    with CONFIG_PATH.open("r", encoding="utf-8") as f:
        cfg = json.load(f)
    tickers = cfg.get("tickers", [])

    candidates = [
        ("ewma", 3, False),
        ("ewma", 5, False),
        ("ewma", 10, False),
        ("ewma", 20, False),
        ("garch11", 5, False),
        ("ewma", 5, True),  # antithetic skewness/variance ablation
    ]

    results: dict[str, Any] = {}
    convergence: dict[str, Any] = {}

    print(f"[validate_m9] Evaluating {len(tickers)} tickers across {len(candidates)} variants...")
    for entry in tickers:
        sym = entry["symbol"].upper()
        is_lev = abs(float(entry.get("leverage", 1))) > 1.0
        try:
            df = yf.Ticker(sym).history(period="2y", auto_adjust=True)
        except Exception:
            df = None

        if df is None or df.empty or len(df) < 150:
            n_bars = 0 if df is None or df.empty else len(df)
            print(f"  -> {sym}: insufficient history ({n_bars} bars) -> Student-t fallback, lowConfidence=True")
            results[sym] = {
                "isLeveragedEtf": is_lev,
                "historyBars": n_bars,
                "lowConfidence": True,
                "winningConfig": {
                    "volModel": "ewma",
                    "blockLength": 5,
                    "antithetic": True,
                    "paths": 20000,
                },
                "metrics": None,
                "rejected": [],
                "note": "短歷史樣本，保留保守 Student-t fallback",
            }
            continue

        close = df["Close"].dropna().to_numpy(dtype=float)
        log_rets = np.diff(np.log(close))
        clean_rets, hygiene = m9.m9_hygiene(log_rets)
        seed = sum(ord(ch) for ch in sym) + 2026

        scored = []
        for vm, bl, anti in candidates:
            m = evaluate_variant(clean_rets, vm, bl, anti, seed=seed)
            if m:
                scored.append(m)

        if not scored:
            continue

        scored.sort(key=lambda x: x["calibrationScore"])
        best = scored[0]
        rejected = scored[1:]

        print(
            f"  -> {sym:5s} BEST: {best['volModel']} blk={best['blockLength']} anti={best['antithetic']} "
            f"| cov10-90={best['coverageP10P90']}% cov5-95={best['coverageP5P95']}% "
            f"breach5={best['breachBelowP5']}% skew={best['avgSkewness']} (n={best['nFolds']})"
        )

        results[sym] = {
            "isLeveragedEtf": is_lev,
            "historyBars": int(len(df)),
            "hygiene": hygiene,
            "lowConfidence": best["nFolds"] < 15,
            "winningConfig": {
                "volModel": best["volModel"],
                "blockLength": best["blockLength"],
                "antithetic": best["antithetic"],
                "paths": 20000,
            },
            "metrics": best,
            "rejected": rejected,
        }

        if sym in ("AAPL", "SOXL"):
            convergence[sym] = run_convergence_check(clean_rets, float(close[-1]), seed=seed)

    payload = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "modelVersion": m9.MODEL_VERSION,
        "horizon": HORIZON,
        "embargoDays": EMBARGO,
        "strideDays": STEP,
        "tickers": results,
        "convergence": convergence,
    }

    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with OUTPUT_PATH.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2, allow_nan=False)

    print(f"[validate_m9] Wrote {OUTPUT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
