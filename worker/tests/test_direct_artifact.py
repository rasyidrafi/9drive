import hashlib
import io
import json
import unittest
from email.message import Message
from unittest.mock import patch

from nine_drive_worker.client import InvalidPreview, _read_frames


class Response(io.BytesIO):
    def __init__(self, data, mime):
        super().__init__(data)
        self.headers = Message()
        self.headers['Content-Type'] = mime


class DirectArtifactTest(unittest.TestCase):
    def setUp(self):
        self.data = b'RIFF\x04\x00\x00\x00WEBPdata'
        self.item = {'url': 'https://storage.example/object?X-Amz-Signature=fixture', 'bytes': len(self.data),
                     'sha256': hashlib.sha256(self.data).hexdigest(), 'mimeType': 'image/webp'}

    def response(self):
        return Response(json.dumps({'frames': [self.item]}).encode(), 'application/json')

    @patch('nine_drive_worker.client.build_opener')
    def test_fetches_without_credentials_and_checks_digest(self, build):
        build.return_value.open.return_value = Response(self.data, 'image/webp')
        self.assertEqual(_read_frames(self.response(), api_url='https://ono.example/api'), [self.data])
        request = build.return_value.open.call_args.args[0]
        self.assertEqual(request.get_header('Accept'), 'image/webp')
        self.assertIsNone(request.get_header('Authorization'))
        self.assertIsNone(request.get_header('X-worker-lease'))
        self.item['sha256'] = '0' * 64
        build.return_value.open.return_value = Response(self.data, 'image/webp')
        with self.assertRaises(InvalidPreview):
            _read_frames(self.response(), api_url='https://ono.example/api')

    @patch('nine_drive_worker.client.build_opener')
    def test_rejects_legacy_and_non_direct_urls(self, build):
        with self.assertRaises(InvalidPreview):
            _read_frames(Response(self.data, 'image/webp'))
        for url in ('https://storage.example/unsigned', 'http://storage.example/object', 'https://ono.example/bytes', 'https://user@storage.example/object'):
            self.item['url'] = url
            with self.assertRaises(InvalidPreview):
                _read_frames(self.response(), api_url='https://ono.example/api')
        build.return_value.open.assert_not_called()


if __name__ == '__main__':
    unittest.main()
