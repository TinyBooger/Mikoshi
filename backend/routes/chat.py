from fastapi import APIRouter, Request, Depends, HTTPException, WebSocket, WebSocketDisconnect, UploadFile, File, Form
from fastapi.responses import JSONResponse, StreamingResponse, Response
from sqlalchemy.orm import Session
from starlette.requests import ClientDisconnect
from database import get_db, SessionLocal
from model_configs import (
    ALLOWED_MODEL_IDS,
    DEFAULT_MAX_TOKENS_RESERVATION,
    get_model,
    derive_per_turn_context_budget,
)
from utils.session import get_current_user, verify_session_token
from utils.llm_client import stream_chat_completion_with_config
from utils.asr_utils import ASR_MODEL, ASR_SAMPLE_RATE, DASHSCOPE_API_KEY
from utils.chat_image_utils import (
    CHAT_IMAGE_ID_PATTERN,
    InvalidChatImageError,
    chat_image_path,
    chat_image_public_url,
    normalize_chat_image,
    save_normalized_chat_image,
)
from utils.chat_history_utils import (
    CHAT_OPEN_MESSAGE_LIMIT,
    CHAT_OPEN_MESSAGE_LIMIT_MAX,
    DEFAULT_BRANCH_ID,
    fetch_chat_history_entry,
    fetch_chat_history_branch_page,
    ChatTurnContextError,
    build_chat_turn_context,
    resolve_chat_history_active_branch_id,
    append_chat_history_turn_to_store,
    upsert_chat_history_entry,
    serialize_chat_history_entry,
    normalize_chat_history_payload,
    get_chat_history_active_branch_id,
    get_chat_history_branch,
    get_chat_history_messages,
    set_chat_history_active_branch,
    replace_chat_history_branch_messages,
    resolve_chat_history_fork_parent,
    fork_chat_history_branch,
    generate_chat_message_id,
    fetch_user_chat_history_paginated,
    fetch_user_chat_history_grouped,
    delete_user_chat_history_by_character,
    delete_user_chat_history_by_scene,
    delete_unavailable_chat_history,
    set_chat_history_group_pinned,
    hide_chat_history_group_from_recent,
    restore_chat_history_group_to_recent,
    set_chat_history_active_branch_for_entry,
    toggle_chat_history_message_pin,
    MAX_PINNED_MEMORY_LENGTH,
    normalize_pinned_memory_content,
    create_chat_history_manual_memory,
    update_chat_history_pinned_memory,
    delete_chat_history_manual_memory,
    prune_chat_history,
)
import uuid
import json
import os
import re
import asyncio
import logging
import tempfile
import threading
import time
from typing import Callable
from functools import partial
from datetime import datetime, UTC

import anyio

from models import User, Character, Scene, ChatHistory
from utils.message_limit import can_send_user_message, increment_user_message_count
from utils.context_window import (
    DEFAULT_SOFT_TOKEN_LIMIT,
    HISTORY_TOKEN_BUDGET,
    IMAGE_TOKEN_ESTIMATE_BY_PROVIDER,
    estimate_reply_tokens,
    estimate_request_input_tokens,
    prepare_context_request,
    trim_oldest_context_for_fallback,
)
from utils.prompt_time import apply_time_marker, normalize_time_awareness, normalize_tz_offset_minutes
from utils.usage_utils import normalize_usage, usage_to_credits
from utils.credit_usage_ledger import apply_credit_usage_with_wallet, apply_fixed_credit_usage_with_wallet
from utils.credit_cap import can_consume_credits, get_credit_cap_info, build_credit_cap_reached_payload
from utils.model_rate_limiter import rate_limiter
from utils.upstream_bucket import acquire_upstream
from utils.user_utils import is_chat_banned, is_upload_banned
from utils.audit_logger import audit_request

logger = logging.getLogger(__name__)

router = APIRouter()

# An import can hold tens of thousands of messages; only the newest slice is sent
# back (the client renders 80 at a time). The entry's branches carry the full
# ``message_count`` so the client still knows how much history it is not holding.
IMPORT_RESPONSE_MESSAGE_LIMIT = 100

# A 5 MB export is a few thousand messages; this ceiling only exists so a crafted
# file cannot pin a worker thread (and its transaction) for an unbounded time.
MAX_IMPORT_MESSAGES = 200_000

# Imports parse and insert the whole file in one go, so only a couple may overlap
# before they start competing for worker threads and memory on a small host.
MAX_IMPORT_BYTES = 25 * 1024 * 1024
_import_slots = threading.BoundedSemaphore(2)

MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024


def _strip_client_image_ids(message):
    if not isinstance(message, dict):
        return message
    return {
        key: value
        for key, value in message.items()
        if key not in {"images", "image_urls"}
    }


def _strip_client_images(messages):
    if not isinstance(messages, list):
        return messages
    return [_strip_client_image_ids(message) for message in messages]


def _attach_image_ids_to_latest_user(messages, image_ids):
    if not isinstance(messages, list):
        return None
    updated = list(messages)
    for index in range(len(updated) - 1, -1, -1):
        message = updated[index]
        if isinstance(message, dict) and message.get("role") == "user":
            updated[index] = {**message, "images": list(image_ids)}
            return updated
    return None


def _images_from_message(message):
    images = message.get("images", []) if isinstance(message, dict) else []
    if not isinstance(images, list):
        raise ValueError("Message image IDs must be a list")
    return images


def _deduplicate_image_ids(image_ids):
    return list(dict.fromkeys(image_ids))


def _validate_owned_chat_image_ids(image_ids, user_id, *, required_image_ids=()):
    if not isinstance(image_ids, list):
        raise ValueError("Image IDs must be a list")
    for image_id in image_ids:
        if not isinstance(image_id, str) or not CHAT_IMAGE_ID_PATTERN.fullmatch(image_id):
            raise ValueError("Invalid image ID")
        image_path = chat_image_path(image_id, user_id)
        if image_id in required_image_ids and not os.path.isfile(image_path):
            raise ValueError("Uploaded image is not available")
    return list(image_ids)

# DashScope flags input/output blocked by its content audit with this code (native
# API spells it `DataInspectionFailed`). The raw provider text is opaque to users,
# so it is swapped for a localized message before being streamed to the client.
_CONTENT_MODERATION_ERROR_CODE = "datainspectionfailed"  # normalized, underscore/case-insensitive
_CONTENT_MODERATION_MESSAGE = "内容未通过内容审核，请修改后重试。"

# Context shaping (sanitize + token-estimate every retained message) is CPU-bound
# and was called inline from this async handler, so one oversized transcript froze
# the whole worker — including health checks — and ignored client disconnects.
# It runs on a worker thread now, and this wall-clock bound turns a pathological
# request into a fast 504 instead of an endless one.
CONTEXT_STAGE_TIMEOUT_SECONDS = 20.0


class ContextStageTimeout(RuntimeError):
    """A CPU-bound context stage exceeded CONTEXT_STAGE_TIMEOUT_SECONDS."""


async def _run_context_stage(func, /, *args, **kwargs):
    """Run one synchronous context-building call off the event loop, with a timeout."""
    call = partial(func, *args, **kwargs)
    try:
        with anyio.fail_after(CONTEXT_STAGE_TIMEOUT_SECONDS):
            return await anyio.to_thread.run_sync(call, abandon_on_cancel=True)
    except TimeoutError as exc:
        raise ContextStageTimeout(func.__name__) from exc


def _normalize_error_code(value) -> str:
    return str(value or "").lower().replace("_", "")


async def _client_disconnected(request: Request) -> bool:
    """Whether the client has closed the response stream.

    Starlette peeks at the receive channel without blocking, so this is safe to
    call once per chunk. A closed or already-consumed channel raises, which for
    our purposes simply means "keep streaming and let the server cancel us".
    """
    try:
        return await request.is_disconnected()
    except Exception:
        return False


def _estimate_partial_usage(
    reply: str,
    response_usage: dict[str, int],
    prompt_tokens_estimate: int,
) -> dict[str, int]:
    """Usage to bill for a turn that was cut short.

    The provider's ``usage`` event only arrives at the end of a stream, so an
    interrupted turn usually has none. Fall back to the estimator the
    context-window guard already uses (~1 token per English word, 0.75 per Han
    character, 1 per 6 other characters) and to the request estimate for the
    prompt side. Anything the provider did report is kept as-is.
    """
    usage = dict(response_usage or {})
    prompt_tokens = int(usage.get("prompt_tokens") or 0)
    completion_tokens = int(usage.get("completion_tokens") or 0)
    total_tokens = int(usage.get("total_tokens") or 0)
    if completion_tokens <= 0:
        completion_tokens = estimate_reply_tokens(reply)
    if prompt_tokens <= 0:
        prompt_tokens = prompt_tokens_estimate
    if total_tokens <= 0:
        total_tokens = prompt_tokens + completion_tokens
    return {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": total_tokens,
    }


def _keep_interrupted_turn(
    db_session: Session,
    *,
    user_id: str,
    usage: dict[str, int],
    model: str,
    is_user_request: bool,
    source_order_no: str | None,
    character_id: int | None,
    persist_turn: Callable[[Session], None] | None,
) -> float | None:
    """Charge for a partial reply and store it as the assistant message.

    Returns the credit charged, or ``None`` when the charge was refused (or the
    user is gone). Session ownership stays with the caller.
    """
    session_user = db_session.query(User).filter(User.id == user_id).first()
    if not session_user:
        return None
    increment_user_message_count(session_user, db_session, is_user_request)
    credit_amount = usage_to_credits(usage, model)
    usage_result = apply_credit_usage_with_wallet(
        db_session,
        user=session_user,
        usage=usage,
        source="chat_stream",
        source_order_no=source_order_no,
        metadata={"stream": True, "interrupted": True, "character_id": character_id},
        credit_amount=credit_amount,
    )
    if not usage_result.get("success"):
        db_session.rollback()
        return None
    if persist_turn is not None:
        persist_turn(db_session)
    db_session.commit()
    return credit_amount


