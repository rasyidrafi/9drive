"""OPTIONAL external worker plugin: real small CPU models for all six 9Drive tasks.

This module is an *example plugin*, not part of the 9Drive SDK/core. It is
loaded by the unmodified SDK via:

    PYTHONPATH=<worker>:<this dir> python -m nine_drive_worker run --plugin real_models:process

It dispatches on the exact (task, model_id, model_revision) triple from
grants.json next to this file and returns the inner result object defined by
contracts/worker/v1/PROTOCOL.md section 7. It never logs, persists, or sends
preview bytes or results anywhere; previews/results live only in memory.

Models (all public, weights only, no untrusted code execution):
  image.classification  OpenCV Zoo MobileNetV2 ONNX (fp32)          -> top-5 ImageNet labels
  image.embedding       Xenova CLIP ViT-B/32 ONNX quantized vision  -> 512-d unit vector
  image.object_detection OpenCV Zoo YOLOX-S ONNX (fp32)             -> COCO boxes (NMS)
  face.analysis         OpenCV Zoo YuNet (detect) + SFace (embed)   -> faces with 128-d vectors
  image.ocr             Tesseract 5.5.0 binary (eng) via subprocess -> exact text
  image.caption         Xenova CLIP ViT-B/32 quantized (retrieval)  -> caption = best-matching
                        sentence from a vendored, fixed template bank (see caption_bank.json).
                        This is trained caption *retrieval* (zero-shot CLIP), NOT text generation.

CRNN/PP-OCR alternative: models/text_recognition_CRNN_EN_2021sep.onnx +
text_detection_en_ppocrv3_2023may.onnx are also downloaded by setup_models.py
and exercised by tests/test_plugin.py as a second, independent OCR check.
The shipped OCR handler uses Tesseract because it preserves case/spacing on
the fixture; CRNN-EN is lowercase-only by design (see README).

Configuration (env vars, all optional):
  NINE_DRIVE_REAL_MODELS_DIR  Model directory. Default: <this file's parent>/models
  NINE_DRIVE_TESSERACT_BIN    Tesseract executable (default: "tesseract" on PATH;
                              tests may point it at an extracted .deb tree)
  NINE_DRIVE_TESSDATA_PREFIX  TESSDATA_PREFIX for that executable (else inherit env/PATH default)

Model files must already be present on disk (see setup_models.py). Missing
weights raise PluginError("TEMPORARY") so the lease is retried, never faked.

Grant IDs/revisions match ^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$ (backend tasks.ts
+ SDK MODEL regex); '+' is NOT allowed, hence e.g. "5.5.0-1b1" not "5.5.0-1+b1".
"""
from __future__ import annotations

import json
import math
import os
import subprocess
import unicodedata
from io import BytesIO
from pathlib import Path

from nine_drive_worker import Job, PluginError

HERE = Path(__file__).resolve().parent
MODELS_DIR = Path(os.environ.get("NINE_DRIVE_REAL_MODELS_DIR", str(HERE / "models"))).expanduser()

# Exact grant triples (must match grants.json).
CLASSIFICATION_KEY = ("image.classification", "opencv-zoo/mobilenetv2", "2022apr-fp32")
EMBEDDING_KEY = ("image.embedding", "xenova/clip-vit-base-patch32", "quantized-6b7c52")
DETECTION_KEY = ("image.object_detection", "opencv-zoo/yolox-s", "2022nov-fp32")
FACE_KEY = ("face.analysis", "opencv-zoo/yunet-sface", "2023mar-2021dec")
OCR_KEY = ("image.ocr", "tesseract-5.5.0/eng", "5.5.0-1b1")
CAPTION_KEY = ("image.caption", "xenova/clip-vit-base-patch32", "quantized-6b7c52")

HANDLED = frozenset((CLASSIFICATION_KEY, EMBEDDING_KEY, DETECTION_KEY, FACE_KEY, OCR_KEY, CAPTION_KEY))

# ---------------------------------------------------------------------------
# Lazy singletons (loaded at most once per process, on first matching job)
# ---------------------------------------------------------------------------
_cache: dict = {}


def _need(path: Path) -> Path:
    if not path.is_file():
        raise PluginError("TEMPORARY")
    return path


