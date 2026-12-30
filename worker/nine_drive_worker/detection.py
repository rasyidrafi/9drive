"""CPU-only PP-OCRv6 Small OCR and RTMDet-S object detection for 9Drive.

Grant triples:
  image.ocr                paddleocr/PP-OCRv6_small  cpu-v1
  image.object_detection   openmmlab/rtmdet-s      cpu-v1

This is an optional worker plugin: the SDK stays stdlib-only and heavy
dependencies are imported lazily. Pinned, SHA-256-verified assets live in
``$NINE_MODELS/detection`` (default ``~/.local/share/9drive/models/detection``)
and are installed by ``scripts/download_detection.py``. Production inference
uses ONNX Runtime's CPU provider only; no PyTorch or Paddle runtime is loaded.

Previews and results stay in memory and are never logged or persisted.
"""
from __future__ import annotations

from io import BytesIO
import math
import os
from pathlib import Path
from threading import Lock
import unicodedata

from . import Job, PluginError

OCR_MODEL_ID = "paddleocr/PP-OCRv6_small"
DETECTION_MODEL_ID = "openmmlab/rtmdet-s"
MODEL_REVISION = "cpu-v1"

OCR_KEY = ("image.ocr", OCR_MODEL_ID, MODEL_REVISION)
DETECTION_KEY = ("image.object_detection", DETECTION_MODEL_ID, MODEL_REVISION)
HANDLED = frozenset((OCR_KEY, DETECTION_KEY))

# Files written and verified by scripts/download_detection.py.
REQUIRED_FILES = (
    "ppocrv6_small_det.onnx",
    "ppocrv6_small_rec.onnx",
    "ppocrv6_dict.txt",
    "rtmdet_s_coco.onnx",
)

MAX_IMAGE_BYTES = 16 * 1024 * 1024
MAX_IMAGE_PIXELS = 40_000_000
MAX_OCR_UTF16_UNITS = 8192
MAX_OBJECTS = 64

# PP-OCRv6 Small model config (official PaddleOCR / PaddleX defaults).
OCR_DET_LIMIT_SIDE_LEN = 960
OCR_DET_LIMIT_TYPE = "max"
OCR_DET_MAX_SIDE_LIMIT = 4000
OCR_DET_THRESH = 0.2
OCR_DET_BOX_THRESH = 0.45
OCR_REC_MIN_SCORE = 0.60
OCR_DET_UNCLIP_RATIO = 1.4
OCR_DET_MAX_CANDIDATES = 3000
OCR_REC_IMAGE_SHAPE = (3, 48, 320)
OCR_REC_MAX_WIDTH = 3200
OCR_DICT_ENTRIES = 18708
OCR_VOCAB_SIZE = 18710

# RTMDet-S COCO inference settings matching its ONNX reference pipeline.
DETECTION_INPUT_SIZE = 640
DETECTION_SCORE_THRESHOLD = 0.3
DETECTION_NMS_IOU = 0.45

_COCO80 = (
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
    "traffic light", "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat",
    "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "backpack",
    "umbrella", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball",
    "kite", "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket",
    "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
    "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake",
    "chair", "couch", "potted plant", "bed", "dining table", "toilet", "tv", "laptop",
    "mouse", "remote", "keyboard", "cell phone", "microwave", "oven", "toaster", "sink",
    "refrigerator", "book", "clock", "vase", "scissors", "teddy bear", "hair drier",
    "toothbrush",
)
assert len(_COCO80) == 80


def models_dir() -> Path:
    """Resolve the detection model directory, honoring $NINE_MODELS at call time."""
    root = os.environ.get("NINE_MODELS", "").strip()
    if root:
        return Path(root).expanduser() / "detection"
    return Path.home() / ".local/share/9drive/models/detection"


class _Runtime:
    __slots__ = ("path", "ocr_det", "ocr_rec", "ocr_chars", "rtmdet")


_runtime = None
_runtime_path = None
_runtime_lock = Lock()


