import json
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from nine_drive_worker import Job, PluginError
from nine_drive_worker.builtins import manifest
from nine_drive_worker.client import Client, Config, Credential, ProtocolError, WorkerError, parse_grants
from nine_drive_worker.runner import _infer_frames, _synthetic, validate_result


TASK = 'face.analysis'
JOB = Job('test', TASK, 4, 'nine-drive/yunet-edgeface-s-gamma', 'yunet23mar-edgeface-s-gamma-v2',
          1, 'preview-1536', 'image/webp')


def candidate(x, identity=0, quality=0.5, score=0.9):
    return {'box': [x, 0.4, x + 0.13, 0.53], 'score': score,
            'vector': [int(i == identity) for i in range(512)],
            'quality': dict.fromkeys(('size', 'sharpness', 'exposure', 'pose', 'visibility'), quality)}


def infer(*frames):
    plugin = Mock(side_effect=[{'faces': items} for items in frames])
    return _infer_frames([b'preview'] * len(frames), JOB, plugin)['faces']


class FaceTests(unittest.TestCase):
    @patch('nine_drive_worker.builtins.face_artifacts.release_digest', new=lambda _: 'a' * 64)
    def test_manifest_and_sdk_use_the_same_face_grant(self):
        grant, = [row['grant'] for row in manifest()
                  if row['grant']['task'] == TASK and row['grant']['modelRevision'] == JOB.model_revision]
        self.assertEqual(parse_grants(json.dumps([grant]))[0].payload(), {
            'task': TASK, 'modelId': JOB.model_id, 'modelRevision': JOB.model_revision,
        })
        with self.assertRaises(WorkerError):
            parse_grants(json.dumps([{**grant, 'modelRevision': 'obsolete'}]))
        fixture = _infer_frames([b'preview'], JOB, _synthetic)
        self.assertGreater(len(json.dumps(fixture)), 64 * 1024)
        self.assertLess(len(json.dumps(fixture)), 256 * 1024)

    @patch('nine_drive_worker.builtins.face_artifacts.release_digest', new=lambda _: 'a' * 64)
    def test_claim_checks_face_rendition(self):
        grant, = [row['grant'] for row in manifest()
                  if row['grant']['task'] == TASK and row['grant']['modelRevision'] == JOB.model_revision]
        client = Client(Config('https://example.invalid/api/worker/v2/ai', parse_grants(json.dumps([grant]))),
                        Credential('test-worker', 'test-credential'))
        golden = Path(__file__).resolve().parents[2] / 'contracts/ai/profile-digests.fixture.json'
        digest, = [row['profileDigest'] for row in json.loads(golden.read_text(encoding='utf-8'))
                   if row['task'] == TASK and row['modelRevision'] == JOB.model_revision]
        job = {**grant, 'id': 'fb885c72-c2a9-4634-b26c-28606181e8ee', 'leaseToken': 'fixture',
               'profileDigest': digest,
               'schemaVersion': 4, 'attempt': 1, 'leaseExpiresAt': '2100-01-01T00:00:00Z',
               'input': {'type': 'image', 'mimeType': 'image/webp', 'rendition': 'preview-384'}}
        with patch.object(client, '_authorized', return_value={'job': job}):
            with self.assertRaises(ProtocolError):
                client.claim(0)
            job['input']['rendition'] = 'preview-1536'
            self.assertEqual(client.claim(0).job.rendition, 'preview-1536')
            job['schemaVersion'] = 2
            with self.assertRaises(ProtocolError):
                client.claim(0)

    def test_moves_without_overlap_and_picks_best_quality_not_detector_score(self):
        a = candidate(0.1)
        b = candidate(0.31, quality=0.8, score=0.61)
        b['vector'][:2] = [0.96, 0.28]
        c = candidate(0.53, quality=0.7)
        face, = infer([a], [b], [c], [c])
        self.assertEqual(face, {**b, 'frameIndex': 1, 'observations': [
            {'frameIndex': i, 'box': row['box'], 'score': row['score']}
            for i, row in enumerate((a, b, c, c))
        ]})

    def test_crossing_uses_appearance_without_joining_covisible_faces(self):
        a, b = candidate(0.18), candidate(0.4, identity=1)
        moved_a, moved_b = candidate(0.4), candidate(0.18, identity=1)
        faces = infer([a, b], [moved_b, moved_a])
        self.assertEqual(len(faces), 2)
        self.assertEqual([face['observations'][1]['box'] for face in faces], [moved_a['box'], moved_b['box']])

    def test_ambiguous_crossing_is_not_order_dependent(self):
        a, b = candidate(0.18), candidate(0.4)
        for frame in ([a, b], [b, a], [candidate(0.29)]):
            faces = infer([a, b], frame)
            self.assertEqual(len(faces), 2 + len(frame))
            self.assertTrue(all('observations' not in face for face in faces))

    def test_unrelated_cut_or_gap_does_not_form_a_track(self):
        a = candidate(0.1)
        for frames in (([a], [candidate(0.1, identity=1)]), ([a], [candidate(0.7)]), ([a], [], [a])):
            faces = infer(*frames)
            self.assertEqual(len(faces), 2)
            self.assertTrue(all('observations' not in face for face in faces))

    def test_caps_only_after_quality_ranking_and_track_deduplication(self):
        crowd = [candidate(0.1, identity=i) for i in range(19)]
        best = candidate(0.12, identity=19, quality=0.9, score=0.6)
        self.assertEqual(infer([*crowd, best])[0]['vector'], best['vector'])
        faces = infer([*crowd, best], [*crowd, best], [*crowd, best], [*crowd, best])
        self.assertEqual(len(faces), 16)
        self.assertEqual(len(faces[0]['observations']), 4)
        self.assertEqual(faces[0]['vector'], best['vector'])
        self.assertEqual(len({tuple(face['vector']) for face in faces}), 16)

    def test_rejects_bad_face_vectors_quality_and_frame_candidate_count(self):
        face = candidate(0.2)
        for vector in ([1], [0] * 512, [1] * 512, [1.002] + [0] * 511,
                       [float('nan')] + [0] * 511, [True] + [0] * 511, [10**1000] + [0] * 511):
            with self.assertRaises(PluginError):
                infer([{**face, 'vector': vector}])
        self.assertEqual(len(infer([{**face, 'vector': [1.0009] + [0] * 511}])), 1)
        for quality in (None, {}, {**face['quality'], 'extra': 0}, *(
                {**face['quality'], 'pose': value} for value in (-1, 1.01, float('inf'), True))):
            with self.assertRaises(PluginError):
                infer([{**face, 'quality': quality}])
        for change in ({'frameIndex': 0}, {'observations': []}, {'box': [0, 0, 0, 1]}):
            with self.assertRaises(PluginError):
                infer([{**face, **change}])
        with self.assertRaises(PluginError):
            infer([face] * 65)
        with self.assertRaises(PluginError):
            validate_result({'faces': [{key: value for key, value in face.items() if key != 'quality'}]}, TASK, JOB)

    def test_rejects_malformed_assembled_observations(self):
        a, b = candidate(0.2), candidate(0.25)
        representative = {'frameIndex': 0, 'box': a['box'], 'score': a['score']}
        other = {'frameIndex': 1, 'box': b['box'], 'score': b['score']}
        for observations in ([representative, {**other, 'frameIndex': 0}],
                             [representative, {**other, 'frameIndex': 2}],
                             [representative, {**other, 'quality': a['quality']}],
                             [{**representative, 'score': 0.2}, other]):
            assembled = {'faces': [{**a, 'frameIndex': 0, 'observations': observations}]}
            with patch('nine_drive_worker.runner.aggregate', return_value=assembled):
                with self.assertRaises(PluginError):
                    infer([a], [b])
