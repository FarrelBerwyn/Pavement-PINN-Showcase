"""Image-space severity rules and box decoding of the CV engine (no model files needed)."""
import numpy as np
import pytest

cv2 = pytest.importorskip("cv2")
from app.cv import engine  # noqa: E402


def test_area_cracking_uses_full_image_area_for_portrait_and_landscape():
    # The same mask covers 5% of a 1000x2000 portrait photo and of a 2000x1000 landscape photo.
    metrics = {"areaPixels": 100_000, "components": 1}
    portrait = engine.assess_severity("area", 0.01, metrics, img_w=1000, img_h=2000)
    landscape = engine.assess_severity("area", 0.01, metrics, img_w=2000, img_h=1000)
    assert portrait["level"] == landscape["level"] == "moderate"


def test_class_aware_nms_keeps_overlapping_boxes_of_different_classes_on_large_photos():
    # Two classes, same box, on a 12000 px wide image: both survive class-aware NMS.
    nc, w, h = 2, 12000, 9000
    pred = np.zeros((4 + nc, 2), dtype=np.float32)
    for i, cls in enumerate([0, 1]):
        pred[:4, i] = [11000, 8000, 400, 400]
        pred[4 + cls, i] = 0.9
    boxes, cls, scores, _ = engine._decode_boxes(pred, nc, conf=0.25, iou=0.5, r=1.0, pad=(0, 0), w=w, h=h)
    assert sorted(cls.tolist()) == [0, 1]


def test_quality_flags_dark_and_small_images():
    dark = np.full((600, 800, 3), 10, np.uint8)
    q = engine.assess_quality(dark)
    assert "TOO_DARK" in q["warnings"] and q["imageUsable"]
    tiny = np.full((100, 120, 3), 128, np.uint8)
    assert engine.assess_quality(tiny)["overallStatus"] == "UNUSABLE"