def _load_image(preview: bytes):
    """Decode a preview WebP exactly like the server sends it.

    Core may send preview-384 (the Phase 2/E2E default) or preview-1536
    (newer high-detail rendition for OCR/face). Accept either via Pillow
    with a generous decompression cap; handlers downscale as needed. An
    animated WebP is rejected (no single still preview)."""
    try:
        import cv2
        import numpy as np
        from PIL import Image

        Image.MAX_IMAGE_PIXELS = 64 * 1024 * 1024
        with Image.open(BytesIO(preview), formats=["WEBP"]) as im:
            if getattr(im, "is_animated", False):
                raise PluginError("INVALID_INPUT")
            rgb = np.array(im.convert("RGB"))
    except PluginError:
        raise
    except Exception:
        raise PluginError("INVALID_INPUT") from None
    return rgb  # HxWx3 uint8 RGB


def _softmax(logits):
    import numpy as np

    x = np.asarray(logits, dtype=np.float64)
    x = x - x.max()
    e = np.exp(x)
    return e / e.sum()


# --- MobileNetV2 classification -------------------------------------------
# ImageNet-1K class names from the OpenCV Zoo mobilenet.py LABELS_IMAGENET_1K
# table (vendored in models/imagenet1k_labels.txt by setup_models.py).
def _mobilenet():
    if "mobilenet" not in _cache:
        import cv2

        _need(MODELS_DIR / "image_classification_mobilenetv2_2022apr.onnx")
        _need(MODELS_DIR / "imagenet1k_labels.txt")
        net = cv2.dnn.readNet(str(MODELS_DIR / "image_classification_mobilenetv2_2022apr.onnx"))
        labels = (MODELS_DIR / "imagenet1k_labels.txt").read_text(encoding="utf-8").splitlines()
        if len(labels) != 1000:
            raise PluginError("TEMPORARY")
        _cache["mobilenet"] = (net, labels)
    return _cache["mobilenet"]


def _classify(rgb) -> dict:
    import cv2
    import numpy as np

    net, labels = _mobilenet()
    img = cv2.resize(rgb, (256, 256))
    img = img[16:240, 16:240]  # 224x224 center crop (Zoo demo preprocessing)
    blob = (img / 255.0 - np.array([0.485, 0.456, 0.406])) / np.array([0.229, 0.224, 0.225])
    net.setInput(blob.transpose(2, 0, 1)[None].astype(np.float32))
    probs = _softmax(net.forward()[0])
    top = np.argsort(probs)[::-1][:5]
    return {"labels": [{"label": labels[int(i)], "score": float(probs[i])} for i in top]}


# --- CLIP (embedding + caption retrieval) ---------------------------------
def _clip_sessions():
    if "clip" not in _cache:
        import onnxruntime as ort

        clip_dir = MODELS_DIR / "clip"
        _need(clip_dir / "onnx" / "vision_model_quantized.onnx")
        _need(clip_dir / "onnx" / "text_model_quantized.onnx")
        _need(clip_dir / "tokenizer.json")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 1))
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        vis = ort.InferenceSession(
            str(clip_dir / "onnx" / "vision_model_quantized.onnx"),
            sess_options=opts, providers=["CPUExecutionProvider"],
        )
        txt = ort.InferenceSession(
            str(clip_dir / "onnx" / "text_model_quantized.onnx"),
            sess_options=opts, providers=["CPUExecutionProvider"],
        )
        _cache["clip"] = (vis, txt)
    return _cache["clip"]


def _clip_image_vector(rgb):
    import cv2
    import numpy as np

    vis, _ = _clip_sessions()
    h, w = rgb.shape[:2]
    scale = 224 / min(h, w)
    resized = cv2.resize(rgb, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_CUBIC)
    y0, x0 = (resized.shape[0] - 224) // 2, (resized.shape[1] - 224) // 2
    crop = resized[y0:y0 + 224, x0:x0 + 224].astype(np.float32) / 255.0
    mean = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32)
    std = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32)
    blob = ((crop - mean) / std).transpose(2, 0, 1)[None].astype(np.float32)
    vec = vis.run(None, {"pixel_values": blob})[0][0].astype(np.float64)
    norm = float(np.linalg.norm(vec)) or 1.0
    return vec / norm


