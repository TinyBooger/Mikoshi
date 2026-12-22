"""
Per-user, per-character chat configuration overrides (delta storage).

Only keys that differ from the character creator's defaults are stored.
When building effective config: start with character defaults, then apply
the user_character_configs.config delta on top.

A delta value of ``None`` means "use the model's own default" — the parameter
is then left out of the provider request instead of being sent.
"""
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session
from database import get_db
from models import User, Character, UserCharacterConfig
from schemas import UserCharacterConfigIn, UserCharacterConfigOut
from utils.session import get_current_user
from utils.prompt_time import normalize_time_awareness
from model_configs import ALLOWED_MODEL_IDS
from datetime import datetime, UTC
import logging

logger = logging.getLogger(__name__)

router = APIRouter()

# ---------------------------------------------------------------------------
# Character-default keys we track as overridable.
# All but wallpaper map directly to fields on the Character model.
# ---------------------------------------------------------------------------
CONFIG_KEYS = [
    "model",
    "temperature",
    "top_p",
    "max_tokens",
    "presence_penalty",
    "frequency_penalty",
    "interface_preference",
    "time_awareness",
    "wallpaper",
]

ALLOWED_INTERFACE_PREFERENCES = {"bubbles", "clean"}

# Retired preset ids still found on older characters.
WALLPAPER_LEGACY_ALIASES = {"aurora": "lavender", "waves": "lavender"}
WALLPAPER_PRESET_IDS = {"none", "lavender", "midnight", "sunrise", "paper"}
# Uploaded images (creator uploads and custom user uploads) are not persistable.
PERSISTABLE_WALLPAPER_IDS = WALLPAPER_PRESET_IDS | {"character_picture"}
CHARACTER_UPLOAD_WALLPAPER_ID = "character_upload"


def _normalize_preset_wallpaper_id(wallpaper_id) -> str:
    if not isinstance(wallpaper_id, str):
        return "none"
    resolved = WALLPAPER_LEGACY_ALIASES.get(wallpaper_id, wallpaper_id)
    return resolved if resolved in WALLPAPER_PRESET_IDS else "none"


def _character_default_wallpaper(character: Character) -> str:
    """Default wallpaper derived from the creator's background config."""
    background = character.background if isinstance(character.background, dict) else {}
    background_type = background.get("type")
    if background_type == "preset":
        return _normalize_preset_wallpaper_id(background.get("preset_id"))
    if background_type == "upload" and background.get("url"):
        return CHARACTER_UPLOAD_WALLPAPER_ID
    if background_type == "character_picture" and getattr(character, "picture", None):
        return "character_picture"
    return "none"


def _validate_wallpaper_override(raw) -> str | None:
    """Return a persistable wallpaper id, or None to fall back to the default."""
    if not isinstance(raw, str):
        return None
    resolved = WALLPAPER_LEGACY_ALIASES.get(raw, raw)
    return resolved if resolved in PERSISTABLE_WALLPAPER_IDS else None


def _optional_number(value, cast):
    """Preserve ``None`` — it means "use the model's own default"."""
    return None if value is None else cast(value)


def _get_character_defaults(character: Character) -> dict:
    """Return the character's default chat config as a flat dict."""
    return {
        "model": character.model,
        "temperature": _optional_number(character.temperature, float),
        "top_p": _optional_number(character.top_p, float),
        "max_tokens": _optional_number(character.max_tokens, int),
        "presence_penalty": _optional_number(character.presence_penalty, float),
        "frequency_penalty": _optional_number(character.frequency_penalty, float),
        "interface_preference": character.interface_preference,
        "time_awareness": normalize_time_awareness(character.time_awareness),
        "wallpaper": _character_default_wallpaper(character),
    }


def _compute_delta(full_config: dict, defaults: dict) -> dict:
    """Return only the keys that differ from defaults (delta).

    An explicit ``None`` is stored when the user picked "model default" for a
    parameter the character sets — otherwise the character's value would come
    back on the next load and the choice could never be undone.
    """
    delta = {}
    for key in CONFIG_KEYS:
        user_val = full_config.get(key)
        default_val = defaults.get(key)
        if user_val == default_val:
            continue
        if user_val is None and key not in full_config:
            continue
        delta[key] = user_val
    return delta


def _apply_delta(defaults: dict, delta: dict) -> dict:
    """Apply a user delta on top of character defaults to produce the effective config."""
    effective = dict(defaults)
    for key in CONFIG_KEYS:
        if key in delta:
            effective[key] = delta[key]
    return effective


