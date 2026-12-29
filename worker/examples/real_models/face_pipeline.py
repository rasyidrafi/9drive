"""CPU YuNet 2023mar + EdgeFace-S GAMMA pipeline."""

from pathlib import Path
from threading import Lock

from nine_drive_worker import PluginError

if __package__:
    from .face_artifacts import (
        ArtifactError, EDGEFACE_FILE, RELEASE_V2, YUNET_FILE, YUNET_SHA256, release_digest, verified_bytes,
    )
else:
    from face_artifacts import (
        ArtifactError, EDGEFACE_FILE, RELEASE_V2, YUNET_FILE, YUNET_SHA256, release_digest, verified_bytes,
    )

INPUT_NAME = "face_rgb"
OUTPUT_NAME = "embedding"
CROP_SIZE = (112, 112)
MAX_PREVIEW_SIDE = 1536
MAX_FACES = 64  # Intermediate candidates per frame; the SDK caps final tracks at 16.
# Upstream MTCNN reference points for a square crop (96px template + 8px x offset).
TEMPLATE = ((38.29459953, 51.69630051), (73.53179932, 51.50139999),
            (56.02519989, 71.73660278), (41.54930115, 92.3655014),
            (70.72990036, 92.20410156))

_lock = Lock()


def detector_from_bytes(weights: bytes):
    import cv2
    import numpy as np

    cv2.setNumThreads(2)
    return cv2.FaceDetectorYN.create(
        "onnx", np.frombuffer(weights, dtype=np.uint8), np.empty(0, dtype=np.uint8),
        (320, 320), 0.6, 0.3, 5000, cv2.dnn.DNN_BACKEND_OPENCV, cv2.dnn.DNN_TARGET_CPU,
    )


def recognizer_from_bytes(weights: bytes):
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
    session = ort.InferenceSession(weights, sess_options=opts, providers=["CPUExecutionProvider"])
    for nodes, name, shape in ((session.get_inputs(), INPUT_NAME, [1, 3, 112, 112]),
                               (session.get_outputs(), OUTPUT_NAME, [1, 512])):
        if len(nodes) != 1 or (nodes[0].name, nodes[0].shape, nodes[0].type) != (name, shape, "tensor(float)"):
            raise ArtifactError("EdgeFace ONNX input/output contract mismatch")
    return session


def detect(detector, rgb):
    import cv2

    h, w = rgb.shape[:2]
    detector.setInputSize((w, h))
    return detector.detect(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))[1]


def _unit(value):
    return float(max(0.0, min(1.0, value)))


def candidate(det, gray):
    import cv2
    import numpy as np

    if det.shape != (15,) or not np.isfinite(det).all():
        return None
    h, w = gray.shape
    x, y, bw, bh = map(float, det[:4])
    score = float(det[14])
    if min(bw, bh) < 12 or not 0 < score <= 1:
        return None
    left, top, right, bottom = max(x, 0), max(y, 0), min(x + bw, w), min(y + bh, h)
    cw, ch = right - left, bottom - top
    if min(cw, ch) < 12:
        return None
    # YuNet: subject-right eye, subject-left eye, nose, subject-right mouth, subject-left mouth.
    points = det[4:14].reshape(5, 2).astype(np.float64)
    if not ((points >= (left, top)) & (points < (right, bottom))).all():
        return None
    eye = points[1] - points[0]
    mouth = points[4] - points[3]
    eye_span = float(np.hypot(*eye))
    if eye_span < max(4, bw * 0.12) or eye[0] <= 0 or eye @ mouth < eye_span ** 2 * 0.2:
        return None
    axis = eye / eye_span
    down = np.array([-axis[1], axis[0]])
    eye_center, mouth_center = points[:2].mean(axis=0), points[3:].mean(axis=0)
    nose_offset = points[2] - eye_center
    face_height = float((mouth_center - eye_center) @ down)
    if not eye_span * 0.35 <= face_height <= eye_span * 2 or not 0 < nose_offset @ down < face_height:
        return None
    yaw = abs(float(nose_offset @ axis)) / eye_span
    if yaw > 0.75:
        return None
    roi = gray[int(top):int(np.ceil(bottom)), int(left):int(np.ceil(right))]
    # Blur and exposure are measured at a common scale without upsampling tiny faces.
    if max(roi.shape) > 96:
        ratio = 96 / max(roi.shape)
        roi = cv2.resize(roi, (max(2, round(roi.shape[1] * ratio)), max(2, round(roi.shape[0] * ratio))),
                         interpolation=cv2.INTER_AREA)
    exposed = ((roi > 16) & (roi < 239)).mean()
    quality = {
        "size": _unit(min(cw, ch) / 112),
        "sharpness": _unit(cv2.Laplacian(roi, cv2.CV_32F).var() / 320),
        "exposure": _unit(exposed * (1 - abs(float(roi.mean()) - 127.5) / 127.5)),
        "pose": _unit((1 - 1.5 * yaw) * axis[0]),
        "visibility": _unit(cw * ch / (bw * bh)),
    }
    return {"box": [left / w, top / h, right / w, bottom / h], "score": score, "quality": quality}, points


