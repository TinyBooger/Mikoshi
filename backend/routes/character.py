from fastapi import APIRouter, Request, Depends, HTTPException, UploadFile, File, Form, Query, Response
from fastapi.responses import JSONResponse
from sqlalchemy import func
from sqlalchemy.orm import Session
from sqlalchemy.dialects.postgresql import array, TEXT
from typing import List, Optional
from datetime import datetime, UTC
import json
import logging

from database import get_db
from models import Character, User, Tag, UserLikedCharacter, ChatHistory
from model_configs import ALLOWED_MODEL_IDS

from utils.session import get_current_user, get_optional_current_user
from utils.local_storage_utils import save_image, delete_stored_image, copy_stored_image
from utils.audit_logger import audit_request
from utils.image_moderation import moderate_image_with_decision
from utils.collaborative_filtering import get_cf_characters
from utils.validators import validate_character_fields
from utils.text_normalization import normalize_line_endings
from utils.text_moderation import moderate_form_payload_with_review
from schemas import CharacterOut, CharacterListOut
from utils.content_review_queue import enqueue_character_review
from utils.credit_cap import get_credit_cap_info
from utils.user_utils import get_active_ban_type, is_upload_banned
from utils.public_cache import (
    PUBLIC_CACHE_HEADERS,
    get_cached_text,
    set_cached_text,
)

router = APIRouter()

logger = logging.getLogger(__name__)


# Description length at which a character is flagged "advanced" (长设定 badge +
# higher credit cost). Keep in sync with ADVANCED_DESCRIPTION_THRESHOLD in
# frontend/src/pages/CharacterFormPage.jsx.
ADVANCED_DESCRIPTION_THRESHOLD = 1500


def derive_context_label(description: str) -> str:
    return "advanced" if len(description or "") > ADVANCED_DESCRIPTION_THRESHOLD else "standard"


ALLOWED_INTERFACE_PREFERENCES = {"bubbles", "clean"}


def parse_generation_param(raw: Optional[str], *, integer: bool = False):
    """Translate a multipart generation-parameter field into a stored value.

    ``None``/empty/``"default"`` all mean "let the model decide" and are stored
    as NULL, which later keeps the parameter out of the provider request.
    """
    if raw is None:
        return None
    text = raw.strip()
    if not text or text.lower() == "default":
        return None
    try:
        value = float(text)
    except (TypeError, ValueError):
        return None
    return int(value) if integer else value


def resolve_generation_param(raw: Optional[str], current, *, integer: bool = False):
    """Update semantics: an absent field keeps the stored value untouched."""
    if raw is None:
        return current
    return parse_generation_param(raw, integer=integer)


def parse_character_chat_config(
    model: str,
    temperature: Optional[float],
    top_p: Optional[float],
    max_tokens: Optional[int],
    presence_penalty: Optional[float],
    frequency_penalty: Optional[float],
    interface_preference: str = "bubbles",
    time_awareness: bool = True,
):
    """Normalize the character's stored generation parameters.

    ``None`` means "use the model's own default", so the value is stored as NULL
    and later left out of the provider request entirely. Every provider and
    model has a different default, so no concrete value can be substituted.
    """

    def clamp_optional(value, min_value, max_value):
        if value is None:
            return None
        return max(min_value, min(max_value, float(value)))

    safe_model = model if model in ALLOWED_MODEL_IDS else "deepseek-v4-flash"
    safe_interface_preference = interface_preference if interface_preference in ALLOWED_INTERFACE_PREFERENCES else "bubbles"
    return {
        "model": safe_model,
        "temperature": clamp_optional(temperature, 0.0, 2.0),
        "top_p": clamp_optional(top_p, 0.0, 1.0),
        "max_tokens": None if max_tokens is None else max(1, int(max_tokens)),
        "presence_penalty": clamp_optional(presence_penalty, -2.0, 2.0),
        "frequency_penalty": clamp_optional(frequency_penalty, -2.0, 2.0),
        "interface_preference": safe_interface_preference,
        "time_awareness": bool(time_awareness),
    }


def default_character_chat_config():
    return {
        "model": "deepseek-v4-flash",
        "temperature": None,
        "top_p": None,
        "max_tokens": None,
        "presence_penalty": None,
        "frequency_penalty": None,
        "interface_preference": "bubbles",
        "time_awareness": True,
    }

