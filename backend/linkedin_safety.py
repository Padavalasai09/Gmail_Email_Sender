from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

SAFETY_PATH = Path(__file__).resolve().parent / "data" / "linkedin_safety.json"


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def get_linkedin_cooldown_reason() -> str:
    """Returns a non-empty reason string if LinkedIn automation is in safety cooldown."""
    if not SAFETY_PATH.exists():
        return ""
    try:
        data = json.loads(SAFETY_PATH.read_text(encoding="utf-8"))
        until_raw = str(data.get("cooldown_until") or "").strip()
        if not until_raw:
            return ""
        until = datetime.fromisoformat(until_raw.replace("Z", "+00:00"))
        if until.tzinfo is None:
            until = until.replace(tzinfo=timezone.utc)
        if _now_utc() < until:
            reason = str(data.get("reason") or "checkpoint/login detected")
            mins_left = int((until - _now_utc()).total_seconds() // 60) + 1
            return f"LinkedIn safety cooldown active ({mins_left}m left): {reason}"
    except Exception:
        return ""
    return ""


def trigger_linkedin_cooldown(reason: str, hours: float = 12.0) -> None:
    """Pauses all automated LinkedIn requests for `hours` to protect the account."""
    SAFETY_PATH.parent.mkdir(parents=True, exist_ok=True)
    until = _now_utc() + timedelta(hours=hours)
    SAFETY_PATH.write_text(
        json.dumps(
            {
                "cooldown_until": until.isoformat(),
                "triggered_at": _now_utc().isoformat(),
                "reason": reason[:200],
            },
            indent=2,
        ),
        encoding="utf-8",
    )


def clear_linkedin_cooldown() -> None:
    if SAFETY_PATH.exists():
        SAFETY_PATH.unlink(missing_ok=True)
