"""Use the same integrity-checked OpenCV assets as the reference plugin."""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from examples.real_models.setup_models import MODELS, fetch

if __name__ == '__main__':
    root = Path(os.getenv('NINE_MODELS', Path.home() / '.local/share/9drive/models')) / 'face'
    root.mkdir(parents=True, exist_ok=True)
    for name, url, digest, size in MODELS:
        if name.startswith('face_'):
            fetch(url, root / name, digest, size)
