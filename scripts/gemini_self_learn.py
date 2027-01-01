#!/usr/bin/env python3
"""Self-learning post-mortem + Gemini Embeddings RAG + unified ai-summary.json generator.

Produces/updates:
- data/ai-lessons.json             (append-only Hong Kong Cantonese post-mortem lessons)
- data/ai-lesson-embeddings.json   (compact Gemini Embeddings vectors for cosine similarity)
- data/ai-summary.json             (dailyBrief, tickerExplainers, invalidationAlerts,
                                    similarRisks, weeklyLearningRecap with Range Coverage % & M10)

Security & reliability contract:
- Reads GEMINI_API_KEY strictly from environment (GitHub Actions Secret).
- Never modifies M1-M9 outputs or live ensemble weights.
- On missing key, SDK import error, or API failure, preserves existing files and exits 0.
"""

from __future__ import annotations

import json
import math
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
LESSONS_PATH = DATA_DIR / "ai-lessons.json"
EMBEDDINGS_PATH = DATA_DIR / "ai-lesson-embeddings.json"
SUMMARY_PATH = DATA_DIR / "ai-summary.json"
M10_PATH = DATA_DIR / "ai-m10-forecasts.json"

DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"
EMBED_MODEL = os.environ.get("GEMINI_EMBED_MODEL", "gemini-embedding-2").strip() or "gemini-embedding-2"
EMBED_DIM = 768

LESSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "lessons": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "market": {"type": "string", "enum": ["US", "HK", "FX"]},
                    "symbol": {"type": "string"},
                    "worstModel": {"type": "string"},
                    "regime": {"type": "string"},
                    "probableCause": {"type": "string"},
                    "bandHint": {"type": "string", "enum": ["too_narrow", "too_wide", "calibrated"]},
                    "lesson": {"type": "string"},
                },
                "required": ["id", "market", "symbol", "worstModel", "regime", "probableCause", "bandHint", "lesson"],
            },
        }
    },
    "required": ["lessons"],
}

SUMMARY_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "dailyBrief": {"type": "array", "items": {"type": "string"}},
        "tickerExplainers": {
            "type": "array",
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
                "rangeCoverageNote": {"type": "string"},
                "m10VsEnsembleNote": {"type": "string"},
                "rsChallengerNote": {"type": "string"},
                "summary": {"type": "string"},
            },
            "required": [
                "headline",
                "bestModels",
                "worstModels",
                "rangeCoverageNote",
                "m10VsEnsembleNote",
                "rsChallengerNote",
                "summary",
            ],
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


def load_json(path: Path, default: Any = None) -> Any:
    if not path.exists():
        return {} if default is None else default
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, json.JSONDecodeError):
        return {} if default is None else default


def _write_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-learn-", suffix=".json", dir=str(path.parent))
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


