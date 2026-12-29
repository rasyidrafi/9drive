from dataclasses import replace
import json
import os
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from nine_drive_worker import Job, PluginError, builtins
from nine_drive_worker.client import Client, Config, Grant, ProtocolError, WorkerError, parse_grants
from nine_drive_worker.edgeface import KEY as FACE_A
from nine_drive_worker.faces import QUALITY_FIELDS
from nine_drive_worker.profiles import approved_profiles, profile_digest
from nine_drive_worker.runner import _check_completion_size, _infer_frames, validate_result

FACE_S = ('face.analysis', 'fixture/face-s', 'test-v1')
IMAGE = ('image.embedding', 'fixture/image-vector', 'test-v1')
OCR = ('image.ocr', 'fixture/reader', 'test-v1')
_GOLDEN = Path(__file__).resolve().parents[2] / 'contracts/ai/profile-digests.fixture.json'
BUILTIN_DIGESTS = {
    (row['task'], row['modelId'], row['modelRevision']): row['profileDigest']
    for row in json.loads(_GOLDEN.read_text(encoding='utf-8'))
}
# Additional profiles use the same canonical JSON representation as the presets.
DIGESTS = {
    **BUILTIN_DIGESTS,
    FACE_S: '58e093d7b0fbf10fa062ad1f173c9639d3999ef9c699e125bc8dd727e2bd27b4',
    IMAGE: 'de858caae2d40f6efb22f980da556c12a3c721266c6f425fff1321fb7aa55d9d',
}
_FIXTURE = Path(__file__).parent / 'fixtures/additional-profiles.json'


def face(dimension):
    return {'box': [0.2, 0.2, 0.5, 0.5], 'score': 1, 'quality': dict.fromkeys(QUALITY_FIELDS, 1),
            'vector': [1] + [0] * (dimension - 1)}


def claim(client, key, rendition, *, digest=...):
    raw = {**Grant(*key).payload(), 'id': 'fb885c72-c2a9-4634-b26c-28606181e8ee',
           'leaseToken': 'fixture', 'schemaVersion': 4, 'attempt': 1, 'leaseExpiresAt': '2100-01-01T00:00:00Z',
           'input': {'type': 'image', 'mimeType': 'image/webp', 'rendition': rendition}}
    digest = DIGESTS.get(key) if digest is ... else digest
    if digest is not None:
        raw['profileDigest'] = digest
    with patch.object(client, '_authorized', return_value={'job': raw}) as request:
        try:
            return client.claim(0).job
        finally:
            request.assert_called_once()