ALLOWED_BACKGROUND_TYPES = {"none", "preset", "upload", "character_picture"}
# Gradient presets (see frontend/src/utils/backgroundPresets.js) plus the retired
# image presets. The retired ids are still accepted on purpose: they are stored
# on characters that predate the gradients, and rejecting one makes
# `parse_background_config` return None for the whole config, which would erase
# the background of any such character the next time it is saved.
ALLOWED_PRESET_IDS = {"none", "lavender", "midnight", "sunrise", "paper", "aurora", "waves"}

def parse_background_config(raw: Optional[str]) -> Optional[dict]:
    """Parse and validate the background JSON string from the form."""
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return None
    if not isinstance(data, dict):
        return None
    bg_type = data.get("type", "none")
    if bg_type not in ALLOWED_BACKGROUND_TYPES:
        return None
    result = {"type": bg_type}
    if bg_type == "preset":
        preset_id = data.get("preset_id", "")
        if preset_id in ALLOWED_PRESET_IDS:
            result["preset_id"] = preset_id
        else:
            return None
    elif bg_type == "character_picture":
        result["preset_id"] = None
    elif bg_type == "upload":
        # url will be filled after file upload
        result["preset_id"] = None
    return result


def _parse_greetings(raw: str) -> list[str]:
    """Parse greetings JSON string into a list. Returns empty list on failure."""
    if not raw or not raw.strip():
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [str(g).strip() for g in parsed if str(g).strip()]
        # Backward compat: single string
        if isinstance(parsed, str):
            return [parsed.strip()] if parsed.strip() else []
        return []
    except (json.JSONDecodeError, TypeError):
        # Backward compat: raw string (old format)
        stripped = raw.strip()
        return [stripped] if stripped else []


def _join_greetings_for_moderation(greetings_list: list[str]) -> str:
    """Join greetings for text moderation purposes."""
    return " | ".join(g for g in greetings_list if g != "[IMPROVISE_GREETING]")


def _parse_example_messages(raw: str) -> str:
    return normalize_line_endings(raw or "").strip()


