#!/usr/bin/env python3
"""Module 1: Gemini Google Search Grounding Daily Brief (data/ai-summary.json).

Security & resilience contract:
- Reads GEMINI_API_KEY strictly from environment (GitHub Actions Secret).
- Extracts verbatim grounded source URLs from google_search_result / url annotations.
- Explicitly forbids Mainland China / Simplified Chinese news sources.
- On missing key, rate limit, or API failure, keeps existing data/ai-summary.json and exits 0.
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
SUMMARY_PATH = DATA_DIR / "ai-summary.json"
DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"

BRIEF_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "dailyBrief": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "text": {"type": "string"},
                    "verified": {"type": "boolean"},
                    "sources": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": {"type": "string"},
                                "url": {"type": "string"},
                            },
                            "required": ["title", "url"],
                        },
                    },
                },
                "required": ["text", "verified", "sources"],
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
                    "note": {"type": "string"},
                    "verified": {"type": "boolean"},
                    "sourceUrl": {"type": ["string", "null"]},
                },
                "required": ["symbol", "event", "date", "note", "verified", "sourceUrl"],
            },
        },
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
        "invalidationAlerts": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "symbol": {"type": "string"},
                    "type": {"type": "string"},
                    "severity": {"type": "string", "enum": ["high", "medium", "info"]},
                    "message": {"type": "string"},
                },
                "required": ["symbol", "type", "severity", "message"],
            },
        },
    },
    "required": ["dailyBrief", "catalystWatch", "tickerExplainers", "invalidationAlerts"],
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
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-grounded-", suffix=".json", dir=str(path.parent))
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


def _extract_grounding_sources(interaction: Any) -> list[dict[str, str]]:
    """Collect verbatim source URLs from google_search_result steps or annotations."""
    sources: list[dict[str, str]] = []
    seen: set[str] = set()
    for step in getattr(interaction, "steps", None) or []:
        if getattr(step, "type", None) == "google_search_result":
            for item in getattr(step, "result", None) or []:
                url = getattr(item, "url", None) or (item.get("url") if isinstance(item, dict) else None)
                title = getattr(item, "title", None) or (item.get("title") if isinstance(item, dict) else None) or url
                if url and str(url).startswith("http") and url not in seen:
                    seen.add(str(url))
                    sources.append({"title": str(title), "url": str(url)})
        for content in getattr(step, "content", None) or []:
            for ann in getattr(content, "annotations", None) or []:
                url = getattr(ann, "url", None) or (ann.get("url") if isinstance(ann, dict) else None)
                title = getattr(ann, "title", None) or (ann.get("title") if isinstance(ann, dict) else None) or url
                if url and str(url).startswith("http") and url not in seen:
                    seen.add(str(url))
                    sources.append({"title": str(title), "url": str(url)})
    return sources[:20]


def main() -> int:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[grounded-brief] GEMINI_API_KEY is not set; skipping gracefully.")
        return 0

    try:
        from google import genai
    except ImportError as exc:
        print(f"[grounded-brief] google-genai SDK missing ({exc}); skipping gracefully.")
        return 0

    us = load_json(DATA_DIR / "forecasts_us.json", {})
    hk = load_json(DATA_DIR / "forecasts_hk.json", {})
    fx = load_json(DATA_DIR / "fx.json", {})
    existing = load_json(SUMMARY_PATH, {})

    us_syms = [t.get("symbol") for t in (us.get("tickers") or []) if t.get("status") == "ok"]
    hk_syms = [f"{t.get('symbol')} ({t.get('name')})" for t in (hk.get("tickers") or []) if t.get("status") == "ok"]
    fx_pairs = [k for k, v in (fx.get("pairs") or {}).items() if isinstance(v, dict) and v.get("status") == "ok"]

    context = {
        "usWatchlist": us_syms,
        "hkWatchlist": hk_syms,
        "fxWatchlist": fx_pairs,
        "macro": {
            "cnnFearGreed": us.get("cnnFearGreed"),
            "macroRegime": us.get("macroRegime"),
            "fxMacro": fx.get("macro"),
        },
        "movers": [
            {
                "symbol": t.get("symbol"),
                "lastPrice": t.get("lastPrice"),
                "expectedReturnPct": t.get("expectedReturnPct"),
                "flags": t.get("flags") or [],
            }
            for t in (us.get("tickers") or []) + (hk.get("tickers") or [])
            if t.get("status") == "ok"
        ],
    }

    prompt = (
        "你係專業香港量化研究助理。請使用 Google Search Grounding 搜尋今日最新催化劑、業績新聞、"
        "FOMC/宏觀頭條同外匯驅動因素（美股/港股/外匯觀察名單見下）。\n\n"
        "【嚴格來源與誠實規則】\n"
        "1. 絕對唔准引用中國大陸或簡體中文新聞網站；只接受國際主流英文財經、SEC/官方機構或香港繁體財經來源。\n"
        "2. 每一條 `dailyBrief` 重點必須附上搜尋到嘅真實來源連結（`sources`），如未能確認來源必須設 `verified: false`。\n"
        "3. 用自然香港廣東話（繁體中文），精簡客觀，唔可以作未提供嘅價格或百分比。\n\n"
        f"觀察名單與模型數據：\n{json.dumps(context, ensure_ascii=False)}"
    )

    try:
        client = genai.Client(api_key=api_key)
        interaction = client.interactions.create(
            model=DEFAULT_MODEL,
            input=prompt,
            store=False,
            tools=[{"type": "google_search"}],
            response_format={
                "type": "text",
                "mime_type": "application/json",
                "schema": BRIEF_SCHEMA,
            },
        )
        raw = json.loads((interaction.output_text or "").strip())
        grounded_sources = _extract_grounding_sources(interaction)
    except Exception as exc:
        print(f"[grounded-brief] Failed ({type(exc).__name__}: {exc}); preserving existing ai-summary.json.")
        return 0

    explainers_map: dict[str, dict[str, str]] = {}
    for item in raw.get("tickerExplainers") or []:
        if isinstance(item, dict) and item.get("ticker"):
            explainers_map[str(item["ticker"]).strip()] = {
                "market": str(item.get("market") or "US"),
                "summary": str(item.get("summary") or "").strip(),
                "bullCase": str(item.get("bullCase") or "").strip(),
                "bearCase": str(item.get("bearCase") or "").strip(),
            }

    # Merge into existing summary so weeklyLearningRecap / similarRisks / audio are preserved
    merged = {
        **existing,
        "status": "ok",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "model": DEFAULT_MODEL,
        "grounded": True,
        "groundedSources": grounded_sources,
        "dailyBrief": [b for b in (raw.get("dailyBrief") or []) if isinstance(b, dict)][:6],
        "catalystWatch": [c for c in (raw.get("catalystWatch") or []) if isinstance(c, dict)],
        "tickerExplainers": explainers_map or existing.get("tickerExplainers") or {},
        "invalidationAlerts": [a for a in (raw.get("invalidationAlerts") or []) if isinstance(a, dict)],
    }
    _write_atomic(SUMMARY_PATH, merged)
    print(f"[grounded-brief] Wrote {SUMMARY_PATH.relative_to(ROOT)} (brief={len(merged['dailyBrief'])}, sources={len(grounded_sources)}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
