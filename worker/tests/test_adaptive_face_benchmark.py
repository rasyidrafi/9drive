"""Opt-in offline YuNet + EdgeFace benchmark.

Run the standard test with the service guard from worker/:
  ../scripts/safe-check.sh python3 -m unittest tests.test_adaptive_face_benchmark -v

Set NINE_DRIVE_ADAPTIVE_FACE_RUN=1 and the manifest, asset-root, result-file,
and model-directory variables below to perform real inference. Generate the
manifest and clips first, and provide already installed model files plus both
trusted release locks; this test never downloads or creates those inputs.
The result path must be a new file outside both Git worktrees. The benchmark
compares production sampling/selection and SDK aggregation, then runs the
production People matcher in isolated in-memory profile spaces. Score the
saved run with the fixture scorer; omit --include-blind until that split is
released for evaluation.

  NINE_DRIVE_ADAPTIVE_FACE_MANIFEST=/local/generated/manifest.json
  NINE_DRIVE_ADAPTIVE_FACE_ASSETS=/local/generated/assets
  NINE_DRIVE_ADAPTIVE_FACE_RESULTS=/local/generated/results.json
  NINE_DRIVE_REAL_MODELS_DIR=/local/models

  ../scripts/safe-check.sh python3 -m unittest tests.test_adaptive_face_benchmark -v
  ../scripts/safe-check.sh python3 ../backend/tests/ai/fixtures/adaptive-face/score.py \
    --manifest /local/generated/manifest.json --results /local/generated/results.json
"""

from __future__ import annotations

from collections import defaultdict, deque
from copy import deepcopy
import base64
import hashlib
import importlib
import json
import math
import os
from pathlib import Path
import resource
import shutil
import subprocess
import sys
import time
import unittest

from nine_drive_worker import Job
from nine_drive_worker.client import MAX_COMPLETION_BYTES, completion_envelope, encode_json
from nine_drive_worker.runner import _budget_completion_size, _infer_frames

HERE = Path(__file__).resolve().parent
WORKER = HERE.parent
APPLICATION = WORKER.parent
DEPLOYMENT = APPLICATION.parent
BACKEND = APPLICATION / "backend"
BRIDGE = "tests/ai/adaptive-face-benchmark.ts"
VARIANTS = ("v1", "v1-limit8", "v2")
FACE_V2 = ("face.analysis", "nine-drive/yunet-edgeface-s-gamma", "yunet23mar-edgeface-s-gamma-v2")
BOX_IOU_THRESHOLD = 0.5
MAX_FRAME_BYTES = 2 * 1024 * 1024
MAX_REQUEST_BINARY_BYTES = int(8.5 * 1024 * 1024)
MAX_REQUEST_BODY_BYTES = 12 * 1024 * 1024


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _outside_worktrees(path: Path) -> bool:
    resolved = path.resolve()
    return not any(resolved == root or root in resolved.parents for root in (APPLICATION, DEPLOYMENT))


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _manifest(path: Path, assets: Path) -> tuple[dict, bytes, list[dict]]:
    raw = path.read_bytes()
    document = json.loads(raw.decode("utf-8"))
    _require(type(document) is dict and document.get("schemaVersion") == 1, "Unsupported benchmark manifest")
    _require(document.get("label") == "adaptive-face-offline-reconstruction", "Unexpected fixture manifest label")
    recipe_path = APPLICATION / "backend/tests/ai/fixtures/adaptive-face/recipe.json"
    recipe_bytes = recipe_path.read_bytes()
    _require(document.get("recipeSha256") == _sha256(recipe_bytes), "Fixture recipe digest mismatch")
    _require(document.get("recipe") == json.loads(recipe_bytes.decode("utf-8")), "Fixture recipe data mismatch")
    provenance = document.get("provenance")
    _require(type(provenance) is dict, "Fixture provenance is missing")
    generator_path = APPLICATION / "backend/tests/ai/fixtures/adaptive-face/generate.py"
    _require(provenance.get("generatorSha256") == _sha256(generator_path.read_bytes()),
             "Fixture generator digest mismatch")
    crops = provenance.get("cropsInOrder")
    _require(type(crops) is list and len(crops) == 6, "Manifest must pin six ordered synthetic crops")
    _require([row.get("subjectId") for row in crops if type(row) is dict] ==
             [f"crop-{index}" for index in range(6)], "Crop subject order is invalid")
    crop_hashes = [row.get("sha256") for row in crops if type(row) is dict]
    _require(all(type(value) is str and len(value) == 64 for value in crop_hashes) and
             len(set(crop_hashes)) == 6, "Crop digests are invalid or not distinct")
    model_hashes = provenance.get("modelHashes")
    _require(type(model_hashes) is dict and set(model_hashes) == {"yunet", "edgeface"} and
             all(type(value) is str and len(value) == 64 for value in model_hashes.values()),
             "Manifest model digests are invalid")
    cases = document.get("cases")
    _require(type(cases) is list, "Manifest cases are missing")
    expected_counts = {"dev": 54, "validation": 24, "blind": 24, "control": 3}
    counts = {split: sum(type(case) is dict and case.get("split") == split for case in cases)
              for split in expected_counts}
    _require(counts == expected_counts and document.get("caseCounts") == expected_counts,
             "Manifest case counts differ from the pinned corpus")
    control_formats = [case.get("format") for case in cases
                       if type(case) is dict and case.get("split") == "control"]
    _require({fmt: control_formats.count(fmt) for fmt in ("gif", "webp", "mp4")} ==
             {"gif": 1, "webp": 1, "mp4": 1}, "Manifest must include one zero-event control per format")

    root = assets.resolve()
    _require(root.is_dir() and _outside_worktrees(root), "Generated assets must be outside both Git worktrees")
    seen: set[str] = set()
    for case in cases:
        _require(type(case) is dict, "Invalid fixture case")
        case_id, relative = case.get("caseId"), case.get("asset")
        _require(type(case_id) is str and case_id not in seen, "Duplicate or invalid case ID")
        seen.add(case_id)
        _require(type(relative) is str and not Path(relative).is_absolute(), "Invalid local fixture asset path")
        asset = (root / relative).resolve()
        _require(root == asset or root in asset.parents, "Fixture asset escaped the supplied asset root")
        data = asset.read_bytes()
        _require(case.get("clipSha256") == _sha256(data), "Fixture clip digest mismatch")
        _require(case.get("clipBytes") == len(data), "Fixture clip size mismatch")
        _require(case.get("format") in ("gif", "webp", "mp4"), "Unsupported fixture media format")
        duration = case.get("durationMs")
        _require(type(duration) is int and duration > 0, "Fixture duration is missing")
        timestamps = case.get("frameTimestampsMs")
        _require(type(timestamps) is list and timestamps and all(type(value) is int for value in timestamps),
                 "Fixture presentation timestamps are invalid")
        _require(timestamps == sorted(timestamps) and all(0 <= value < duration for value in timestamps),
                 "Fixture presentation timestamps are not ordered inside the clip")
        events = case.get("events")
        _require(type(events) is list and
                 ((case.get("split") == "control" and not events) or
                  (case.get("split") != "control" and bool(events))),
                 "Fixture event labels do not match the split")
        for event in events:
            _require(type(event) is dict and type(event.get("startMs")) is int and
                     type(event.get("endMs")) is int and event["startMs"] < event["endMs"],
                     "Invalid half-open fixture event interval")
            _require(event["endMs"] <= duration and type(event.get("boxes")) is list and
                     len(event["boxes"]) == 4, "Fixture event boxes or duration are invalid")
    return document, raw, cases


