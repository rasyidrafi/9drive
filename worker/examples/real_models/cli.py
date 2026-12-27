#!/usr/bin/env python3
"""Offline CLI: run real_models.process on fixture previews, print results.

No server, DB, or network. This is the fastest way to prove each model runs
before enrolling a worker. Results are printed as JSON (one object per task).

Examples (from worker/examples/real_models/):
  NINE_DRIVE_REAL_MODELS_DIR=/tmp/9drive-real-models/models \
  NINE_DRIVE_TESSERACT_BIN=/tmp/9drive-real-models/tess-root/usr/bin/tesseract \
  NINE_DRIVE_TESSDATA_PREFIX=/tmp/9drive-real-models/tess-root/usr/share/tesseract-ocr/5/tessdata \
  LD_LIBRARY_PATH=/tmp/9drive-real-models/tess-root/usr/lib/x86_64-linux-gnu \
  PYTHONPATH=/path/to/worker:/path/to/this/dir \
  python3 cli.py [--fixture-dir DIR] [--tasks all|classification,embedding,...]

Exit code 0 only if every requested task returns a protocol-valid result
(validated with nine_drive_worker.runner.validate_result).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent))  # worker/ (nine_drive_worker)
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from nine_drive_worker import Job  # noqa: E402
from nine_drive_worker.profiles import AI_SCHEMA_VERSION, approved_profiles  # noqa: E402
from nine_drive_worker.runner import validate_result  # noqa: E402
from face_pipeline import ArtifactError  # noqa: E402
import real_models  # noqa: E402

FIXTURE_FOR_TASK = {
    "image.classification": "cat-preview-384.webp",
    "image.embedding": "cat-preview-384.webp",
    "image.object_detection": "cat-preview-384.webp",
    "face.analysis": "face-preview-384.webp",
    "image.ocr": "text-preview-384.webp",
    "image.caption": "cat-preview-384.webp",
}
KEY_FOR_TASK = {
    "image.classification": real_models.CLASSIFICATION_KEY,
    "image.embedding": real_models.EMBEDDING_KEY,
    "image.object_detection": real_models.DETECTION_KEY,
    "face.analysis": real_models.FACE_KEY,
    "image.ocr": real_models.OCR_KEY,
    "image.caption": real_models.CAPTION_KEY,
}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--fixture-dir", default=str(HERE / "fixture"))
    ap.add_argument("--tasks", default="all",
                    help="'all' or comma-separated task names")
    args = ap.parse_args()
    fixture = Path(args.fixture_dir)
    tasks = list(FIXTURE_FOR_TASK) if args.tasks == "all" else [t.strip() for t in args.tasks.split(",") if t.strip()]

    failures = 0
    for task in tasks:
        key = KEY_FOR_TASK[task]
        _, model_id, revision = key
        profile = approved_profiles().get(key)
        preview = (fixture / FIXTURE_FOR_TASK[task]).read_bytes()
        job = Job(id="offline-fixture", task=task, schema_version=AI_SCHEMA_VERSION, model_id=model_id,
                  model_revision=revision, attempt=1, rendition=profile.rendition if profile else "preview-384", mime_type="image/webp",
                  taxonomy_version=1 if task == "image.classification" else None)
        try:
            result = real_models.process(preview, job)
            validated = validate_result(result, task, job)
        except Exception as exc:  # PluginError or SDK validation error
            failures += 1
            detail = exc.__cause__ if isinstance(exc.__cause__, ArtifactError) else exc
            print(json.dumps({"task": task, "error": type(exc).__name__, "detail": str(detail)[:300]}))
            continue
        # Summarize large vectors so the terminal output stays reviewable.
        shown = dict(validated)
        if task == "image.embedding":
            shown = {"vector_len": len(shown["vector"])}
        if task == "face.analysis":
            shown = {"face_count": len(shown["faces"]), "vector_lengths": [len(f["vector"]) for f in shown["faces"]]}
        print(json.dumps({"task": task, "fixture": FIXTURE_FOR_TASK[task], "result": shown}))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
