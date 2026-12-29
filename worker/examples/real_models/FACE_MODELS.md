# Face model identities and export

`nine-drive/yunet-edgeface-s-gamma` / `yunet23mar-edgeface-s-gamma-v2` pair the following model artifacts. The v2 profile keeps the detector, recognizer, alignment, dimensions and People policy while pinning its adaptive sampling contract with a separate release lock.

* **YuNet 2023mar** — Shiqi Yu and OpenCV Zoo. [Pinned Git LFS pointer](https://raw.githubusercontent.com/opencv/opencv_zoo/f12e12798e8314f7c074a6656816c048dcc95b7a/models/face_detection_yunet/face_detection_yunet_2023mar.onnx), SHA-256 `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`. `setup_models.py` fetches it by that commit and digest. [OpenCV detector implementation](https://github.com/opencv/opencv/blob/5.1.0/modules/objdetect/src/face_detect.cpp) documents the landmark order.
* **EdgeFace-S GAMMA 0.5** — Anjith George, Christophe Ecabert, Hatef Otroshi Shahreza, Ketan Kotwal, and Sébastien Marcel, Idiap Research Institute. [Model card](https://huggingface.co/Idiap/EdgeFace-S-GAMMA/tree/a1c171036159e94bd4c766088370a37d0899d31f), [artifact metadata](https://huggingface.co/api/models/Idiap/EdgeFace-S-GAMMA/revision/a1c171036159e94bd4c766088370a37d0899d31f?blobs=true), file `edgeface_s_gamma_05.pt`, SHA-256 `dc59abda2e8580399fd115a1eeb07e1f21156196db604b884407bcf0f17efb07`. The official release publishes a PyTorch checkpoint, not ONNX. A local ONNX conversion is an adaptation of the weights and is subject to [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/); do not use commercially or distribute without meeting the license terms. Cite [*EdgeFace: Efficient Face Recognition Model for Edge Devices*](https://ieeexplore.ieee.org/abstract/document/10388036/), IEEE T-BIOM (2024). The separate [pinned upstream inference source](https://github.com/otroshi/edgeface/tree/ba955538e06a03249ce4f6a3217a1031b44b631f) is [BSD-3-Clause](https://github.com/otroshi/edgeface/blob/ba955538e06a03249ce4f6a3217a1031b44b631f/LICENSE).

The upstream `face_alignment/mtcnn.py`, `align_trans.py` and sample inference define a square 112×112 RGB crop, the five-point template and similarity warp, RGB CHW float32 input scaled to `[-1, 1]`, and a 512-value raw output (`backbones/timmfr.py`). 9Drive uses YuNet landmarks in place of MTCNN and restricts alignment to **non-reflective** similarity for validated, ordered landmarks. The worker L2-normalizes the output. Size, sharpness, exposure, pose and visible box fraction are independent heuristic quality signals; neither these nor YuNet's detector score express identity confidence. CPU runtime versions are in `requirements-real.txt`.

## Offline release gate

Run only after checkpoint access and conversion are authorized. Use CPython 3.12 on Linux x86-64 in a disposable, offline build environment with trusted wheels matching `requirements-edgeface-export.txt`. Record the application revision and pin the build image and dependency wheel hashes, including transitive dependencies. Supply the official checkpoint and pinned YuNet ONNX as local files. For `--source`, supply only the four Python source files listed in `SOURCE_FILES` in `export_edgeface.py`, preserving paths under commit `ba955538e06a03249ce4f6a3217a1031b44b631f` (use the source URLs, not a checkout that pulls model assets). The exporter verifies each source and model input and does not fetch anything.

```sh
# From worker/examples/real_models; paths refer to local, authorized inputs.
PYTHONPATH=../.. python export_edgeface.py \
  --source /path/to/pinned-source --checkpoint /path/to/edgeface_s_gamma_05.pt \
  --yunet /path/to/face_detection_yunet_2023mar.onnx --release-dir /trusted/build/new-release
```

The exporter requires exactly one valid detection in the checked-in [public fixture](fixture/SOURCES.json). It compares runtime preprocessing to the pinned upstream non-reflective warp and torchvision transform, then compares CPU FP32 ONNX Runtime output with strict-checkpoint PyTorch reference output. Two independent processes export and check the graph in separate staging directories. Both fixture gates must pass and the ONNX SHA-256 must match before the exporter publishes the ONNX and a read-only profile-specific lock. The destination must not exist. This is a conversion check, not an accuracy test.

The offline release gate writes `edgeface-release-v2.lock.json` with the v2 pipeline and sampling identifiers. The lock contains the SHA-256 calculated from the gated local ONNX export; the digest cannot be supplied by the caller. Keep the generated lock out of this source tree.

## Install and protect the release

1. Build in a trusted, operator-controlled directory. Review the output and record the lock file's checksum in your trusted release records. Protect the verified lock with the same controls as the worker code: bundle it in a reviewed runtime image pinned by image digest, or install it in an operator-owned, read-only package directory. File mode alone does not prevent replacement by someone who can write to the parent directory. Do not accept a lock from a model download or the runtime weights directory.
2. For the built-in or a source plugin, install the approved lock beside `face_artifacts.py` in `worker/examples/real_models/`. For `Dockerfile.real`, supply a separate trusted named build context `release` containing only the selected lock at its root. The image requires `edgeface-release-v2.lock.json` and verifies the model against this lock before use. Never mount mutable weights over worker code or the lock.
3. Install `edgeface_s_gamma_05.onnx` and the pinned YuNet ONNX in the runtime models directory (`NINE_DRIVE_REAL_MODELS_DIR`, or `models/` beside the plugin). The checkpoint, upstream source, and export dependencies are not needed at runtime.

The worker validates the complete lock against the canonical release contract and checks both models before constructing inference sessions. A digest from environment variables or the weights directory is ignored. Missing or invalid locks and mismatched weights fail closed. No lock or ONNX is shipped in this source tree.

## YuNet license notice

MIT License

Copyright (c) 2020 Shiqi Yu <shiqi.yu@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
