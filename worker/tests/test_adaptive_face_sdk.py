import hashlib
import json
import time
import unittest
from unittest.mock import Mock, patch

from nine_drive_worker import Job, PluginError
from nine_drive_worker.aggregation import aggregate
from nine_drive_worker.client import (
    Client, Config, InvalidPreview, Lease, _read_frames,
    completion_envelope, encode_json,
)
from nine_drive_worker.profiles import Profile
from nine_drive_worker.runner import _budget_completion_size, _check_completion_size, _infer_frames


WEBP = b"RIFF\x04\x00\x00\x00WEBP"
V2_KEY = ('face.analysis', 'nine-drive/yunet-edgeface-s-gamma', 'yunet23mar-edgeface-s-gamma-v2')
V1_KEY = ('face.analysis', 'nine-drive/yunet-edgeface-s-gamma', 'yunet23mar-edgeface-s-gamma-v1')


def profile(key=V2_KEY, *, max_frames=12, sampling='face-adaptive-v2'):
    return Profile(key, 'yunet-edgeface-s-gamma-v1', 'preview-1536', sampling, 512, 'l2',
                   max_frames, 16, '0' * 64, ())


V2_PROFILE = profile()
V2_JOB = Job('test', 'face.analysis', 4, V2_KEY[1], V2_KEY[2], 1,
             'preview-1536', 'image/webp', _profile=V2_PROFILE)
V1_JOB = Job('test', 'face.analysis', 4, V1_KEY[1], V1_KEY[2], 1,
             'preview-1536', 'image/webp',
             _profile=profile(V1_KEY, max_frames=4, sampling='face-diversity-v1'))


def response(mime, body):
    result = Mock()
    result.headers.get_content_type.return_value = mime
    result.read.return_value = body
    return result


def frame_manifest(count):
    item = {'url': 'https://storage.example/frame?X-Amz-Signature=fixture', 'bytes': len(WEBP),
            'sha256': hashlib.sha256(WEBP).hexdigest(), 'mimeType': 'image/webp'}
    return json.dumps({'frames': [item] * count}).encode('ascii')


def face(identity, quality):
    return {
        'box': [0.1, 0.2, 0.3, 0.4], 'score': 0.8,
        'vector': [float(index == identity) for index in range(512)],
        'quality': dict.fromkeys(('size', 'sharpness', 'exposure', 'pose', 'visibility'), quality),
    }


class AdaptiveFrameParsingTests(unittest.TestCase):
    def setUp(self):
        opener = patch('nine_drive_worker.client.build_opener').start()
        self.addCleanup(patch.stopall)
        opener.return_value.open.return_value.__enter__.return_value = response('image/webp', WEBP)
        self.open = opener.return_value.open

    def test_structural_parser_accepts_boundary_counts_and_rejects_over_limit_before_decode(self):
        self.assertEqual(_read_frames(response('application/json', frame_manifest(1)), max_frames=1), [WEBP])
        for count in (4, 5, 8, 12):
            self.assertEqual(_read_frames(response('application/json', frame_manifest(count)),
                                          max_frames=12), [WEBP] * count)

        oversized = response('application/json', frame_manifest(13))
        self.open.reset_mock()
        with self.assertRaises(InvalidPreview):
            _read_frames(oversized, max_frames=12)
        self.open.assert_not_called()

        with self.assertRaises(InvalidPreview):
            _read_frames(response('application/json', frame_manifest(5)), max_frames=4)

    def test_aggregate_binary_budget_stops_decoding_before_the_next_frame(self):
        with patch('nine_drive_worker.client.MAX_FRAME_BYTES', 2 * len(WEBP)):
            self.assertEqual(_read_frames(response('application/json', frame_manifest(2))), [WEBP] * 2)
            self.open.reset_mock()
            with self.assertRaises(InvalidPreview):
                _read_frames(response('application/json', frame_manifest(5)))
            self.open.assert_not_called()

    def test_client_passes_the_resolved_profile_limit_to_the_parser(self):
        client = Client(Config('https://example.invalid/api/worker/v2/ai', ()))
        v2_lease = Lease(V2_JOB, 'lease', time.monotonic() + 100)
        data = frame_manifest(12)
        client._job_request = Mock(side_effect=lambda *args, max_frames, **kwargs:
                                   _read_frames(response('application/json', data), max_frames=max_frames))
        self.assertEqual(client.frames(v2_lease), [WEBP] * 12)
        self.assertEqual(client._job_request.call_args.kwargs['max_frames'], 12)

        v1_lease = Lease(V1_JOB, 'lease', time.monotonic() + 100)
        client._job_request = Mock(side_effect=lambda *args, max_frames, **kwargs:
                                   _read_frames(response('application/json', frame_manifest(5)),
                                                max_frames=max_frames))
        with self.assertRaises(InvalidPreview):
            client.frames(v1_lease)
        client._job_request.assert_not_called()

    def test_client_fails_closed_for_unknown_expanded_policy(self):
        wrong_profile = profile(('face.analysis', 'other/model', V2_KEY[2]))
        job = Job('test', 'face.analysis', 4, wrong_profile.key[1], wrong_profile.key[2], 1,
                  'preview-1536', 'image/webp', _profile=wrong_profile)
        client = Client(Config('https://example.invalid/api/worker/v2/ai', ()))
        client._job_request = Mock()
        with self.assertRaises(InvalidPreview):
            client.frames(Lease(job, 'lease', time.monotonic() + 100))
        client._job_request.assert_not_called()