@router.post("/api/create-character")
async def create_character(
    name: str = Form(...),
    description: str = Form(...),
    tagline: str = Form(""),
    tags: List[str] = Form([]),
    greetings: str = Form("[]"),
    sample_dialogue: str = Form(""),
    model: str = Form("deepseek-v4-flash"),
    temperature: Optional[str] = Form(None),
    top_p: Optional[str] = Form(None),
    max_tokens: Optional[str] = Form(None),
    presence_penalty: Optional[str] = Form(None),
    frequency_penalty: Optional[str] = Form(None),
    interface_preference: str = Form("bubbles"),
    time_awareness: bool = Form(True),
    is_public: bool = Form(False),
    is_forkable: bool = Form(False),
    forked_from_id: Optional[int] = Form(None),
    forked_from_name: Optional[str] = Form(None),
    picture: UploadFile = File(None),
    avatar_picture: UploadFile = File(None),
    background: Optional[str] = Form(None),
    background_picture: UploadFile = File(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    if not current_user:
        raise HTTPException(status_code=404, detail="User not found")

    active_ban = get_active_ban_type(current_user)
    if is_upload_banned(current_user):
        raise HTTPException(status_code=403, detail="UPLOAD_BANNED")
    shadow = active_ban == "shadow_ban"

    # Parse greetings from JSON string
    greetings_list = _parse_greetings(greetings)
    example_messages_text = _parse_example_messages(sample_dialogue)

    text_safe, needs_text_review, blocked_field, blocked_label, blocked_sub_label, blocked_keywords, review_field, review_label = moderate_form_payload_with_review({
        "name": name,
        "description": description,
        "tagline": tagline,
        "tags": tags,
        "greeting": _join_greetings_for_moderation(greetings_list),
        "sample_dialogue": example_messages_text,
        "forked_from_name": forked_from_name,
    })
    if not text_safe:
        detail_parts = [f"Text rejected by content moderation ({blocked_field}: {blocked_label})"]
        if blocked_sub_label:
            detail_parts.append(f"[SUBLABEL:{blocked_sub_label}]")
        if blocked_keywords:
            detail_parts.append(f"[KEYWORDS:{blocked_keywords}]")
        raise HTTPException(
            status_code=400,
            detail=" ".join(detail_parts)
        )

    name = name.strip()
    # multipart transport converts LF to CRLF; normalize to LF-only so length
    # checks and DB storage count the same logical chars as the frontend.
    description = normalize_line_endings(description).strip()
    context_label = derive_context_label(description)

    error = validate_character_fields(name, description, tagline, greetings_list, example_messages_text, tags)
    if error:
        raise HTTPException(status_code=400, detail=error)

    can_create_private = True

    # Advanced character context_label is now open to all users (free & pro).

    # Private character creation is open to all users.
    if not is_public and not can_create_private:
        raise HTTPException(status_code=403, detail="Private characters are unavailable")

    for tag_name in tags:  # update tags
        tag = db.query(Tag).filter(Tag.name == tag_name).first()
        if tag:
            tag.count += 1
        else:
            db.add(Tag(name=tag_name, count=1))

    chat_config = parse_character_chat_config(
        model=model,
        temperature=parse_generation_param(temperature),
        top_p=parse_generation_param(top_p),
        max_tokens=parse_generation_param(max_tokens, integer=True),
        presence_penalty=parse_generation_param(presence_penalty),
        frequency_penalty=parse_generation_param(frequency_penalty),
        interface_preference=interface_preference,
        time_awareness=time_awareness,
    )

    char = Character(
        name=name,
        description=description,
        tagline=normalize_line_endings(tagline).strip(),
        tags=tags,
        greetings=greetings_list,
        example_messages=example_messages_text,
        context_label=context_label,
        model=chat_config["model"],
        temperature=chat_config["temperature"],
        top_p=chat_config["top_p"],
        max_tokens=chat_config["max_tokens"],
        presence_penalty=chat_config["presence_penalty"],
        frequency_penalty=chat_config["frequency_penalty"],
        interface_preference=chat_config["interface_preference"],
        time_awareness=chat_config["time_awareness"],
        creator_id=current_user.id,
        creator_name=current_user.name,
        is_public=False if shadow else is_public,
        is_forkable=is_forkable,
        views=0,
        picture=None,
        avatar_picture=None,
        forked_from_id=forked_from_id,
        forked_from_name=forked_from_name,
        background=parse_background_config(background),
    )
    db.add(char)
    db.commit()
    db.refresh(char)

    if needs_text_review:
        reason = f"Text moderation suggested REVIEW ({review_field}: {review_label or 'Unknown'})"
        enqueue_character_review(
            db,
            character_id=char.id,
            source="moderation_review",
            reason=reason,
        )

    if picture:
        image_bytes = await picture.read()
        is_safe, label, suggestion, sub_label = moderate_image_with_decision(image_bytes)
        if not is_safe:
            detail_parts = [f"Image rejected by content moderation ({label})"]
            if sub_label:
                detail_parts.append(f"[SUBLABEL:{sub_label}]")
            raise HTTPException(status_code=400, detail=" ".join(detail_parts))
        if suggestion == "Review":
            enqueue_character_review(
                db,
                character_id=char.id,
                source="moderation_review",
                reason=f"Main image moderation suggested REVIEW ({label or 'Unknown'})",
            )
        import io
        char.picture = save_image(io.BytesIO(image_bytes), 'character', char.id, picture.filename)
    if avatar_picture:
        avatar_bytes = await avatar_picture.read()
        is_safe, label, suggestion, sub_label = moderate_image_with_decision(avatar_bytes)
        if not is_safe:
            detail_parts = [f"Avatar image rejected by content moderation ({label})"]
            if sub_label:
                detail_parts.append(f"[SUBLABEL:{sub_label}]")
            raise HTTPException(status_code=400, detail=" ".join(detail_parts))
        if suggestion == "Review":
            enqueue_character_review(
                db,
                character_id=char.id,
                source="moderation_review",
                reason=f"Avatar image moderation suggested REVIEW ({label or 'Unknown'})",
            )
        import io
        char.avatar_picture = save_image(
            io.BytesIO(avatar_bytes),
            'character',
            char.id,
            avatar_picture.filename,
            filename_prefix=f"character_avatar_{char.id}",
        )

    if background_picture:
        bg_bytes = await background_picture.read()
        is_safe, label, suggestion, sub_label = moderate_image_with_decision(bg_bytes)
        if not is_safe:
            detail_parts = [f"Background image rejected by content moderation ({label})"]
            if sub_label:
                detail_parts.append(f"[SUBLABEL:{sub_label}]")
            raise HTTPException(status_code=400, detail=" ".join(detail_parts))
        if suggestion == "Review":
            enqueue_character_review(
                db,
                character_id=char.id,
                source="moderation_review",
                reason=f"Background image moderation suggested REVIEW ({label or 'Unknown'})",
            )
        import io
        saved_url = save_image(
            io.BytesIO(bg_bytes),
            'character',
            char.id,
            background_picture.filename,
            filename_prefix=f"character_background_{char.id}",
        )
        # Update the background JSON with the saved URL
        current_bg = char.background or {}
        current_bg["url"] = saved_url
        char.background = current_bg

    # For forks: if no picture/avatar was uploaded, copy from the source character
    if forked_from_id:
        source_char = db.query(Character).filter(Character.id == forked_from_id).first()
        if source_char:
            if not picture and source_char.picture:
                copied = copy_stored_image(source_char.picture, 'character', char.id)
                if copied:
                    char.picture = copied
            if not avatar_picture and source_char.avatar_picture:
                copied = copy_stored_image(source_char.avatar_picture, 'character', char.id, filename_prefix=f"character_avatar_{char.id}")
                if copied:
                    char.avatar_picture = copied

    db.commit()
    db.refresh(char)

    return {
        "message": f"Character '{name}' created.",
        "credit_limits": get_credit_cap_info(current_user, db),
    }

@router.post("/api/update-character")
async def update_character(
    id: int = Form(...),
    name: str = Form(...),
    description: str = Form(...),
    tagline: str = Form(""),
    tags: List[str] = Form([]),
    greetings: str = Form("[]"),
    sample_dialogue: str = Form(""),
    model: str = Form("deepseek-v4-flash"),
    temperature: Optional[str] = Form(None),
    top_p: Optional[str] = Form(None),
    max_tokens: Optional[str] = Form(None),
    presence_penalty: Optional[str] = Form(None),
    frequency_penalty: Optional[str] = Form(None),
    interface_preference: Optional[str] = Form(None),
    time_awareness: Optional[bool] = Form(None),
    is_public: Optional[bool] = Form(None),
    is_forkable: Optional[bool] = Form(None),
    picture: UploadFile = File(None),
    avatar_picture: UploadFile = File(None),
    background: Optional[str] = Form(None),
    background_picture: UploadFile = File(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):

    char = db.query(Character).filter(Character.id == id).first()
    if not char or char.creator_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not allowed")

    active_ban = get_active_ban_type(current_user)
    if is_upload_banned(current_user):
        raise HTTPException(status_code=403, detail="UPLOAD_BANNED")
    shadow = active_ban == "shadow_ban"

    # Parse greetings from JSON string
    greetings_list = _parse_greetings(greetings)
    example_messages_text = _parse_example_messages(sample_dialogue)

    text_safe, needs_text_review, blocked_field, blocked_label, blocked_sub_label, blocked_keywords, review_field, review_label = moderate_form_payload_with_review({
        "name": name,
        "description": description,
        "tagline": tagline,
        "tags": tags,
        "greeting": _join_greetings_for_moderation(greetings_list),
        "sample_dialogue": example_messages_text,
    })
    if not text_safe:
        detail_parts = [f"Text rejected by content moderation ({blocked_field}: {blocked_label})"]
        if blocked_sub_label:
            detail_parts.append(f"[SUBLABEL:{blocked_sub_label}]")
        if blocked_keywords:
            detail_parts.append(f"[KEYWORDS:{blocked_keywords}]")
        raise HTTPException(
            status_code=400,
            detail=" ".join(detail_parts)
        )

    name = name.strip()
    # multipart transport converts LF to CRLF; normalize to LF-only so length
    # checks and DB storage count the same logical chars as the frontend.
    description = normalize_line_endings(description).strip()
    context_label = derive_context_label(description)
    
    error = validate_character_fields(name, description, tagline, greetings_list, example_messages_text, tags)
    if error:
        raise HTTPException(status_code=400, detail=error)
    
    can_create_private = True

    # Advanced character context_label is now open to all users (free & pro).

    # Private character creation is open to all users.
    final_is_public = is_public if is_public is not None else char.is_public
    if not final_is_public and not can_create_private:
        raise HTTPException(status_code=403, detail="Private characters are unavailable")

    final_is_forkable = is_forkable if is_forkable is not None else char.is_forkable

    char.name = name
    char.description = description
    char.tagline = normalize_line_endings(tagline).strip()
    char.tags = tags
    char.greetings = greetings_list
    char.example_messages = example_messages_text
    char.context_label = context_label
    chat_config = parse_character_chat_config(
        model=model,
        temperature=resolve_generation_param(temperature, char.temperature),
        top_p=resolve_generation_param(top_p, char.top_p),
        max_tokens=resolve_generation_param(max_tokens, char.max_tokens, integer=True),
        presence_penalty=resolve_generation_param(presence_penalty, char.presence_penalty),
        frequency_penalty=resolve_generation_param(frequency_penalty, char.frequency_penalty),
        interface_preference=interface_preference if interface_preference is not None else char.interface_preference,
        time_awareness=time_awareness if time_awareness is not None else char.time_awareness,
    )
    char.model = chat_config["model"]
    char.temperature = chat_config["temperature"]
    char.top_p = chat_config["top_p"]
    char.max_tokens = chat_config["max_tokens"]
    char.presence_penalty = chat_config["presence_penalty"]
    char.frequency_penalty = chat_config["frequency_penalty"]
    char.interface_preference = chat_config["interface_preference"]
    char.time_awareness = chat_config["time_awareness"]

    if is_public is not None:
        char.is_public = False if shadow else is_public
    if is_forkable is not None:
        char.is_forkable = is_forkable

    if picture:
        image_bytes = await picture.read()
        is_safe, label, suggestion, sub_label = moderate_image_with_decision(image_bytes)
        if not is_safe:
            detail_parts = [f"Image rejected by content moderation ({label})"]
            if sub_label:
                detail_parts.append(f"[SUBLABEL:{sub_label}]")
            raise HTTPException(status_code=400, detail=" ".join(detail_parts))
        if suggestion == "Review":
            enqueue_character_review(
                db,
                character_id=char.id,
                source="moderation_review",
                reason=f"Main image moderation suggested REVIEW ({label or 'Unknown'})",
            )
        import io
        char.picture = save_image(io.BytesIO(image_bytes), 'character', char.id, picture.filename)
    if avatar_picture:
        avatar_bytes = await avatar_picture.read()
        is_safe, label, suggestion, sub_label = moderate_image_with_decision(avatar_bytes)
        if not is_safe:
            detail_parts = [f"Avatar image rejected by content moderation ({label})"]
            if sub_label:
                detail_parts.append(f"[SUBLABEL:{sub_label}]")
            raise HTTPException(status_code=400, detail=" ".join(detail_parts))
        if suggestion == "Review":
            enqueue_character_review(
                db,
                character_id=char.id,
                source="moderation_review",
                reason=f"Avatar image moderation suggested REVIEW ({label or 'Unknown'})",
            )
        import io
        char.avatar_picture = save_image(
            io.BytesIO(avatar_bytes),
            'character',
            char.id,
            avatar_picture.filename,
            filename_prefix=f"character_avatar_{char.id}",
        )

    # Handle background config
    if background is not None:
        char.background = parse_background_config(background)

    if background_picture:
        bg_bytes = await background_picture.read()
        is_safe, label, suggestion, sub_label = moderate_image_with_decision(bg_bytes)
        if not is_safe:
            detail_parts = [f"Background image rejected by content moderation ({label})"]
            if sub_label:
                detail_parts.append(f"[SUBLABEL:{sub_label}]")
            raise HTTPException(status_code=400, detail=" ".join(detail_parts))
        if suggestion == "Review":
            enqueue_character_review(
                db,
                character_id=char.id,
                source="moderation_review",
                reason=f"Background image moderation suggested REVIEW ({label or 'Unknown'})",
            )
        import io
        saved_url = save_image(
            io.BytesIO(bg_bytes),
            'character',
            char.id,
            background_picture.filename,
            filename_prefix=f"character_background_{char.id}",
        )
        current_bg = char.background or {}
        current_bg["url"] = saved_url
        char.background = current_bg

    if needs_text_review:
        reason = f"Text moderation suggested REVIEW ({review_field}: {review_label or 'Unknown'})"
        enqueue_character_review(
            db,
            character_id=char.id,
            source="moderation_review",
            reason=reason,
        )

    db.commit()
    return {
        "message": "Character updated successfully",
        "credit_limits": get_credit_cap_info(current_user, db),
    }

@router.get("/api/characters", response_model=List[CharacterOut])
def get_characters(search: str = None, db: Session = Depends(get_db)):
    query = db.query(Character).filter(Character.is_public == True)
    if search:
        # Case-insensitive search by name
        query = query.filter(Character.name.ilike(f"%{search}%"))
    chars = query.all()
    return chars


@router.get("/api/character/{character_id}", response_model=CharacterOut)
def get_character(character_id: int, current_user: User = Depends(get_optional_current_user), db: Session = Depends(get_db)):
    row = (
        db.query(Character, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Character.creator_id == User.id)
        .filter(Character.id == character_id)
        .first()
    )
    c = row[0] if row else None
    if not c:
        raise HTTPException(status_code=404, detail="Character not found")

    # Enforce content moderation visibility rules
    if c.moderation_status == "takedown":
        # Taken-down: only the creator or admin may access
        if not current_user or (c.creator_id != current_user.id and not current_user.is_admin):
            raise HTTPException(status_code=404, detail="Character not found")
    elif not c.is_public and c.moderation_status != "restricted":
        # Privately set: only owner or admin
        if not current_user or (c.creator_id != current_user.id and not current_user.is_admin):
            raise HTTPException(status_code=404, detail="Character not found")
    # moderation_status == 'restricted': accessible via URL to everyone; no extra check
    c.creator_profile_pic = row[1] if row else None
    c.liked = bool(current_user and db.query(UserLikedCharacter).filter(
        UserLikedCharacter.user_id == current_user.id,
        UserLikedCharacter.character_id == c.id
    ).first())
    return c

@router.delete("/api/character/{character_id}/delete")
async def delete_character(
    character_id: int,
    request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
    ):
    char = db.query(Character).filter(Character.id == character_id).first()
    if not char:
        raise HTTPException(status_code=404, detail="Character not found")
    if char.creator_id != current_user.id:
        print("creator id:", char.creator_id)
        print("user id:", current_user.id)
        raise HTTPException(status_code=403, detail="Not authorized")


    picture_path = char.picture
    avatar_path = char.avatar_picture
    deleted_snapshot = {
        "character_id": character_id,
        "name": char.name,
        "string_id": getattr(char, "string_id", None),
    }
    db.delete(char)
    db.commit()
    delete_stored_image(picture_path)
    delete_stored_image(avatar_path)

    audit_request(
        request,
        action="delete_character",
        user_id=current_user.id,
        metadata=deleted_snapshot,
    )

    return {"message": "角色已删除"}

@router.get("/api/characters/popular", response_model=CharacterListOut)
def get_popular_characters(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    # Anonymous responses are identical for every viewer, so they can be cached
    # in Redis and by nginx. Authenticated requests keep the per-user `liked`
    # flags and always go straight to the database.
    cache_key = f"public:characters:popular:{int(short)}:{page}:{page_size}:{tag or ''}"
    if current_user is None:
        cached = get_cached_text(cache_key)
        if cached is not None:
            return Response(
                content=cached,
                media_type="application/json",
                headers=PUBLIC_CACHE_HEADERS,
            )

    base_query = (
        db.query(Character, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Character.creator_id == User.id)
        .filter(Character.is_public == True)
        .order_by(((Character.views + Character.likes * 3) / (func.extract('epoch', func.now() - Character.created_time) / 86400.0 + 2)).desc())
    )
    if tag:
        base_query = base_query.filter(Character.tags.any(tag))
    total = base_query.count()
    liked_ids = set()
    if current_user:
        liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()}
    if short:
        rows = base_query.limit(10).all()
        items = []
        for char, creator_profile_pic in rows:
            char.creator_profile_pic = creator_profile_pic
            char.liked = char.id in liked_ids
            items.append(char)
        payload = CharacterListOut(items=items, total=total, page=1, page_size=len(items), short=True)
    else:
        rows = base_query.offset((page - 1) * page_size).limit(page_size).all()
        items = []
        for char, creator_profile_pic in rows:
            char.creator_profile_pic = creator_profile_pic
            char.liked = char.id in liked_ids
            items.append(char)
        payload = CharacterListOut(items=items, total=total, page=page, page_size=page_size, short=False)

    if current_user is None:
        serialized = payload.model_dump_json()
        set_cached_text(cache_key, serialized)
        return Response(
            content=serialized,
            media_type="application/json",
            headers=PUBLIC_CACHE_HEADERS,
        )
    return payload

@router.get("/api/characters/recommended", response_model=CharacterListOut)
def get_recommended_characters(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
    ):
    items, total = get_cf_characters(db, current_user.id, page, page_size, short, tag)
    liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()}
    for char in items:
        char.liked = char.id in liked_ids
    if short:
        return CharacterListOut(items=items, total=total, page=1, page_size=len(items), short=True)
    return CharacterListOut(items=items, total=total, page=page, page_size=page_size, short=False)

@router.get("/api/characters/by-tag/{tag_name}", response_model=List[CharacterOut])
def get_characters_by_tag(
    tag_name: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_optional_current_user),
    limit: int = 12
):
    chars = db.query(Character).filter(
        Character.is_public == True,
        Character.tags.any(tag_name)
    ).order_by(
        Character.views.desc()
    ).limit(limit).all()
    liked_ids = set()
    if current_user:
        liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()}
    for char in chars:
        char.liked = char.id in liked_ids
    return chars

