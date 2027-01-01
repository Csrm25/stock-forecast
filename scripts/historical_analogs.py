"""Strictly causal, non-overlapping Historical Analog Match engine.

Pure Python stdlib (no numpy/pandas required) so it runs identically in
local checks and GitHub Actions. Always kept strictly separate from M1-M9
consensus weights (reference only, never fabricated).
"""

from __future__ import annotations

import math
import statistics
from typing import Any, Sequence


def _mean(vals: Sequence[float]) -> float:
    return sum(vals) / len(vals) if vals else 0.0


def _std(vals: Sequence[float]) -> float:
    if len(vals) < 2:
        return 0.0
    m = _mean(vals)
    var = sum((x - m) ** 2 for x in vals) / len(vals)
    return math.sqrt(var)


def _zscore(vals: Sequence[float]) -> list[float]:
    m = _mean(vals)
    s = _std(vals)
    if s < 1e-8:
        return [0.0 for _ in vals]
    return [(x - m) / s for x in vals]


def _percentile(sorted_vals: Sequence[float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return float(sorted_vals[0])
    pos = max(0.0, min(1.0, q)) * (len(sorted_vals) - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(sorted_vals[lo])
    frac = pos - lo
    return float(sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac)


def _max_drawdown_pct(prices: Sequence[float]) -> float:
    if not prices:
        return 0.0
    peak = prices[0]
    worst = 0.0
    for p in prices:
        if p > peak:
            peak = p
        if peak > 0:
            dd = ((p - peak) / peak) * 100.0
            if dd < worst:
                worst = dd
    return round(worst, 2)


def compute_historical_analogs(
    closes: Sequence[float],
    dates: Sequence[str],
    horizon_days: int = 10,
    window: int = 20,
    top_k: int = 8,
    min_matches: int = 5,
) -> dict[str, Any]:
    """Find top non-overlapping historical return/vol analogs causally.

    Strict causality & zero overlap:
    - Query pattern uses the trailing `window` bars ending at `len(closes)-1`.
    - Candidate windows end at index `end_idx` where
      `end_idx + horizon_days < len(closes) - window` so neither the
      matched window nor its forward outcome overlaps the query window.
    - Selected candidates are separated by at least `window + horizon_days`.
    """
    n = min(len(closes), len(dates))
    horizon = max(1, int(horizon_days))
    win = max(5, int(window))

    def _insufficient(found: int = 0) -> dict[str, Any]:
        return {
            "status": "insufficient_history",
            "label": "歷史參考（非保證）",
            "includedInConsensus": False,
            "windowDays": win,
            "horizonDays": horizon,
            "matchedCount": found,
            "message": "歷史樣本不足，暫無可靠相似段",
            "matches": [],
        }

    # Need enough history for query + at least min_matches separated forward windows
    if n < win + horizon + win + 1:
        return _insufficient(0)

    clean_closes = [float(x) for x in closes[:n]]
    clean_dates = [str(d) for d in dates[:n]]

    rets: list[float] = []
    for i in range(1, n):
        p0 = max(clean_closes[i - 1], 1e-9)
        p1 = max(clean_closes[i], 1e-9)
        rets.append(math.log(p1 / p0))

    # Query window: last `win` returns (indices n-win .. n-1 in closes)
    q_rets = rets[-win:]
    q_z = _zscore(q_rets)
    q_vol = max(_std(q_rets), 1e-5)

    # Normalized current path ending at 0.0%
    q_end_price = max(clean_closes[-1], 1e-9)
    current_path_pct = [
        round(((clean_closes[i] / q_end_price) - 1.0) * 100.0, 2)
        for i in range(n - win, n)
    ]

    # Candidate end index `end_idx` (in closes array)
    # Candidate returns span `rets[end_idx - win : end_idx]` (length win)
    # Forward prices span `clean_closes[end_idx : end_idx + horizon + 1]`
    max_end = (n - win - 1) - horizon
    min_end = win
    if max_end < min_end:
        return _insufficient(0)

    scored: list[tuple[float, int]] = []
    for end_idx in range(min_end, max_end + 1):
        c_rets = rets[end_idx - win : end_idx]
        if len(c_rets) != win:
            continue
        c_vol = max(_std(c_rets), 1e-5)
        c_z = _zscore(c_rets)
        rmse = math.sqrt(sum((a - b) ** 2 for a, b in zip(c_z, q_z)) / win)
        vol_pen = 0.5 * abs(math.log(c_vol / q_vol))
        dist = rmse + vol_pen
        scored.append((dist, end_idx))

    scored.sort(key=lambda pair: pair[0])

    # Greedy non-overlapping selection
    chosen: list[tuple[float, int]] = []
    min_gap = win + horizon
    for dist, end_idx in scored:
        if all(abs(end_idx - prev_idx) >= min_gap for _, prev_idx in chosen):
            chosen.append((dist, end_idx))
            if len(chosen) >= top_k:
                break

    if len(chosen) < min_matches:
        return _insufficient(len(chosen))

    matches: list[dict[str, Any]] = []
    fwd_rets: list[float] = []
    fwd_dds: list[float] = []
    fwd_paths: list[list[float]] = []

    for dist, end_idx in chosen:
        base_p = max(clean_closes[end_idx], 1e-9)
        fwd_slice = clean_closes[end_idx : end_idx + horizon + 1]
        fwd_ret = ((fwd_slice[-1] / base_p) - 1.0) * 100.0
        dd = _max_drawdown_pct(fwd_slice)
        # Forward relative path (horizon points: day 1..horizon)
        rel_fwd = [round(((p / base_p) - 1.0) * 100.0, 2) for p in fwd_slice[1:]]
        fwd_rets.append(fwd_ret)
        fwd_dds.append(dd)
        fwd_paths.append(rel_fwd)

        # Similarity score in [0, 100] (monotonic transform of distance)
        sim = round(100.0 / (1.0 + dist), 1)
        matches.append(
            {
                "startDate": clean_dates[end_idx - win + 1],
                "endDate": clean_dates[end_idx],
                "fwdEndDate": clean_dates[end_idx + horizon],
                "forwardReturnPct": round(fwd_ret, 2),
                "maxDrawdownPct": dd,
                "similarityScore": sim,
                "pathPct": rel_fwd,
            }
        )

    sorted_fwd = sorted(fwd_rets)
    up_count = sum(1 for r in fwd_rets if r > 0)
    median_path = [
        round(statistics.median(path[d] for path in fwd_paths), 2)
        for d in range(horizon)
    ]

    return {
        "status": "ok",
        "label": "歷史參考（非保證）",
        "includedInConsensus": False,
        "windowDays": win,
        "horizonDays": horizon,
        "matchedCount": len(matches),
        "upPct": round((up_count / len(matches)) * 100.0, 1),
        "medianReturnPct": round(_percentile(sorted_fwd, 0.5), 2),
        "p25ReturnPct": round(_percentile(sorted_fwd, 0.25), 2),
        "p75ReturnPct": round(_percentile(sorted_fwd, 0.75), 2),
        "worstDrawdownPct": round(min(fwd_dds), 2),
        "currentPathPct": current_path_pct,
        "medianPathPct": median_path,
        "matches": matches,
    }