def _reset_runtime() -> None:
    """Drop cached sessions (useful for tests that change $NINE_MODELS)."""
    global _runtime, _runtime_path
    with _runtime_lock:
        _runtime = None
        _runtime_path = None


def _load_runtime(path: Path) -> _Runtime:
    base = Path(path)
    for relative in REQUIRED_FILES:
        required = base / relative
        try:
            if not required.is_file() or required.stat().st_size <= 0:
                raise PluginError("TEMPORARY")
        except OSError as error:
            raise PluginError("TEMPORARY") from error

    try:
        import cv2  # noqa: F401
        import numpy as np  # noqa: F401
        import onnxruntime as ort
        import pyclipper  # noqa: F401
    except Exception as error:
        raise PluginError("TEMPORARY") from error

    try:
        lines = (base / "ppocrv6_dict.txt").read_text(encoding="utf-8").splitlines()
        if len(lines) != OCR_DICT_ENTRIES:
            raise ValueError("unexpected PP-OCRv6 dictionary size")
        chars = ("blank", *lines, " ")
        if len(chars) != OCR_VOCAB_SIZE:
            raise ValueError("unexpected PP-OCRv6 vocabulary size")
    except PluginError:
        raise
    except Exception as error:
        raise PluginError("TEMPORARY") from error

    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, min(4, os.cpu_count() or 1))
    options.inter_op_num_threads = 1
    options.log_severity_level = 3

    def session(filename: str):
        return ort.InferenceSession(
            str(base / filename),
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )

    try:
        runtime = _Runtime()
        runtime.path = base
        runtime.ocr_det = session("ppocrv6_small_det.onnx")
        runtime.ocr_rec = session("ppocrv6_small_rec.onnx")
        runtime.rtmdet = session("rtmdet_s_coco.onnx")
        runtime.ocr_chars = chars
        return runtime
    except PluginError:
        raise
    except Exception as error:
        raise PluginError("TEMPORARY") from error


def _get_runtime() -> _Runtime:
    global _runtime, _runtime_path
    path = models_dir()
    try:
        key = path.resolve(strict=False)
    except OSError:
        key = path
    with _runtime_lock:
        if _runtime is not None and _runtime_path == key:
            return _runtime
        runtime = _load_runtime(path)
        _runtime = runtime
        _runtime_path = key
        return runtime


def _decode_preview(image_bytes: bytes):
    """Decode a static WebP preview to an RGB uint8 array."""
    try:
        import numpy as np
        from PIL import Image
    except Exception as error:
        if not (len(image_bytes) >= 12 and image_bytes[:4] == b"RIFF"
                and image_bytes[8:12] == b"WEBP"):
            raise PluginError("INVALID_INPUT") from error
        raise PluginError("TEMPORARY") from error

    try:
        import warnings

        Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            with Image.open(BytesIO(image_bytes), formats=["WEBP"]) as image:
                if getattr(image, "is_animated", False) or getattr(image, "n_frames", 1) != 1:
                    raise PluginError("INVALID_INPUT")
                if (image.width < 1 or image.height < 1
                        or image.width * image.height > MAX_IMAGE_PIXELS):
                    raise PluginError("INVALID_INPUT")
                array = np.asarray(image.convert("RGB"), dtype=np.uint8)
        if array.ndim != 3 or array.shape[2] != 3 or array.shape[0] < 1 or array.shape[1] < 1:
            raise PluginError("INVALID_INPUT")
        return array
    except PluginError:
        raise
    except Exception as error:
        raise PluginError("INVALID_INPUT") from error


def _limit_utf16(text: str, maximum: int) -> str:
    encoded = text.encode("utf-16-le")
    if len(encoded) <= maximum * 2:
        return text
    return encoded[:maximum * 2].decode("utf-16-le", errors="ignore")


# --- PP-OCRv6 Small: detection + recognition --------------------------------
def _mini_boxes(cv2, contour):
    bounding_box = cv2.minAreaRect(contour)
    points = sorted(list(cv2.boxPoints(bounding_box)), key=lambda x: x[0])
    index_a, index_b, index_c, index_d = 0, 1, 2, 3
    if points[1][1] > points[0][1]:
        index_a = 0
        index_d = 1
    else:
        index_a = 1
        index_d = 0
    if points[3][1] > points[2][1]:
        index_b = 2
        index_c = 3
    else:
        index_b = 3
        index_c = 2
    box = [points[index_a], points[index_b], points[index_c], points[index_d]]
    return box, min(bounding_box[1])