class _TurnSettlement:
    """One-shot gate so a turn is billed and stored at most once.

    A disconnect can reach the stream generator through several routes (the
    disconnect flag, task cancellation, or the generator being closed because
    the final ``done`` send failed), and every route runs the same cleanup. The
    gate makes the second cleanup a no-op instead of a second charge and a
    duplicated assistant message.
    """

    __slots__ = ("_settled",)

    def __init__(self) -> None:
        self._settled = False

    @property
    def settled(self) -> bool:
        return self._settled

    def claim(self) -> bool:
        if self._settled:
            return False
        self._settled = True
        return True


def _settle_interrupted_turn(
    *,
    settlement: _TurnSettlement,
    reply: str,
    usage: dict[str, int],
    user_id: str,
    model: str,
    is_user_request: bool,
    source_order_no: str | None,
    character_id: int | None,
    persist_turn: Callable[[Session], None] | None,
    session_factory: Callable[[], Session] = SessionLocal,
) -> float | None:
    """Bill and store the part of a reply generated before the client left.

    Returns the credit charged, or ``None`` when nothing was chargeable: the
    turn already settled elsewhere, the client left before any text existed, or
    the charge was refused.
    """
    if not settlement.claim():
        return None
    if not reply.strip():
        return None
    db_session = session_factory()
    try:
        return _keep_interrupted_turn(
            db_session,
            user_id=user_id,
            usage=usage,
            model=model,
            is_user_request=is_user_request,
            source_order_no=source_order_no,
            character_id=character_id,
            persist_turn=persist_turn if character_id else None,
        )
    finally:
        db_session.close()


def _is_content_moderation_error(exc: Exception) -> bool:
    body = getattr(exc, "body", None)
    if isinstance(body, dict):
        nested = body.get("error")
        code = body.get("code") or (nested.get("code") if isinstance(nested, dict) else None)
        if _normalize_error_code(code) == _CONTENT_MODERATION_ERROR_CODE:
            return True
    return _CONTENT_MODERATION_ERROR_CODE in _normalize_error_code(exc)


def _clean_import_text(value: str) -> str:
    """Make imported text storable: Postgres rejects NUL, lone surrogates are unencodable."""
    return value.replace("\x00", "").encode("utf-8", "replace").decode("utf-8")


def _parse_sillytavern_jsonl(content: str) -> list[dict]:
    # Split on "\n" only. str.splitlines() also breaks on U+2028, U+0085, \x0b,
    # \x0c and \x1c-\x1e, all of which are legal unescaped inside a JSON string,
    # so a single roleplay message could be cut in half and misreported as
    # invalid JSON. json.loads ignores a trailing "\r" on its own.
    lines = [
        (line_number, line)
        for line_number, line in enumerate(content.split("\n"), start=1)
        if line.strip()
    ]
    if not lines:
        raise HTTPException(status_code=400, detail="The JSONL file is empty.")

    try:
        header = json.loads(lines[0][1])
    except (json.JSONDecodeError, RecursionError) as exc:
        raise HTTPException(status_code=400, detail="The first JSONL line must be a valid chat header.") from exc

    if not isinstance(header, dict) or not (
        isinstance(header.get("user_name"), str) or isinstance(header.get("name"), str)
    ):
        raise HTTPException(status_code=400, detail="The JSONL file does not contain a valid chat header.")

    user_name = header.get("user_name") or header.get("name")
    messages = []
    for line_number, line in lines[1:]:
        try:
            message = json.loads(line)
        except (json.JSONDecodeError, RecursionError) as exc:
            raise HTTPException(status_code=400, detail=f"Invalid JSON on line {line_number}.") from exc

        if not isinstance(message, dict):
            raise HTTPException(status_code=400, detail=f"Invalid chat message on line {line_number}.")

        # Hidden/narrator lines are skipped before validating "mes": nothing is
        # stored from them, so their payload must not fail the whole file.
        if message.get("is_system") is True:
            continue

        if not isinstance(message.get("mes"), str):
            raise HTTPException(status_code=400, detail=f"Invalid chat message on line {line_number}.")

        content_text = _clean_import_text(message["mes"])
        if not content_text.strip():
            continue

        is_user = message.get("is_user")
        if not isinstance(is_user, bool):
            message_name = message.get("name")
            if not isinstance(message_name, str):
                raise HTTPException(status_code=400, detail=f"Chat message on line {line_number} has no speaker.")
            is_user = message_name == user_name

        messages.append({
            "role": "user" if is_user else "assistant",
            "content": content_text,
        })
        if len(messages) > MAX_IMPORT_MESSAGES:
            raise HTTPException(status_code=413, detail="Too many messages in this file.")

    if not messages:
        raise HTTPException(status_code=400, detail="The JSONL file contains no importable messages.")

    return messages


def _chat_import_title(filename: str | None, messages: list[dict]) -> str:
    filename = (filename or "").replace("\\", "/").rsplit("/", 1)[-1]
    title = filename.rsplit(".", 1)[0] if "." in filename else filename
    title = re.sub(r"[\x00-\x1f<>:\"/\\|?*]+", " ", title).strip()
    if title:
        return title[:80]
    return generate_chat_title(messages)

MAX_PINNED_MEMORIES = 10

def generate_chat_title(messages, existing_title=None):
    """Generate a title from the first user message, or first assistant message as fallback"""
    if existing_title:
        return existing_title
    for role in ("user", "assistant"):
        for m in messages:
            if m.get("role") == role:
                content = m.get("content", "")
                return content[:30] + ("..." if len(content) > 30 else "")
    return "New Chat"


def parse_chat_config(chat_config):
    """Normalize the per-request chat config.

    The five generation parameters stay ``None`` unless the client sent a value.
    ``None`` propagates all the way to the provider call, which then omits the
    keyword so the model's own default applies — every provider and model has a
    different default, so there is no value we could substitute.
    """
    config = default_chat_config()

    if not isinstance(chat_config, dict):
        return config

    model = chat_config.get("model")
    if isinstance(model, str) and model in ALLOWED_MODEL_IDS:
        config["model"] = model

    raw_max_tokens = chat_config.get("max_tokens")
    if raw_max_tokens is not None:
        try:
            config["max_tokens"] = max(1, int(raw_max_tokens))
        except (TypeError, ValueError):
            config["max_tokens"] = None

    def optional_float(key, min_value, max_value):
        raw = chat_config.get(key)
        if raw is None:
            return None
        try:
            value = float(raw)
        except (TypeError, ValueError):
            return None
        return max(min_value, min(max_value, value))

    config["temperature"] = optional_float("temperature", 0.0, 2.0)
    config["top_p"] = optional_float("top_p", 0.0, 1.0)
    config["presence_penalty"] = optional_float("presence_penalty", -2.0, 2.0)
    config["frequency_penalty"] = optional_float("frequency_penalty", -2.0, 2.0)

    # Per-chat switch for the prompt-only time marker.  Defaults on, so an older
    # client that never sends the key keeps the previous always-on behaviour.
    config["time_awareness"] = normalize_time_awareness(chat_config.get("time_awareness"))

    return config


def default_chat_config():
    return {
        "model": "deepseek-v4-flash",
        # None = "let the model decide"; see parse_chat_config.
        "max_tokens": None,
        "temperature": None,
        "top_p": None,
        "presence_penalty": None,
        "frequency_penalty": None,
        "time_awareness": True,
    }


def _normalize_message_content(content: str | None) -> str:
    if not isinstance(content, str):
        return ""
    return re.sub(r"\s+", " ", content).strip()


def _build_assistant_message(content: str, usage: dict[str, int], message_id: str) -> dict:
    return {
        "role": "assistant",
        "content": content,
        "usage": usage,
        "message_id": message_id,
        "is_pinned": False,
    }


