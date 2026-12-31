"""Read the approved operator manifest; descriptors never load executable code."""

from dataclasses import dataclass
from functools import lru_cache
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from types import MappingProxyType
import unicodedata

from . import PluginError
from .edgeface import KEY as _ADAPTIVE_FACE_KEY

AI_SCHEMA_VERSION = 4
PINNED_TASKS = frozenset(('face.analysis', 'image.embedding'))
MODEL_PART = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}')
MAX_DIMENSION = 2048
MAX_PROFILES = 32
MAX_PROFILE_FRAMES = 16
MAX_FACE_TRACKS = 16
_MAX_ARTIFACTS = 16
_MAX_LABEL_UNITS = 80
_ARTIFACT_KEY = re.compile(r'[a-z0-9][a-z0-9-]{0,63}')
_DIGEST = re.compile(r'[0-9a-f]{64}')
_LABEL_TRIM = (' \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007'
               '\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
_DESCRIPTOR_FIELDS = frozenset('task modelId modelRevision label contract rendition sampling maxFrames maxFaces '
                               'dimension norm metric adapter photo video peoplePolicy artifacts releaseLock'.split())
_ADAPTIVE_FACE_ARTIFACTS = (
    ('yunet-2023mar', '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'),
    ('edgeface-s-gamma-checkpoint', 'dc59abda2e8580399fd115a1eeb07e1f21156196db604b884407bcf0f17efb07'),
)


@dataclass(frozen=True, slots=True)
class Profile:
    key: tuple[str, str, str]
    adapter: str
    rendition: str
    sampling: str
    dimension: int
    norm: str
    max_frames: int
    max_faces: int
    digest: str
    artifacts: tuple[tuple[str, str], ...]


def _tuple(row):
    return row['task'], row['modelId'], row['modelRevision']


def _bounded_int(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def profile_digest(row):
    # Mirrors backend profileDigest: object keys are ordered, array entries are not.
    immutable = {key: value for key, value in row.items() if key not in {'id', 'label', 'peoplePolicy'}}
    canonical = json.dumps(immutable, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    return sha256(canonical.encode('utf-8')).hexdigest()


def _valid_label(label):
    return (type(label) is str and label == label.strip(_LABEL_TRIM)
            and not any(unicodedata.category(char) in ('Cc', 'Cf', 'Cs', 'Zl', 'Zp') for char in label)
            and 1 <= len(label.encode('utf-16-le')) // 2 <= _MAX_LABEL_UNITS)


def _valid_artifacts(artifacts):
    if type(artifacts) is not list or not 1 <= len(artifacts) <= _MAX_ARTIFACTS:
        return False
    keys = set()
    for entry in artifacts:
        if type(entry) is not dict or entry.keys() != {'key', 'sha256'}:
            return False
        key, digest = entry['key'], entry['sha256']
        if (type(key) is not str or not _ARTIFACT_KEY.fullmatch(key) or key in keys
                or type(digest) is not str or not _DIGEST.fullmatch(digest)):
            return False
        keys.add(key)
    return True


def _valid_face(row):
    common = (row['contract'] == 'face-tracks-v1' and row['rendition'] == 'preview-1536'
              and row['maxFaces'] > 0 and row['norm'] == 'l2')
    if not common:
        return False
    if _tuple(row) == _ADAPTIVE_FACE_KEY:
        return (
            row['sampling'] == 'face-adaptive-v2' and row['maxFrames'] == MAX_PROFILE_FRAMES and row['maxFaces'] == 16
            and row['dimension'] == 512 and row['video'] is True
            and row['adapter'] == 'yunet-edgeface-s-gamma-v1'
            and row['peoplePolicy'] == 'edgeface-s-heuristic-v1'
            and row['releaseLock'] == 'edgeface-release-v2'
            and tuple((entry['key'], entry['sha256']) for entry in row['artifacts']) == _ADAPTIVE_FACE_ARTIFACTS
        )
    return (row['modelId'] != _ADAPTIVE_FACE_KEY[1] and row['adapter'] == 'external'
            and row['peoplePolicy'] in (None, 'edgeface-s-heuristic-v1')
            and row['releaseLock'] is None and row['sampling'] == 'single-v1' and row['maxFrames'] == 1)


def _valid_embedding(row):
    return (row['contract'] == 'image-vector-v1' and row['rendition'] == 'preview-384'
            and row['sampling'] == 'single-v1' and row['maxFrames'] == 1 and row['maxFaces'] == 0
            and not row['video'] and row['norm'] in ('l2', 'nonzero')
            and row['adapter'] in ('clip-vit-b32-v1', 'siglip2-cpu-v1', 'external')
            and row['peoplePolicy'] is None and row['releaseLock'] is None)


def _shape(row):
    if (type(row) is not dict or row.keys() != _DESCRIPTOR_FIELDS
            or row['task'] not in PINNED_TASKS or row['photo'] is not True
            or type(row['video']) is not bool or row['metric'] != 'cosine'
            or not all(type(value) is str and MODEL_PART.fullmatch(value) for value in _tuple(row)[1:])
            or not _bounded_int(row['dimension'], 1, MAX_DIMENSION)
            or not _bounded_int(row['maxFrames'], 1, MAX_PROFILE_FRAMES)
            or not _bounded_int(row['maxFaces'], 0, MAX_FACE_TRACKS)
            or not _valid_label(row['label']) or not _valid_artifacts(row['artifacts'])):
        raise ValueError
    valid = _valid_face(row) if row['task'] == 'face.analysis' else _valid_embedding(row)
    if not valid:
        raise ValueError
    return Profile(_tuple(row), row['adapter'], row['rendition'], row['sampling'], row['dimension'],
                   row['norm'], row['maxFrames'], row['maxFaces'], profile_digest(row),
                   tuple((entry['key'], entry['sha256']) for entry in row['artifacts']))


def _manifest_path():
    # Standalone and Docker ship the manifest beside the Python package tree;
    # a source checkout keeps the same file one level above worker/.
    root = Path(__file__).resolve().parents[1]
    relative = Path('contracts/ai/profiles.json')
    packaged = root / relative
    return packaged if packaged.is_file() else root.parent / relative


def _parse_number(value):
    number = float(value)
    # JS JSON.parse has one number type: a spelling such as 512.0 is also an int.
    return int(number) if number.is_integer() else number


def _rows(raw):
    rows = json.loads(raw, parse_float=_parse_number)
    if type(rows) is not list or len(rows) > MAX_PROFILES:
        raise ValueError
    return rows


@lru_cache(maxsize=4)
def _catalog(additional):
    try:
        rows = _rows(_manifest_path().read_text(encoding='utf-8')) + _rows(additional)
        if not 1 <= len(rows) <= MAX_PROFILES:
            raise ValueError
        profiles = {}
        for row in rows:
            profile = _shape(row)
            if profile.key in profiles:
                raise ValueError
            profiles[profile.key] = profile
        return MappingProxyType(profiles)
    except (OSError, RecursionError, TypeError, ValueError) as error:
        raise ValueError('Invalid approved AI profile manifest or AI_PROFILES.') from error


def approved_profiles():
    return _catalog(os.environ.get('AI_PROFILES', '[]'))


def is_adaptive_face(profile):
    return (profile is not None and profile.key == _ADAPTIVE_FACE_KEY
            and profile.adapter == 'yunet-edgeface-s-gamma-v1'
            and profile.rendition == 'preview-1536' and profile.sampling == 'face-adaptive-v2'
            and profile.dimension == 512 and profile.norm == 'l2'
            and profile.max_frames == MAX_PROFILE_FRAMES and profile.max_faces == MAX_FACE_TRACKS)


def frame_limit(profile):
    if profile is None:
        return 4  # Open tasks, not pinned face or embedding jobs.
    if type(profile.max_frames) is int:
        if is_adaptive_face(profile):
            return MAX_PROFILE_FRAMES
        if (profile.max_frames == 1 and profile.sampling == 'single-v1'
                and profile.key[1] != _ADAPTIVE_FACE_KEY[1]):
            return 1
    raise PluginError('UNSUPPORTED')


def job_profile(job, task):
    if task not in PINNED_TASKS:
        return None
    if job is None or job.task != task:
        raise PluginError('INFERENCE_FAILED')
    profile = job._profile or approved_profiles().get(job.key)
    if profile is None or profile.key != job.key or job.rendition != profile.rendition:
        raise PluginError('UNSUPPORTED')
    return profile
