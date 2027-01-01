#!/usr/bin/env python3
"""Module 2: SEC EDGAR 10-Q / 8-K Long-Context Filing Analyzer (data/ai-filings.json).

Security & resilience contract:
- Uses official SEC EDGAR API with a respectful User-Agent header.
- Caches by accessionNumber so unchanged filings are NEVER re-processed.
- Reads GEMINI_API_KEY strictly from environment (GitHub Actions Secret).
- On missing key, rate limit, or error, preserves existing data/ai-filings.json and exits 0.
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
OUTPUT_PATH = DATA_DIR / "ai-filings.json"
DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"
SEC_HEADERS = {
    "User-Agent": os.environ.get("SEC_USER_AGENT", "StockForecastResearch/1.0 (github-actions@users.noreply.github.com)"),
    "Accept-Encoding": "gzip, deflate",
}

FILING_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "grossMarginShift": {"type": "string"},
        "guidanceChanges": {"type": "string"},
        "debtCashChanges": {"type": "string"},
        "topRisks": {"type": "array", "items": {"type": "string"}},
        "managementToneShift": {"type": "string"},
        "summary": {"type": "string"},
    },
    "required": [
        "grossMarginShift",
        "guidanceChanges",
        "debtCashChanges",
        "topRisks",
        "managementToneShift",
        "summary",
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
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-filings-", suffix=".json", dir=str(path.parent))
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


def _fetch_cik_map() -> dict[str, str]:
    import requests

    try:
        r = requests.get("https://www.sec.gov/files/company_tickers.json", headers=SEC_HEADERS, timeout=20)
        r.raise_for_status()
        data = r.json()
        return {str(v.get("ticker", "")).upper(): str(v.get("cik_str", "")).zfill(10) for v in data.values()}
    except Exception as exc:
        print(f"[sec-filings] Could not fetch SEC ticker->CIK map ({exc})")
        return {}


def _strip_html(text: str) -> str:
    clean = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", text, flags=re.S | re.I)
    clean = re.sub(r"<[^>]+>", " ", clean)
    clean = re.sub(r"\s+", " ", clean)
    return clean.strip()


def _latest_filing_meta(cik: str) -> dict[str, str] | None:
    import requests

    url = f"https://data.sec.gov/submissions/CIK{cik}.json"
    r = requests.get(url, headers=SEC_HEADERS, timeout=20)
    r.raise_for_status()
    recent = (r.json().get("filings") or {}).get("recent") or {}
    forms = recent.get("form") or []
    acc_nums = recent.get("accessionNumber") or []
    dates = recent.get("filingDate") or []
    docs = recent.get("primaryDocument") or []
    for form, acc, fdate, doc in zip(forms, acc_nums, dates, docs):
        if form in ("10-Q", "8-K"):
            acc_nodash = str(acc).replace("-", "")
            cik_num = str(int(cik))
            doc_url = f"https://www.sec.gov/Archives/edgar/data/{cik_num}/{acc_nodash}/{doc}"
            return {
                "form": str(form),
                "accessionNumber": str(acc),
                "filingDate": str(fdate),
                "url": doc_url,
            }
    return None


def main() -> int:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[sec-filings] GEMINI_API_KEY is not set; skipping gracefully.")
        return 0

    try:
        import requests
        from google import genai
    except ImportError as exc:
        print(f"[sec-filings] Dependency missing ({exc}); skipping gracefully.")
        return 0

    us = load_json(DATA_DIR / "forecasts_us.json", {})
    tickers = [
        str(t.get("symbol")).upper()
        for t in (us.get("tickers") or [])
        if t.get("status") == "ok" and t.get("symbol")
    ]
    if not tickers:
        print("[sec-filings] No US watchlist tickers found; skipping.")
        return 0

    existing = load_json(OUTPUT_PATH, {"status": "ok", "filings": {}})
    filings_cache: dict[str, Any] = dict(existing.get("filings") or {})
    cik_map = _fetch_cik_map()
    if not cik_map:
        return 0

    client = genai.Client(api_key=api_key)
    max_per_run = int(os.environ.get("SEC_MAX_PER_RUN", "3"))
    updated = 0

    for sym in tickers:
        if updated >= max_per_run:
            break
        cik = cik_map.get(sym)
        if not cik:
            continue
        try:
            time.sleep(0.25)  # Respect SEC fair-access rate limits
            meta = _latest_filing_meta(cik)
            if not meta:
                continue
            cached = filings_cache.get(sym) or {}
            if cached.get("accessionNumber") == meta["accessionNumber"]:
                continue

            doc_res = requests.get(meta["url"], headers=SEC_HEADERS, timeout=25)
            doc_res.raise_for_status()
            text_excerpt = _strip_html(doc_res.text)[:120000]
            if len(text_excerpt) < 200:
                continue

            prompt = (
                f"你係專業美股基本面分析師。以下係 {sym} 官方 SEC EDGAR {meta['form']} 文件（申報日期 {meta['filingDate']}）。\n"
                "請只根據原文用精簡香港廣東話（繁體中文）抽出：\n"
                "1. 毛利率變化（grossMarginShift）\n"
                "2. 業績指引調整（guidanceChanges）\n"
                "3. 債務與現金變動（debtCashChanges）\n"
                "4. 最重要 3 項風險因素（topRisks）\n"
                "5. 管理層語氣變化（managementToneShift）\n"
                "6. 1–2 句總結（summary）\n"
                "如某項原文無披露，請直寫「原文未披露」。絕對唔可以作數字。\n\n"
                f"{text_excerpt}"
            )
            interaction = client.interactions.create(
                model=DEFAULT_MODEL,
                input=prompt,
                store=False,
                response_format={
                    "type": "text",
                    "mime_type": "application/json",
                    "schema": FILING_SCHEMA,
                },
            )
            parsed = json.loads((interaction.output_text or "").strip())
            filings_cache[sym] = {
                **meta,
                "analyzedAt": datetime.now(timezone.utc).isoformat(),
                "model": DEFAULT_MODEL,
                "grossMarginShift": str(parsed.get("grossMarginShift") or "原文未披露"),
                "guidanceChanges": str(parsed.get("guidanceChanges") or "原文未披露"),
                "debtCashChanges": str(parsed.get("debtCashChanges") or "原文未披露"),
                "topRisks": [str(x).strip() for x in (parsed.get("topRisks") or []) if str(x).strip()][:3],
                "managementToneShift": str(parsed.get("managementToneShift") or "原文未披露"),
                "summary": str(parsed.get("summary") or "").strip(),
            }
            updated += 1
        except Exception as exc:
            print(f"[sec-filings] Skipped {sym} ({type(exc).__name__}: {exc})")
            continue

    if updated > 0 or not OUTPUT_PATH.exists():
        _write_atomic(
            OUTPUT_PATH,
            {
                "status": "ok" if filings_cache else "awaiting_filings",
                "updatedAt": datetime.now(timezone.utc).isoformat(),
                "filings": filings_cache,
            },
        )
    print(f"[sec-filings] Processed {updated} new SEC filings (total cached={len(filings_cache)}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
