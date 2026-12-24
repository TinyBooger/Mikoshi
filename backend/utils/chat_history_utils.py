from __future__ import annotations

from datetime import datetime, UTC
import uuid
from typing import Any, List, Optional
import logging

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

from sqlalchemy import and_, func, insert
from sqlalchemy.orm import Session, load_only, object_session

from models import ChatHistory, Character, ChatHistoryBranch, ChatHistoryMessage, ChatPinnedMemory
from utils.context_window import (
    HISTORY_CONTEXT_MESSAGE_WINDOW,
    HISTORY_TOKEN_BUDGET,
    select_recent_messages,
)
from utils.prompt_time import MIN_GAP_SECONDS
from utils.chat_image_utils import chat_image_public_url


CHAT_HISTORY_VERSION = 2
DEFAULT_BRANCH_ID = "branch_main"
MAX_PINNED_MEMORY_LENGTH = 4000

# Message rows are written with a single executemany INSERT per chunk instead of
# one ORM object per message: a long imported transcript (tens of thousands of
# messages) costs several seconds through the unit of work, and a few
# milliseconds per chunk through a bulk insert.
MESSAGE_INSERT_CHUNK_SIZE = 500

# How much of a branch a client gets when it opens a chat. The chat page renders
# INITIAL_VISIBLE_MESSAGES (50) bubbles first, so reading the recent tail is
# enough to fill that view; older messages arrive page by page as the reader
# scrolls up. Keep this equal to the frontend's INITIAL_VISIBLE_MESSAGES.
CHAT_OPEN_MESSAGE_LIMIT = 50
# Upper bound for a caller-supplied page size, so a bad parameter cannot turn
# back into a full-transcript read.
CHAT_OPEN_MESSAGE_LIMIT_MAX = 500

# A stored message's ``created_at`` is only handed to the client when we know it
# is the moment the message was actually written: rows written before timestamps
# reached clients carry no meaningful send time (the SQL backfill that normalized
# the old JSON blobs had to invent times for the messages it translated).
#
# Anything at or after :data:`TIMESTAMP_TRUSTED_FROM` is real, so the client may
# draw its time dividers from it; older/unknown rows are serialized without a
# timestamp, and the client hides the time instead of showing a wrong one.
# Bump the cutoff only if a future migration invents timestamps again.
TIMESTAMP_TRUSTED_FROM = datetime(2026, 10, 7, tzinfo=UTC)


def _as_utc(value: Optional[datetime]) -> Optional[datetime]:
    """Return `value` as an aware UTC datetime (SQLite drops tzinfo)."""
    if not isinstance(value, datetime):
        return None
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _display_timestamp(value: Optional[datetime]) -> Optional[str]:
    """ISO timestamp for the client, or None when the row's time is not real."""
    timestamp = _as_utc(value)
    if timestamp is None or timestamp < TIMESTAMP_TRUSTED_FROM:
        return None
    return timestamp.isoformat()


def generate_chat_branch_id() -> str:
    return f"branch_{uuid.uuid4()}"


def generate_chat_message_id() -> str:
    return f"msg_{uuid.uuid4()}"


def generate_pinned_memory_id() -> str:
    return f"mem_{uuid.uuid4()}"


def normalize_pinned_memory_content(content: Any) -> str:
    if not isinstance(content, str):
        return ""
    return content.replace("\r\n", "\n").replace("\r", "\n").strip()


def _normalize_image_ids(images: Any) -> list[str]:
    if not isinstance(images, list):
        return []
    return [
        image_id.strip()
        for image_id in images
        if isinstance(image_id, str) and image_id.strip()
    ]


def _normalize_message(message: Any) -> Optional[dict[str, Any]]:
    if not isinstance(message, dict):
        return None

    role = str(message.get("role") or "").strip().lower()
    content = message.get("content")
    images = _normalize_image_ids(message.get("images"))
    if not role or not isinstance(content, str) or (not content.strip() and not images):
        return None

    normalized = dict(message)
    normalized["role"] = role
    normalized["content"] = content
    normalized["images"] = images

    if role == "system":
        normalized.pop("is_pinned", None)
        if not isinstance(normalized.get("message_id"), str) or not normalized.get("message_id", "").strip():
            normalized.pop("message_id", None)
        return normalized

    message_id = normalized.get("message_id")
    normalized["message_id"] = message_id.strip() if isinstance(message_id, str) and message_id.strip() else generate_chat_message_id()
    normalized["is_pinned"] = bool(normalized.get("is_pinned"))
    return normalized


def _normalize_messages(messages: Any) -> list[dict[str, Any]]:
    if not isinstance(messages, list):
        return []

    normalized_messages: list[dict[str, Any]] = []
    for message in messages:
        normalized = _normalize_message(message)
        if normalized is not None:
            normalized_messages.append(normalized)
    return normalized_messages


def _normalize_branch(branch: Any, fallback_index: int = 0) -> Optional[dict[str, Any]]:
    if not isinstance(branch, dict):
        return None

    branch_id = branch.get("branch_id")
    if not isinstance(branch_id, str) or not branch_id.strip():
        branch_id = DEFAULT_BRANCH_ID if fallback_index == 0 else generate_chat_branch_id()
    branch_id = branch_id.strip()

    parent_branch_id = branch.get("parent_branch_id")
    if not isinstance(parent_branch_id, str) or not parent_branch_id.strip():
        parent_branch_id = None
    else:
        parent_branch_id = parent_branch_id.strip()

    parent_message_id = branch.get("parent_message_id")
    if not isinstance(parent_message_id, str) or not parent_message_id.strip():
        parent_message_id = None
    else:
        parent_message_id = parent_message_id.strip()

    label = branch.get("label")
    if not isinstance(label, str) or not label.strip():
        label = "Main" if fallback_index == 0 else f"Branch {fallback_index + 1}"

    return {
        "branch_id": branch_id,
        "parent_branch_id": parent_branch_id,
        "parent_message_id": parent_message_id,
        "label": label.strip(),
        "created_at": branch.get("created_at"),
        "last_updated": branch.get("last_updated"),
        "messages": _normalize_messages(branch.get("messages")),
    }


def normalize_chat_history_payload(raw_messages: Any) -> dict[str, Any]:
    if isinstance(raw_messages, dict):
        branches = raw_messages.get("branches")
        if isinstance(branches, list):
            normalized_branches: list[dict[str, Any]] = []
            seen_branch_ids: set[str] = set()
            for index, branch in enumerate(branches):
                normalized_branch = _normalize_branch(branch, index)
                if not normalized_branch:
                    continue
                branch_id = normalized_branch["branch_id"]
                if branch_id in seen_branch_ids:
                    normalized_branch["branch_id"] = generate_chat_branch_id()
                seen_branch_ids.add(normalized_branch["branch_id"])
                normalized_branches.append(normalized_branch)

            if normalized_branches:
                active_branch_id = raw_messages.get("active_branch_id")
                if not isinstance(active_branch_id, str) or active_branch_id not in {branch["branch_id"] for branch in normalized_branches}:
                    active_branch_id = normalized_branches[0]["branch_id"]
                return {
                    "version": CHAT_HISTORY_VERSION,
                    "active_branch_id": active_branch_id,
                    "branches": normalized_branches,
                }

    legacy_messages = _normalize_messages(raw_messages)
    return {
        "version": CHAT_HISTORY_VERSION,
        "active_branch_id": DEFAULT_BRANCH_ID,
        "branches": [
            {
                "branch_id": DEFAULT_BRANCH_ID,
                "parent_branch_id": None,
                "parent_message_id": None,
                "label": "Main",
                "created_at": None,
                "last_updated": None,
                "messages": legacy_messages,
            }
        ],
    }


def get_chat_history_branch(raw_messages: Any, branch_id: str | None = None) -> dict[str, Any]:
    payload = normalize_chat_history_payload(raw_messages)
    effective_branch_id = branch_id or payload["active_branch_id"]
    for branch in payload["branches"]:
        if branch["branch_id"] == effective_branch_id:
            return branch
    return payload["branches"][0]


def get_chat_history_messages(raw_messages: Any, branch_id: str | None = None) -> list[dict[str, Any]]:
    return list(get_chat_history_branch(raw_messages, branch_id).get("messages") or [])


def get_chat_history_active_branch_id(raw_messages: Any) -> str:
    return normalize_chat_history_payload(raw_messages)["active_branch_id"]


def set_chat_history_active_branch(raw_messages: Any, branch_id: str) -> dict[str, Any]:
    payload = normalize_chat_history_payload(raw_messages)
    if any(branch["branch_id"] == branch_id for branch in payload["branches"]):
        payload["active_branch_id"] = branch_id
    return payload


def replace_chat_history_branch_messages(
    raw_messages: Any,
    *,
    branch_id: str,
    messages: Any,
    parent_branch_id: str | None = None,
    parent_message_id: str | None = None,
    label: str | None = None,
    make_active: bool = True,
) -> tuple[dict[str, Any], dict[str, Any]]:
    payload = normalize_chat_history_payload(raw_messages)
    normalized_messages = _normalize_messages(messages)
    now_iso = datetime.now(UTC).isoformat()

    target_branch = None
    for branch in payload["branches"]:
        if branch["branch_id"] != branch_id:
            continue
        branch["messages"] = normalized_messages
        branch["last_updated"] = now_iso
        if label:
            branch["label"] = label
        target_branch = branch
        break

    if target_branch is None:
        target_branch = {
            "branch_id": branch_id,
            "parent_branch_id": parent_branch_id,
            "parent_message_id": parent_message_id,
            "label": label or f"Branch {len(payload['branches']) + 1}",
            "created_at": now_iso,
            "last_updated": now_iso,
            "messages": normalized_messages,
        }
        payload["branches"].append(target_branch)

    if make_active:
        payload["active_branch_id"] = target_branch["branch_id"]

    return payload, target_branch


