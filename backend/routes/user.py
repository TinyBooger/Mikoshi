from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, Query, Body, Request
from passlib.context import CryptContext
from schemas import UserOut, UserListOut, CharacterOut, SceneOut, PersonaOut, PublicUserProfileOut
from sqlalchemy.orm import Session
from database import get_db
from models import User, Character, Scene, Persona, Tag, UserLikedCharacter, UserLikedScene, UserLikedPersona, UserCreditWalletLedger, UserFollow
from utils.session import get_current_user, get_optional_current_user
from utils.audit_logger import audit_request
from utils.local_storage_utils import save_image
from utils.image_moderation import moderate_image_with_decision
from utils.text_moderation import moderate_form_payload_with_review
from utils.user_utils import build_user_response, enrich_user_with_character_count, is_pro_active
from utils.validators import validate_account_fields
from utils.sms_utils import send_verification_code, verify_code
from utils.email_utils import (
    can_resend_email_code,
    generate_email_code,
    is_dev_environment,
    is_email_configured,
    send_email_change_code,
    store_email_code,
    verify_email_code,
)
from utils.credit_cap import get_credit_cap_info
from utils.invitation_utils import (
    count_today_invites,
    process_invitation_code,
    track_invitation,
    INVITATION_BONUS_CREDITS,
    INVITATION_MAX_PER_DAY,
)
from sqlalchemy import func, union_all
from datetime import datetime, UTC, timedelta
from typing import Optional
import re
import os

router = APIRouter()
pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")

# --- Browse Users Endpoints (MUST come before {user_id} route) ---

