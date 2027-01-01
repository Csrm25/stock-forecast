#!/usr/bin/env python3
"""Generate data/ai-summary.json using the Gemini Interactions API.

Security & resilience contract:
- Reads GEMINI_API_KEY strictly from the environment (GitHub Actions Secret).
- Never logs, prints, or persists any secret value.
- On missing key, API failure, or invalid output, keeps any existing
  data/ai-summary.json untouched and exits 0 so the main pipeline never fails.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
OUTPUT_PATH = DATA_DIR / "ai-summary.json"
DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"

OUTPUT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "dailyBrief": {
            "type": "array",
            "items": {"type": "string"},
            "description": "3-5 crisp Hong Kong Cantonese bullets covering biggest movers across US/HK/FX, macro backdrop (10Y yield, DXY, F&G), and top risk to watch.",
        },
        "tickerExplainers": {
            "type": "array",
            "description": "Plain-Cantonese explainers ONLY for tickers with highDivergence=true or a big move.",
            "items": {
                "type": "object",
                "properties": {
                    "ticker": {"type": "string"},
                    "market": {"type": "string", "enum": ["US", "HK", "FX"]},
                    "summary": {"type": "string"},
                    "bullCase": {"type": "string"},
                    "bearCase": {"type": "string"},
                },
                "required": ["ticker", "market", "summary", "bullCase", "bearCase"],
            },
        },
        "catalystWatch": {
            "type": "array",
            "description": "Upcoming earnings or major macro events within 14-30 days paired with implied move if provided.",
            "items": {
                "type": "object",
                "properties": {
                    "symbol": {"type": "string"},
                    "event": {"type": "string"},
                    "date": {"type": "string"},
                    "daysAway": {"type": "integer"},
                    "impliedMovePct": {"type": ["number", "null"]},
                    "note": {"type": "string"},
                },
                "required": ["symbol", "event", "date", "daysAway", "impliedMovePct", "note"],
            },
        },
        "invalidationAlerts": {
            "type": "array",
            "description": "Alerts ONLY for provided invalidationCandidates (breached stopLoss/takeProfit, falling knife, or high-vol regime shift).",
            "items": {
                "type": "object",
                "properties": {
                    "symbol": {"type": "string"},
                    "type": {"type": "string", "enum": ["stopLoss", "takeProfit", "regime", "fallingKnife"]},
                    "severity": {"type": "string", "enum": ["high", "medium", "info"]},
                    "message": {"type": "string"},
                },
                "required": ["symbol", "type", "severity", "message"],
            },
        },
        "weeklyLearningRecap": {
            "type": "object",
            "properties": {
                "headline": {"type": "string"},
                "bestModels": {"type": "array", "items": {"type": "string"}},
                "worstModels": {"type": "array", "items": {"type": "string"}},
                "rsChallengerNote": {"type": "string"},
                "summary": {"type": "string"},
            },
            "required": ["headline", "bestModels", "worstModels", "rsChallengerNote", "summary"],
        },
    },
    "required": [
        "dailyBrief",
        "tickerExplainers",
        "catalystWatch",
        "invalidationAlerts",
        "weeklyLearningRecap",
    ],
}


def load_json(name: str) -> dict[str, Any]:
    path = DATA_DIR / name
    if not path.exists():
        return {}
    try:
        with path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
            return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[ai-summary] Warning: failed to read {name}: {exc}")
        return {}


def _num(val: Any) -> float | None:
    try:
        if val is None or isinstance(val, bool):
            return None
        return float(val)
    except (TypeError, ValueError):
        return None


def _day_change_pct(item: dict[str, Any]) -> float | None:
    direct = _num(item.get("dayChangePct"))
    if direct is not None:
        return round(direct, 2)
    hist = item.get("recentHistory") or []
    if isinstance(hist, list) and hist:
        last = hist[-1]
        if isinstance(last, dict):
            ch = _num(last.get("changePct"))
            if ch is not None:
                return round(ch, 2)
    return None


def _is_divergent(item: dict[str, Any]) -> bool:
    if item.get("highDivergence") is True:
        return True
    flags = item.get("flags") or []
    if isinstance(flags, list) and any("分歧" in str(f) for f in flags):
        return True
    return False


def _summarize_models(models: dict[str, Any]) -> dict[str, Any]:
    bull: list[str] = []
    bear: list[str] = []
    neutral: list[str] = []
    spread_vals: list[float] = []
    details: dict[str, Any] = {}
    for mk, mv in (models or {}).items():
        if not isinstance(mv, dict):
            continue
        er = _num(mv.get("expectedReturnPct"))
        direction = str(mv.get("direction") or "neutral")
        if er is not None:
            spread_vals.append(er)
        if direction == "bullish":
            bull.append(mk)
        elif direction == "bearish":
            bear.append(mk)
        else:
            neutral.append(mk)
        details[mk] = {
            "expectedReturnPct": round(er, 2) if er is not None else None,
            "direction": direction,
        }
    return {
        "bullish": bull,
        "bearish": bear,
        "neutral": neutral,
        "minExpectedPct": round(min(spread_vals), 2) if spread_vals else None,
        "maxExpectedPct": round(max(spread_vals), 2) if spread_vals else None,
        "byModel": details,
    }


def build_grounding_payload() -> tuple[dict[str, Any], dict[str, str | None]]:
    us = load_json("forecasts_us.json")
    hk = load_json("forecasts_hk.json")
    fx = load_json("fx.json")
    rec_us = load_json("records_us.json")
    mw_us = load_json("model_weights_us.json")
    mw_hk = load_json("model_weights_hk.json")
    mw_fx = load_json("model_weights_fx.json")

    watermark: dict[str, str | None] = {
        "forecasts_us": us.get("generatedAt"),
        "forecasts_hk": hk.get("generatedAt"),
        "fx": fx.get("generatedAt") or fx.get("updatedAt"),
        "records_us": rec_us.get("updatedAt"),
        "model_weights_us": mw_us.get("updatedAt"),
        "model_weights_hk": mw_hk.get("updatedAt"),
        "model_weights_fx": mw_fx.get("updatedAt"),
    }

    movers: list[dict[str, Any]] = []
    explainer_candidates: list[dict[str, Any]] = []
    catalysts: list[dict[str, Any]] = []
    seen_macro_events: set[tuple[str, str]] = set()
    invalidation_candidates: list[dict[str, Any]] = []
    latest_prices_us: dict[str, float] = {}
    rs_samples: list[dict[str, Any]] = []

    for market_code, pack in (("US", us), ("HK", hk)):
        for t in pack.get("tickers") or []:
            if not isinstance(t, dict) or t.get("status") != "ok":
                continue
            sym = str(t.get("symbol") or "")
            if not sym:
                continue
            last_price = _num(t.get("lastPrice"))
            if market_code == "US" and last_price is not None:
                latest_prices_us[sym] = last_price
            day_chg = _day_change_pct(t)
            exp_ret = _num(t.get("expectedReturnPct"))
            divergent = _is_divergent(t)
            big_move = (day_chg is not None and abs(day_chg) >= 2.5) or (
                exp_ret is not None and abs(exp_ret) >= 5.0
            )
            entry = {
                "symbol": sym,
                "name": t.get("name") or sym,
                "market": market_code,
                "lastPrice": round(last_price, 2) if last_price is not None else None,
                "dayChangePct": day_chg,
                "expectedReturnPct": round(exp_ret, 2) if exp_ret is not None else None,
                "holdDays": t.get("holdDays"),
                "direction": t.get("direction"),
                "confidence": _num(t.get("confidence")),
                "regimeLabel": t.get("regimeLabel"),
                "highDivergence": divergent,
                "flags": t.get("flags") or [],
            }
            movers.append(entry)

            if divergent or big_move:
                explainer_candidates.append(
                    {
                        **entry,
                        "stopLoss": _num(t.get("stopLoss")),
                        "takeProfit": _num(t.get("takeProfit")),
                        "models": _summarize_models(t.get("models") or {}),
                    }
                )

            signals = t.get("signals") or {}
            earn = signals.get("earnings") or {}
            opt = signals.get("options") or {}
            days_away = earn.get("daysAway")
            if isinstance(days_away, int) and 0 <= days_away <= 30 and earn.get("date"):
                catalysts.append(
                    {
                        "symbol": sym,
                        "market": market_code,
                        "event": f"{sym} 業績公布",
                        "date": earn.get("date"),
                        "daysAway": days_away,
                        "impliedMovePct": _num(opt.get("impliedMovePct")),
                        "optionsExpiry": opt.get("expiry"),
                    }
                )

            for mev in signals.get("macroEventsInHorizon") or []:
                if not isinstance(mev, dict):
                    continue
                mdays = mev.get("daysAway")
                mdate = str(mev.get("date") or "")
                mlabel = str(mev.get("label") or mev.get("type") or "")
                if isinstance(mdays, int) and 0 <= mdays <= 30 and mdate and mlabel:
                    key = (mdate, mlabel)
                    if key not in seen_macro_events:
                        seen_macro_events.add(key)
                        catalysts.append(
                            {
                                "symbol": "MACRO",
                                "market": market_code,
                                "event": mlabel,
                                "date": mdate,
                                "daysAway": mdays,
                                "impliedMovePct": None,
                                "optionsExpiry": None,
                            }
                        )

            regime = str(t.get("regimeLabel") or "").lower()
            if regime in ("high_vol", "crash", "selloff"):
                invalidation_candidates.append(
                    {
                        "symbol": sym,
                        "market": market_code,
                        "type": "regime",
                        "regimeLabel": t.get("regimeLabel"),
                        "lastPrice": last_price,
                    }
                )
            if t.get("fallingKnife") is True:
                invalidation_candidates.append(
                    {
                        "symbol": sym,
                        "market": market_code,
                        "type": "fallingKnife",
                        "lastPrice": last_price,
                        "stopLoss": _num(t.get("stopLoss")),
                    }
                )

            ch = signals.get("rsChallenger") or {}
            if isinstance(ch, dict) and ch:
                rs_samples.append(
                    {
                        "symbol": sym,
                        "market": market_code,
                        "modeLabel": ch.get("modeLabel") or "影子模式",
                        "settledSamples": ch.get("settledSamples", 0),
                        "requiredSamples": ch.get("requiredSamples", 30),
                    }
                )

    for pair_key, p in (fx.get("pairs") or {}).items():
        if not isinstance(p, dict) or p.get("status") != "ok":
            continue
        day_chg = _num(p.get("dayChangePct"))
        exp_ret = _num(p.get("expectedReturnPct"))
        divergent = bool(p.get("highDivergence"))
        entry = {
            "symbol": str(pair_key),
            "name": p.get("label") or pair_key,
            "market": "FX",
            "lastPrice": _num(p.get("rate") or p.get("lastPrice")),
            "dayChangePct": round(day_chg, 2) if day_chg is not None else None,
            "expectedReturnPct": round(exp_ret, 2) if exp_ret is not None else None,
            "holdDays": p.get("holdDays"),
            "direction": "bullish" if (exp_ret or 0) > 0.2 else ("bearish" if (exp_ret or 0) < -0.2 else "neutral"),
            "highDivergence": divergent,
        }
        movers.append(entry)
        if divergent or (day_chg is not None and abs(day_chg) >= 1.0):
            explainer_candidates.append({**entry, "models": _summarize_models(p.get("models") or {})})

    # Check active US ledger predictions against latest prices for TP/SL breaches
    breached_seen: set[tuple[str, str]] = set()
    for r in rec_us.get("records") or []:
        if not isinstance(r, dict) or r.get("status") == "graded":
            continue
        sym = str(r.get("symbol") or "")
        cur_p = latest_prices_us.get(sym)
        sl = _num(r.get("stopLoss"))
        tp = _num(r.get("takeProfit"))
        if cur_p is None:
            continue
        if sl is not None and cur_p <= sl and (sym, "stopLoss") not in breached_seen:
            breached_seen.add((sym, "stopLoss"))
            invalidation_candidates.append(
                {
                    "symbol": sym,
                    "market": "US",
                    "type": "stopLoss",
                    "recordId": r.get("id"),
                    "checkpoint": r.get("checkpoint"),
                    "lastPrice": cur_p,
                    "stopLoss": sl,
                }
            )
        if tp is not None and cur_p >= tp and (sym, "takeProfit") not in breached_seen:
            breached_seen.add((sym, "takeProfit"))
            invalidation_candidates.append(
                {
                    "symbol": sym,
                    "market": "US",
                    "type": "takeProfit",
                    "recordId": r.get("id"),
                    "checkpoint": r.get("checkpoint"),
                    "lastPrice": cur_p,
                    "takeProfit": tp,
                }
            )

    graded_records = [
        r for r in (rec_us.get("records") or []) if isinstance(r, dict) and r.get("status") == "graded"
    ]
    lb = mw_us.get("leaderboard") or {}
    sorted_by_mae = sorted(
        [(k, v) for k, v in lb.items() if isinstance(v, dict) and _num(v.get("maePct")) is not None],
        key=lambda item: float(item[1]["maePct"]),
    )

    rs_total = len(rs_samples)
    rs_max_settled = max((int(x.get("settledSamples") or 0) for x in rs_samples), default=0)
    rs_required = max((int(x.get("requiredSamples") or 30) for x in rs_samples), default=30)

    payload: dict[str, Any] = {
        "dataWatermark": watermark,
        "macro": {
            "cnnFearGreed": us.get("cnnFearGreed"),
            "macroRegime": us.get("macroRegime"),
            "macroLiquidity": us.get("macroLiquidity"),
            "fxMacro": fx.get("macro"),
        },
        "movers": movers,
        "explainerCandidates": explainer_candidates,
        "catalysts": sorted(catalysts, key=lambda c: c["daysAway"]),
        "invalidationCandidates": invalidation_candidates,
        "learningRecap": {
            "usGradedCount": len(graded_records),
            "usActiveCount": rec_us.get("activeCount"),
            "usGradedDaysCount": mw_us.get("gradedDaysCount"),
            "usEnsembleMaePct": mw_us.get("ensembleMaePct"),
            "usBaselineMaePct": mw_us.get("baselineMaePct"),
            "usLeaderboardSortedByMae": [
                {
                    "model": k,
                    "sampleSize": v.get("sampleSize"),
                    "maePct": v.get("maePct"),
                    "hitRatePct": round(float(v["hitRate"]) * 100, 1) if _num(v.get("hitRate")) is not None else None,
                }
                for k, v in sorted_by_mae
            ],
            "rsChallengerSummary": {
                "trackedCount": rs_total,
                "maxSettledSamples": rs_max_settled,
                "requiredSamples": rs_required,
                "mode": "shadow",
            },
        },
    }
    return payload, watermark


def _build_prompt(grounding: dict[str, Any]) -> str:
    return (
        "你係一個嚴謹嘅香港量化研究助理。請只根據以下 JSON 入面提供嘅真實數據，"
        "用自然地道嘅香港廣東話（繁體中文）撰寫每日摘要、分歧解讀、催化劑提示、風險失效警報同埋每週學習回顧。\n\n"
        "【極嚴格規則】\n"
        "1. 只可以引用下面 JSON 入面出現過嘅數字、價格、百分比、代號同日期；絕對唔可以自己作價、作升跌幅、作未提供嘅日期或者未提供嘅新聞。\n"
        "2. 語氣簡潔、客觀、容易喺手機睇明；避免保證回報或者買賣指令。\n"
        "3. `dailyBrief` 提供 3 至 5 條精簡重點（涵蓋美股/港股/外匯最顯著異動、宏觀背景 10Y 債息 / DXY / 恐懼貪婪指數、同埋最值得留意嘅風險）。\n"
        "4. `tickerExplainers` 只為 `explainerCandidates` 入面出現嘅代號解釋點解 M1–M9 會出現分歧（或大波動），並寫出睇好/睇淡關鍵條件。\n"
        "5. `catalystWatch` 只列出 `catalysts` 入面未來 14–30 日嘅業績或宏觀事件，如有 `impliedMovePct` 就一併列出。\n"
        "6. `invalidationAlerts` 只列出 `invalidationCandidates` 入面真正觸發咗嘅項目（如果該陣列係空，就返回空陣列 []）。\n"
        "7. `weeklyLearningRecap` 必須根據 `learningRecap` 入面嘅真實已評分紀錄（例如 US gradedCount、MAE、命中率、最佳/最差模型同 RS 挑戰者影子模式進度）作精簡總結。\n\n"
        f"以下是唯一可引用嘅數據：\n{json.dumps(grounding, ensure_ascii=False)}"
    )


def _normalize_output(raw: dict[str, Any], model_name: str, watermark: dict[str, str | None]) -> dict[str, Any]:
    daily_brief = [str(x).strip() for x in (raw.get("dailyBrief") or []) if str(x).strip()][:5]

    explainers_map: dict[str, dict[str, str]] = {}
    raw_explainers = raw.get("tickerExplainers") or []
    if isinstance(raw_explainers, list):
        for item in raw_explainers:
            if not isinstance(item, dict):
                continue
            tk = str(item.get("ticker") or "").strip()
            if not tk:
                continue
            explainers_map[tk] = {
                "market": str(item.get("market") or "US"),
                "summary": str(item.get("summary") or "").strip(),
                "bullCase": str(item.get("bullCase") or "").strip(),
                "bearCase": str(item.get("bearCase") or "").strip(),
            }
    elif isinstance(raw_explainers, dict):
        for tk, item in raw_explainers.items():
            if isinstance(item, dict):
                explainers_map[str(tk)] = {
                    "market": str(item.get("market") or "US"),
                    "summary": str(item.get("summary") or "").strip(),
                    "bullCase": str(item.get("bullCase") or "").strip(),
                    "bearCase": str(item.get("bearCase") or "").strip(),
                }

    catalysts = [c for c in (raw.get("catalystWatch") or []) if isinstance(c, dict)]
    alerts = [a for a in (raw.get("invalidationAlerts") or []) if isinstance(a, dict)]
    recap = raw.get("weeklyLearningRecap") if isinstance(raw.get("weeklyLearningRecap"), dict) else {}

    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "model": model_name,
        "dataWatermark": watermark,
        "dailyBrief": daily_brief,
        "tickerExplainers": explainers_map,
        "catalystWatch": catalysts,
        "invalidationAlerts": alerts,
        "weeklyLearningRecap": {
            "headline": str(recap.get("headline") or "").strip(),
            "bestModels": [str(x).strip() for x in (recap.get("bestModels") or []) if str(x).strip()],
            "worstModels": [str(x).strip() for x in (recap.get("worstModels") or []) if str(x).strip()],
            "rsChallengerNote": str(recap.get("rsChallengerNote") or "").strip(),
            "summary": str(recap.get("summary") or "").strip(),
        },
    }


def _write_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-summary-", suffix=".json", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def main() -> int:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[ai-summary] GEMINI_API_KEY is not set; skipping AI summary generation gracefully.")
        return 0

    grounding, watermark = build_grounding_payload()
    if not grounding.get("movers"):
        print("[ai-summary] No forecast movers found; skipping AI summary generation.")
        return 0

    try:
        from google import genai
    except ImportError as exc:
        print(f"[ai-summary] google-genai SDK not installed ({exc}); keeping existing ai-summary.json.")
        return 0

    prompt = _build_prompt(grounding)

    try:
        client = genai.Client(api_key=api_key)
        interaction = client.interactions.create(
            model=DEFAULT_MODEL,
            input=prompt,
            store=False,
            response_format={
                "type": "text",
                "mime_type": "application/json",
                "schema": OUTPUT_SCHEMA,
            },
        )
        raw_text = (interaction.output_text or "").strip()
        if not raw_text:
            raise ValueError("Empty output_text returned from Gemini API")
        parsed = json.loads(raw_text)
        if not isinstance(parsed, dict):
            raise ValueError("Gemini output JSON is not an object")
    except Exception as exc:
        print(f"[ai-summary] Gemini API generation failed ({type(exc).__name__}: {exc}); keeping existing ai-summary.json.")
        return 0

    final_doc = _normalize_output(parsed, DEFAULT_MODEL, watermark)
    try:
        _write_atomic(OUTPUT_PATH, final_doc)
    except OSError as exc:
        print(f"[ai-summary] Failed to write {OUTPUT_PATH}: {exc}")
        return 0

    print(
        f"[ai-summary] Generated {OUTPUT_PATH.relative_to(ROOT)} using {DEFAULT_MODEL} "
        f"(brief={len(final_doc['dailyBrief'])}, explainers={len(final_doc['tickerExplainers'])}, "
        f"catalysts={len(final_doc['catalystWatch'])}, alerts={len(final_doc['invalidationAlerts'])})."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
