"""SigLIP 2 Base patch16-224 CPU plugin (ONNX Runtime, int8 weights).

Handles these exact grants for 9Drive workers:
  image.classification  google/siglip2-base-patch16-224 / cpu-v1
  image.embedding       google/siglip2-base-patch16-224 / cpu-v1

Classification builds hierarchical prompts dynamically from the pinned server
taxonomy attached to the job (``job._taxonomy``) and caches text embeddings per
prompt across jobs/taxonomy versions. Embedding returns an L2-normalized 768-d
SigLIP vision vector. Model files live in ``$NINE_MODELS/siglip`` (default
``~/.local/share/9drive/models/siglip``) and are fetched/verified by
``scripts/download_siglip.py``. Only ONNX Runtime CPU is used; PyTorch is never
imported or required.
"""
from __future__ import annotations

from io import BytesIO
import math
import hashlib
import time
import os
from pathlib import Path
from threading import Lock

from . import Job, PluginError
from .embedding_artifacts import verified_vision_bytes
from .profiles import job_profile

MODEL_ID = "google/siglip2-base-patch16-224"
MODEL_REVISION = "cpu-v1"
CLASSIFICATION_KEY = ("image.classification", MODEL_ID, MODEL_REVISION)
EMBEDDING_KEY = ("image.embedding", MODEL_ID, MODEL_REVISION)
HANDLED = frozenset((CLASSIFICATION_KEY, EMBEDDING_KEY))

VISION_FILE = "vision_model_int8.onnx"
PREPROCESSOR_FILE = "preprocessor_config.json"
TEXT_FILE = "text_model_int8.onnx"
TOKENIZER_FILE = "tokenizer.json"
IMAGE_SIZE = 224
MAX_TOKENS = 64
EMBEDDING_DIM = 768
MAX_IMAGE_PIXELS = 64 * 1024 * 1024
PROMPT_TEMPLATE = "This is a photo of {}."
PROMPT_BATCH_SIZE = 32

# Learned SigLIP sigmoid calibration from google/siglip2-base-patch16-224
# (model.safetensors logit_scale / logit_bias). Matches the reference
# transformers SiglipModel: sigmoid(exp(logit_scale) * cosine + logit_bias).
LOGIT_SCALE_RAW = 4.724453449249268
LOGIT_BIAS_RAW = -16.771724700927734
LOGIT_SCALE = math.exp(LOGIT_SCALE_RAW)
LOGIT_BIAS = LOGIT_BIAS_RAW