def _box_score_fast(cv2, np, bitmap, box) -> float:
    h, w = bitmap.shape[:2]
    box = box.copy()
    xmin = max(0, min(math.floor(box[:, 0].min()), w - 1))
    xmax = max(0, min(math.ceil(box[:, 0].max()), w - 1))
    ymin = max(0, min(math.floor(box[:, 1].min()), h - 1))
    ymax = max(0, min(math.ceil(box[:, 1].max()), h - 1))
    mask = np.zeros((ymax - ymin + 1, xmax - xmin + 1), dtype=np.uint8)
    box[:, 0] = box[:, 0] - xmin
    box[:, 1] = box[:, 1] - ymin
    cv2.fillPoly(mask, box.reshape(1, -1, 2).astype(np.int32), 1)
    return float(cv2.mean(bitmap[ymin:ymax + 1, xmin:xmax + 1], mask)[0])


def _unclip(cv2, np, pyclipper, box, unclip_ratio: float):
    area = cv2.contourArea(box)
    length = cv2.arcLength(box, True)
    if length <= 0:
        return None
    distance = area * unclip_ratio / length
    offset = pyclipper.PyclipperOffset()
    offset.AddPath(box, pyclipper.JT_ROUND, pyclipper.ET_CLOSEDPOLYGON)
    expanded = offset.Execute(float(distance))
    if not expanded:
        return None
    try:
        return np.array(expanded)
    except ValueError:
        return np.array(expanded[0])


def _sort_quad_boxes(boxes):
    if len(boxes) == 0:
        return []
    ordered = sorted(boxes, key=lambda box: (box[0][1], box[0][0]))
    for i in range(len(ordered) - 1):
        for j in range(i, -1, -1):
            if abs(ordered[j + 1][0][1] - ordered[j][0][1]) < 10 and (
                    ordered[j + 1][0][0] < ordered[j][0][0]):
                ordered[j], ordered[j + 1] = ordered[j + 1], ordered[j]
            else:
                break
    return ordered