def _clip_text_vectors(texts):
    import numpy as np
    from tokenizers import Tokenizer

    _, txt = _clip_sessions()
    tok = _cache.get("clip_tokenizer")
    if tok is None:
        tok = Tokenizer.from_file(str(MODELS_DIR / "clip" / "tokenizer.json"))
        _cache["clip_tokenizer"] = tok
    rows = [tok.encode(t).ids[:77] for t in texts]
    ids = np.zeros((len(rows), 77), dtype=np.int64)
    for i, row in enumerate(rows):
        ids[i, :len(row)] = row
    out = txt.run(None, {"input_ids": ids})[0].astype(np.float64)
    norms = np.linalg.norm(out, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return out / norms


def _embed(rgb) -> dict:
    vec = _clip_image_vector(rgb)
    return {"vector": [float(v) for v in vec]}


def _caption_bank() -> list:
    if "caption_bank" not in _cache:
        path = HERE / "caption_bank.json"
        try:
            bank = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            raise PluginError("TEMPORARY") from None
        if type(bank) is not list or not bank or not all(isinstance(s, str) and s.strip() for s in bank):
            raise PluginError("TEMPORARY")
        _cache["caption_bank"] = bank
    return _cache["caption_bank"]


def _caption(rgb) -> dict:
    bank = _caption_bank()
    img_vec = _clip_image_vector(rgb)
    text_vecs = _clip_text_vectors(bank)
    best = int((text_vecs @ img_vec).argmax())
    caption = unicodedata.normalize("NFC", bank[best]).strip()
    if not caption:
        raise PluginError("INFERENCE_FAILED")
    return {"caption": caption}


# --- YOLOX-S object detection ---------------------------------------------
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


def _yolox(rgb) -> dict:
    import cv2
    import numpy as np

    if "yolox" not in _cache:
        _need(MODELS_DIR / "object_detection_yolox_2022nov.onnx")
        _cache["yolox"] = cv2.dnn.readNet(str(MODELS_DIR / "object_detection_yolox_2022nov.onnx"))
    net = _cache["yolox"]
    h, w = rgb.shape[:2]
    padded = np.ones((640, 640, 3), dtype=np.float32) * 114.0
    ratio = min(640 / h, 640 / w)
    resized = cv2.resize(rgb, (int(w * ratio), int(h * ratio)), interpolation=cv2.INTER_LINEAR).astype(np.float32)
    padded[:int(h * ratio), :int(w * ratio)] = resized
    net.setInput(padded.transpose(2, 0, 1)[None].astype(np.float32))
    dets = net.forward(net.getUnconnectedOutLayersNames())[0][0].copy()

    grids, strides = [], []
    for stride in (8, 16, 32):
        size = 640 // stride
        xv, yv = np.meshgrid(np.arange(size), np.arange(size))
        grid = np.stack((xv, yv), 2).reshape(1, -1, 2)
        grids.append(grid)
        strides.append(np.full((1, grid.shape[1], 1), stride))
    grids = np.concatenate(grids, 1)
    strides = np.concatenate(strides, 1)
    dets[:, :2] = (dets[:, :2] + grids) * strides
    dets[:, 2:4] = np.exp(dets[:, 2:4]) * strides

    boxes_xywh = np.ones_like(dets[:, :4])
    boxes_xywh[:, 0] = dets[:, 0] - dets[:, 2] / 2
    boxes_xywh[:, 1] = dets[:, 1] - dets[:, 3] / 2
    boxes_xywh[:, 2] = dets[:, 2]
    boxes_xywh[:, 3] = dets[:, 3]
    scores = dets[:, 4:5] * dets[:, 5:]
    max_scores = np.amax(scores, axis=1)
    max_idx = np.argmax(scores, axis=1)
    keep = cv2.dnn.NMSBoxesBatched(
        boxes_xywh.tolist(), max_scores.tolist(), max_idx.tolist(), 0.35, 0.5
    )
    candidates = np.concatenate([boxes_xywh, max_scores[:, None], max_idx[:, None]], axis=1)

    objects = []
    for k in keep:
        x, y, bw, bh, score, cls = (float(v) for v in candidates[k])
        left = max(0.0, min(1.0, (x / ratio) / w))
        top = max(0.0, min(1.0, (y / ratio) / h))
        right = max(0.0, min(1.0, ((x + bw) / ratio) / w))
        bottom = max(0.0, min(1.0, ((y + bh) / ratio) / h))
        if not (left < right and top < bottom):
            continue
        objects.append({"label": _COCO80[int(cls)], "box": [left, top, right, bottom], "score": float(score)})
        if len(objects) >= 64:
            break
    objects.sort(key=lambda o: -o["score"])
    return {"objects": objects}


# --- Face analysis: YuNet detection + SFace embedding ----------------------
def _faces(rgb) -> dict:
    import cv2
    import numpy as np

    if "yunet" not in _cache:
        _need(MODELS_DIR / "face_detection_yunet_2023mar.onnx")
        _need(MODELS_DIR / "face_recognition_sface_2021dec.onnx")
        _cache["yunet"] = cv2.FaceDetectorYN.create(
            str(MODELS_DIR / "face_detection_yunet_2023mar.onnx"), "", (0, 0), 0.6, 0.3, 5000
        )
        _cache["sface"] = cv2.FaceRecognizerSF.create(
            str(MODELS_DIR / "face_recognition_sface_2021dec.onnx"), ""
        )
    detector, recognizer = _cache["yunet"], _cache["sface"]
    h, w = rgb.shape[:2]
    detector.setInputSize((w, h))
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    _, detections = detector.detect(bgr)
    if detections is None:
        return {"faces": []}
    faces = []
    for det in detections[:16]:
        x, y, bw, bh = float(det[0]), float(det[1]), float(det[2]), float(det[3])
        score = float(det[14])
        left = max(0.0, min(1.0, x / w))
        top = max(0.0, min(1.0, y / h))
        right = max(0.0, min(1.0, (x + bw) / w))
        bottom = max(0.0, min(1.0, (y + bh) / h))
        if not (left < right and top < bottom):
            continue
        aligned = recognizer.alignCrop(bgr, det)
        vec = recognizer.feature(aligned)[0].astype(np.float64)
        norm = float(np.linalg.norm(vec)) or 1.0
        vec = vec / norm
        faces.append({
            "box": [left, top, right, bottom],
            "score": score,
            "vector": [float(v) for v in vec[:512]],
        })
    faces.sort(key=lambda f: -f["score"])
    return {"faces": faces}


# --- OCR via Tesseract binary ----------------------------------------------
def _tesseract_bin() -> str:
    return os.environ.get("NINE_DRIVE_TESSERACT_BIN") or "tesseract"


def _ocr(rgb) -> dict:
    import cv2

    prefix = os.environ.get("NINE_DRIVE_TESSDATA_PREFIX") or os.environ.get("TESSDATA_PREFIX")
    env = dict(os.environ)
    if prefix:
        env["TESSDATA_PREFIX"] = prefix
    ok, png = cv2.imencode('.png', cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    if not ok:
        raise PluginError("INFERENCE_FAILED")
    try:
        proc = subprocess.run(
            [_tesseract_bin(), "stdin", "stdout", "--psm", "6", "-l", "eng"],
            input=png.tobytes(), capture_output=True, timeout=120, env=env, check=False,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        raise PluginError("TEMPORARY") from None
    if proc.returncode != 0:
        raise PluginError("INFERENCE_FAILED")
    return {"text": proc.stdout.decode('utf-8')}


# --- Plugin entry point ------------------------------------------------------
def process(preview: bytes, job: Job) -> dict:
    key = (job.task, job.model_id, job.model_revision)
    handler = {
        CLASSIFICATION_KEY: _classify,
        EMBEDDING_KEY: _embed,
        DETECTION_KEY: _yolox,
        FACE_KEY: _faces,
        OCR_KEY: _ocr,
        CAPTION_KEY: _caption,
    }.get(key)
    if handler is None:
        raise PluginError("UNSUPPORTED")
    if type(preview) is not bytes or not preview:
        raise PluginError("INVALID_INPUT")
    rgb = _load_image(preview)
    try:
        result = handler(rgb)
    except PluginError:
        raise
    except Exception:
        raise PluginError("INFERENCE_FAILED") from None
    # Final finite-number guard (SDK re-validates, but never hand it NaN/inf).
    def _finite(obj):
        if isinstance(obj, float) and not math.isfinite(obj):
            raise PluginError("INFERENCE_FAILED")
        if isinstance(obj, dict):
            for v in obj.values():
                _finite(v)
        elif isinstance(obj, list):
            for v in obj:
                _finite(v)

    _finite(result)
    return result
