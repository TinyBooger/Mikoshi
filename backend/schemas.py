
from pydantic import BaseModel, EmailStr
from typing import Optional, List, Any, Union

class SceneOut(BaseModel):
    id: int
    name: str
    description: str
    intro: Optional[str] = None
    greeting: Optional[str] = None
    tags: List[str] = []
    creator_id: str
    creator_name: str
    creator_profile_pic: Optional[str] = None
    created_time: Any
    likes: int = 0
    views: int = 0
    picture: Optional[str] = None
    is_public: bool = False
    is_forkable: bool = False
    forked_from_id: Optional[int] = None
    forked_from_name: Optional[str] = None
    liked: bool = False
    moderation_status: Optional[str] = None
    appeal_under_review: bool = False

    class Config:
        from_attributes = True

class PersonaOut(BaseModel):
    id: int
    name: str
    description: Optional[str] = None
    intro: Optional[str] = None
    tags: list[str] = []
    creator_id: str
    creator_name: str
    creator_profile_pic: Optional[str] = None
    created_time: Any
    picture: Optional[str] = None
    avatar_picture: Optional[str] = None
    likes: int = 0
    views: int = 0
    is_public: bool = False
    is_forkable: bool = False
    forked_from_id: Optional[int] = None
    forked_from_name: Optional[str] = None
    liked: bool = False
    moderation_status: Optional[str] = None
    appeal_under_review: bool = False

    class Config:
        from_attributes = True
        
class CharacterOut(BaseModel):
    id: int
    name: str
    description: str = ""
    example_messages: str = ""
    context_label: str = "standard"
    tagline: Optional[str] = ""
    tags: list[str] = []
    views: int = 0
    likes: int = 0
    picture: Optional[str] = None
    avatar_picture: Optional[str] = None
    greetings: list[str] = []
    model: str = "deepseek-v4-flash"
    temperature: Optional[float] = None
    top_p: Optional[float] = None
    max_tokens: Optional[int] = None
    presence_penalty: Optional[float] = None
    frequency_penalty: Optional[float] = None
    interface_preference: str = "bubbles"
    time_awareness: bool = True
    created_time: Any
    creator_id: str
    creator_name: Optional[str] = None
    creator_profile_pic: Optional[str] = None
    is_public: bool = False
    is_forkable: bool = False
    forked_from_id: Optional[int] = None
    forked_from_name: Optional[str] = None
    liked: bool = False
    moderation_status: Optional[str] = None
    appeal_under_review: bool = False
    background: Optional[Any] = None

    class Config:
        from_attributes = True

class CharacterListOut(BaseModel):
    items: List[CharacterOut]
    total: int
    page: int
    page_size: int
    short: bool

    class Config:
        from_attributes = True


# --- UserCharacterConfig (per-character user overrides / deltas) ---
class UserCharacterConfigIn(BaseModel):
    """Full config sent by the client; backend computes delta vs character defaults."""
    model: Optional[str] = None
    temperature: Optional[float] = None
    top_p: Optional[float] = None
    max_tokens: Optional[int] = None
    presence_penalty: Optional[float] = None
    frequency_penalty: Optional[float] = None
    interface_preference: Optional[str] = None
    time_awareness: Optional[bool] = None
    wallpaper: Optional[str] = None


class UserCharacterConfigOut(BaseModel):
    user_id: str
    character_id: int
    config: dict
    updated_at: Any

    class Config:
        from_attributes = True


# CharacterOut model
class ChatHistoryMetadataOut(BaseModel):
    chat_id: str
    character_id: Optional[int] = None
    character_name: Optional[str] = None
    character_picture: Optional[str] = None
    scene_id: Optional[int] = None
    scene_name: Optional[str] = None
    scene_picture: Optional[str] = None
    persona_id: Optional[int] = None
    title: str
    active_branch_id: Optional[str] = None
    is_pinned: bool = False
    hidden_from_recent: bool = False
    last_updated: Optional[str] = None
    created_at: Optional[str] = None
    character_deleted: bool = False
    character_moderation_status: Optional[str] = None


