from fastapi import APIRouter, Request, Depends, HTTPException, Form, UploadFile, File, Query, Response
from fastapi.responses import JSONResponse
from sqlalchemy import func
from sqlalchemy.orm import Session
from typing import List, Optional

from database import get_db
from models import Persona, User, Tag, UserLikedPersona
from schemas import PersonaOut, PersonaListOut
from utils.local_storage_utils import save_image, delete_stored_image, copy_stored_image
from utils.audit_logger import audit_request
from utils.image_moderation import moderate_image_with_decision
from utils.text_moderation import moderate_form_payload_with_review
from utils.text_normalization import normalize_line_endings
from utils.session import get_current_user, get_optional_current_user
from utils.collaborative_filtering import get_cf_personas
from datetime import datetime, UTC
from utils.user_utils import get_active_ban_type, is_upload_banned
from utils.public_cache import (
    PUBLIC_CACHE_HEADERS,
    get_cached_text,
    set_cached_text,
)

router = APIRouter()

MAX_NAME_LENGTH = 50
MAX_DESCRIPTION_LENGTH = 1500
MAX_INTRO_LENGTH = 200


# Popular Personas
@router.get("/api/personas/popular", response_model=PersonaListOut)
def get_popular_personas(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    cache_key = f"public:personas:popular:{int(short)}:{page}:{page_size}:{tag or ''}"
    if current_user is None:
        cached = get_cached_text(cache_key)
        if cached is not None:
            return Response(
                content=cached,
                media_type="application/json",
                headers=PUBLIC_CACHE_HEADERS,
            )

    base_query = (
        db.query(Persona, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Persona.creator_id == User.id)
        .filter(Persona.is_public == True)
        .order_by(((Persona.views + Persona.likes * 3) / (func.extract('epoch', func.now() - Persona.created_time) / 86400.0 + 2)).desc())
    )
    if tag:
        base_query = base_query.filter(Persona.tags.any(tag))
    total = base_query.count()
    liked_ids = set()
    if current_user:
        liked_ids = {
            r.persona_id for r in
            db.query(UserLikedPersona.persona_id).filter(UserLikedPersona.user_id == current_user.id).all()
        }
    if short:
        rows = base_query.limit(10).all()
        items = []
        for persona, creator_profile_pic in rows:
            persona.creator_profile_pic = creator_profile_pic
            persona.liked = persona.id in liked_ids
            items.append(persona)
        payload = PersonaListOut(items=items, total=total, page=1, page_size=len(items), short=True)
    else:
        rows = base_query.offset((page - 1) * page_size).limit(page_size).all()
        items = []
        for persona, creator_profile_pic in rows:
            persona.creator_profile_pic = creator_profile_pic
            persona.liked = persona.id in liked_ids
            items.append(persona)
        payload = PersonaListOut(items=items, total=total, page=page, page_size=page_size, short=False)

    if current_user is None:
        serialized = payload.model_dump_json()
        set_cached_text(cache_key, serialized)
        return Response(
            content=serialized,
            media_type="application/json",
            headers=PUBLIC_CACHE_HEADERS,
        )
    return payload

# Recent Personas
@router.get("/api/personas/recent", response_model=PersonaListOut)
def get_recent_personas(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    cache_key = f"public:personas:recent:{int(short)}:{page}:{page_size}:{tag or ''}"
    if current_user is None:
        cached = get_cached_text(cache_key)
        if cached is not None:
            return Response(
                content=cached,
                media_type="application/json",
                headers=PUBLIC_CACHE_HEADERS,
            )

    base_query = (
        db.query(Persona, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Persona.creator_id == User.id)
        .filter(Persona.is_public == True)
        .order_by(Persona.created_time.desc())
    )
    if tag:
        base_query = base_query.filter(Persona.tags.any(tag))
    total = base_query.count()
    liked_ids = set()
    if current_user:
        liked_ids = {
            r.persona_id for r in
            db.query(UserLikedPersona.persona_id).filter(UserLikedPersona.user_id == current_user.id).all()
        }
    if short:
        rows = base_query.limit(10).all()
        items = []
        for persona, creator_profile_pic in rows:
            persona.creator_profile_pic = creator_profile_pic
            persona.liked = persona.id in liked_ids
            items.append(persona)
        payload = PersonaListOut(items=items, total=total, page=1, page_size=len(items), short=True)
    else:
        rows = base_query.offset((page - 1) * page_size).limit(page_size).all()
        items = []
        for persona, creator_profile_pic in rows:
            persona.creator_profile_pic = creator_profile_pic
            persona.liked = persona.id in liked_ids
            items.append(persona)
        payload = PersonaListOut(items=items, total=total, page=page, page_size=page_size, short=False)

    if current_user is None:
        serialized = payload.model_dump_json()
        set_cached_text(cache_key, serialized)
        return Response(
            content=serialized,
            media_type="application/json",
            headers=PUBLIC_CACHE_HEADERS,
        )
    return payload

# Recommended Personas (collaborative filtering)
@router.get("/api/personas/recommended", response_model=PersonaListOut)
def get_recommended_personas(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    user_id = current_user.id if current_user else None
    items, total = get_cf_personas(db, user_id, page, page_size, short, tag)
    liked_ids = set()
    if current_user:
        liked_ids = {
            r.persona_id for r in
            db.query(UserLikedPersona.persona_id).filter(UserLikedPersona.user_id == current_user.id).all()
        }
    for persona in items:
        persona.liked = persona.id in liked_ids
    if short:
        return PersonaListOut(items=items, total=total, page=1, page_size=len(items), short=True)
    return PersonaListOut(items=items, total=total, page=page, page_size=page_size, short=False)

# ------------------- PERSONA CRUD ROUTES -------------------

# Create Persona
@router.post("/api/personas/", response_model=None)
async def create_persona(
    name: str = Form(...),
    description: str = Form(None),
    intro: str = Form(None),
    tags: List[str] = Form([]),
    is_public: bool = Form(False),
    is_forkable: bool = Form(False),
    forked_from_id: Optional[int] = Form(None),
    forked_from_name: Optional[str] = Form(None),
    picture: UploadFile = File(None),
    avatar_picture: UploadFile = File(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    active_ban = get_active_ban_type(current_user)
    if is_upload_banned(current_user):
        raise HTTPException(status_code=403, detail="UPLOAD_BANNED")
    shadow = active_ban == "shadow_ban"

    text_safe, _, blocked_field, blocked_label, _, _, _, _ = moderate_form_payload_with_review({
        "name": name,
        "description": description,
        "intro": intro,
        "tags": tags,
        "forked_from_name": forked_from_name,
    })
    if not text_safe:
        raise HTTPException(
            status_code=400,
            detail=f"Text rejected by content moderation ({blocked_field}: {blocked_label})"
        )

    name = name.strip()
    description = normalize_line_endings(description).strip() if description is not None else None
    intro = normalize_line_endings(intro).strip() if intro is not None else None

    if len(name) > MAX_NAME_LENGTH:
        raise HTTPException(status_code=400, detail=f"Name too long (max {MAX_NAME_LENGTH})")
    if description and len(description) > MAX_DESCRIPTION_LENGTH:
        raise HTTPException(status_code=400, detail=f"Description too long (max {MAX_DESCRIPTION_LENGTH})")
    if intro is not None and len(intro) > MAX_INTRO_LENGTH:
        raise HTTPException(status_code=400, detail=f"Intro too long (max {MAX_INTRO_LENGTH})")

    persona = Persona(
        name=name,
        description=description,
        intro=intro,
        tags=tags,
        creator_id=current_user.id,
        creator_name=current_user.name,
        created_time=datetime.now(UTC),
        is_public=False if shadow else is_public,
        is_forkable=is_forkable,
        picture=None,
        forked_from_id=forked_from_id,
        forked_from_name=forked_from_name,
    )
    db.add(persona)
    db.commit()
    db.refresh(persona)
    if picture:
        image_bytes = await picture.read()
        is_safe, label, _, _ = moderate_image_with_decision(image_bytes)
        if not is_safe:
            raise HTTPException(status_code=400, detail=f"Image rejected by content moderation ({label})")
        import io
        persona.picture = save_image(io.BytesIO(image_bytes), 'persona', persona.id, picture.filename)
        db.commit()
        db.refresh(persona)
    if avatar_picture:
        avatar_bytes = await avatar_picture.read()
        is_safe, label, _ = moderate_image_with_decision(avatar_bytes)
        if not is_safe:
            raise HTTPException(status_code=400, detail=f"Avatar image rejected by content moderation ({label})")
        import io
        persona.avatar_picture = save_image(
            io.BytesIO(avatar_bytes),
            'persona',
            persona.id,
            avatar_picture.filename,
            filename_prefix=f"persona_avatar_{persona.id}",
        )
        db.commit()
        db.refresh(persona)

    # For forks: if no picture/avatar was uploaded, copy from the source persona
    if forked_from_id:
        source_persona = db.query(Persona).filter(Persona.id == forked_from_id).first()
        if source_persona:
            if not picture and source_persona.picture:
                copied = copy_stored_image(source_persona.picture, 'persona', persona.id)
                if copied:
                    persona.picture = copied
            if not avatar_picture and source_persona.avatar_picture:
                copied = copy_stored_image(source_persona.avatar_picture, 'persona', persona.id, filename_prefix=f"persona_avatar_{persona.id}")
                if copied:
                    persona.avatar_picture = copied
        db.commit()
        db.refresh(persona)

    return JSONResponse(content={
        "id": persona.id,
        "message": "自设已创建"
    })



# Read all Personas or search by name
@router.get("/api/personas/", response_model=List[PersonaOut])
def get_personas(
    search: str = None,
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    query = db.query(Persona).filter(Persona.is_public == True)
    if search:
        query = query.filter(Persona.name.ilike(f"%{search}%"))
    personas = query.all()
    liked_ids = set()
    if current_user:
        liked_ids = {
            r.persona_id for r in
            db.query(UserLikedPersona.persona_id).filter(UserLikedPersona.user_id == current_user.id).all()
        }
    for persona in personas:
        persona.liked = persona.id in liked_ids
    return personas

# Read single Persona
@router.get("/api/personas/{persona_id}", response_model=PersonaOut)
def get_persona(persona_id: int, current_user: User = Depends(get_optional_current_user), db: Session = Depends(get_db)):
    persona = db.query(Persona).filter(Persona.id == persona_id).first()
    if not persona:
        raise HTTPException(status_code=404, detail="Persona not found")

    # Enforce content moderation visibility rules
    if persona.moderation_status == "takedown":
        if not current_user or (persona.creator_id != current_user.id and not current_user.is_admin):
            raise HTTPException(status_code=404, detail="Persona not found")
    elif not persona.is_public and persona.moderation_status != "restricted":
        if not current_user or (persona.creator_id != current_user.id and not current_user.is_admin):
            raise HTTPException(status_code=404, detail="Persona not found")
    # moderation_status == 'restricted': accessible via URL to everyone
    if current_user:
        liked = db.query(UserLikedPersona).filter_by(user_id=current_user.id, persona_id=persona_id).first()
        persona.liked = liked is not None
    else:
        persona.liked = False
    return persona

# Update Persona
@router.put("/api/personas/{persona_id}", response_model=None)
async def update_persona(
    persona_id: int,
    name: str = Form(None),
    description: str = Form(None),
    intro: str = Form(None),
    tags: List[str] = Form(None),
    is_public: Optional[bool] = Form(None),
    is_forkable: Optional[bool] = Form(None),
    picture: UploadFile = File(None),
    avatar_picture: UploadFile = File(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    persona = db.query(Persona).filter(Persona.id == persona_id).first()
    if not persona:
        raise HTTPException(status_code=404, detail="Persona not found")
    if persona.creator_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not authorized")

    active_ban = get_active_ban_type(current_user)
    if is_upload_banned(current_user):
        raise HTTPException(status_code=403, detail="UPLOAD_BANNED")
    shadow = active_ban == "shadow_ban"

    text_safe, _, blocked_field, blocked_label, _, _, _, _ = moderate_form_payload_with_review({
        "name": name,
        "description": description,
        "intro": intro,
        "tags": tags,
    })
    if not text_safe:
        raise HTTPException(
            status_code=400,
            detail=f"Text rejected by content moderation ({blocked_field}: {blocked_label})"
        )

    name = name.strip() if name is not None else None
    description = normalize_line_endings(description).strip() if description is not None else None
    intro = normalize_line_endings(intro).strip() if intro is not None else None

    if name is not None and len(name) > MAX_NAME_LENGTH:
        raise HTTPException(status_code=400, detail=f"Name too long (max {MAX_NAME_LENGTH})")
    if description is not None and len(description) > MAX_DESCRIPTION_LENGTH:
        raise HTTPException(status_code=400, detail=f"Description too long (max {MAX_DESCRIPTION_LENGTH})")
    if intro is not None and len(intro) > MAX_INTRO_LENGTH:
        raise HTTPException(status_code=400, detail=f"Intro too long (max {MAX_INTRO_LENGTH})")

    # Private personas are open to all users.
    final_is_public = is_public if is_public is not None else persona.is_public

    final_is_forkable = is_forkable if is_forkable is not None else persona.is_forkable

    if name is not None:
        persona.name = name
    if description is not None:
        persona.description = description
    if intro is not None:
        persona.intro = intro
    if tags is not None:
        persona.tags = tags
    if is_public is not None:
        persona.is_public = False if shadow else is_public
    if is_forkable is not None:
        persona.is_forkable = is_forkable
    if picture:
        image_bytes = await picture.read()
        is_safe, label, _, _ = moderate_image_with_decision(image_bytes)
        if not is_safe:
            raise HTTPException(status_code=400, detail=f"Image rejected by content moderation ({label})")
        import io
        persona.picture = save_image(io.BytesIO(image_bytes), 'persona', persona.id, picture.filename)
    if avatar_picture:
        avatar_bytes = await avatar_picture.read()
        is_safe, label, _, _ = moderate_image_with_decision(avatar_bytes)
        if not is_safe:
            raise HTTPException(status_code=400, detail=f"Avatar image rejected by content moderation ({label})")
        import io
        persona.avatar_picture = save_image(
            io.BytesIO(avatar_bytes),
            'persona',
            persona.id,
            avatar_picture.filename,
            filename_prefix=f"persona_avatar_{persona.id}",
        )
    db.commit()
    db.refresh(persona)
    return JSONResponse(content={
        "id": persona.id,
        "message": "自设已更新"
    })

# Delete Persona
@router.delete("/api/personas/{persona_id}", response_model=None)
def delete_persona(persona_id: int, request: Request, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    persona = db.query(Persona).filter(Persona.id == persona_id).first()
    if not persona:
        raise HTTPException(status_code=404, detail="Persona not found")
    if persona.creator_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not authorized")
    picture_path = persona.picture
    avatar_path = persona.avatar_picture
    deleted_snapshot = {
        "persona_id": persona_id,
        "name": persona.name,
        "string_id": getattr(persona, "string_id", None),
    }
    db.delete(persona)
    db.commit()
    delete_stored_image(picture_path)
    delete_stored_image(avatar_path)

    audit_request(
        request,
        action="delete_persona",
        user_id=current_user.id,
        metadata=deleted_snapshot,
    )

    return JSONResponse(content={"id": persona_id, "message": "自设已删除"})

# Set persona as default
@router.post("/api/personas/{persona_id}/set-default", response_model=None)
def set_persona_as_default(
    persona_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    persona = db.query(Persona).filter(Persona.id == persona_id).first()
    if not persona:
        raise HTTPException(status_code=404, detail="Persona not found")
    
    # Check if the persona belongs to the current user
    if persona.creator_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not authorized")
    
    user = db.query(User).filter(User.id == current_user.id).first()
    user.default_persona_id = persona_id
    db.commit()
    return JSONResponse(content={"id": persona_id, "message": "已设为默认自设"})

# Unset default persona
@router.post("/api/personas/unset-default", response_model=None)
def unset_default_persona(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    user = db.query(User).filter(User.id == current_user.id).first()
    user.default_persona_id = None
    db.commit()
    return JSONResponse(content={"message": "已取消默认自设"})

# ------------------- ADDITIONAL ROUTES -------------------
# Get personas created by a specific user (for profile page)
@router.get("/api/personas-created", response_model=PersonaListOut)
def get_personas_created(
    userId: str = Query(None),
    sort: str = Query("recent"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    """
    If userId is provided, fetch that user's created personas (public).
    Otherwise, fetch current user's created personas.
    """
    if userId:
        query = (
            db.query(Persona, User.profile_pic.label("creator_profile_pic"))
            .outerjoin(User, Persona.creator_id == User.id)
            .filter(Persona.creator_id == userId)
        )
        if not current_user or current_user.id != userId:
            query = query.filter(Persona.is_public == True, Persona.moderation_status.is_(None))
    else:
        if not current_user:
            return PersonaListOut(items=[], total=0, page=1, page_size=0, short=False)
        query = (
            db.query(Persona, User.profile_pic.label("creator_profile_pic"))
            .outerjoin(User, Persona.creator_id == User.id)
            .filter(Persona.creator_id == current_user.id)
        )

    if sort == "popular":
        query = query.order_by(Persona.views.desc(), Persona.created_time.desc())
    else:
        query = query.order_by(Persona.created_time.desc())
    
    total = query.count()
    rows = query.offset((page - 1) * page_size).limit(page_size).all()
    liked_ids = set()
    if current_user:
        liked_ids = {
            r.persona_id for r in
            db.query(UserLikedPersona.persona_id).filter(UserLikedPersona.user_id == current_user.id).all()
        }
    items = []
    for persona, creator_profile_pic in rows:
        persona.creator_profile_pic = creator_profile_pic
        persona.liked = persona.id in liked_ids
        items.append(persona)
    return PersonaListOut(items=items, total=total, page=page, page_size=page_size, short=False)

# Get personas liked by a user
@router.get("/api/personas-liked", response_model=PersonaListOut)
def get_personas_liked(
    userId: str = Query(None),
    sort: str = Query("recent"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    If userId is provided, fetch that user's liked personas.
    Otherwise, fetch current user's liked personas.
    """
    target_user_id = userId
    if userId:
        target_user_id = userId
    else:
        if not current_user:
            return PersonaListOut(items=[], total=0, page=1, page_size=0, short=False)
        target_user_id = current_user.id

    query = (
        db.query(Persona, User.profile_pic.label("creator_profile_pic"))
        .join(UserLikedPersona, UserLikedPersona.persona_id == Persona.id)
        .outerjoin(User, Persona.creator_id == User.id)
        .filter(UserLikedPersona.user_id == target_user_id, Persona.is_public == True)
    )

    if sort == "popular":
        query = query.order_by(Persona.views.desc(), Persona.created_time.desc())
    else:
        query = query.order_by(Persona.created_time.desc())

    total = query.count()
    rows = query.offset((page - 1) * page_size).limit(page_size).all()
    items = []
    for persona, creator_profile_pic in rows:
        persona.creator_profile_pic = creator_profile_pic
        persona.liked = True  # all results in this endpoint are already liked by target_user
        items.append(persona)
    return PersonaListOut(items=items, total=total, page=page, page_size=page_size, short=False)