# Default server taxonomy v1, used only when a direct caller pins version 1
# without the runner-attached catalogue. Workers normally receive the exact
# pinned catalogue via job._taxonomy and never fall back across versions.
_DEFAULT_TAXONOMY_V1 = {
    "version": 1,
    "maxRoots": 12,
    "maxChildrenPerRoot": 4,
    "maxNodesPerImage": 64,
    "roots": [
        {"id": "person", "label": "person", "requiresChild": False, "children": [
            {"id": "single_person", "label": "single person"},
            {"id": "group_of_people", "label": "group of people"},
            {"id": "portrait_close_up", "label": "portrait close-up"},
            {"id": "crowd", "label": "crowd"},
            {"id": "other_person", "label": "other person"},
        ]},
        {"id": "animal", "label": "animal", "requiresChild": True, "children": [
            {"id": "dog", "label": "dog"},
            {"id": "cat", "label": "cat"},
            {"id": "bird", "label": "bird"},
            {"id": "fish_and_aquatic", "label": "fish and aquatic animals"},
            {"id": "horse_and_farm_animal", "label": "horse and farm animals"},
            {"id": "wild_animal", "label": "wild animal"},
            {"id": "insect", "label": "insect"},
            {"id": "other_animal", "label": "other animal"},
        ]},
        {"id": "plant", "label": "plant", "requiresChild": False, "children": [
            {"id": "tree", "label": "tree"},
            {"id": "flower", "label": "flower"},
            {"id": "foliage_and_grass", "label": "foliage and grass"},
            {"id": "fruit_or_vegetable_plant", "label": "fruit or vegetable plant"},
            {"id": "houseplant", "label": "houseplant"},
            {"id": "other_plant", "label": "other plant"},
        ]},
        {"id": "food", "label": "food", "requiresChild": True, "children": [
            {"id": "dish_or_meal", "label": "dish or meal"},
            {"id": "fruit", "label": "fruit"},
            {"id": "vegetable", "label": "vegetable"},
            {"id": "drink", "label": "drink"},
            {"id": "dessert_or_snack", "label": "dessert or snack"},
            {"id": "packaged_food", "label": "packaged food"},
            {"id": "other_food", "label": "other food"},
        ]},
        {"id": "document", "label": "document", "requiresChild": True, "children": [
            {"id": "letter_or_paperwork", "label": "letter or paperwork"},
            {"id": "receipt_or_invoice", "label": "receipt or invoice"},
            {"id": "book_or_newspaper_page", "label": "book or newspaper page"},
            {"id": "form", "label": "form"},
            {"id": "sign_poster_or_label", "label": "sign, poster, or label"},
            {"id": "other_document", "label": "other document"},
        ]},
        {"id": "screenshot", "label": "screenshot", "requiresChild": False, "children": [
            {"id": "app_or_phone_ui", "label": "app or phone UI"},
            {"id": "chat_or_social_media", "label": "chat or social media"},
            {"id": "web_page", "label": "web page"},
            {"id": "desktop_or_window", "label": "desktop or window"},
            {"id": "code_or_terminal", "label": "code or terminal"},
            {"id": "game_screen", "label": "game screen"},
            {"id": "other_screenshot", "label": "other screen content"},
        ]},
        {"id": "vehicle", "label": "vehicle", "requiresChild": True, "children": [
            {"id": "car", "label": "car"},
            {"id": "motorcycle", "label": "motorcycle"},
            {"id": "bicycle", "label": "bicycle"},
            {"id": "bus_or_truck", "label": "bus or truck"},
            {"id": "train", "label": "train"},
            {"id": "boat_or_ship", "label": "boat or ship"},
            {"id": "aircraft", "label": "aircraft"},
            {"id": "other_vehicle", "label": "other vehicle"},
        ]},
        {"id": "landscape", "label": "landscape", "requiresChild": False, "children": [
            {"id": "mountain_or_hill", "label": "mountain or hill"},
            {"id": "beach_or_coast", "label": "beach or coast"},
            {"id": "forest", "label": "forest"},
            {"id": "park_or_garden", "label": "park or garden"},
            {"id": "river_lake_or_waterfall", "label": "river, lake, or waterfall"},
            {"id": "field_or_farmland", "label": "field or farmland"},
            {"id": "other_landscape", "label": "other landscape"},
        ]},
        {"id": "building", "label": "building", "requiresChild": False, "children": [
            {"id": "house", "label": "house"},
            {"id": "city_building", "label": "city building"},
            {"id": "landmark_or_monument", "label": "landmark or monument"},
            {"id": "street_or_urban_scene", "label": "street or urban scene"},
            {"id": "architecture_detail", "label": "architecture detail"},
            {"id": "construction_site", "label": "construction site"},
            {"id": "other_building", "label": "other building"},
        ]},
        {"id": "interior", "label": "interior", "requiresChild": False, "children": [
            {"id": "living_area", "label": "living area"},
            {"id": "bedroom", "label": "bedroom"},
            {"id": "kitchen", "label": "kitchen"},
            {"id": "bathroom", "label": "bathroom"},
            {"id": "workspace_office", "label": "workspace or office"},
            {"id": "commercial_interior", "label": "commercial interior"},
            {"id": "other_interior", "label": "other interior"},
        ]},
        {"id": "everyday_object", "label": "everyday object", "requiresChild": False, "children": [
            {"id": "furniture", "label": "furniture"},
            {"id": "clothing_and_accessories", "label": "clothing and accessories"},
            {"id": "electronics", "label": "electronics"},
            {"id": "toy_or_game", "label": "toy or game"},
            {"id": "tool_or_equipment", "label": "tool or equipment"},
            {"id": "product_or_packaging", "label": "product or packaging"},
            {"id": "artwork", "label": "artwork"},
            {"id": "other_everyday_object", "label": "other object"},
        ]},
        {"id": "other", "label": "other", "requiresChild": False, "terminal": True, "children": []},
    ],
}


