"""Small CPU-only reference plugin: classifies colors, not objects or people."""
from collections import Counter
from colorsys import rgb_to_hsv
from io import BytesIO

from PIL import Image, UnidentifiedImageError
from nine_drive_worker import Job, PluginError


def _color(pixel):
    hue, saturation, value = rgb_to_hsv(*(channel / 255 for channel in pixel))
    if value < 0.13:
        return 'black'
    if saturation < 0.12:
        return 'white' if value > 0.90 else 'gray'
    for boundary, color in ((15, 'red'), (45, 'orange'), (70, 'yellow'), (165, 'green'),
                            (195, 'cyan'), (255, 'blue'), (295, 'purple'), (345, 'pink')):
        if hue * 360 < boundary:
            return color
    return 'red'


def classify(preview: bytes, job: Job) -> dict:
    if (job.task, job.model_id, job.model_revision) != ('image.classification', 'example/palette', 'v1'):
        raise PluginError('UNSUPPORTED')
    try:
        with Image.open(BytesIO(preview), formats=['WEBP']) as image:
            if max(image.size) > 384 or image.is_animated:
                raise PluginError('INVALID_INPUT')
            sample = image.convert('RGB').resize((32, 32), Image.Resampling.BOX)
            colors = Counter(_color(sample.getpixel((x, y))) for y in range(32) for x in range(32))
    except (OSError, UnidentifiedImageError, ValueError, Image.DecompressionBombError):
        raise PluginError('INVALID_INPUT') from None
    return {'labels': [{'label': color, 'score': count / 1024} for color, count in colors.most_common(5)]}
