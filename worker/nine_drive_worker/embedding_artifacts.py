"""Verify precisely the bytes an approved managed embedding runtime will load."""

from hashlib import sha256

from . import PluginError

_MAX_VISION_BYTES = 128 * 1024 * 1024
_MAX_PREPROCESSOR_BYTES = 64 * 1024


def _verified_artifact(profile, artifact, limit):
    key, path = artifact
    expected = dict(profile.artifacts).get(key)
    if expected is None:
        raise PluginError('INFERENCE_FAILED')
    try:
        if not path.is_file():
            raise PluginError('TEMPORARY')
        with path.open('rb') as stream:
            data = stream.read(limit + 1)
    except OSError as error:
        raise PluginError('TEMPORARY') from error
    if not data or len(data) > limit or sha256(data).hexdigest() != expected:
        raise PluginError('INFERENCE_FAILED')
    return data


def verified_vision_bytes(profile, *, model, preprocessor):
    # The pinned adapters implement preprocessing in code. Check that the
    # accompanying reviewed configuration still corresponds to that adapter.
    _verified_artifact(profile, preprocessor, _MAX_PREPROCESSOR_BYTES)
    return _verified_artifact(profile, model, _MAX_VISION_BYTES)
