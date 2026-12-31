"""JPEG handler using worker-local scratch and signed direct S3 transfers.

Requires Pillow with WebP support and enough worker scratch for input and output.
"""
from __future__ import annotations

import sys

from PIL import Image, ImageOps
from nine_drive_processing import Config, JobContext, ProcessingWorker, WorkerError


def render_rendition(context: JobContext) -> dict[str, object]:
    context.raise_if_cancelled()
    if context.input_path is None:
        raise ValueError("A full input is required")
    output = context.directory / "image.webp"
    with Image.open(context.input_path, formats=["JPEG"]) as source:
        if source.width * source.height > 50_000_000:
            raise ValueError("Image exceeds example pixel budget")
        source.thumbnail((1600, 1600))
        image = ImageOps.exif_transpose(source).convert("RGB")
        image.info.clear()
        context.raise_if_cancelled()
        image.save(output, format="WEBP", quality=82)
    if output.stat().st_size > 8 * 1024 * 1024:
        raise ValueError("Rendition exceeds the output limit")
    context.upload_output("image.webp", output, content_type="image/webp")
    return {"state": "ready", "image": "image.webp"}


def main() -> int:
    try:
        worker = ProcessingWorker(
            Config.from_env(), {"image.rendition": render_rendition},
            tasks=["image.rendition"], concurrency=1,
            scratch_output_bytes=32 * 1024**2,
            capabilities={"tasks": [{"task": "image.rendition", "inputFormats": ["image/jpeg"],
                                      "maxInputBytes": "67108864", "outputFormats": ["webp"]}]},
        )
        return worker.run(install_signals=True)
    except WorkerError:
        print("Rendition worker failed.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