def _active_boxes(case: dict, timestamp_ms: int) -> list[dict]:
    return [box for event in case["events"]
            if event["startMs"] <= timestamp_ms < event["endMs"]
            for box in event["boxes"]]


def _hit(case: dict, timestamps: list[int]) -> bool:
    return any(event["startMs"] <= timestamp < event["endMs"]
               for timestamp in timestamps for event in case["events"])


def _selection_hits(case: dict, sampled: list[int], selected: list[int], delivered: list[int]) -> tuple[bool, bool, bool]:
    return _hit(case, sampled), _hit(case, selected), _hit(case, delivered)


def _matched_group_event_hit(case: dict, frames: list[dict]) -> bool:
    return any(
        len(_active_boxes(case, frame["timestampMs"])) >= 4 and
        sum("matchedBoxIndex" in detection for detection in frame["detections"]) >= 4
        for frame in frames
    )


def _pixel_box(box: list[float], width: int, height: int) -> list[float]:
    return [box[0] * width, box[1] * height, (box[2] - box[0]) * width, (box[3] - box[1]) * height]


def _xywh_iou(left: list[float], right: list[float]) -> float:
    x1, y1 = max(left[0], right[0]), max(left[1], right[1])
    x2 = min(left[0] + left[2], right[0] + right[2])
    y2 = min(left[1] + left[3], right[1] + right[3])
    overlap = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    union = left[2] * left[3] + right[2] * right[3] - overlap
    return overlap / union if union > 0 else 0.0


def _one_to_one(detections: list[list[float]], expected: list[list[float]]) -> list[tuple[int, int, float]]:
    edges = [
        [index for index, detection in enumerate(detections)
         if _xywh_iou(box, detection) >= BOX_IOU_THRESHOLD]
        for box in expected
    ]
    detection_owner = [-1] * len(detections)

    def augment(expected_index: int, visited: set[int]) -> bool:
        for detection_index in edges[expected_index]:
            if detection_index in visited:
                continue
            visited.add(detection_index)
            owner = detection_owner[detection_index]
            if owner < 0 or augment(owner, visited):
                detection_owner[detection_index] = expected_index
                return True
        return False

    for index in range(len(expected)):
        augment(index, set())
    return sorted(
        (detection_index, expected_index, _xywh_iou(detections[detection_index], expected[expected_index]))
        for detection_index, expected_index in enumerate(detection_owner) if expected_index >= 0
    )


def _box_iou_normalized(left: list[float], right: list[float]) -> float:
    return _xywh_iou([left[0], left[1], left[2] - left[0], left[3] - left[1]],
                     [right[0], right[1], right[2] - right[0], right[3] - right[1]])


def _attach_track_ids(result: dict, frame_results: list[dict]) -> list[str]:
    ids: list[str] = []
    used: set[tuple[int, int]] = set()
    for track_index, face in enumerate(result["faces"]):
        track_id = f"track-{track_index}"
        ids.append(track_id)
        observations = face.get("observations")
        if not observations:
            observations = [{"frameIndex": face["frameIndex"], "box": face["box"], "score": face["score"]}]
        for observation in observations:
            frame_index = observation["frameIndex"]
            if not 0 <= frame_index < len(frame_results):
                continue
            matches = []
            for detection_index, detection in enumerate(frame_results[frame_index]["faces"]):
                if (frame_index, detection_index) in used:
                    continue
                overlap = _box_iou_normalized(observation["box"], detection["box"])
                if overlap >= 0.999999:
                    matches.append((overlap, detection_index))
            if matches:
                _overlap, detection_index = max(matches)
                used.add((frame_index, detection_index))
                frame_results[frame_index]["faces"][detection_index]["trackId"] = track_id
    return ids


def _rss_peak_bytes() -> int:
    value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(value if sys.platform == "darwin" else value * 1024)


def _load_models(models_dir: Path, expected_hashes: dict):
    os.environ["NINE_DRIVE_REAL_MODELS_DIR"] = str(models_dir)
    sys.path.insert(0, str(WORKER))
    sys.path.insert(0, str(WORKER / "examples/real_models"))
    from nine_drive_worker.edgeface import KEY
    import real_models
    real_models = importlib.reload(real_models)
    from face_artifacts import EDGEFACE_FILE, RELEASE_LOCK, YUNET_FILE, release_digest

    _require((models_dir / YUNET_FILE).is_file() and (models_dir / EDGEFACE_FILE).is_file(),
             "Pinned local face model files are unavailable")
    actual_hashes = {
        "yunet": _sha256((models_dir / YUNET_FILE).read_bytes()),
        "edgeface": _sha256((models_dir / EDGEFACE_FILE).read_bytes()),
    }
    _require(actual_hashes == expected_hashes, "Local model hashes do not match the fixture manifest")
    _require(RELEASE_LOCK.is_file(), "Trusted v2 release lock is required")
    _require(release_digest() == actual_hashes["edgeface"],
             "Trusted model release locks do not match the local artifact")
    return real_models, KEY, actual_hashes


