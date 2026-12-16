
from fastapi import APIRouter, Depends, HTTPException, Form, UploadFile, File, Query, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import func
from sqlalchemy.orm import Session
from typing import List, Optional
import logging
from database import get_db
from models import Scene, User, UserLikedScene
from utils.local_storage_utils import save_image, delete_stored_image, copy_stored_image
from utils.audit_logger import audit_request
from utils.image_moderation import moderate_image_with_decision
from utils.text_moderation import moderate_form_payload_with_review
from utils.text_normalization import normalize_line_endings
from utils.session import get_current_user, get_optional_current_user
from utils.collaborative_filtering import get_cf_scenes
from datetime import datetime, UTC
from schemas import SceneOut, SceneListOut
from utils.user_utils import get_active_ban_type, is_upload_banned
from utils.public_cache import (
    PUBLIC_CACHE_HEADERS,
    get_cached_text,
    set_cached_text,
)


router = APIRouter()
logger = logging.getLogger(__name__)

MAX_NAME_LENGTH = 50
MAX_DESCRIPTION_LENGTH = 1500
MAX_INTRO_LENGTH = 100
MAX_GREETING_LENGTH = 200

# ------------------- SCENE CRUD ROUTES -------------------

# Create Scene
@router.post("/api/scenes/", response_model=None)
async def create_scene(
    name: str = Form(...),
    description: str = Form(...),
    intro: str = Form(None),
    greeting: str = Form(None),
    tags: List[str] = Form([]),
    is_public: bool = Form(False),
    is_forkable: bool = Form(False),
    forked_from_id: Optional[int] = Form(None),
    forked_from_name: Optional[str] = Form(None),
    picture: UploadFile = File(None),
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
        "greeting": greeting,
        "tags": tags,
        "forked_from_name": forked_from_name,
    })
    if not text_safe:
        raise HTTPException(
            status_code=400,
            detail=f"Text rejected by content moderation ({blocked_field}: {blocked_label})"
        )

    name = name.strip()
    description = normalize_line_endings(description).strip()
    intro = normalize_line_endings(intro).strip() if intro is not None else None
    greeting = normalize_line_endings(greeting).strip() if greeting is not None else None

    if len(name) > MAX_NAME_LENGTH:
        raise HTTPException(status_code=400, detail=f"Name too long (max {MAX_NAME_LENGTH})")
    if len(description) > MAX_DESCRIPTION_LENGTH:
        raise HTTPException(status_code=400, detail=f"Description too long (max {MAX_DESCRIPTION_LENGTH})")
    if intro is not None and len(intro) > MAX_INTRO_LENGTH:
        raise HTTPException(status_code=400, detail=f"Intro too long (max {MAX_INTRO_LENGTH})")
    if greeting is not None and len(greeting) > MAX_GREETING_LENGTH:
        raise HTTPException(status_code=400, detail=f"Greeting too long (max {MAX_GREETING_LENGTH})")

    scene = Scene(
        name=name,
        description=description,
        intro=intro,
        greeting=greeting,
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
    db.add(scene)
    db.commit()
    db.refresh(scene)
    if picture:
        image_bytes = await picture.read()
        is_safe, label, _, _ = moderate_image_with_decision(image_bytes)
        if not is_safe:
            raise HTTPException(status_code=400, detail=f"Image rejected by content moderation ({label})")
        import io
        scene.picture = save_image(io.BytesIO(image_bytes), 'scene', scene.id, picture.filename)
        db.commit()
        db.refresh(scene)

    # For forks: if no picture was uploaded, copy from the source scene
    if forked_from_id:
        source_scene = db.query(Scene).filter(Scene.id == forked_from_id).first()
        if source_scene and not picture and source_scene.picture:
            copied = copy_stored_image(source_scene.picture, 'scene', scene.id)
            if copied:
                scene.picture = copied
        db.commit()
        db.refresh(scene)

    return JSONResponse(content={
        "id": scene.id,
        "message": "场景已创建"
    })





# Read all Scenes or search by name
@router.get("/api/scenes/", response_model=List[SceneOut])
def get_scenes(search: str = None, db: Session = Depends(get_db)):
    query = db.query(Scene).filter(Scene.is_public == True)
    if search:
        # Case-insensitive search by name
        query = query.filter(Scene.name.ilike(f"%{search}%"))
    scenes = query.all()
    return scenes

# Get scenes created by a specific user (for profile page)
@router.get("/api/scenes-created", response_model=SceneListOut)
def get_scenes_created(
    userId: str = Query(None),
    sort: str = Query("recent"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    """
    If userId is provided, fetch that user's created scenes (public).
    Otherwise, fetch current user's created scenes.
    """
    if userId:
        query = (
            db.query(Scene, User.profile_pic.label("creator_profile_pic"))
            .outerjoin(User, Scene.creator_id == User.id)
            .filter(Scene.creator_id == userId)
        )
        if not current_user or current_user.id != userId:
            query = query.filter(Scene.is_public == True, Scene.moderation_status.is_(None))
    else:
        if not current_user:
            return SceneListOut(items=[], total=0, page=1, page_size=0, short=False)
        query = (
            db.query(Scene, User.profile_pic.label("creator_profile_pic"))
            .outerjoin(User, Scene.creator_id == User.id)
            .filter(Scene.creator_id == current_user.id)
        )

    if sort == "popular":
        query = query.order_by(Scene.views.desc(), Scene.created_time.desc())
    else:
        query = query.order_by(Scene.created_time.desc())
    
    total = query.count()
    rows = query.offset((page - 1) * page_size).limit(page_size).all()
    items = []
    liked_ids = {r.scene_id for r in db.query(UserLikedScene.scene_id).filter(UserLikedScene.user_id == current_user.id).all()} if current_user else set()
    for scene, creator_profile_pic in rows:
        scene.creator_profile_pic = creator_profile_pic
        scene.liked = scene.id in liked_ids
        items.append(SceneOut.from_orm(scene))
    return SceneListOut(items=items, total=total, page=page, page_size=page_size, short=False)


# Popular Scenes
@router.get("/api/scenes/popular", response_model=SceneListOut)
def get_popular_scenes(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    cache_key = f"public:scenes:popular:{int(short)}:{page}:{page_size}:{tag or ''}"
    if current_user is None:
        cached = get_cached_text(cache_key)
        if cached is not None:
            return Response(
                content=cached,
                media_type="application/json",
                headers=PUBLIC_CACHE_HEADERS,
            )

    base_query = (
        db.query(Scene, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Scene.creator_id == User.id)
        .filter(Scene.is_public == True)
        .order_by(((Scene.views + Scene.likes * 3) / (func.extract('epoch', func.now() - Scene.created_time) / 86400.0 + 2)).desc())
    )
    if tag:
        base_query = base_query.filter(Scene.tags.any(tag))
    total = base_query.count()
    liked_ids = set()
    if current_user:
        liked_ids = {r.scene_id for r in db.query(UserLikedScene.scene_id).filter(UserLikedScene.user_id == current_user.id).all()}
    if short:
        rows = base_query.limit(10).all()
        items = []
        for scene, creator_profile_pic in rows:
            scene.creator_profile_pic = creator_profile_pic
            scene.liked = scene.id in liked_ids
            items.append(SceneOut.from_orm(scene))
        payload = SceneListOut(items=items, total=total, page=1, page_size=len(items), short=True)
    else:
        rows = base_query.offset((page - 1) * page_size).limit(page_size).all()
        items = []
        for scene, creator_profile_pic in rows:
            scene.creator_profile_pic = creator_profile_pic
            scene.liked = scene.id in liked_ids
            items.append(SceneOut.from_orm(scene))
        payload = SceneListOut(items=items, total=total, page=page, page_size=page_size, short=False)

    if current_user is None:
        serialized = payload.model_dump_json()
        set_cached_text(cache_key, serialized)
        return Response(
            content=serialized,
            media_type="application/json",
            headers=PUBLIC_CACHE_HEADERS,
        )
    return payload

# Recent Scenes
@router.get("/api/scenes/recent", response_model=SceneListOut)
def get_recent_scenes(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    cache_key = f"public:scenes:recent:{int(short)}:{page}:{page_size}:{tag or ''}"
    if current_user is None:
        cached = get_cached_text(cache_key)
        if cached is not None:
            return Response(
                content=cached,
                media_type="application/json",
                headers=PUBLIC_CACHE_HEADERS,
            )

    base_query = (
        db.query(Scene, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Scene.creator_id == User.id)
        .filter(Scene.is_public == True)
        .order_by(Scene.created_time.desc())
    )
    if tag:
        base_query = base_query.filter(Scene.tags.any(tag))
    total = base_query.count()
    liked_ids = set()
    if current_user:
        liked_ids = {r.scene_id for r in db.query(UserLikedScene.scene_id).filter(UserLikedScene.user_id == current_user.id).all()}
    if short:
        rows = base_query.limit(10).all()
        items = []
        for scene, creator_profile_pic in rows:
            scene.creator_profile_pic = creator_profile_pic
            scene.liked = scene.id in liked_ids
            items.append(SceneOut.from_orm(scene))
        payload = SceneListOut(items=items, total=total, page=1, page_size=len(items), short=True)
    else:
        rows = base_query.offset((page - 1) * page_size).limit(page_size).all()
        items = []
        for scene, creator_profile_pic in rows:
            scene.creator_profile_pic = creator_profile_pic
            scene.liked = scene.id in liked_ids
            items.append(SceneOut.from_orm(scene))
        payload = SceneListOut(items=items, total=total, page=page, page_size=page_size, short=False)

    if current_user is None:
        serialized = payload.model_dump_json()
        set_cached_text(cache_key, serialized)
        return Response(
            content=serialized,
            media_type="application/json",
            headers=PUBLIC_CACHE_HEADERS,
        )
    return payload


# Recommended Scenes (collaborative filtering)
@router.get("/api/scenes/recommended", response_model=SceneListOut)
def get_recommended_scenes(
    short: bool = Query(True),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    tag: Optional[str] = Query(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    items, total = get_cf_scenes(db, current_user.id, page, page_size, short, tag)
    liked_ids = {r.scene_id for r in db.query(UserLikedScene.scene_id).filter(UserLikedScene.user_id == current_user.id).all()}
    for scene in items:
        scene.liked = scene.id in liked_ids
    if short:
        return SceneListOut(items=[SceneOut.from_orm(s) for s in items], total=total, page=1, page_size=len(items), short=True)
    return SceneListOut(items=[SceneOut.from_orm(s) for s in items], total=total, page=page, page_size=page_size, short=False)

# Read single Scene
@router.get("/api/scenes/{scene_id}", response_model=SceneOut)
def get_scene(scene_id: int, current_user: User = Depends(get_optional_current_user), db: Session = Depends(get_db)):
    row = (
        db.query(Scene, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Scene.creator_id == User.id)
        .filter(Scene.id == scene_id)
        .first()
    )
    scene = row[0] if row else None
    if not scene:
        raise HTTPException(status_code=404, detail="Scene not found")

    # Enforce content moderation visibility rules
    if scene.moderation_status == "takedown":
        if not current_user or (scene.creator_id != current_user.id and not current_user.is_admin):
            raise HTTPException(status_code=404, detail="Scene not found")
    elif not scene.is_public and scene.moderation_status != "restricted":
        if not current_user or (scene.creator_id != current_user.id and not current_user.is_admin):
            raise HTTPException(status_code=404, detail="Scene not found")
    # moderation_status == 'restricted': accessible via URL to everyone
    scene.creator_profile_pic = row[1] if row else None
    scene.liked = bool(current_user and db.query(UserLikedScene).filter(
        UserLikedScene.user_id == current_user.id,
        UserLikedScene.scene_id == scene.id
    ).first())
    return scene

# Update Scene
@router.put("/api/scenes/{scene_id}", response_model=None)
async def update_scene(
    scene_id: int,
    name: str = Form(None),
    description: str = Form(None),
    intro: str = Form(None),
    greeting: str = Form(None),
    tags: List[str] = Form(None),
    is_public: Optional[bool] = Form(None),
    is_forkable: Optional[bool] = Form(None),
    picture: UploadFile = File(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    scene = db.query(Scene).filter(Scene.id == scene_id).first()
    if not scene:
        raise HTTPException(status_code=404, detail="Scene not found")
    if scene.creator_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not authorized")

    active_ban = get_active_ban_type(current_user)
    if is_upload_banned(current_user):
        raise HTTPException(status_code=403, detail="UPLOAD_BANNED")
    shadow = active_ban == "shadow_ban"

    text_safe, _, blocked_field, blocked_label, _, _, _, _ = moderate_form_payload_with_review({
        "name": name,
        "description": description,
        "intro": intro,
        "greeting": greeting,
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
    greeting = normalize_line_endings(greeting).strip() if greeting is not None else None

    if name is not None and len(name) > MAX_NAME_LENGTH:
        raise HTTPException(status_code=400, detail=f"Name too long (max {MAX_NAME_LENGTH})")
    if description is not None and len(description) > MAX_DESCRIPTION_LENGTH:
        raise HTTPException(status_code=400, detail=f"Description too long (max {MAX_DESCRIPTION_LENGTH})")
    if intro is not None and len(intro) > MAX_INTRO_LENGTH:
        raise HTTPException(status_code=400, detail=f"Intro too long (max {MAX_INTRO_LENGTH})")
    if greeting is not None and len(greeting) > MAX_GREETING_LENGTH:
        raise HTTPException(status_code=400, detail=f"Greeting too long (max {MAX_GREETING_LENGTH})")

    # Private scenes are open to all users.
    final_is_public = is_public if is_public is not None else scene.is_public

    final_is_forkable = is_forkable if is_forkable is not None else scene.is_forkable

    if name is not None:
        scene.name = name
    if description is not None:
        scene.description = description
    if intro is not None:
        scene.intro = intro
    if greeting is not None:
        scene.greeting = greeting
    if tags is not None:
        scene.tags = tags
    if is_public is not None:
        scene.is_public = False if shadow else is_public
    if is_forkable is not None:
        scene.is_forkable = is_forkable
    if picture:
        image_bytes = await picture.read()
        is_safe, label, _, _ = moderate_image_with_decision(image_bytes)
        if not is_safe:
            raise HTTPException(status_code=400, detail=f"Image rejected by content moderation ({label})")
        import io
        scene.picture = save_image(io.BytesIO(image_bytes), 'scene', scene.id, picture.filename)
    db.commit()
    db.refresh(scene)
    return JSONResponse(content={
        "id": scene.id,
        "message": "场景已更新"
    })

# Delete Scene
@router.delete("/api/scenes/{scene_id}", response_model=None)
def delete_scene(scene_id: int, request: Request, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    scene = db.query(Scene).filter(Scene.id == scene_id).first()
    if not scene:
        raise HTTPException(status_code=404, detail="Scene not found")
    if scene.creator_id != current_user.id:
        raise HTTPException(status_code=403, detail="Not authorized")
    picture_path = scene.picture
    deleted_snapshot = {
        "scene_id": scene_id,
        "name": scene.name,
        "string_id": getattr(scene, "string_id", None),
    }
    db.delete(scene)
    db.commit()
    delete_stored_image(picture_path)

    audit_request(
        request,
        action="delete_scene",
        user_id=current_user.id,
        metadata=deleted_snapshot,
    )

    return JSONResponse(content={"id": scene_id, "message": "场景已删除"})

# ----------------------- END SCENE CRUD ROUTES -------------------

# Get scenes liked by a user
@router.get("/api/scenes-liked", response_model=SceneListOut)
def get_scenes_liked(
    userId: str = Query(None),
    sort: str = Query("recent"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    If userId is provided, fetch that user's liked scenes.
    Otherwise, fetch current user's liked scenes.
    """
    target_user_id = userId
    if userId:
        target_user_id = userId
    else:
        if not current_user:
            logger.debug("[scenes-liked] no current_user and no userId; returning empty list")
            return SceneListOut(items=[], total=0, page=1, page_size=0, short=False)
        target_user_id = current_user.id

    logger.debug(
        "[scenes-liked] fetch start target_user_id=%s requester_user_id=%s sort=%s page=%s page_size=%s",
        target_user_id,
        getattr(current_user, "id", None),
        sort,
        page,
        page_size,
    )

    query = (
        db.query(Scene, User.profile_pic.label("creator_profile_pic"))
        .join(UserLikedScene, UserLikedScene.scene_id == Scene.id)
        .outerjoin(User, Scene.creator_id == User.id)
        .filter(UserLikedScene.user_id == target_user_id, Scene.is_public == True)
    )

    if sort == "popular":
        query = query.order_by(Scene.views.desc(), Scene.created_time.desc())
    else:
        query = query.order_by(Scene.created_time.desc())

    total = query.count()
    rows = query.offset((page - 1) * page_size).limit(page_size).all()
    fetched_scene_ids = [scene.id for scene, _ in rows]
    logger.debug(
        "[scenes-liked] fetched total=%s returned=%s scene_ids=%s",
        total,
        len(rows),
        fetched_scene_ids,
    )
    items = []
    for scene, creator_profile_pic in rows:
        scene.creator_profile_pic = creator_profile_pic
        scene.liked = True
        items.append(SceneOut.from_orm(scene))
    return SceneListOut(items=items, total=total, page=page, page_size=page_size, short=False)