@router.get("/api/users/browse", response_model=UserListOut)
def browse_users(
    sort: str = Query("total_rank", pattern="^(total_rank|recent_hot|recent_updated|following)$"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get creators with selectable ranking modes."""

    if sort == "following":
        if not current_user:
            return UserListOut(items=[], total=0, page=page, page_size=page_size)
        followed_ids_sq = (
            db.query(UserFollow.creator_id)
            .filter(UserFollow.follower_id == current_user.id)
            .subquery()
        )
        query = db.query(User).filter(User.id.in_(followed_ids_sq))
        query = query.order_by(User.views.desc(), User.id.asc())
        total = query.count()
        users = query.offset((page - 1) * page_size).limit(page_size).all()
        items = [enrich_user_with_character_count(user, db, current_user) for user in users]
        return UserListOut(items=items, total=total, page=page, page_size=page_size)

    query = db.query(User)

    if sort in {"recent_hot", "recent_updated"}:
        latest_character_upload = (
            db.query(
                Character.creator_id.label("creator_id"),
                func.max(Character.created_time).label("latest_character_created_time"),
            )
            .filter(
                Character.creator_id.isnot(None),
                Character.is_public == True,
            )
            .group_by(Character.creator_id)
            .subquery()
        )

        query = (
            query.join(latest_character_upload, latest_character_upload.c.creator_id == User.id)
            .order_by(
                latest_character_upload.c.latest_character_created_time.desc(),
                User.views.desc(),
                User.id.asc(),
            )
        )
    else:
        query = query.order_by(User.views.desc(), User.id.asc())

    total = query.count()
    users = query.offset((page - 1) * page_size).limit(page_size).all()
    items = [enrich_user_with_character_count(user, db, current_user) for user in users]
    return UserListOut(items=items, total=total, page=page, page_size=page_size)

@router.get("/api/users/popular", response_model=UserListOut)
def get_popular_users(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    """Get popular users sorted by views."""
    query = db.query(User).order_by(User.views.desc(), User.id.asc())
    total = query.count()
    users = query.offset((page - 1) * page_size).limit(page_size).all()
    items = [enrich_user_with_character_count(user, db, current_user) for user in users]
    return UserListOut(items=items, total=total, page=page, page_size=page_size)

@router.get("/api/users/recent", response_model=UserListOut)
def get_recent_users(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db)
):
    """Get recently active users."""
    query = db.query(User).order_by(User.id.desc())
    total = query.count()
    users = query.offset((page - 1) * page_size).limit(page_size).all()
    items = [enrich_user_with_character_count(user, db, current_user) for user in users]
    return UserListOut(items=items, total=total, page=page, page_size=page_size)

@router.get("/api/users/recommended", response_model=UserListOut)
def get_recommended_users(
    current_user: User = Depends(get_current_user),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    db: Session = Depends(get_db)
):
    """Get recommended users."""
    if not current_user:
        # Return popular users if not authenticated
        query = db.query(User).order_by(User.views.desc(), User.id.asc())
        total = query.count()
        users = query.offset((page - 1) * page_size).limit(page_size).all()
        items = [enrich_user_with_character_count(user, db, current_user) for user in users]
        return UserListOut(items=items, total=total, page=page, page_size=page_size)

    # Recommend users with high engagement.
    # Exclude current user
    query = db.query(User).filter(User.id != current_user.id)
    
    query = query.order_by(User.views.desc(), User.id.asc())
    total = query.count()
    users = query.offset((page - 1) * page_size).limit(page_size).all()
    items = [enrich_user_with_character_count(user, db, current_user) for user in users]
    return UserListOut(items=items, total=total, page=page, page_size=page_size)


@router.get("/api/credit-limits")
def get_current_user_credit_limits(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    if not current_user:
        raise HTTPException(status_code=404, detail="User not found")
    return get_credit_cap_info(current_user, db)


@router.get("/api/users/me/invitation-code")
def get_my_invitation_code(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Return the current user's invitation code and stats."""
    if not current_user:
        raise HTTPException(status_code=404, detail="User not found")
    created_at = current_user.created_at
    if created_at and created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=UTC)
    invitation_deadline = created_at + timedelta(days=7) if created_at else None
    invited_by = db.query(User).filter(User.id == current_user.invited_by).first() if current_user.invited_by else None
    return {
        "invitation_code": getattr(current_user, "invitation_code", None),
        "invited_count": db.query(User).filter(User.invited_by == current_user.id).count(),
        "today_count": count_today_invites(db, current_user.id),
        "bonus_credits": INVITATION_BONUS_CREDITS,
        "max_per_day": INVITATION_MAX_PER_DAY,
        "can_accept_invitation": bool(
            not current_user.invited_by
            and invitation_deadline
            and datetime.now(UTC) < invitation_deadline
        ),
        "invited_by_name": invited_by.name if invited_by else None,
    }


@router.post("/api/users/me/accept-invitation")
def accept_invitation_code(
    payload: dict = Body(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    code = str(payload.get("invitation_code") or "").strip().upper()
    if not code:
        raise HTTPException(status_code=400, detail="请输入邀请码")

    inviter = db.query(User).filter(User.invitation_code == code).first()
    if not inviter:
        raise HTTPException(status_code=400, detail="邀请码无效")

    participants = (
        db.query(User)
        .filter(User.id.in_([current_user.id, inviter.id]))
        .order_by(User.id)
        .with_for_update()
        .populate_existing()
        .all()
    )
    participants_by_id = {participant.id: participant for participant in participants}
    user = participants_by_id.get(current_user.id)
    inviter = participants_by_id.get(inviter.id)
    if not user or not inviter:
        raise HTTPException(status_code=404, detail="User not found")
    if user.invited_by:
        raise HTTPException(status_code=400, detail="你已经接受过邀请")

    created_at = user.created_at
    if created_at and created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=UTC)
    if not created_at or datetime.now(UTC) >= created_at + timedelta(days=7):
        raise HTTPException(status_code=400, detail="邀请码仅可在注册后的7天内填写")

    is_valid, error = process_invitation_code(db, code, user.id)
    if not is_valid:
        raise HTTPException(status_code=400, detail=error or "邀请码无效")

    track_invitation(db, code, user)
    db.commit()
    return {
        "message": f"已接受{inviter.name}邀请并获得{INVITATION_BONUS_CREDITS:g}点数奖励，对方也已获得奖励",
        "inviter_name": inviter.name,
    }



# --- Universal Payment Order History ---
from models import PaymentOrder

@router.get("/api/payment/orders")
def get_payment_orders(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    orders = (
        db.query(PaymentOrder)
        .filter(PaymentOrder.user_id == current_user.id)
        .order_by(PaymentOrder.created_at.desc())
        .all()
    )
    return {
        "items": [
            {
                "out_trade_no": o.out_trade_no,
                "order_type": o.order_type,
                "trade_no": o.trade_no,
                "total_amount": o.total_amount,
                "status": o.status,
                "created_at": o.created_at,
                "error_message": o.error_message,
                "source": o.source,
                "refund_status": getattr(o, "refund_status", None),
            }
            for o in orders
        ]
    }

# --- Follow / Unfollow Endpoints (MUST come before {user_id} route) ---

@router.get("/api/users/me/following-ids")
def get_following_ids(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return the list of creator IDs that the current user follows."""
    if not current_user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    rows = db.query(UserFollow.creator_id).filter(UserFollow.follower_id == current_user.id).all()
    return {"following_ids": [r.creator_id for r in rows]}


@router.get("/api/me/interactions")
def get_my_interactions(
    character_ids: Optional[str] = Query(None, description="Comma-separated character IDs"),
    scene_ids: Optional[str] = Query(None, description="Comma-separated scene IDs"),
    persona_ids: Optional[str] = Query(None, description="Comma-separated persona IDs"),
    include_following: bool = Query(False),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Personal overlay for public browse data.

    Public lists are served anonymously and cached, so per-viewer state (liked
    flags, followed creators) is fetched here in one small request and merged
    into the cached cards on the client.
    """
    if not current_user:
        raise HTTPException(status_code=401, detail="Not authenticated")

    def parse_ids(raw: Optional[str], label: str) -> list[int]:
        if not raw:
            return []
        try:
            values = [int(part) for part in raw.split(",") if part.strip()]
        except ValueError:
            raise HTTPException(status_code=400, detail=f"{label} must be comma-separated integers")
        return values[:300]

    selected_characters = parse_ids(character_ids, "character_ids")
    selected_scenes = parse_ids(scene_ids, "scene_ids")
    selected_personas = parse_ids(persona_ids, "persona_ids")

    liked_characters = []
    if selected_characters:
        liked_characters = [
            r.character_id
            for r in db.query(UserLikedCharacter.character_id).filter(
                UserLikedCharacter.user_id == current_user.id,
                UserLikedCharacter.character_id.in_(selected_characters),
            ).all()
        ]

    liked_scenes = []
    if selected_scenes:
        liked_scenes = [
            r.scene_id
            for r in db.query(UserLikedScene.scene_id).filter(
                UserLikedScene.user_id == current_user.id,
                UserLikedScene.scene_id.in_(selected_scenes),
            ).all()
        ]

    liked_personas = []
    if selected_personas:
        liked_personas = [
            r.persona_id
            for r in db.query(UserLikedPersona.persona_id).filter(
                UserLikedPersona.user_id == current_user.id,
                UserLikedPersona.persona_id.in_(selected_personas),
            ).all()
        ]

    following_ids = []
    if include_following:
        following_ids = [
            r.creator_id
            for r in db.query(UserFollow.creator_id).filter(
                UserFollow.follower_id == current_user.id
            ).all()
        ]

    return {
        "liked": {
            "character": liked_characters,
            "scene": liked_scenes,
            "persona": liked_personas,
        },
        "following_ids": following_ids,
    }


@router.get("/api/users/{target_id}/following")
def get_user_following(
    target_id: str,
    page: int = Query(1, ge=1),
    page_size: int = Query(30, ge=1, le=100),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db),
):
    """Return paginated list of users that target_id follows."""
    subq = (
        db.query(UserFollow.creator_id)
        .filter(UserFollow.follower_id == target_id)
        .subquery()
    )
    query = db.query(User).filter(User.id.in_(subq))
    total = query.count()
    users = query.offset((page - 1) * page_size).limit(page_size).all()
    items = [enrich_user_with_character_count(u, db, current_user) for u in users]
    return {"items": items, "total": total, "page": page, "page_size": page_size}


@router.get("/api/users/{target_id}/followers")
def get_user_followers(
    target_id: str,
    page: int = Query(1, ge=1),
    page_size: int = Query(30, ge=1, le=100),
    current_user: User = Depends(get_optional_current_user),
    db: Session = Depends(get_db),
):
    """Return paginated list of users who follow target_id."""
    subq = (
        db.query(UserFollow.follower_id)
        .filter(UserFollow.creator_id == target_id)
        .subquery()
    )
    query = db.query(User).filter(User.id.in_(subq))
    total = query.count()
    users = query.offset((page - 1) * page_size).limit(page_size).all()
    items = [enrich_user_with_character_count(u, db, current_user) for u in users]
    return {"items": items, "total": total, "page": page, "page_size": page_size}


@router.get("/api/users/{target_id}/follow-counts")
def get_follow_counts(
    target_id: str,
    db: Session = Depends(get_db),
):
    """Return follower and following counts for a user."""
    following_count = db.query(UserFollow).filter(UserFollow.follower_id == target_id).count()
    follower_count = db.query(UserFollow).filter(UserFollow.creator_id == target_id).count()
    return {"following_count": following_count, "follower_count": follower_count}


@router.post("/api/users/{creator_id}/follow")
def follow_user(
    creator_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not current_user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    if current_user.id == creator_id:
        raise HTTPException(status_code=400, detail="Cannot follow yourself")
    creator = db.query(User).filter(User.id == creator_id).first()
    if not creator:
        raise HTTPException(status_code=404, detail="Creator not found")
    existing = db.query(UserFollow).filter_by(follower_id=current_user.id, creator_id=creator_id).first()
    if not existing:
        db.add(UserFollow(follower_id=current_user.id, creator_id=creator_id))
        db.commit()
    return {"following": True}


@router.delete("/api/users/{creator_id}/follow")
def unfollow_user(
    creator_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not current_user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    follow = db.query(UserFollow).filter_by(follower_id=current_user.id, creator_id=creator_id).first()
    if follow:
        db.delete(follow)
        db.commit()
    return {"following": False}


# --- Single User Endpoints (comes AFTER specific routes above) ---

@router.get("/api/user/{user_id}", response_model=PublicUserProfileOut)
def get_user_by_id(user_id: str, db: Session = Depends(get_db)):
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    return {
        "id": user.id,
        "name": user.name,
        "profile_pic": user.profile_pic,
        "bio": user.bio,
        "pro_active": is_pro_active(user),
    }

# Add alias for plural endpoint for frontend compatibility
@router.get("/api/users/{user_id}", response_model=PublicUserProfileOut)
def get_user_by_id_alias(user_id: str, db: Session = Depends(get_db)):
    return get_user_by_id(user_id, db)

@router.post("/api/update-profile")
async def update_profile(
    request: Request,
    name: str = Form(...),
    bio: str = Form(None),
    profile_pic: UploadFile = File(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    if not current_user:
        raise HTTPException(status_code=404, detail="User not found")
    
    error = validate_account_fields(name=name)
    if error:
        raise HTTPException(status_code=400, detail=error)

    text_safe, _, blocked_field, blocked_label, _, _, _, _ = moderate_form_payload_with_review({
        "name": name,
        "bio": bio,
    })
    if not text_safe:
        raise HTTPException(
            status_code=400,
            detail=f"Text rejected by content moderation ({blocked_field}: {blocked_label})"
        )

    current_user.name = name
    if bio is not None:
        current_user.bio = bio

    if profile_pic:
        # Moderate the image before saving
        image_bytes = await profile_pic.read()
        is_safe, label, _, _ = moderate_image_with_decision(image_bytes)
        if not is_safe:
            raise HTTPException(status_code=400, detail=f"Profile image rejected by content moderation ({label})")
        import io
        current_user.profile_pic = save_image(io.BytesIO(image_bytes), 'user', current_user.id, profile_pic.filename)

    db.commit()
    db.refresh(current_user)

    audit_request(
        request,
        action="update_profile",
        user_id=current_user.id,
        metadata={"name": current_user.name, "avatar_changed": bool(profile_pic)},
    )

    return {"message": "个人资料已更新"}

# -------------------------- Like/Unlike Endpoints --------------------------

@router.post("/api/like/{entity_type}/{entity_id}")
def like_entity(
    entity_type: str,
    entity_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    entity_map = {
        "character": (Character, UserLikedCharacter, "character_id"),
        "scene": (Scene, UserLikedScene, "scene_id"),
        "persona": (Persona, UserLikedPersona, "persona_id"),
    }
    if entity_type not in entity_map:
        raise HTTPException(status_code=400, detail="Invalid entity type")

    Model, LikeModel, id_field = entity_map[entity_type]
    entity = db.query(Model).filter(getattr(Model, "id") == entity_id).first()
    if not entity:
        raise HTTPException(status_code=404, detail=f"{entity_type.capitalize()} not found")

    # Get the creator of the entity
    creator = db.query(User).filter(User.id == entity.creator_id).first() if getattr(entity, "creator_id", None) else None
    if not creator:
        raise HTTPException(status_code=404, detail=f"{entity_type.capitalize()} creator not found")

    # Check if user already liked this entity
    filter_kwargs = {"user_id": current_user.id, id_field: entity_id}
    existing_like = db.query(LikeModel).filter_by(**filter_kwargs).first()
    if existing_like:
        raise HTTPException(status_code=400, detail=f"Already liked this {entity_type}")

    # Create like record
    like = LikeModel(user_id=current_user.id, **{id_field: entity_id})
    db.add(like)

    # Update entity like count
    entity.likes = (entity.likes or 0) + 1

    # Update creator's total likes count
    creator.likes = (creator.likes or 0) + 1

    # Update user's liked tags (if entity has tags)
    tags = getattr(entity, "tags", [])
    for tag in tags or []:
        db_tag = db.query(Tag).filter(Tag.name == tag).first()
        if db_tag:
            db_tag.likes += 1
        if tag not in current_user.liked_tags:
            current_user.liked_tags = current_user.liked_tags + [tag]

    db.commit()

    return {"likes": entity.likes}

# Unlike route for character, scene, or persona
@router.post("/api/unlike/{entity_type}/{entity_id}")
def unlike_entity(
    entity_type: str,
    entity_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    entity_map = {
        "character": (Character, UserLikedCharacter, "character_id"),
        "scene": (Scene, UserLikedScene, "scene_id"),
        "persona": (Persona, UserLikedPersona, "persona_id"),
    }
    if entity_type not in entity_map:
        raise HTTPException(status_code=400, detail="Invalid entity type")

    Model, LikeModel, id_field = entity_map[entity_type]
    entity = db.query(Model).filter(getattr(Model, "id") == entity_id).first()
    if not entity:
        raise HTTPException(status_code=404, detail=f"{entity_type.capitalize()} not found")

    creator = db.query(User).filter(User.id == entity.creator_id).first() if getattr(entity, "creator_id", None) else None
    if not creator:
        raise HTTPException(status_code=404, detail=f"{entity_type.capitalize()} creator not found")

    filter_kwargs = {"user_id": current_user.id, id_field: entity_id}
    existing_like = db.query(LikeModel).filter_by(**filter_kwargs).first()
    if not existing_like:
        raise HTTPException(status_code=400, detail=f"You have not liked this {entity_type}")

    db.delete(existing_like)

    # Update entity like count
    if entity.likes and entity.likes > 0:
        entity.likes -= 1

    # Update creator's total likes count
    if creator.likes and creator.likes > 0:
        creator.likes -= 1

    # Update user's liked tags (if entity has tags)
    tags = getattr(entity, "tags", [])
    for tag in tags or []:
        db_tag = db.query(Tag).filter(Tag.name == tag).first()
        if db_tag and db_tag.likes and db_tag.likes > 0:
            db_tag.likes -= 1
        if tag in current_user.liked_tags:
            # Remove tag if user has no more likes for this tag
            # (Optional: check if user still likes any entity with this tag)
            current_user.liked_tags = [t for t in current_user.liked_tags if t != tag]

    db.commit()
    return {"likes": entity.likes}


# -------------------------- Check Liked Status for Multiple Entities --------------------------

@router.get("/api/is-liked-multi")
def is_liked_multi(
    character_id: Optional[int] = Query(None),
    scene_id: Optional[int] = Query(None),
    persona_id: Optional[int] = Query(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    if not current_user:
        raise HTTPException(status_code=401, detail="Not authenticated")

    result = {}

    if character_id is not None:
        like = db.query(UserLikedCharacter).filter_by(user_id=current_user.id, character_id=character_id).first()
        result["character"] = {"id": character_id, "liked": bool(like)}

    if scene_id is not None:
        like = db.query(UserLikedScene).filter_by(user_id=current_user.id, scene_id=scene_id).first()
        result["scene"] = {"id": scene_id, "liked": bool(like)}

    if persona_id is not None:
        like = db.query(UserLikedPersona).filter_by(user_id=current_user.id, persona_id=persona_id).first()
        result["persona"] = {"id": persona_id, "liked": bool(like)}

    return result


# -------------------------- Increment Views for Multiple Entities --------------------------
@router.post("/api/views/increment-multi")
def increment_views_multi(
    payload: dict = Body(...),
    db: Session = Depends(get_db)
):
    character_id = payload.get("character_id")
    scene_id = payload.get("scene_id")
    persona_id = payload.get("persona_id")

    updated = {}

    if character_id is not None:
        char = db.query(Character).filter(Character.id == character_id).first()
        if char:
            char.views = (char.views or 0) + 1
            updated["character"] = {"id": character_id, "views": char.views}
            creator = db.query(User).filter(User.id == char.creator_id).first() if char.creator_id else None
            if creator:
                creator.views = (creator.views or 0) + 1

    if scene_id is not None:
        scene = db.query(Scene).filter(Scene.id == scene_id).first()
        if scene:
            scene.views = (scene.views or 0) + 1
            updated["scene"] = {"id": scene_id, "views": scene.views}
            creator = db.query(User).filter(User.id == scene.creator_id).first() if scene.creator_id else None
            if creator:
                creator.views = (creator.views or 0) + 1

    if persona_id is not None:
        persona = db.query(Persona).filter(Persona.id == persona_id).first()
        if persona:
            persona.views = (persona.views or 0) + 1
            updated["persona"] = {"id": persona_id, "views": persona.views}
            creator = db.query(User).filter(User.id == persona.creator_id).first() if persona.creator_id else None
            if creator:
                creator.views = (creator.views or 0) + 1

    db.commit()
    return {"message": "views updated", "updated": updated}


CHANGE_EMAIL_CODE_PURPOSE = 'change_email'
EMAIL_PATTERN = re.compile(r'^[^@\s]+@[^@\s]+\.[^@\s]+$')
MAX_EMAIL_LENGTH = 100


def _extract_new_email(payload: dict) -> str:
    """从请求体中取出新邮箱并去除首尾空白。"""
    raw = payload.get('newEmail') or payload.get('new_email') or ''
    return str(raw).strip()


@router.post('/api/change-email/send-code')
def send_change_email_code(
    request: Request,
    payload: dict = Body(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    步骤1：向新邮箱发送验证码（验证通过后才会真正更换邮箱）
    """
    new_email = _extract_new_email(payload)
    if not new_email:
        raise HTTPException(status_code=400, detail='请输入新邮箱')

    if len(new_email) > MAX_EMAIL_LENGTH:
        raise HTTPException(status_code=400, detail=f'邮箱过长（最多 {MAX_EMAIL_LENGTH} 字）')

    if not EMAIL_PATTERN.match(new_email):
        raise HTTPException(status_code=400, detail='邮箱格式不正确')

    if current_user.email and new_email == current_user.email.strip():
        raise HTTPException(status_code=400, detail='新邮箱与当前邮箱相同')

    if db.query(User).filter(User.email == new_email).first():
        raise HTTPException(status_code=400, detail='该邮箱已被其他账号使用')

    if not can_resend_email_code(new_email, CHANGE_EMAIL_CODE_PURPOSE):
        raise HTTPException(status_code=400, detail='请求过于频繁，请60秒后再试')

    code = generate_email_code()

    # 发送邮件；发送失败时不写入缓存，避免触发 60 秒冷却
    if is_email_configured():
        send_result = send_email_change_code(new_email, code)
        if not send_result.get('success'):
            audit_request(
                request,
                action="change_email_code_requested",
                user_id=current_user.id,
                status="failure",
                error_message=send_result.get('message'),
                metadata={"new_email": new_email},
            )
            raise HTTPException(status_code=400, detail=send_result.get('message') or '验证码发送失败，请稍后重试')
    elif is_dev_environment():
        # 未配置邮件服务时，开发环境打印验证码，便于本地调试
        print(f"[DEV] 更换邮箱验证码 {new_email}: {code}")
    else:
        audit_request(
            request,
            action="change_email_code_requested",
            user_id=current_user.id,
            status="failure",
            error_message="Email service not configured",
            metadata={"new_email": new_email},
        )
        raise HTTPException(status_code=400, detail='邮件服务未配置，请联系管理员')

    store_email_code(new_email, CHANGE_EMAIL_CODE_PURPOSE, code)

    audit_request(
        request,
        action="change_email_code_requested",
        user_id=current_user.id,
        metadata={"new_email": new_email},
    )

    result = {"message": "验证码已发送到新邮箱"}
    # 仅非生产环境返回验证码，便于开发/自动化测试
    if is_dev_environment():
        result['code'] = code
    return result


@router.post('/api/change-email/confirm')
def confirm_change_email(
    request: Request,
    payload: dict = Body(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    步骤2：校验新邮箱验证码并完成更换
    """
    new_email = _extract_new_email(payload)
    code = str(payload.get('code') or '').strip()

    if not new_email or not code:
        raise HTTPException(status_code=400, detail='缺少必要参数')

    if not EMAIL_PATTERN.match(new_email):
        raise HTTPException(status_code=400, detail='邮箱格式不正确')

    # 再次检查新邮箱是否已被使用
    if db.query(User).filter(User.email == new_email).first():
        raise HTTPException(status_code=400, detail='该邮箱已被其他账号使用')

    if not verify_email_code(new_email, CHANGE_EMAIL_CODE_PURPOSE, code):
        audit_request(
            request,
            action="change_email",
            user_id=current_user.id,
            status="failure",
            error_message="Invalid or expired verification code",
            metadata={"new_email": new_email},
        )
        raise HTTPException(status_code=400, detail='验证码错误或已过期')

    old_email = current_user.email
    current_user.email = new_email
    db.commit()

    audit_request(
        request,
        action="change_email",
        user_id=current_user.id,
        metadata={"old_email": old_email, "new_email": new_email},
    )

    return {"message": "邮箱更换成功", "email": new_email}


@router.post('/api/change-phone/send-current-code')
async def send_code_to_current_phone(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    步骤1：发送验证码到当前手机号
    """
    if not current_user.phone_number:
        raise HTTPException(status_code=400, detail='当前账号未绑定手机号')
    
    # 发送验证码到当前手机号
    result = await send_verification_code(current_user.phone_number)
    
    if not result.get('success'):
        raise HTTPException(status_code=400, detail=result.get('message', '发送验证码失败'))
    
    return {
        "message": "验证码已发送到当前手机号",
        "phone_hint": current_user.phone_number[-4:]  # 只返回后4位
    }


@router.post('/api/change-phone/verify-current')
def verify_current_phone(
    payload: dict = Body(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    步骤2：验证当前手机号的验证码
    """
    code = payload.get('code')
    if not code:
        raise HTTPException(status_code=400, detail='请输入验证码')
    
    if not current_user.phone_number:
        raise HTTPException(status_code=400, detail='当前账号未绑定手机号')
    
    # 验证验证�?
    if not verify_code(current_user.phone_number, code):
        raise HTTPException(status_code=400, detail='验证码错误或已过期')
    
    return {"message": "当前手机号验证成功", "verified": True}


@router.post('/api/change-phone/send-new-code')
async def send_code_to_new_phone(
    payload: dict = Body(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    步骤3：发送验证码到新手机�?
    """
    new_phone = payload.get('newPhone')
    if not new_phone:
        raise HTTPException(status_code=400, detail='请输入新手机号')
    
    # 验证手机号格式
    if not re.match(r'^1[3-9]\d{9}$', new_phone):
        raise HTTPException(status_code=400, detail='手机号格式不正确')
    
    # 检查新手机号是否已被使用
    existing_user = db.query(User).filter(User.phone_number == new_phone).first()
    if existing_user:
        raise HTTPException(status_code=400, detail='该手机号已被其他账号使用')
    
    # 发送验证码到新手机号
    result = await send_verification_code(new_phone)
    
    if not result.get('success'):
        raise HTTPException(status_code=400, detail=result.get('message', '发送验证码失败'))
    
    return {
        "message": "验证码已发送到新手机号",
        "phone_hint": new_phone[-4:]
    }


@router.post('/api/change-phone/confirm')
def confirm_phone_change(
    request: Request,
    payload: dict = Body(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    步骤4：验证新手机号验证码并完成更换
    """
    new_phone = payload.get('newPhone')
    code = payload.get('code')
    
    if not new_phone or not code:
        raise HTTPException(status_code=400, detail='缺少必要参数')
    
    # 验证手机号格�?
    if not re.match(r'^1[3-9]\d{9}$', new_phone):
        raise HTTPException(status_code=400, detail='手机号格式不正确')
    
    # 再次检查新手机号是否已被使�?
    existing_user = db.query(User).filter(User.phone_number == new_phone).first()
    if existing_user:
        raise HTTPException(status_code=400, detail='该手机号已被其他账号使用')
    
    # 验证新手机号的验证码
    if not verify_code(new_phone, code):
        raise HTTPException(status_code=400, detail='验证码错误或已过期')
    
    # 更新手机号
    old_phone = current_user.phone_number
    current_user.phone_number = new_phone
    db.commit()

    audit_request(
        request,
        action="change_phone",
        user_id=current_user.id,
        metadata={"old_phone_hint": old_phone[-4:] if old_phone else None, "new_phone_hint": new_phone[-4:]},
    )

    return {
        "message": "手机号更换成功",
        "old_phone_hint": old_phone[-4:] if old_phone else "",
        "new_phone_hint": new_phone[-4:]
    }


@router.post('/api/delete-account/send-code')
async def send_delete_account_code(current_user: User = Depends(get_current_user)):
    if getattr(current_user, "hashed_password", None):
        raise HTTPException(status_code=400, detail='当前账号请使用密码验证')
    if not current_user.phone_number:
        raise HTTPException(status_code=400, detail='当前账号没有可用于验证的手机号')

    result = await send_verification_code(current_user.phone_number)
    if not result.get('success'):
        raise HTTPException(status_code=400, detail=result.get('message', '验证码发送失败'))

    return {
        "message": "验证码已发送到绑定手机号",
        "phone_hint": current_user.phone_number[-4:],
    }


@router.post('/api/delete-account')
def delete_account(request: Request, payload: dict = Body(...), current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    confirm = payload.get('confirm') is True
    if not confirm:
        raise HTTPException(status_code=400, detail='Missing confirmation')

    hashed_password = getattr(current_user, "hashed_password", None)
    if hashed_password:
        password = payload.get('password')
        if not isinstance(password, str) or not password:
            raise HTTPException(status_code=400, detail='请输入当前密码')
        if not pwd_context.verify(password, hashed_password):
            raise HTTPException(status_code=401, detail='当前密码不正确')
    else:
        code = payload.get('code')
        if not current_user.phone_number:
            raise HTTPException(status_code=400, detail='当前账号没有可用于验证的方式')
        if not isinstance(code, str) or not code:
            raise HTTPException(status_code=400, detail='请输入短信验证码')
        if not verify_code(current_user.phone_number, code):
            raise HTTPException(status_code=401, detail='验证码错误或已过期')

    # Snapshot identity before the row is gone - audit_logs.user_id has no FK
    # so the entry survives the deletion.
    deleted_snapshot = {
        "email": current_user.email,
        "name": current_user.name,
        "phone_number": current_user.phone_number,
    }

    # Attempt to delete user's profile image from local storage
    try:
        from utils.local_storage_utils import delete_image
        try:
            delete_image('user', current_user.id)
        except Exception:
            # non-fatal - continue
            pass
    except Exception:
        # utils may not be available; continue
        pass

    audit_request(
        request,
        action="delete_account",
        user_id=current_user.id,
        metadata=deleted_snapshot,
    )

    # Hard delete the user row (this should cascade deletes for related junction tables)
    db.delete(current_user)
    db.commit()
    return {"message": "Account deleted"}




@router.get("/api/following/feed")
def get_following_feed(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    creator_id: Optional[str] = Query(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return a time-ordered mixed feed of characters, scenes, and personas
    from creators the current user follows."""
    from datetime import datetime

    if not current_user:
        return {"items": [], "total": 0, "page": page, "page_size": page_size}

    followed_ids = [
        r.creator_id
        for r in db.query(UserFollow.creator_id)
        .filter(UserFollow.follower_id == current_user.id)
        .all()
    ]

    if not followed_ids:
        return {"items": [], "total": 0, "page": page, "page_size": page_size}
    if creator_id and creator_id not in followed_ids:
        return {"items": [], "total": 0, "page": page, "page_size": page_size}

    # Fetch all public items from each type for the followed creators
    char_rows = (
        db.query(Character, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Character.creator_id == User.id)
        .filter(Character.is_public == True, Character.creator_id.in_(followed_ids))
        .all()
    )
    scene_rows = (
        db.query(Scene, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Scene.creator_id == User.id)
        .filter(Scene.is_public == True, Scene.creator_id.in_(followed_ids))
        .all()
    )
    persona_rows = (
        db.query(Persona, User.profile_pic.label("creator_profile_pic"))
        .outerjoin(User, Persona.creator_id == User.id)
        .filter(Persona.is_public == True, Persona.creator_id.in_(followed_ids))
        .all()
    )

    all_items = []
    for char, pic in char_rows:
        char.creator_profile_pic = pic
        all_items.append(("character", char.created_time, char))
    for scene, pic in scene_rows:
        scene.creator_profile_pic = pic
        all_items.append(("scene", scene.created_time, scene))
    for persona, pic in persona_rows:
        persona.creator_profile_pic = pic
        all_items.append(("persona", persona.created_time, persona))

    # Sort by created_time descending (None treated as oldest)
    all_items.sort(key=lambda x: x[1] or datetime.min, reverse=True)
    if creator_id:
        all_items = [item for item in all_items if item[2].creator_id == creator_id]

    total = len(all_items)
    offset = (page - 1) * page_size
    page_slice = all_items[offset : offset + page_size]

    char_liked_ids = {r.character_id for r in db.query(UserLikedCharacter.character_id).filter(UserLikedCharacter.user_id == current_user.id).all()}
    scene_liked_ids = {r.scene_id for r in db.query(UserLikedScene.scene_id).filter(UserLikedScene.user_id == current_user.id).all()}
    persona_liked_ids = {r.persona_id for r in db.query(UserLikedPersona.persona_id).filter(UserLikedPersona.user_id == current_user.id).all()}

    result = []
    for item_type, _, obj in page_slice:
        if item_type == "character":
            obj.liked = obj.id in char_liked_ids
            d = CharacterOut.from_orm(obj).dict()
        elif item_type == "scene":
            obj.liked = obj.id in scene_liked_ids
            d = SceneOut.from_orm(obj).dict()
        else:
            obj.liked = obj.id in persona_liked_ids
            d = PersonaOut.from_orm(obj).dict()
        d["type"] = item_type
        result.append(d)

    return {"items": result, "total": total, "page": page, "page_size": page_size}


@router.get("/api/following/creators")
def get_following_creators(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return followed creators ordered by their most recent public upload."""
    followed_creator_ids = (
        db.query(UserFollow.creator_id)
        .filter(UserFollow.follower_id == current_user.id)
        .subquery()
    )
    recent_uploads = union_all(
        db.query(
            Character.creator_id.label("creator_id"),
            Character.created_time.label("created_time"),
        ).filter(
            Character.is_public == True,
            Character.creator_id.in_(followed_creator_ids),
        ).statement,
        db.query(
            Scene.creator_id.label("creator_id"),
            Scene.created_time.label("created_time"),
        ).filter(
            Scene.is_public == True,
            Scene.creator_id.in_(followed_creator_ids),
        ).statement,
        db.query(
            Persona.creator_id.label("creator_id"),
            Persona.created_time.label("created_time"),
        ).filter(
            Persona.is_public == True,
            Persona.creator_id.in_(followed_creator_ids),
        ).statement,
    ).subquery()
    latest_uploads = (
        db.query(
            recent_uploads.c.creator_id,
            func.max(recent_uploads.c.created_time).label("last_uploaded"),
        )
        .group_by(recent_uploads.c.creator_id)
        .subquery()
    )
    rows = (
        db.query(User, latest_uploads.c.last_uploaded)
        .join(UserFollow, UserFollow.creator_id == User.id)
        .outerjoin(latest_uploads, latest_uploads.c.creator_id == User.id)
        .filter(UserFollow.follower_id == current_user.id)
        .order_by(
            latest_uploads.c.last_uploaded.desc().nulls_last(),
            User.id.asc(),
        )
        .all()
    )
    return [
        {
            "id": creator.id,
            "name": creator.name,
            "profile_pic": creator.profile_pic,
            "last_uploaded": last_uploaded,
        }
        for creator, last_uploaded in rows
    ]
