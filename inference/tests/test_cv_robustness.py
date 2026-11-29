"""Odd photos get a clear 4xx (or the existing IMAGE_UNUSABLE result), never an HTTP 500 or a raw
OpenCV message, and a tiny file cannot make the service decode a gigapixel image."""
from __future__ import annotations

import io
import time

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import imagelimits
from app.cv import engine as cv_engine, jobs as cv_jobs
from app.main import app

client = TestClient(app, raise_server_exceptions=False)


def jpeg(w: int, h: int, value: int = 100) -> bytes:
    return cv2.imencode(".jpg", np.full((h, w, 3), value, np.uint8))[1].tobytes()


def flat_png(w: int, h: int) -> bytes:
    out = io.BytesIO()
    Image.new("L", (w, h), 128).save(out, "PNG", optimize=True)
    return out.getvalue()


@pytest.mark.parametrize("w,h", [(2000, 1), (3000, 2), (4000, 2)])
@pytest.mark.parametrize("endpoint", ["/v1/cv/analyze-image", "/v1/cv/live", "/v1/image/evidence", "/v1/image/marker"])
def test_very_thin_photos_never_crash(endpoint: str, w: int, h: int):
    r = client.post(endpoint, content=jpeg(w, h), headers={"content-type": "image/jpeg"})
    assert r.status_code < 500, r.text
    if endpoint == "/v1/cv/analyze-image" and r.status_code == 200:
        assert r.json()["failure"]["code"] == "IMAGE_UNUSABLE"


@pytest.mark.parametrize("endpoint", ["/v1/image/evidence", "/v1/image/marker"])
def test_empty_body_is_a_clear_422(endpoint: str):
    r = client.post(endpoint, content=b"", headers={"content-type": "image/jpeg"})
    assert r.status_code == 422
    assert "No image" in r.text


def test_pixel_count_is_checked_from_the_header_before_decoding():
    big = flat_png(12000, 12000)
    assert len(big) < 1_000_000, "a small file can describe a huge image"
    assert imagelimits.header_size(big) == (12000, 12000)
    for endpoint in ["/v1/cv/analyze-image", "/v1/cv/jobs", "/v1/image/evidence", "/v1/image/marker", "/v1/image/normalize"]:
        r = client.post(endpoint, content=big, headers={"content-type": "image/png"})
        assert r.status_code == 422, (endpoint, r.status_code, r.text[:200])
        assert "resolution is too large" in r.text, endpoint
    # An ordinary phone photo (12 MP) is well inside the limit.
    assert not imagelimits.too_many_pixels(flat_png(4000, 3000))


def test_job_errors_never_carry_raw_engine_text(monkeypatch):
    def boom(_data, stage=None):
        raise RuntimeError("OpenCV(5.1.0) /Users/runner/work/resize.cpp:3590: error: (-215:Assertion failed)")

    monkeypatch.setattr(cv_jobs, "analyze_image", boom)
    job = cv_jobs.submit(jpeg(640, 480))
    for _ in range(100):
        state = cv_jobs.get(job["jobId"])
        if state["state"] == "error":
            break
        time.sleep(0.02)
    assert state["error"]["code"] == "INFERENCE_FAILED"
    assert "/Users/" not in state["error"]["message"] and "OpenCV" not in state["error"]["message"]
    assert "try again" in state["error"]["message"]


def test_pending_jobs_are_bounded_and_never_evicted(monkeypatch):
    release = __import__("threading").Event()

    def slow(_data, stage=None):
        release.wait(5)
        return {"status": "ok"}

    monkeypatch.setattr(cv_jobs, "analyze_image", slow)
    first = cv_jobs.submit(jpeg(640, 480))
    accepted = [first]
    with pytest.raises(cv_engine.CvError) as busy:
        for _ in range(cv_jobs.MAX_PENDING + 5):
            accepted.append(cv_jobs.submit(jpeg(640, 480)))
    assert busy.value.code == "BUSY"
    assert len(accepted) == cv_jobs.MAX_PENDING
    assert cv_jobs.get(first["jobId"]) is not None, "a queued or running job is never dropped"
    release.set()
    for job in accepted:
        for _ in range(250):
            if cv_jobs.get(job["jobId"])["state"] == "done":
                break
            time.sleep(0.02)


def test_missing_registry_message_has_no_server_path(monkeypatch, tmp_path):
    monkeypatch.setattr(cv_engine, "REGISTRY_PATH", tmp_path / "nowhere" / "cv_registry.json")
    monkeypatch.setattr(cv_engine._Runtime, "_instance", None)
    info = cv_engine.runtime_info()
    assert info["status"] == "MODEL_UNAVAILABLE"
    assert str(tmp_path) not in info["message"]


def test_a_full_job_queue_answers_429_not_500(monkeypatch):
    def full(_data):
        raise cv_engine.CvError("BUSY", "The analysis queue is full. Try again in a minute.")

    monkeypatch.setattr(cv_jobs, "submit", full)
    r = client.post("/v1/cv/jobs", content=jpeg(640, 480), headers={"content-type": "image/jpeg"})
    assert r.status_code == 429
    assert r.json()["detail"]["code"] == "BUSY"


def test_the_docker_lockfile_installs_what_the_image_code_imports():
    """inference/Dockerfile installs requirements.lock only; without Pillow the pixel guard and HEIC
    conversion would silently do nothing in production."""
    from pathlib import Path

    lock = (Path(__file__).resolve().parents[1] / "requirements.lock").read_text(encoding="utf-8").lower()
    for package in ("pillow==", "pillow_heif==", "opencv-python-headless==", "numpy==", "fastapi==", "openvino=="):
        assert package in lock.replace("pillow-heif", "pillow_heif"), package