@router.get("/api/characters/recent", response_model=CharacterListOut)
def get_recent_characters(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    cache_key = f"public:characters:recent:{int(short)}:{page}:{page_size}:{tag or ''}"
    if current_user is None:
        cached = get_cached_text(cache_key)
        if cached is not None:
            return Response(
                content=cached,
                media_type="application/json",
                headers=PUBLIC_CACHE_HEADERS,
            )

    base_query = (
        db.query(Character, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Character.creator_id == User.id)
        .filter(Character.is_public == True)
        .order_by(Character.created_time.desc())
    )
    if tag:
        base_query = base_query.filter(Character.tags.any(tag))
    total = base_query.count()
    liked_ids = set()
    if current_user:
        liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()}
    if short:
        rows = base_query.limit(10).all()
        items = []
        for char, creator_profile_pic in rows:
            char.creator_profile_pic = creator_profile_pic
            char.liked = char.id in liked_ids
            items.append(char)
        payload = CharacterListOut(items=items, total=total, page=1, page_size=len(items), short=True)
    else:
        rows = base_query.offset((page - 1) * page_size).limit(page_size).all()
        items = []
        for char, creator_profile_pic in rows:
            char.creator_profile_pic = creator_profile_pic
            char.liked = char.id in liked_ids
            items.append(char)
        payload = CharacterListOut(items=items, total=total, page=page, page_size=page_size, short=False)

    if current_user is None:
        serialized = payload.model_dump_json()
        set_cached_text(cache_key, serialized)
        return Response(
            content=serialized,
            media_type="application/json",
            headers=PUBLIC_CACHE_HEADERS,
        )
    return payload