def _find_branch_message_index(branch: dict[str, Any] | None, message_id: str | None) -> int | None:
    if not branch or not message_id:
        return None
    for index, message in enumerate(branch.get("messages") or []):
        if message.get("message_id") == message_id:
            return index
    return None


def resolve_chat_history_fork_parent(
    raw_messages: Any,
    *,
    source_branch_id: str | None,
    fork_index: int,
    fork_from_message_id: str,
) -> tuple[str, str]:
    """Return the ``(parent_branch_id, parent_message_id)`` for a new fork branch.

    Branches are root-to-leaf snapshots (each holds the shared prefix plus its own
    continuation), so a message can be inherited from an ancestor. First walk up
    past branches whose divergent message comes later: the branch that introduced
    the message being replaced is the one that owns the fork point.

    If that message is the owner's own replacement of its parent's message, the
    new branch is another alternative at the same split, so it becomes a sibling
    under the owner's parent. Otherwise it starts a new child of the owner.
    """
    payload = normalize_chat_history_payload(raw_messages)
    branches_by_id = {branch["branch_id"]: branch for branch in payload["branches"]}
    source_branch = get_chat_history_branch(payload, source_branch_id)
    owner = source_branch
    visited: set[str] = set()

    while owner.get("branch_id") not in visited:
        visited.add(owner.get("branch_id"))
        parent_branch_id = owner.get("parent_branch_id")
        parent_message_id = owner.get("parent_message_id")
        parent_branch = branches_by_id.get(parent_branch_id)
        divergence_index = _find_branch_message_index(parent_branch, parent_message_id)
        if parent_branch is None or divergence_index is None or fork_index >= divergence_index:
            break
        owner_messages = owner.get("messages") or []
        parent_messages = parent_branch.get("messages") or []
        # The prefix before a branch's divergence is copied from its parent. Only
        # an unchanged, inherited message can belong to an ancestor.
        if (
            fork_index >= len(owner_messages)
            or fork_index >= len(parent_messages)
            or owner_messages[fork_index].get("message_id") != fork_from_message_id
            or parent_messages[fork_index].get("message_id") != fork_from_message_id
        ):
            break
        owner = parent_branch

    owner_id = owner.get("branch_id") or source_branch_id
    parent_branch_id = owner.get("parent_branch_id")
    parent_message_id = owner.get("parent_message_id")
    parent_branch = branches_by_id.get(parent_branch_id)
    divergence_index = _find_branch_message_index(parent_branch, parent_message_id)
    owner_messages = owner.get("messages") or []
    if (
        divergence_index is not None
        and divergence_index == fork_index
        and fork_index < len(owner_messages)
        and owner_messages[fork_index].get("message_id") == fork_from_message_id
    ):
        return parent_branch_id, parent_message_id
    return owner_id, fork_from_message_id


