from io import BytesIO
import os
import re
import uuid
import warnings

from PIL import Image, ImageOps, UnidentifiedImageError


MAX_CHAT_IMAGE_EDGE = 2048
MAX_CHAT_IMAGE_PIXELS = 40_000_000
SUPPORTED_CHAT_IMAGE_FORMATS = {"BMP", "GIF", "JPEG", "PNG", "TIFF", "WEBP"}
CHAT_IMAGE_DIRECTORY = os.path.join(
    os.path.dirname(os.path.dirname(__file__)),
    "static",
    "images",
    "chat_uploads",
)
CHAT_IMAGE_ID_PATTERN = re.compile(r"[0-9a-f]{32}\Z")


class InvalidChatImageError(Exception):
    """The uploaded bytes are not a supported, decodable image."""


def normalize_chat_image(image_bytes: bytes) -> bytes:
    """Validate image bytes and return an EXIF-free, resized JPEG."""
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(image_bytes)) as source:
                if source.format not in SUPPORTED_CHAT_IMAGE_FORMATS:
                    raise InvalidChatImageError(
                        "Unsupported image format. Upload a JPEG, PNG, GIF, WebP, BMP, or TIFF."
                    )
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
    except (
        EOFError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
        OSError,
        SyntaxError,
        UnidentifiedImageError,
        ValueError,
    ) as exc:
        raise InvalidChatImageError("The uploaded file is not a valid supported image.") from exc


def chat_image_path(image_id: str, user_id: int) -> str:
    """Resolve an opaque image ID inside the owning user's upload directory."""
    if not isinstance(image_id, str) or not CHAT_IMAGE_ID_PATTERN.fullmatch(image_id):
        raise ValueError("Invalid chat image ID")
    if user_id is None:
        raise ValueError("Invalid chat image owner")
    owner = str(user_id)
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", owner):
        raise ValueError("Invalid chat image owner")
    return os.path.join(CHAT_IMAGE_DIRECTORY, owner, f"{image_id}.jpg")


def chat_image_exists(image_id: str, user_id: int) -> bool:
    try:
        return os.path.isfile(chat_image_path(image_id, user_id))
    except ValueError:
        return False


def save_normalized_chat_image(image_bytes: bytes, user_id: int) -> str:
    """Persist a normalized JPEG for its owner and return its opaque image ID."""
    image_id = uuid.uuid4().hex
    image_path = chat_image_path(image_id, user_id)
    os.makedirs(os.path.dirname(image_path), exist_ok=True)
    with open(image_path, "xb") as image_file:
        image_file.write(image_bytes)
    return image_id