def _infer_variant(frames: list[tuple[int, bytes]], job: Job, real_models) -> tuple[list[dict], dict, float, float, int, int]:
    raw_results: list[dict] = []
    inference_started = time.perf_counter()
    for _timestamp_ms, preview in frames:
        raw_results.append(real_models.process(preview, job))
    inference_ms = (time.perf_counter() - inference_started) * 1000

    pending: dict[str, deque[dict]] = defaultdict(deque)
    for preview, result in zip((entry[1] for entry in frames), raw_results):
        pending[_sha256(preview)].append(result)

    def cached_real_plugin(preview: bytes, _job: Job) -> dict:
        queue = pending.get(_sha256(preview))
        if not queue:
            raise RuntimeError("SDK requested a preview outside the production delivery set")
        return deepcopy(queue.popleft())

    tracking_started = time.perf_counter()
    aggregated = _infer_frames([preview for _timestamp_ms, preview in frames], job, cached_real_plugin)
    aggregated, reductions = _budget_completion_size(aggregated, job, len(frames))
    tracking_ms = (time.perf_counter() - tracking_started) * 1000
    completion_bytes = len(encode_json(completion_envelope(aggregated)))
    if completion_bytes > MAX_COMPLETION_BYTES:
        raise ValueError("SDK completion budget was exceeded")
    return raw_results, aggregated, inference_ms, tracking_ms, reductions, completion_bytes


def _case_run(case: dict, selection: dict, variant: str, job: Job, real_models, model_hashes: dict) -> dict:
    delivered: list[tuple[int, bytes]] = []
    for frame in selection.get("delivered", []):
        encoded = frame.get("encodedBase64")
        timestamp = frame.get("timestampMs")
        if type(encoded) is not str or type(timestamp) is not int:
            raise ValueError("Invalid production delivery frame")
        delivered.append((timestamp, base64.b64decode(encoded, validate=True)))
    reachable = selection.get("reachableDisplays")
    short_animation = case["format"] in ("gif", "webp") and type(reachable) is int and reachable <= 12
    frame_limit = 12 if variant == "v2" and short_animation else 8 if variant == "v2" else 8 if variant == "v1-limit8" else 4
    candidate_limit = 12 if variant == "v2" else 8 if variant == "v1-limit8" else 4
    if not delivered or len(delivered) > frame_limit:
        raise ValueError("Production delivery frame count is outside the benchmark bounds")

    raw_results, aggregated, inference_ms, tracking_ms, completion_reductions, completion_bytes = _infer_variant(
        delivered, job, real_models
    )
    frame_results = [
        {"case": case, "timestampMs": timestamp, "width": case["width"], "height": case["height"],
         "faces": deepcopy(result.get("faces", []))}
        for (timestamp, _preview), result in zip(delivered, raw_results)
    ]
    track_ids = _attach_track_ids(aggregated, frame_results)
    frame_rows: list[dict] = []
    matched_boxes = 0
    expected_box_observations = 0
    four_detection_hit = False
    control_frames = 0
    control_false_positive_frames = 0
    control_false_positive_detections = 0
    for frame_index, ((timestamp_ms, _preview), result) in enumerate(zip(delivered, frame_results)):
        detections = []
        for face in result["faces"]:
            detections.append({
                "box": _pixel_box(face["box"], case["width"], case["height"]),
                "score": face["score"],
                "trackId": face.get("trackId"),
            })
        expected = _active_boxes(case, timestamp_ms)
        pairs = _one_to_one([row["box"] for row in detections], [row["box"] for row in expected])
        for detection_index, expected_index, _iou in pairs:
            detections[detection_index]["matchedBoxIndex"] = expected_index
        matched_boxes += len(pairs)
        expected_box_observations += len(expected)
        if expected and len(detections) >= 4:
            four_detection_hit = True
        if not expected:
            control_frames += 1
            if detections:
                control_false_positive_frames += 1
                control_false_positive_detections += len(detections)
        frame_rows.append({"frameIndex": frame_index, "timestampMs": timestamp_ms, "detections": detections})

    sampled_times = selection.get("sampledTimestampsMs")
    selected_times = selection.get("candidateTimestampsMs")
    if (type(sampled_times) is not list or any(type(value) is not int for value in sampled_times) or
            type(selected_times) is not list or any(type(value) is not int for value in selected_times)):
        raise ValueError("Invalid production sample or candidate timestamps")
    if (len(selected_times) > candidate_limit or
            any(value < 0 or value >= case["durationMs"] for value in sampled_times + selected_times)):
        raise ValueError("Production candidate count is outside the benchmark bounds")
    candidate_hit, selected_candidate_hit, delivered_hit = _selection_hits(
        case, sampled_times, selected_times, [timestamp for timestamp, _preview in delivered]
    )
    subject_tracks: dict[str, set[str]] = defaultdict(set)
    track_subjects: dict[str, set[str]] = defaultdict(set)
    for frame in frame_rows:
        expected = _active_boxes(case, frame["timestampMs"])
        for detection in frame["detections"]:
            expected_index = detection.get("matchedBoxIndex")
            track_id = detection.get("trackId")
            if expected_index is not None and track_id is not None:
                subject = expected[expected_index]["subjectId"]
                subject_tracks[subject].add(track_id)
                track_subjects[track_id].add(subject)
    cross_subject_track_merges = sum(max(0, len(subjects) - 1) for subjects in track_subjects.values())
    fragmentation = sum(max(0, len(tracks) - 1) for tracks in subject_tracks.values())
    matched_group_hit = _matched_group_event_hit(case, frame_rows)
    stage_miss = (None if not case["events"] else
                  "candidate" if not candidate_hit else
                  "selection" if not selected_candidate_hit else
                  "delivery" if not delivered_hit else
                  "detector" if not four_detection_hit else
                  "localization" if not matched_group_hit else None)
    people_membership = [{"trackId": track_id, "personId": None} for track_id in track_ids]
    encoded_bytes = sum(len(preview) for _timestamp, preview in delivered)
    if any(len(preview) > MAX_FRAME_BYTES for _timestamp, preview in delivered):
        raise ValueError("Production delivery exceeded the per-frame byte budget")
    body_bytes = encoded_bytes if len(delivered) == 1 else (
        13 + 3 * len(delivered) - 1 + sum(4 * math.ceil(len(preview) / 3) for _timestamp, preview in delivered)
    )
    if encoded_bytes > MAX_REQUEST_BINARY_BYTES or body_bytes > MAX_REQUEST_BODY_BYTES:
        raise ValueError("Production delivery exceeded the adaptive-face request budget")

    metrics = {
        "sampleMs": round(float(selection.get("sampleMs", 0)), 3),
        "selectionMs": round(float(selection.get("selectionMs", 0)), 3),
        "rangeCount": int(selection.get("rangeCount", 0)),
        "rangeBytes": int(selection.get("rangeBytes", 0)),
        "truncationReason": selection.get("truncationReason"),
        "inferenceMs": round(inference_ms, 3),
        "trackingMs": round(tracking_ms, 3),
        "endToEndMs": round(float(selection.get("sampleMs", 0)) +
                             float(selection.get("selectionMs", 0)) + inference_ms + tracking_ms, 3),
        "sampledCount": len(sampled_times),
        "candidateCount": len(selected_times),
        "deliveredCount": len(delivered),
        "deliveredBytes": encoded_bytes,
        "requestBodyBytes": body_bytes,
        "completionBytes": completion_bytes,
        "detectedFaces": sum(len(result.get("faces", [])) for result in raw_results),
        "finalTrackCount": len(track_ids),
        "completionTrackReductions": completion_reductions,
        "boxMatches": matched_boxes,
        "expectedBoxObservations": expected_box_observations,
        "unmatchedEventDetections": sum(
            len(frame["detections"]) - sum("matchedBoxIndex" in detection for detection in frame["detections"])
            for frame in frame_rows if _active_boxes(case, frame["timestampMs"])
        ),
        "controlFrames": control_frames,
        "controlFalsePositiveFrames": control_false_positive_frames,
        "controlFalsePositiveDetections": control_false_positive_detections,
        "crossSubjectTrackMerges": cross_subject_track_merges,
        "trackFragmentation": fragmentation,
        "candidateHit": candidate_hit,
        "selectedCandidateHit": selected_candidate_hit,
        "deliveredHit": delivered_hit,
        "fourDetectionsHit": four_detection_hit,
        "matchedGroupEventHit": matched_group_hit,
        "missStage": stage_miss,
        "peakRssBytes": _rss_peak_bytes(),
    }
    return {
        "caseId": case["caseId"],
        "variant": variant,
        "clipSha256": case["clipSha256"],
        "modelHashes": model_hashes,
        "sampledTimestampsMs": sampled_times,
        "candidateTimestampsMs": sampled_times,
        "selectedCandidateTimestampsMs": selected_times,
        "deliveredFrames": frame_rows,
        "finalTracks": track_ids,
        "peopleMembership": people_membership,
        "metrics": metrics,
        "_peopleTracks": [
            {"caseId": case["caseId"], "trackId": track_id,
             "vector": face["vector"], "quality": face["quality"]}
            for track_id, face in zip(track_ids, aggregated["faces"])
        ],
    }