class _Runtime:
    """Lazy-loaded model/tokenizer state for one models directory."""

    def __init__(self, directory: Path, vision, text=None, tokenizer=None):
        self.directory = directory
        self.vision = vision
        self.text = text
        self.tokenizer = tokenizer
        self.image_cache = {}
        self.image_lock = Lock()
        self.prompt_cache = {}
        self.prompt_lock = Lock()


_runtime_lock = Lock()
_runtimes = {}


def models_dir() -> Path:
    """Directory holding SigLIP int8 ONNX assets."""
    root = os.environ.get("NINE_MODELS", "").strip()
    if root:
        return Path(root).expanduser() / "siglip"
    return Path.home() / ".local" / "share" / "9drive" / "models" / "siglip"


def _require_file(path: Path) -> Path:
    try:
        if not path.is_file() or path.stat().st_size <= 0:
            raise PluginError("TEMPORARY")
    except OSError as error:
        raise PluginError("TEMPORARY") from error
    return path


def _session(ort, model: Path | bytes):
    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, min(4, os.cpu_count() or 1))
    options.inter_op_num_threads = 1
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    try:
        return ort.InferenceSession(
            model if isinstance(model, bytes) else str(model), sess_options=options, providers=["CPUExecutionProvider"]
        )
    except Exception as error:
        raise PluginError("INFERENCE_FAILED") from error


def _load_tokenizer(Tokenizer, path: Path):
    try:
        tokenizer = Tokenizer.from_file(str(path))
        tokenizer.enable_truncation(max_length=MAX_TOKENS)
        tokenizer.enable_padding(length=MAX_TOKENS, pad_id=0, pad_token="<pad>")
        return tokenizer
    except Exception as error:
        raise PluginError("INFERENCE_FAILED") from error


def _get_runtime(need_text: bool, *, profile=None) -> _Runtime:
    directory = models_dir()
    try:
        location = str(directory.resolve())
    except OSError:
        location = str(directory)
    # Never reuse an unverified classification runtime for a pinned embedding.
    key = location, profile.digest if profile is not None else None
    with _runtime_lock:
        runtime = _runtimes.get(key)
        if runtime is not None:
            if need_text and runtime.text is None:
                _attach_text(runtime)
            return runtime
        try:
            import onnxruntime as ort
        except ImportError as error:
            raise PluginError("TEMPORARY") from error
        if profile is None:
            model = _require_file(directory / VISION_FILE)
        else:
            if profile.adapter != 'siglip2-cpu-v1':
                raise PluginError('UNSUPPORTED')
            model = verified_vision_bytes(profile, model=('siglip2-int8-vision', directory / VISION_FILE),
                                          preprocessor=('siglip2-preprocessor', directory / PREPROCESSOR_FILE))
        vision = _session(ort, model)
        runtime = _Runtime(directory, vision)
        if need_text:
            _attach_text(runtime)
        _runtimes[key] = runtime
        return runtime


def _attach_text(runtime: _Runtime) -> None:
    try:
        import onnxruntime as ort
        from tokenizers import Tokenizer
    except ImportError as error:
        raise PluginError("TEMPORARY") from error
    _require_file(runtime.directory / TEXT_FILE)
    _require_file(runtime.directory / TOKENIZER_FILE)
    runtime.text = _session(ort, runtime.directory / TEXT_FILE)
    runtime.tokenizer = _load_tokenizer(Tokenizer, runtime.directory / TOKENIZER_FILE)


def _reset_caches() -> None:
    """Clear loaded sessions/prompt caches (tests/reloads)."""
    with _runtime_lock:
        _runtimes.clear()


def _output_name(session, preferred: str) -> str:
    names = [output.name for output in session.get_outputs()]
    if preferred in names:
        return preferred
    if names:
        return names[-1]
    raise PluginError("INFERENCE_FAILED")


