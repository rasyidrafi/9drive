"""Florence-2 Base CPU generative captioning for the 9Drive external worker.

Grant: image.caption / microsoft/Florence-2-base / cpu-v1.

This is an optional plugin: the worker SDK stays stdlib-only and heavy
inference dependencies are imported lazily. Model weights and tokenizer files
are pinned and SHA-256 verified by ``scripts/download_florence.py`` and live in
``$NINE_MODELS/florence`` (default ``~/.local/share/9drive/models/florence``).
Inference uses quantized ONNX Runtime files and the Rust ``tokenizers`` library
only; no training/inference framework is needed.

Plugin entry points:
  run(job, image_bytes)     SDK-facing API, returns {"caption": "..."}
  process(preview, job)     adapter for ``python -m nine_drive_worker run``

Previews and results are handled in memory only and are never logged.
"""
from __future__ import annotations

from io import BytesIO
import json
import os
from pathlib import Path
from threading import Lock

from . import Job, PluginError

MODEL_ID = "microsoft/Florence-2-base"
MODEL_REVISION = "cpu-v1"
MODEL_KEY = ("image.caption", MODEL_ID, MODEL_REVISION)
HANDLED = frozenset((MODEL_KEY,))

MAX_NEW_TOKENS = 64
MAX_CAPTION_UTF16_UNITS = 1024
MAX_IMAGE_PIXELS = 40_000_000
MAX_IMAGE_BYTES = 16 * 1024 * 1024

# Files written and verified by scripts/download_florence.py.
REQUIRED_FILES = (
    "config.json",
    "generation_config.json",
    "preprocessor_config.json",
    "tokenizer.json",
    "onnx/embed_tokens_quantized.onnx",
    "onnx/encoder_model_quantized.onnx",
    "onnx/vision_encoder_quantized.onnx",
    "onnx/decoder_model_merged_quantized.onnx",
)


def models_dir() -> Path:
    """Resolve the model directory, honoring $NINE_MODELS at call time."""
    root = os.environ.get("NINE_MODELS", "").strip()
    if root:
        return Path(root).expanduser() / "florence"
    return Path.home() / ".local/share/9drive/models/florence"


class _Runtime:
    __slots__ = (
        "path", "tokenizer", "prompt_ids", "image_size", "image_mean",
        "image_std", "image_rescale", "decoder_layers", "decoder_heads",
        "head_dim", "decoder_start_token_id", "eos_token_id", "vision",
        "encoder", "embed_tokens", "decoder",
    )


_runtime = None
_runtime_path = None
_runtime_lock = Lock()


def _reset_runtime() -> None:
    """Drop cached sessions (useful for tests that change $NINE_MODELS)."""
    global _runtime, _runtime_path
    with _runtime_lock:
        _runtime = None
        _runtime_path = None


def _decode_preview(image_bytes: bytes):
    """Decode preview bytes to RGB; map unusable input to INVALID_INPUT."""
    try:
        from PIL import Image
    except ImportError as error:
        # Without Pillow we can still reject obviously non-image input.
        if not (len(image_bytes) >= 12 and image_bytes[:4] == b"RIFF"
                and image_bytes[8:12] == b"WEBP"):
            raise PluginError("INVALID_INPUT") from error
        raise PluginError("TEMPORARY") from error
    try:
        Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
        with Image.open(BytesIO(image_bytes)) as image:
            if getattr(image, "is_animated", False):
                raise PluginError("INVALID_INPUT")
            if (image.width < 1 or image.height < 1
                    or image.width * image.height > MAX_IMAGE_PIXELS):
                raise PluginError("INVALID_INPUT")
            rgb = image.convert("RGB")
        return rgb
    except PluginError:
        raise
    except Exception as error:
        raise PluginError("INVALID_INPUT") from error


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
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer
    except Exception as error:
        raise PluginError("TEMPORARY") from error

    try:
        config = json.loads((base / "config.json").read_text(encoding="utf-8"))
        generation = json.loads(
            (base / "generation_config.json").read_text(encoding="utf-8"))
        preprocessor = json.loads(
            (base / "preprocessor_config.json").read_text(encoding="utf-8"))

        text_config = config.get("text_config") or {}
        decoder_layers = int(text_config.get("decoder_layers", 6))
        decoder_heads = int(text_config.get("decoder_attention_heads", 12))
        d_model = int(text_config.get("d_model", 768))
        if decoder_layers < 1 or decoder_heads < 1 or d_model % decoder_heads:
            raise ValueError("invalid model dimensions")
        head_dim = d_model // decoder_heads

        decoder_start = generation.get(
            "decoder_start_token_id",
            text_config.get("decoder_start_token_id", config.get("decoder_start_token_id")),
        )
        eos = generation.get("eos_token_id", config.get("eos_token_id"))
        decoder_start = int(decoder_start)
        eos = int(eos)
        if decoder_start < 0 or eos < 0:
            raise ValueError("invalid generation ids")

        prompt_map = preprocessor.get("task_prompts_without_inputs") or {}
        prompt = prompt_map.get("<CAPTION>")
        if type(prompt) is not str or not prompt.strip():
            raise ValueError("missing caption prompt")

        size = preprocessor.get("size") or {}
        if "height" in size and "width" in size:
            height, width = int(size["height"]), int(size["width"])
        elif "shortest_edge" in size:
            height = width = int(size["shortest_edge"])
        else:
            height = width = 768
        if not (0 < height <= 2048 and 0 < width <= 2048):
            raise ValueError("invalid image size")

        mean = tuple(float(value) for value in preprocessor.get("image_mean", (0.485, 0.456, 0.406)))
        std = tuple(float(value) for value in preprocessor.get("image_std", (0.229, 0.224, 0.225)))
        if len(mean) != 3 or len(std) != 3 or any(value == 0 for value in std):
            raise ValueError("invalid image normalization")
        rescale = float(preprocessor.get("rescale_factor", 1.0 / 255.0))

        tokenizer = Tokenizer.from_file(str(base / "tokenizer.json"))
        prompt_ids = tokenizer.encode(prompt, add_special_tokens=True).ids
        if not prompt_ids:
            raise ValueError("empty prompt")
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
            str(base / "onnx" / filename),
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )

    try:
        runtime = _Runtime()
        runtime.path = base
        runtime.tokenizer = tokenizer
        runtime.prompt_ids = np.asarray([prompt_ids], dtype=np.int64)
        runtime.image_size = (width, height)
        runtime.image_mean = np.asarray(mean, dtype=np.float32)
        runtime.image_std = np.asarray(std, dtype=np.float32)
        runtime.image_rescale = rescale
        runtime.decoder_layers = decoder_layers
        runtime.decoder_heads = decoder_heads
        runtime.head_dim = head_dim
        runtime.decoder_start_token_id = decoder_start
        runtime.eos_token_id = eos
        runtime.vision = session("vision_encoder_quantized.onnx")
        runtime.encoder = session("encoder_model_quantized.onnx")
        runtime.embed_tokens = session("embed_tokens_quantized.onnx")
        runtime.decoder = session("decoder_model_merged_quantized.onnx")
        return runtime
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