def _detect_text(runtime, rgb):
    import cv2
    import numpy as np
    import pyclipper

    height, width = rgb.shape[:2]
    if max(height, width) > OCR_DET_LIMIT_SIDE_LEN:
        ratio = float(OCR_DET_LIMIT_SIDE_LEN) / max(height, width)
    else:
        ratio = 1.0
    resize_h = int(height * ratio)
    resize_w = int(width * ratio)
    if max(resize_h, resize_w) > OCR_DET_MAX_SIDE_LIMIT:
        ratio = float(OCR_DET_MAX_SIDE_LIMIT) / max(resize_h, resize_w)
        resize_h = int(resize_h * ratio)
        resize_w = int(resize_w * ratio)
    resize_h = max(int(round(resize_h / 32) * 32), 32)
    resize_w = max(int(round(resize_w / 32) * 32), 32)
    resized = rgb if (resize_h == height and resize_w == width) else cv2.resize(
        rgb, (resize_w, resize_h))

    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    image = (resized.astype(np.float32) / 255.0 - mean) / std
    tensor = np.ascontiguousarray(image.transpose(2, 0, 1)[None], dtype=np.float32)
    prediction = runtime.ocr_det.run(None, {"x": tensor})[0]
    if prediction.ndim == 4 and prediction.shape[1] == 1:
        probability = prediction[0, 0]
    elif prediction.ndim == 3:
        probability = prediction[0]
    else:
        raise RuntimeError("unexpected text detection output")
    if probability.ndim != 2 or probability.size == 0 or not np.isfinite(probability).all():
        raise RuntimeError("invalid text detection output")

    bitmap = probability > OCR_DET_THRESH
    found = cv2.findContours(
        (bitmap * 255).astype(np.uint8), cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    if len(found) == 3:
        contours = found[1]
    elif len(found) == 2:
        contours = found[0]
    else:
        contours = ()

    predicted_h, predicted_w = probability.shape[:2]
    width_scale = width / float(predicted_w)
    height_scale = height / float(predicted_h)
    boxes = []
    for contour in list(contours)[:OCR_DET_MAX_CANDIDATES]:
        points, sside = _mini_boxes(cv2, contour)
        if sside < 3:
            continue
        points = np.array(points)
        score = _box_score_fast(cv2, np, probability, points.reshape(-1, 2))
        if OCR_DET_BOX_THRESH > score:
            continue
        expanded = _unclip(cv2, np, pyclipper, points, OCR_DET_UNCLIP_RATIO)
        if expanded is None:
            continue
        expanded = expanded.reshape(-1, 1, 2)
        box, sside = _mini_boxes(cv2, expanded)
        if sside < 5:
            continue
        box = np.array(box)
        for i in range(box.shape[0]):
            box[i, 0] = max(0, min(round(box[i, 0] * width_scale), width))
            box[i, 1] = max(0, min(round(box[i, 1] * height_scale), height))
        boxes.append(box.astype(np.int16))
    return _sort_quad_boxes(boxes)


def _crop_quad(cv2, np, rgb, points):
    bounding_box = cv2.minAreaRect(np.array(points).astype(np.int32))
    pts = sorted(list(cv2.boxPoints(bounding_box)), key=lambda x: x[0])
    index_a, index_b, index_c, index_d = 0, 1, 2, 3
    if pts[1][1] > pts[0][1]:
        index_a, index_d = 0, 1
    else:
        index_a, index_d = 1, 0
    if pts[3][1] > pts[2][1]:
        index_b, index_c = 2, 3
    else:
        index_b, index_c = 3, 2
    box = np.array([pts[index_a], pts[index_b], pts[index_c], pts[index_d]])

    crop_width = int(max(
        np.linalg.norm(box[0] - box[1]),
        np.linalg.norm(box[2] - box[3]),
    ))
    crop_height = int(max(
        np.linalg.norm(box[0] - box[3]),
        np.linalg.norm(box[1] - box[2]),
    ))
    if crop_width <= 0 or crop_height <= 0:
        return None
    destination = np.float32([
        [0, 0], [crop_width, 0], [crop_width, crop_height], [0, crop_height]])
    matrix = cv2.getPerspectiveTransform(box.astype(np.float32), destination)
    crop = cv2.warpPerspective(
        rgb, matrix, (crop_width, crop_height),
        borderMode=cv2.BORDER_REPLICATE, flags=cv2.INTER_CUBIC,
    )
    if crop.shape[0] / float(crop.shape[1]) >= 1.5:
        crop = np.rot90(crop)
    return crop


def _recognize_crop(runtime, crop) -> tuple[str, float]:
    import cv2
    import numpy as np

    height, width = crop.shape[:2]
    if height <= 0 or width <= 0:
        return "", 0.0
    channels, image_h, base_width = OCR_REC_IMAGE_SHAPE
    ratio = width / float(height)
    max_wh_ratio = max(base_width / float(image_h), ratio)
    target_width = int(image_h * max_wh_ratio)
    if target_width > OCR_REC_MAX_WIDTH:
        resized = cv2.resize(crop, (OCR_REC_MAX_WIDTH, image_h))
        resized_w = OCR_REC_MAX_WIDTH
        target_width = OCR_REC_MAX_WIDTH
    else:
        if math.ceil(image_h * ratio) > target_width:
            resized_w = target_width
        else:
            resized_w = int(math.ceil(image_h * ratio))
        resized = cv2.resize(crop, (resized_w, image_h))
    resized = resized.astype(np.float32).transpose((2, 0, 1)) / 255.0
    resized -= 0.5
    resized /= 0.5
    padded = np.zeros((channels, image_h, target_width), dtype=np.float32)
    padded[:, :, :resized_w] = resized
    logits = runtime.ocr_rec.run(None, {"x": padded[None, ...]})[0]
    if (logits.ndim != 3 or logits.shape[0] != 1
            or logits.shape[2] != len(runtime.ocr_chars) or logits.shape[1] < 1):
        raise RuntimeError("unexpected text recognition output")
    if not np.isfinite(logits).all():
        raise RuntimeError("invalid text recognition output")
    preds_idx = logits[0].argmax(axis=-1)
    chars = runtime.ocr_chars
    previous = 0
    pieces = []
    scores = []
    for step, value in enumerate(preds_idx):
        index = int(value)
        if index != previous and index != 0:
            if index < 0 or index >= len(chars):
                raise RuntimeError("invalid text recognition index")
            pieces.append(chars[index])
            # The pinned ONNX model emits softmax probabilities. Count only CTC emissions.
            scores.append(float(logits[0, step, index]))
        previous = index
    return "".join(pieces), sum(scores) / len(scores) if scores else 0.0


def _run_ocr(runtime, rgb) -> dict:
    import cv2
    import numpy as np

    height, width = rgb.shape[:2]
    remaining = MAX_OCR_UTF16_UNITS
    lines = []
    for box in _detect_text(runtime, rgb):
        if len(lines) >= 256 or remaining <= 1:
            break
        left, top = np.clip(box.min(axis=0) / (width, height), 0, 1).tolist()
        right, bottom = np.clip(box.max(axis=0) / (width, height), 0, 1).tolist()
        if not (left < right and top < bottom):
            continue
        crop = _crop_quad(cv2, np, rgb, box)
        if crop is None:
            continue
        text, score = _recognize_crop(runtime, crop)
        text = " ".join(text.split())
        if not OCR_REC_MIN_SCORE <= score <= 1 or not any(c.isalnum() for c in text):
            continue
        budget = remaining - (1 if lines else 0)
        clipped = _limit_utf16(text, budget).rstrip()
        if not any(c.isalnum() for c in clipped):
            break
        lines.append({"text": clipped, "box": [left, top, right, bottom], "score": score})
        remaining = budget - len(clipped.encode("utf-16-le")) // 2
        if clipped != text:
            break
    if not lines:
        return {"text": ""}
    return {"text": "\n".join(line["text"] for line in lines), "lines": lines}


# --- RTMDet-S object detection ----------------------------------------------
def _nms(np, boxes, scores, iou_threshold: float):
    order = np.argsort(-scores, kind="stable")
    keep = []
    while order.size:
        index = int(order[0])
        keep.append(index)
        if order.size == 1:
            break
        rest = order[1:]
        xx1 = np.maximum(boxes[index, 0], boxes[rest, 0])
        yy1 = np.maximum(boxes[index, 1], boxes[rest, 1])
        xx2 = np.minimum(boxes[index, 2], boxes[rest, 2])
        yy2 = np.minimum(boxes[index, 3], boxes[rest, 3])
        inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        area = (boxes[index, 2] - boxes[index, 0]) * (boxes[index, 3] - boxes[index, 1])
        rest_area = ((boxes[rest, 2] - boxes[rest, 0])
                     * (boxes[rest, 3] - boxes[rest, 1]))
        union = area + rest_area - inter
        iou = np.where(union > 0, inter / np.where(union > 0, union, 1.0), 0.0)
        order = rest[iou < iou_threshold]
    return keep


def _rtmdet_preprocess(rgb):
    import cv2
    import numpy as np

    height, width = rgb.shape[:2]
    ratio = min(DETECTION_INPUT_SIZE / float(width),
                DETECTION_INPUT_SIZE / float(height))
    new_width = max(1, min(DETECTION_INPUT_SIZE, int(width * ratio)))
    new_height = max(1, min(DETECTION_INPUT_SIZE, int(height * ratio)))
    canvas = np.full((DETECTION_INPUT_SIZE, DETECTION_INPUT_SIZE, 3), 114, dtype=np.uint8)
    resized = rgb if (new_width == width and new_height == height) else cv2.resize(
        rgb, (new_width, new_height), interpolation=cv2.INTER_LINEAR)
    canvas[:new_height, :new_width] = resized
    mean = np.array([123.675, 116.28, 103.53], dtype=np.float32)
    std = np.array([58.395, 57.12, 57.375], dtype=np.float32)
    tensor = (canvas.astype(np.float32) - mean) / std
    tensor = np.ascontiguousarray(tensor.transpose(2, 0, 1)[None], dtype=np.float32)
    return tensor, new_width, new_height


def _run_detection(runtime, rgb) -> dict:
    import numpy as np

    tensor, new_width, new_height = _rtmdet_preprocess(rgb)
    outputs = runtime.rtmdet.run(None, {"input": tensor})
    if len(outputs) < 2:
        raise RuntimeError("unexpected detection output")
    detections, labels = outputs[0], outputs[1]
    if (detections.ndim != 3 or detections.shape[0] != 1
            or detections.shape[2] < 5 or labels.ndim != 2
            or labels.shape[0] != 1 or labels.shape[1] != detections.shape[1]
            or not np.isfinite(detections).all()):
        raise RuntimeError("invalid detection output")

    boxes = detections[0, :, :4].astype(np.float64)
    scores = detections[0, :, 4].astype(np.float64)
    classes = labels[0].astype(np.int64)
    keep_mask = (
        (scores >= DETECTION_SCORE_THRESHOLD)
        & (classes >= 0)
        & (classes < len(_COCO80))
    )
    boxes, scores, classes = boxes[keep_mask], scores[keep_mask], classes[keep_mask]
    if boxes.shape[0] == 0:
        return {"objects": []}
    valid = (
        np.isfinite(boxes).all(axis=1)
        & (boxes[:, 2] > boxes[:, 0])
        & (boxes[:, 3] > boxes[:, 1])
    )
    boxes, scores, classes = boxes[valid], scores[valid], classes[valid]
    if boxes.shape[0] == 0:
        return {"objects": []}

    selected = _nms(np, boxes, scores, DETECTION_NMS_IOU)
    objects = []
    for index in selected:
        x1, y1, x2, y2 = (float(value) for value in boxes[index])
        left = min(1.0, max(0.0, x1 / new_width))
        top = min(1.0, max(0.0, y1 / new_height))
        right = min(1.0, max(0.0, x2 / new_width))
        bottom = min(1.0, max(0.0, y2 / new_height))
        if not (left < right and top < bottom):
            continue
        score = min(1.0, max(0.0, float(scores[index])))
        if not math.isfinite(score):
            continue
        label = unicodedata.normalize("NFC", _COCO80[int(classes[index])]).strip()
        objects.append({
            "label": label,
            "box": [left, top, right, bottom],
            "score": score,
        })
        if len(objects) >= MAX_OBJECTS:
            break
    objects.sort(key=lambda item: item["score"], reverse=True)
    return {"objects": objects}


def run(job: Job, image_bytes: bytes) -> dict:
    """Run OCR or object detection for one WebP preview under its exact grant."""
    # The SDK runner calls plugins as (preview, job); accept that order too so
    # ``--plugin nine_drive_worker.detection:run`` works as well as process().
    if type(job) is bytes and hasattr(image_bytes, "task"):
        job, image_bytes = image_bytes, job

    key = (
        getattr(job, "task", None),
        getattr(job, "model_id", None),
        getattr(job, "model_revision", None),
    )
    if key not in HANDLED:
        raise PluginError("UNSUPPORTED")

    if type(image_bytes) is not bytes or not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
        raise PluginError("INVALID_INPUT")
    rgb = _decode_preview(image_bytes)
    runtime = _get_runtime()
    try:
        if key == OCR_KEY:
            result = _run_ocr(runtime, rgb)
        else:
            result = _run_detection(runtime, rgb)
    except PluginError:
        raise
    except Exception as error:
        raise PluginError("INFERENCE_FAILED") from error
    return result


def process(preview: bytes, job: Job) -> dict:
    """Worker runner entry point: ``--plugin nine_drive_worker.detection:process``."""
    return run(job, preview)
