from io import BytesIO
import hashlib
import os
import re
import uuid
import warnings

from PIL import Image, ImageOps, UnidentifiedImageError

try:
    from pillow_heif import register_heif_opener
except ImportError:  # pillow-heif is optional at import time; HEIC needs it.
    register_heif_opener = None

if register_heif_opener is not None:
    # Register once at startup so Pillow can decode HEIC/HEIF (iPhone default).
    register_heif_opener()

try:
    from pillow_heif import HeifError
except ImportError:
    HeifError = None


MAX_CHAT_IMAGE_EDGE = 2048
MAX_CHAT_IMAGE_PIXELS = 40_000_000
BASE_CHAT_IMAGE_FORMATS = frozenset({"BMP", "GIF", "JPEG", "PNG", "TIFF", "WEBP"})
HEIF_CHAT_IMAGE_FORMATS = (
    frozenset({"HEIC", "HEIF"}) if register_heif_opener is not None else frozenset()
)
SUPPORTED_CHAT_IMAGE_FORMATS = BASE_CHAT_IMAGE_FORMATS | HEIF_CHAT_IMAGE_FORMATS
UNSUPPORTED_CHAT_IMAGE_MESSAGE = (
    "Unsupported image format. Upload a JPEG, PNG, GIF, WebP, BMP, TIFF, HEIC, or HEIF."
    if HEIF_CHAT_IMAGE_FORMATS
    else "Unsupported image format. Upload a JPEG, PNG, GIF, WebP, BMP, or TIFF."
)

_IMAGE_DECODE_ERRORS = (
    EOFError,
    Image.DecompressionBombError,
    Image.DecompressionBombWarning,
    OSError,
    SyntaxError,
    UnidentifiedImageError,
    ValueError,
)
if HeifError is not None:
    _IMAGE_DECODE_ERRORS += (HeifError,)

CHAT_IMAGE_DIRECTORY = os.path.join(
    os.path.dirname(os.path.dirname(__file__)),
    "static",
    "images",
    "chat_uploads",
)
CHAT_IMAGE_ID_PATTERN = re.compile(r"[0-9a-f]{32}\Z")
SAFE_OWNER_DIRECTORY_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
HASHED_OWNER_PREFIX = "~"


class InvalidChatImageError(Exception):
    """The uploaded bytes are not a supported, decodable image."""


def normalize_chat_image(image_bytes: bytes) -> bytes:
    """Validate image bytes and return an EXIF-free, resized JPEG."""
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(image_bytes)) as source:
                if source.format not in SUPPORTED_CHAT_IMAGE_FORMATS:
                    raise InvalidChatImageError(UNSUPPORTED_CHAT_IMAGE_MESSAGE)
                source.verify()

            with Image.open(BytesIO(image_bytes)) as source:
                if source.width * source.height > MAX_CHAT_IMAGE_PIXELS:
                    raise InvalidChatImageError("Image dimensions are too large.")
                image = ImageOps.exif_transpose(source)
                width, height = image.size
                if width <= 10 or height <= 10:
                    raise InvalidChatImageError("Image dimensions must be larger than 10 pixels.")
                if max(width, height) / min(width, height) > 200:
                    raise InvalidChatImageError("Image aspect ratio must not exceed 200:1.")

                image.thumbnail(
                    (MAX_CHAT_IMAGE_EDGE, MAX_CHAT_IMAGE_EDGE),
                    Image.Resampling.LANCZOS,
                )
                if "A" in image.getbands() or "transparency" in image.info:
                    rgba = image.convert("RGBA")
                    normalized = Image.new("RGB", rgba.size, "white")
                    normalized.paste(rgba, mask=rgba.getchannel("A"))
                else:
                    normalized = image.convert("RGB")

                output = BytesIO()
                normalized.save(output, format="JPEG", quality=85, optimize=True, exif=b"")
                return output.getvalue()
    except InvalidChatImageError:
        raise
    except _IMAGE_DECODE_ERRORS as exc:
        raise InvalidChatImageError("The uploaded file is not a valid supported image.") from exc


def chat_image_owner_segment(user_id: str | int) -> str:
    """Map any user ID to a collision-free, filesystem-safe directory name."""
    if user_id is None:
        raise ValueError("Invalid chat image owner")
    owner = str(user_id)
    if not owner:
        raise ValueError("Invalid chat image owner")
    if SAFE_OWNER_DIRECTORY_PATTERN.fullmatch(owner):
        return owner
    # IDs outside the plain charset (e.g. admin-created accounts keyed by email)
    # use a hashed segment. '~' is outside the unhashed charset, so the two
    # schemes can never collide.
    digest = hashlib.sha256(owner.encode("utf-8")).hexdigest()
    return f"{HASHED_OWNER_PREFIX}{digest}"


def chat_image_path(image_id: str, user_id: str | int) -> str:
    """Resolve an opaque image ID inside the owning user's upload directory."""
    if not isinstance(image_id, str) or not CHAT_IMAGE_ID_PATTERN.fullmatch(image_id):
        raise ValueError("Invalid chat image ID")
    owner = chat_image_owner_segment(user_id)
    return os.path.join(CHAT_IMAGE_DIRECTORY, owner, f"{image_id}.jpg")


def chat_image_public_url(image_id: str, user_id: str | int) -> str:
    """Public static URL for a saved chat image, matching chat_image_path."""
    return f"/static/images/chat_uploads/{chat_image_owner_segment(user_id)}/{image_id}.jpg"


def chat_image_exists(image_id: str, user_id: int) -> bool:
    try:
        return os.path.isfile(chat_image_path(image_id, user_id))
    except ValueError:
        return False


def save_normalized_chat_image(image_bytes: bytes, user_id: str | int) -> str:
    """Persist a normalized JPEG for its owner and return its opaque image ID."""
    image_id = uuid.uuid4().hex
    image_path = chat_image_path(image_id, user_id)
    os.makedirs(os.path.dirname(image_path), exist_ok=True)
    with open(image_path, "xb") as image_file:
        image_file.write(image_bytes)
    return image_id