def _persist_chat_history_turn(
    db_session: Session,
    *,
    current_user_id: str,
    chat_id: str,
    existing_entry: ChatHistory | None,
    character_id: int | None,
    scene_id: int | None,
    persona_id: int | None,
    full_messages: list[dict],
    reply: str,
    response_usage: dict[str, int],
    requested_branch_id: str | None,
    fork_from_message_id: str | None,
    assistant_message_id: str,
    base_message_count: int | None = None,
    stored_turn_message: dict | None = None,
    fork_message: dict | None = None,
) -> tuple[ChatHistory, dict, bool]:
    assistant_message = _build_assistant_message(reply, response_usage, assistant_message_id)

    # Re-read the freshest persisted entry within THIS session. A concurrent
    # turn may have already advanced the branch; using the request-time
    # snapshot would let this stale turn roll it back.
    if chat_id:
        existing_entry = fetch_chat_history_entry(db_session, current_user_id, chat_id)

    if existing_entry and stored_turn_message and not fork_from_message_id:
        target_branch_id = requested_branch_id or existing_entry.active_branch_id or DEFAULT_BRANCH_ID
        saved_branch, turn_saved = append_chat_history_turn_to_store(
            db_session,
            entry=existing_entry,
            branch_id=target_branch_id,
            user_message=stored_turn_message,
            assistant_message=assistant_message,
            base_message_count=base_message_count,
        )
        if not turn_saved or saved_branch is None:
            logger.warning(
                "Stored chat turn rejected | user=%s | chat=%s | branch=%s",
                current_user_id,
                chat_id,
                target_branch_id,
            )
            return existing_entry, saved_branch or {"branch_id": target_branch_id}, False

        if character_id is not None:
            character = db_session.query(Character).filter(Character.id == character_id).first()
            if character:
                existing_entry.character_id = character_id
                existing_entry.character_name = character.name
                existing_entry.character_picture = character.picture
        if scene_id is not None:
            scene = db_session.query(Scene).filter(Scene.id == scene_id).first()
            if scene:
                existing_entry.scene_id = scene_id
                existing_entry.scene_name = scene.name
                existing_entry.scene_picture = scene.picture
        if persona_id is not None:
            existing_entry.persona_id = persona_id

        prune_chat_history(db_session, current_user_id, auto_commit=False)
        db_session.flush()
        return existing_entry, saved_branch, True

    if existing_entry:
        serialized_existing = serialize_chat_history_entry(existing_entry)
        existing_payload = normalize_chat_history_payload(
            {
                "active_branch_id": serialized_existing.get("active_branch_id"),
                "branches": serialized_existing.get("branches") or [],
            }
        )
    else:
        existing_payload = normalize_chat_history_payload([])

    # Hardening against overlapping turns: if the client's snapshot is behind
    # the currently persisted branch, this turn is stale and must not overwrite
    # history that already advanced past it.
    if not fork_from_message_id:
        target_branch_id = requested_branch_id or get_chat_history_active_branch_id(existing_payload)
        existing_branch = get_chat_history_branch(existing_payload, target_branch_id)
        current_message_count = len(existing_branch.get("messages") or [])
        if base_message_count is not None and current_message_count > base_message_count:
            logger.warning(
                "Stale chat turn rejected | user=%s | chat=%s | branch=%s | current_messages=%d | base_message_count=%d",
                current_user_id,
                chat_id,
                target_branch_id,
                current_message_count,
                base_message_count,
            )
            return existing_entry, {
                "branch_id": existing_branch.get("branch_id"),
                "parent_branch_id": existing_branch.get("parent_branch_id"),
                "parent_message_id": existing_branch.get("parent_message_id"),
                "label": existing_branch.get("label"),
                "created_at": existing_branch.get("created_at"),
                "last_updated": existing_branch.get("last_updated"),
                "message_count": current_message_count,
            }, False

    if fork_from_message_id:
        # A fork copies the source branch verbatim up to the message it replaces,
        # so the write still needs the whole prefix even though the prompt only
        # needed a recent window of it. It is sliced from the transcript just read.
        source_branch_id = requested_branch_id or get_chat_history_active_branch_id(existing_payload)
        source_messages = get_chat_history_messages(existing_payload, source_branch_id)
        fork_index = next(
            (
                index
                for index, message in enumerate(source_messages)
                if message.get("message_id") == fork_from_message_id
            ),
            None,
        )
        if fork_index is None or not fork_message:
            logger.warning(
                "Fork point vanished; branch not written | user=%s | chat=%s | branch=%s | fork_from=%s",
                current_user_id,
                chat_id,
                source_branch_id,
                fork_from_message_id,
            )
            return existing_entry, {"branch_id": source_branch_id}, False

        parent_branch_id, parent_message_id = resolve_chat_history_fork_parent(
            existing_payload,
            source_branch_id=source_branch_id,
            fork_index=fork_index,
            fork_from_message_id=fork_from_message_id,
        )

        updated_messages = [*source_messages[:fork_index], fork_message]
    elif existing_entry:
        target_branch_id = requested_branch_id or get_chat_history_active_branch_id(existing_payload)
        existing_branch = get_chat_history_branch(existing_payload, target_branch_id)
        existing_messages = list(existing_branch.get("messages") or [])
        existing_message_ids = {
            message.get("message_id")
            for message in existing_messages
            if isinstance(message, dict) and isinstance(message.get("message_id"), str)
        }
        new_user_messages = [
            message
            for message in full_messages
            if isinstance(message, dict)
            and message.get("role") == "user"
            and isinstance(message.get("message_id"), str)
            and message["message_id"] not in existing_message_ids
        ]
        updated_messages = existing_messages + new_user_messages
    else:
        updated_messages = list(full_messages)

    updated_messages.append(assistant_message)

    if fork_from_message_id:
        message_payload, _ = fork_chat_history_branch(
            existing_payload,
            source_branch_id=parent_branch_id,
            messages=updated_messages,
            parent_message_id=parent_message_id,
        )
    else:
        target_branch_id = requested_branch_id or get_chat_history_active_branch_id(existing_payload)
        existing_branch = get_chat_history_branch(existing_payload, target_branch_id)
        message_payload, _ = replace_chat_history_branch_messages(
            existing_payload,
            branch_id=existing_branch.get("branch_id") or target_branch_id,
            messages=updated_messages,
            parent_branch_id=existing_branch.get("parent_branch_id"),
            parent_message_id=existing_branch.get("parent_message_id"),
            label=existing_branch.get("label"),
            make_active=True,
        )

    character = db_session.query(Character).filter(Character.id == character_id).first() if character_id else None

    payload = {
        "character_id": character_id,
        "character_name": character.name if character else None,
        "character_picture": character.picture if character else None,
        "title": generate_chat_title(updated_messages, existing_entry.title if existing_entry else None),
        "messages": message_payload,
        "last_updated": datetime.now(UTC),
        "created_at": existing_entry.created_at if existing_entry else datetime.now(UTC),
    }
    if scene_id:
        payload["scene_id"] = scene_id
        scene = db_session.query(Scene).filter(Scene.id == scene_id).first()
        if scene:
            payload["scene_name"] = scene.name
            payload["scene_picture"] = scene.picture
    if persona_id:
        payload["persona_id"] = persona_id

    entry = upsert_chat_history_entry(
        db_session,
        user_id=current_user_id,
        chat_id=chat_id,
        payload=payload,
    )
    saved_branch = get_chat_history_branch(message_payload)
    branch_metadata = {
        "branch_id": saved_branch.get("branch_id"),
        "parent_branch_id": saved_branch.get("parent_branch_id"),
        "parent_message_id": saved_branch.get("parent_message_id"),
        "label": saved_branch.get("label"),
        "created_at": saved_branch.get("created_at"),
        "last_updated": saved_branch.get("last_updated"),
        "message_count": len(updated_messages),
    }
    if fork_from_message_id and isinstance(fork_message, dict) and fork_message.get("message_id"):
        branch_metadata["divergent_message_id"] = fork_message["message_id"]
    return entry, branch_metadata, True

@router.websocket("/api/chat/voice-to-text/stream")
async def voice_to_text_stream(websocket: WebSocket):
    """Receive 16 kHz mono PCM frames and emit interim ASR transcripts."""
    import asyncio
    from dashscope.audio.asr import Recognition, RecognitionCallback, RecognitionResult

    await websocket.accept()
    db = SessionLocal()
    recognition = None
    loop = asyncio.get_running_loop()
    events = asyncio.Queue()
    audio_bytes = 0
    user = None

    class Callback(RecognitionCallback):
        def on_event(self, result):
            sentence = result.get_sentence()
            if isinstance(sentence, list):
                sentence = sentence[-1] if sentence else {}
            if isinstance(sentence, dict) and sentence.get("text"):
                loop.call_soon_threadsafe(events.put_nowait, {
                    "type": "transcript",
                    "text": sentence["text"],
                    "is_final": RecognitionResult.is_sentence_end(sentence),
                })

        def on_error(self, result):
            loop.call_soon_threadsafe(events.put_nowait, {
                "type": "error",
                "message": result.message or "Voice recognition failed",
            })

        def on_complete(self):
            loop.call_soon_threadsafe(events.put_nowait, {"type": "complete"})

    try:
        auth_message = await websocket.receive_json()
        user_id = verify_session_token(auth_message.get("token"))
        user = db.query(User).filter(User.id == user_id).first() if user_id else None
        if not user:
            await websocket.send_json({"type": "error", "message": "Invalid or missing session token"})
            return
        if not DASHSCOPE_API_KEY:
            await websocket.send_json({"type": "error", "message": "DASHSCOPE_API_KEY is not configured"})
            return

        recognition = Recognition(
            model=ASR_MODEL,
            format="pcm",
            sample_rate=ASR_SAMPLE_RATE,
            language_hints=["zh", "en"],
            callback=Callback(),
        )
        recognition.start()
        await websocket.send_json({"type": "ready"})

        async def send_events():
            while True:
                event = await events.get()
                await websocket.send_json(event)
                if event["type"] in {"complete", "error"}:
                    break

        event_task = asyncio.create_task(send_events())
        try:
            while True:
                message = await websocket.receive()
                if message.get("bytes") is not None:
                    frame = message["bytes"]
                    audio_bytes += len(frame)
                    recognition.send_audio_frame(frame)
                elif message.get("text"):
                    command = json.loads(message["text"])
                    if command.get("type") == "stop":
                        recognition.stop()
                        break
        finally:
            if recognition and getattr(recognition, "_running", False):
                recognition.stop()
            await event_task

        duration_seconds = audio_bytes / (ASR_SAMPLE_RATE * 2)
        if duration_seconds > 0:
            credit_amount = round(duration_seconds * 0.24, 6)
            usage_result = apply_fixed_credit_usage_with_wallet(
                db,
                user=user,
                credit_amount=credit_amount,
                source="voice_to_text",
                idempotency_key=f"voice_to_text:{uuid.uuid4()}",
                metadata={"duration_seconds": round(duration_seconds, 3), "model": ASR_MODEL},
            )
            if not usage_result.get("success"):
                await websocket.send_json({"type": "error", "message": "Insufficient credits for voice recognition"})
                db.rollback()
            else:
                db.commit()
                await websocket.send_json({"type": "charged", "credit_amount": credit_amount})
    except WebSocketDisconnect:
        if recognition and getattr(recognition, "_running", False):
            recognition.stop()
        db.rollback()
    except Exception as exc:
        logger.exception("Live voice-to-text error")
        db.rollback()
        try:
            await websocket.send_json({"type": "error", "message": str(exc)})
        except Exception:
            pass
    finally:
        db.close()

