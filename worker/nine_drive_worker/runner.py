"""Single-slot image worker loop with background lease renewal."""

import importlib
import math
import re
import sys
from threading import Event, Thread
import time
import unicodedata

from . import PluginError
from .client import ApiError, InvalidPreview, TransportError, WorkerError

HEARTBEAT_INTERVAL = 60
RENEW_INTERVAL = 30


def _synthetic(preview, job):
    # Deliberately not image classification. Never selected implicitly.
    if job.task == "image.embedding":
        return {"vector": [1 / (i + 1) for i in range(1536)]}
    if job.task == "face.analysis":
        # A multi-face fixture large enough to exercise the completion body cap.
        return {"faces": [{"box": [0.1, 0.2, 0.5, 0.7], "score": 0.9,
                           "vector": [1 / (i + j + 1) for i in range(512)]} for j in range(8)]}
    return {
        "image.classification": {"labels": [{"label": "synthetic", "score": 1.0}]},
        "image.object_detection": {"objects": [{"label": "fixture", "box": [0, 0.1, 1, 0.8], "score": 0.7}]},
        "image.ocr": {"text": "  synthetic\nline two  "},
        "image.caption": {"caption": "Synthetic preview"},
    }[job.task]


def load_plugin(spec):
    if spec == "synthetic":
        return _synthetic
    if not re.fullmatch(r"[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*:[a-zA-Z_]\w*", spec, re.ASCII):
        raise WorkerError("Use --plugin synthetic or --plugin package.module:function.")
    module, function = spec.split(":")
    try:
        plugin = getattr(importlib.import_module(module), function)
    except (Exception, SystemExit):
        raise WorkerError("Could not load the image worker plugin.") from None
    if not callable(plugin):
        raise WorkerError("The image worker plugin must be callable.")
    return plugin


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def _vector(value, maximum):
    if type(value) is not list or not 1 <= len(value) <= maximum or not all(map(_number, value)):
        raise PluginError("INFERENCE_FAILED")


def validate_result(result, task):
    if task == "image.classification":
        return _labels(result)
    field = {"image.embedding": "vector", "face.analysis": "faces", "image.object_detection": "objects",
             "image.ocr": "text", "image.caption": "caption"}.get(task)
    if not field or type(result) is not dict or result.keys() != {field}:
        raise PluginError("INFERENCE_FAILED")
    value = result[field]
    if field in ("text", "caption"):
        limit = 8192 if field == "text" else 1024
        if (type(value) is not str or len(value.encode("utf-16-le")) > limit * 2
                or (field == "caption" and not value.strip())):
            raise PluginError("INFERENCE_FAILED")
    elif field == "vector":
        _vector(value, 2048)
    else:
        if type(value) is not list or len(value) > (16 if field == "faces" else 64):
            raise PluginError("INFERENCE_FAILED")
        keys = {"box", "score", "label"} if field == "objects" else {"box", "score", "vector"}
        for item in value:
            if type(item) is not dict or item.keys() != keys:
                raise PluginError("INFERENCE_FAILED")
            box = item["box"]
            if (type(box) is not list or len(box) != 4 or not all(map(_number, box))
                    or not 0 <= box[0] < box[2] <= 1 or not 0 <= box[1] < box[3] <= 1
                    or not _number(item["score"]) or not 0 <= item["score"] <= 1):
                raise PluginError("INFERENCE_FAILED")
            if field == "objects":
                _labels({"labels": [{"label": item["label"], "score": item["score"]}]})
            else:
                _vector(item["vector"], 512)
    return result


