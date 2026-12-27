"""Host-managed plugin registry. One SDK session per grant, shared CPU pipelines."""
import json
import os
from pathlib import Path
import sys
from threading import Lock, Thread
import time

from . import Job, PluginError
from .client import Client, Config, Credential, Grant, WorkerError
from .faces import MODEL_ID as FACE_MODEL_ID, MODEL_REVISION as FACE_MODEL_REVISION
from .runner import process_job, validate_result

ROOT = Path(__file__).resolve().parents[1]
MODELS = Path(os.getenv('NINE_MODELS', Path.home() / '.local/share/9drive/models'))


def face(job, preview):
    os.environ.setdefault('NINE_DRIVE_REAL_MODELS_DIR', str(MODELS / 'face'))
    from examples.real_models.real_models import process
    return process(preview, job)


def siglip(job, preview):
    from .siglip import run
    return run(job, preview)


def detection(job, preview):
    from .detection import run
    return run(job, preview)


def caption(job, preview):
    from .florence import run
    return run(job, preview)


# The same registry supplies both the server registration and the SDK dispatch.
REGISTRY = {
    'image.classification': ('SigLIP 2 Base · 224 px', 'google/siglip2-base-patch16-224', 'cpu-v1', siglip),
    'image.ocr': ('PP-OCRv6 Small', 'paddleocr/PP-OCRv6_small', 'cpu-v1', detection),
    'image.caption': ('Florence-2 Base', 'microsoft/Florence-2-base', 'cpu-v1', caption),
    'image.object_detection': ('RTMDet-S', 'openmmlab/rtmdet-s', 'cpu-v1', detection),
    'image.embedding': ('SigLIP 2 Base · 768 dimensions', 'google/siglip2-base-patch16-224', 'cpu-v1', siglip),
    'face.analysis': ('YuNet + EdgeFace-S GAMMA', FACE_MODEL_ID, FACE_MODEL_REVISION, face),
}
FAST = Lock()
SLOW = Lock()


def manifest():
    return [dict(name=name, grant=Grant(task, model, revision).payload())
            for task, (name, model, revision, _) in REGISTRY.items()]


def infer(preview, job):
    _, model, revision, plugin = REGISTRY[job.task]
    if (job.model_id, job.model_revision) != (model, revision):
        raise PluginError('UNSUPPORTED')
    with SLOW if plugin is caption else FAST:
        return plugin(job, preview)


def _classify_frames(frames, job):
    from .siglip import classify_frames
    with FAST:
        return classify_frames(frames, job)


infer.classify_frames = _classify_frames


def serve(row):
    grant = row['grant']
    task = grant['task']
    client = Client(Config('http://127.0.0.1:4000/worker/v2/ai', (
        Grant(task, grant['modelId'], grant['modelRevision']),)), Credential(row['workerId'], row['secret']))
    heartbeat = 0
    while True:
        try:
            if time.monotonic() >= heartbeat:
                client.heartbeat()
                heartbeat = time.monotonic() + 45
            lease = client.claim(20)
            if lease:
                print(task, process_job(client, lease, infer), flush=True)
            else:
                time.sleep(1)
        except WorkerError:
            # Pausing invalidates the session. Reauthenticate on resume.
            heartbeat = 0
            time.sleep(15)


def smoke(taxonomy, tasks):
    for task in tasks or REGISTRY:
        _, model, revision, _ = REGISTRY[task]
        fixture = {'face.analysis': 'face', 'image.ocr': 'text'}.get(task, 'cat')
        preview = (ROOT / f'examples/real_models/fixture/{fixture}-preview-384.webp').read_bytes()
        rendition = 'preview-1536' if task in ('face.analysis', 'image.ocr') else 'preview-384'
        job = Job('fixture', task, 1, model, revision, 1, rendition, 'image/webp',
                  **({'taxonomy_version': taxonomy['version'], '_taxonomy': taxonomy} if task == 'image.classification' else {}))
        start = time.monotonic()
        validate_result(infer(preview, job), task, job)
        print(task, 'ok', round(time.monotonic() - start, 3), flush=True)


def main():
    if sys.argv[1] == 'manifest':
        print(json.dumps(manifest()))
    elif sys.argv[1] == 'smoke':
        smoke(json.load(sys.stdin), sys.argv[2:])
    elif sys.argv[1] == 'serve':
        path = Path(sys.argv[2])
        if path.stat().st_mode & 0o077:
            raise PermissionError('Private worker file required')
        rows = json.loads(path.read_text())
        if not rows or any(row['grant'] not in [entry['grant'] for entry in manifest()] for row in rows):
            raise ValueError('Reinstall workers after changing the registry')
        if sum(row['grant']['task'] == 'face.analysis' for row in rows) > 1:
            raise ValueError('Only one built-in face grant may run per worker process')
        threads = [Thread(target=serve, args=(row,), daemon=True) for row in rows]
        for thread in threads:
            thread.start()
        while all(thread.is_alive() for thread in threads):
            time.sleep(5)
        raise SystemExit(1)
    else:
        raise SystemExit('Expected manifest, smoke or serve')


if __name__ == '__main__':
    main()