def _preprocess(rgb, runtime: _Runtime):
    import numpy as np
    from PIL import Image

    image = rgb
    if image.size != runtime.image_size:
        image = image.resize(runtime.image_size, Image.Resampling.BICUBIC)
    array = np.asarray(image, dtype=np.float32) * np.float32(runtime.image_rescale)
    array = (array - runtime.image_mean) / runtime.image_std
    return np.ascontiguousarray(array.transpose(2, 0, 1)[None], dtype=np.float32)


def _caption(runtime: _Runtime, pixel_values) -> str:
    import numpy as np

    try:
        image_features = runtime.vision.run(
            None, {"pixel_values": pixel_values})[0]
        if image_features.ndim != 3 or image_features.shape[0] != 1:
            raise RuntimeError("unexpected vision output")
        prompt_embeds = runtime.embed_tokens.run(
            None, {"input_ids": runtime.prompt_ids})[0]
        if prompt_embeds.ndim != 3 or prompt_embeds.shape[0] != 1:
            raise RuntimeError("unexpected prompt embeddings")

        encoder_inputs = np.ascontiguousarray(
            np.concatenate((image_features, prompt_embeds), axis=1),
            dtype=np.float32,
        )
        encoder_mask = np.ones((1, encoder_inputs.shape[1]), dtype=np.int64)
        encoder_hidden = runtime.encoder.run(None, {
            "inputs_embeds": encoder_inputs,
            "attention_mask": encoder_mask,
        })[0]

        empty_cache = {}
        for layer in range(runtime.decoder_layers):
            for kind in ("decoder", "encoder"):
                for key in ("key", "value"):
                    empty_cache[f"past_key_values.{layer}.{kind}.{key}"] = (
                        np.zeros((1, runtime.decoder_heads, 0, runtime.head_dim),
                                 dtype=np.float32)
                    )

        decoder_ids = [runtime.decoder_start_token_id]
        for _ in range(MAX_NEW_TOKENS):
            decoder_embeds = runtime.embed_tokens.run(None, {
                "input_ids": np.asarray([decoder_ids], dtype=np.int64),
            })[0]
            outputs = runtime.decoder.run(None, {
                "encoder_attention_mask": encoder_mask,
                "encoder_hidden_states": encoder_hidden,
                "inputs_embeds": decoder_embeds,
                "use_cache_branch": np.asarray([False], dtype=np.bool_),
                **empty_cache,
            })
            logits = outputs[0]
            if logits.ndim != 3 or logits.shape[0] != 1 or logits.shape[2] < 1:
                raise RuntimeError("unexpected decoder logits")
            next_id = int(np.argmax(logits[0, -1]))
            if next_id == runtime.eos_token_id:
                break
            decoder_ids.append(next_id)

        caption = runtime.tokenizer.decode(
            decoder_ids[1:], skip_special_tokens=True).strip()
    except Exception as error:
        raise PluginError("INFERENCE_FAILED") from error

    if not caption:
        raise PluginError("INFERENCE_FAILED")
    encoded = caption.encode("utf-16-le")
    limit = MAX_CAPTION_UTF16_UNITS * 2
    if len(encoded) > limit:
        caption = encoded[:limit].decode("utf-16-le", errors="ignore").rstrip()
    if not caption or not caption.strip():
        raise PluginError("INFERENCE_FAILED")
    return caption


def run(job: Job, image_bytes: bytes) -> dict:
    """Caption one preview image under the exact Florence-2 grant."""
    # The SDK runner calls plugins as (preview, job); accept that order too so
    # ``--plugin nine_drive_worker.florence:run`` works as well as process().
    if type(job) is bytes and hasattr(image_bytes, "task"):
        job, image_bytes = image_bytes, job

    key = (
        getattr(job, "task", None),
        getattr(job, "model_id", None),
        getattr(job, "model_revision", None),
    )
    if key != MODEL_KEY:
        raise PluginError("UNSUPPORTED")

    if type(image_bytes) is not bytes or not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
        raise PluginError("INVALID_INPUT")
    rgb = _decode_preview(image_bytes)
    runtime = _get_runtime()
    pixel_values = _preprocess(rgb, runtime)
    caption = _caption(runtime, pixel_values)
    return {"caption": caption}


def process(preview: bytes, job: Job) -> dict:
    """Worker runner entry point: ``--plugin nine_drive_worker.florence:process``."""
    return run(job, preview)