def _people_identity_metrics(rows: list[dict], by_case: dict[str, dict]) -> dict:
    subject_people: dict[str, set[str]] = defaultdict(set)
    person_subjects: dict[str, set[str]] = defaultdict(set)
    matched_people = 0
    for row in rows:
        person_by_track = {
            membership["trackId"]: membership["personId"]
            for membership in row["peopleMembership"]
        }
        case = by_case[row["caseId"]]
        for frame in row["deliveredFrames"]:
            expected = _active_boxes(case, frame["timestampMs"])
            for detection in frame["detections"]:
                expected_index = detection.get("matchedBoxIndex")
                track_id = detection.get("trackId")
                if (type(expected_index) is not int or not 0 <= expected_index < len(expected) or
                        type(track_id) is not str):
                    continue
                person_id = person_by_track.get(track_id)
                if person_id is None:
                    continue
                subject_id = expected[expected_index]["subjectId"]
                subject_people[subject_id].add(person_id)
                person_subjects[person_id].add(subject_id)
                matched_people += 1
    return {
        "matchedPeopleAssignments": matched_people,
        "peopleSubjectIdentityConflicts": sum(len(people) > 1 for people in subject_people.values()),
        "peopleMergeIdentityConflicts": sum(len(subjects) > 1 for subjects in person_subjects.values()),
    }


