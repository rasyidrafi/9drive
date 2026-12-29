# Adaptive face offline fixtures

This directory contains the pinned recipe and offline generator/scorer for plan §0. The generator needs six locally supplied synthetic face crops that are explicitly attested as redistribution-cleared, plus local YuNet and EdgeFace artifacts. It never fetches files or writes model outputs. Generated media must live outside both Git checkouts.

## Generate and freeze a manifest

Prepare a local JSON sidecar with exactly six ordered entries. Do not place the crop images or sidecar in this repository.

```json
{
  "schemaVersion": 1,
  "synthetic": true,
  "redistributionCleared": true,
  "crops": [
    { "file": "/local/cleared/crop-0.png", "sha256": "<64 lowercase hex digits>" },
    { "file": "/local/cleared/crop-1.png", "sha256": "<64 lowercase hex digits>" },
    { "file": "/local/cleared/crop-2.png", "sha256": "<64 lowercase hex digits>" },
    { "file": "/local/cleared/crop-3.png", "sha256": "<64 lowercase hex digits>" },
    { "file": "/local/cleared/crop-4.png", "sha256": "<64 lowercase hex digits>" },
    { "file": "/local/cleared/crop-5.png", "sha256": "<64 lowercase hex digits>" }
  ]
}
```

Use the already provisioned local Python environment containing NumPy, OpenCV, Pillow, and the local `ffmpeg` executable. If those packages are not on system Python's import path, use that environment's Python executable in place of `python3`. The command is offline; it does not install dependencies. `--assets` must name a new directory outside the deployment and application Git worktrees. `--manifest` is metadata only and may be saved as the frozen manifest after reviewing its generated provenance.

```sh
cd 9drive/backend
../scripts/safe-check.sh python3 tests/ai/fixtures/adaptive-face/generate.py \
  --inputs /local/cleared/crops.json \
  --yunet /local/models/face_detection_yunet_2023mar.onnx \
  --edgeface /local/models/edgeface_s_gamma_05.onnx \
  --assets /local/generated/adaptive-face-assets \
  --manifest /local/generated/adaptive-face-manifest.json
```

The manifest pins the exact recipe and generator digests, ordered input crop digests, model artifact hashes, Python/NumPy/OpenCV/Pillow/FFmpeg codec-library versions, all random seeds, each clip digest, presentation timestamps, event intervals, and four expected boxes with stable synthetic subject labels. It contains no input paths, image bytes, vectors, or inference results. Keep a copy unchanged when comparing policies; a different input digest or codec/library set is a different reconstruction and needs a fresh v1 baseline.

The manifest labels the corpus a reconstruction and does not claim historical parity: the prior crop assets and exact encoded clips are not part of this checkout. Re-establish the v1 baseline on the same frozen generated assets before comparing policies. The 54 development cases comprise 36 core cases (24 animation and 12 video) and 18 noisy-scene cases, with six noisy cases per format. Validation has 24 cases and is kept separate from development. Blind has 24 cases generated from its own seed. The scorer omits blind results unless `--include-blind` is explicitly requested.

## Runner interface

The generator also emits three zero-face controls (one moving square per format), each with `split: "control"` and `events: []`. These are separate from the 78 labeled cases and the blind set. The scorer reports false-positive detections for these clips separately.

From `9drive/worker`, run the opt-in benchmark with the local production video helper available on PATH, the trusted V2 release lock installed, and paths outside the checkout:

```sh
../scripts/safe-check.sh env NINE_DRIVE_ADAPTIVE_FACE_RUN=1 \
NINE_DRIVE_ADAPTIVE_FACE_MANIFEST=/local/generated/adaptive-face-manifest.json \
NINE_DRIVE_ADAPTIVE_FACE_ASSETS=/local/generated/adaptive-face-assets \
NINE_DRIVE_ADAPTIVE_FACE_RESULTS=/local/generated/runner-results.json \
NINE_DRIVE_REAL_MODELS_DIR=/local/models \
python3 -m unittest discover -s tests -p test_adaptive_face_benchmark.py
```

The offline benchmark is not a deployment test. The separate backend `tests/ai/adaptive-face-pipeline.test.ts` requires `AI_ADAPTIVE_TEST_DATABASE_URL` pointing to an explicitly disposable, migrated loopback MySQL database named `ai_adaptive_test*`. It exercises the input, completion, vector and People contracts with a synthetic worker completion and an isolated in-memory vector store. Neither test alone proves end-to-end identity accuracy or authorizes activation.

The runner reads the frozen manifest and the corresponding files under the asset root. It must pass actual clips through the production selection, delivery, inference, tracking, and People paths for all three variants. It writes one JSON document with this shape:

```json
{
  "schemaVersion": 1,
  "manifestSha256": "<sha256 of the exact manifest file bytes>",
  "modelHashes": { "yunet": "<sha256>", "edgeface": "<sha256>" },
  "runs": [
    {
      "caseId": "dev-core-gif-8-p0",
      "variant": "v1",
      "clipSha256": "<sha256 from this case in the manifest>",
      "modelHashes": { "yunet": "<sha256>", "edgeface": "<sha256>" },
      "candidateTimestampsMs": [0, 300],
      "deliveredFrames": [
        {
          "frameIndex": 0,
          "timestampMs": 0,
          "detections": [
            { "box": [80, 53, 88, 88], "trackId": "track-1" }
          ]
        }
      ],
      "finalTracks": ["track-1"],
      "peopleMembership": [
        { "trackId": "track-1", "personId": "person-1" }
      ]
    }
  ]
}
```

The labels `v1` and `v1-limit8` are offline selector controls only. They use the current V2 worker, V2 tracking and the V2 native video sampler, not a historical worker or a faithful reconstruction of its video sampling. Do not report these comparisons as measured historical recall.

Run rows are required for every manifest case and every variant (`v1`, `v1-limit8`, `v2`). Each row repeats that case’s clip digest and the two artifact hashes so the scorer can reject mixed inputs. Timestamps are integer milliseconds relative to the clip’s presentation start, using actual source PTS for video and display starts for animations. Candidate timestamps are the production selector output before wire-budget delivery. Delivered frames are the exact frames sent to inference, with dense frame indexes and chronological timestamps. Boxes use source-pixel `[x,y,width,height]`; detections may have a null `trackId`. `finalTracks` contains the final production track IDs. `peopleMembership` contains one row per track with a People person ID or `null`; it must not expose owner or media identifiers. Process the fixture set in one isolated synthetic People space so a crop subject has comparable membership across cases.

Save runner output locally and score it with the manifest used by the runner:

```sh
cd 9drive/backend
../scripts/safe-check.sh python3 tests/ai/fixtures/adaptive-face/score.py \
  --manifest /local/generated/adaptive-face-manifest.json \
  --results /local/generated/runner-results.json
```

To score the holdout after freezing all tuning decisions, add `--include-blind`. The JSON report includes per-variant and per-format candidate hits, delivered hits, four-detection hits, one-to-one IoU box matches, control false positives, track totals, People assignments, stage misses, and the individual missed case IDs. It never reads or emits embeddings.
