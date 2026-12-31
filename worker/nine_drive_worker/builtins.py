"""Host-managed plugin registry. One SDK session per grant, shared CPU pipelines."""
import json
import os
from pathlib import Path
import signal
import sys
from threading import Thread
import time

from . import Job, PluginError
from .client import Client, Config, Credential, Grant, WorkerError, grant_profile
from .edgeface import KEY as EDGEFACE_KEY
from .inference_process import InferenceProcess
from .profiles import AI_SCHEMA_VERSION, PINNED_TASKS, approved_profiles
from .runner import _check_completion_size, _infer_frames, process_job
from examples.real_models import face_artifacts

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
    ('image.classification', 'google/siglip2-base-patch16-224', 'cpu-v1'): ('SigLIP 2 Base · 224 px', siglip),
    ('image.ocr', 'paddleocr/PP-OCRv6_small', 'cpu-v1'): ('PP-OCRv6 Small', detection),
    ('image.caption', 'microsoft/Florence-2-base', 'cpu-v1'): ('Florence-2 Base', caption),
    ('image.object_detection', 'openmmlab/rtmdet-s', 'cpu-v1'): ('RTMDet-S', detection),
    ('image.embedding', 'google/siglip2-base-patch16-224', 'cpu-v1'): ('SigLIP 2 Base · 768 dimensions', siglip),
    EDGEFACE_KEY: ('YuNet + EdgeFace-S GAMMA · adaptive v2', face),
}


def _profile_available(key, profiles):
    if key not in profiles:
        return False
    if key == EDGEFACE_KEY:
        try:
            face_artifacts.release_digest(face_artifacts.RELEASE_V2)
        except face_artifacts.ArtifactError:
            return False
    return True


def manifest():
    entries = []
    profiles = approved_profiles()
    for key, (name, _) in REGISTRY.items():
        if key[0] in PINNED_TASKS and not _profile_available(key, profiles):
            continue
        grant = Grant(*key)
        grant_profile(grant)
        entries.append(dict(name=name, grant=grant.payload()))
    return entries


def infer(preview, job):
    entry = REGISTRY.get(job.key)
    if entry is None:
        raise PluginError('UNSUPPORTED')
    _, plugin = entry
    return plugin(job, preview)


def _classify_frames(frames, job):
    from .siglip import classify_frames
    if (entry := REGISTRY.get(job.key)) is None or entry[1] is not siglip:
        raise PluginError('UNSUPPORTED')
    return classify_frames(frames, job)


infer.classify_frames = _classify_frames


def serve(row, inference):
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
                print(task, process_job(client, lease, inference), flush=True)
            else:
                time.sleep(1)
        except WorkerError:
            # Pausing invalidates the session. Reauthenticate on resume.
            heartbeat = 0
            time.sleep(15)


def smoke(taxonomy, tasks):
    if set(tasks) - {key[0] for key in REGISTRY}:
        raise ValueError('Unknown smoke task')
    profiles = approved_profiles()
    for key in REGISTRY:
        if key[0] in PINNED_TASKS and not _profile_available(key, profiles):
            continue
        task, model, revision = key
        if tasks and task not in tasks:
            continue
        profile = grant_profile(Grant(*key))
        fixture = {'face.analysis': 'face', 'image.ocr': 'text'}.get(task, 'cat')
        preview = (ROOT / f'examples/real_models/fixture/{fixture}-preview-384.webp').read_bytes()
        rendition = profile.rendition if profile else 'preview-1536' if task == 'image.ocr' else 'preview-384'
        job = Job('fixture', task, AI_SCHEMA_VERSION, model, revision, 1, rendition, 'image/webp', _profile=profile,
                  **({'taxonomy_version': taxonomy['version'], '_taxonomy': taxonomy} if task == 'image.classification' else {}))
        start = time.monotonic()
        _check_completion_size(_infer_frames([preview], job, infer))
        print(task, 'ok', round(time.monotonic() - start, 3), flush=True)


def _validate_credential_rows(rows):
    known = [entry['grant'] for entry in manifest()]
    grants = [row['grant'] for row in rows]
    if not grants or any(grant not in known for grant in grants):
        raise ValueError('Reinstall workers after changing the registry')
    if len({Grant(grant['task'], grant['modelId'], grant['modelRevision']) for grant in grants}) != len(grants):
        raise ValueError('Duplicate built-in grant')


def _interrupt(_signum, _frame):
    raise KeyboardInterrupt


def serve_workers(rows):
    signal.signal(signal.SIGTERM, _interrupt)
    spec = 'nine_drive_worker.builtins:infer'
    with InferenceProcess(spec) as fast, InferenceProcess(spec) as slow:
        threads = [Thread(target=serve, args=(row, slow if row['grant']['task'] == 'image.caption' else fast),
                          daemon=True) for row in rows]
        for thread in threads:
            thread.start()
        try:
            while all(thread.is_alive() for thread in threads):
                time.sleep(5)
        except KeyboardInterrupt:
            return
    raise SystemExit(1)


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
        _validate_credential_rows(rows)
        serve_workers(rows)
    else:
        raise SystemExit('Expected manifest, smoke or serve')


if __name__ == '__main__':
    main()