def _summaries(cases: list[dict], runs: list[dict]) -> tuple[dict, dict]:
    by_case = {case["caseId"]: case for case in cases}

    def summarize_rows(rows: list[dict]) -> dict:
        metrics = [row["metrics"] for row in rows]
        assigned = [membership for row in rows for membership in row["peopleMembership"]]
        result = {
            "caseCount": len(rows),
            "candidateHits": sum(metric["candidateHit"] for metric in metrics),
            "selectedCandidateHits": sum(metric["selectedCandidateHit"] for metric in metrics),
            "deliveredHits": sum(metric["deliveredHit"] for metric in metrics),
            "fourDetectionHits": sum(metric["fourDetectionsHit"] for metric in metrics),
            "matchedGroupEventHits": sum(metric["matchedGroupEventHit"] for metric in metrics),
            "matchedBoxes": sum(metric["boxMatches"] for metric in metrics),
            "targetBoxesOnDeliveredEventFrames": sum(metric["expectedBoxObservations"] for metric in metrics),
            "unmatchedEventDetections": sum(metric["unmatchedEventDetections"] for metric in metrics),
            "finalTracks": sum(metric["finalTrackCount"] for metric in metrics),
            "peopleAssignedTracks": sum(membership["personId"] is not None for membership in assigned),
            "controlFrames": sum(metric["controlFrames"] for metric in metrics),
            "controlFalsePositiveFrames": sum(metric["controlFalsePositiveFrames"] for metric in metrics),
            "controlFalsePositiveDetections": sum(metric["controlFalsePositiveDetections"] for metric in metrics),
            "trackMergesAcrossSubjects": sum(metric["crossSubjectTrackMerges"] for metric in metrics),
            "trackFragmentation": sum(metric["trackFragmentation"] for metric in metrics),
            "missesByStage": _counts(metric["missStage"] for metric in metrics),
            "missedCaseIdsByStage": {
                stage: [row["caseId"] for row in rows if row["metrics"]["missStage"] == stage]
                for stage in ("candidate", "selection", "delivery", "detector", "localization")
            },
            "peopleMembershipStatus": (
                "available" if rows and all(row.get("peopleMembershipStatus") == "available" for row in rows)
                else "unavailable"
            ),
            "latencyMs": {
                stage: {"p50": _percentile([metric[stage] for metric in metrics], 0.50),
                        "p95": _percentile([metric[stage] for metric in metrics], 0.95)}
                for stage in ("sampleMs", "selectionMs", "inferenceMs", "trackingMs", "endToEndMs")
            },
            "peakRssBytes": {
                "p50": _percentile([metric["peakRssBytes"] for metric in metrics], 0.50),
                "p95": _percentile([metric["peakRssBytes"] for metric in metrics], 0.95),
                "max": max((metric["peakRssBytes"] for metric in metrics), default=0),
            },
            "rangeRequests": {
                "total": sum(metric["rangeCount"] for metric in metrics),
                "p50": _percentile([metric["rangeCount"] for metric in metrics], 0.50),
                "p95": _percentile([metric["rangeCount"] for metric in metrics], 0.95),
            },
            "rangeBytes": sum(metric["rangeBytes"] for metric in metrics),
            "truncationReasons": _counts(metric["truncationReason"] for metric in metrics),
        }
        result.update(_people_identity_metrics(rows, by_case))
        result["controlFalsePositiveFrameRate"] = (
            result["controlFalsePositiveFrames"] / result["controlFrames"] if result["controlFrames"] else 0
        )
        result["controlFalsePositiveDetectionRate"] = (
            result["controlFalsePositiveDetections"] / result["controlFrames"] if result["controlFrames"] else 0
        )
        return result

    summaries: dict[str, dict] = {}
    for variant in VARIANTS:
        rows = [row for row in runs if row["variant"] == variant]
        summaries[variant] = {
            **summarize_rows(rows),
            "formats": {
                fmt: summarize_rows([row for row in rows if by_case[row["caseId"]]["format"] == fmt])
                for fmt in ("gif", "webp", "mp4")
            },
            "splits": {
                split: summarize_rows([row for row in rows if by_case[row["caseId"]]["split"] == split])
                for split in ("dev", "validation", "blind", "control")
            },
            "bySplitFormat": {
                split: {
                    fmt: summarize_rows([row for row in rows
                                         if by_case[row["caseId"]]["split"] == split and
                                         by_case[row["caseId"]]["format"] == fmt])
                    for fmt in ("gif", "webp", "mp4")
                }
                for split in ("dev", "validation", "blind", "control")
            },
            "controls": summarize_rows([
                row for row in rows if by_case[row["caseId"]]["split"] == "control"
            ]),
        }

    event_rows = [row for row in runs if row["variant"] == "v2" and by_case[row["caseId"]]["split"] in ("dev", "validation")]
    validation = [row for row in event_rows if by_case[row["caseId"]]["split"] == "validation"]
    short_groups = [row for row in event_rows
                    if by_case[row["caseId"]].get("caseRecipe", {}).get("kind") == "core-animation" and
                    by_case[row["caseId"]].get("caseRecipe", {}).get("displayCount", 99) <= 12]
    runs_by_key = {(row["caseId"], row["variant"]): row for row in runs}

    def group_regression(predicate) -> dict:
        measured = {}
        for fmt in ("gif", "webp", "mp4"):
            selected_cases = [case for case in cases if case["format"] == fmt and predicate(case)]
            if not selected_cases:
                measured[fmt] = {"status": "unavailable", "denominator": 0,
                                 "v1MatchedGroupEvents": 0, "v2MatchedGroupEvents": 0, "pass": False}
                continue
            v1_hits = sum(runs_by_key[(case["caseId"], "v1")]["metrics"]["matchedGroupEventHit"]
                          for case in selected_cases)
            v1_limit8_hits = sum(runs_by_key[(case["caseId"], "v1-limit8")]["metrics"]["matchedGroupEventHit"]
                                 for case in selected_cases)
            v2_hits = sum(runs_by_key[(case["caseId"], "v2")]["metrics"]["matchedGroupEventHit"]
                          for case in selected_cases)
            measured[fmt] = {"status": "measured", "denominator": len(selected_cases),
                             "v1MatchedGroupEvents": v1_hits,
                             "v1Limit8MatchedGroupEvents": v1_limit8_hits,
                             "v2MatchedGroupEvents": v2_hits,
                             "pass": v2_hits >= v1_hits}
        return measured

    group_regressions = {
        "core": group_regression(lambda case: case["split"] == "dev" and
                                  case.get("caseRecipe", {}).get("kind", "").startswith("core-")),
        "noisy": group_regression(lambda case: case["split"] == "dev" and
                                  case.get("caseRecipe", {}).get("kind", "").startswith("noisy")),
        "validation": group_regression(lambda case: case["split"] == "validation"),
        "blind": group_regression(lambda case: case["split"] == "blind"),
    }
    total78 = {
        "denominator": len(event_rows), "minimum": 74,
        "deliveredHits": sum(row["metrics"]["deliveredHit"] for row in event_rows),
        "fourDetectionHits": sum(row["metrics"]["fourDetectionsHit"] for row in event_rows),
    }
    val24 = {
        "denominator": len(validation), "minimum": 22,
        "deliveredHits": sum(row["metrics"]["deliveredHit"] for row in validation),
        "fourDetectionHits": sum(row["metrics"]["fourDetectionsHit"] for row in validation),
    }
    short_all = sum(row["metrics"]["fourDetectionsHit"] for row in short_groups)
    v2_rows = [row for row in runs if row["variant"] == "v2"]
    completion_sizes = [row["metrics"]["completionBytes"] for row in v2_rows]
    delivery_sizes = [row["metrics"]["deliveredBytes"] for row in v2_rows]
    request_sizes = [row["metrics"]["requestBodyBytes"] for row in v2_rows]
    v2_video_ranges = [row["metrics"]["rangeCount"] for row in v2_rows if by_case[row["caseId"]]["format"] == "mp4"]
    controls = [case for case in cases if case["split"] == "control"]
    control_non_regression = {}
    for fmt in ("gif", "webp", "mp4"):
        v1_control = summarize_rows([
            row for row in runs if row["variant"] == "v1" and
            by_case[row["caseId"]]["split"] in ("dev", "validation", "control") and
            by_case[row["caseId"]]["format"] == fmt
        ])
        v2_control = summarize_rows([
            row for row in runs if row["variant"] == "v2" and
            by_case[row["caseId"]]["split"] in ("dev", "validation", "control") and
            by_case[row["caseId"]]["format"] == fmt
        ])
        control_non_regression[fmt] = {
            "v1ControlFrames": v1_control["controlFrames"],
            "v2ControlFrames": v2_control["controlFrames"],
            "v1FalsePositiveFrames": v1_control["controlFalsePositiveFrames"],
            "v2FalsePositiveFrames": v2_control["controlFalsePositiveFrames"],
            "v1FalsePositiveDetections": v1_control["controlFalsePositiveDetections"],
            "v2FalsePositiveDetections": v2_control["controlFalsePositiveDetections"],
            "v1FalsePositiveFrameRate": v1_control["controlFalsePositiveFrameRate"],
            "v2FalsePositiveFrameRate": v2_control["controlFalsePositiveFrameRate"],
            "v1FalsePositiveDetectionRate": v1_control["controlFalsePositiveDetectionRate"],
            "v2FalsePositiveDetectionRate": v2_control["controlFalsePositiveDetectionRate"],
            "pass": (v2_control["controlFalsePositiveFrameRate"] <= v1_control["controlFalsePositiveFrameRate"] and
                     v2_control["controlFalsePositiveDetectionRate"] <= v1_control["controlFalsePositiveDetectionRate"]),
        }

    identity_rows = {
        variant: [row for row in runs if row["variant"] == variant and
                  by_case[row["caseId"]]["split"] in ("dev", "validation", "control")]
        for variant in VARIANTS
    }
    identity_metrics = {
        variant: _people_identity_metrics(rows, by_case) for variant, rows in identity_rows.items()
    }
    identity_available = {
        variant: bool(rows) and all(row.get("peopleMembershipStatus") == "available" for row in rows)
        for variant, rows in identity_rows.items()
    }
    people_status = "available" if all(identity_available.values()) else "blocked"
    people_merge_non_regression = {
        "scope": "dev, validation, and zero-event controls; blind excluded",
        "v1Merges": identity_metrics["v1"]["peopleMergeIdentityConflicts"],
        "v1Limit8Merges": identity_metrics["v1-limit8"]["peopleMergeIdentityConflicts"],
        "v2Merges": identity_metrics["v2"]["peopleMergeIdentityConflicts"],
        "status": people_status,
        "pass": (people_status == "available" and
                 identity_metrics["v2"]["peopleMergeIdentityConflicts"] <=
                 identity_metrics["v1"]["peopleMergeIdentityConflicts"] and
                 identity_metrics["v2"]["peopleMergeIdentityConflicts"] <=
                 identity_metrics["v1-limit8"]["peopleMergeIdentityConflicts"]),
    }

    gates = {
        "evaluationScope": "synthetic reconstruction only; no real-world recall claim",
        "v2DevAndValidation78": {**total78,
            "deliveredPass": total78["denominator"] == 78 and total78["deliveredHits"] >= 74,
            "fourDetectionPass": total78["denominator"] == 78 and total78["fourDetectionHits"] >= 74},
        "v2Validation24": {**val24,
            "deliveredPass": val24["denominator"] == 24 and val24["deliveredHits"] >= 22,
            "fourDetectionPass": val24["denominator"] == 24 and val24["fourDetectionHits"] >= 22},
        "v2ShortAnimationGroups": {
            "denominator": len(short_groups),
            "fourDetectionHits": short_all,
            "pass": len(short_groups) == 12 and short_all == 12,
        },
        "perFormatMatchedGroupEventNonRegression": {
            "comparisons": group_regressions,
            "pass": all(entry["pass"] for category in
                         (group_regressions["core"], group_regressions["noisy"],
                          group_regressions["validation"])
                         for entry in category.values()),
            "blindStatus": "reported separately; excluded from this gate",
            "definition": "four annotated boxes matched one-to-one at IoU >= 0.5 on the same delivered event frame",
        },
        "negativeFrameFalsePositiveNonRegression": {
            "scope": "dev, validation, and dedicated zero-event controls; blind excluded",
            "byFormat": control_non_regression,
            "allNegativeControlCases": len(controls),
            "requiredControlCases": 3,
            "pass": len(controls) == 3 and all(row["pass"] for row in control_non_regression.values()),
        },
        "wrongIdentityMergesZero": {
            "scope": "dev, validation, and zero-event controls; blind excluded",
            "count": identity_metrics["v2"]["peopleMergeIdentityConflicts"],
            "subjectIdentityConflicts": identity_metrics["v2"]["peopleSubjectIdentityConflicts"],
            "status": ("measured" if identity_available["v2"] else "blocked"),
            "pass": (identity_available["v2"] and
                     identity_metrics["v2"]["peopleMergeIdentityConflicts"] == 0),
        },
        "peopleMergeNonRegression": people_merge_non_regression,
        "safetyBudgets": {
            "maxDeliveredBytes": max(delivery_sizes, default=0),
            "maxRequestBodyBytes": max(request_sizes, default=0),
            "maxCompletionBytes": max(completion_sizes, default=0),
            "maxVideoRangeRequests": max(v2_video_ranges, default=0),
            "measuredBudgetsPass": (max(delivery_sizes, default=0) <= MAX_REQUEST_BINARY_BYTES and
                                    max(request_sizes, default=0) <= MAX_REQUEST_BODY_BYTES and
                                    max(completion_sizes, default=0) <= MAX_COMPLETION_BYTES and
                                    max(v2_video_ranges, default=0) <= 12),
            "status": "blocked",
            "pass": False,
            "notMeasured": ["native-window-count", "lease-timeouts", "API lease and vector persistence",
                            "backend and native subprocess peak RSS", "video truncation reason"],
        },
        "peopleIntegration": {
            "status": people_status,
            "scope": "production matcher in one isolated in-memory profile space per variant",
            "notExercised": ["API publication", "vector persistence"],
        },
        "overall": "incomplete; synthetic-only benchmark does not establish activation readiness",
    }
    return summaries, gates