def _clamp_optional(raw, min_value, max_value, *, integer: bool = False):
    """Clamp a generation parameter, keeping ``None`` as "model default"."""
    if raw is None:
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    value = max(min_value, min(max_value, value))
    return int(value) if integer else value


def _validate_and_normalize_config(raw: dict, defaults: dict) -> dict:
    """Validate and normalize incoming config values, clamping to safe ranges.

    Absent generation parameters stay ``None`` so the request can omit them and
    the model's own default applies; they are not back-filled from the
    character defaults.
    """
    config = {}

    # model
    model = raw.get("model")
    if isinstance(model, str) and model in ALLOWED_MODEL_IDS:
        config["model"] = model

    config["temperature"] = _clamp_optional(raw.get("temperature"), 0.0, 2.0)
    config["top_p"] = _clamp_optional(raw.get("top_p"), 0.0, 1.0)
    config["max_tokens"] = _clamp_optional(raw.get("max_tokens"), 1, 10**9, integer=True)
    config["presence_penalty"] = _clamp_optional(raw.get("presence_penalty"), -2.0, 2.0)
    config["frequency_penalty"] = _clamp_optional(raw.get("frequency_penalty"), -2.0, 2.0)

    # interface_preference
    pref = raw.get("interface_preference")
    if isinstance(pref, str) and pref in ALLOWED_INTERFACE_PREFERENCES:
        config["interface_preference"] = pref

    # time_awareness.  The master switch in prompt_time still applies on top of
    # whichever value lands here.
    config["time_awareness"] = normalize_time_awareness(
        raw.get("time_awareness"), default=defaults["time_awareness"]
    )

    # wallpaper. Uploaded images and unknown ids are omitted so the character's
    # default wallpaper is used instead of storing an unusable override.
    wallpaper = _validate_wallpaper_override(raw.get("wallpaper"))
    if wallpaper is not None:
        config["wallpaper"] = wallpaper

    return config


@router.get("/api/user-character-config/{character_id}")
def get_user_character_config(
    character_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return the stored config delta for this user+character (empty {} if none)."""
    character = db.query(Character).filter(Character.id == character_id).first()
    if not character:
        raise HTTPException(status_code=404, detail="Character not found")

    entry = db.query(UserCharacterConfig).filter(
        UserCharacterConfig.user_id == current_user.id,
        UserCharacterConfig.character_id == character_id,
    ).first()

    if not entry:
        return JSONResponse(content={
            "user_id": current_user.id,
            "character_id": character_id,
            "config": {},
            "updated_at": None,
        })

    return JSONResponse(content={
        "user_id": entry.user_id,
        "character_id": entry.character_id,
        "config": entry.config or {},
        "updated_at": entry.updated_at.isoformat() if entry.updated_at else None,
    })


@router.put("/api/user-character-config/{character_id}")
def save_user_character_config(
    character_id: int,
    body: UserCharacterConfigIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Save user config override delta for this character.

    The client sends the full effective config.  The backend loads character
    defaults, validates/clamps the values, and stores only the keys that differ
    from the defaults (delta).  A ``null`` generation parameter inside the delta
    means the user asked for the model's own default.
    """
    character = db.query(Character).filter(Character.id == character_id).first()
    if not character:
        raise HTTPException(status_code=404, detail="Character not found")

    defaults = _get_character_defaults(character)
    # ``exclude_none=False`` keeps explicit nulls: they are the client's way of
    # saying "use the model default", which must be distinguishable from a
    # character default that happens to be set.
    normalized = _validate_and_normalize_config(body.model_dump(), defaults)
    delta = _compute_delta(normalized, defaults)

    entry = db.query(UserCharacterConfig).filter(
        UserCharacterConfig.user_id == current_user.id,
        UserCharacterConfig.character_id == character_id,
    ).first()

    if entry:
        entry.config = delta
        entry.updated_at = datetime.now(UTC)
    else:
        entry = UserCharacterConfig(
            user_id=current_user.id,
            character_id=character_id,
            config=delta,
        )
        db.add(entry)

    db.commit()
    db.refresh(entry)

    logger.info(
        "💾 User config saved | user=%s | character=%d | delta_keys=%s",
        current_user.id,
        character_id,
        list(delta.keys()),
    )

    return JSONResponse(content={
        "user_id": entry.user_id,
        "character_id": entry.character_id,
        "config": entry.config or {},
        "updated_at": entry.updated_at.isoformat() if entry.updated_at else None,
    })