class AdaptiveFrameBudgetTests(unittest.TestCase):
    def test_runner_and_aggregation_keep_independent_profile_frame_checks(self):
        for count in (1, 4, 5, 8, 12):
            result = _infer_frames([WEBP] * count, V2_JOB, Mock(return_value={'faces': []}))
            self.assertEqual(result, {'faces': []})
            self.assertEqual(aggregate([{'faces': []}] * count, V2_JOB), {'faces': []})
        with self.assertRaises(PluginError):
            _infer_frames([WEBP] * 13, V2_JOB, Mock(return_value={'faces': []}))
        with self.assertRaises(PluginError):
            aggregate([{'faces': []}] * 13, V2_JOB)

        object_job = Job('test', 'image.object_detection', 4, 'test/model', 'V1', 1,
                         'preview-384', 'image/webp')
        with self.assertRaises(PluginError):
            _infer_frames([WEBP] * 5, object_job, Mock(return_value={'objects': []}))
        with self.assertRaises(PluginError):
            aggregate([{'objects': []}] * 5, object_job)

        unsupported_profile = profile(('face.analysis', 'other/model', V2_KEY[2]), max_frames=8)
        unsupported_job = Job('test', 'face.analysis', 4, unsupported_profile.key[1],
                              unsupported_profile.key[2], 1, 'preview-1536', 'image/webp',
                              _profile=unsupported_profile)
        with self.assertRaises(PluginError):
            _infer_frames([WEBP] * 5, unsupported_job, Mock(return_value={'faces': []}))
        with self.assertRaises(PluginError):
            aggregate([{'faces': []}] * 5, unsupported_job)

    def test_observation_indices_use_the_actual_manifest_length(self):
        representative = face(0, 0.8)
        obs0 = {'frameIndex': 0, 'box': representative['box'], 'score': representative['score']}
        obs11 = {'frameIndex': 11, 'box': [0.2, 0.2, 0.4, 0.4], 'score': 0.7}
        assembled = {'faces': [{**representative, 'frameIndex': 0, 'observations': [obs0, obs11]}]}
        plugin = Mock(return_value={'faces': []})
        with patch('nine_drive_worker.runner.aggregate', return_value=assembled):
            result = _infer_frames([WEBP] * 12, V2_JOB, plugin)
        self.assertEqual([item['frameIndex'] for item in result['faces'][0]['observations']], [0, 11])

        out_of_range = {'faces': [{**representative, 'frameIndex': 0, 'observations': [
            obs0, {**obs11, 'frameIndex': 12},
        ]}]}
        with patch('nine_drive_worker.runner.aggregate', return_value=out_of_range):
            with self.assertRaises(PluginError):
                _infer_frames([WEBP] * 12, V2_JOB, Mock(return_value={'faces': []}))

        with patch('nine_drive_worker.runner.aggregate', return_value=assembled):
            with self.assertRaises(PluginError):
                _infer_frames([WEBP], V2_JOB, Mock(return_value={'faces': []}))


class AdaptiveCompletionBudgetTests(unittest.TestCase):
    def test_oversize_v2_completion_drops_lowest_ranked_whole_tracks(self):
        tracks = [{**face(index, quality), 'frameIndex': 0}
                  for index, quality in enumerate((0.9, 0.5, 0.1))]
        result = {'faces': tracks}
        two_track_size = len(encode_json(completion_envelope({'faces': tracks[:2]})))
        full_size = len(encode_json(completion_envelope(result)))
        self.assertGreater(full_size, two_track_size)

        with patch('nine_drive_worker.runner.MAX_COMPLETION_BYTES', two_track_size):
            reduced, reductions = _budget_completion_size(result, V2_JOB, 1)
        self.assertEqual(reductions, 1)
        self.assertEqual([item['vector'].index(1.0) for item in reduced['faces']], [0, 1])
        self.assertEqual(len(encode_json(completion_envelope(reduced))), two_track_size)

    def test_oversize_results_never_become_empty_success_and_v1_is_not_trimmed(self):
        tracks = [{**face(index, quality), 'frameIndex': 0}
                  for index, quality in enumerate((0.9, 0.5, 0.1))]
        one_track_size = len(encode_json(completion_envelope({'faces': tracks[:1]})))
        with patch('nine_drive_worker.runner.MAX_COMPLETION_BYTES', one_track_size - 1):
            with self.assertRaises(PluginError):
                _check_completion_size({'faces': tracks}, V2_JOB, 1)

        two_track_size = len(encode_json(completion_envelope({'faces': tracks[:2]})))
        with patch('nine_drive_worker.runner.MAX_COMPLETION_BYTES', two_track_size):
            with self.assertRaises(PluginError):
                _check_completion_size({'faces': tracks}, V1_JOB, 1)

    def test_completion_budget_uses_actual_encoded_envelope_boundary(self):
        result = {'faces': [{**face(0, 0.8), 'frameIndex': 0}]}
        exact_size = len(encode_json(completion_envelope(result)))
        with patch('nine_drive_worker.runner.MAX_COMPLETION_BYTES', exact_size):
            self.assertIs(_check_completion_size(result, V2_JOB, 1), result)
        with patch('nine_drive_worker.runner.MAX_COMPLETION_BYTES', exact_size - 1):
            with self.assertRaises(PluginError):
                _check_completion_size(result, V2_JOB, 1)


if __name__ == '__main__':
    unittest.main()