def _labels(result):
    if type(result) is not dict or result.keys() != {"labels"}:
        raise PluginError("INFERENCE_FAILED")
    labels = result["labels"]
    if type(labels) is not list or not 1 <= len(labels) <= 64:
        raise PluginError("INFERENCE_FAILED")
    normalized = []
    seen = set()
    for item in labels:
        if type(item) is not dict or item.keys() != {"label", "score"}:
            raise PluginError("INFERENCE_FAILED")
        label, score = item["label"], item["score"]
        if type(label) is not str or type(score) not in (int, float) or not 0 <= score <= 1 or not math.isfinite(score):
            raise PluginError("INFERENCE_FAILED")
        label = unicodedata.normalize("NFC", label).strip()
        folded = unicodedata.normalize("NFKC", label).lower()
        if (any(unicodedata.category(c) in ("Cc", "Cf", "Cs", "Zl", "Zp") for c in label)
                or not 1 <= len(label.encode("utf-16-le")) // 2 <= 80 or folded in seen):
            raise PluginError("INFERENCE_FAILED")
        seen.add(folded)
        normalized.append({"label": label, "score": score})
    return {"labels": normalized}


def _transient(error):
    return isinstance(error, TransportError) or isinstance(error, ApiError) and error.transient


class LeaseKeeper:
    def __init__(self, client, lease):
        self.client = client
        self.lease = lease
        self.expires = lease.expires
        self._end = Event()
        self._lost = Event()
        self._thread = Thread(target=self._maintain, name="lease-keeper", daemon=True)

    def start(self):
        self._thread.start()

    def stop(self):
        self._end.set()
        self._thread.join(timeout=1)

    @property
    def lost(self):
        return self._lost.is_set() or self.expires <= time.monotonic()

    def _maintain(self):
        heartbeat_due = time.monotonic() + HEARTBEAT_INTERVAL
        delay = RENEW_INTERVAL
        while not self.lost:
            if self._end.wait(min(delay, max(1, self.expires - time.monotonic() - 40))) or self.lost:
                return
            try:
                self.expires = self.client.renew(self.lease)
                delay = RENEW_INTERVAL
            except WorkerError as error:
                if not _transient(error):
                    self._lost.set()
                    return
                # Near expiry, still rate-limit retries rather than spinning.
                if self._end.wait(min(2, max(0, self.expires - time.monotonic()))):
                    return
                delay = 0
                continue
            if not self._end.is_set() and time.monotonic() >= heartbeat_due:
                try:
                    self.client.heartbeat()
                except WorkerError:
                    pass  # Renew is authoritative for whether we still own this lease.
                heartbeat_due = time.monotonic() + HEARTBEAT_INTERVAL


def _report_failure(client, lease, keeper, code):
    if keeper.lost:
        return "lease lost"
    client.fail(lease, code, code == "TEMPORARY")
    return "job failed"


def process_job(client, lease, plugin):
    keeper = LeaseKeeper(client, lease)
    keeper.start()
    try:
        if keeper.lost:
            return "lease lost"
        try:
            preview = client.preview(lease)
        except InvalidPreview:
            return _report_failure(client, lease, keeper, "INVALID_INPUT")
        except WorkerError as error:
            if _transient(error):
                return _report_failure(client, lease, keeper, "TEMPORARY")
            if isinstance(error, ApiError) and error.status in (413, 415, 422):
                return _report_failure(client, lease, keeper, "INVALID_INPUT")
            raise
        if keeper.lost:
            return "lease lost"
        try:
            result = validate_result(plugin(preview, lease.job), lease.job.task)
        except PluginError as error:
            code = getattr(error, "code", None)
            if type(code) is not str or code not in (
                "UNSUPPORTED", "INVALID_INPUT", "TEMPORARY", "INFERENCE_FAILED"
            ):
                code = "INFERENCE_FAILED"
            return _report_failure(client, lease, keeper, code)
        except (Exception, SystemExit):
            return _report_failure(client, lease, keeper, "INFERENCE_FAILED")
        for attempt in range(3):
            if keeper.lost:
                return "lease lost"
            try:
                client.complete(lease, result)
                return "job completed"
            except WorkerError as error:
                if not _transient(error) or attempt == 2:
                    raise
                time.sleep(attempt + 1)
    except ApiError as error:
        if error.status in (404, 409):
            return "lease lost"
        raise
    except KeyboardInterrupt:
        keeper.stop()
        if not keeper.lost:
            try:
                client.release(lease)
            except WorkerError:
                pass  # An abandoned lease is recovered server-side on expiry.
        raise
    finally:
        keeper.stop()


def run(client, plugin, once):
    heartbeat_due = 0
    backoff = 1
    while True:
        try:
            if time.monotonic() >= heartbeat_due:
                client.heartbeat()
                heartbeat_due = time.monotonic() + HEARTBEAT_INTERVAL
            lease = client.claim(0 if once else 20)
            if lease is None:
                if once:
                    print("no job available", flush=True)
                    return 0
                time.sleep(1)
            else:
                outcome = process_job(client, lease, plugin)
                print(outcome, flush=True)
                if once:
                    return 0 if outcome == "job completed" else 1
            backoff = 1
        except WorkerError as error:
            if once or not _transient(error):
                raise
            print("Worker API temporarily unavailable; retrying.", file=sys.stderr, flush=True)
            time.sleep(backoff)
            backoff = min(30, backoff * 2)