@router.get("/api/characters/following", response_model=CharacterListOut)
def get_following_characters(
    short: bool = Query(False),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Get public characters from creators the current user follows, ordered by recency."""
    from models import UserFollow
    if not current_user:
        return CharacterListOut(items=[], total=0, page=page, page_size=page_size, short=short)

    followed_ids_sq = (
        db.query(UserFollow.creator_id)
        .filter(UserFollow.follower_id == current_user.id)
        .subquery()
    )

    base_query = (
        db.query(Character, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Character.creator_id == User.id)
        .filter(Character.is_public == True)
        .filter(Character.creator_id.in_(followed_ids_sq))
        .order_by(Character.created_time.desc())
    )
    total = base_query.count()
    rows = base_query.offset((page - 1) * page_size).limit(page_size).all()
    items = []
    liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()}
    for char, creator_profile_pic in rows:
        char.creator_profile_pic = creator_profile_pic
        char.liked = char.id in liked_ids
        items.append(char)
    return CharacterListOut(items=items, total=total, page=page, page_size=page_size, short=short)

# ----------------------------------------------------------------

from typing import List

@router.get("/api/characters-created", response_model=CharacterListOut)
def get_user_created_characters(
    userId: str = Query(None),
    sort: str = Query("recent"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    """
    If userId is provided, fetch that user's created characters (public).
    Otherwise, fetch current user's created characters.
    """
    if userId:
        query = (
            db.query(Character, User.profile_pic.label("creator_profile_pic"))
            .outerjoin(User, Character.creator_id == User.id)
            .filter(Character.creator_id == userId)
        )
        # If viewing another user's creations, show only public
        if not current_user or current_user.id != userId:
            query = query.filter(Character.is_public == True, Character.moderation_status.is_(None))
    else:
        if not current_user:
            return CharacterListOut(items=[], total=0, page=1, page_size=0, short=False)
        query = (
            db.query(Character, User.profile_pic.label("creator_profile_pic"))
            .outerjoin(User, Character.creator_id == User.id)
            .filter(Character.creator_id == current_user.id)
        )

    if sort == "popular":
        query = query.order_by(Character.views.desc(), Character.created_time.desc())
    else:
        query = query.order_by(Character.created_time.desc())
    
    total = query.count()
    rows = query.offset((page - 1) * page_size).limit(page_size).all()
    items = []
    liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()} if current_user else set()
    for char, creator_profile_pic in rows:
        char.creator_profile_pic = creator_profile_pic
        char.liked = char.id in liked_ids
        items.append(char)
    return CharacterListOut(items=items, total=total, page=page, page_size=page_size, short=False)

@router.get("/api/characters-liked", response_model=CharacterListOut)
def get_user_liked_characters(
    sort: str = Query("recent"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    if not current_user:
        return CharacterListOut(items=[], total=0, page=1, page_size=0, short=False)

    query = (
        db.query(Character, User.profile_pic.label("creator_profile_pic"))
        .join(UserLikedCharacter, UserLikedCharacter.character_id == Character.id)
        .outerjoin(User, Character.creator_id == User.id)
        .filter(UserLikedCharacter.user_id == current_user.id, Character.is_public == True)
    )

    if sort == "popular":
        query = query.order_by(Character.views.desc(), Character.created_time.desc())
    else:
        query = query.order_by(Character.created_time.desc())

    total = query.count()
    rows = query.offset((page - 1) * page_size).limit(page_size).all()
    items = []
    for char, creator_profile_pic in rows:
        char.creator_profile_pic = creator_profile_pic
        char.liked = True
        items.append(char)
    return CharacterListOut(items=items, total=total, page=page, page_size=page_size, short=False)


@router.get("/api/characters-recent-chats", response_model=CharacterListOut)
def get_recent_chat_characters(
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=100),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Return characters the current user has recently chatted with, ordered by most recent chat."""
    if not current_user:
        return CharacterListOut(items=[], total=0, page=1, page_size=0, short=False)

    from sqlalchemy import func

    subq = (
        db.query(
            ChatHistory.character_id,
            func.max(ChatHistory.last_updated).label("last_chat")
        )
        .filter(
            ChatHistory.user_id == current_user.id,
            ChatHistory.character_id.isnot(None)
        )
        .group_by(ChatHistory.character_id)
        .subquery()
    )

    total = db.query(subq).count()

    rows = (
        db.query(Character, User.profile_pic.label("creator_profile_pic"))
        .join(subq, subq.c.character_id == Character.id)
        .outerjoin(User, Character.creator_id == User.id)
        .order_by(subq.c.last_chat.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
        .all()
    )

    items = []
    liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()}
    for char, creator_profile_pic in rows:
        char.creator_profile_pic = creator_profile_pic
        char.liked = char.id in liked_ids
        items.append(char)
    return CharacterListOut(items=items, total=total, page=page, page_size=page_size, short=False)


@router.get("/api/user/{user_id}/characters", response_model=List[CharacterOut])
def get_user_characters(user_id: str, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    query = db.query(Character).filter(Character.creator_id == user_id)
    if not current_user or current_user.id != user_id:
        query = query.filter(Character.is_public == True)
    characters = query.all()
    liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()} if current_user else set()
    for char in characters:
        char.liked = char.id in liked_ids
    return characters


# Returns: {"total_views": int, "total_likes": int}
@router.get("/api/user/{user_id}/character-stats")
def get_user_character_stats(user_id: str, db: Session = Depends(get_db)):
    # Only count public characters for other users, all for self (frontend should handle privacy)
    characters = db.query(Character.id).filter(Character.creator_id == user_id).all()
    char_ids = [c.id for c in characters]
    if not char_ids:
        return {"total_views": 0, "total_likes": 0}

    # Total likes: sum likes of all characters
    total_likes = db.query(func.coalesce(func.sum(Character.likes), 0)).filter(Character.id.in_(char_ids)).scalar() or 0

    # Total views: sum views of all characters
    total_views = db.query(func.coalesce(func.sum(Character.views), 0)).filter(Character.id.in_(char_ids)).scalar() or 0

    return {"total_views": total_views, "total_likes": total_likes}