def _run_vision(runtime: _Runtime, pixel_values):
    try:
        name = _output_name(runtime.vision, "pooler_output")
        outputs = runtime.vision.run([name], {"pixel_values": pixel_values})
    except PluginError:
        raise
    except Exception as error:
        raise PluginError("INFERENCE_FAILED") from error
    if not outputs:
        raise PluginError("INFERENCE_FAILED")
    return outputs[0]


def _run_text(runtime: _Runtime, input_ids):
    try:
        name = _output_name(runtime.text, "pooler_output")
        outputs = runtime.text.run([name], {"input_ids": input_ids})
    except PluginError:
        raise
    except Exception as error:
        raise PluginError("INFERENCE_FAILED") from error
    if not outputs:
        raise PluginError("INFERENCE_FAILED")
    return outputs[0]


def _decode_preprocess(image_bytes) -> "object":
    if type(image_bytes) is not bytes or not image_bytes:
        raise PluginError("INVALID_INPUT")
    try:
        import numpy as np
        from PIL import Image, UnidentifiedImageError
    except ImportError as error:
        raise PluginError("TEMPORARY") from error
    try:
        with Image.open(BytesIO(image_bytes), formats=["WEBP"]) as image:
            if getattr(image, "is_animated", False):
                raise PluginError("INVALID_INPUT")
            width, height = image.size
            if width < 1 or height < 1 or width * height > MAX_IMAGE_PIXELS:
                raise PluginError("INVALID_INPUT")
            # preprocessor_config.json resample=2 (PIL BILINEAR).
            rgb = image.convert("RGB").resize((IMAGE_SIZE, IMAGE_SIZE), Image.Resampling.BILINEAR)
            pixels = np.asarray(rgb, dtype=np.float32)
    except PluginError:
        raise
    except (OSError, UnidentifiedImageError, ValueError, Image.DecompressionBombError) as error:
        raise PluginError("INVALID_INPUT") from error
    except Exception as error:
        raise PluginError("INVALID_INPUT") from error
    # SigLIP image processor: rescale 1/255, normalize mean=std=0.5 =>
    # (pixel / 255 - 0.5) / 0.5 = pixel / 127.5 - 1.
    pixels = pixels / 127.5 - 1.0
    pixels = np.ascontiguousarray(pixels.transpose(2, 0, 1)[None], dtype=np.float32)
    return pixels


def _image_vector(runtime: _Runtime, pixels):
    # Cache at most 32 derived vectors per runtime; never retain image
    # or pixel buffers. Unverified classification vectors stay separate.
    fingerprint = hashlib.sha256(pixels.tobytes()).digest()
    with runtime.image_lock:
        now = time.monotonic()
        cache = runtime.image_cache
        while cache and next(iter(cache.values()))[0] <= now:
            del cache[next(iter(cache))]
        if fingerprint in cache:
            return cache.pop(fingerprint)[1]
        vector = _encode_image(runtime, pixels)
        if len(cache) >= 32:
            del cache[next(iter(cache))]
        cache[fingerprint] = (now + 60, vector)
        return vector


def _encode_image(runtime: _Runtime, pixels):
    try:
        import numpy as np
    except ImportError as error:
        raise PluginError("TEMPORARY") from error
    raw = _run_vision(runtime, pixels)
    vector = np.asarray(raw, dtype=np.float64).reshape(-1)
    if vector.size != EMBEDDING_DIM or not np.isfinite(vector).all():
        raise PluginError("INFERENCE_FAILED")
    norm = float(np.linalg.norm(vector))
    if not math.isfinite(norm) or norm <= 0.0:
        raise PluginError("INFERENCE_FAILED")
    return vector / norm