def _percentile(values: list[int | float], fraction: float) -> int | float:
    if not values:
        return 0
    ordered = sorted(values)
    return ordered[max(0, math.ceil(fraction * len(ordered)) - 1)]


def _counts(values) -> dict[str, int]:
    output: dict[str, int] = defaultdict(int)
    for value in values:
        output[str(value if value is not None else "none")] += 1
    return dict(sorted(output.items()))


def _run_bridge(cases: list[dict], assets: Path, real_models, key_v2,
                model_hashes: dict) -> tuple[list[dict], dict[str, float | None], dict[str, str]]:
    bun = shutil.which("bun")
    if bun is None:
        raise ValueError("Bun is unavailable for the production backend selector")
    child = subprocess.Popen(
        [bun, "run", BRIDGE, "--stdio"], cwd=BACKEND,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={**os.environ, "NINE_DRIVE_ADAPTIVE_FACE_ASSETS": str(assets)},
    )
    if child.stdin is None or child.stdout is None:
        child.kill()
        raise ValueError("Production selector bridge did not start")
    runs: list[dict] = []
    selections_complete = False
    try:
        for case in cases:
            for variant in VARIANTS:
                request = {"assetPath": case["asset"], "format": case["format"], "variant": variant}
                child.stdin.write(json.dumps(request, separators=(",", ":")).encode("utf-8") + b"\n")
                child.stdin.flush()
                raw = child.stdout.readline()
                if not raw:
                    raise ValueError("Production selector bridge closed unexpectedly")
                selection = json.loads(raw.decode("utf-8"))
                if type(selection) is not dict or "error" in selection:
                    raise ValueError("Production selection failed for a fixture case")
                key = key_v2
                job = Job(id="offline-adaptive-face-benchmark", task=key[0], schema_version=4,
                          model_id=key[1], model_revision=key[2], attempt=1, rendition="preview-1536",
                          mime_type="image/webp")
                runs.append(_case_run(case, selection, variant, job, real_models, model_hashes))
        selections_complete = True
        people_matching_ms: dict[str, float | None] = {}
        people_matching_status: dict[str, str] = {}
        people_bridge_usable = True
        for variant in VARIANTS:
            tracks = [track for row in runs if row["variant"] == variant for track in row["_peopleTracks"]]
            request = {"type": "people", "variant": variant, "tracks": tracks}
            matched = None
            if people_bridge_usable:
                try:
                    child.stdin.write(json.dumps(request, separators=(",", ":")).encode("utf-8") + b"\n")
                    child.stdin.flush()
                    raw = child.stdout.readline()
                    if raw:
                        try:
                            matched = json.loads(raw.decode("utf-8"))
                        except (UnicodeError, json.JSONDecodeError):
                            matched = None
                    else:
                        people_bridge_usable = False
                except (OSError, ValueError):
                    people_bridge_usable = False
            membership_by_key: dict[str, str | None] = {}
            membership_rows = matched.get("memberships") if type(matched) is dict else None
            membership_rows_valid = type(membership_rows) is list and all(
                type(entry) is dict and type(entry.get("key")) is str and
                (entry.get("personId") is None or type(entry.get("personId")) is str)
                for entry in membership_rows
            )
            if membership_rows_valid:
                membership_by_key = {entry["key"]: entry.get("personId") for entry in membership_rows}
            expected_keys = {f"{track['caseId']}:{track['trackId']}" for track in tracks}
            elapsed = matched.get("elapsedMs") if type(matched) is dict else None
            available = (type(matched) is dict and membership_rows_valid and
                         len(membership_rows) == len(expected_keys) and
                         set(membership_by_key) == expected_keys and
                         type(elapsed) in (int, float) and math.isfinite(elapsed) and elapsed >= 0)
            people_matching_status[variant] = "available" if available else "unavailable"
            people_matching_ms[variant] = float(elapsed) if available else None
            for row in runs:
                if row["variant"] != variant:
                    continue
                row["peopleMembershipStatus"] = people_matching_status[variant]
                if available:
                    row["peopleMembership"] = [
                        {"trackId": track["trackId"],
                         "personId": membership_by_key[f"{track['caseId']}:{track['trackId']}"]}
                        for track in row["_peopleTracks"]
                    ]
                del row["_peopleTracks"]
    finally:
        if child.stdin:
            child.stdin.close()
        if child.poll() is None:
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
    if child.returncode not in (0, None) and not selections_complete:
        raise ValueError("Production selector bridge failed")
    return runs, people_matching_ms, people_matching_status


