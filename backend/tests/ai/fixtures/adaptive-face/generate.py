#!/usr/bin/env python3
"""Generate the pinned adaptive-face offline corpus from local cleared inputs."""

from __future__ import annotations

import argparse
import hashlib
import json
import platform
import re
import subprocess
import sys
import zlib
from pathlib import Path
from typing import Any

try:
    import cv2
    import numpy as np
    import PIL
    from PIL import Image, features
except ImportError as exc:
    raise SystemExit(
        "adaptive-face generation needs the preinstalled NumPy, OpenCV, and Pillow packages"
    ) from exc


HERE = Path(__file__).resolve().parent
RECIPE_PATH = HERE / "recipe.json"
WIDTH = 640
HEIGHT = 360
FACE_COUNT = 4
HEX_256 = re.compile(r"^[0-9a-f]{64}$")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_json(path: Path, label: str) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"cannot read {label} JSON") from exc
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a JSON object")
    return value


def load_crops(path: Path) -> tuple[list[np.ndarray], list[dict[str, Any]]]:
    attestation = read_json(path, "crop input")
    if (attestation.get("schemaVersion") != 1 or attestation.get("synthetic") is not True
            or attestation.get("redistributionCleared") is not True):
        raise ValueError("crop input must attest schemaVersion 1, synthetic=true, and redistributionCleared=true")
    entries = attestation.get("crops")
    if not isinstance(entries, list) or len(entries) != 6:
        raise ValueError("crop input must list exactly six ordered crops")

    images: list[np.ndarray] = []
    records: list[dict[str, Any]] = []
    for index, entry in enumerate(entries):
        if not isinstance(entry, dict) or not isinstance(entry.get("file"), str):
            raise ValueError(f"crop {index} must have a local file and sha256")
        expected = entry.get("sha256")
        if not isinstance(expected, str) or not HEX_256.fullmatch(expected):
            raise ValueError(f"crop {index} has an invalid sha256")
        crop_path = Path(entry["file"]).expanduser()
        if not crop_path.is_file():
            raise ValueError(f"crop {index} is unavailable")
        digest = sha256_file(crop_path)
        if digest != expected:
            raise ValueError(f"crop {index} sha256 does not match the local input")
        encoded = np.frombuffer(crop_path.read_bytes(), dtype=np.uint8)
        pixels = cv2.imdecode(encoded, cv2.IMREAD_UNCHANGED)
        if pixels is None or pixels.size == 0:
            raise ValueError(f"crop {index} is not a readable image")
        if pixels.ndim == 2:
            pixels = cv2.cvtColor(pixels, cv2.COLOR_GRAY2RGB)
        elif pixels.ndim == 3 and pixels.shape[2] == 4:
            pixels = cv2.cvtColor(pixels, cv2.COLOR_BGRA2RGB)
        elif pixels.ndim == 3 and pixels.shape[2] == 3:
            pixels = cv2.cvtColor(pixels, cv2.COLOR_BGR2RGB)
        else:
            raise ValueError(f"crop {index} must decode to grayscale, RGB, or RGBA pixels")
        images.append(cv2.resize(pixels, (160, 160), interpolation=cv2.INTER_AREA))
        records.append({"subjectId": f"crop-{index}", "sha256": digest})
    if len({row["sha256"] for row in records}) != 6:
        raise ValueError("the six ordered synthetic crops must have distinct digests")
    return images, records


def load_recipe() -> tuple[dict[str, Any], str]:
    data = RECIPE_PATH.read_bytes()
    try:
        recipe = json.loads(data)
    except json.JSONDecodeError as exc:
        raise ValueError("pinned recipe.json is invalid") from exc
    if not isinstance(recipe, dict) or recipe.get("schemaVersion") != 1:
        raise ValueError("unsupported pinned recipe")
    if recipe["frame"]["width"] != WIDTH or recipe["frame"]["height"] != HEIGHT:
        raise ValueError("generator dimensions differ from the pinned recipe")
    return recipe, sha256_bytes(data)