def _validate_taxonomy(doc, version: int) -> dict:
    def fail():
        raise PluginError("INFERENCE_FAILED")

    if type(doc) is not dict or doc.get("version") != version or type(version) is not int or version < 1:
        fail()
    roots = doc.get("roots")
    if type(roots) is not list or not 1 <= len(roots) <= 12:
        fail()
    max_roots = doc.get("maxRoots", 12)
    max_children = doc.get("maxChildrenPerRoot", 4)
    max_nodes = doc.get("maxNodesPerImage", 64)
    if (type(max_roots) is not int or not 1 <= max_roots <= 12
            or type(max_children) is not int or not 1 <= max_children <= 4
            or type(max_nodes) is not int or not 1 <= max_nodes <= 64):
        fail()
    terminals = 0
    seen_roots = set()
    for root in roots:
        if type(root) is not dict:
            fail()
        label = root.get("label")
        requires = root.get("requiresChild", False)
        terminal = root.get("terminal", False)
        children = root.get("children")
        if (type(label) is not str or not label.strip() or len(label.encode("utf-16-le")) > 160
                or type(requires) is not bool or type(terminal) is not bool
                or type(children) is not list):
            fail()
        folded = label.strip().casefold()
        if folded in seen_roots:
            fail()
        seen_roots.add(folded)
        if terminal:
            terminals += 1
            if terminals > 1 or children or requires:
                fail()
            continue
        if not children:
            fail()
        seen_children = set()
        for child in children:
            if type(child) is not dict:
                fail()
            clabel = child.get("label")
            if type(clabel) is not str or not clabel.strip() or len(clabel.encode("utf-16-le")) > 160:
                fail()
            folded_child = clabel.strip().casefold()
            if folded_child in seen_children:
                fail()
            seen_children.add(folded_child)
    if terminals > 1:
        fail()
    worst_case = len(roots) + (len(roots) - terminals) * max_children
    if worst_case > max_nodes:
        fail()
    return doc


def _taxonomy_for_job(job: Job) -> dict:
    version = getattr(job, "taxonomy_version", None)
    if type(version) is not int or version < 1:
        raise PluginError("INFERENCE_FAILED")
    doc = getattr(job, "_taxonomy", None)
    if doc is not None:
        return _validate_taxonomy(doc, version)
    if version == 1:
        return _validate_taxonomy(_DEFAULT_TAXONOMY_V1, 1)
    raise PluginError("TEMPORARY")


def _clamp_score(value) -> float:
    if type(value) is bool:
        raise PluginError("INFERENCE_FAILED")
    try:
        score = float(value)
    except (TypeError, ValueError) as error:
        raise PluginError("INFERENCE_FAILED") from error
    if not math.isfinite(score):
        raise PluginError("INFERENCE_FAILED")
    if score <= 0.0:
        return 0.0
    if score >= 1.0:
        return 1.0
    return score


# Selection heuristics for this INT8 profile, not calibrated probabilities.
# An absolute floor prevents a weak best match from admitting a long tail.
MIN_MATCH = 0.001
BEST_FRACTION = 0.5


