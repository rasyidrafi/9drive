#!/usr/bin/env python3
"""Build the three public fixture inputs (runs offline, models not needed).

Outputs (WebP previews exactly like the worker receives, max 384px, metadata
stripped by construction since we re-encode):
  fixture/cat-preview-384.webp    from fixture/originals/cat.jpg (Cat03.jpg)
  fixture/face-preview-384.webp   from fixture/originals/face.jpg (Einstein head)
  fixture/text-preview-384.webp   rendered locally with DejaVu Sans Bold:
                                  "HELLO 9DRIVE" / "REAL MODEL TEST"

Also writes fixture/*.png debug copies are NOT written. Run:
  python3 build_fixture.py [--originals DIR] [--out DIR]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TEXT_LINES = ["HELLO 9DRIVE", "REAL MODEL TEST"]


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _preview_webp(src: Path) -> bytes:
    from PIL import Image, ImageOps

    with Image.open(src) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        im.thumbnail((384, 384), Image.Resampling.LANCZOS)
        from io import BytesIO

        buf = BytesIO()
        im.save(buf, format="WEBP", quality=90, method=6)
        return buf.getvalue()


def _text_card() -> bytes:
    from io import BytesIO

    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGB", (384, 200), "white")
    draw = ImageDraw.Draw(img)
    font = None
    for candidate in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    ):
        try:
            font = ImageFont.truetype(candidate, 28)
            break
        except OSError:
            continue
    if font is None:
        font = ImageFont.load_default()
    y = 30
    for line in TEXT_LINES:
        draw.text((16, y), line, fill="black", font=font)
        y += 60
    buf = BytesIO()
    img.save(buf, format="WEBP", quality=90, method=6)
    return buf.getvalue()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--originals", default=str(HERE / "fixture" / "originals"))
    ap.add_argument("--out", default=str(HERE / "fixture"))
    args = ap.parse_args()
    originals, out = Path(args.originals), Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    manifest = {}
    for name, src_name in (("cat-preview-384.webp", "cat.jpg"), ("face-preview-384.webp", "face.jpg")):
        src = originals / src_name
        if not src.is_file():
            print(f"missing original {src}; run setup_models.py first", file=sys.stderr)
            return 1
        data = _preview_webp(src)
        (out / name).write_bytes(data)
        manifest[name] = {"source_original": src_name, "bytes": len(data), "sha256": _sha256(data)}

    data = _text_card()
    (out / "text-preview-384.webp").write_bytes(data)
    manifest["text-preview-384.webp"] = {
        "source_original": None, "rendered_lines": TEXT_LINES,
        "bytes": len(data), "sha256": _sha256(data),
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