@unittest.skipUnless(os.environ.get("NINE_DRIVE_ADAPTIVE_FACE_RUN") == "1",
                     "set NINE_DRIVE_ADAPTIVE_FACE_RUN=1 to opt into the offline real-model benchmark")
class AdaptiveFaceBenchmarkTests(unittest.TestCase):
    def test_real_models_through_production_selection_and_sdk(self):
        manifest_value = os.environ.get("NINE_DRIVE_ADAPTIVE_FACE_MANIFEST")
        assets_value = os.environ.get("NINE_DRIVE_ADAPTIVE_FACE_ASSETS")
        result_value = os.environ.get("NINE_DRIVE_ADAPTIVE_FACE_RESULTS")
        models_value = os.environ.get("NINE_DRIVE_REAL_MODELS_DIR")
        self.assertTrue(all((manifest_value, assets_value, result_value, models_value)),
                        "manifest, assets, results, and preinstalled model paths are required")
        manifest_path = Path(manifest_value).expanduser().resolve()
        assets = Path(assets_value).expanduser().resolve()
        output_path = Path(result_value).expanduser().resolve()
        models_dir = Path(models_value).expanduser().resolve()
        self.assertTrue(_outside_worktrees(manifest_path) and _outside_worktrees(assets) and
                        _outside_worktrees(output_path), "generated inputs and results must stay outside Git worktrees")
        self.assertTrue(output_path.parent.is_dir() and not output_path.exists(),
                        "results must name a new file in an existing local directory")

        manifest, raw_manifest, cases = _manifest(manifest_path, assets)
        real_models, key_v2, model_hashes = _load_models(models_dir, manifest["provenance"]["modelHashes"])
        self.assertEqual(key_v2, FACE_V2)
        runs, people_matching_ms, people_matching_status = _run_bridge(
            cases, assets, real_models, key_v2, model_hashes
        )
        self.assertEqual(len(runs), len(cases) * len(VARIANTS))
        summaries, gates = _summaries(cases, runs)
        result = {
            "schemaVersion": 1,
            "manifestSha256": _sha256(raw_manifest),
            "recipeSha256": manifest["recipeSha256"],
            "modelHashes": model_hashes,
            "cropDigestsInOrder": manifest["provenance"]["cropsInOrder"],
            "toolVersions": manifest["provenance"]["toolVersions"],
            "numpySeeds": manifest["provenance"]["numpySeeds"],
            "caseCounts": manifest["caseCounts"],
            "fixtureEvidence": "locally supplied synthetic reconstruction; no real-world recall claim",
            "peopleMembershipStatus": people_matching_status,
            "peopleMatchingMsByVariant": people_matching_ms,
            "peopleMatchingScope": "production matcher in isolated in-memory profile spaces; no persistence or vector service",
            "peakRssScope": "worker benchmark process only; backend and native subprocess RSS are not included",
            "runs": runs,
            "comparisons": summaries,
            "qualityGates": gates,
        }
        payload = (json.dumps(result, indent=2, sort_keys=True) + "\n").encode("utf-8")
        descriptor = os.open(output_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as destination:
            destination.write(payload)


class AdaptiveFaceBenchmarkMetricTests(unittest.TestCase):
    def test_candidate_hit_uses_raw_sampled_times(self):
        case = {"events": [{"startMs": 100, "endMs": 200}]}
        self.assertEqual(_selection_hits(case, [150], [50], [50]), (True, False, False))

    def test_group_hit_requires_four_matches_on_one_event_frame(self):
        case = {"events": [{"startMs": 0, "endMs": 100, "boxes": [{}, {}, {}, {}]}]}
        split_matches = [
            {"timestampMs": 10, "detections": [{"matchedBoxIndex": 0}, {"matchedBoxIndex": 1}]},
            {"timestampMs": 20, "detections": [{"matchedBoxIndex": 2}, {"matchedBoxIndex": 3}]},
        ]
        same_frame_matches = [
            {"timestampMs": 10, "detections": [{"matchedBoxIndex": index} for index in range(4)]},
        ]
        self.assertFalse(_matched_group_event_hit(case, split_matches))
        self.assertTrue(_matched_group_event_hit(case, same_frame_matches))

    def test_people_identity_conflicts_follow_matched_subjects_not_track_ids(self):
        case_by_id = {
            "case-a": {
                "caseId": "case-a",
                "events": [{
                    "startMs": 0,
                    "endMs": 100,
                    "boxes": [
                        {"subjectId": "crop-0", "box": [0, 0, 10, 10]},
                        {"subjectId": "crop-1", "box": [20, 0, 10, 10]},
                    ],
                }],
            },
            "case-b": {
                "caseId": "case-b",
                "events": [{
                    "startMs": 0,
                    "endMs": 100,
                    "boxes": [{"subjectId": "crop-0", "box": [0, 0, 10, 10]}],
                }],
            },
        }
        runs = [
            {
                "caseId": "case-a",
                "peopleMembership": [
                    {"trackId": "track-0", "personId": "person-shared"},
                    {"trackId": "track-1", "personId": "person-shared"},
                ],
                "deliveredFrames": [{
                    "timestampMs": 50,
                    "detections": [
                        {"trackId": "track-0", "matchedBoxIndex": 0},
                        {"trackId": "track-1", "matchedBoxIndex": 1},
                    ],
                }],
            },
            {
                "caseId": "case-b",
                "peopleMembership": [{"trackId": "track-2", "personId": "person-other"}],
                "deliveredFrames": [{
                    "timestampMs": 50,
                    "detections": [{"trackId": "track-2", "matchedBoxIndex": 0}],
                }],
            },
        ]
        metrics = _people_identity_metrics(runs, case_by_id)
        self.assertEqual(metrics["matchedPeopleAssignments"], 3)
        self.assertEqual(metrics["peopleSubjectIdentityConflicts"], 1)
        self.assertEqual(metrics["peopleMergeIdentityConflicts"], 1)


if __name__ == "__main__":
    unittest.main()
