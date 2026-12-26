"""Fetch pinned YuNet weights. Prepare EdgeFace separately per the plugin README."""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from examples.real_models.setup_models import MODELS, fetch
from examples.real_models.face_pipeline import YUNET_FILE

if __name__ == '__main__':
    root = Path(os.getenv('NINE_MODELS', Path.home() / '.local/share/9drive/models')) / 'face'
    root.mkdir(parents=True, exist_ok=True)
    name, url, digest, size = next(row for row in MODELS if row[0] == YUNET_FILE)
    fetch(url, root / name, digest, size)
    print('Prepare the pinned EdgeFace ONNX artifact separately; see worker/examples/real_models/README.md.')