@router.post("/api/chat")
async def chat(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)
    user_id = current_user.id
    user_is_pro = bool(current_user.is_pro)
    messages = data.get("messages")
    context_messages = data.get("context_messages")
    full_messages = data.get("full_messages")
    history_mode = data.get("history_mode")
    fork_message = data.get("fork_message")
    turn_message = data.get("turn_message")
    character_id = data.get("character_id")
    chat_id = data.get("chat_id")
    raw_assistant_message_id = data.get("assistant_message_id")
    assistant_message_id = (
        raw_assistant_message_id
        if isinstance(raw_assistant_message_id, str)
        and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", raw_assistant_message_id)
        else generate_chat_message_id()
    )
    scene_id = data.get("scene_id")
    persona_id = data.get("persona_id")
    branch_id = data.get("branch_id")
    fork_from_message_id = data.get("fork_from_message_id")
    # Browser wall-clock offset (minutes east of UTC), used only to localize the
    # prompt-only time marker. Optional, so older clients keep working.
    client_tz_offset_minutes = normalize_tz_offset_minutes(data.get("timezone_offset_minutes"))
    raw_base_message_count = data.get("base_message_count")
    base_message_count = None
    if isinstance(raw_base_message_count, int) and raw_base_message_count >= 0:
        base_message_count = raw_base_message_count
    elif isinstance(raw_base_message_count, str) and raw_base_message_count.strip().isdigit():
        base_message_count = int(raw_base_message_count.strip())
    raw_chat_config = data.get("chat_config")
    chat_config = parse_chat_config(raw_chat_config)
    # The model context window is shared between the prompt and this turn's
    # completion, so reserve the requested output room before comparing input
    # size against the window. Models with an explicit input cap (e.g.
    # qwen3.7-flash: 1M advertised context but a 32k real input limit) must
    # never be budgeted from the raw context_length — the soft limit would sit
    # beyond the provider's real cap. The math lives in
    # model_configs.derive_per_turn_context_budget (unit-tested there).
    context_window_soft_limit = DEFAULT_SOFT_TOKEN_LIMIT
    provider_input_cap: int | None = None
    model_config_entry = get_model(chat_config.get("model"))
    if model_config_entry is not None:
        requested_max_tokens = chat_config["max_tokens"]
        # An unset max_tokens is not sent to the provider at all, so the budget
        # only needs a number to reserve: fall back to the historical default
        # output room, capped by the model's own ceiling.
        reserved_max_tokens = (
            min(int(model_config_entry.max_output_tokens), DEFAULT_MAX_TOKENS_RESERVATION)
            if requested_max_tokens is None
            else int(requested_max_tokens)
        )
        context_budget = derive_per_turn_context_budget(
            model_config_entry, requested_max_tokens=reserved_max_tokens
        )
        clamped_max_tokens = int(context_budget["clamped_max_tokens"])
        if requested_max_tokens is not None:
            if clamped_max_tokens != requested_max_tokens:
                logger.info(
                    "Clamping max_tokens %d -> %d for model %s (model output cap)",
                    requested_max_tokens,
                    clamped_max_tokens,
                    chat_config["model"],
                )
            chat_config["max_tokens"] = clamped_max_tokens
        context_window_soft_limit = int(context_budget["soft_token_limit"])
        provider_input_cap = int(context_budget["provider_input_cap"])

    if not messages or not isinstance(messages, list):
        return JSONResponse(content={"error": "Invalid or missing messages"}, status_code=400)

    raw_image_ids = data.get("image_ids", [])
    if not isinstance(raw_image_ids, list):
        return JSONResponse(
            content={"error": "INVALID_IMAGE_IDS", "message": "Image IDs must be a list."},
            status_code=400,
        )

    is_stored_fork = (
        history_mode == "stored_branch"
        and isinstance(fork_from_message_id, str)
        and bool(fork_from_message_id.strip())
    )
    if history_mode == "stored_branch":
        image_target = fork_message if is_stored_fork else turn_message
    else:
        image_target = next(
            (
                message
                for message in reversed(messages)
                if isinstance(message, dict) and message.get("role") == "user"
            ),
            None,
        )
    try:
        target_image_ids = _images_from_message(image_target)
        requested_image_ids = _deduplicate_image_ids([*raw_image_ids, *target_image_ids])
    except (TypeError, ValueError):
        return JSONResponse(
            content={"error": "INVALID_IMAGE_IDS", "message": "One or more image IDs are invalid."},
            status_code=400,
        )

    image_tokens_per_image = 0
    image_ids = []
    if requested_image_ids:
        if not model_config_entry or not model_config_entry.support_vision:
            return JSONResponse(
                content={
                    "error": "VISION_NOT_SUPPORTED",
                    "message": "该模型不支持图像输入，请选择支持图像的模型。(deepseek-v4-flash, qwen-3.7-plus, qwen-3.7-flash)",
                },
                status_code=400,
            )
        try:
            image_ids = await asyncio.to_thread(
                _validate_owned_chat_image_ids,
                requested_image_ids,
                user_id,
                required_image_ids=raw_image_ids,
            )
        except ValueError:
            return JSONResponse(
                content={
                    "error": "INVALID_IMAGE_IDS",
                    "message": "One or more images are invalid or unavailable to this account.",
                },
                status_code=400,
            )
        image_tokens_per_image = IMAGE_TOKEN_ESTIMATE_BY_PROVIDER.get(
            model_config_entry.provider,
            0,
        )

    messages = _strip_client_images(messages)
    context_messages = _strip_client_images(context_messages)
    full_messages = _strip_client_images(full_messages)
    turn_message = _strip_client_image_ids(turn_message)
    fork_message = _strip_client_image_ids(fork_message)
    if image_ids:
        if history_mode == "stored_branch":
            target_message = fork_message if is_stored_fork else turn_message
            if not isinstance(target_message, dict) or target_message.get("role") != "user":
                return JSONResponse(
                    content={
                        "error": "INVALID_IMAGE_TARGET",
                        "message": "Images must be attached to a user message.",
                    },
                    status_code=400,
                )
            target_message["images"] = image_ids
        else:
            messages = _attach_image_ids_to_latest_user(messages, image_ids)
            if messages is None:
                return JSONResponse(
                    content={
                        "error": "INVALID_IMAGE_TARGET",
                        "message": "Images must be attached to a user message.",
                    },
                    status_code=400,
                )
            if isinstance(full_messages, list) and full_messages:
                full_messages = _attach_image_ids_to_latest_user(full_messages, image_ids)
                if full_messages is None:
                    return JSONResponse(
                        content={
                            "error": "INVALID_IMAGE_TARGET",
                            "message": "Images must be attached to a user message.",
                        },
                        status_code=400,
                    )

    if not isinstance(full_messages, list) or not full_messages:
        full_messages = messages

    if not isinstance(context_messages, list) or not context_messages:
        context_messages = messages

    if is_chat_banned(current_user):
        ban_until = getattr(current_user, "ban_until", None)
        return JSONResponse(
            content={
                "error": "ACCOUNT_BANNED",
                "ban_type": "full_ban",
                "ban_until": ban_until.isoformat() if ban_until else None,
            },
            status_code=403,
        )

    limit_check = can_send_user_message(current_user, full_messages)
    limit_info = limit_check.get("limit") or {}
    if limit_check["blocked"]:
        return JSONResponse(
            content={
                "error": "DAILY_MESSAGE_CAP_REACHED",
                "message": "You have reached your daily message limit. Upgrade to Pro for unlimited messages.",
                "limits": limit_info,
            },
            status_code=429,
        )

    credit_check = await asyncio.to_thread(can_consume_credits, current_user, db)
    credit_limit_info = credit_check.get("limit") or {}
    logger.info(
        "💳 Credit check for user=%s | blocked=%s | consume_from_wallet=%s | cap_scope=%s | broke=%s | daily_used=%.2f | monthly_used=%.2f | cap=%.2f",
        user_id,
        credit_check["blocked"],
        credit_check.get("consume_from_wallet", False),
        credit_limit_info.get("cap_scope", "n/a"),
        credit_limit_info.get("broke", False),
        float(credit_limit_info.get("daily_credit_usage", 0)),
        float(credit_limit_info.get("monthly_credit_usage", 0)),
        float(credit_limit_info.get("credit_cap", 0)),
    )
    if credit_check["blocked"]:
        return JSONResponse(
            content=build_credit_cap_reached_payload(credit_limit_info),
            status_code=429,
        )

    # --- Model API rate limit (per‑user, Redis‑backed sliding window) ---
    rate_limit_result = await rate_limiter.check(
        user_id,
        is_pro=user_is_pro,
    )
    if not rate_limit_result["allowed"]:
        return JSONResponse(
            content={
                "error": "RATE_LIMIT_EXCEEDED",
                "message": (
                    "You are sending requests too quickly. "
                    "Please wait a moment before trying again."
                ),
                "rate_limits": {
                    "tier": rate_limit_result["tier"],
                    "limit_rpm": rate_limit_result["limit"],
                    "remaining": rate_limit_result["remaining"],
                    "reset_seconds": rate_limit_result["reset_seconds"],
                },
            },
            status_code=429,
            headers={"Retry-After": str(max(1, rate_limit_result["reset_seconds"]))},
        )

    # Resolve the persisted entry and the active branch before the request is
    # built, because the stored branch decides which raw messages this turn sends.
    existing_entry = None
    # Set when the branch query itself held back history because the stored
    # transcript is longer than the per-turn token budget.
    history_omitted_messages = 0
    if chat_id:
        def _load_chat_history_entry():
            entry = fetch_chat_history_entry(db, user_id, chat_id)
            resolved_branch = branch_id
            if entry and (not isinstance(resolved_branch, str) or not resolved_branch.strip()):
                resolved_branch = entry.active_branch_id
                if not isinstance(resolved_branch, str) or not resolved_branch.strip():
                    resolved_branch = resolve_chat_history_active_branch_id(db, entry)
            return entry, resolved_branch

        existing_entry, branch_id = await asyncio.to_thread(_load_chat_history_entry)
    if isinstance(branch_id, str):
        branch_id = branch_id.strip() or None
    else:
        branch_id = None

    if isinstance(fork_from_message_id, str):
        fork_from_message_id = fork_from_message_id.strip() or None
    else:
        fork_from_message_id = None

    if history_mode == "stored_branch":
        if existing_entry is None:
            return JSONResponse(
                content={"error": "CHAT_HISTORY_NOT_FOUND", "message": "请重新加载对话后再发送消息。"},
                status_code=409,
            )

        system_messages = [
            message for message in messages
            if isinstance(message, dict) and message.get("role") == "system"
        ]
        # Cost target, independent of the requested output length. Clamped to the
        # provider's real input cap so a small-window model does not load history
        # it can never send; the guard below still enforces the cap.
        history_token_budget = HISTORY_TOKEN_BUDGET
        if provider_input_cap is not None:
            history_token_budget = min(history_token_budget, provider_input_cap)

        # Send, resend, regenerate and fork all build their prompt here: one
        # window, one trim, one set of guards. Only the branch write differs.
        try:
            turn_context = await asyncio.to_thread(
                build_chat_turn_context,
                db,
                existing_entry,
                branch_id=branch_id,
                system_messages=system_messages,
                token_budget=history_token_budget,
                image_tokens_per_image=image_tokens_per_image,
                turn_message=turn_message,
                fork_from_message_id=fork_from_message_id,
                fork_message=fork_message,
                client_messages=messages,
            )
        except ChatTurnContextError as error:
            return JSONResponse(
                content={"error": error.code, "message": error.message},
                status_code=error.status_code,
            )

        branch_id = turn_context["branch_id"]
        messages = turn_context["messages"]
        full_messages = turn_context["full_messages"]
        history_omitted_messages = turn_context["omitted_count"]
        context_messages = messages

    # Generate chat_id upfront for new chats
    if not chat_id and character_id:
        chat_id = str(uuid.uuid4())

    try:
        prepared_messages, context_window_info = await _run_context_stage(
            prepare_context_request,
            messages,
            soft_token_limit=context_window_soft_limit,
            image_tokens_per_image=image_tokens_per_image,
        )
    except ContextStageTimeout:
        logger.error(
            "⏱️ Context preparation timed out | user=%s | chat=%s | model=%s | messages=%d | timeout_s=%.1f",
            user_id,
            chat_id or "none",
            chat_config["model"],
            len(messages),
            CONTEXT_STAGE_TIMEOUT_SECONDS,
        )
        return JSONResponse(
            content={
                "error": "CONTEXT_PREPARATION_TIMEOUT",
                "message": "对话历史过长，处理超时。请尝试新建对话或缩短历史后重试。",
            },
            status_code=504,
        )
    context_turn_metadata: dict[str, object] = {}
    if history_omitted_messages:
        # The branch query already held back old history, so the prompt is a
        # truncated view of the stored transcript even if the guard trims nothing.
        context_turn_metadata["context_truncated"] = True
        context_turn_metadata["omitted_message_count"] = history_omitted_messages

    if not prepared_messages:
        return JSONResponse(content={"error": "Invalid messages after normalization"}, status_code=400)

    # Prompt-only time marker on the user's own message. Applied here — to the
    # request copy only — so the clock is current for this turn and can never
    # reach the persisted ``full_messages`` or the client UI.  ``time_awareness``
    # is the per-chat switch: Pro users can turn it off, and it is forced to the
    # default for everyone else (see the gate above).
    apply_time_marker(
        prepared_messages,
        now=datetime.now(UTC),
        last_message_at=existing_entry.last_updated if existing_entry is not None else None,
        tz_offset_minutes=client_tz_offset_minutes,
        enabled=chat_config["time_awareness"],
    )

    # Check the final request shape, including the character core and the
    # prompt-only time marker. If it is too large, trim only older conversation
    # messages; system messages and the persisted transcript stay untouched.
    if provider_input_cap is not None and model_config_entry is not None:
        guard_input = estimate_request_input_tokens(
            prepared_messages,
            image_tokens_per_image,
        )
        if guard_input > provider_input_cap:
            logger.warning(
                "⚠️ Context guard trimming | user=%s | chat=%s | model=%s | guard_input=%d | input_cap=%d | prepared_messages=%d",
                current_user.id,
                chat_id or "none",
                chat_config["model"],
                guard_input,
                provider_input_cap,
                len(prepared_messages),
            )
            try:
                fallback_messages, fallback_info = await _run_context_stage(
                    trim_oldest_context_for_fallback,
                    prepared_messages,
                    target_token_limit=provider_input_cap,
                    context_info=context_window_info,
                    image_tokens_per_image=image_tokens_per_image,
                )
            except ContextStageTimeout:
                logger.error(
                    "⏱️ Context guard trim timed out | user=%s | chat=%s | model=%s | guard_input=%d | input_cap=%d | timeout_s=%.1f",
                    current_user.id,
                    chat_id or "none",
                    chat_config["model"],
                    guard_input,
                    provider_input_cap,
                    CONTEXT_STAGE_TIMEOUT_SECONDS,
                )
                return JSONResponse(
                    content={
                        "error": "CONTEXT_PREPARATION_TIMEOUT",
                        "message": "对话历史过长，处理超时。请尝试新建对话或缩短历史后重试。",
                    },
                    status_code=504,
                )
            if fallback_info.get("context_truncated"):
                prepared_messages = fallback_messages
                context_window_info = fallback_info
                context_turn_metadata["context_truncated"] = True
                context_turn_metadata["omitted_message_count"] = (
                    history_omitted_messages
                    + int(fallback_info.get("omitted_message_count") or 0)
                )
                logger.warning(
                    "Older context omitted from model request | user=%s | chat=%s | model=%s | omitted_messages=%d | guard_input=%d | input_cap=%d",
                    current_user.id,
                    chat_id or "none",
                    chat_config["model"],
                    context_turn_metadata["omitted_message_count"],
                    int(fallback_info.get("guard_input_tokens") or 0),
                    provider_input_cap,
                )

            guard_input = estimate_request_input_tokens(
                prepared_messages,
                image_tokens_per_image,
            )
            if guard_input > provider_input_cap:
                logger.warning(
                    "Context overflow refused | user=%s | chat=%s | model=%s | guard_input=%d | input_cap=%d | after request-only trimming",
                    current_user.id,
                    chat_id or "none",
                    chat_config["model"],
                    guard_input,
                    provider_input_cap,
                )
                return JSONResponse(
                    content={
                        "error": "CONTEXT_WINDOW_EXCEEDED",
                        "message": "您输入的消息过长。请尝试缩短消息，或切换到上下文窗口更大的模型。",
                        "context_window": {
                            "input_tokens": guard_input,
                            "input_cap": provider_input_cap,
                            "omitted_message_count": int(
                                context_turn_metadata.get("omitted_message_count") or 0
                            ),
                        },
                    },
                    status_code=400,
                )

        room_for_output = int(model_config_entry.context_length) - guard_input
        context_turn_metadata["input_cap"] = provider_input_cap
        context_turn_metadata["guard_input"] = guard_input
        if chat_config["max_tokens"] is not None and int(chat_config["max_tokens"]) > room_for_output:
            previous_max_tokens = int(chat_config["max_tokens"])
            chat_config["max_tokens"] = max(1, room_for_output)
            context_turn_metadata["max_tokens_clamped"] = True
            context_turn_metadata["max_tokens_before"] = previous_max_tokens
            context_turn_metadata["max_tokens_after"] = int(chat_config["max_tokens"])
            logger.warning(
                "Shrinking max_tokens %d -> %d | user=%s | chat=%s | model=%s | guard_input=%d | context=%d",
                previous_max_tokens,
                chat_config["max_tokens"],
                current_user.id,
                chat_id or "none",
                chat_config["model"],
                guard_input,
                int(model_config_entry.context_length),
            )
        else:
            context_turn_metadata["max_tokens_clamped"] = False

    effective_character_id = character_id or (existing_entry.character_id if existing_entry else None)
    if effective_character_id:
        def _character_exists() -> bool:
            return (
                db.query(Character)
                .filter(Character.id == effective_character_id)
                .first()
                is not None
            )

        character_exists = await asyncio.to_thread(_character_exists)
        if not character_exists:
            raise HTTPException(status_code=404, detail="Character not found")
    existing_entry_title = existing_entry.title if existing_entry else None

    # Return streaming response
    async def generate():
        accumulated_reply = ""
        current_credit_limit_info = credit_limit_info
        saved_chat_metadata = None
        chunk_count = 0
        client_gone = False
        settlement = _TurnSettlement()
        response_usage = {
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "total_tokens": 0,
        }

        def _charge_and_persist_partial_reply(reason: str) -> None:
            """Keep and bill the part of the reply generated before the client left.

            Runs once the client is gone, so it must not ``yield`` or ``await``.
            The database work is scheduled in the executor because a
            GeneratorExit handler cannot await.
            Calling it twice is harmless — the settlement gate ignores the second
            call.
            """
            if settlement.settled:
                return

            partial_usage = _estimate_partial_usage(accumulated_reply, response_usage, est_tokens)
            logger.info(
                "Chat stream stopped by client disconnect | user=%s | chat=%s | model=%s | reason=%s | chars=%d | chunks=%d | prompt_tokens=%d | completion_tokens=%d",
                user_id,
                chat_id or "none",
                chat_config["model"],
                reason,
                len(accumulated_reply),
                chunk_count,
                partial_usage["prompt_tokens"],
                partial_usage["completion_tokens"],
            )

            def _persist_partial_turn(session: Session) -> None:
                _persist_chat_history_turn(
                    session,
                    current_user_id=user_id,
                    chat_id=chat_id,
                    existing_entry=existing_entry,
                    character_id=character_id,
                    scene_id=scene_id,
                    persona_id=persona_id,
                    full_messages=full_messages,
                    reply=accumulated_reply,
                    response_usage=partial_usage,
                    requested_branch_id=branch_id,
                    fork_from_message_id=fork_from_message_id,
                    assistant_message_id=assistant_message_id,
                    base_message_count=base_message_count,
                    stored_turn_message=(
                        turn_message
                        if history_mode == "stored_branch" and not fork_from_message_id
                        else None
                    ),
                    fork_message=fork_message,
                )

            def _log_partial_settlement_result(future) -> None:
                try:
                    credit_amount = future.result()
                except Exception:
                    logger.exception(
                        "Failed to keep interrupted chat turn | user=%s | chat=%s",
                        user_id,
                        chat_id or "none",
                    )
                    return

                if credit_amount is None:
                    logger.warning(
                        "Interrupted turn not billed or stored | user=%s | chat=%s | chars=%d",
                        user_id,
                        chat_id or "none",
                        len(accumulated_reply),
                    )
                    return
                logger.info(
                    "Partial reply kept | user=%s | chat=%s | chars=%d | credit=%.4f",
                    user_id,
                    chat_id or "none",
                    len(accumulated_reply),
                    credit_amount,
                )

            try:
                future = asyncio.get_running_loop().run_in_executor(
                    None,
                    partial(
                        _settle_interrupted_turn,
                        settlement=settlement,
                        reply=accumulated_reply,
                        usage=partial_usage,
                        user_id=user_id,
                        model=chat_config["model"],
                        is_user_request=limit_check["is_user_request"],
                        source_order_no=chat_id,
                        character_id=character_id,
                        persist_turn=_persist_partial_turn,
                    ),
                )
                future.add_done_callback(_log_partial_settlement_result)
            except Exception:
                logger.exception(
                    "Failed to schedule interrupted chat settlement | user=%s | chat=%s",
                    user_id,
                    chat_id or "none",
                )

        # --- upstream bucket (per-model RPM pacing) ---
        upstream_granted = await acquire_upstream(
            chat_config["model"], is_pro=user_is_pro
        )
        if not upstream_granted:
            yield f"data: {json.dumps({'error': 'UPSTREAM_BUSY', 'message': 'The model provider is currently at capacity. Please try again shortly.'})}\n\n"
            return

        # Temporary prompt diagnostics. Logged at the last possible point, after
        # the history rebuild, trimming, omission notice and input-cap guard, so
        # this is exactly what the provider receives.
        est_tokens = estimate_request_input_tokens(
            prepared_messages,
            image_tokens_per_image,
        )
        logger.warning(
            "PROMPT model=%s msgs=%d est_tokens=%d",
            chat_config["model"],
            len(prepared_messages),
            est_tokens,
        )
        for i, message in enumerate(prepared_messages):
            content = message.get("content")
            content = content if isinstance(content, str) else str(content)
            logger.warning("  [%02d] %-9s chars=%-6d head=%r", i, message.get("role"), len(content), content[:60])
        dump_path = os.getenv("PROMPT_DUMP_PATH") or os.path.join(tempfile.gettempdir(), "last_prompt.json")
        with open(dump_path, "w", encoding="utf-8") as dump:
            json.dump(prepared_messages, dump, ensure_ascii=False, indent=2)
        logger.warning("PROMPT dump written | path=%s", os.path.abspath(dump_path))

        try:
            async for stream_event in stream_chat_completion_with_config(
                prepared_messages,
                model=chat_config["model"],
                max_tokens=chat_config["max_tokens"],
                temperature=chat_config["temperature"],
                top_p=chat_config["top_p"],
                presence_penalty=chat_config["presence_penalty"],
                frequency_penalty=chat_config["frequency_penalty"],
                image_owner_id=user_id,
            ):
                event_type = (stream_event or {}).get("type")
                if event_type == "usage":
                    response_usage = normalize_usage((stream_event or {}).get("usage"))
                    continue

                chunk = (stream_event or {}).get("content")
                if not isinstance(chunk, str) or not chunk:
                    continue

                accumulated_reply += chunk
                chunk_count += 1
                # Send each chunk as SSE
                yield f"data: {json.dumps({'chunk': chunk})}\n\n"

                # An aborted fetch closes this connection; notice it before
                # asking the provider for another chunk.
                if await _client_disconnected(request):
                    client_gone = True
                    break

            if client_gone:
                _charge_and_persist_partial_reply("client_disconnect")
                return

            # After streaming completes, save to database
            # The turn finished on its own, so claim it here: a disconnect that
            # only shows up after the final `done` yield reaches the generator
            # as a close/cancel, and must not bill and store the turn again.
            settlement.claim()
            stream_credit_amount = usage_to_credits(response_usage, chat_config["model"])
            logger.info(
                "💬 Stream credit | user=%s | chat=%s | model=%s | prompt_tokens=%d | completion_tokens=%d | total_tokens=%d | credit=%.4f | has_character=%s",
                user_id,
                chat_id or "none",
                chat_config["model"],
                response_usage["prompt_tokens"],
                response_usage["completion_tokens"],
                response_usage["total_tokens"],
                stream_credit_amount,
                bool(character_id),
            )

            def _settle_completed_turn():
                from database import SessionLocal

                saved_metadata = None
                db_session = SessionLocal()
                try:
                    stream_user = db_session.query(User).filter(User.id == user_id).first()
                    if not stream_user:
                        raise HTTPException(status_code=404, detail="User not found")
                    limit = increment_user_message_count(
                        stream_user,
                        db_session,
                        limit_check["is_user_request"],
                    ) or (limit_check.get("limit") or {})
                    result = apply_credit_usage_with_wallet(
                        db_session,
                        user=stream_user,
                        usage=response_usage,
                        source="chat_stream",
                        source_order_no=chat_id,
                        metadata={"stream": True, "character_id": character_id},
                        credit_amount=stream_credit_amount,
                    )
                    if not result.get("success"):
                        db_session.rollback()
                        return limit, result, saved_metadata, current_credit_limit_info

                    if character_id:
                        logger.info(
                            "✅ Stream credit applied (w/ character) | user=%s | chat=%s | consumed_from_wallet=%s | wallet_balance_after=%.2f",
                            user_id,
                            chat_id,
                            result.get("consumed_from_wallet", False),
                            float(result.get("wallet_balance_after", 0)),
                        )
                        entry, saved_branch, turn_saved = _persist_chat_history_turn(
                            db_session,
                            current_user_id=user_id,
                            chat_id=chat_id,
                            existing_entry=existing_entry,
                            character_id=character_id,
                            scene_id=scene_id,
                            persona_id=persona_id,
                            full_messages=full_messages,
                            reply=accumulated_reply,
                            response_usage=response_usage,
                            requested_branch_id=branch_id,
                            fork_from_message_id=fork_from_message_id,
                            assistant_message_id=assistant_message_id,
                            base_message_count=base_message_count,
                            stored_turn_message=(
                                turn_message
                                if history_mode == "stored_branch" and not fork_from_message_id
                                else None
                            ),
                            fork_message=fork_message,
                        )
                        saved_metadata = {
                            "chat_id": entry.chat_id,
                            "character_id": entry.character_id,
                            "character_name": entry.character_name,
                            "character_picture": entry.character_picture,
                            "scene_id": entry.scene_id,
                            "scene_name": entry.scene_name,
                            "scene_picture": entry.scene_picture,
                            "persona_id": entry.persona_id,
                            "title": entry.title,
                            "active_branch_id": entry.active_branch_id,
                            "branch": saved_branch,
                            "turn_saved": turn_saved,
                            "last_updated": entry.last_updated.isoformat() if entry.last_updated else None,
                            "created_at": entry.created_at.isoformat() if entry.created_at else None,
                        }
                    if character_id:
                        current_limit = get_credit_cap_info(stream_user, db_session)
                        db_session.commit()
                    else:
                        db_session.commit()
                        current_limit = get_credit_cap_info(stream_user, db_session)
                        logger.info(
                            "✅ Stream credit applied (wo/ character) | user=%s | chat=%s | consumed_from_wallet=%s | wallet_balance_after=%.2f",
                            user_id,
                            chat_id,
                            result.get("consumed_from_wallet", False),
                            float(result.get("wallet_balance_after", 0)),
                        )
                    return limit, result, saved_metadata, current_limit
                finally:
                    db_session.close()

            (
                limit_info,
                usage_result,
                saved_chat_metadata,
                current_credit_limit_info,
            ) = await asyncio.to_thread(_settle_completed_turn)
            if not usage_result.get("success"):
                yield f"data: {json.dumps({'error': 'CREDIT_CAP_REACHED', 'credit_limits': usage_result.get('limit') or {}})}\n\n"
                return

            # Overlay the real usage reported by the LLM response when available;
            # the pre-call estimate in context_window_info is based only on the
            # input messages and is especially inaccurate for the
            # improvised-greeting turn where there are no prior messages to
            # derive real usage from. When request-only trimming occurred,
            # context_window_info already describes the shape actually sent.
            actual_prompt_tokens = response_usage.get("prompt_tokens", 0)
            actual_total_tokens = response_usage.get("total_tokens", 0)
            effective_context_window_info = {**context_window_info}
            if actual_prompt_tokens > 0:
                effective_context_window_info["input_tokens"] = actual_prompt_tokens
                if actual_total_tokens > 0:
                    effective_context_window_info["total_tokens"] = actual_total_tokens
            elif actual_total_tokens > 0:
                effective_context_window_info["total_tokens"] = actual_total_tokens
            done_payload = {
                'done': True,
                'chat_id': chat_id,
                'chat_title': (
                    saved_chat_metadata["title"]
                    if saved_chat_metadata
                    else generate_chat_title(full_messages, existing_entry_title)
                ),
                'assistant_message_id': assistant_message_id,
                'assistant_usage': response_usage,
                'limits': limit_info,
                'credit_limits': current_credit_limit_info,
                'context_window': {
                    **effective_context_window_info,
                    'message_count': len(context_messages),
                    **context_turn_metadata,
                },
            }
            if saved_chat_metadata:
                done_payload['chat_metadata'] = saved_chat_metadata
                done_payload['branch_id'] = saved_chat_metadata["active_branch_id"]
            yield f"data: {json.dumps(done_payload)}\n\n"

        except (asyncio.CancelledError, GeneratorExit):
            # The server cancels the body generator instead of the disconnect
            # flag flipping (e.g. the ASGI server tore the connection down), so
            # keep whatever was generated. No await is allowed here: a
            # GeneratorExit handler must stay synchronous. Re-raise so the
            # cancellation is not swallowed and the response task ends properly.
            _charge_and_persist_partial_reply("cancelled")
            raise
        except ClientDisconnect:
            _charge_and_persist_partial_reply("client_disconnect")
            return
        except Exception as e:
            if _is_content_moderation_error(e):
                logger.warning("Chat blocked by provider content moderation: %s", e)
                yield f"data: {json.dumps({'error': _CONTENT_MODERATION_MESSAGE})}\n\n"
                return
            logger.warning(
                "Chat stream failed | user=%s | chat=%s | model=%s | chunks=%d | error=%r",
                user_id,
                chat_id or "none",
                chat_config["model"],
                chunk_count,
                e,
            )
            yield f"data: {json.dumps({'error': str(e)})}\n\n"

    # Commit the route's transaction and any quota row it just created before
    # streaming. Post-stream settlement uses an independent session and must see
    # the seeded row instead of waiting on this transaction's lock.
    await asyncio.to_thread(db.commit)

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "X-RateLimit-Limit-Minute": str(rate_limit_result["limit"]),
            "X-RateLimit-Remaining-Minute": str(rate_limit_result["remaining"]),
            # Tell nginx to forward each SSE chunk as it arrives instead of
            # buffering the whole response (which made long generations look
            # idle and hit nginx's proxy_read_timeout).
            "X-Accel-Buffering": "no",
            "Cache-Control": "no-cache",
        },
    )