def _cosine_similarity(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return -1.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na <= 0.0 or nb <= 0.0:
        return -1.0
    return dot / (na * nb)


def _find_unlearned_misses(existing_ids: set[str], limit: int = 8) -> list[dict[str, Any]]:
    """Select newly settled big misses or High/Low band breaches across US/HK/FX."""
    candidates: list[dict[str, Any]] = []
    for market_code, fn in (("US", "records_us.json"), ("HK", "records_hk.json"), ("FX", "records_fx.json")):
        rec_doc = load_json(DATA_DIR / fn, {"records": []})
        for r in rec_doc.get("records") or []:
            if not isinstance(r, dict) or r.get("status") != "graded" or not r.get("grade"):
                continue
            rid = str(r.get("id") or "")
            if not rid or rid in existing_ids:
                continue
            g = r["grade"]
            abs_err = float(g.get("absErrorPct") or 0.0)
            rng_hit = g.get("rangeHit")
            miss_flag = abs_err >= (1.5 if market_code == "FX" else 4.0) or rng_hit is False or g.get("directionHit") is False
            if not miss_flag:
                continue
            mg = g.get("modelGrades") or {}
            worst_mk = None
            worst_err = -1.0
            for mk, mv in mg.items():
                if isinstance(mv, dict) and mv.get("absErrPct") is not None:
                    e = float(mv["absErrPct"])
                    if e > worst_err:
                        worst_err = e
                        worst_mk = mk
            candidates.append(
                {
                    "id": rid,
                    "market": market_code,
                    "symbol": r.get("symbol"),
                    "forecastDate": r.get("forecastDate"),
                    "endDate": r.get("endDate"),
                    "startPrice": r.get("startPrice"),
                    "targetPrice": r.get("targetPrice"),
                    "actualEndPrice": g.get("actualEndPrice"),
                    "actualLow": g.get("actualLow"),
                    "actualHigh": g.get("actualHigh"),
                    "predictedLow": r.get("predictedLow"),
                    "predictedHigh": r.get("predictedHigh"),
                    "absErrorPct": abs_err,
                    "directionHit": g.get("directionHit"),
                    "rangeHit": rng_hit,
                    "rangeWidthError": g.get("rangeWidthError"),
                    "worstModel": worst_mk,
                    "worstModelAbsErrPct": round(worst_err, 2) if worst_err >= 0 else None,
                }
            )
    candidates.sort(key=lambda x: float(x.get("absErrorPct") or 0.0), reverse=True)
    return candidates[:limit]


def _update_lessons_and_embeddings(client: Any) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    lessons_doc = load_json(LESSONS_PATH, {"lessons": []})
    lessons: list[dict[str, Any]] = list(lessons_doc.get("lessons") or [])
    existing_ids = {str(x.get("id")) for x in lessons if isinstance(x, dict) and x.get("id")}

    misses = _find_unlearned_misses(existing_ids, limit=8)
    new_lessons: list[dict[str, Any]] = []
    if misses:
        prompt = (
            "你係香港量化模型覆盤助理。以下係最近結算出現大誤差、方向估錯、或者突破預測 High/Low 區間嘅真實紀錄。\n"
            "請為每一筆紀錄寫一個簡潔嘅香港廣東話（繁體中文）覆盤教訓（`lesson` 限 1–2 句）。\n"
            "【嚴格規則】只引用下面 JSON 嘅數字同代號；絕對唔可以作假原因或未提供嘅新聞。`id` 必須同輸入完全一致。\n"
            f"紀錄：\n{json.dumps(misses, ensure_ascii=False)}"
        )
        try:
            interaction = client.interactions.create(
                model=DEFAULT_MODEL,
                input=prompt,
                store=False,
                response_format={
                    "type": "text",
                    "mime_type": "application/json",
                    "schema": LESSON_SCHEMA,
                },
            )
            parsed = json.loads((interaction.output_text or "").strip())
            now_iso = datetime.now(timezone.utc).isoformat()
            for item in (parsed.get("lessons") or []):
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                lid = str(item["id"])
                if lid in existing_ids:
                    continue
                entry = {
                    "id": lid,
                    "createdAt": now_iso,
                    "market": str(item.get("market") or "US"),
                    "symbol": str(item.get("symbol") or ""),
                    "worstModel": str(item.get("worstModel") or ""),
                    "regime": str(item.get("regime") or ""),
                    "probableCause": str(item.get("probableCause") or ""),
                    "bandHint": str(item.get("bandHint") or "calibrated"),
                    "lesson": str(item.get("lesson") or ""),
                }
                lessons.append(entry)
                new_lessons.append(entry)
                existing_ids.add(lid)
        except Exception as exc:
            print(f"[self-learn] Lesson generation skipped ({type(exc).__name__}: {exc})")

    if new_lessons or not LESSONS_PATH.exists():
        _write_atomic(
            LESSONS_PATH,
            {
                "updatedAt": datetime.now(timezone.utc).isoformat(),
                "totalLessons": len(lessons),
                "lessons": lessons[-120:],
            },
        )

    # Update embeddings idempotently for lessons not yet embedded
    embed_doc = load_json(EMBEDDINGS_PATH, {"model": EMBED_MODEL, "dimensions": EMBED_DIM, "items": []})
    if embed_doc.get("model") != EMBED_MODEL or embed_doc.get("dimensions") != EMBED_DIM:
        embed_items: list[dict[str, Any]] = []
    else:
        embed_items = list(embed_doc.get("items") or [])
    embedded_ids = {str(x.get("id")) for x in embed_items if isinstance(x, dict) and x.get("id")}

    from google.genai import types

    embedded_added = 0
    for l in lessons[-40:]:
        lid = str(l.get("id") or "")
        if not lid or lid in embedded_ids:
            continue
        doc_text = (
            f"title: {l.get('market')} {l.get('symbol')} {l.get('regime')} | "
            f"text: {l.get('lesson')} {l.get('probableCause')} band={l.get('bandHint')}"
        )
        try:
            resp = client.models.embed_content(
                model=EMBED_MODEL,
                contents=doc_text,
                config=types.EmbedContentConfig(output_dimensionality=EMBED_DIM),
            )
            vec = [round(float(v), 5) for v in resp.embeddings[0].values]
            embed_items.append({"id": lid, "vector": vec})
            embedded_ids.add(lid)
            embedded_added += 1
        except Exception as exc:
            print(f"[self-learn] Embedding skipped for {lid} ({type(exc).__name__}: {exc})")
            break

    if embedded_added > 0 or not EMBEDDINGS_PATH.exists():
        _write_atomic(
            EMBEDDINGS_PATH,
            {
                "updatedAt": datetime.now(timezone.utc).isoformat(),
                "model": EMBED_MODEL,
                "dimensions": EMBED_DIM,
                "items": embed_items[-120:],
            },
        )

    return lessons, embed_items


def _retrieve_similar_risks(client: Any, lessons: list[dict[str, Any]], embed_items: list[dict[str, Any]], query_text: str) -> list[dict[str, Any]]:
    if not lessons or not embed_items:
        return []
    by_id = {str(x.get("id")): x for x in lessons if isinstance(x, dict) and x.get("id")}
    try:
        from google.genai import types

        resp = client.models.embed_content(
            model=EMBED_MODEL,
            contents=f"task: search result | query: {query_text}",
            config=types.EmbedContentConfig(output_dimensionality=EMBED_DIM),
        )
        q_vec = [float(v) for v in resp.embeddings[0].values]
    except Exception as exc:
        print(f"[self-learn] Similarity query skipped ({type(exc).__name__}: {exc})")
        return []

    scored: list[tuple[float, dict[str, Any]]] = []
    for item in embed_items:
        lid = str(item.get("id") or "")
        vec = item.get("vector")
        if lid not in by_id or not isinstance(vec, list):
            continue
        sim = _cosine_similarity(q_vec, [float(v) for v in vec])
        if sim > 0.0:
            scored.append((sim, by_id[lid]))
    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [
        {
            "id": l.get("id"),
            "market": l.get("market"),
            "symbol": l.get("symbol"),
            "regime": l.get("regime"),
            "similarity": round(sim, 3),
            "bandHint": l.get("bandHint"),
            "lesson": l.get("lesson"),
        }
        for sim, l in scored[:3]
    ]


def _generate_unified_summary(client: Any, similar_risks: list[dict[str, Any]]) -> None:
    us = load_json(DATA_DIR / "forecasts_us.json", {})
    hk = load_json(DATA_DIR / "forecasts_hk.json", {})
    fx = load_json(DATA_DIR / "fx.json", {})
    mw_us = load_json(DATA_DIR / "model_weights_us.json", {})
    mw_hk = load_json(DATA_DIR / "model_weights_hk.json", {})
    mw_fx = load_json(DATA_DIR / "model_weights_fx.json", {})
    m10 = load_json(M10_PATH, {})
    rec_us = load_json(DATA_DIR / "records_us.json", {})

    watermark = {
        "forecasts_us": us.get("generatedAt"),
        "forecasts_hk": hk.get("generatedAt"),
        "fx": fx.get("generatedAt") or fx.get("updatedAt"),
        "records_us": rec_us.get("updatedAt"),
        "model_weights_us": mw_us.get("updatedAt"),
        "model_weights_hk": mw_hk.get("updatedAt"),
        "model_weights_fx": mw_fx.get("updatedAt"),
        "ai_m10": m10.get("generatedAt"),
    }

    movers: list[dict[str, Any]] = []
    catalysts: list[dict[str, Any]] = []
    invalidations: list[dict[str, Any]] = []
    latest_us: dict[str, float] = {}
    m10_markets = (m10.get("markets") or {}) if isinstance(m10, dict) else {}

    for mkt, pack in (("US", us), ("HK", hk)):
        for t in pack.get("tickers") or []:
            if not isinstance(t, dict) or t.get("status") != "ok":
                continue
            sym = str(t.get("symbol") or "")
            if mkt == "US" and t.get("lastPrice") is not None:
                latest_us[sym] = float(t["lastPrice"])
            m10_e = (m10_markets.get(mkt) or {}).get(sym)
            movers.append(
                {
                    "market": mkt,
                    "symbol": sym,
                    "name": t.get("name"),
                    "lastPrice": t.get("lastPrice"),
                    "expectedReturnPct": t.get("expectedReturnPct"),
                    "targetPrice": t.get("targetPrice"),
                    "predictedLow": t.get("predictedLow"),
                    "predictedHigh": t.get("predictedHigh"),
                    "direction": t.get("direction"),
                    "flags": t.get("flags") or [],
                    "m10Target": m10_e.get("targetPrice") if isinstance(m10_e, dict) else None,
                    "m10Direction": m10_e.get("direction") if isinstance(m10_e, dict) else None,
                }
            )
            earn = (t.get("signals") or {}).get("earnings") or {}
            opt = (t.get("signals") or {}).get("options") or {}
            da = earn.get("daysAway")
            if isinstance(da, int) and 0 <= da <= 30 and earn.get("date"):
                catalysts.append(
                    {
                        "symbol": sym,
                        "event": f"{sym} 業績公布",
                        "date": earn["date"],
                        "daysAway": da,
                        "impliedMovePct": opt.get("impliedMovePct"),
                    }
                )
            if str(t.get("regimeLabel") or "").lower() in ("high_vol", "crash", "selloff"):
                invalidations.append({"symbol": sym, "type": "regime", "regime": t.get("regimeLabel")})

    for pk, p in (fx.get("pairs") or {}).items():
        if not isinstance(p, dict) or p.get("status") != "ok":
            continue
        m10_e = (m10_markets.get("FX") or {}).get(pk)
        movers.append(
            {
                "market": "FX",
                "symbol": pk,
                "name": p.get("label"),
                "lastPrice": p.get("rate"),
                "dayChangePct": p.get("dayChangePct"),
                "expectedReturnPct": p.get("expectedReturnPct"),
                "predictedLow": p.get("predictedLow"),
                "predictedHigh": p.get("predictedHigh"),
                "m10Target": m10_e.get("targetPrice") if isinstance(m10_e, dict) else None,
            }
        )

    for r in rec_us.get("records") or []:
        if not isinstance(r, dict) or r.get("status") == "graded":
            continue
        sym = str(r.get("symbol") or "")
        cur_p = latest_us.get(sym)
        if cur_p is None:
            continue
        if r.get("stopLoss") is not None and cur_p <= float(r["stopLoss"]):
            invalidations.append({"symbol": sym, "type": "stopLoss", "lastPrice": cur_p, "stopLoss": r["stopLoss"]})
        elif r.get("takeProfit") is not None and cur_p >= float(r["takeProfit"]):
            invalidations.append({"symbol": sym, "type": "takeProfit", "lastPrice": cur_p, "takeProfit": r["takeProfit"]})

    grounding = {
        "macro": {"cnnFearGreed": us.get("cnnFearGreed"), "macroRegime": us.get("macroRegime"), "fxMacro": fx.get("macro")},
        "movers": movers,
        "catalysts": sorted(catalysts, key=lambda c: c["daysAway"]),
        "invalidationCandidates": invalidations[:12],
        "similarRisks": similar_risks,
        "learningMetrics": {
            "US": {
                "gradedCount": rec_us.get("gradedCount"),
                "ensembleMaePct": mw_us.get("ensembleMaePct"),
                "ensembleRangeCoveragePct": mw_us.get("ensembleRangeCoveragePct"),
                "baselineMaePct": mw_us.get("baselineMaePct"),
                "leaderboard": mw_us.get("leaderboard"),
                "M10_geminiMacro": (mw_us.get("shadowChallengers") or {}).get("M10_geminiMacro"),
            },
            "HK": {
                "ensembleMaePct": mw_hk.get("ensembleMaePct"),
                "ensembleRangeCoveragePct": mw_hk.get("ensembleRangeCoveragePct"),
                "M10_geminiMacro": (mw_hk.get("shadowChallengers") or {}).get("M10_geminiMacro"),
            },
            "FX": {
                "ensembleMaePct": mw_fx.get("ensembleMaePct"),
                "ensembleRangeCoveragePct": mw_fx.get("ensembleRangeCoveragePct"),
                "M10_geminiMacro": (mw_fx.get("shadowChallengers") or {}).get("M10_geminiMacro"),
            },
        },
    }

    prompt = (
        "你係香港量化研究助理。請只根據以下 JSON 入面嘅真實數據，用自然地道嘅香港廣東話（繁體中文）"
        "生成每日摘要、M1–M9 與 M10_geminiMacro 分歧解讀、風險失效警報，以及每週學習回顧（特別要寫出 Range Coverage % 同埋 M10 影子模式對比 M1–M9 嘅進度）。\n"
        "【極嚴格規則】絕對唔可以作未提供嘅價格、百分比、日期或新聞。\n"
        f"數據：\n{json.dumps(grounding, ensure_ascii=False)}"
    )

    interaction = client.interactions.create(
        model=DEFAULT_MODEL,
        input=prompt,
        store=False,
        response_format={
            "type": "text",
            "mime_type": "application/json",
            "schema": SUMMARY_SCHEMA,
        },
    )
    raw = json.loads((interaction.output_text or "").strip())
    explainers_map: dict[str, dict[str, str]] = {}
    for item in (raw.get("tickerExplainers") or []):
        if isinstance(item, dict) and item.get("ticker"):
            explainers_map[str(item["ticker"]).strip()] = {
                "market": str(item.get("market") or "US"),
                "summary": str(item.get("summary") or "").strip(),
                "bullCase": str(item.get("bullCase") or "").strip(),
                "bearCase": str(item.get("bearCase") or "").strip(),
            }

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "model": DEFAULT_MODEL,
        "embedModel": EMBED_MODEL,
        "dataWatermark": watermark,
        "dailyBrief": [str(x).strip() for x in (raw.get("dailyBrief") or []) if str(x).strip()][:5],
        "tickerExplainers": explainers_map,
        "catalystWatch": [c for c in (raw.get("catalystWatch") or []) if isinstance(c, dict)],
        "invalidationAlerts": [a for a in (raw.get("invalidationAlerts") or []) if isinstance(a, dict)],
        "similarRisks": similar_risks,
        "weeklyLearningRecap": raw.get("weeklyLearningRecap") if isinstance(raw.get("weeklyLearningRecap"), dict) else {},
    }
    _write_atomic(SUMMARY_PATH, out)
    print(
        f"[self-learn] Wrote {SUMMARY_PATH.relative_to(ROOT)} "
        f"(brief={len(out['dailyBrief'])}, explainers={len(explainers_map)}, similarRisks={len(similar_risks)})."
    )


def main() -> int:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[self-learn] GEMINI_API_KEY is not set; skipping self-learning loop gracefully.")
        return 0

    try:
        from google import genai
    except ImportError as exc:
        print(f"[self-learn] google-genai SDK not installed ({exc}); preserving existing ai-*.json.")
        return 0

    client = genai.Client(api_key=api_key)
    try:
        lessons, embed_items = _update_lessons_and_embeddings(client)
        us = load_json(DATA_DIR / "forecasts_us.json", {})
        mr = us.get("macroRegime") or {}
        fg = us.get("cnnFearGreed") or {}
        query = f"US10Y {mr.get('tnx10y')} DXY {mr.get('dxy')} VIX {mr.get('vix')} FearGreed {fg.get('score')} {fg.get('rating')}"
        similar_risks = _retrieve_similar_risks(client, lessons, embed_items, query)
        _generate_unified_summary(client, similar_risks)
    except Exception as exc:
        print(f"[self-learn] Self-learning loop failed ({type(exc).__name__}: {exc}); preserving existing ai-*.json.")
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