def tool_versions() -> dict[str, Any]:
    result = subprocess.run(
        ["ffmpeg", "-hide_banner", "-version"], check=False, capture_output=True, text=True
    )
    if result.returncode != 0 or not result.stdout:
        raise ValueError("local ffmpeg is unavailable")
    try:
        webp_version = features.version_codec("webp")
    except (ValueError, OSError):
        webp_version = None
    version_lines = result.stdout.splitlines()
    return {
        "python": platform.python_version(),
        "numpy": np.__version__,
        "opencv": cv2.__version__,
        "pillow": PIL.__version__,
        "libwebp": webp_version,
        "zlib": zlib.ZLIB_VERSION,
        "ffmpeg": version_lines[0],
        "ffmpegLibraries": [line.strip() for line in version_lines if line.startswith("libav")],
        "ffmpegConfiguration": next(
            (line.removeprefix("configuration: ") for line in version_lines if line.startswith("configuration: ")),
            None,
        ),
        "videoEncoder": "libx264 (required by the pinned recipe)",
    }


def ensure_external_assets_dir(path: Path) -> Path:
    target = path.expanduser().resolve()
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        raise ValueError("asset output directory must be new or empty")
    roots = [parent for parent in HERE.parents if (parent / ".git").exists()]
    if any(target == root or root in target.parents for root in roots):
        raise ValueError("generated media must be outside the deployment and application Git worktrees")
    target.mkdir(parents=True, exist_ok=True)
    return target


def make_group(crops: list[np.ndarray], size: int, offset: int = 0) -> np.ndarray:
    frame = np.full((HEIGHT, WIDTH, 3), 114, dtype=np.uint8)
    for face_index in range(FACE_COUNT):
        x = WIDTH // 8 + face_index * (WIDTH // 5)
        y = WIDTH // 12
        face = cv2.resize(
            crops[(offset + face_index) % len(crops)], (size, size), interpolation=cv2.INTER_AREA
        )
        frame[y:y + size, x:x + size] = face
    return frame


