#!/usr/bin/env python3
"""Independent Gemini challenger forecast engine (M10_geminiMacro).

Security & reliability contract:
- Reads GEMINI_API_KEY strictly from environment (GitHub Actions Secret).
- Never modifies M1-M9 outputs or live ensemble weights (shadow mode: weight=0.0).
- On missing key, SDK import error, or API failure, keeps existing
  data/ai-m10-forecasts.json untouched and exits 0.
- Uses Gemini Embeddings cosine similarity (when data/ai-lesson-embeddings.json
  exists) to inject top-3 similar historical mistake warnings as grounding context.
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
OUTPUT_PATH = DATA_DIR / "ai-m10-forecasts.json"
LESSONS_PATH = DATA_DIR / "ai-lessons.json"
EMBEDDINGS_PATH = DATA_DIR / "ai-lesson-embeddings.json"
DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"
EMBED_MODEL = os.environ.get("GEMINI_EMBED_MODEL", "gemini-embedding-2").strip() or "gemini-embedding-2"
EMBED_DIM = 768

M10_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "predictions": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "market": {"type": "string", "enum": ["US", "HK", "FX"]},
                    "symbol": {"type": "string"},
                    "targetPrice": {"type": "number"},
                    "predictedHigh": {"type": "number"},
                    "predictedLow": {"type": "number"},
                    "direction": {"type": "string", "enum": ["bullish", "bearish", "neutral"]},
                    "confidence": {"type": "number"},
                    "keyCatalysts": {"type": "array", "items": {"type": "string"}},
                    "invalidationConditions": {"type": "array", "items": {"type": "string"}},
                    "rationale": {"type": "string"},
                },
                "required": [
                    "market",
                    "symbol",
                    "targetPrice",
                    "predictedHigh",
                    "predictedLow",
                    "direction",
                    "confidence",
                    "keyCatalysts",
                    "invalidationConditions",
                    "rationale",
                ],
            },
        }
    },
    "required": ["predictions"],
}


def load_json(path: Path, default: Any = None) -> Any:
    if not path.exists():
        return {} if default is None else default
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, json.JSONDecodeError):
        return {} if default is None else default


def _num(val: Any) -> float | None:
    try:
        if val is None or isinstance(val, bool):
            return None
        f = float(val)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except (TypeError, ValueError):
        return None


def _cosine_similarity(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return -1.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na <= 0.0 or nb <= 0.0:
        return -1.0
    return dot / (na * nb)


def _write_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-m10-", suffix=".json", dir=str(path.parent))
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


def _retrieve_similar_lessons(client: Any, query_text: str, top_k: int = 3) -> list[dict[str, Any]]:
    lessons_doc = load_json(LESSONS_PATH, {"lessons": []})
    embed_doc = load_json(EMBEDDINGS_PATH, {"items": []})
    lessons = lessons_doc.get("lessons") if isinstance(lessons_doc, dict) else []
    embed_items = embed_doc.get("items") if isinstance(embed_doc, dict) else []
    if not lessons or not embed_items:
        return []
    if embed_doc.get("model") != EMBED_MODEL or embed_doc.get("dimensions") != EMBED_DIM:
        return []

    by_id = {str(x.get("id")): x for x in lessons if isinstance(x, dict) and x.get("id")}
    try:
        from google.genai import types

        resp = client.models.embed_content(
            model=EMBED_MODEL,
            contents=f"task: search result | query: {query_text}",
            config=types.EmbedContentConfig(output_dimensionality=EMBED_DIM),
        )
        q_vec = list(resp.embeddings[0].values)
    except Exception as exc:
        print(f"[m10] Embedding query skipped ({type(exc).__name__}: {exc})")
        return []

    scored: list[tuple[float, dict[str, Any]]] = []
    for item in embed_items:
        if not isinstance(item, dict):
            continue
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
            "symbol": l.get("symbol"),
            "market": l.get("market"),
            "regime": l.get("regime"),
            "similarity": round(sim, 3),
            "lesson": l.get("lesson"),
            "bandHint": l.get("bandHint"),
        }
        for sim, l in scored[:top_k]
    ]


def _build_m10_inputs() -> tuple[dict[str, Any], dict[str, tuple[float, float]]]:
    """Build compact grounded inputs and safe price bounds per (market, symbol)."""
    us = load_json(DATA_DIR / "forecasts_us.json", {})
    hk = load_json(DATA_DIR / "forecasts_hk.json", {})
    fx = load_json(DATA_DIR / "fx.json", {})
    items: list[dict[str, Any]] = []
    bounds: dict[tuple[str, str], tuple[float, float]] = {}

    for market_code, pack in (("US", us), ("HK", hk)):
        for t in pack.get("tickers") or []:
            if not isinstance(t, dict) or t.get("status") != "ok":
                continue
            sym = str(t.get("symbol") or "")
            lp = _num(t.get("lastPrice"))
            if not sym or lp is None or lp <= 0:
                continue
            dvol = _num(t.get("dailyVolPct")) or 2.0
            h_days = int(t.get("holdDays") or 21)
            max_move = min(0.55, max(0.08, (dvol / 100.0) * math.sqrt(h_days) * 2.5))
            bounds[(market_code, sym)] = (lp * (1.0 - max_move), lp * (1.0 + max_move))
            models_brief = {
                mk: {
                    "targetPrice": mv.get("targetPrice"),
                    "predictedLow": mv.get("predictedLow"),
                    "predictedHigh": mv.get("predictedHigh"),
                    "expectedReturnPct": mv.get("expectedReturnPct"),
                    "direction": mv.get("direction"),
                }
                for mk, mv in (t.get("models") or {}).items()
                if isinstance(mv, dict) and mv.get("targetPrice") is not None
            }
            news = ((t.get("signals") or {}).get("newsSentiment") or {})
            top_hl = [h.get("title") for h in (news.get("topHeadlines") or [])[:3] if isinstance(h, dict) and h.get("title")]
            items.append(
                {
                    "market": market_code,
                    "symbol": sym,
                    "name": t.get("name"),
                    "lastPrice": lp,
                    "holdDays": h_days,
                    "dailyVolPct": dvol,
                    "regimeLabel": t.get("regimeLabel"),
                    "flags": t.get("flags") or [],
                    "m1ToM9ConsensusTarget": t.get("targetPrice"),
                    "m1ToM9PredictedLow": t.get("predictedLow"),
                    "m1ToM9PredictedHigh": t.get("predictedHigh"),
                    "models": models_brief,
                    "newsScore": news.get("score"),
                    "topHeadlines": top_hl,
                    "earnings": (t.get("signals") or {}).get("earnings"),
                }
            )

    for pair_key, p in (fx.get("pairs") or {}).items():
        if not isinstance(p, dict) or p.get("status") != "ok":
            continue
        lp = _num(p.get("rate") or p.get("lastPrice"))
        if lp is None or lp <= 0:
            continue
        dvol = _num(p.get("dailyVolPct")) or 0.5
        h_days = int(p.get("holdDays") or 10)
        max_move = min(0.15, max(0.02, (dvol / 100.0) * math.sqrt(h_days) * 2.5))
        bounds[("FX", str(pair_key))] = (lp * (1.0 - max_move), lp * (1.0 + max_move))
        models_brief = {
            mk: {
                "targetPrice": mv.get("targetPrice"),
                "predictedLow": mv.get("predictedLow"),
                "predictedHigh": mv.get("predictedHigh"),
                "expectedReturnPct": mv.get("expectedReturnPct"),
            }
            for mk, mv in (p.get("models") or {}).items()
            if isinstance(mv, dict) and mv.get("targetPrice") is not None
        }
        items.append(
            {
                "market": "FX",
                "symbol": str(pair_key),
                "name": p.get("label") or pair_key,
                "lastPrice": lp,
                "holdDays": h_days,
                "dailyVolPct": dvol,
                "m1ToM9ConsensusTarget": p.get("targetPrice"),
                "m1ToM9PredictedLow": p.get("predictedLow"),
                "m1ToM9PredictedHigh": p.get("predictedHigh"),
                "models": models_brief,
            }
        )

    payload = {
        "macro": {
            "cnnFearGreed": us.get("cnnFearGreed"),
            "macroRegime": us.get("macroRegime"),
            "macroLiquidity": us.get("macroLiquidity"),
            "fxMacro": fx.get("macro"),
        },
        "assets": items,
    }
    return payload, bounds


def main() -> int:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[m10] GEMINI_API_KEY is not set; skipping M10_geminiMacro generation gracefully.")
        return 0

    try:
        from google import genai
    except ImportError as exc:
        print(f"[m10] google-genai SDK not installed ({exc}); keeping existing ai-m10-forecasts.json.")
        return 0

    grounding, bounds = _build_m10_inputs()
    if not grounding["assets"]:
        print("[m10] No active assets found; skipping.")
        return 0

    client = genai.Client(api_key=api_key)
    macro = grounding["macro"]
    mr = macro.get("macroRegime") or {}
    fg = macro.get("cnnFearGreed") or {}
    query_text = (
        f"US10Y {mr.get('tnx10y')} DXY {mr.get('dxy')} VIX {mr.get('vix')} "
        f"FearGreed {fg.get('score')} {fg.get('rating')} techCaution={mr.get('techCautionFlag')}"
    )
    similar_risks = _retrieve_similar_lessons(client, query_text, top_k=3)
    grounding["similarHistoricalMistakes"] = similar_risks

    prompt = (
        "你係獨立嘅 AI 挑戰者量化模型 M10_geminiMacro（目前為影子模式 Shadow Mode，唔會覆蓋 M1–M9）。\n"
        "請只根據以下 JSON 入面嘅真實價格、M1–M9 個別預測、宏觀環境（DXY、US10Y、F&G）、新聞標題、"
        "以及過往相似失誤提醒，為每一隻股票/外匯對獨立輸出預測。\n\n"
        "【嚴格規則】\n"
        "1. 必須保留 `predictedLow <= targetPrice <= predictedHigh`，且唔可以偏離 `lastPrice` 合理波動範圍。\n"
        "2. 唔可以作假新聞、假數據或未提供嘅日期。\n"
        "3. `rationale`、`keyCatalysts`、`invalidationConditions` 請用簡潔香港廣東話（繁體中文）。\n"
        "4. 每個資產嘅 `market` 同 `symbol` 必須同輸入完全一致。\n\n"
        f"輸入數據：\n{json.dumps(grounding, ensure_ascii=False)}"
    )

    try:
        interaction = client.interactions.create(
            model=DEFAULT_MODEL,
            input=prompt,
            store=False,
            response_format={
                "type": "text",
                "mime_type": "application/json",
                "schema": M10_SCHEMA,
            },
        )
        raw_text = (interaction.output_text or "").strip()
        if not raw_text:
            raise ValueError("Empty output_text from Gemini API")
        parsed = json.loads(raw_text)
        preds = parsed.get("predictions") if isinstance(parsed, dict) else []
        if not isinstance(preds, list):
            raise ValueError("predictions must be a list")
    except Exception as exc:
        print(f"[m10] Gemini generation failed ({type(exc).__name__}: {exc}); keeping existing ai-m10-forecasts.json.")
        return 0

    markets_out: dict[str, dict[str, Any]] = {"US": {}, "HK": {}, "FX": {}}
    kept = 0
    for p in preds:
        if not isinstance(p, dict):
            continue
        mkt = str(p.get("market") or "").upper()
        sym = str(p.get("symbol") or "").strip()
        if (mkt, sym) not in bounds:
            continue
        lo_b, hi_b = bounds[(mkt, sym)]
        digits = 4 if mkt == "FX" else 2
        tp = _num(p.get("targetPrice"))
        p_lo = _num(p.get("predictedLow"))
        p_hi = _num(p.get("predictedHigh"))
        if tp is None or p_lo is None or p_hi is None:
            continue
        tp = max(lo_b, min(hi_b, tp))
        p_lo = max(lo_b * 0.92, min(tp, p_lo))
        p_hi = min(hi_b * 1.08, max(tp, p_hi))
        mid = (p_lo + p_hi) / 2.0
        rng_pct = ((p_hi - p_lo) / max(mid, 1e-9)) * 100.0
        conf = max(5.0, min(95.0, _num(p.get("confidence")) or 50.0))

        markets_out[mkt][sym] = {
            "modelKey": "M10_geminiMacro",
            "mode": "shadow",
            "activeWeight": 0.0,
            "targetPrice": round(tp, digits),
            "predictedLow": round(p_lo, digits),
            "predictedHigh": round(p_hi, digits),
            "midPrice": round(mid, digits),
            "expectedRangePct": round(rng_pct, 2),
            "highLowMethod": "gemini_shadow_macro",
            "direction": str(p.get("direction") or "neutral"),
            "confidence": round(conf, 1),
            "keyCatalysts": [str(x).strip() for x in (p.get("keyCatalysts") or []) if str(x).strip()][:4],
            "invalidationConditions": [str(x).strip() for x in (p.get("invalidationConditions") or []) if str(x).strip()][:4],
            "rationale": str(p.get("rationale") or "").strip(),
        }
        kept += 1

    out_doc = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "model": DEFAULT_MODEL,
        "modelKey": "M10_geminiMacro",
        "mode": "shadow",
        "activeWeight": 0.0,
        "requiredSamples": 30,
        "similarHistoricalMistakes": similar_risks,
        "markets": markets_out,
    }
    _write_atomic(OUTPUT_PATH, out_doc)
    print(f"[m10] Wrote {OUTPUT_PATH.relative_to(ROOT)} ({kept} shadow predictions across US/HK/FX).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