def align_rgb(rgb, points):
    import cv2
    import numpy as np

    # Fit the upstream inverse similarity (destination -> source). Ordered landmarks
    # disallow reflection. Compute the two coefficients without invoking BLAS.
    template = np.array(TEMPLATE)
    dst = template - template.mean(axis=0)
    src = points - points.mean(axis=0)
    denom = np.square(dst).sum()
    a = (dst * src).sum() / denom
    b = (dst[:, 0] * src[:, 1] - dst[:, 1] * src[:, 0]).sum() / denom
    linear = np.array([[a, -b], [b, a]])
    shift = points.mean(axis=0) - linear @ template.mean(axis=0)
    return cv2.warpAffine(rgb, np.column_stack((linear, shift)), CROP_SIZE,
                          flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_CONSTANT)


def model_input(aligned):
    import numpy as np

    return np.ascontiguousarray(((aligned.astype(np.float32) / 255 - 0.5) / 0.5).transpose(2, 0, 1)[None])


def unit_vector(raw):
    import numpy as np

    if raw.shape != (1, 512) or raw.dtype != np.float32 or not np.isfinite(raw).all():
        raise ValueError("Expected a finite FP32 [1, 512] EdgeFace output")
    vector = raw[0].astype(np.float64)
    norm = float(np.sqrt(np.square(vector).sum()))
    if norm == 0:
        raise ValueError("EdgeFace returned a zero vector")
    return (vector / norm).tolist()


class FacePipeline:
    def __init__(self, models_dir: Path, release_lock=RELEASE_V2):
        self.models_dir = models_dir
        self.release_lock = release_lock
        self.models = None

    def __call__(self, rgb):
        import cv2

        if min(rgb.shape[:2]) < 12:
            return {"faces": []}
        if max(rgb.shape[:2]) > MAX_PREVIEW_SIDE:
            raise PluginError("INVALID_INPUT")
        # OpenCV detector input size is mutable. Keep inference and startup serialized.
        with _lock:
            try:
                if self.models is None:
                    recognizer = verified_bytes(self.models_dir / EDGEFACE_FILE, release_digest(self.release_lock))
                    detector = verified_bytes(self.models_dir / YUNET_FILE, YUNET_SHA256)
                    self.models = detector_from_bytes(detector), recognizer_from_bytes(recognizer)
                detector, recognizer = self.models
                rows = detect(detector, rgb)
                if rows is None:
                    return {"faces": []}
                gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
                valid = [item for row in rows if (item := candidate(row, gray)) is not None]
                valid.sort(key=lambda item: (sum(item[0]["quality"].values()), item[0]["score"]), reverse=True)
                faces = []
                for face, points in valid[:MAX_FACES]:
                    raw, = recognizer.run([OUTPUT_NAME], {INPUT_NAME: model_input(align_rgb(rgb, points))})
                    face["vector"] = unit_vector(raw)
                    faces.append(face)
                return {"faces": faces}
            except ArtifactError as exc:
                raise PluginError("INFERENCE_FAILED") from exc
            except ValueError:
                raise PluginError("INFERENCE_FAILED") from None