def fork_chat_history_branch(
    raw_messages: Any,
    *,
    source_branch_id: str | None,
    messages: Any,
    parent_message_id: str | None = None,
    label: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    payload = normalize_chat_history_payload(raw_messages)
    branch_index = len(payload["branches"]) + 1
    branch_id = generate_chat_branch_id()
    return replace_chat_history_branch_messages(
        payload,
        branch_id=branch_id,
        messages=messages,
        parent_branch_id=source_branch_id or payload["active_branch_id"],
        parent_message_id=parent_message_id,
        label=label or f"Branch {branch_index}",
        make_active=True,
    )


def iter_chat_history_messages(raw_messages: Any, *, dedupe: bool = False) -> list[dict[str, Any]]:
    payload = normalize_chat_history_payload(raw_messages)
    collected: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for branch in payload["branches"]:
        for message in branch.get("messages") or []:
            if not isinstance(message, dict):
                continue
            if dedupe:
                message_id = message.get("message_id")
                if isinstance(message_id, str) and message_id in seen_ids:
                    continue
                if isinstance(message_id, str):
                    seen_ids.add(message_id)
            collected.append(message)

    return collected


def count_chat_history_messages(raw_messages: Any, branch_id: str | None = None) -> int:
    return len(get_chat_history_messages(raw_messages, branch_id))


def _serialize_stored_message(
    item: ChatHistoryMessage,
    owner_id: str | None = None,
) -> Optional[dict[str, Any]]:
    """JSON-friendly form of one stored message."""
    image_ids = _normalize_image_ids(getattr(item, "images", None))
    message: dict[str, Any] = {
        "role": item.role,
        "content": item.content,
        "images": image_ids,
    }
    if owner_id and image_ids:
        message["image_urls"] = [
            chat_image_public_url(image_id, owner_id)
            for image_id in image_ids
        ]
    # Empty for rows whose stored time is not trustworthy, so the client has
    # nothing to render a (wrong) clock from.
    created_at = _display_timestamp(item.created_at)
    if created_at:
        message["created_at"] = created_at
    if isinstance(item.usage, dict):
        message["usage"] = item.usage
    if item.role in {"user", "assistant"}:
        message["is_pinned"] = bool(item.is_pinned)
        message["message_id"] = item.message_id or generate_chat_message_id()
    return _normalize_message(message)


def _branch_message_filter(entry: ChatHistory, branch_id: str) -> tuple:
    return (
        ChatHistoryMessage.chat_id == entry.chat_id,
        ChatHistoryMessage.branch_id == branch_id,
    )


def _count_branch_messages(
    db: Session,
    entry: ChatHistory,
    branch_id: str,
    *,
    before_seq: int | None = None,
) -> int:
    query = db.query(func.count(ChatHistoryMessage.id)).filter(
        *_branch_message_filter(entry, branch_id)
    )
    if before_seq is not None:
        query = query.filter(ChatHistoryMessage.created_seq < before_seq)
    return int(query.scalar() or 0)


def _fetch_branch_window(
    db: Session,
    entry: ChatHistory,
    branch_id: str,
    *,
    message_limit: int | None = None,
    before_seq: int | None = None,
) -> tuple[list[ChatHistoryMessage], int, bool]:
    """Read one branch's newest ``message_limit`` rows, chronologically.

    ``before_seq`` restricts the window to rows stored below that seq, which is
    how the client walks backwards through a long transcript without ever asking
    the database for the whole branch.

    Returns ``(rows, message_count, has_more)``: ``message_count`` is the
    branch's full length and ``has_more`` says whether rows older than the
    returned window exist.
    """
    query = db.query(ChatHistoryMessage).filter(*_branch_message_filter(entry, branch_id))
    if before_seq is not None:
        query = query.filter(ChatHistoryMessage.created_seq < before_seq)

    if isinstance(message_limit, int) and message_limit > 0:
        rows = (
            query.order_by(
                ChatHistoryMessage.created_seq.desc(),
                ChatHistoryMessage.id.desc(),
            )
            .limit(message_limit)
            .all()
        )
        rows.reverse()
        message_count = _count_branch_messages(db, entry, branch_id)
        if before_seq is None:
            has_more = message_count > len(rows)
        else:
            has_more = bool(rows) and _count_branch_messages(
                db,
                entry,
                branch_id,
                before_seq=rows[0].created_seq,
            ) > 0
        return rows, message_count, has_more

    rows = query.order_by(
        ChatHistoryMessage.created_seq.asc(),
        ChatHistoryMessage.id.asc(),
    ).all()
    return rows, len(rows), False


def _branch_memory_filter(entry: ChatHistory, branch_id: str) -> tuple:
    return (
        ChatPinnedMemory.chat_id == entry.chat_id,
        ChatPinnedMemory.branch_id == branch_id,
    )


def _serialize_pinned_memory_override(message: dict[str, Any], content: str | None) -> dict[str, Any]:
    if content is None:
        return message
    updated = dict(message)
    updated["content"] = content
    updated["is_memory_edited"] = True
    return updated


def _serialize_manual_memory(row: ChatPinnedMemory) -> dict[str, Any]:
    created_at = _as_utc(row.created_at)
    updated_at = _as_utc(row.updated_at)
    return {
        "memory_id": row.memory_id,
        "role": "memory",
        "content": row.content,
        "is_manual": True,
        "created_at": created_at.isoformat() if created_at else None,
        "updated_at": updated_at.isoformat() if updated_at else None,
    }


def _fetch_branch_pinned_messages(
    db: Session,
    entry: ChatHistory,
    branch_id: str,
) -> list[dict[str, Any]]:
    """Every pinned message of a branch, whatever its distance from the tail.

    A client that only holds the recent window still needs the chat's pinned
    memories, and those live at the top of the pin limit rather than at the end
    of the transcript. Edited memory copies are returned here instead of
    rewriting the transcript row, so the chat bubble keeps its original text.
    """
    rows = (
        db.query(ChatHistoryMessage)
        .filter(
            *_branch_message_filter(entry, branch_id),
            ChatHistoryMessage.is_pinned.is_(True),
        )
        .order_by(ChatHistoryMessage.created_seq.asc(), ChatHistoryMessage.id.asc())
        .all()
    )
    overrides = {
        row.source_message_id: row.content
        for row in (
            db.query(ChatPinnedMemory)
            .filter(
                *_branch_memory_filter(entry, branch_id),
                ChatPinnedMemory.source_message_id.isnot(None),
            )
            .all()
        )
    }
    messages: list[dict[str, Any]] = []
    for row in rows:
        message = _serialize_stored_message(row, entry.user_id)
        if message is None:
            continue
        message_id = message.get("message_id")
        override = overrides.get(message_id) if isinstance(message_id, str) else None
        messages.append(_serialize_pinned_memory_override(message, override))
    return messages


def _fetch_branch_manual_memories(
    db: Session,
    entry: ChatHistory,
    branch_id: str,
) -> list[dict[str, Any]]:
    rows = (
        db.query(ChatPinnedMemory)
        .filter(
            *_branch_memory_filter(entry, branch_id),
            ChatPinnedMemory.source_message_id.is_(None),
        )
        .order_by(ChatPinnedMemory.created_at.asc(), ChatPinnedMemory.id.asc())
        .all()
    )
    return [_serialize_manual_memory(row) for row in rows]


def _count_branch_pinned_messages(db: Session, entry: ChatHistory, branch_id: str) -> int:
    return int(
        db.query(func.count(ChatHistoryMessage.id))
        .filter(
            *_branch_message_filter(entry, branch_id),
            ChatHistoryMessage.role.in_(["user", "assistant"]),
            ChatHistoryMessage.is_pinned == True,  # noqa: E712
        )
        .scalar()
        or 0
    )


def _count_branch_manual_memories(db: Session, entry: ChatHistory, branch_id: str) -> int:
    return int(
        db.query(func.count(ChatPinnedMemory.id))
        .filter(
            *_branch_memory_filter(entry, branch_id),
            ChatPinnedMemory.source_message_id.is_(None),
        )
        .scalar()
        or 0
    )


def _count_branch_pinned_memories(db: Session, entry: ChatHistory, branch_id: str) -> int:
    return _count_branch_pinned_messages(db, entry, branch_id) + _count_branch_manual_memories(db, entry, branch_id)


def _branch_exists(db: Session, entry: ChatHistory, branch_id: str) -> bool:
    return (
        db.query(ChatHistoryBranch.id)
        .filter(
            ChatHistoryBranch.chat_id == entry.chat_id,
            ChatHistoryBranch.branch_id == branch_id,
        )
        .first()
        is not None
    )


def create_chat_history_manual_memory(
    db: Session,
    *,
    entry: ChatHistory,
    branch_id: str,
    content: str,
    max_pinned_memories: int,
) -> tuple[dict[str, Any] | None, int, str | None]:
    _ensure_chat_history_store(db, entry)
    normalized_branch_id = branch_id.strip()
    if not _branch_exists(db, entry, normalized_branch_id):
        return None, 0, "BRANCH_NOT_FOUND"

    count = _count_branch_pinned_memories(db, entry, normalized_branch_id)
    if count >= max_pinned_memories:
        return None, count, "PIN_LIMIT_REACHED"

    now = datetime.now(UTC)
    row = ChatPinnedMemory(
        chat_id=entry.chat_id,
        branch_id=normalized_branch_id,
        memory_id=generate_pinned_memory_id(),
        source_message_id=None,
        content=content,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    entry.active_branch_id = normalized_branch_id
    entry.last_updated = now
    db.flush()
    return _serialize_manual_memory(row), count + 1, None


def update_chat_history_pinned_memory(
    db: Session,
    *,
    entry: ChatHistory,
    branch_id: str,
    memory_id: str,
    content: str,
) -> tuple[dict[str, Any] | None, str | None]:
    """Update a manual memory, or save an edited copy of a pinned message."""
    _ensure_chat_history_store(db, entry)
    normalized_branch_id = branch_id.strip()
    if not _branch_exists(db, entry, normalized_branch_id):
        return None, "BRANCH_NOT_FOUND"

    now = datetime.now(UTC)
    manual_row = (
        db.query(ChatPinnedMemory)
        .filter(
            *_branch_memory_filter(entry, normalized_branch_id),
            ChatPinnedMemory.memory_id == memory_id,
            ChatPinnedMemory.source_message_id.is_(None),
        )
        .first()
    )
    if manual_row is not None:
        manual_row.content = content
        manual_row.updated_at = now
        entry.active_branch_id = normalized_branch_id
        entry.last_updated = now
        db.flush()
        return _serialize_manual_memory(manual_row), None

    message_row = (
        db.query(ChatHistoryMessage)
        .filter(
            *_branch_message_filter(entry, normalized_branch_id),
            ChatHistoryMessage.message_id == memory_id,
            ChatHistoryMessage.role.in_(["user", "assistant"]),
            ChatHistoryMessage.is_pinned.is_(True),
        )
        .order_by(ChatHistoryMessage.created_seq.asc())
        .first()
    )
    if message_row is None:
        return None, "MEMORY_NOT_FOUND"

    override = (
        db.query(ChatPinnedMemory)
        .filter(
            *_branch_memory_filter(entry, normalized_branch_id),
            ChatPinnedMemory.source_message_id == memory_id,
        )
        .first()
    )
    if override is None:
        override = ChatPinnedMemory(
            chat_id=entry.chat_id,
            branch_id=normalized_branch_id,
            memory_id=generate_pinned_memory_id(),
            source_message_id=memory_id,
            content=content,
            created_at=now,
            updated_at=now,
        )
        db.add(override)
    else:
        override.content = content
        override.updated_at = now

    entry.active_branch_id = normalized_branch_id
    entry.last_updated = now
    db.flush()

    serialized = _serialize_stored_message(message_row, entry.user_id)
    if serialized is None:
        return None, "MEMORY_NOT_FOUND"
    return _serialize_pinned_memory_override(serialized, content), None


def delete_chat_history_manual_memory(
    db: Session,
    *,
    entry: ChatHistory,
    branch_id: str,
    memory_id: str,
) -> tuple[bool, int, str | None]:
    _ensure_chat_history_store(db, entry)
    normalized_branch_id = branch_id.strip()
    if not _branch_exists(db, entry, normalized_branch_id):
        return False, 0, "BRANCH_NOT_FOUND"

    manual_row = (
        db.query(ChatPinnedMemory)
        .filter(
            *_branch_memory_filter(entry, normalized_branch_id),
            ChatPinnedMemory.memory_id == memory_id,
            ChatPinnedMemory.source_message_id.is_(None),
        )
        .first()
    )
    if manual_row is None:
        return False, _count_branch_pinned_memories(db, entry, normalized_branch_id), "MEMORY_NOT_FOUND"

    db.delete(manual_row)
    now = datetime.now(UTC)
    entry.active_branch_id = normalized_branch_id
    entry.last_updated = now
    db.flush()
    return True, _count_branch_pinned_memories(db, entry, normalized_branch_id), None


PINNED_MEMORY_PROMPT_HEADER = "[记忆槽]"
PINNED_MEMORY_PROMPT_INSTRUCTION = "以下是用户保存在记忆槽中的内容，请在后续回复中始终参考并遵守："


def build_pinned_memory_prompt_content(memory_contents: list[str]) -> str:
    if not memory_contents:
        return ""
    lines = [PINNED_MEMORY_PROMPT_HEADER, PINNED_MEMORY_PROMPT_INSTRUCTION]
    for content in memory_contents:
        normalized = normalize_pinned_memory_content(content)
        if normalized:
            lines.append(f"- {normalized}")
    if len(lines) == 2:
        return ""
    return "\n".join(lines)


def _fetch_branch_prompt_memories(
    db: Session,
    entry: ChatHistory,
    branch_id: str,
) -> tuple[list[str], set[str]]:
    """Return (prompt contents, pinned transcript message ids) for a branch.

    Pinned transcript messages are read straight from their rows so memories far
    above the recent message window are still available to the prompt. An edited
    memory overrides the original content; manual memories follow in creation
    order.
    """
    pinned_rows = (
        db.query(ChatHistoryMessage)
        .filter(
            *_branch_message_filter(entry, branch_id),
            ChatHistoryMessage.role.in_(["user", "assistant"]),
            ChatHistoryMessage.is_pinned.is_(True),
        )
        .order_by(ChatHistoryMessage.created_seq.asc(), ChatHistoryMessage.id.asc())
        .all()
    )
    overrides = {
        row.source_message_id: row.content
        for row in (
            db.query(ChatPinnedMemory)
            .filter(
                *_branch_memory_filter(entry, branch_id),
                ChatPinnedMemory.source_message_id.isnot(None),
            )
            .all()
        )
    }
    pinned_message_ids: set[str] = set()
    contents: list[str] = []
    for row in pinned_rows:
        message_id = row.message_id or generate_chat_message_id()
        pinned_message_ids.add(message_id)
        contents.append(overrides.get(message_id, row.content))

    manual_rows = (
        db.query(ChatPinnedMemory)
        .filter(
            *_branch_memory_filter(entry, branch_id),
            ChatPinnedMemory.source_message_id.is_(None),
        )
        .order_by(ChatPinnedMemory.created_at.asc(), ChatPinnedMemory.id.asc())
        .all()
    )
    contents.extend(row.content for row in manual_rows)
    return contents, pinned_message_ids


def _attach_pinned_memories_to_system_messages(
    system_messages: list[dict[str, Any]],
    memory_contents: list[str],
) -> list[dict[str, Any]]:
    memory_prompt = build_pinned_memory_prompt_content(memory_contents)
    if not memory_prompt:
        return list(system_messages)

    prompt_messages = [dict(message) for message in system_messages if isinstance(message, dict)]
    for message in prompt_messages:
        if str(message.get("role") or "").strip().lower() == "system":
            existing = message.get("content")
            message["content"] = f"{existing.rstrip()}\n\n{memory_prompt}" if isinstance(existing, str) and existing.strip() else memory_prompt
            return prompt_messages

    prompt_messages.insert(0, {"role": "system", "content": memory_prompt})
    return prompt_messages


def resolve_chat_history_branch_divergent_message_id(
    db: Session,
    entry: ChatHistory,
    branch: ChatHistoryBranch,
) -> str | None:
    """Message that marks where ``branch`` leaves its parent snapshot.

    That is the branch's own message at the parent message's position: a fork
    replaces ``parent_message_id`` with a newly created message, whereas the
    parent keeps the original. Exposed with branch metadata so clients can place
    ancestor branch controls even when the parent's copy sits outside a paged window.
    """
    if not branch.parent_branch_id or not branch.parent_message_id:
        return None
    fork_seq = (
        db.query(ChatHistoryMessage.created_seq)
        .filter(
            ChatHistoryMessage.chat_id == entry.chat_id,
            ChatHistoryMessage.branch_id == branch.parent_branch_id,
            ChatHistoryMessage.message_id == branch.parent_message_id,
        )
        .order_by(ChatHistoryMessage.created_seq.asc())
        .limit(1)
        .first()
    )
    if fork_seq is None:
        return None
    replacement = (
        db.query(ChatHistoryMessage.message_id)
        .filter(
            ChatHistoryMessage.chat_id == entry.chat_id,
            ChatHistoryMessage.branch_id == branch.branch_id,
            ChatHistoryMessage.created_seq == fork_seq[0],
        )
        .order_by(ChatHistoryMessage.id.asc())
        .first()
    )
    message_id = replacement[0] if replacement else None
    return message_id if isinstance(message_id, str) and message_id else None


def _build_chat_history_payload_from_store(
    db: Session,
    entry: ChatHistory,
    *,
    message_limit: int | None = None,
) -> dict[str, Any]:
    """Rebuild the chat payload from the message rows.

    With ``message_limit`` each branch carries only its newest N messages, plus
    what a client needs to keep paging: the branch's full ``message_count``, the
    ``oldest_seq`` it received, whether more rows exist (``has_more``), and all
    pinned messages (which can sit far above the window).
    """
    branches = (
        db.query(ChatHistoryBranch)
        .filter(ChatHistoryBranch.chat_id == entry.chat_id)
        .order_by(ChatHistoryBranch.created_at.asc(), ChatHistoryBranch.id.asc())
        .all()
    )
    if not branches:
        # Rows are the transcript's only store, so a chat without a branch row
        # has no messages.
        return normalize_chat_history_payload([])

    payload_branches: list[dict[str, Any]] = []
    known_branch_ids: set[str] = set()

    for branch in branches:
        branch_messages, message_count, has_more = _fetch_branch_window(
            db,
            entry,
            branch.branch_id,
            message_limit=message_limit,
        )
        serialized_messages = [
            message
            for message in (_serialize_stored_message(item, entry.user_id) for item in branch_messages)
            if message is not None
        ]

        payload_branches.append(
            {
                "branch_id": branch.branch_id,
                "parent_branch_id": branch.parent_branch_id,
                "parent_message_id": branch.parent_message_id,
                "divergent_message_id": resolve_chat_history_branch_divergent_message_id(db, entry, branch),
                "label": branch.label or "Branch",
                "created_at": branch.created_at.isoformat() if branch.created_at else None,
                "last_updated": branch.last_updated.isoformat() if branch.last_updated else None,
                "message_count": message_count,
                "oldest_seq": branch_messages[0].created_seq if branch_messages else None,
                "has_more": has_more,
                "pinned_messages": _fetch_branch_pinned_messages(db, entry, branch.branch_id),
                "manual_memories": _fetch_branch_manual_memories(db, entry, branch.branch_id),
                "messages": serialized_messages,
            }
        )
        known_branch_ids.add(branch.branch_id)

    active_branch_id = entry.active_branch_id if isinstance(entry.active_branch_id, str) else None
    if not active_branch_id or active_branch_id not in known_branch_ids:
        active_branch_id = payload_branches[0]["branch_id"]

    return {
        "version": CHAT_HISTORY_VERSION,
        "active_branch_id": active_branch_id,
        "branches": payload_branches,
    }


def fetch_chat_history_branch_context(
    db: Session,
    entry: ChatHistory,
    branch_id: str,
    *,
    message_window: int = HISTORY_CONTEXT_MESSAGE_WINDOW,
    stop_at_message_id: str | None = None,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]], int, str | None]:
    """The newest slice of one branch, cut at ``stop_at_message_id`` if given.

    A stored transcript can hold tens of thousands of messages, and a chat request
    only needs a recent tail of it. Reading (and then sending) the whole branch
    costs real money per turn, so this reads just the newest ``message_window``
    rows. Deciding which of those fit the token budget is left to
    :func:`select_recent_messages`, whose caller also knows the system prompt.

    ``stop_at_message_id`` drops that message and everything after it, which is how
    resend/edit reads the branch it is about to fork from.

    Returns ``(branch, messages, omitted_count, target_role)``. ``branch`` is None
    when the branch does not exist, ``messages`` are chronological,
    ``omitted_count`` is how many of the branch's messages are not in them, and
    ``target_role`` is the role of ``stop_at_message_id`` — None when no stop was
    requested or that message is not in this branch.
    """
    _ensure_chat_history_store(db, entry)
    branch = (
        db.query(ChatHistoryBranch)
        .filter(
            ChatHistoryBranch.chat_id == entry.chat_id,
            ChatHistoryBranch.branch_id == branch_id,
        )
        .first()
    )
    if branch is None:
        return None, [], 0, None

    branch_metadata = {
        "branch_id": branch.branch_id,
        "parent_branch_id": branch.parent_branch_id,
        "parent_message_id": branch.parent_message_id,
        "label": branch.label or "Branch",
        "created_at": branch.created_at.isoformat() if branch.created_at else None,
        "last_updated": branch.last_updated.isoformat() if branch.last_updated else None,
    }

    stop_seq = None
    target_role = None
    if stop_at_message_id:
        target = (
            db.query(ChatHistoryMessage.created_seq, ChatHistoryMessage.role)
            .filter(
                *_branch_message_filter(entry, branch_id),
                ChatHistoryMessage.message_id == stop_at_message_id,
            )
            .order_by(ChatHistoryMessage.created_seq.asc())
            .first()
        )
        if target is None:
            return branch_metadata, [], 0, None
        stop_seq = target.created_seq
        target_role = target.role

    rows, _, _ = _fetch_branch_window(
        db,
        entry,
        branch_id,
        message_limit=max(1, int(message_window)),
        before_seq=stop_seq,
    )
    omitted_count = max(
        0,
        _count_branch_messages(db, entry, branch_id, before_seq=stop_seq) - len(rows),
    )
    messages = [
        message
        for message in (_serialize_stored_message(row, entry.user_id) for row in rows)
        if message is not None
    ]
    return branch_metadata, messages, omitted_count, target_role


