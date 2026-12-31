"""Single-slot image worker loop with background lease renewal."""

from contextlib import nullcontext
from dataclasses import replace
import importlib
import math
import re
import signal
import sys
from threading import Event, Thread
import time
import unicodedata

from . import PluginError
from .aggregation import aggregate
from .client import (MAX_COMPLETION_BYTES, ApiError, InvalidPreview, StorageError, TransportError, WorkerError,
                     completion_envelope, encode_json)
from .faces import MAX_FRAME_CANDIDATES, QUALITY_FIELDS
from .host_budget import LeaseLost, host_slot
from .inference_process import ADMISSION_SECONDS, InferenceProcess, WorkTimeout
from .input_policy import empty_result, should_skip_frame
from .profiles import frame_limit, job_profile, is_adaptive_face

HEARTBEAT_INTERVAL = 60
RENEW_INTERVAL = 30
MAX_LOCAL_LEASE_SECONDS = 25 * 60
UNIT_NORM_TOLERANCE = 0.001


def _synthetic(preview, job):
    # Deliberately synthetic fixtures, never selected implicitly.
    profile = job_profile(job, job.task)
    if job.task == "image.embedding":
        return {"vector": [1.0] + [0.0] * (profile.dimension - 1)}
    if job.task == "face.analysis":
        # A multi-face fixture large enough to exercise the completion body cap.
        faces = []
        for j in range(min(8, profile.max_faces)):
            vector = [1 / (i + j + 1) for i in range(profile.dimension)]
            norm = math.hypot(*vector)
            faces.append({"box": [j / 10, 0.2, (j + 0.8) / 10, 0.4], "score": 0.9,
                          "quality": dict.fromkeys(QUALITY_FIELDS, 0.9),
                          "vector": [value / norm for value in vector]})
        return {"faces": faces}
    if job.task == "image.classification":
        version = getattr(job, "taxonomy_version", None)
        if type(version) is not int or version < 1:
            raise PluginError("INFERENCE_FAILED")
        doc = getattr(job, "_taxonomy", None)
        label = None
        if isinstance(doc, dict) and doc.get("version") == version:
            # Prefer the exclusive terminal fallback when the catalogue has one;
            # otherwise a concrete root (with its escape child when required).
            terminal = next((r for r in doc.get("roots", []) if r.get("terminal")), None)
            if terminal is not None:
                label = terminal["label"]
            else:
                for root in doc.get("roots", []):
                    if not root.get("requiresChild"):
                        label = root["label"]
                        break
        if label is None:
            label = "other" if version == 1 else None
        if label is None:
            raise PluginError("INFERENCE_FAILED")
        return {"taxonomyVersion": version, "labels": [{"label": label, "score": 1.0}]}
    return {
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
    except (Exception, SystemExit) as error:
        raise WorkerError("Could not load the image worker plugin.") from error
    if not callable(plugin):
        raise WorkerError("The image worker plugin must be callable.")
    return plugin


def _number(value):
    return (type(value) is float and math.isfinite(value)
            or type(value) is int and abs(value) <= sys.float_info.max)


def _vector(value, profile):
    if type(value) is not list or len(value) != profile.dimension or not all(map(_number, value)):
        raise PluginError("INFERENCE_FAILED")
    norm = math.hypot(*value)
    if not math.isfinite(norm) or norm == 0 or (profile.norm == 'l2' and abs(norm - 1) > UNIT_NORM_TOLERANCE):
        raise PluginError("INFERENCE_FAILED")


def _validate_region(item):
    box = item["box"]
    if (type(box) is not list or len(box) != 4 or not all(map(_number, box))
            or not 0 <= box[0] < box[2] <= 1 or not 0 <= box[1] < box[3] <= 1
            or not _number(item["score"]) or not 0 <= item["score"] <= 1):
        raise PluginError("INFERENCE_FAILED")


def _validate_face(face, profile):
    quality = face['quality']
    if (type(quality) is not dict or quality.keys() != set(QUALITY_FIELDS)
            or not all(_number(value) and 0 <= value <= 1 for value in quality.values())):
        raise PluginError('INFERENCE_FAILED')
    _vector(face['vector'], profile)


def validate_result(result, task, job=None):
    """Validate one plugin result.

    For pinned tasks ``job`` resolves the exact model profile. For
    classification it supplies the taxonomy version
    pinned at claim time and, when a catalogue document is attached by the
    runner (``job._taxonomy`` — never part of the public Job surface), the
    semantic check against that exact version. Without a catalogue the SDK
    still enforces every taxonomy-independent rule (shape, budgets,
    duplicates, label hygiene) and the pinned-version equality; the server
    remains the final authority and rejects a wrong-version payload with 400
    without closing the lease."""
    if task == "image.classification":
        return _classification(result, job)
    profile = job_profile(job, task)
    field = {"image.embedding": "vector", "face.analysis": "faces", "image.object_detection": "objects",
             "image.ocr": "text", "image.caption": "caption"}.get(task)
    if field == "text" and type(result) is dict and result.keys() == {"text", "lines"}:
        lines = result["lines"]
        if type(lines) is not list or not 1 <= len(lines) <= 256:
            raise PluginError("INFERENCE_FAILED")
        validate_result({"text": result["text"]}, task)
        for line in lines:
            if (type(line) is not dict or line.keys() != {"text", "box", "score"}
                    or type(line["text"]) is not str or not line["text"].strip()
                    or len(line["text"].splitlines()) != 1 or line["text"] != line["text"].strip()):
                raise PluginError("INFERENCE_FAILED")
            _validate_region(line)
        if result["text"] != "\n".join(line["text"] for line in lines):
            raise PluginError("INFERENCE_FAILED")
        return result
    if not field or type(result) is not dict or result.keys() != {field}:
        raise PluginError("INFERENCE_FAILED")
    value = result[field]
    if field in ("text", "caption"):
        limit = 8192 if field == "text" else 1024
        if (type(value) is not str or len(value.encode("utf-16-le")) > limit * 2
                or (field == "caption" and not value.strip())):
            raise PluginError("INFERENCE_FAILED")
    elif field == "vector":
        _vector(value, profile)
    else:
        if type(value) is not list or len(value) > (MAX_FRAME_CANDIDATES if field == "faces" else 64):
            raise PluginError("INFERENCE_FAILED")
        keys = {"box", "score", "label"} if field == "objects" else {"box", "score", "vector", "quality"}
        for item in value:
            if type(item) is not dict or item.keys() != keys:
                raise PluginError("INFERENCE_FAILED")
            _validate_region(item)
            if field == "objects":
                _label_value(item["label"], item["score"])
            else:
                _validate_face(item, profile)
    return result


def _label_value(label, score):
    """One trimmed printable label + finite 0..1 score; returns (label, folded)."""
    if type(label) is not str or type(score) not in (int, float) or not 0 <= score <= 1 or not math.isfinite(score):
        raise PluginError("INFERENCE_FAILED")
    label = unicodedata.normalize("NFC", label).strip()
    if (any(unicodedata.category(c) in ("Cc", "Cf", "Cs", "Zl", "Zp") for c in label)
            or not 1 <= len(label.encode("utf-16-le")) // 2 <= 80):
        raise PluginError("INFERENCE_FAILED")
    return label, unicodedata.normalize("NFKC", label).lower()


def _labels(result):
    """Flat labels — retained only for object-detection label hygiene."""
    if type(result) is not dict or result.keys() != {"labels"}:
        raise PluginError("INFERENCE_FAILED")
    labels = result["labels"]
    if type(labels) is not list or not 1 <= len(labels) <= 64:
        raise PluginError("INFERENCE_FAILED")
    normalized, seen = [], set()
    for item in labels:
        if type(item) is not dict or item.keys() != {"label", "score"}:
            raise PluginError("INFERENCE_FAILED")
        label, folded = _label_value(item["label"], item["score"])
        if folded in seen:
            raise PluginError("INFERENCE_FAILED")
        seen.add(folded)
        normalized.append({"label": label, "score": item["score"]})
    return {"labels": normalized}


def _classification(result, job):
    """Hierarchical taxonomy result: {taxonomyVersion, labels:[root…]}.

    Taxonomy-independent rules always run (exact shape, 1..12 roots, ≤4
    children per root, ≤64 total nodes, per-level case-folded duplicates).
    When the runner attached the pinned catalogue (``job._taxonomy``), the
    full semantic check runs too: master labels only (case-sensitive),
    requiresChild roots emit ≥1 child, and the terminal fallback stands
    alone. The payload's taxonomyVersion must equal the version pinned on
    the claimed job whenever the job carries one."""
    if type(result) is not dict or result.keys() != {"taxonomyVersion", "labels"}:
        raise PluginError("INFERENCE_FAILED")
    version = result["taxonomyVersion"]
    if type(version) is not int or version < 1:
        raise PluginError("INFERENCE_FAILED")
    pinned = getattr(job, "taxonomy_version", None)
    doc = getattr(job, "_taxonomy", None) if job is not None else None
    if doc is not None:
        if version != doc["version"]:
            raise PluginError("INFERENCE_FAILED")
    elif pinned is not None and version != pinned:
        raise PluginError("INFERENCE_FAILED")
    labels = result["labels"]
    max_roots = doc["maxRoots"] if doc else 12
    max_children = doc["maxChildrenPerRoot"] if doc else 4
    max_nodes = doc["maxNodesPerImage"] if doc else 64
    if type(labels) is not list or not 1 <= len(labels) <= max_roots:
        raise PluginError("INFERENCE_FAILED")
    roots_by_label = {r["label"]: r for r in doc["roots"]} if doc else None
    terminal_label = next((r["label"] for r in doc["roots"] if r.get("terminal")), None) if doc else None
    normalized, seen_roots, total = [], set(), 0
    for item in labels:
        if type(item) is not dict or not set(item) <= {"label", "score", "children"} \
                or not {"label", "score"} <= set(item):
            raise PluginError("INFERENCE_FAILED")
        label, folded = _label_value(item["label"], item["score"])
        if folded in seen_roots:
            raise PluginError("INFERENCE_FAILED")
        seen_roots.add(folded)
        total += 1
        children = item.get("children", [])
        if type(children) is not list or len(children) > max_children:
            raise PluginError("INFERENCE_FAILED")
        root_node = roots_by_label.get(label) if roots_by_label else None
        if doc is not None and root_node is None:
            raise PluginError("INFERENCE_FAILED")
        child_labels = {c["label"] for c in root_node["children"]} if root_node else None
        clean_children, seen_children = [], set()
        for child in children:
            if type(child) is not dict or child.keys() != {"label", "score"}:
                raise PluginError("INFERENCE_FAILED")
            clabel, cfolded = _label_value(child["label"], child["score"])
            if cfolded in seen_children:
                raise PluginError("INFERENCE_FAILED")
            seen_children.add(cfolded)
            if child_labels is not None and clabel not in child_labels:
                raise PluginError("INFERENCE_FAILED")
            total += 1
            clean_children.append({"label": clabel, "score": child["score"]})
        if root_node is not None:
            if root_node["requiresChild"] and not clean_children:
                raise PluginError("INFERENCE_FAILED")
            if root_node.get("terminal") and clean_children:
                raise PluginError("INFERENCE_FAILED")
        entry = {"label": label, "score": item["score"]}
        if clean_children:
            entry["children"] = clean_children
        elif "children" in item:
            entry["children"] = []
        normalized.append(entry)
    if total > max_nodes:
        raise PluginError("INFERENCE_FAILED")
    if terminal_label is not None and len(normalized) > 1 \
            and any(e["label"] == terminal_label for e in normalized):
        raise PluginError("INFERENCE_FAILED")
    return {"taxonomyVersion": version, "labels": normalized}


def _transient(error):
    if isinstance(error, StorageError):
        return error.transient or error.generation
    return isinstance(error, TransportError) or isinstance(error, ApiError) and error.transient


def _with_taxonomy(client, job):
    """Attach the pinned catalogue to a classification job when available.

    The worker API serves the current catalogue only; when a queued job pins
    an older version the SDK keeps validating every taxonomy-independent rule
    and leaves semantic validation to the server. A transient catalogue fetch
    failure must not turn an otherwise runnable job into a failure."""
    if job.task != "image.classification":
        return job
    version = getattr(job, "taxonomy_version", None)
    if type(version) is not int or version < 1:
        return job
    doc = getattr(job, "_taxonomy", None)
    if isinstance(doc, dict) and doc.get("version") == version:
        return job
    try:
        getter = getattr(client, "taxonomy_for", None)
        if callable(getter):
            doc = getter(version)
        else:
            getter = getattr(client, "taxonomy", None)
            doc = getter() if callable(getter) else None
    except WorkerError:
        doc = None
    if isinstance(doc, dict) and doc.get("version") == version:
        return replace(job, _taxonomy=doc)
    return job


class LeaseKeeper:
    def __init__(self, client, lease):
        self.client = client
        self.lease = lease
        self.expires = lease.expires
        self._renew_until = time.monotonic() + MAX_LOCAL_LEASE_SECONDS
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
        return self._lost.is_set() or min(self.expires, self._renew_until) <= time.monotonic()

    def _maintain(self):
        heartbeat_due = time.monotonic() + HEARTBEAT_INTERVAL
        delay = RENEW_INTERVAL
        while not self.lost:
            now = time.monotonic()
            if (self._end.wait(min(delay, max(1, self.expires - now - 40), max(0, self._renew_until - now)))
                    or self.lost):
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


_LOG_VALUE_LIMIT = 500
_LOG_URL = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://\S+")
_LOG_CREDENTIAL = re.compile(
    r"(?i)\b(password|passwd|pwd|secret|token|credential|api[_-]?key|access[_-]?key|"
    r"authorization|auth|bearer|cookie|session)\b(\s*[:=]\s*|\s+)\S+"
)
_LOG_BEARER = re.compile(r"(?i)\b(bearer|basic)\s+\S+")
_LOG_LONG_TOKEN = re.compile(r"[A-Za-z0-9+/=_-]{80,}")
_LOG_SENSITIVE = re.compile(r"\S*(?:credential|secret|passwd|password)\S*", re.IGNORECASE)
_LOG_CONTROLS = re.compile(r"[\x00-\x1f\x7f]+")


def _sanitize_log_value(text):
    try:
        cleaned = _LOG_CONTROLS.sub(" ", str(text))
        cleaned = "".join(
            char if unicodedata.category(char) not in ("Cc", "Cf", "Cs", "Zl", "Zp") else " "
            for char in cleaned
        )
        cleaned = _LOG_URL.sub("[url]", cleaned)
        cleaned = _LOG_BEARER.sub(r"\1 [redacted]", cleaned)
        cleaned = _LOG_CREDENTIAL.sub(r"\1=[redacted]", cleaned)
        cleaned = _LOG_LONG_TOKEN.sub("[redacted]", cleaned)
        cleaned = _LOG_SENSITIVE.sub("[redacted]", cleaned)
        return " ".join(cleaned.split())[:_LOG_VALUE_LIMIT]
    except Exception:
        return "[unavailable]"


def _describe_error(error):
    if error is None:
        return ""
    parts = []
    seen = set()
    current = error
    while current is not None and id(current) not in seen and len(parts) < 8:
        seen.add(id(current))
        try:
            name = type(current).__name__
            message = str(current)
        except Exception:
            name, message = "unknown", ""
        text = name + (": " + message if message.strip() else "")
        parts.append(_sanitize_log_value(text))
        try:
            following = current.__cause__
            if following is None and not current.__suppress_context__:
                following = current.__context__
        except Exception:
            following = None
        current = following
    if not parts:
        return ""
    try:
        if isinstance(error, PluginError) and str(error) == getattr(error, "code", None):
            parts = parts[1:]
            if not parts:
                return ""
    except Exception:
        pass
    return " <- ".join(parts)


def _log_job_failure(lease, code, error=None):
    try:
        job = getattr(lease, "job", None)
        task = getattr(job, "task", None) if job is not None else None
        task = _sanitize_log_value(task) if type(task) is str else ""
        detail = _describe_error(error)
        fields = [f"task={task}" if task else "task=?", f"code={code}"]
        if detail:
            fields.append(f"error={detail}")
        print(("job failed " + " ".join(fields))[:800], file=sys.stderr, flush=True)
    except Exception:
        pass


def _report_failure(client, lease, keeper, code, error=None):
    if keeper.lost:
        return "lease lost"
    _log_job_failure(lease, code, error)
    client.fail(lease, code, code == "TEMPORARY")
    return "job failed"


def _validate_observations(region, index, frame_count, *, highest_score_required):
    observations = region.pop('observations')
    if type(observations) is not list or not 2 <= len(observations) <= frame_count:
        raise PluginError('INFERENCE_FAILED')
    frames = set()
    for observation in observations:
        if type(observation) is not dict or observation.keys() != {'frameIndex', 'box', 'score'}:
            raise PluginError('INFERENCE_FAILED')
        _validate_region(observation)
        frame = observation['frameIndex']
        if (type(frame) is not int or not 0 <= frame < frame_count or frame in frames
                or highest_score_required and observation['score'] > region['score']):
            raise PluginError('INFERENCE_FAILED')
        frames.add(frame)
    if {'frameIndex': index, 'box': region['box'], 'score': region['score']} not in observations:
        raise PluginError('INFERENCE_FAILED')


def _validate_assembled_result(result, job, frame_count):
    profile = job_profile(job, job.task)
    if type(frame_count) is not int or not 1 <= frame_count <= frame_limit(profile):
        raise PluginError('INVALID_INPUT')
    for field in ('faces', 'objects', 'lines'):
        if field not in result:
            continue
        if field == 'faces' and len(result[field]) > profile.max_faces:
            raise PluginError('INFERENCE_FAILED')
        regions = []
        for item in result[field]:
            region = item.copy()
            index = region.pop('frameIndex', None)
            if type(index) is not int or not 0 <= index < frame_count:
                raise PluginError('INFERENCE_FAILED')
            if field in ('faces', 'objects') and 'observations' in region:
                _validate_region(region)
                _validate_observations(region, index, frame_count,
                                       highest_score_required=field == 'objects')
            regions.append(region)
        validate_result({**result, field: regions}, job.task, job)
        return result
    return validate_result(result, job.task, job)


def _infer_frames(frames, job, plugin):
    profile = job_profile(job, job.task)
    # WHY: Input defects are decided centrally in input_policy: tasks with a
    # legitimate empty result (face analysis) skip bad frames and complete
    # empty instead of failing into a retry loop; other tasks stay strict.
    if len(frames) == 0:
        empty = empty_result(job.task)
        if empty is not None:
            return validate_result(empty, job.task, job)
    if not 1 <= len(frames) <= frame_limit(profile):
        raise PluginError('INVALID_INPUT')
    if job.task == 'image.caption':
        frames = frames[:1]
    if job.task == 'image.classification' and len(frames) > 1:
        classify = getattr(plugin, '__dict__', {}).get('classify_frames')
        if classify is not None:
            return validate_result(classify(frames, job), job.task, job)
    results = []
    inferred = 0
    for frame in frames:
        try:
            raw = plugin(frame, job)
        except PluginError as error:
            if not should_skip_frame(job.task, error):
                raise
            results.append(validate_result(empty_result(job.task), job.task, job))
            continue
        results.append(validate_result(raw, job.task, job))
        inferred += 1
    if inferred == 0:
        empty = empty_result(job.task)
        if empty is not None:
            return validate_result(empty, job.task, job)
    result = aggregate(results, job)
    # Validate the assembled result without permitting plugins to supply frame IDs.
    return _validate_assembled_result(result, job, len(frames))


def _face_track_rank(face):
    return (math.fsum(face['quality'][key] for key in QUALITY_FIELDS),
            face['score'], -face['frameIndex'])


def _budget_completion_size(result, job=None, frame_count=None):
    if len(encode_json(completion_envelope(result))) <= MAX_COMPLETION_BYTES:
        return result, 0
    profile = job_profile(job, job.task) if job is not None else None
    if (not is_adaptive_face(profile) or type(frame_count) is not int or frame_count < 1
            or type(result) is not dict or result.keys() != {'faces'}
            or type(result['faces']) is not list or not result['faces']):
        raise PluginError('INFERENCE_FAILED')

    _validate_assembled_result(result, job, frame_count)
    faces = result['faces'][:]
    reductions = 0
    while len(faces) > 1:
        lowest = min(range(len(faces)), key=lambda index: _face_track_rank(faces[index]))
        faces.pop(lowest)
        reductions += 1
        reduced = {'faces': faces}
        _validate_assembled_result(reduced, job, frame_count)
        if len(encode_json(completion_envelope(reduced))) <= MAX_COMPLETION_BYTES:
            return reduced, reductions
    raise PluginError('INFERENCE_FAILED')


def _check_completion_size(result, job=None, frame_count=None):
    fitted, _ = _budget_completion_size(result, job, frame_count)
    return fitted


def process_job(client, lease, plugin):
    keeper = LeaseKeeper(client, lease)
    keeper.start()
    try:
        if keeper.lost:
            return "lease lost"
        try:
            frames = client.frames(lease, deadline=lambda: keeper.expires, cancelled=lambda: keeper.lost)
        except LeaseLost:
            return "lease lost"
        except InvalidPreview as error:
            return _report_failure(client, lease, keeper, "INVALID_INPUT", error)
        except StorageError as error:
            code = "TEMPORARY" if _transient(error) else "INVALID_INPUT"
            return _report_failure(client, lease, keeper, code, error)
        except WorkerError as error:
            if _transient(error):
                return _report_failure(client, lease, keeper, "TEMPORARY", error)
            if isinstance(error, ApiError) and error.status in (413, 415, 422):
                return _report_failure(client, lease, keeper, "INVALID_INPUT", error)
            raise
        if keeper.lost:
            return "lease lost"
        try:
            job = _with_taxonomy(client, lease.job)
            result = _run_inference(frames, job, plugin, lost=lambda: keeper.lost)
        except LeaseLost:
            return "lease lost"
        except WorkTimeout:
            return _report_failure(client, lease, keeper, "TEMPORARY")
        except PluginError as error:
            code = getattr(error, "code", None)
            if type(code) is not str or code not in (
                "UNSUPPORTED", "INVALID_INPUT", "TEMPORARY", "INFERENCE_FAILED"
            ):
                code = "INFERENCE_FAILED"
            return _report_failure(client, lease, keeper, code, error)
        except (Exception, SystemExit) as error:
            return _report_failure(client, lease, keeper, "INFERENCE_FAILED", error)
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


def _run_inference(frames, job, plugin, lost):
    deadline = time.monotonic() + ADMISSION_SECONDS

    def check_inline_admission():
        if lost():
            raise LeaseLost()
        if time.monotonic() >= deadline:
            raise WorkTimeout()

    managed = isinstance(plugin, InferenceProcess)
    lane = plugin.admit(lost) if managed else nullcontext(check_inline_admission)
    with lane as check_admission:
        with host_slot(job.task, lost=check_admission):
            check_admission()
            if managed:
                return plugin.infer(frames, job, lost)
            return _check_completion_size(_infer_frames(frames, job, plugin), job, len(frames))


def run(client, plugin, once):
    if not once:
        # WHY: systemd stops workers with SIGTERM, not SIGINT. Route it
        # through the KeyboardInterrupt path in process_job so an in-flight
        # lease is released instead of abandoned to expiry.
        def _raise_keyboard_interrupt(_signum, _frame):
            raise KeyboardInterrupt

        try:
            signal.signal(signal.SIGTERM, _raise_keyboard_interrupt)
        except (ValueError, OSError):
            pass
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