class UserOut(BaseModel):
    id: str
    email: Optional[EmailStr] = None
    phone_number: Optional[str] = None
    has_password: bool = False
    name: Optional[str] = None
    profile_pic: Optional[str] = None
    bio: Optional[str] = None
    liked_tags: list[str] = []
    chat_history: list[ChatHistoryMetadataOut] = []
    views: int = 0
    likes: int = 0
    characters_created: int = 0
    recent_characters: list[dict[str, Any]] = []
    recent_content: list[dict[str, Any]] = []
    is_admin: bool = False
    default_persona_id: Optional[int] = None
    default_persona: Optional[PersonaOut] = None
    daily_credit_usage: float = 0.0
    monthly_credit_usage: float = 0.0
    credit_cap_scope: Optional[str] = None
    credit_cap: Optional[float] = None
    used_credits: float = 0.0
    remaining_credits: Optional[float] = None
    credit_cap_reached: bool = False
    credit_reset_at: Optional[Any] = None
    monthly_cap_reached: bool = False
    broke: bool = False
    free_daily_cap_reached: bool = False
    next_free_daily_reset_at: Optional[Any] = None
    free_daily_credit_cap: float = 100.0
    # Rolling free credit pool (点数): refills on an interval, banks up to the cap.
    free_credit_balance: Optional[float] = None
    free_credit_max_accumulation: float = 100.0
    free_credit_refill_amount: float = 3.0
    free_credit_refill_interval_seconds: int = 3600
    next_free_credit_refill_at: Optional[Any] = None
    free_credit_full: bool = False
    pro_monthly_credit_cap: float = 10000.0
    purchased_credit_balance: float = 0.0
    purchased_credits_bought_total: float = 0.0
    purchased_credits_consumed_total: float = 0.0
    is_pro: bool = False
    pro_start_date: Optional[Any] = None
    pro_expire_date: Optional[Any] = None
    pro_active: bool = False
    pro_days_remaining: int = 0
    pro_status: str = "free"
    ban_type: Optional[str] = None
    ban_until: Optional[Any] = None
    invitation_code: Optional[str] = None
    
    class Config:
        from_attributes = True


class PublicUserProfileOut(BaseModel):
    id: str
    name: Optional[str] = None
    profile_pic: Optional[str] = None
    bio: Optional[str] = None
    pro_active: bool = False

    class Config:
        from_attributes = True


class SceneListOut(BaseModel):
    items: List[SceneOut]
    total: int
    page: int
    page_size: int
    short: bool

    class Config:
        from_attributes = True

class PersonaListOut(BaseModel):
    items: List[PersonaOut]
    total: int
    page: int
    page_size: int
    short: bool

    class Config:
        from_attributes = True

class UserListOut(BaseModel):
    items: List[UserOut]
    total: int
    page: int
    page_size: int

    class Config:
        from_attributes = True

class AuthUserOut(BaseModel):
    message: str
    token: str
    user: UserOut

class UserMessageOut(BaseModel):
    message: str
    user: UserOut

class VerifyPhoneExistingUserOut(BaseModel):
    status: str
    message: str
    session_token: str
    user: UserOut

class VerifyPhoneNewUserOut(BaseModel):
    status: str
    message: str
    session_token: str
    user: UserOut

VerifyPhoneOut = Union[VerifyPhoneExistingUserOut, VerifyPhoneNewUserOut]

class ProblemReportCreate(BaseModel):
    description: Optional[str] = None
    screenshot: Optional[str] = None
    target_type: Optional[str] = None
    target_id: Optional[int] = None
    target_name: Optional[str] = None
    target_string_id: Optional[str] = None
    reason: Optional[str] = None

class ProblemReportOut(BaseModel):
    id: int
    user_id: Optional[str] = None
    user_email: Optional[str] = None
    description: str
    screenshot: Optional[str] = None
    target_type: Optional[str] = None
    target_id: Optional[int] = None
    target_name: Optional[str] = None
    target_string_id: Optional[str] = None
    reason: Optional[str] = None
    status: str
    created_time: Any
    resolved_time: Optional[Any] = None
    admin_notes: Optional[str] = None
    user_note: Optional[str] = None

    class Config:
        from_attributes = True

class ProblemReportUserOut(BaseModel):
    id: int
    description: str
    reason: Optional[str] = None
    status: str
    created_time: Any
    resolved_time: Optional[Any] = None
    user_note: Optional[str] = None
    
    class Config:
        from_attributes = True