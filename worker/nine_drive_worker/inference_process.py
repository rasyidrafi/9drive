"""Reusable, killable inference lane. Only previews and job metadata cross IPC."""

from contextlib import contextmanager
import json
import multiprocessing
import pickle
import socket
import struct
from threading import Event, Lock
import time

from . import PluginError
from .client import MAX_COMPLETION_BYTES, MAX_FRAME_BYTES, WorkerError, encode_json
from .host_budget import LeaseLost

ADMISSION_SECONDS = 120
INFERENCE_SECONDS = 20 * 60
_POLL_SECONDS = 0.1
_MAX_REQUEST_BYTES = MAX_FRAME_BYTES + 2 * 1024 * 1024
_MAX_RESPONSE_BYTES = MAX_COMPLETION_BYTES + 1
_FRAME_LENGTH = struct.Struct("!I")


class WorkTimeout(Exception):
    pass


def _check(lost, deadline):
    if lost():
        raise LeaseLost()
    if time.monotonic() >= deadline:
        raise WorkTimeout()


def _transfer(channel, view, check, *, write=False):
    while view:
        check()
        try:
            count = channel.send(view) if write else channel.recv_into(view)
        except TimeoutError:
            continue
        if count == 0:
            raise EOFError()
        view = view[count:]


def _send(channel, payload, check):
    _transfer(channel, memoryview(_FRAME_LENGTH.pack(len(payload))), check, write=True)
    _transfer(channel, memoryview(payload), check, write=True)


def _receive(channel, limit, check):
    header = bytearray(_FRAME_LENGTH.size)
    _transfer(channel, memoryview(header), check)
    (length,) = _FRAME_LENGTH.unpack(header)
    if not 0 < length <= limit:
        raise ValueError("Invalid inference message size.")
    payload = bytearray(length)
    _transfer(channel, memoryview(payload), check)
    return payload


def _serve(channel, spec):
    from .runner import _budget_completion_size, _infer_frames, load_plugin

    def no_deadline():
        pass
    try:
        with channel:
            try:
                plugin = load_plugin(spec)
            except WorkerError:
                _send(channel, b"unavailable", no_deadline)
                return
            _send(channel, b"ready", no_deadline)
            while True:
                # This local socket is owned by the SDK, not a peer on the network.
                frames, job = pickle.loads(_receive(channel, _MAX_REQUEST_BYTES, no_deadline))
                try:
                    result = _infer_frames(frames, job, plugin)
                    result, _ = _budget_completion_size(result, job, len(frames))
                    reply = b"+" + encode_json(result)
                except PluginError as error:
                    code = error.code if error.code in ("UNSUPPORTED", "INVALID_INPUT", "TEMPORARY") else "INFERENCE_FAILED"
                    reply = b"-" + code.encode("ascii")
                except (Exception, SystemExit):
                    reply = b"-INFERENCE_FAILED"
                _send(channel, reply, no_deadline)
                # Don't retain the previous preview or serialized result while idle.
                del frames, job, reply
                result = None
    except (EOFError, OSError, KeyboardInterrupt):
        pass


class InferenceProcess:
    def __init__(self, spec, *, admission_seconds=ADMISSION_SECONDS, inference_seconds=INFERENCE_SECONDS):
        self._spec = spec
        self._admission_seconds = admission_seconds
        self._inference_seconds = inference_seconds
        self._lane = Lock()
        self._closed = Event()
        self._process = None
        self._channel = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self._closed.set()
        with self._lane:
            self._stop()

    @contextmanager
    def admit(self, lost):
        deadline = time.monotonic() + self._admission_seconds

        def check_admission():
            _check(lambda: lost() or self._closed.is_set(), deadline)

        check_admission()
        while not self._lane.acquire(timeout=_POLL_SECONDS):
            check_admission()
        try:
            check_admission()
            yield check_admission
        finally:
            self._lane.release()

    def _stop(self):
        if self._channel is not None:
            self._channel.close()
            self._channel = None
        if self._process is not None:
            self._process.join(timeout=_POLL_SECONDS)
            if self._process.is_alive():
                self._process.kill()
                self._process.join()
            self._process.close()
            self._process = None

    def _start(self, check):
        if self._process is not None and self._process.is_alive():
            return
        self._stop()
        parent, child = socket.socketpair()
        with child:
            self._channel = parent
            parent.settimeout(_POLL_SECONDS)
            process = multiprocessing.get_context("spawn").Process(
                target=_serve, args=(child, self._spec), name="9drive-inference",
            )
            process.start()
            self._process = process
        if _receive(parent, 32, check) != b"ready":
            raise WorkerError("Could not load the image worker plugin.")

    def warmup(self):
        # Keep CLI plugin configuration errors fail-fast, even when the queue is empty.
        try:
            with self.admit(lambda: False) as check:
                self._start(check)
        except (WorkTimeout, EOFError, OSError, ValueError):
            raise WorkerError("Could not start the image worker plugin.") from None

    def infer(self, frames, job, lost):
        deadline = time.monotonic() + self._inference_seconds

        def check():
            _check(lambda: lost() or self._closed.is_set(), deadline)

        try:
            check()
            self._start(check)
            request = pickle.dumps((frames, job), protocol=pickle.HIGHEST_PROTOCOL)
            if len(request) > _MAX_REQUEST_BYTES:
                raise PluginError("INVALID_INPUT")
            _send(self._channel, request, check)
            del request
            response = _receive(self._channel, _MAX_RESPONSE_BYTES, check)
            check()
            if response.startswith(b"+"):
                return json.loads(response[1:])
            if response.startswith(b"-"):
                raise PluginError(response[1:].decode("ascii"))
            raise ValueError("Invalid inference message.")
        except PluginError:
            raise
        except (WorkTimeout, LeaseLost, KeyboardInterrupt, WorkerError):
            self._stop()
            raise
        except (EOFError, OSError):
            self._stop()
            raise PluginError("TEMPORARY") from None
        except ValueError:
            self._stop()
            raise PluginError("INFERENCE_FAILED") from None