class ChatTurnContextError(Exception):
    """A turn whose stored branch no longer matches what the client sent."""

    def __init__(self, code: str, message: str, *, status_code: int = 409) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def _chat_message_id_exists(db: Session, entry: ChatHistory, message_id: str) -> bool:
    """Whether ``message_id`` is already stored anywhere in this chat.

    Branch-scoped lookups cannot answer this for a fork, because the forked turn
    lands in a branch that does not exist yet.
    """
    _ensure_chat_history_store(db, entry)
    return (
        db.query(ChatHistoryMessage.id)
        .filter(
            ChatHistoryMessage.chat_id == entry.chat_id,
            ChatHistoryMessage.message_id == message_id,
        )
        .first()
        is not None
    )


def _require_user_message(message: Any) -> dict[str, Any]:
    if (
        not isinstance(message, dict)
        or message.get("role") != "user"
        or not isinstance(message.get("message_id"), str)
        or not message["message_id"].strip()
        or not isinstance(message.get("content"), str)
        or (
            not message["content"].strip()
            and not _normalize_image_ids(message.get("images"))
        )
    ):
        raise ChatTurnContextError(
            "INVALID_CHAT_TURN",
            "无法识别新消息，请重新加载对话后重试。",
            status_code=400,
        )
    return message


def build_chat_turn_context(
    db: Session,
    entry: ChatHistory,
    *,
    branch_id: str | None,
    system_messages: list[dict[str, Any]],
    token_budget: int = HISTORY_TOKEN_BUDGET,
    image_tokens_per_image: int = 0,
    message_window: int = HISTORY_CONTEXT_MESSAGE_WINDOW,
    turn_message: dict[str, Any] | None = None,
    fork_from_message_id: str | None = None,
    fork_message: dict[str, Any] | None = None,
    client_messages: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build one turn's prompt and persistence payload for every chat entrance.

    ``POST /api/chat`` is reached from four places — first send, resend,
    regenerate and edit/fork — and they must not diverge. Resend and edit differ
    from a plain send in exactly one input: they read the branch *before* the
    message being replaced instead of the whole branch. Everything downstream is
    shared, including the window, :func:`select_recent_messages` (the newest whole
    turns that fit ``token_budget``) and the guards.

    Returns ``branch_id``, ``messages`` (the prompt: system messages, then the
    trimmed conversation), ``full_messages`` (the messages this turn adds to the
    branch) and ``omitted_count`` (stored messages the prompt does not contain).
    """
    resolved_branch_id = (
        branch_id.strip() if isinstance(branch_id, str) and branch_id.strip() else None
    ) or entry.active_branch_id or DEFAULT_BRANCH_ID
    pending = fork_message if fork_from_message_id else turn_message

    if fork_from_message_id or isinstance(pending, dict):
        # Send, resend, regenerate and edit share this whole block. Resend/edit
        # differ in exactly one input — they read the prefix before the message
        # they replace instead of the whole branch — so the window, the trim, the
        # counts and the guards below all apply to them unchanged.
        branch, stored_messages, omitted_count, target_role = (
            fetch_chat_history_branch_context(
                db,
                entry,
                resolved_branch_id,
                message_window=message_window,
                stop_at_message_id=fork_from_message_id,
            )
        )
        if branch is None:
            raise ChatTurnContextError(
                "CHAT_BRANCH_NOT_FOUND", "对话分支已更新，请重新加载后重试。"
            )
        if fork_from_message_id and target_role != "user":
            raise ChatTurnContextError(
                "FORK_MESSAGE_NOT_FOUND", "无法找到要创建分支的消息，请重新加载对话。"
            )
        pending = _require_user_message(pending)
        if _chat_message_id_exists(db, entry, pending["message_id"]):
            raise ChatTurnContextError(
                "INVALID_CHAT_TURN", "新消息已存在，请重新加载对话后重试。"
            )
        # An imported chat stores its system prompt as the branch's first row.
        # The request's system messages are authoritative, so the stored copy is
        # dropped here instead of reaching the prompt as a second one.
        stored_messages = [
            message
            for message in stored_messages
            if isinstance(message, dict) and message.get("role") != "system"
        ]
        stored_messages.append(pending)
        full_messages = [pending]
    else:
        # Legacy clients send the whole transcript instead of one ``turn_message``,
        # so this path diffs their full list against the stored ids and rewrites
        # the branch. Truncating the stored side would make older messages look
        # new and re-append them, so it stays a full read; the current client
        # never reaches it.
        serialized_entry = serialize_chat_history_entry(entry)
        history_payload = normalize_chat_history_payload(
            {
                "active_branch_id": serialized_entry.get("active_branch_id"),
                "branches": serialized_entry.get("branches") or [],
            }
        )
        source_branch = next(
            (
                branch
                for branch in history_payload["branches"]
                if branch.get("branch_id") == resolved_branch_id
            ),
            None,
        )
        if source_branch is None:
            raise ChatTurnContextError(
                "CHAT_BRANCH_NOT_FOUND", "对话分支已更新，请重新加载后重试。"
            )
        stored_messages = [
            message
            for message in source_branch.get("messages") or []
            if isinstance(message, dict) and message.get("role") != "system"
        ]
        stored_message_ids = {
            message.get("message_id")
            for message in stored_messages
            if isinstance(message.get("message_id"), str)
        }
        client_list = [item for item in client_messages or [] if isinstance(item, dict)]
        new_user_messages = [
            message
            for message in client_list
            if message.get("role") == "user"
            and message.get("message_id") not in stored_message_ids
        ]
        if not new_user_messages or new_user_messages[-1] is not client_list[-1]:
            raise ChatTurnContextError(
                "INVALID_CHAT_TURN",
                "无法识别新消息，请重新加载对话后重试。",
                status_code=400,
            )
        stored_messages = [*stored_messages, *new_user_messages]
        full_messages = [*system_messages, *stored_messages]
        omitted_count = 0

    # Pinned memories travel in the system prompt rather than as conversation
    # turns: a pin may be older than the recent window, while edited pins keep
    # their memory-only text and never rewrite the transcript bubble.
    memory_contents, pinned_message_ids = _fetch_branch_prompt_memories(
        db, entry, resolved_branch_id
    )
    if pinned_message_ids:
        stored_ids = {
            message.get("message_id")
            for message in stored_messages
            if isinstance(message.get("message_id"), str)
        }
        pinned_outside_window = len(pinned_message_ids - stored_ids)
        stored_messages = [
            message
            for message in stored_messages
            if message.get("message_id") not in pinned_message_ids
        ]
        omitted_count = max(0, omitted_count - pinned_outside_window)
    prompt_system_messages = _attach_pinned_memories_to_system_messages(
        system_messages, memory_contents
    )

    # The one selection every entrance shares.
    selected, trimmed_count = select_recent_messages(
        [*prompt_system_messages, *stored_messages],
        token_budget=token_budget,
        image_tokens_per_image=image_tokens_per_image,
    )
    if not selected:
        raise ChatTurnContextError(
            "INVALID_CHAT_TURN",
            "无法识别新消息，请重新加载对话后重试。",
            status_code=400,
        )

    return {
        "branch_id": resolved_branch_id,
        "messages": selected,
        "full_messages": full_messages,
        "omitted_count": omitted_count + trimmed_count,
    }


def append_chat_history_turn_to_store(
    db: Session,
    *,
    entry: ChatHistory,
    branch_id: str,
    user_message: dict[str, Any],
    assistant_message: dict[str, Any],
    base_message_count: int | None,
) -> tuple[dict[str, Any] | None, bool]:
    """Append one turn while checking the client's branch version under lock."""
    _ensure_chat_history_store(db, entry)
    branch = (
        db.query(ChatHistoryBranch)
        .filter(
            ChatHistoryBranch.chat_id == entry.chat_id,
            ChatHistoryBranch.branch_id == branch_id,
        )
        .with_for_update()
        .first()
    )
    if branch is None:
        return None, False

    count, max_seq = (
        db.query(
            func.count(ChatHistoryMessage.id),
            func.max(ChatHistoryMessage.created_seq),
        )
        .filter(
            ChatHistoryMessage.chat_id == entry.chat_id,
            ChatHistoryMessage.branch_id == branch_id,
        )
        .one()
    )
    if base_message_count is not None and count > base_message_count:
        return {
            "branch_id": branch.branch_id,
            "parent_branch_id": branch.parent_branch_id,
            "parent_message_id": branch.parent_message_id,
            "divergent_message_id": resolve_chat_history_branch_divergent_message_id(db, entry, branch),
            "label": branch.label,
            "created_at": branch.created_at.isoformat() if branch.created_at else None,
            "last_updated": branch.last_updated.isoformat() if branch.last_updated else None,
            "message_count": int(count),
        }, False

    message_id = user_message.get("message_id")
    if not isinstance(message_id, str) or not message_id.strip():
        return None, False
    already_stored = (
        db.query(ChatHistoryMessage.id)
        .filter(
            ChatHistoryMessage.chat_id == entry.chat_id,
            ChatHistoryMessage.branch_id == branch_id,
            ChatHistoryMessage.message_id == message_id,
        )
        .first()
    )
    if already_stored:
        return None, False

    now = datetime.now(UTC)
    next_seq = int(max_seq) + 1 if max_seq is not None else 0
    normalized_messages = []
    for message in (user_message, assistant_message):
        role = str(message.get("role") or "").strip().lower()
        if role not in {"user", "assistant"} or not isinstance(message.get("content"), str):
            return None, False
        normalized_messages.append((message, role))

    for message, role in normalized_messages:
        db.add(
            ChatHistoryMessage(
                chat_id=entry.chat_id,
                branch_id=branch_id,
                message_id=message.get("message_id") if isinstance(message.get("message_id"), str) else None,
                role=role,
                content=message["content"],
                images=_normalize_image_ids(message.get("images")),
                usage=message.get("usage") if isinstance(message.get("usage"), dict) else None,
                is_pinned=bool(message.get("is_pinned")),
                created_seq=next_seq,
                created_at=now,
            )
        )
        next_seq += 1

    branch.last_updated = now
    entry.active_branch_id = branch_id
    entry.last_updated = now
    db.flush()
    return {
        "branch_id": branch.branch_id,
        "parent_branch_id": branch.parent_branch_id,
        "parent_message_id": branch.parent_message_id,
        "divergent_message_id": resolve_chat_history_branch_divergent_message_id(db, entry, branch),
        "label": branch.label,
        "created_at": branch.created_at.isoformat() if branch.created_at else None,
        "last_updated": branch.last_updated.isoformat() if branch.last_updated else None,
        "message_count": int(count) + len(normalized_messages),
    }, True


def _sync_chat_history_store(
    db: Session,
    entry: ChatHistory,
    payload: dict[str, Any],
    *,
    payload_is_normalized: bool = False,
) -> None:
    """Append any messages the store does not have yet.

    ``payload_is_normalized`` skips the two normalization passes when the caller
    already holds a :func:`normalize_chat_history_payload` result, which keeps a
    large import from rewriting every message three times.
    """
    normalized_payload = payload if payload_is_normalized else normalize_chat_history_payload(payload)
    branch_ids = [b["branch_id"] for b in normalized_payload["branches"]]

    existing_branches = (
        db.query(ChatHistoryBranch)
        .filter(ChatHistoryBranch.chat_id == entry.chat_id)
        .all()
    )
    existing_by_id = {b.branch_id: b for b in existing_branches}

    # Message ids this chat already stores, so a payload that carries an existing
    # message into a new branch (a fork duplicates every message of its source
    # branch) keeps the time that message was actually written instead of looking
    # freshly sent. A copy of an untrusted row inherits that untrustworthiness
    # along with the timestamp.
    stored_message_times = {
        message_id: created_at
        for message_id, created_at in (
            db.query(ChatHistoryMessage.message_id, ChatHistoryMessage.created_at)
            .filter(
                ChatHistoryMessage.chat_id == entry.chat_id,
                ChatHistoryMessage.message_id.isnot(None),
            )
            .all()
        )
    }

    for branch in normalized_payload["branches"]:
        branch_id = branch["branch_id"]
        target = existing_by_id.get(branch_id)
        now = datetime.now(UTC)
        if target is None:
            target = ChatHistoryBranch(
                chat_id=entry.chat_id,
                branch_id=branch_id,
                parent_branch_id=branch.get("parent_branch_id"),
                parent_message_id=branch.get("parent_message_id"),
                label=branch.get("label") or "Branch",
                created_at=now,
                last_updated=now,
            )
            db.add(target)
            db.flush()
            existing_by_id[branch_id] = target
            parent_branch_id = branch.get("parent_branch_id")
            if isinstance(parent_branch_id, str) and parent_branch_id and parent_branch_id != branch_id:
                # A forked branch inherits the pinned memories visible at the
                # fork point; later edits on either branch stay independent.
                parent_memories = (
                    db.query(ChatPinnedMemory)
                    .filter(
                        ChatPinnedMemory.chat_id == entry.chat_id,
                        ChatPinnedMemory.branch_id == parent_branch_id,
                    )
                    .order_by(ChatPinnedMemory.id.asc())
                    .all()
                )
                for memory in parent_memories:
                    db.add(
                        ChatPinnedMemory(
                            chat_id=entry.chat_id,
                            branch_id=branch_id,
                            memory_id=memory.memory_id,
                            source_message_id=memory.source_message_id,
                            content=memory.content,
                            created_at=memory.created_at,
                            updated_at=now,
                        )
                    )
        else:
            target.parent_branch_id = branch.get("parent_branch_id")
            target.parent_message_id = branch.get("parent_message_id")
            target.label = branch.get("label") or target.label or "Branch"
            target.last_updated = now

        incoming_messages = (
            branch.get("messages") if payload_is_normalized else _normalize_messages(branch.get("messages"))
        )
        existing_messages = (
            db.query(ChatHistoryMessage)
            .filter(
                ChatHistoryMessage.chat_id == entry.chat_id,
                ChatHistoryMessage.branch_id == branch_id,
            )
            .order_by(ChatHistoryMessage.created_seq.asc(), ChatHistoryMessage.id.asc())
            .all()
        )

        can_append = True
        prefix_len = min(len(existing_messages), len(incoming_messages))
        for index in range(prefix_len):
            stored = existing_messages[index]
            incoming = incoming_messages[index]

            incoming_role = str(incoming.get("role") or "").strip().lower()
            stored_role = str(stored.role or "").strip().lower()

            # System messages (the instruction prompt) are ephemeral and
            # legitimately mutable across turns — the frontend rebuilds the
            # instruction prompt from current character data. Their divergence is
            # NOT evidence of a stale/concurrent turn, so they must not break the
            # append-only prefix check. The instruction prompt stored at idx 0 is
            # never read back by the client anyway.
            if stored_role == "system" or incoming_role == "system":
                continue

            incoming_usage = incoming.get("usage") if isinstance(incoming.get("usage"), dict) else None
            incoming_message_id = incoming.get("message_id") if isinstance(incoming.get("message_id"), str) else None
            incoming_is_pinned = bool(incoming.get("is_pinned")) if incoming_role in {"user", "assistant"} else False

            if (
                stored.role != incoming_role
                or stored.content != (incoming.get("content") or "")
                or (stored.message_id or None) != incoming_message_id
                or bool(stored.is_pinned) != incoming_is_pinned
                or (stored.usage or None) != incoming_usage
            ):
                logger.warning(
                    f"🚫 can_append broke | chat={entry.chat_id} branch={branch_id} idx={index} | stored_id={stored.message_id!r} incoming_id={incoming_message_id!r} | stored_content={stored.content[:30]!r} incoming_content={(incoming.get('content') or '')[:30]!r}"
                )
                can_append = False
                break

        # Append-only contract: never rewrite old rows when the incoming payload diverges.
        if not can_append:
            continue

        insert_time = datetime.now(UTC)
        new_rows: list[dict[str, Any]] = []
        for index in range(len(existing_messages), len(incoming_messages)):
            message = incoming_messages[index]
            role = str(message.get("role") or "assistant").strip().lower()
            message_id = message.get("message_id") if isinstance(message.get("message_id"), str) else None
            new_rows.append(
                {
                    "chat_id": entry.chat_id,
                    "branch_id": branch_id,
                    "message_id": message_id,
                    "role": role,
                    "content": message.get("content") or "",
                    "images": _normalize_image_ids(message.get("images")),
                    "usage": message.get("usage") if isinstance(message.get("usage"), dict) else None,
                    "is_pinned": bool(message.get("is_pinned")) if role in {"user", "assistant"} else False,
                    "created_seq": index,
                    "created_at": stored_message_times.get(message_id) or insert_time,
                }
            )

        for start in range(0, len(new_rows), MESSAGE_INSERT_CHUNK_SIZE):
            db.execute(
                insert(ChatHistoryMessage),
                new_rows[start:start + MESSAGE_INSERT_CHUNK_SIZE],
            )

    active_branch_id = normalized_payload.get("active_branch_id")
    if not isinstance(active_branch_id, str) or active_branch_id not in branch_ids:
        active_branch_id = branch_ids[0] if branch_ids else DEFAULT_BRANCH_ID
    entry.active_branch_id = active_branch_id


def _ensure_chat_history_store(db: Session, entry: ChatHistory) -> None:
    """Make sure `entry` has the branch row its messages hang off.

    Message rows are the transcript's only store, so a chat without a branch row
    is simply a chat with no messages yet.
    """
    branch_exists = (
        db.query(ChatHistoryBranch.id)
        .filter(ChatHistoryBranch.chat_id == entry.chat_id)
        .first()
    )
    if not branch_exists:
        now = datetime.now(UTC)
        db.add(
            ChatHistoryBranch(
                chat_id=entry.chat_id,
                branch_id=DEFAULT_BRANCH_ID,
                label="Main",
                created_at=now,
                last_updated=now,
            )
        )
        db.flush()

    if not isinstance(entry.active_branch_id, str) or not entry.active_branch_id.strip():
        # Only the branch id is needed here; reading the transcript to find it
        # would defeat the point of normalizing it into rows.
        entry.active_branch_id = resolve_chat_history_active_branch_id(db, entry)
        db.flush()


def resolve_chat_history_active_branch_id(db: Session, entry: ChatHistory) -> str:
    """The chat's active branch id, without reading any message rows."""
    if isinstance(entry.active_branch_id, str) and entry.active_branch_id.strip():
        return entry.active_branch_id
    branch_ids = [
        row.branch_id
        for row in db.query(ChatHistoryBranch.branch_id)
        .filter(ChatHistoryBranch.chat_id == entry.chat_id)
        .order_by(ChatHistoryBranch.created_at.asc(), ChatHistoryBranch.id.asc())
        .all()
    ]
    return branch_ids[0] if branch_ids else DEFAULT_BRANCH_ID


def fetch_chat_history_branch_page(
    db: Session,
    entry: ChatHistory,
    branch_id: str,
    *,
    limit: int = CHAT_OPEN_MESSAGE_LIMIT,
    before_seq: int | None = None,
) -> Optional[dict[str, Any]]:
    """One page of a branch's transcript, for the client's scrollback.

    Pages are anchored on ``created_seq`` rather than on an offset: ``before_seq``
    is the seq of the oldest message the client already holds, and the returned
    page ends just below it, so pages stay contiguous while new turns are being
    appended to the other end.
    """
    _ensure_chat_history_store(db, entry)
    branch = (
        db.query(ChatHistoryBranch)
        .filter(
            ChatHistoryBranch.chat_id == entry.chat_id,
            ChatHistoryBranch.branch_id == branch_id,
        )
        .first()
    )
    if branch is None:
        return None

    page_size = max(1, min(int(limit), CHAT_OPEN_MESSAGE_LIMIT_MAX))
    rows, message_count, has_more = _fetch_branch_window(
        db,
        entry,
        branch_id,
        message_limit=page_size,
        before_seq=before_seq,
    )
    return {
        "chat_id": entry.chat_id,
        "branch_id": branch.branch_id,
        "message_count": message_count,
        "oldest_seq": rows[0].created_seq if rows else None,
        "has_more": has_more,
        "pinned_messages": _fetch_branch_pinned_messages(db, entry, branch_id),
        "manual_memories": _fetch_branch_manual_memories(db, entry, branch_id),
        "messages": [
            message
            for message in (_serialize_stored_message(row, entry.user_id) for row in rows)
            if message is not None
        ],
    }


def serialize_chat_history_entry(entry: ChatHistory, *, message_limit: int | None = None) -> dict:
    """Convert a ChatHistory ORM object into a JSON-friendly dict.

    ``message_limit`` ships only the newest N messages per branch (plus each
    branch's full ``message_count``, the ``oldest_seq`` the client received,
    whether older rows exist, and every pinned message). Without it the whole
    transcript is serialized, which is only right for callers that need all of it
    — see ``fetch_chat_history_branch_page`` for reading older pages.
    """
    db = object_session(entry)
    if db is not None:
        _ensure_chat_history_store(db, entry)
        payload = _build_chat_history_payload_from_store(db, entry, message_limit=message_limit)
    else:
        # A detached entry cannot read its message rows, and the transcript is
        # not stored on the entry itself, so there is nothing to serialize.
        payload = normalize_chat_history_payload([])
    active_branch = get_chat_history_branch(payload)
    return {
        "chat_id": entry.chat_id,
        "character_id": entry.character_id,
        "character_name": entry.character_name,
        "character_picture": entry.character_picture,
        "scene_id": entry.scene_id,
        "scene_name": entry.scene_name,
        "scene_picture": entry.scene_picture,
        "persona_id": entry.persona_id,
        "title": entry.title,
        "messages": active_branch.get("messages") or [],
        "branches": payload["branches"],
        "active_branch_id": payload["active_branch_id"],
        "message_store_version": payload["version"],
        # Same threshold the prompt's time marker uses, so the conversation breaks
        # the client draws match the gaps the model is told about; sent to the
        # client instead of being duplicated there.
        "timestamp_gap_seconds": MIN_GAP_SECONDS,
        "is_pinned": bool(getattr(entry, "is_pinned", False)),
        "hidden_from_recent": bool(getattr(entry, "hidden_from_recent", False)),
        "last_updated": entry.last_updated.isoformat() if entry.last_updated else None,
        "created_at": entry.created_at.isoformat() if entry.created_at else None,
    }


def serialize_chat_history_metadata(
    entry: ChatHistory,
    *,
    character_exists: bool | None = None,
    character_moderation_status: str | None = None,
) -> dict:
    character_deleted = (
        bool(entry.character_name)
        if entry.character_id is None
        else character_exists is False
    )
    return {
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
        "is_pinned": bool(getattr(entry, "is_pinned", False)),
        "hidden_from_recent": bool(getattr(entry, "hidden_from_recent", False)),
        "last_updated": entry.last_updated.isoformat() if entry.last_updated else None,
        "created_at": entry.created_at.isoformat() if entry.created_at else None,
        "character_deleted": character_deleted,
        "character_moderation_status": (
            character_moderation_status if not character_deleted else None
        ),
    }


def _chat_history_metadata_load_options():
    return load_only(
        ChatHistory.id,
        ChatHistory.chat_id,
        ChatHistory.character_id,
        ChatHistory.character_name,
        ChatHistory.character_picture,
        ChatHistory.scene_id,
        ChatHistory.scene_name,
        ChatHistory.scene_picture,
        ChatHistory.persona_id,
        ChatHistory.title,
        ChatHistory.active_branch_id,
        ChatHistory.is_pinned,
        ChatHistory.hidden_from_recent,
        ChatHistory.last_updated,
        ChatHistory.created_at,
    )


def fetch_user_chat_history_metadata(db: Session, user_id: str) -> List[dict]:
    """Return lightweight metadata for every chat without loading message data."""
    rows = (
        db.query(ChatHistory, Character.id, Character.moderation_status)
        .options(_chat_history_metadata_load_options())
        .outerjoin(Character, Character.id == ChatHistory.character_id)
        .filter(ChatHistory.user_id == user_id)
        .order_by(ChatHistory.last_updated.desc(), ChatHistory.id.desc())
        .all()
    )
    return [
        serialize_chat_history_metadata(
            entry,
            character_exists=character_id is not None,
            character_moderation_status=moderation_status,
        )
        for entry, character_id, moderation_status in rows
    ]


def fetch_user_chat_history_paginated(db: Session, user_id: str, page: int = 1, page_size: int = 20) -> dict:
    """Return chat metadata (including hidden chats) for the profile history tab."""
    offset = (page - 1) * page_size
    query = (
        db.query(ChatHistory)
        .options(_chat_history_metadata_load_options())
        .filter(ChatHistory.user_id == user_id)
        .order_by(ChatHistory.last_updated.desc(), ChatHistory.id.desc())
    )
    total = query.count()
    entries = query.offset(offset).limit(page_size).all()
    return {
        "items": [serialize_chat_history_metadata(entry) for entry in entries],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


def fetch_user_chat_history_grouped(db: Session, user_id: str, page: int = 1, page_size: int = 20) -> dict:
    """Return one entry per chat group for the profile history tab.

    A group is the entity the chat was *entered* through, mirroring the two
    entry modes of the chat page:

    * ``group_type == "scene"`` — every chat that used a scene, grouped by
      ``scene_id`` regardless of character. Opening one enters scene mode:
      the scene is kept and a (possibly different) character is chosen.
    * ``group_type == "character"`` — chats with no scene, grouped by
      ``character_id``. Opening one enters character mode: the character is
      kept, the scene can change.

    Deleted characters (``character_id`` NULLed by ON DELETE SET NULL) are
    grouped by the cached ``character_name``. A deleted scene loses its
    ``scene_id`` the same way, so its chats fall back into character groups —
    a scene that no longer exists cannot be entered in scene mode anyway.
    """
    from sqlalchemy.orm import aliased

    CharAlias = aliased(Character)
    items: list[dict] = []

    # ── Part 1: scene groups (scene_id still set) ──────────────────────────────
    # Window functions pick exactly one representative row per group (the most
    # recently updated) while counting the whole partition in the same pass.
    scene_ranked = (
        db.query(
            ChatHistory.id.label("id"),
            func.count().over(partition_by=ChatHistory.scene_id).label("chat_count"),
            func.row_number().over(
                partition_by=ChatHistory.scene_id,
                order_by=(ChatHistory.last_updated.desc(), ChatHistory.id.desc()),
            ).label("rn"),
        )
        .filter(ChatHistory.user_id == user_id, ChatHistory.scene_id.isnot(None))
        .subquery()
    )

    scene_rows = (
        db.query(ChatHistory, scene_ranked.c.chat_count)
        .join(scene_ranked, ChatHistory.id == scene_ranked.c.id)
        .filter(scene_ranked.c.rn == 1)
        .all()
    )

    for entry, chat_count in scene_rows:
        items.append({
            "group_type": "scene",
            "chat_id": entry.chat_id,
            "character_id": entry.character_id,
            "character_name": entry.character_name,
            "character_picture": entry.character_picture,
            "scene_id": entry.scene_id,
            "scene_name": entry.scene_name,
            "scene_picture": entry.scene_picture,
            "hidden_from_recent": bool(getattr(entry, "hidden_from_recent", False)),
            "last_updated": entry.last_updated.isoformat() if entry.last_updated else None,
            "chat_count": chat_count,
            "character_deleted": False,
            "character_moderation_status": None,
        })

    # ── Part 2: character groups (no scene, character still exists) ─────────────
    char_ranked = (
        db.query(
            ChatHistory.id.label("id"),
            func.count().over(partition_by=ChatHistory.character_id).label("chat_count"),
            func.row_number().over(
                partition_by=ChatHistory.character_id,
                order_by=(ChatHistory.last_updated.desc(), ChatHistory.id.desc()),
            ).label("rn"),
        )
        .filter(
            ChatHistory.user_id == user_id,
            ChatHistory.scene_id.is_(None),
            ChatHistory.character_id.isnot(None),
        )
        .subquery()
    )

    active_rows = (
        db.query(
            ChatHistory,
            char_ranked.c.chat_count,
            CharAlias.id.label("char_exists"),
            CharAlias.moderation_status.label("char_mod_status"),
        )
        .join(char_ranked, ChatHistory.id == char_ranked.c.id)
        .filter(char_ranked.c.rn == 1)
        .outerjoin(CharAlias, CharAlias.id == ChatHistory.character_id)
        .all()
    )

    for entry, chat_count, char_exists, char_mod_status in active_rows:
        items.append({
            "group_type": "character",
            "chat_id": entry.chat_id,
            "character_id": entry.character_id,
            "character_name": entry.character_name,
            "character_picture": entry.character_picture,
            "scene_id": entry.scene_id,
            "scene_name": entry.scene_name,
            "scene_picture": entry.scene_picture,
            "hidden_from_recent": bool(getattr(entry, "hidden_from_recent", False)),
            "last_updated": entry.last_updated.isoformat() if entry.last_updated else None,
            "chat_count": chat_count,
            "character_deleted": char_exists is None,
            "character_moderation_status": char_mod_status if char_exists is not None else None,
        })

    # ── Part 3: deleted characters (character_id NULLed, no scene) ─────────────
    # Group by character_name since the ID is gone.
    del_ranked = (
        db.query(
            ChatHistory.id.label("id"),
            func.count().over(
                partition_by=(ChatHistory.character_name, ChatHistory.character_picture)
            ).label("chat_count"),
            func.row_number().over(
                partition_by=(ChatHistory.character_name, ChatHistory.character_picture),
                order_by=(ChatHistory.last_updated.desc(), ChatHistory.id.desc()),
            ).label("rn"),
        )
        .filter(
            ChatHistory.user_id == user_id,
            ChatHistory.scene_id.is_(None),
            ChatHistory.character_id.is_(None),
            ChatHistory.character_name.isnot(None),
        )
        .subquery()
    )

    deleted_rows = (
        db.query(ChatHistory, del_ranked.c.chat_count)
        .join(del_ranked, ChatHistory.id == del_ranked.c.id)
        .filter(del_ranked.c.rn == 1)
        .all()
    )

    for entry, chat_count in deleted_rows:
        items.append({
            "group_type": "character",
            "chat_id": entry.chat_id,
            "character_id": None,
            "character_name": entry.character_name,
            "character_picture": entry.character_picture,
            "scene_id": entry.scene_id,
            "scene_name": entry.scene_name,
            "scene_picture": entry.scene_picture,
            "hidden_from_recent": bool(getattr(entry, "hidden_from_recent", False)),
            "last_updated": entry.last_updated.isoformat() if entry.last_updated else None,
            "chat_count": chat_count,
            "character_deleted": True,
            "character_moderation_status": None,
        })

    # ── Sort combined list and paginate in Python ───────────────────────────────
    items.sort(key=lambda x: x["last_updated"] or "", reverse=True)
    total_rows = len(items)
    start = (page - 1) * page_size
    paged = items[start: start + page_size]

    return {"items": paged, "total": total_rows, "page": page, "page_size": page_size}


def delete_user_chat_history_by_character(
    db: Session,
    user_id: str,
    character_id: str | None,
    character_name: str | None = None,
) -> int:
    """Delete all *scene-less* chat history entries for a user+character.

    Scene chats belong to their scene group, so they are deliberately left
    alone here — use delete_user_chat_history_by_scene for those. When
    character_id is None (deleted character whose FK was set to NULL), falls
    back to matching by character_name. Returns the number of rows deleted.
    """
    if character_id is not None:
        q = db.query(ChatHistory).filter(
            ChatHistory.user_id == user_id,
            ChatHistory.character_id == character_id,
            ChatHistory.scene_id.is_(None),
        )
    elif character_name:
        q = db.query(ChatHistory).filter(
            ChatHistory.user_id == user_id,
            ChatHistory.character_id.is_(None),
            ChatHistory.character_name == character_name,
            ChatHistory.scene_id.is_(None),
        )
    else:
        return 0
    deleted = q.delete(synchronize_session=False)
    db.commit()
    return deleted


def delete_user_chat_history_by_scene(db: Session, user_id: str, scene_id: int | None) -> int:
    """Delete all chat history entries for a user+scene, whatever character they used.

    Mirror of delete_user_chat_history_by_character for scene groups. Returns
    the number of rows deleted.
    """
    if scene_id is None:
        return 0
    deleted = (
        db.query(ChatHistory)
        .filter(
            ChatHistory.user_id == user_id,
            ChatHistory.scene_id == scene_id,
        )
        .delete(synchronize_session=False)
    )
    db.commit()
    return deleted


def delete_unavailable_chat_history(db: Session, user_id: str) -> int:
    """Delete *scene-less* chat history entries for unavailable characters.

    Covers two cases:
    1. Deleted characters — character_id was set to NULL by ON DELETE SET NULL cascade.
    2. Moderated characters — character still exists but has been restricted or taken down.

    Scene chats are skipped: the scene itself may still be usable, and those
    rows belong to a scene group the user can keep with another character.
    Returns total rows deleted.
    """
    # Case 1: deleted characters (character_id NULLed, name cached)
    deleted = (
        db.query(ChatHistory)
        .filter(
            ChatHistory.user_id == user_id,
            ChatHistory.scene_id.is_(None),
            ChatHistory.character_id.is_(None),
            ChatHistory.character_name.isnot(None),
        )
        .delete(synchronize_session=False)
    )

    # Case 2: moderated characters still in the Character table
    moderated_ids = (
        db.query(Character.id)
        .filter(Character.moderation_status.in_(['restricted', 'takedown']))
        .subquery()
    )
    deleted += (
        db.query(ChatHistory)
        .filter(
            ChatHistory.user_id == user_id,
            ChatHistory.scene_id.is_(None),
            ChatHistory.character_id.in_(moderated_ids),
        )
        .delete(synchronize_session=False)
    )

    db.commit()
    return deleted


def fetch_chat_history_entry(db: Session, user_id: str, chat_id: str) -> Optional[ChatHistory]:
    return (
        db.query(ChatHistory)
        .filter(ChatHistory.user_id == user_id, ChatHistory.chat_id == chat_id)
        .first()
    )


def chat_history_group_filters(user_id: str, entry: ChatHistory) -> list:
    """Return filter conditions selecting every row in ``entry``'s group.

    A group mirrors how a chat is entered, the same rule the profile history tab
    and the sidebar recents use:

    * a chat with a scene belongs to its **scene** group, whichever character
      it was used with;
    * a chat without a scene belongs to its **character** group;
    * a deleted character (``character_id`` NULLed by ON DELETE SET NULL) falls
      back to the cached ``character_name``.
    """
    if entry.scene_id is not None:
        return [ChatHistory.user_id == user_id, ChatHistory.scene_id == entry.scene_id]
    if entry.character_id is not None:
        return [
            ChatHistory.user_id == user_id,
            ChatHistory.scene_id.is_(None),
            ChatHistory.character_id == entry.character_id,
        ]
    if entry.character_name:
        return [
            ChatHistory.user_id == user_id,
            ChatHistory.scene_id.is_(None),
            ChatHistory.character_id.is_(None),
            ChatHistory.character_name == entry.character_name,
        ]
    # Nothing to group by (no scene, no id, no cached name) — fall back to the
    # single row so callers still behave sensibly.
    return [ChatHistory.user_id == user_id, ChatHistory.chat_id == entry.chat_id]


def set_chat_history_group_pinned(db: Session, user_id: str, entry: ChatHistory, is_pinned: bool) -> int:
    """Pin/unpin every chat in the entry's group (the UI shows one row per group).

    Returns the number of rows updated.
    """
    updated = (
        db.query(ChatHistory)
        .filter(*chat_history_group_filters(user_id, entry))
        .update({ChatHistory.is_pinned: bool(is_pinned)}, synchronize_session=False)
    )
    db.commit()
    return updated


def hide_chat_history_group_from_recent(db: Session, user_id: str, entry: ChatHistory) -> int:
    """Hide every chat in the entry's group from the sidebar recents.

    Hiding only the representative row would just promote the next-newest chat
    of the same group back into the list. Returns the number of rows updated.
    """
    updated = (
        db.query(ChatHistory)
        .filter(*chat_history_group_filters(user_id, entry))
        .update({ChatHistory.hidden_from_recent: True}, synchronize_session=False)
    )
    db.commit()
    return updated


def restore_chat_history_group_to_recent(db: Session, user_id: str, entry: ChatHistory) -> int:
    """Undo hide_chat_history_group_from_recent for the entry's group."""
    updated = (
        db.query(ChatHistory)
        .filter(*chat_history_group_filters(user_id, entry))
        .update({ChatHistory.hidden_from_recent: False}, synchronize_session=False)
    )
    db.commit()
    return updated


def prune_chat_history(db: Session, user_id: str, limit: int = 30, auto_commit: bool = True) -> None:
    """Keep only the newest `limit` entries for the user."""
    # Only the primary keys are read here: the chats are deleted wholesale, and
    # hydrating them would load rows this function never inspects.
    extra_ids = [
        row[0]
        for row in (
            db.query(ChatHistory.id)
            .filter(ChatHistory.user_id == user_id)
            .order_by(ChatHistory.last_updated.desc(), ChatHistory.id.desc())
            .offset(limit)
            .all()
        )
    ]
    if not extra_ids:
        return

    # Branches and message rows are removed by the tables' ON DELETE CASCADE.
    db.query(ChatHistory).filter(ChatHistory.id.in_(extra_ids)).delete(synchronize_session=False)

    if auto_commit:
        db.commit()


def upsert_chat_history_entry(
    db: Session,
    *,
    user_id: str,
    chat_id: str,
    payload: dict,
    limit: int = 30,
    prune: bool = True,
) -> ChatHistory:
    """Insert or update a chat history entry, then enforce the per-user limit."""
    entry = fetch_chat_history_entry(db, user_id, chat_id)
    now = datetime.now(UTC)
    normalized_payload = (
        normalize_chat_history_payload(payload["messages"])
        if "messages" in payload
        else None
    )

    fields = {
        "character_id": payload.get("character_id"),
        "scene_id": payload.get("scene_id"),
        "persona_id": payload.get("persona_id"),
        "character_name": payload.get("character_name"),
        "character_picture": payload.get("character_picture"),
        "scene_name": payload.get("scene_name"),
        "scene_picture": payload.get("scene_picture"),
        "title": payload.get("title"),
        "is_pinned": bool(payload.get("is_pinned")) if "is_pinned" in payload else bool(getattr(entry, "is_pinned", False)),
        "active_branch_id": payload.get(
            "active_branch_id",
            normalized_payload["active_branch_id"]
            if normalized_payload is not None
            else getattr(entry, "active_branch_id", None),
        ),
        "last_updated": payload.get("last_updated", now),
    }

    created_at = payload.get("created_at") or now

    if entry:
        for key, value in fields.items():
            setattr(entry, key, value)
        if not entry.created_at:
            entry.created_at = created_at
    else:
        entry = ChatHistory(
            chat_id=chat_id,
            user_id=user_id,
            created_at=created_at,
            **fields,
        )
        db.add(entry)

    db.flush()
    if normalized_payload is not None:
        _sync_chat_history_store(db, entry, normalized_payload, payload_is_normalized=True)
    if prune:
        prune_chat_history(db, user_id, limit, auto_commit=False)
    db.commit()
    db.refresh(entry)
    return entry


def fetch_chat_history_messages_from_store(db: Session, entry: ChatHistory, branch_id: str | None = None) -> list[dict[str, Any]]:
    _ensure_chat_history_store(db, entry)
    payload = _build_chat_history_payload_from_store(db, entry)
    return get_chat_history_messages(payload, branch_id)


def set_chat_history_active_branch_for_entry(db: Session, entry: ChatHistory, branch_id: str) -> bool:
    if not isinstance(branch_id, str) or not branch_id.strip():
        return False

    normalized_branch_id = branch_id.strip()
    _ensure_chat_history_store(db, entry)
    exists = (
        db.query(ChatHistoryBranch.id)
        .filter(
            ChatHistoryBranch.chat_id == entry.chat_id,
            ChatHistoryBranch.branch_id == normalized_branch_id,
        )
        .first()
    )
    if not exists:
        return False

    entry.active_branch_id = normalized_branch_id
    entry.last_updated = datetime.now(UTC)
    db.flush()
    return True


def toggle_chat_history_message_pin(
    db: Session,
    *,
    entry: ChatHistory,
    branch_id: str,
    message_id: str,
    is_pinned: bool,
    max_pinned_memories: int,
    message_role: str | None = None,
    message_content: str | None = None,
) -> tuple[bool, int, str | None]:
    _ensure_chat_history_store(db, entry)
    normalized_branch_id = branch_id.strip()

    if not _branch_exists(db, entry, normalized_branch_id):
        return False, 0, "BRANCH_NOT_FOUND"

    target_message = (
        db.query(ChatHistoryMessage)
        .filter(
            ChatHistoryMessage.chat_id == entry.chat_id,
            ChatHistoryMessage.branch_id == normalized_branch_id,
            ChatHistoryMessage.message_id == message_id,
        )
        .order_by(ChatHistoryMessage.created_seq.asc())
        .first()
    )

    if target_message is None and message_role in {"user", "assistant"} and isinstance(message_content, str) and message_content.strip():
        normalized_content = message_content.strip()
        target_message = (
            db.query(ChatHistoryMessage)
            .filter(
                ChatHistoryMessage.chat_id == entry.chat_id,
                ChatHistoryMessage.branch_id == normalized_branch_id,
                ChatHistoryMessage.role == message_role,
                ChatHistoryMessage.content == normalized_content,
            )
            .order_by(ChatHistoryMessage.created_seq.asc())
            .first()
        )

    if target_message is None:
        return False, 0, "MESSAGE_NOT_FOUND"

    if is_pinned and not bool(target_message.is_pinned):
        pinned_count = _count_branch_pinned_memories(db, entry, normalized_branch_id)
        if pinned_count >= max_pinned_memories:
            return False, pinned_count, "PIN_LIMIT_REACHED"

    target_message.message_id = message_id
    was_pinned = bool(target_message.is_pinned)
    target_message.is_pinned = bool(is_pinned)
    entry.active_branch_id = normalized_branch_id
    entry.last_updated = datetime.now(UTC)

    if was_pinned and not is_pinned:
        # Removing a pin also discards any memory-only edit made for it.
        db.query(ChatPinnedMemory).filter(
            *_branch_memory_filter(entry, normalized_branch_id),
            ChatPinnedMemory.source_message_id == message_id,
        ).delete(synchronize_session=False)

    pinned_count_after = _count_branch_pinned_memories(db, entry, normalized_branch_id)
    db.flush()
    return True, pinned_count_after, None