class ProfileTests(unittest.TestCase):
    def setUp(self):
        raw = _FIXTURE.read_text(encoding='utf-8')
        env = patch.dict(os.environ, {'AI_PROFILES': raw})
        env.start()
        self.addCleanup(env.stop)
        payloads = [Grant(*key).payload() for key in (FACE_A, FACE_S, IMAGE, OCR)]
        self.client = Client(Config('https://example.invalid/worker/v2/ai', parse_grants(json.dumps(payloads))))

    def test_claim_fails_closed_on_missing_wrong_or_unexpected_digest(self):
        for key, rendition in ((FACE_A, 'preview-1536'), (IMAGE, 'preview-384')):
            for digest in (None, '0' * 64, DIGESTS[key].upper(), {'digest': DIGESTS[key]}):
                with self.assertRaises(ProtocolError):
                    claim(self.client, key, rendition, digest=digest)
        self.assertEqual(claim(self.client, OCR, 'preview-1536').key, OCR)
        with self.assertRaises(ProtocolError):
            claim(self.client, OCR, 'preview-1536', digest=DIGESTS[FACE_A])

    def test_digest_ignores_mutable_metadata_but_covers_artifacts_and_bounds(self):
        face_s, _ = json.loads(_FIXTURE.read_text(encoding='utf-8'))
        self.assertEqual(profile_digest(face_s), DIGESTS[FACE_S])
        self.assertEqual(profile_digest({**face_s, 'id': 'fixture', 'label': 'Updated',
                                         'peoplePolicy': 'edgeface-s-heuristic-v1'}), DIGESTS[FACE_S])
        self.assertNotEqual(profile_digest({**face_s, 'maxFaces': 3}), DIGESTS[FACE_S])
        artifact, = face_s['artifacts']
        self.assertNotEqual(profile_digest({**face_s, 'artifacts': [{**artifact, 'sha256': '1' * 64}]}), DIGESTS[FACE_S])
        reversed_metadata = dict(reversed(list(artifact.items())))
        self.assertEqual(profile_digest({**face_s, 'artifacts': [reversed_metadata]}), DIGESTS[FACE_S])

    def test_invalid_descriptor_metadata_rejected_before_enrollment(self):
        face_s, image = json.loads(_FIXTURE.read_text(encoding='utf-8'))
        artifact, = face_s['artifacts']
        for bad in ({**face_s, **update} for update in (
                {'label': ' face'}, {'label': '👋' * 41}, {'artifacts': []}, {'artifacts': [artifact, artifact]},
                {'artifacts': [{**artifact, 'key': '-invalid'}]}, {'artifacts': [{**artifact, 'sha256': 'f'}]},
                {'releaseLock': 'edgeface-release-v1'}, {'peoplePolicy': 'unknown'}, {'adapter': 'invalid'},
                {'dimension': 2049}, {'maxFaces': 0}, {'maxFrames': 5}, {'sampling': 'face-diversity-v1'})):
            with patch.dict(os.environ, {'AI_PROFILES': json.dumps([bad])}), self.assertRaises(WorkerError):
                parse_grants(json.dumps([Grant(*FACE_S).payload()]))
        for update in ({'releaseLock': 'edgeface-release-v1'}, {'peoplePolicy': 'edgeface-s-heuristic-v1'},
                       {'adapter': 'yunet-edgeface-s-gamma-v1'}, {'maxFrames': 2}):
            with patch.dict(os.environ, {'AI_PROFILES': json.dumps([{**image, **update}])}), self.assertRaises(WorkerError):
                parse_grants(json.dumps([Grant(*IMAGE).payload()]))

    def test_face_profiles_keep_dimensions_track_rules_and_bounds_separate(self):
        a = claim(self.client, FACE_A, 'preview-1536')
        s = claim(self.client, FACE_S, 'preview-1536')
        for job, dimension, wrong in ((a, 512, 256), (s, 256, 512)):
            self.assertEqual(_infer_frames([b'frame'], job, Mock(return_value={'faces': []})), {'faces': []})
            self.assertEqual(validate_result({'faces': [face(dimension)]}, job.task, job)['faces'], [face(dimension)])
            for faces in ([face(wrong)], [face(dimension), face(wrong)]):
                with self.assertRaises(PluginError):
                    validate_result({'faces': faces}, job.task, job)
        hit_a = Mock(return_value={'faces': [face(512)]})
        hit_s = Mock(return_value={'faces': [face(256)]})
        self.assertEqual(len(_infer_frames([b'frame'] * 4, a, hit_a)['faces'][0]['observations']), 4)
        s_faces = _infer_frames([b'frame'] * 1, s, hit_s)['faces']
        self.assertEqual([item['frameIndex'] for item in s_faces], [0])
        self.assertTrue(all('observations' not in item for item in s_faces))
        self.assertEqual(len(_infer_frames([b'frame'], s, Mock(return_value={'faces': [face(256)] * 3}))['faces']), 2)
        with self.assertRaises(PluginError):
            _infer_frames([b'frame'] * 3, s, hit_s)
        with self.assertRaises(PluginError):
            validate_result({'faces': []}, s.task, replace(s, model_revision='other'))

    def test_embedding_exact_dimension_nonzero_norm_and_single_frame(self):
        job = claim(self.client, IMAGE, 'preview-384')
        result = {'vector': [2.5, 0, -1]}
        self.assertEqual(_infer_frames([b'frame'], job, Mock(return_value=result)), result)
        for value in ([], [1, 0], [1] * 2049, [0, 0, 0], [True, 0, 0], [float('nan'), 0, 0], [float('inf'), 0, 0]):
            with self.assertRaises(PluginError):
                validate_result({'vector': value}, job.task, job)
        with self.assertRaises(PluginError):
            _infer_frames([b'frame'] * 2, job, Mock(return_value=result))
        with self.assertRaises(ProtocolError):
            claim(self.client, IMAGE, 'preview-1536')

    def test_oversized_completion_fails_instead_of_dropping_tracks(self):
        track = {**face(2048), 'vector': [2048 ** -0.5] * 2048, 'frameIndex': 0}
        _check_completion_size({'faces': [track]})
        result = {'faces': [track] * 16}
        with self.assertRaises(PluginError) as failure:
            _check_completion_size(result)
        self.assertEqual(failure.exception.code, 'INFERENCE_FAILED')
        self.assertEqual(len(result['faces']), 16)

    def test_packaged_presets_match_backend_golden_digests(self):
        catalog = approved_profiles()
        self.assertEqual({key: catalog[key].digest for key in BUILTIN_DIGESTS}, BUILTIN_DIGESTS)

    @patch('nine_drive_worker.builtins.face_artifacts.release_digest', new=lambda _: 'a' * 64)
    def test_builtin_smoke_applies_claimed_profile_to_deterministic_fixture(self):
        predict_a = Mock(return_value={'faces': [face(512)]})
        predict_s = Mock(return_value={'faces': [face(256)]})
        registry = {FACE_A: ('Face A', predict_a), FACE_S: ('Face S', predict_s)}
        with patch.object(builtins, 'REGISTRY', registry), patch('builtins.print'):
            builtins.smoke({}, ['face.analysis'])
        for key, predict in ((FACE_A, predict_a), (FACE_S, predict_s)):
            predict.assert_called_once()
            job, _ = predict.call_args.args
            self.assertEqual(job.key, key)
            self.assertEqual(job._profile.digest, DIGESTS[key])

    def test_builtin_sessions_and_plugins_route_by_exact_tuple(self):
        predict_a, predict_s = Mock(return_value={'faces': [face(512)]}), Mock(return_value={'faces': [face(256)]})
        registry = {FACE_A: ('Face A', predict_a), FACE_S: ('Face S', predict_s)}
        with patch.object(builtins, 'REGISTRY', registry):
            rows = [{'grant': entry['grant'], 'workerId': f'worker-{index}', 'secret': f'fixture-{index}'}
                    for index, entry in enumerate(builtins.manifest())]
            builtins._validate_credential_rows(rows)
            with self.assertRaises(ValueError):
                builtins._validate_credential_rows(rows + rows[:1])
            for key, predict in ((FACE_A, predict_a), (FACE_S, predict_s)):
                job = claim(self.client, key, 'preview-1536')
                self.assertEqual(builtins.infer(b'frame', job), predict.return_value)
                predict.assert_called_once_with(job, b'frame')
            unknown = Job('fixture', FACE_S[0], 4, FACE_S[1], 'not-approved', 1, 'preview-1536', 'image/webp')
            with self.assertRaises(PluginError):
                builtins.infer(b'frame', unknown)
        with self.assertRaises(WorkerError):
            parse_grants(json.dumps([Grant(FACE_S[0], FACE_S[1], 'TEST-V1').payload()]))