def _compose_classification(doc: dict, root_scores, child_scores) -> dict:
    """Fold independent SigLIP presence scores into the pinned hierarchy.

    Root presence is max(direct root score, best child score); emitted roots
    are sorted by presence. The terminal label is a fallback, not a rival
    to concrete matches. Children are capped by
    the taxonomy budgets and requiresChild/terminal rules are enforced.
    """
    roots = doc["roots"]
    version = doc["version"]
    max_roots = int(doc.get("maxRoots", 12))
    max_children = int(doc.get("maxChildrenPerRoot", 4))
    max_nodes = int(doc.get("maxNodesPerImage", 64))
    if len(root_scores) != len(roots) or len(child_scores) != len(roots):
        raise PluginError("INFERENCE_FAILED")

    entries = []
    for index, root in enumerate(roots):
        direct = _clamp_score(root_scores[index])
        children = root.get("children", [])
        scores = child_scores[index]
        if len(scores) != len(children):
            raise PluginError("INFERENCE_FAILED")
        if root.get("terminal"):
            presence = direct
            children_scores = []
        else:
            children_scores = [
                {"label": child["label"], "score": _clamp_score(score)}
                for child, score in zip(children, scores)
            ]
            children_scores.sort(key=lambda item: item["score"], reverse=True)
            presence = max([direct] + [item["score"] for item in children_scores])
        entries.append({
            "label": root["label"],
            "score": presence,
            "children": children_scores,
            "requiresChild": bool(root.get("requiresChild", False)),
            "terminal": bool(root.get("terminal", False)),
        })

    terminal = next((entry for entry in entries if entry["terminal"]), None)
    concrete = [entry for entry in entries if not entry["terminal"]]
    if not concrete:
        selected = [terminal] if terminal is not None else []
    else:
        concrete.sort(key=lambda entry: entry["score"], reverse=True)
        if terminal is not None and concrete[0]["score"] < MIN_MATCH:
            selected = [terminal]
        else:
            best = concrete[0]["score"]
            cutoff = max(MIN_MATCH, best * BEST_FRACTION)
            selected = [entry for entry in concrete if entry["score"] >= cutoff][:max_roots]
            if not selected:
                selected = [concrete[0]]

    rendered = []
    for entry in selected:
        if entry["terminal"]:
            rendered.append({"label": entry["label"], "score": entry["score"]})
            continue
        children = entry["children"]
        chosen = []
        if children:
            child_cutoff = max(MIN_MATCH, entry["score"] * BEST_FRACTION)
            chosen = [child for child in children if child["score"] >= child_cutoff][:max_children]
            # In the seed catalogue "other person" etc. are alternatives to
            # specific children. Do not reinterpret arbitrary custom labels.
            if version == 1 and len(chosen) > 1:
                specific = [child for child in chosen if not child["label"].startswith("other ")]
                chosen = specific or chosen
            if not chosen and entry["requiresChild"]:
                chosen = children[:1]
        if entry["requiresChild"] and not chosen:
            raise PluginError("INFERENCE_FAILED")
        item = {"label": entry["label"], "score": entry["score"]}
        if chosen:
            item["children"] = [
                {"label": child["label"], "score": child["score"]} for child in chosen
            ]
        rendered.append(item)

    total = sum(1 + len(item.get("children", [])) for item in rendered)
    while total > max_nodes:
        candidates = []
        for entry, item in zip(selected, rendered):
            kids = item.get("children", [])
            minimum = 1 if entry["requiresChild"] and not entry["terminal"] else 0
            if len(kids) > minimum:
                candidates.append((kids[-1]["score"], item, kids))
        if candidates:
            _, item, kids = min(candidates, key=lambda candidate: candidate[0])
            kids.pop()
            if not kids:
                item.pop("children", None)
            total -= 1
            continue
        if len(rendered) <= 1:
            raise PluginError("INFERENCE_FAILED")
        drop = min(range(len(rendered)), key=lambda i: rendered[i]["score"])
        total -= 1 + len(rendered[drop].get("children", []))
        rendered.pop(drop)
        selected.pop(drop)
    if not rendered:
        raise PluginError("INFERENCE_FAILED")
    return {"taxonomyVersion": version, "labels": rendered}


def _prompt_embeddings(runtime: _Runtime, prompts):
    try:
        import numpy as np
    except ImportError as error:
        raise PluginError("TEMPORARY") from error
    with runtime.prompt_lock:
        missing = []
        seen = set()
        for prompt in prompts:
            if prompt not in runtime.prompt_cache and prompt not in seen:
                seen.add(prompt)
                missing.append(prompt)
        for start in range(0, len(missing), PROMPT_BATCH_SIZE):
            batch = missing[start:start + PROMPT_BATCH_SIZE]
            try:
                encodings = runtime.tokenizer.encode_batch(batch)
                ids = np.asarray([encoding.ids for encoding in encodings], dtype=np.int64)
            except Exception as error:
                raise PluginError("INFERENCE_FAILED") from error
            if ids.ndim != 2 or ids.shape[1] != MAX_TOKENS:
                padded = np.zeros((len(batch), MAX_TOKENS), dtype=np.int64)
                for index, encoding in enumerate(encodings):
                    row = encoding.ids[:MAX_TOKENS]
                    padded[index, :len(row)] = row
                ids = padded
            raw = _run_text(runtime, ids)
            vectors = np.asarray(raw, dtype=np.float64)
            if (vectors.ndim != 2 or vectors.shape[0] != len(batch)
                    or vectors.shape[1] != EMBEDDING_DIM or not np.isfinite(vectors).all()):
                raise PluginError("INFERENCE_FAILED")
            norms = np.linalg.norm(vectors, axis=1, keepdims=True)
            if not np.isfinite(norms).all() or (norms <= 0).any():
                raise PluginError("INFERENCE_FAILED")
            vectors = vectors / norms
            for prompt, vector in zip(batch, vectors):
                runtime.prompt_cache[prompt] = vector.copy()
        return np.stack([runtime.prompt_cache[prompt] for prompt in prompts], axis=0)


