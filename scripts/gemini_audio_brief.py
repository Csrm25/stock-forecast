#!/usr/bin/env python3
"""Module 5: Daily 60-Second Cantonese Audio Morning Brief (data/ai-brief.mp3 or .wav).

Uses Gemini Interactions API to draft a punchy ~60s Hong Kong Cantonese spoken script
from data/ai-summary.json and synthesizes it via gemini-3.8-flash-tts (v1beta).
Compresses WAV -> MP3 when ffmpeg is available; otherwise keeps lightweight WAV.

Security & resilience contract:
- Reads GEMINI_API_KEY strictly from environment (GitHub Actions Secret).
- On missing key, TTS unavailability, or failure, preserves existing audio & JSON and exits 0.
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
SUMMARY_PATH = DATA_DIR / "ai-summary.json"
DEFAULT_TEXT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"
DEFAULT_TTS_MODEL = os.environ.get("GEMINI_TTS_MODEL", "gemini-3.8-flash-tts").strip() or "gemini-3.8-flash-tts"


def load_json(path: Path, default: Any = None) -> Any:
    if not path.exists():
        return {} if default is None else default
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, json.JSONDecodeError):
        return {} if default is None else default


def _write_atomic_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ai-audio-meta-", suffix=".json", dir=str(path.parent))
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
        print("[audio-brief] GEMINI_API_KEY is not set; skipping gracefully.")
        return 0

    summary = load_json(SUMMARY_PATH, {})
    brief_items = summary.get("dailyBrief") or []
    if not brief_items:
        print("[audio-brief] No dailyBrief content in ai-summary.json; skipping.")
        return 0

    try:
        from google import genai
    except ImportError as exc:
        print(f"[audio-brief] google-genai SDK missing ({exc}); skipping gracefully.")
        return 0

    brief_text = "\n".join(
        item.get("text", "") if isinstance(item, dict) else str(item) for item in brief_items
    ).strip()
    if not brief_text:
        return 0

    try:
        client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta"})
        script_resp = client.interactions.create(
            model=DEFAULT_TEXT_MODEL,
            store=False,
            input=(
                "請將以下每日市場重點改寫成大約 50–60 秒（約 180–230 字）自然口語化嘅香港廣東話晨報講稿。"
                "唔要 markdown、唔要網址、唔要 emoji，直接輸出可朗讀純文字：\n\n"
                f"{brief_text}"
            ),
        )
        script_text = (script_resp.output_text or "").strip()
        if not script_text:
            raise ValueError("Empty spoken script")

        tts_resp = client.interactions.create(
            model=DEFAULT_TTS_MODEL,
            store=False,
            stream=False,
            input=[
                {
                    "type": "user_input",
                    "content": [
                        {
                            "type": "text",
                            "text": script_text,
                            "annotations": [
                                {
                                    "type": "speech_metadata",
                                    "speaker": "Anchor",
                                    "style": "Clear, calm, concise Hong Kong Cantonese morning finance brief.",
                                }
                            ],
                        }
                    ],
                }
            ],
        )
        audio_obj = getattr(tts_resp, "output_audio", None)
        if not audio_obj or not getattr(audio_obj, "data", None):
            raise ValueError("No output_audio returned by TTS model")
        wav_bytes = base64.b64decode(audio_obj.data)
    except Exception as exc:
        print(f"[audio-brief] TTS generation skipped ({type(exc).__name__}: {exc}); preserving prior audio.")
        return 0

    out_rel = "data/ai-brief.wav"
    wav_path = DATA_DIR / "ai-brief.wav"
    mp3_path = DATA_DIR / "ai-brief.mp3"

    try:
        if shutil.which("ffmpeg"):
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                tf.write(wav_bytes)
                tmp_wav = tf.name
            try:
                res = subprocess.run(
                    ["ffmpeg", "-y", "-i", tmp_wav, "-b:a", "48k", "-ac", "1", str(mp3_path)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=30,
                )
                if res.returncode == 0 and mp3_path.exists():
                    out_rel = "data/ai-brief.mp3"
                else:
                    wav_path.write_bytes(wav_bytes)
            finally:
                try:
                    os.unlink(tmp_wav)
                except OSError:
                    pass
        else:
            wav_path.write_bytes(wav_bytes)
    except Exception as exc:
        print(f"[audio-brief] Audio write failed ({exc}); skipping metadata update.")
        return 0

    est_duration = max(15, round(len(script_text) / 3.8))
    summary["audioBrief"] = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "model": DEFAULT_TTS_MODEL,
        "path": f"./{out_rel}",
        "durationSec": est_duration,
        "scriptText": script_text,
    }
    _write_atomic_json(SUMMARY_PATH, summary)
    print(f"[audio-brief] Saved {out_rel} (~{est_duration}s) and updated ai-summary.json metadata.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