@router.post("/api/chat/images")
def upload_chat_image(
    image: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
):
    if is_upload_banned(current_user):
        raise HTTPException(status_code=403, detail="UPLOAD_BANNED")

    try:
        image.file.seek(0, os.SEEK_END)
        size = image.file.tell()
        image.file.seek(0)
        if size > MAX_CHAT_IMAGE_BYTES:
            raise HTTPException(status_code=413, detail="Image too large.")
        image_bytes = image.file.read(MAX_CHAT_IMAGE_BYTES + 1)
    except OSError as exc:
        raise HTTPException(status_code=400, detail="Unable to read the uploaded image.") from exc
    finally:
        image.file.close()

    if len(image_bytes) > MAX_CHAT_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image too large.")

    try:
        normalized_image = normalize_chat_image(image_bytes)
    except InvalidChatImageError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        image_id = save_normalized_chat_image(normalized_image, current_user.id)
    except OSError as exc:
        logger.exception("Unable to save uploaded chat image")
        raise HTTPException(status_code=500, detail="Unable to save the uploaded image.") from exc

    return {
        "image_id": image_id,
        "image_url": chat_image_public_url(image_id, current_user.id),
    }


@router.post("/api/chat/import")
def import_chat(
    request: Request,
    file: UploadFile = File(...),
    character_id: int = Form(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    # Declared `def` on purpose: parsing and SQLAlchemy are both blocking work,
    # so FastAPI must run this in the threadpool instead of the event loop,
    # where a multi-second import would stall every other request.
    filename = file.filename or ""
    if not filename.lower().endswith(".jsonl"):
        raise HTTPException(status_code=400, detail="Only JSONL chat files can be imported.")

    # Resolve the character first: a bad character_id or a missing permission must
    # fail before a large upload is read, decoded and parsed.
    character = db.query(Character).filter(Character.id == character_id).first()
    if not character:
        raise HTTPException(status_code=404, detail="Character not found.")
    if character.moderation_status == "takedown" and (
        character.creator_id != current_user.id and not current_user.is_admin
    ):
        raise HTTPException(status_code=404, detail="Character not found.")
    if not character.is_public and character.moderation_status != "restricted" and (
        character.creator_id != current_user.id and not current_user.is_admin
    ):
        raise HTTPException(status_code=404, detail="Character not found.")

    if not _import_slots.acquire(blocking=False):
        raise HTTPException(status_code=429, detail="Too many imports in progress. Try again shortly.")

    import_started = time.perf_counter()

    # A slot is held from here on; the finally releases it exactly once, including
    # on the HTTPException paths above the read.
    try:
        file.file.seek(0, os.SEEK_END)
        size = file.file.tell()
        file.file.seek(0)
        if size > MAX_IMPORT_BYTES:
            raise HTTPException(status_code=413, detail="File too large.")

        try:
            content = file.file.read()
        except OSError as exc:
            raise HTTPException(status_code=400, detail="Unable to read the uploaded JSONL file.") from exc
        finally:
            file.file.close()

        # Counting the decode here keeps "parse" as byte-to-messages work.
        parse_started = time.perf_counter()
        try:
            decoded_content = content.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise HTTPException(status_code=400, detail="The JSONL file must use UTF-8 encoding.") from exc

        messages = _parse_sillytavern_jsonl(decoded_content)
        for message in messages:
            message["message_id"] = generate_chat_message_id()
        parse_elapsed = time.perf_counter() - parse_started

        now = datetime.now(UTC)
        chat_id = str(uuid.uuid4())
        payload = {
            "character_id": character.id,
            "character_name": character.name,
            "character_picture": character.picture,
            "scene_id": None,
            "persona_id": None,
            "title": _chat_import_title(filename, messages),
            "messages": messages,
            "created_at": now,
            "last_updated": now,
        }

        upsert_started = time.perf_counter()
        entry = upsert_chat_history_entry(
            db,
            user_id=current_user.id,
            chat_id=chat_id,
            payload=payload,
            prune=False,
        )
        upsert_elapsed = time.perf_counter() - upsert_started

        # Serialize before pruning: the commit inside prune would expire `entry`.
        serialized_entry = serialize_chat_history_entry(
            entry,
            message_limit=IMPORT_RESPONSE_MESSAGE_LIMIT,
        )

        # The import is already committed, so a prune failure must not fail it.
        prune_started = time.perf_counter()
        try:
            prune_chat_history(db, current_user.id, auto_commit=True)
        except Exception:
            db.rollback()
            logger.exception("import_chat: prune failed; import itself was committed")
        prune_elapsed = time.perf_counter() - prune_started

        audit_request(
            request,
            action="import_chat",
            user_id=current_user.id,
            metadata={"chat_id": chat_id, "character_id": character.id, "message_count": len(messages)},
        )

        logger.info(
            "import_chat: chat_id=%s size=%d messages=%d parse=%.3fs upsert=%.3fs prune=%.3fs total=%.3fs",
            chat_id,
            size,
            len(messages),
            parse_elapsed,
            upsert_elapsed,
            prune_elapsed,
            time.perf_counter() - import_started,
        )

        return serialized_entry
    finally:
        _import_slots.release()


@router.post("/api/chat/rename")
async def rename_chat(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)
    chat_id = data.get("chat_id")
    new_title = data.get("new_title")

    if not chat_id or not new_title:
        return JSONResponse(content={"error": "Missing chat_id or new_title"}, status_code=400)

    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    old_title = entry.title
    entry.title = new_title
    entry.last_updated = datetime.now(UTC)
    db.commit()

    audit_request(
        request,
        action="rename_chat",
        user_id=current_user.id,
        metadata={"chat_id": chat_id, "old_title": old_title, "new_title": new_title},
    )

    return {"status": "success"}

@router.post("/api/chat/delete")
async def delete_chat(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)
    chat_id = data.get("chat_id")

    if not chat_id:
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)

    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    deleted_snapshot = {
        "chat_id": chat_id,
        "title": entry.title,
        "character_id": entry.character_id,
        "character_name": entry.character_name,
    }

    db.delete(entry)
    db.commit()

    audit_request(
        request,
        action="delete_chat",
        user_id=current_user.id,
        metadata=deleted_snapshot,
    )

    return {"status": "success"}


@router.post("/api/chat/pin")
async def pin_chat(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    chat_id = data.get("chat_id")
    is_pinned = bool(data.get("is_pinned"))

    if not isinstance(chat_id, str) or not chat_id.strip():
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)

    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    # The sidebar shows one row per group (scene group / character group), so
    # pinning applies to the whole group rather than just this chat.
    updated_count = set_chat_history_group_pinned(db, current_user.id, entry, is_pinned)

    return {
        "status": "success",
        "chat_id": chat_id,
        "is_pinned": is_pinned,
        "updated": updated_count,
    }


@router.post("/api/chat/select-branch")
async def select_chat_branch(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    chat_id = data.get("chat_id")
    branch_id = data.get("branch_id")

    if not isinstance(chat_id, str) or not chat_id.strip():
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)

    if not isinstance(branch_id, str) or not branch_id.strip():
        return JSONResponse(content={"error": "Missing branch_id"}, status_code=400)

    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    switched = set_chat_history_active_branch_for_entry(db, entry, branch_id.strip())
    if not switched:
        return JSONResponse(content={"error": "Branch not found"}, status_code=404)

    db.commit()
    db.refresh(entry)

    return {
        "status": "success",
        # Bounded like the initial load: switching branch re-fills the same
        # message window, and older pages come from the paging endpoint.
        "chat": serialize_chat_history_entry(entry, message_limit=CHAT_OPEN_MESSAGE_LIMIT),
    }


@router.post("/api/chat/pin-message")
async def pin_chat_message(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    chat_id = data.get("chat_id")
    message_id = data.get("message_id")
    is_pinned = bool(data.get("is_pinned"))
    branch_id = data.get("branch_id")
    message_role = str(data.get("message_role") or "").strip().lower()
    message_content = _normalize_message_content(data.get("message_content"))

    if not isinstance(chat_id, str) or not chat_id.strip():
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)

    if not isinstance(message_id, str) or not message_id.strip():
        return JSONResponse(content={"error": "Missing message_id"}, status_code=400)

    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    if not isinstance(branch_id, str) or not branch_id.strip():
        branch_id = resolve_chat_history_active_branch_id(db, entry)
    else:
        branch_id = branch_id.strip()

    pin_result = toggle_chat_history_message_pin(
        db,
        entry=entry,
        branch_id=branch_id,
        message_id=message_id,
        is_pinned=is_pinned,
        message_role=message_role,
        message_content=message_content,
        max_pinned_memories=MAX_PINNED_MEMORIES,
    )
    if not pin_result[0]:
        if pin_result[2] == "PIN_LIMIT_REACHED":
            return JSONResponse(
                content={
                    "error": "MEMORY_PIN_LIMIT_REACHED",
                    "message": f"You can keep up to {MAX_PINNED_MEMORIES} memory slots per chat.",
                    "max_pinned_memories": MAX_PINNED_MEMORIES,
                },
                status_code=400,
            )
        return JSONResponse(content={"error": "Message not found in chat"}, status_code=404)

    db.commit()

    return {
        "status": "success",
        "chat_id": chat_id,
        "message_id": message_id,
        "is_pinned": is_pinned,
        "branch_id": branch_id,
        "pinned_messages_count": pin_result[1],
    }


def _memory_validation_error(content: str):
    if not content:
        return JSONResponse(
            content={"error": "MEMORY_CONTENT_REQUIRED", "message": "记忆槽内容不能为空。"},
            status_code=400,
        )
    if len(content) > MAX_PINNED_MEMORY_LENGTH:
        return JSONResponse(
            content={
                "error": "MEMORY_CONTENT_TOO_LONG",
                "message": f"每个记忆槽最多 {MAX_PINNED_MEMORY_LENGTH} 个字符。",
                "max_memory_length": MAX_PINNED_MEMORY_LENGTH,
            },
            status_code=400,
        )
    return None


def _memory_limit_error():
    return JSONResponse(
        content={
            "error": "MEMORY_PIN_LIMIT_REACHED",
            "message": f"每个对话最多可使用 {MAX_PINNED_MEMORIES} 个记忆槽。",
            "max_pinned_memories": MAX_PINNED_MEMORIES,
        },
        status_code=400,
    )


@router.post("/api/chat/memories")
async def create_chat_memory(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    chat_id = data.get("chat_id")
    branch_id = data.get("branch_id")
    content = normalize_pinned_memory_content(data.get("content"))

    if not isinstance(chat_id, str) or not chat_id.strip():
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)
    validation_error = _memory_validation_error(content)
    if validation_error is not None:
        return validation_error

    entry = fetch_chat_history_entry(db, current_user.id, chat_id.strip())
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    if not isinstance(branch_id, str) or not branch_id.strip():
        branch_id = resolve_chat_history_active_branch_id(db, entry)
    else:
        branch_id = branch_id.strip()

    memory, count, error_code = create_chat_history_manual_memory(
        db,
        entry=entry,
        branch_id=branch_id,
        content=content,
        max_pinned_memories=MAX_PINNED_MEMORIES,
    )
    if memory is None:
        if error_code == "PIN_LIMIT_REACHED":
            return _memory_limit_error()
        return JSONResponse(content={"error": "Branch not found"}, status_code=404)

    db.commit()
    return {
        "status": "success",
        "chat_id": chat_id.strip(),
        "branch_id": branch_id,
        "memory": memory,
        "pinned_memories_count": count,
    }


@router.put("/api/chat/memories/{memory_id}")
async def update_chat_memory(memory_id: str, request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    chat_id = data.get("chat_id")
    branch_id = data.get("branch_id")
    content = normalize_pinned_memory_content(data.get("content"))

    if not isinstance(chat_id, str) or not chat_id.strip():
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)
    if not isinstance(memory_id, str) or not memory_id.strip():
        return JSONResponse(content={"error": "Missing memory_id"}, status_code=400)
    validation_error = _memory_validation_error(content)
    if validation_error is not None:
        return validation_error

    entry = fetch_chat_history_entry(db, current_user.id, chat_id.strip())
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    if not isinstance(branch_id, str) or not branch_id.strip():
        branch_id = resolve_chat_history_active_branch_id(db, entry)
    else:
        branch_id = branch_id.strip()

    memory, error_code = update_chat_history_pinned_memory(
        db,
        entry=entry,
        branch_id=branch_id,
        memory_id=memory_id.strip(),
        content=content,
    )
    if memory is None:
        return JSONResponse(
            content={"error": "Memory not found in chat" if error_code == "MEMORY_NOT_FOUND" else "Branch not found"},
            status_code=404,
        )

    db.commit()
    return {
        "status": "success",
        "chat_id": chat_id.strip(),
        "branch_id": branch_id,
        "memory": memory,
    }


@router.delete("/api/chat/memories/{memory_id}")
async def delete_chat_memory(
    memory_id: str,
    request: Request,
    chat_id: str | None = None,
    branch_id: str | None = None,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not isinstance(chat_id, str) or not chat_id.strip():
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)
    if not isinstance(memory_id, str) or not memory_id.strip():
        return JSONResponse(content={"error": "Missing memory_id"}, status_code=400)

    entry = fetch_chat_history_entry(db, current_user.id, chat_id.strip())
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    if not isinstance(branch_id, str) or not branch_id.strip():
        branch_id = resolve_chat_history_active_branch_id(db, entry)
    else:
        branch_id = branch_id.strip()

    deleted, count, error_code = delete_chat_history_manual_memory(
        db,
        entry=entry,
        branch_id=branch_id,
        memory_id=memory_id.strip(),
    )
    if not deleted:
        return JSONResponse(
            content={"error": "Memory not found in chat" if error_code == "MEMORY_NOT_FOUND" else "Branch not found"},
            status_code=404,
        )

    db.commit()
    return {
        "status": "success",
        "chat_id": chat_id.strip(),
        "branch_id": branch_id,
        "memory_id": memory_id.strip(),
        "pinned_memories_count": count,
    }


@router.post("/api/chat/hide-from-recent")
async def hide_chat_from_recent(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    chat_id = data.get("chat_id")
    if not isinstance(chat_id, str) or not chat_id.strip():
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)

    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    # Group-scoped: hiding only this row would just promote the next-newest
    # chat of the same group back into the sidebar recents.
    updated_count = hide_chat_history_group_from_recent(db, current_user.id, entry)
    return {"status": "success", "chat_id": chat_id, "updated": updated_count}


@router.post("/api/chat/restore-to-recent")
async def restore_chat_to_recent(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    chat_id = data.get("chat_id")
    if not isinstance(chat_id, str) or not chat_id.strip():
        return JSONResponse(content={"error": "Missing chat_id"}, status_code=400)

    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        return JSONResponse(content={"error": "Chat not found"}, status_code=404)

    updated_count = restore_chat_history_group_to_recent(db, current_user.id, entry)
    return {"status": "success", "chat_id": chat_id, "updated": updated_count}


@router.get("/api/chat/history")
async def get_chat_history(
    page: int = 1,
    page_size: int = 20,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if page < 1:
        page = 1
    if page_size < 1 or page_size > 100:
        page_size = 20
    return fetch_user_chat_history_paginated(db, current_user.id, page=page, page_size=page_size)


@router.get("/api/chat/history/{chat_id}")
async def get_chat_history_entry(
    chat_id: str,
    limit: int = CHAT_OPEN_MESSAGE_LIMIT,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Open a chat: metadata plus only the newest `limit` messages per branch.

    The chat page paints its last 50 bubbles first and asks for older pages from
    `/api/chat/history/{chat_id}/messages` as the reader scrolls up, so sending a
    whole multi-thousand-message transcript here was pure waste.
    """
    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        raise HTTPException(status_code=404, detail="Chat not found")
    page_limit = max(1, min(int(limit), CHAT_OPEN_MESSAGE_LIMIT_MAX))
    return serialize_chat_history_entry(entry, message_limit=page_limit)


@router.get("/api/chat/history/{chat_id}/messages")
async def get_chat_history_messages_page(
    chat_id: str,
    branch_id: str | None = None,
    before_seq: int | None = None,
    limit: int = CHAT_OPEN_MESSAGE_LIMIT,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """One page of a branch's older messages, for scrollback.

    `before_seq` is the `oldest_seq` of the page (or of the open payload) the
    client already holds; the response ends just below it so pages stay
    contiguous. `has_more` says whether older rows remain.
    """
    entry = fetch_chat_history_entry(db, current_user.id, chat_id)
    if not entry:
        raise HTTPException(status_code=404, detail="Chat not found")

    resolved_branch_id = (
        branch_id.strip()
        if isinstance(branch_id, str) and branch_id.strip()
        else resolve_chat_history_active_branch_id(db, entry)
    )
    page = fetch_chat_history_branch_page(
        db,
        entry,
        resolved_branch_id,
        limit=limit,
        before_seq=before_seq,
    )
    if page is None:
        raise HTTPException(status_code=404, detail="Branch not found")
    return page


# NOTE: the path is kept for backward compatibility with already-deployed
# frontend bundles; the response now contains scene groups as well as character
# groups (each item carries `group_type`).
@router.get("/api/chat/history-by-character")
async def get_chat_history_by_character(
    page: int = 1,
    page_size: int = 20,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if page < 1:
        page = 1
    if page_size < 1 or page_size > 100:
        page_size = 20
    return fetch_user_chat_history_grouped(db, current_user.id, page=page, page_size=page_size)


@router.post("/api/chat/delete-by-character")
async def delete_chat_history_by_character(
    request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    character_id = data.get("character_id")  # may be None for deleted characters
    character_name = data.get("character_name")
    if not character_id and not character_name:
        return JSONResponse(content={"error": "Missing character_id or character_name"}, status_code=400)

    deleted_count = delete_user_chat_history_by_character(
        db,
        current_user.id,
        str(character_id) if character_id is not None else None,
        character_name=character_name,
    )

    audit_request(
        request,
        action="delete_chats_by_character",
        user_id=current_user.id,
        metadata={
            "character_id": character_id,
            "character_name": character_name,
            "deleted_count": deleted_count,
        },
    )

    return {"status": "success", "deleted": deleted_count}


@router.post("/api/chat/delete-by-scene")
async def delete_chat_history_by_scene(
    request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    try:
        data = await request.json()
    except ClientDisconnect:
        return Response(status_code=499)

    scene_id = data.get("scene_id")
    if scene_id is None:
        return JSONResponse(content={"error": "Missing scene_id"}, status_code=400)

    try:
        scene_id = int(scene_id)
    except (TypeError, ValueError):
        return JSONResponse(content={"error": "Invalid scene_id"}, status_code=400)

    deleted_count = delete_user_chat_history_by_scene(db, current_user.id, scene_id)

    audit_request(
        request,
        action="delete_chats_by_scene",
        user_id=current_user.id,
        metadata={
            "scene_id": scene_id,
            "deleted_count": deleted_count,
        },
    )

    return {"status": "success", "deleted": deleted_count}


@router.post("/api/chat/delete-unavailable")
async def delete_unavailable_chat_histories(
    request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    deleted_count = delete_unavailable_chat_history(db, current_user.id)

    audit_request(
        request,
        action="delete_unavailable_chats",
        user_id=current_user.id,
        metadata={"deleted_count": deleted_count},
    )

    return {"status": "success", "deleted": deleted_count}


@router.get("/api/chat/rate-limit-status")
async def get_rate_limit_status(
    current_user: User = Depends(get_current_user),
):
    """Return the current rate‑limit status for the authenticated user
    without consuming a request."""
    return await rate_limiter.status(
        current_user.id,
        is_pro=bool(current_user.is_pro),
    )