def _scores(runtime: _Runtime, image_vector, doc: dict):
    try:
        import numpy as np
    except ImportError as error:
        raise PluginError("TEMPORARY") from error
    prompts = []
    index = 0
    root_positions = []
    child_positions = []
    for root in doc["roots"]:
        root_positions.append(index)
        prompts.append(PROMPT_TEMPLATE.format(root["label"]))
        index += 1
        positions = []
        for child in root["children"]:
            positions.append(index)
            prompts.append(PROMPT_TEMPLATE.format(child["label"]))
            index += 1
        child_positions.append(positions)
    vectors = _prompt_embeddings(runtime, prompts)
    cosines = np.clip(vectors @ image_vector, -1.0, 1.0)
    logits = cosines * LOGIT_SCALE + LOGIT_BIAS
    probs = 1.0 / (1.0 + np.exp(-np.clip(logits, -60.0, 60.0)))
    root_scores = [_clamp_score(probs[position]) for position in root_positions]
    child_scores = [
        [_clamp_score(probs[position]) for position in positions]
        for positions in child_positions
    ]
    return root_scores, child_scores


def process(preview: bytes, job: Job) -> dict:
    """Adapter for ``python -m nine_drive_worker run --plugin ...:process``."""
    return run(job, preview)


def run(job: Job, image_bytes: bytes) -> dict:
    """Return the SDK inner result for a classification/embedding job."""
    key = (getattr(job, "task", None), getattr(job, "model_id", None),
           getattr(job, "model_revision", None))
    if key not in HANDLED:
        raise PluginError("UNSUPPORTED")
    if type(image_bytes) is not bytes or not image_bytes:
        raise PluginError("INVALID_INPUT")
    if key == EMBEDDING_KEY:
        pixels = _decode_preprocess(image_bytes)
        runtime = _get_runtime(need_text=False, profile=job_profile(job, job.task))
        vector = _image_vector(runtime, pixels)
        return {"vector": [0.0 if value == 0.0 else float(value) for value in vector]}
    return classify_frames([image_bytes], job)


def _frame_scores(image_bytes, doc):
    pixels = _decode_preprocess(image_bytes)
    # A spatially constant image contains no identifiable subject. Avoid
    # selecting spurious subjects from the model's flat-colour priors.
    if (pixels == pixels[:, :, :1, :1]).all():
        for root in doc["roots"]:
            if root.get("terminal"):
                return [0.0] * len(doc['roots']), [[0.0] * len(r.get('children', [])) for r in doc['roots']]
    runtime = _get_runtime(need_text=True)
    vector = _image_vector(runtime, pixels)
    return _scores(runtime, vector, doc)


def classify_frames(frames, job):
    if (job.task, job.model_id, job.model_revision) not in HANDLED or job.task != 'image.classification':
        raise PluginError('UNSUPPORTED')
    doc = _taxonomy_for_job(job)
    scores = [_frame_scores(frame, doc) for frame in frames]
    if len(scores) == 1:
        return _compose_classification(doc, *scores[0])

    def pool(values):
        top = sorted(values, reverse=True)[:2]
        support = sum(value >= MIN_MATCH for value in values) / len(values)
        # Match scores can be as small as .001. Keep support multiplicative:
        # adding .2 would promote weak labels above much stronger matches.
        return (sum(top) / 2) * (0.8 + 0.2 * support)

    roots, children = zip(*scores)
    return _compose_classification(doc, [pool(column) for column in zip(*roots)],
                                   [[pool(column) for column in zip(*group)] for group in zip(*children)])


process.classify_frames = classify_frames
