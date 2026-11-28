"""Asynchronous CV jobs: the stage a job reports is the stage the engine is executing.

At most MAX_PENDING jobs are queued or running at once (each holds its photo in memory); beyond
that a submit is refused with BUSY (HTTP 429) instead of starting another thread. A queued or
running job is never evicted; only finished jobs make room in the MAX_JOBS table.
"""
from __future__ import annotations

import logging
import threading
import time
import uuid
from collections import OrderedDict

from .engine import CvError, analyze_image

MAX_JOBS = 200
MAX_PENDING = 16
UNEXPECTED_MESSAGE = "Analysis failed unexpectedly. Retake the photo, or try again in a few minutes."
_log = logging.getLogger(__name__)
_jobs: "OrderedDict[str, dict]" = OrderedDict()
_lock = threading.Lock()
_worker = threading.Semaphore(1)  # one inference at a time on this CPU


def _set(job_id: str, **fields):
    with _lock:
        if job_id in _jobs:
            _jobs[job_id].update(fields, updatedAt=time.time())


def _run(job_id: str, data: bytes):
    with _worker:
        try:
            _set(job_id, state="running")
            result = analyze_image(data, stage=lambda s: _set(job_id, stage=s, stages=_jobs[job_id]["stages"] + [s]))
            _set(job_id, state="done", stage="done", result=result)
        except CvError as exc:
            _set(job_id, state="error", error={"code": exc.code, "message": exc.message})
        except Exception:  # never report an unexpected crash as a detection result, nor its raw text
            _log.exception("CV job %s failed", job_id)
            _set(job_id, state="error", error={"code": "INFERENCE_FAILED", "message": UNEXPECTED_MESSAGE})


def _pending() -> int:
    return sum(1 for job in _jobs.values() if job["state"] in ("queued", "running"))


def submit(data: bytes) -> dict:
    job_id = f"CVJ-{uuid.uuid4().hex[:16].upper()}"
    with _lock:
        if _pending() >= MAX_PENDING:
            raise CvError("BUSY", "The analysis queue is full. Try again in a minute.")
        while len(_jobs) >= MAX_JOBS:
            finished = next((k for k, job in _jobs.items() if job["state"] in ("done", "error")), None)
            if finished is None:  # cannot happen while MAX_PENDING < MAX_JOBS; refuse rather than drop a live job
                raise CvError("BUSY", "The analysis queue is full. Try again in a minute.")
            del _jobs[finished]
        _jobs[job_id] = {"jobId": job_id, "state": "queued", "stage": "queued", "stages": [], "createdAt": time.time(), "updatedAt": time.time()}
    threading.Thread(target=_run, args=(job_id, data), daemon=True).start()
    return get(job_id)


def get(job_id: str) -> dict | None:
    with _lock:
        job = _jobs.get(job_id)
        return None if job is None else dict(job)
