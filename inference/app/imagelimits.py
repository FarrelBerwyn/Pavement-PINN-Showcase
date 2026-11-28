"""Pixel-count guard shared by every endpoint that decodes a photo.

The byte limits (5 MB, 25 MB) do not bound memory: a flat 12000x12000 PNG is under 0.5 MB and
decodes to 432 MB of pixels, plus copies. The size is read from the file header (Pillow opens
lazily and decodes nothing) before OpenCV or Pillow decode the image.
"""
from __future__ import annotations

import io
import warnings

try:  # HEIC/HEIF headers too, when the optional plugin is installed
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover
    pillow_heif = None

# 8000x6000 (48 MP phone sensors) passes; anything above is a scan, a panorama or a bomb.
MAX_PIXELS = 50_000_000
TOO_LARGE_MESSAGE = "Photo resolution is too large ({w}x{h}). Retake the photo, or resize it to at most 8000 px on the long side."


def header_size(data: bytes) -> tuple[int, int] | None:
    """(width, height) from the header, or None when Pillow cannot read the header."""
    try:
        from PIL import Image
    except ImportError:  # pragma: no cover
        return None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            with Image.open(io.BytesIO(data)) as im:
                return int(im.size[0]), int(im.size[1])
    except Image.DecompressionBombError:
        return (1 << 31, 1)  # Pillow refused even the header: certainly too large
    except Exception:
        return None


def too_many_pixels(data: bytes) -> tuple[int, int] | None:
    """The header size when it exceeds MAX_PIXELS, else None."""
    size = header_size(data)
    return size if size is not None and size[0] * size[1] > MAX_PIXELS else None


def too_large_message(size: tuple[int, int]) -> str:
    w, h = size
    return TOO_LARGE_MESSAGE.format(w=w if w < (1 << 31) else "?", h=h if w < (1 << 31) else "?")