def boxes(
    size: int, crop_offset: int = 0, left: int = WIDTH // 8, top: int = WIDTH // 12,
) -> list[dict[str, Any]]:
    return [
        {
            "subjectId": f"crop-{(crop_offset + slot) % 6}",
            "box": [left + slot * (WIDTH // 5), top, size, size],
        }
        for slot in range(FACE_COUNT)
    ]


def offset_boxes(size: int, left: int, top: int, crop_offset: int) -> list[dict[str, Any]]:
    return [
        {
            "subjectId": f"crop-{(crop_offset + slot) % 6}",
            "box": [left + slot * 126, top, size, size],
        }
        for slot in range(FACE_COUNT)
    ]


def animation_durations(display_count: int, position_index: int) -> list[int]:
    if position_index % 2 == 0:
        return [100] * display_count
    return [300 if index % 3 == 0 else 50 for index in range(display_count)]


def add_animation_overlay(frame: np.ndarray, index: int, position_index: int) -> None:
    if position_index % 3 != 1:
        cv2.putText(frame, str(index), (20, 320), cv2.FONT_HERSHEY_SIMPLEX, 2, (20, 20, 20), 4)
        x = min(index * 15, WIDTH - 40)
        frame[0:34, x:x + 40] = 235
    else:
        x = min(index * 15, WIDTH - 12)
        frame[0:12, x:x + 12] = 215


def encode_animation(path: Path, frames: list[np.ndarray], durations: list[int], fmt: str) -> None:
    pil_frames = [Image.fromarray(frame, mode="RGB") for frame in frames]
    options: dict[str, Any] = {
        "save_all": True,
        "append_images": pil_frames[1:],
        "duration": durations,
        "loop": 0,
    }
    if fmt == "webp":
        options.update({"lossless": True, "method": 1})
    pil_frames[0].save(path, **options)


def encode_video(path: Path, frames: list[np.ndarray], fps: int, gop: int) -> None:
    command = [
        "ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s:v", f"{WIDTH}x{HEIGHT}", "-r", str(fps), "-i", "pipe:0", "-an",
        "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-pix_fmt", "yuv420p",
        "-g", str(gop), "-movflags", "+faststart", str(path),
    ]
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        if process.stdin is None:
            raise ValueError("ffmpeg input pipe could not be opened")
        for frame in frames:
            process.stdin.write(frame.tobytes())
        process.stdin.close()
        stderr = process.stderr.read() if process.stderr is not None else b""
        status = process.wait()
    except (BrokenPipeError, OSError):
        process.kill()
        process.wait()
        raise ValueError("local ffmpeg could not encode a fixture") from None
    if status != 0:
        # Do not echo stderr: codec diagnostics can contain local paths.
        raise ValueError("local ffmpeg could not encode a fixture")
    del stderr


def write_case(
    *, assets: Path, split: str, case_id: str, fmt: str, frames: list[np.ndarray],
    frame_times: list[int], event_start: int, event_end: int, expected_boxes: list[dict[str, Any]],
    fps: int, gop: int, durations: list[int] | None, recipe: dict[str, Any],
) -> dict[str, Any]:
    extension = fmt
    relative = f"{split}/{case_id}.{extension}"
    clip_path = assets / relative
    clip_path.parent.mkdir(parents=True, exist_ok=True)
    if fmt in ("gif", "webp"):
        if durations is None:
            raise ValueError("animation fixture is missing display durations")
        encode_animation(clip_path, frames, durations, fmt)
    else:
        encode_video(clip_path, frames, fps, gop)
    return {
        "caseId": case_id,
        "split": split,
        "format": fmt,
        "asset": relative,
        "clipSha256": sha256_file(clip_path),
        "clipBytes": clip_path.stat().st_size,
        "width": WIDTH,
        "height": HEIGHT,
        "frameTimestampsMs": frame_times,
        "events": [] if split == "control" else [{"startMs": event_start, "endMs": event_end, "boxes": expected_boxes}],
        "durationMs": frame_times[-1] + (durations[-1] if durations else round(1000 / fps)),
        "encoding": {
            "fps": fps if fmt == "mp4" else None,
            "gop": gop if fmt == "mp4" else None,
            "displayDurationsMs": durations,
        },
        "caseRecipe": recipe,
    }


def control_cases(assets: Path) -> list[dict[str, Any]]:
    frames = []
    for index in range(12):
        frame = np.full((HEIGHT, WIDTH, 3), 48 + index * 8, dtype=np.uint8)
        frame[40:140, 24 + index * 40:124 + index * 40] = (32, 156, 232)
        frames.append(frame)
    return [write_case(
        assets=assets, split="control", case_id=f"control-{fmt}", fmt=fmt, frames=frames,
        frame_times=list(range(0, 1200, 100)), event_start=0, event_end=0, expected_boxes=[],
        fps=10, gop=10, durations=None if fmt == "mp4" else [100] * len(frames),
        recipe={"kind": "control", "scene": "moving-square"},
    ) for fmt in ("gif", "webp", "mp4")]


def core_cases(crops: list[np.ndarray], recipe: dict[str, Any], assets: Path) -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    core = recipe["core"]
    for display_count in core["animationDisplayCounts"]:
        for position_index in range(core["positions"]):
            event_display = ((display_count - 1) * position_index) // (core["positions"] - 1)
            durations = animation_durations(display_count, position_index)
            timestamps = [0]
            for delay in durations[:-1]:
                timestamps.append(timestamps[-1] + delay)
            frames: list[np.ndarray] = []
            for frame_index in range(display_count):
                frame = make_group(crops, core["animationFaceSize"], position_index) if frame_index == event_display else np.full(
                    (HEIGHT, WIDTH, 3), 114, dtype=np.uint8
                )
                add_animation_overlay(frame, frame_index, position_index)
                frames.append(frame)
            start = timestamps[event_display]
            end = start + durations[event_display]
            for fmt in core["animationFormats"]:
                case_id = f"dev-core-{fmt}-{display_count}-p{position_index}"
                cases.append(write_case(
                    assets=assets, split="dev", case_id=case_id, fmt=fmt, frames=frames,
                    frame_times=timestamps, event_start=start, event_end=end,
                    expected_boxes=boxes(core["animationFaceSize"], crop_offset=position_index), fps=0, gop=0,
                    durations=durations, recipe={
                        "kind": "core-animation", "displayCount": display_count,
                        "eventDisplay": event_display, "durationsMs": durations,
                    },
                ))

    starts = core["videoEventStarts"]
    for position_index, event_start_frame in enumerate(starts):
        frames = []
        for frame_index in range(core["videoFrames"]):
            if event_start_frame <= frame_index < event_start_frame + core["videoEventLengthFrames"]:
                frame = make_group(crops, core["animationFaceSize"], position_index)
            else:
                frame = np.full((HEIGHT, WIDTH, 3), 114, dtype=np.uint8)
            cv2.putText(frame, str(frame_index), (15, 320), cv2.FONT_HERSHEY_SIMPLEX, 2, (10, 10, 10), 5)
            x = min(frame_index * 5, WIDTH - 50)
            frame[0:48, x:x + 50] = 242
            frames.append(frame)
        timestamps = [frame_index * 100 for frame_index in range(core["videoFrames"])]
        cases.append(write_case(
            assets=assets, split="dev", case_id=f"dev-core-mp4-p{position_index}", fmt="mp4",
            frames=frames, frame_times=timestamps, event_start=event_start_frame * 100,
            event_end=(event_start_frame + core["videoEventLengthFrames"]) * 100,
            expected_boxes=boxes(core["animationFaceSize"], crop_offset=position_index),
            fps=core["videoFps"], gop=core["videoGop"],
            durations=None, recipe={
                "kind": "core-video", "frameCount": core["videoFrames"],
                "eventStartFrame": event_start_frame, "eventLengthFrames": core["videoEventLengthFrames"],
                "fps": core["videoFps"], "gop": core["videoGop"],
            },
        ))
    return cases


def noisy_cases(crops: list[np.ndarray], recipe: dict[str, Any], assets: Path) -> list[dict[str, Any]]:
    noisy = recipe["noisy"]
    rng = np.random.default_rng(noisy["numpySeed"])
    cases: list[dict[str, Any]] = []
    for position_index, event_scene in enumerate(noisy["eventScenes"]):
        background = rng.integers(35, 220, (HEIGHT, WIDTH, 3), dtype=np.uint8)
        scenes: list[np.ndarray] = []
        for scene_index in range(noisy["sceneCount"]):
            if scene_index == event_scene:
                frame = cv2.GaussianBlur(background, (9, 9), 3)
                for face_index in range(FACE_COUNT):
                    x = WIDTH // 8 + face_index * (WIDTH // 5)
                    y = WIDTH // 12
                    crop = cv2.resize(
                        crops[(position_index + face_index) % 6],
                        (noisy["patchSize"], noisy["patchSize"]), interpolation=cv2.INTER_AREA,
                    )
                    frame[y:y + noisy["patchSize"], x:x + noisy["patchSize"]] = crop
            else:
                frame = np.roll(background, scene_index * 8, axis=1).copy()
            scenes.append(frame)

        animation_durations_ms = [noisy["sceneDurationMs"]] * noisy["sceneCount"]
        animation_times = [index * noisy["sceneDurationMs"] for index in range(noisy["sceneCount"])]
        start = event_scene * noisy["sceneDurationMs"]
        end = start + noisy["sceneDurationMs"]
        event_boxes = boxes(noisy["patchSize"], crop_offset=position_index)
        case_recipe = {
            "kind": "noisy-scenes", "sceneCount": noisy["sceneCount"],
            "eventScene": event_scene, "sceneDurationMs": noisy["sceneDurationMs"],
            "numpySeed": noisy["numpySeed"],
        }
        for fmt in noisy["formats"]:
            if fmt == "mp4":
                video_frames = [scene for scene in scenes for _ in range(noisy["videoFps"])]
                timestamps = [index * 1000 // noisy["videoFps"] for index in range(len(video_frames))]
                cases.append(write_case(
                    assets=assets, split="dev", case_id=f"dev-noisy-mp4-n{position_index}", fmt=fmt,
                    frames=video_frames, frame_times=timestamps, event_start=start, event_end=end,
                    expected_boxes=event_boxes, fps=noisy["videoFps"], gop=10, durations=None,
                    recipe={**case_recipe, "fps": noisy["videoFps"], "gop": 10},
                ))
            else:
                cases.append(write_case(
                    assets=assets, split="dev", case_id=f"dev-noisy-{fmt}-n{position_index}", fmt=fmt,
                    frames=scenes, frame_times=animation_times, event_start=start, event_end=end,
                    expected_boxes=event_boxes, fps=0, gop=0, durations=animation_durations_ms,
                    recipe={**case_recipe, "displayDurationsMs": animation_durations_ms},
                ))
    return cases


def random_cases(
    *, crops: list[np.ndarray], recipe: dict[str, Any], assets: Path, split: str,
) -> list[dict[str, Any]]:
    config = recipe[split]
    rng = np.random.default_rng(config["numpySeed"])
    cases: list[dict[str, Any]] = []
    for case_index in range(config["count"]):
        fmt = config["formatsCycle"][case_index % len(config["formatsCycle"])]
        if fmt == "mp4":
            frame_count = config["videoFrames"]
            event_length = int(rng.integers(
                config["videoEventLengthFrames"][0], config["videoEventLengthFrames"][1] + 1
            ))
        else:
            frame_count = config["animationDisplays"]
            event_length = int(rng.integers(
                config["animationEventDisplayCount"][0], config["animationEventDisplayCount"][1] + 1
            ))
        event_start_index = int(rng.integers(0, frame_count - event_length + 1))
        if fmt == "mp4":
            durations = [100] * frame_count
        else:
            durations = [int(value) for value in rng.choice(config["animationDelayChoicesMs"], frame_count)]

        small_background = rng.integers(10, 240, (45, 80, 3), dtype=np.uint8)
        background = cv2.resize(small_background, (WIDTH, HEIGHT))
        patch_size = config["patchSizesRepeatedByTriplet"][(case_index // 3) % len(config["patchSizesRepeatedByTriplet"])]
        left = int(rng.integers(10, 150))
        top = int(rng.integers(12, 250))
        crop_offset = case_index % 6

        frames: list[np.ndarray] = []
        for frame_index in range(frame_count):
            frame = np.roll(background, frame_index * (3 if fmt != "mp4" else 3), axis=1).copy()
            rectangle_x = frame_index * 4
            cv2.rectangle(frame, (rectangle_x, 260), (rectangle_x + 80, 350), (20, 80, 50), -1)
            if event_start_index <= frame_index < event_start_index + event_length:
                for face_index in range(FACE_COUNT):
                    x = left + face_index * 126
                    y = top
                    crop = cv2.resize(
                        crops[(crop_offset + face_index) % 6], (patch_size, patch_size),
                        interpolation=cv2.INTER_AREA,
                    )
                    frame[y:y + patch_size, x:x + patch_size] = crop
            frames.append(frame)

        if fmt in ("gif", "webp"):
            timestamps = [0]
            for delay in durations[:-1]:
                timestamps.append(timestamps[-1] + delay)
            event_start = timestamps[event_start_index]
            event_end = timestamps[event_start_index + event_length - 1] + durations[event_start_index + event_length - 1]
            fps = 0
            gop = 0
        else:
            timestamps = [index * 100 for index in range(frame_count)]
            event_start = event_start_index * 100
            event_end = (event_start_index + event_length) * 100
            fps = config["videoFps"]
            gop = 10

        case_id = f"{split}-random-{case_index:02d}-{fmt}"
        cases.append(write_case(
            assets=assets, split=split, case_id=case_id, fmt=fmt, frames=frames, frame_times=timestamps,
            event_start=event_start, event_end=event_end,
            expected_boxes=offset_boxes(patch_size, left, top, crop_offset),
            fps=fps, gop=gop, durations=durations if fmt in ("gif", "webp") else None,
            recipe={
                "kind": f"{split}-random", "numpySeed": config["numpySeed"], "caseIndex": case_index,
                "frameCount": frame_count, "eventStartIndex": event_start_index,
                "eventLength": event_length, "patchSize": patch_size, "left": left, "top": top,
                "cropOffset": crop_offset, "displayDurationsMs": durations if fmt in ("gif", "webp") else None,
                "fps": fps or None, "gop": gop or None,
            },
        ))
    return cases


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inputs", type=Path, required=True, help="local six-crop provenance JSON")
    parser.add_argument("--yunet", type=Path, required=True, help="local YuNet artifact to hash")
    parser.add_argument("--edgeface", type=Path, required=True, help="local EdgeFace artifact to hash")
    parser.add_argument("--assets", type=Path, required=True, help="new output directory outside Git worktrees")
    parser.add_argument("--manifest", type=Path, required=True, help="new manifest metadata file")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        recipe, recipe_digest = load_recipe()
        crops, crop_records = load_crops(args.inputs.expanduser())
        model_paths = {"yunet": args.yunet.expanduser(), "edgeface": args.edgeface.expanduser()}
        if any(not path.is_file() for path in model_paths.values()):
            raise ValueError("both local model artifacts must be readable files")
        model_hashes = {name: sha256_file(path) for name, path in model_paths.items()}
        assets = ensure_external_assets_dir(args.assets)
        manifest_path = args.manifest.expanduser().resolve()
        if manifest_path.exists():
            raise ValueError("manifest output must not already exist")
        manifest_path.parent.mkdir(parents=True, exist_ok=True)

        cases = core_cases(crops, recipe, assets)
        cases.extend(noisy_cases(crops, recipe, assets))
        cases.extend(random_cases(crops=crops, recipe=recipe, assets=assets, split="validation"))
        cases.extend(random_cases(crops=crops, recipe=recipe, assets=assets, split="blind"))
        cases.extend(control_cases(assets))
        counts = {split: sum(case["split"] == split for case in cases) for split in ("dev", "validation", "blind", "control")}
        if counts != {"dev": 54, "validation": 24, "blind": 24, "control": 3}:
            raise ValueError("generated case counts do not match the pinned recipe")

        manifest = {
            "schemaVersion": 1,
            "label": recipe["label"],
            "recipeSha256": recipe_digest,
            "recipe": recipe,
            "provenance": {
                "cropsInOrder": crop_records,
                "generatorSha256": sha256_file(Path(__file__).resolve()),
                "modelHashes": model_hashes,
                "toolVersions": tool_versions(),
                "numpySeeds": {
                    "noisyDevelopment": recipe["noisy"]["numpySeed"],
                    "validation": recipe["validation"]["numpySeed"],
                    "blind": recipe["blind"]["numpySeed"],
                },
            },
            "caseCounts": counts,
            "cases": cases,
        }
        payload = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
        with manifest_path.open("x", encoding="utf-8", newline="\n") as destination:
            destination.write(payload.decode("utf-8"))
    except OSError:
        message = "a local file operation failed"
        print(f"adaptive-face generator: {message}", file=sys.stderr)
        return 2
    except (ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        message = str(exc) or "offline fixture generation failed"
        print(f"adaptive-face generator: {message}", file=sys.stderr)
        return 2

    print(
        f"generated {len(cases)} offline clips (dev={counts['dev']}, validation={counts['validation']}, "
        f"blind={counts['blind']}, control={counts['control']}); manifest sha256={sha256_bytes(payload)}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
