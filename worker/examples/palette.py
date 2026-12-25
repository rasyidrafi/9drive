"""Small CPU-only reference plugin: measures colors, not objects or people.

Its output is mapped onto the fixed taxonomy v1 labels only so the worker
smoke test can exercise a valid hierarchical classification response. The
scores are still color proportions, never semantic confidence.
"""
from collections import Counter
from colorsys import rgb_to_hsv
from io import BytesIO

from PIL import Image, UnidentifiedImageError
from nine_drive_worker import Job, PluginError

# Conservative colour stand-ins for taxonomy v1. Colours without an obvious
# visual category use the exclusive terminal fallback instead of guessing.
_COLOR_TO_TAXONOMY_V1 = {
    'green': ('plant', 'foliage and grass'),
    'cyan': ('landscape', 'river, lake, or waterfall'),
    'blue': ('landscape', 'river, lake, or waterfall'),
    'pink': ('plant', 'flower'),
    'purple': ('plant', 'flower'),
}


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
    if job.taxonomy_version != 1:
        raise PluginError('UNSUPPORTED')
    try:
        with Image.open(BytesIO(preview), formats=['WEBP']) as image:
            if max(image.size) > 384 or image.is_animated:
                raise PluginError('INVALID_INPUT')
            sample = image.convert('RGB').resize((32, 32), Image.Resampling.BOX)
            colors = Counter(_color(sample.getpixel((x, y))) for y in range(32) for x in range(32))
    except (OSError, UnidentifiedImageError, ValueError, Image.DecompressionBombError):
        raise PluginError('INVALID_INPUT') from None
    color, count = colors.most_common(1)[0]
    score = count / 1024
    root, child = _COLOR_TO_TAXONOMY_V1.get(color, ('other', None))
    entry = {'label': root, 'score': score}
    if child is not None:
        entry['children'] = [{'label': child, 'score': score}]
    return {'taxonomyVersion': 1, 'labels': [entry]}
