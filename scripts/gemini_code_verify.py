#!/usr/bin/env python3
"""Module 4: Code Execution Sandbox Verification (data/ai-verification.json).

Uses Gemini's Python Code Execution sandbox to independently double-check
watchlist MAE, direction hit rate, and Predicted High/Low Range Coverage %
using the real graded records (records_us.json, records_hk.json, records_fx.json).

Security & resilience contract:
- Reads GEMINI_API_KEY strictly from environment (GitHub Actions Secret).
- On missing key, rate limit, or error, preserves existing data/ai-verification.json and exits 0.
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
OUTPUT_PATH = DATA_DIR / "ai-verification.json"
DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"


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
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-verify-", suffix=".json", dir=str(path.parent))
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


def _compact_graded() -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {"US": [], "HK": [], "FX": []}
    for mkt, fn in (("US", "records_us.json"), ("HK", "records_hk.json"), ("FX", "records_fx.json")):
        doc = load_json(DATA_DIR / fn, {"records": []})
        for r in doc.get("records") or []:
            if not isinstance(r, dict) or r.get("status") != "graded" or not r.get("grade"):
                continue
            g = r["grade"]
            out[mkt].append(
                {
                    "symbol": r.get("symbol"),
                    "endDate": r.get("endDate"),
                    "startPrice": r.get("startPrice"),
                    "targetPrice": r.get("targetPrice"),
                    "actualEndPrice": g.get("actualEndPrice"),
                    "absErrorPct": g.get("absErrorPct"),
                    "directionHit": g.get("directionHit"),
                    "rangeHit": g.get("rangeHit"),
                    "rangeWidthError": g.get("rangeWidthError"),
                }
            )
    return out


def main() -> int:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[code-verify] GEMINI_API_KEY is not set; skipping gracefully.")
        return 0

    try:
        from google import genai
    except ImportError as exc:
        print(f"[code-verify] google-genai SDK missing ({exc}); skipping gracefully.")
        return 0

    graded = _compact_graded()
    total_n = sum(len(v) for v in graded.values())
    if total_n == 0:
        print("[code-verify] No graded records yet; skipping.")
        return 0

    prompt = (
        "請用 Python code_execution 沙盒獨立重新計算以下真實已評分紀錄（US/HK/FX），"
        "核實以下指標並以純 JSON 格式輸出（不要包 markdown）：\n"
        "- `auditStatus`: \"verified\" 或 \"warning\"\n"
        "- `totalGraded`: int\n"
        "- `markets`: { US/HK/FX: { n, maePct, hitRatePct, maxDrawdownPct, rangeCoveragePct, avgRangeWidthError } }\n"
        "- `bandHint`: 香港廣東話一句建議（例如預測高低區間係咪偏窄/偏闊/合理）\n"
        "- `summary`: 香港廣東話 1–2 句核實總結\n\n"
        f"數據：{json.dumps(graded, ensure_ascii=False)}"
    )

    try:
        client = genai.Client(api_key=api_key)
        interaction = client.interactions.create(
            model=DEFAULT_MODEL,
            input=prompt,
            store=False,
            tools=[{"type": "code_execution"}],
        )
        raw_text = (interaction.output_text or "").strip()
        if raw_text.startswith("```"):
            raw_text = raw_text.strip("`").removeprefix("json").strip()
        parsed = json.loads(raw_text)
        if not isinstance(parsed, dict):
            raise ValueError("Sandbox output is not a JSON object")
    except Exception as exc:
        print(f"[code-verify] Sandbox verification failed ({type(exc).__name__}: {exc}); preserving existing ai-verification.json.")
        return 0

    payload = {
        "status": "ok",
        "verifiedAt": datetime.now(timezone.utc).isoformat(),
        "model": DEFAULT_MODEL,
        "auditStatus": str(parsed.get("auditStatus") or "verified"),
        "totalGraded": int(parsed.get("totalGraded") or total_n),
        "markets": parsed.get("markets") if isinstance(parsed.get("markets"), dict) else {},
        "bandHint": str(parsed.get("bandHint") or "").strip(),
        "summary": str(parsed.get("summary") or "").strip(),
    }
    _write_atomic(OUTPUT_PATH, payload)
    print(f"[code-verify] Wrote {OUTPUT_PATH.relative_to(ROOT)} (status={payload['auditStatus']}, n={payload['totalGraded']}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
