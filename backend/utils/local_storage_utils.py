import os
import shutil
from typing import BinaryIO, Optional


# Directory for storing images
BASE_IMAGE_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'static', 'images')
os.makedirs(BASE_IMAGE_DIR, exist_ok=True)

def _get_category_folder(category: str) -> str:
    """
    Returns the folder name for a given image category.
    """
    valid_categories = {'user', 'character', 'scene', 'persona', 'generated'}
    if category not in valid_categories:
        raise ValueError(f"Invalid category: {category}. Must be one of {valid_categories}")
    return os.path.join(BASE_IMAGE_DIR, category + 's')  # e.g., 'users', 'characters', etc.



def save_image(file: BinaryIO, category: str, id_value, original_filename: str, filename_prefix: Optional[str] = None) -> str:
    """
    Save an uploaded image file to the local storage under the appropriate category and id.
    category: 'user', 'character', 'scene', or 'persona'
    id_value: user_id (str) or other ids (int)
    original_filename: the original filename of the uploaded file (used to extract extension)
    Returns the relative path to the saved image.
    """
    folder = _get_category_folder(category)
    os.makedirs(folder, exist_ok=True)
    id_str = str(id_value)
    _, ext = os.path.splitext(original_filename)
    if not ext:
        ext = ".img"  # fallback if no extension

    # Remove any existing files for this prefix (to avoid orphaned files and stale cache)
    prefix = filename_prefix or f"{category}_{id_str}"
    try:
        for fname in os.listdir(folder):
            if fname.startswith(prefix):
                try:
                    os.remove(os.path.join(folder, fname))
                except Exception:
                    # non-fatal; continue
                    pass
    except FileNotFoundError:
        pass

    # Use a timestamp suffix to ensure the filename is unique so browsers won't cache the old image
    import time
    ts = int(time.time())
    file_path = os.path.join(folder, f"{prefix}_{ts}{ext}")
    with open(file_path, 'wb') as out_file:
        shutil.copyfileobj(file, out_file)
    return os.path.relpath(file_path, os.path.dirname(os.path.dirname(__file__)))



def get_image_path(category: str, id_value) -> Optional[str]:
    """
    Get the relative path to an image if it exists, else None.
    Tries common image extensions.
    """
    folder = _get_category_folder(category)
    id_str = str(id_value)
    for ext in [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".img"]:
        file_path = os.path.join(folder, f"{category}_{id_str}{ext}")
        if os.path.exists(file_path):
            return os.path.relpath(file_path, os.path.dirname(os.path.dirname(__file__)))
    return None



def delete_image(category: str, id_value) -> bool:
    """
    Delete an image from local storage. Returns True if deleted, False if not found.
    Tries common image extensions.
    """
    folder = _get_category_folder(category)
    id_str = str(id_value)
    for ext in [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".img"]:
        file_path = os.path.join(folder, f"{category}_{id_str}{ext}")
        if os.path.exists(file_path):
            os.remove(file_path)
            return True
    return False


def copy_stored_image(source_path: str, category: str, new_id, filename_prefix: Optional[str] = None) -> Optional[str]:
    """
    Copy an existing stored image to a new path for a forked entity.
    source_path: the relative path as stored in DB (as returned by save_image).
    Returns the new relative path, or None if the source file does not exist.
    """
    if not source_path:
        return None
    backend_dir = os.path.dirname(os.path.dirname(__file__))
    abs_source = os.path.join(backend_dir, source_path)
    if not os.path.exists(abs_source):
        return None

    folder = _get_category_folder(category)
    os.makedirs(folder, exist_ok=True)

    _, ext = os.path.splitext(abs_source)
    if not ext:
        ext = ".img"

    import time
    ts = int(time.time())
    prefix = filename_prefix or f"{category}_{new_id}"
    dest_path = os.path.join(folder, f"{prefix}_{ts}{ext}")
    try:
        shutil.copy2(abs_source, dest_path)
    except Exception:
        return None
    return os.path.relpath(dest_path, backend_dir)


def delete_stored_image(path: Optional[str]) -> bool:
    """
    Delete a file given its stored relative path (as returned by save_image).
    Returns True if the file was found and deleted, False otherwise.
    """
    if not path:
        return False
    backend_dir = os.path.dirname(os.path.dirname(__file__))
    abs_path = os.path.join(backend_dir, path)
    try:
        if os.path.exists(abs_path):
            os.remove(abs_path)
            return True
    except Exception:
        pass
    return False
