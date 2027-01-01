#!/usr/bin/env python3
"""Module 3: Chart Vision Technical Cross-Check (data/ai-vision.json).

Renders temporary PNG candlestick/MA20/50/200/volume/High-Low charts with Matplotlib,
feeds each PNG into Gemini Vision, and cross-checks visual patterns against Quant indicators.

Security & resilience contract:
- Reads GEMINI_API_KEY strictly from environment (GitHub Actions Secret).
- Keeps chart PNGs strictly temporary (tempfile.TemporaryDirectory) to avoid repo bloat.
- On missing key, rate limit, or error, preserves existing data/ai-vision.json and exits 0.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
OUTPUT_PATH = DATA_DIR / "ai-vision.json"
DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"

VISION_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "pattern": {"type": "string"},
        "agreement": {"type": "string", "enum": ["agree", "conflict", "mixed"]},
        "supportLevels": {"type": "array", "items": {"type": "number"}},
        "resistanceLevels": {"type": "array", "items": {"type": "number"}},
        "notes": {"type": "string"},
    },
    "required": ["pattern", "agreement", "supportLevels", "resistanceLevels", "notes"],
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
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-vision-", suffix=".json", dir=str(path.parent))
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


def _render_chart_png(symbol: str, item: dict[str, Any], out_path: Path) -> bool:
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        import yfinance as yf
    except Exception as exc:
        print(f"[chart-vision] Matplotlib/yfinance unavailable ({exc})")
        return False

    try:
        df = yf.Ticker(symbol).history(period="9mo", interval="1d", auto_adjust=True)
        if df is None or df.empty or len(df) < 30:
            return False
        df = df.tail(90).copy()
        closes = df["Close"]
        ma20 = closes.rolling(20).mean()
        ma50 = closes.rolling(50).mean()
        ma200 = closes.rolling(200).mean() if len(closes) >= 200 else None

        fig, (ax1, ax2) = plt.subplots(
            2, 1, figsize=(8, 4.8), gridspec_kw={"height_ratios": [3, 1]}, sharex=True
        )
        fig.patch.set_facecolor("#000000")
        for ax in (ax1, ax2):
            ax.set_facecolor("#111113")
            ax.tick_params(colors="#98989D", labelsize=8)
            for spine in ax.spines.values():
                spine.set_color("#2C2C2E")

        xs = range(len(df))
        ax1.plot(xs, closes, color="#FFFFFF", linewidth=1.6, label="Close")
        ax1.plot(xs, ma20, color="#64D2FF", linewidth=1.0, label="MA20")
        ax1.plot(xs, ma50, color="#FFD60A", linewidth=1.0, label="MA50")
        if ma200 is not None:
            ax1.plot(xs, ma200, color="#BF5AF2", linewidth=1.0, label="MA200")

        p_lo = item.get("predictedLow")
        p_hi = item.get("predictedHigh")
        if p_lo is not None and p_hi is not None:
            ax1.axhline(float(p_hi), color="#30D158", linestyle="--", linewidth=0.9, label=f"Pred High {p_hi}")
            ax1.axhline(float(p_lo), color="#FF453A", linestyle="--", linewidth=0.9, label=f"Pred Low {p_lo}")

        ax1.set_title(f"{symbol} — Close / MA / Pred High-Low", color="#FFFFFF", fontsize=10)
        ax1.legend(loc="upper left", fontsize=7, facecolor="#1C1C1E", edgecolor="#2C2C2E", labelcolor="#FFFFFF")

        if "Volume" in df:
            ax2.bar(xs, df["Volume"], color="#3A3A3C", width=0.8)
            ax2.set_ylabel("Vol", color="#98989D", fontsize=8)

        fig.tight_layout()
        fig.savefig(out_path, dpi=110, facecolor=fig.get_facecolor())
        plt.close(fig)
        return True
    except Exception as exc:
        print(f"[chart-vision] Render failed for {symbol} ({exc})")
        return False


def main() -> int:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[chart-vision] GEMINI_API_KEY is not set; skipping gracefully.")
        return 0

    try:
        from google import genai
    except ImportError as exc:
        print(f"[chart-vision] google-genai SDK missing ({exc}); skipping gracefully.")
        return 0

    us = load_json(DATA_DIR / "forecasts_us.json", {})
    hk = load_json(DATA_DIR / "forecasts_hk.json", {})
    tickers = [
        t for t in ((us.get("tickers") or []) + (hk.get("tickers") or []))
        if isinstance(t, dict) and t.get("status") == "ok" and t.get("symbol")
    ]
    max_per_run = int(os.environ.get("VISION_MAX_PER_RUN", "6"))
    tickers = tickers[:max_per_run]

    existing = load_json(OUTPUT_PATH, {"status": "ok", "checks": {}})
    checks: dict[str, Any] = dict(existing.get("checks") or {})
    client = genai.Client(api_key=api_key)
    updated = 0

    with tempfile.TemporaryDirectory(prefix="sf-vision-") as tmpdir:
        for t in tickers:
            sym = str(t["symbol"])
            png_path = Path(tmpdir) / f"{sym.replace('.', '_')}.png"
            if not _render_chart_png(sym, t, png_path):
                continue
            try:
                b64 = base64.b64encode(png_path.read_bytes()).decode("utf-8")
                ind = t.get("indicators") or {}
                quant_ctx = {
                    "direction": t.get("direction"),
                    "expectedReturnPct": t.get("expectedReturnPct"),
                    "rsi14": ind.get("rsi14"),
                    "support": ind.get("support"),
                    "resistance": ind.get("resistance"),
                    "predictedLow": t.get("predictedLow"),
                    "predictedHigh": t.get("predictedHigh"),
                }
                prompt = (
                    f"請用視覺技術分析角度檢查呢張 {sym} K 線／均線／預測高低區間圖，"
                    "識別主要型態（突破、頭肩頂/底、裂口、支撐阻力、背離），"
                    "並同以下量化指標核對是否一致（`agree` / `conflict` / `mixed`）。"
                    f"請用精簡香港廣東話（繁體中文）作答。\n量化數值：{json.dumps(quant_ctx, ensure_ascii=False)}"
                )
                interaction = client.interactions.create(
                    model=DEFAULT_MODEL,
                    input=[
                        {"type": "image", "mime_type": "image/png", "data": b64},
                        {"type": "text", "text": prompt},
                    ],
                    store=False,
                    response_format={
                        "type": "text",
                        "mime_type": "application/json",
                        "schema": VISION_SCHEMA,
                    },
                )
                parsed = json.loads((interaction.output_text or "").strip())
                checks[sym] = {
                    "checkedAt": datetime.now(timezone.utc).isoformat(),
                    "model": DEFAULT_MODEL,
                    "pattern": str(parsed.get("pattern") or "").strip(),
                    "agreement": str(parsed.get("agreement") or "mixed"),
                    "supportLevels": [round(float(x), 2) for x in (parsed.get("supportLevels") or [])[:3]],
                    "resistanceLevels": [round(float(x), 2) for x in (parsed.get("resistanceLevels") or [])[:3]],
                    "notes": str(parsed.get("notes") or "").strip(),
                }
                updated += 1
            except Exception as exc:
                print(f"[chart-vision] Skipped {sym} ({type(exc).__name__}: {exc})")
                continue

    if updated > 0 or not OUTPUT_PATH.exists():
        _write_atomic(
            OUTPUT_PATH,
            {
                "status": "ok" if checks else "awaiting_gemini_key",
                "updatedAt": datetime.now(timezone.utc).isoformat(),
                "checks": checks,
            },
        )
    print(f"[chart-vision] Updated {updated} chart vision checks (total={len(checks)}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
