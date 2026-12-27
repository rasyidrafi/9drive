from dataclasses import replace
from hashlib import sha256
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from examples.real_models import real_models
from nine_drive_worker import Job, PluginError, siglip
from nine_drive_worker.profiles import AI_SCHEMA_VERSION, approved_profiles


class PinnedEmbeddingArtifactTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        ort = SimpleNamespace(SessionOptions=SimpleNamespace, GraphOptimizationLevel=SimpleNamespace(ORT_ENABLE_ALL=1),
                              InferenceSession=Mock())
        runtime = patch.dict(sys.modules, {'onnxruntime': ort})
        runtime.start()
        self.addCleanup(runtime.stop)
        self.load = ort.InferenceSession
        self.model = b'fixture vision model'
        self.preprocessor = b'{"fixture":true}'

    def job(self, key, model_artifact, preprocessor_artifact):
        task, model, revision = key
        profile = replace(approved_profiles()[key], artifacts=(
            (model_artifact, sha256(self.model).hexdigest()),
            (preprocessor_artifact, sha256(self.preprocessor).hexdigest()),
        ))
        return Job('fixture', task, AI_SCHEMA_VERSION, model, revision, 1, profile.rendition, 'image/webp', _profile=profile)

    def assert_pinned_load(self, load, model_path, preprocessor_path):
        model_path.parent.mkdir(parents=True, exist_ok=True)
        with self.assertRaises(PluginError) as missing:
            load()
        self.assertEqual(missing.exception.code, 'TEMPORARY')
        model_path.write_bytes(self.model)
        preprocessor_path.write_bytes(b'changed preprocessor')
        with self.assertRaises(PluginError) as bad_config:
            load()
        self.assertEqual(bad_config.exception.code, 'INFERENCE_FAILED')
        preprocessor_path.write_bytes(self.preprocessor)
        model_path.write_bytes(b'changed model')
        with self.assertRaises(PluginError) as bad_model:
            load()
        self.assertEqual(bad_model.exception.code, 'INFERENCE_FAILED')
        self.load.assert_not_called()
        model_path.write_bytes(self.model)
        self.assertIs(load(), load())
        self.load.assert_called_once()
        self.assertEqual(self.load.call_args.args[0], self.model)

    def test_clip_embedding_does_not_reuse_caption_vision(self):
        clip = self.directory / 'clip'
        job = self.job(real_models.EMBEDDING_KEY, 'clip-quantized-vision', 'clip-preprocessor')
        with patch.object(real_models, 'MODELS_DIR', self.directory), patch.object(real_models, '_cache', {'clip': (Mock(), Mock())}):
            self.assert_pinned_load(lambda: real_models._clip_embedding_session(job),
                                    clip / 'onnx/vision_model_quantized.onnx', clip / 'preprocessor_config.json')

    def test_siglip_embedding_does_not_reuse_classification_vision(self):
        job = self.job(siglip.EMBEDDING_KEY, 'siglip2-int8-vision', 'siglip2-preprocessor')
        location = str(self.directory.resolve())
        classification = siglip._Runtime(self.directory, Mock(), text=Mock())
        with patch.object(siglip, 'models_dir', return_value=self.directory), patch.object(siglip, '_runtimes', {(location, None): classification}):
            self.assertIs(siglip._get_runtime(need_text=True), classification)
            self.assert_pinned_load(lambda: siglip._get_runtime(need_text=False, profile=job._profile),
                                    self.directory / siglip.VISION_FILE, self.directory / siglip.PREPROCESSOR_FILE)
