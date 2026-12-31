"""Concurrent worker loop for the 9Drive processing protocol."""

from __future__ import annotations

import os
import shutil
import signal
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable

from .client import (
    CHUNK_SIZE,
    TASKS,
    ApiError,
    Client,
    Config,
    Lease,
    LeaseLost,
    RangeInput,
    TransportError,
    ValidationError,
    WorkerError,
    _encode_json,
    _heartbeat_payload,
    _is_int,
    range_source_size,
)
from .scratch import ScratchAdmission

HEARTBEAT_SECONDS = 15
RENEW_SECONDS = 40
POLL_SECONDS = 1.0
ERROR_BACKOFF_SECONDS = 5.0
SHUTDOWN_SECONDS = 5.0
MAX_BACKOFF_SECONDS = 30.0
RETRY_DELAY_SECONDS = 2.0


def _is_lease_lost(error: object) -> bool:
    return isinstance(error, LeaseLost) or (
        isinstance(error, ApiError) and error.lease_lost
    )


def _is_retryable(error: object) -> bool:
    if isinstance(error, TransportError):
        return True
    if isinstance(error, ApiError):
        return error.transient
    return False


def _validate_interval(value: object, name: str) -> float:
    if not _is_finite_positive(value):
        raise ValidationError(f"{name} must be a positive number.")
    return float(value)


def _is_finite_positive(value: object) -> bool:
    return type(value) in (int, float) and value > 0 and value < float("inf")


class JobCancelled(WorkerError):
    def __init__(self) -> None:
        super().__init__("The processing job was cancelled.")


class LeaseKeeper:
    """Renews one lease in the background and records progress."""

    def __init__(self, client: Client, lease: Lease, interval: float | None = None):
        self.client = client
        self.lease = lease
        self.expires = lease.expires_at
        self.interval = RENEW_SECONDS if interval is None else _validate_interval(interval, "renew_interval")
        self._end = threading.Event()
        self._lost = threading.Event()
        self._progress_lock = threading.Lock()
        self._progress: dict[str, int | None] = {"progressPercent": None, "etaSeconds": None}
        self._renew_lock = threading.Lock()
        self._thread = threading.Thread(
            target=self._maintain,
            name="9drive-processing-lease",
            daemon=True,
        )

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._end.set()
        if self._thread.is_alive() and threading.current_thread() is not self._thread:
            self._thread.join(timeout=1.0)

    def mark_lost(self) -> None:
        self._lost.set()
        self.lease.expires_at = 0

    @property
    def lost(self) -> bool:
        return self._lost.is_set() or self.lease.expired()

    def update_progress(
        self,
        progress_percent: int | None = None,
        eta_seconds: int | None = None,
    ) -> None:
        if progress_percent is not None and (
            not _is_int(progress_percent) or not 0 <= progress_percent <= 100
        ):
            raise ValidationError("progress_percent must be an integer from 0 to 100.")
        if eta_seconds is not None and (
            not _is_int(eta_seconds) or not 1 <= eta_seconds <= 604800
        ):
            raise ValidationError("eta_seconds must be an integer from 1 to 604800.")
        with self._progress_lock:
            if progress_percent is not None:
                self._progress["progressPercent"] = progress_percent
            if eta_seconds is not None:
                self._progress["etaSeconds"] = eta_seconds

    def _current_progress(self) -> tuple[int | None, int | None]:
        with self._progress_lock:
            return self._progress["progressPercent"], self._progress["etaSeconds"]

    def renew_now(
        self,
        progress_percent: int | None = None,
        eta_seconds: int | None = None,
    ) -> float:
        if self.lost:
            raise LeaseLost()
        with self._renew_lock:
            if self.lost:
                raise LeaseLost()
            self.update_progress(progress_percent, eta_seconds)
            progress, eta = self._current_progress()
            try:
                expires = self.client.renew(
                    self.lease,
                    progress_percent=progress,
                    eta_seconds=eta,
                )
            except WorkerError as error:
                if _is_lease_lost(error):
                    self.mark_lost()
                raise
            if self._lost.is_set():
                self.lease.expires_at = 0
                raise LeaseLost()
            self.expires = expires
            return expires

    def _maintain(self) -> None:
        delay = self.interval
        while not self._end.is_set() and not self.lost:
            if self._end.wait(delay):
                return
            if self.lost:
                return
            try:
                self.renew_now()
                delay = self.interval
            except WorkerError as error:
                if _is_lease_lost(error) or not _is_retryable(error):
                    self.mark_lost()
                    return
                remaining = self.lease.remaining()
                if remaining <= 0:
                    self.mark_lost()
                    return
                delay = min(RETRY_DELAY_SECONDS, remaining, self.interval)
                if delay <= 0:
                    self.mark_lost()
                    return


class JobContext:
    """Safe job view passed to a trusted task handler.

    The lease token stays private inside the runner; handlers receive the job
    descriptor, a private workspace, and streaming upload/progress helpers.
    """

    def __init__(
        self,
        client: Client,
        lease: Lease,
        directory: Path,
        keeper: LeaseKeeper,
        cancel_event: threading.Event,
        range_input: RangeInput | None = None,
    ):
        self._client = client
        self._lease = lease
        self._keeper = keeper
        self._cancel_event = cancel_event
        self.job = lease.job
        self.directory = directory
        self.input_path = None if range_input is not None or lease.job.task == "people.grouping" else directory / "input"
        self.input_bytes = lease.job.input_bytes
        self.range_input = range_input
        self.scratch_output_bytes = lease._spool_limit
        self._uploaded: list[str] = []
        self._upload_lock = threading.Lock()

    @property
    def uploaded_outputs(self) -> tuple[str, ...]:
        return tuple(self._uploaded)

    @property
    def cancelled(self) -> bool:
        return self._cancel_event.is_set() or self._keeper.lost

    def raise_if_cancelled(self) -> None:
        if self.cancelled:
            raise JobCancelled()

    check_cancelled = raise_if_cancelled

    def set_progress(
        self,
        *,
        progress_percent: int | None = None,
        eta_seconds: int | None = None,
    ) -> None:
        self.raise_if_cancelled()
        self._keeper.update_progress(progress_percent, eta_seconds)

    report_progress = set_progress

    def renew(
        self,
        *,
        progress_percent: int | None = None,
        eta_seconds: int | None = None,
    ) -> float:
        self.raise_if_cancelled()
        try:
            return self._keeper.renew_now(progress_percent, eta_seconds)
        except WorkerError as error:
            if _is_lease_lost(error):
                raise JobCancelled() from None
            raise

    def upload_output(
        self,
        name: str,
        source: object,
        *,
        content_length: int | None = None,
        content_type: str = "application/octet-stream",
        timeout: float | None = None,
    ) -> None:
        # Admission reserves space for one spool per job.
        with self._upload_lock:
            self.raise_if_cancelled()
            try:
                self._client.upload_output(
                    self._lease, name, source,
                    content_length=content_length, content_type=content_type,
                    **({} if timeout is None else {"timeout": timeout}),
                )
            except WorkerError as error:
                if _is_lease_lost(error):
                    self._keeper.mark_lost()
                    raise JobCancelled() from None
                raise
            self._uploaded.append(name)


def _report_failure(
    client: Client,
    lease: Lease,
    keeper: LeaseKeeper,
    cancel_event: threading.Event,
) -> str:
    if cancel_event.is_set():
        return "cancelled"
    if keeper.lost or lease.expired():
        return "lease lost"
    try:
        client.fail(lease)
    except WorkerError as error:
        if cancel_event.is_set():
            return "cancelled"
        if _is_lease_lost(error):
            keeper.mark_lost()
            return "lease lost"
    return "job failed"


def _complete_result(
    client: Client,
    lease: Lease,
    keeper: LeaseKeeper,
    cancel_event: threading.Event,
    result: object,
) -> str:
    if not isinstance(result, dict):
        return _report_failure(client, lease, keeper, cancel_event)
    for attempt in range(3):
        if cancel_event.is_set():
            return "cancelled"
        if keeper.lost:
            return "lease lost"
        try:
            client.complete(lease, result)
            return "job completed"
        except WorkerError as error:
            if cancel_event.is_set():
                return "cancelled"
            if _is_lease_lost(error):
                keeper.mark_lost()
                return "lease lost"
            if not _is_retryable(error) or attempt == 2:
                return _report_failure(client, lease, keeper, cancel_event)
            if cancel_event.wait(attempt + 1):
                return "cancelled"
    return "job failed"


def process_job(
    client: Client,
    lease: Lease,
    handler: Callable[[JobContext], dict[str, Any]],
    *,
    cancel_event: threading.Event | None = None,
    keeper: LeaseKeeper | None = None,
    workspace_root: str | None = None,
    scratch_output_bytes: int | None = None,
    chunk_size: int = CHUNK_SIZE,
    allow_range_input: bool = False,
) -> str:
    """Download one job's input, run its handler, upload outputs and complete."""
    cancel = cancel_event if cancel_event is not None else threading.Event()
    lease_keeper = keeper if keeper is not None else LeaseKeeper(client, lease)
    directory: Path | None = None
    finished = threading.Event()
    lease._run_cancelled = lambda: cancel.is_set() or finished.is_set()
    lease_keeper.start()
    try:
        if cancel.is_set():
            return "cancelled"
        if lease_keeper.lost:
            return "lease lost"
        try:
            directory = Path(tempfile.mkdtemp(prefix="9drive-processing-", dir=workspace_root))
            lease._workspace = directory
            lease._spool_limit = scratch_output_bytes
        except OSError:
            return _report_failure(client, lease, lease_keeper, cancel)
        range_input = None
        try:
            if range_source_size(lease.job) is not None:
                if not allow_range_input:
                    raise ValidationError("Range input was not advertised.")
                range_input = client.range_input(lease)
            elif lease.job.task != "people.grouping":
                client.download_input(lease, directory / "input", chunk_size=chunk_size)
        except WorkerError as error:
            if _is_lease_lost(error):
                lease_keeper.mark_lost()
                return "cancelled" if cancel.is_set() else "lease lost"
            if cancel.is_set():
                return "cancelled"
            return _report_failure(client, lease, lease_keeper, cancel)
        if cancel.is_set():
            return "cancelled"
        if lease_keeper.lost:
            return "lease lost"
        context = JobContext(client, lease, directory, lease_keeper, cancel, range_input)
        try:
            result = handler(context)
        except (JobCancelled, LeaseLost):
            if cancel.is_set():
                return "cancelled"
            lease_keeper.mark_lost()
            return "lease lost"
        except (Exception, SystemExit) as error:
            if cancel.is_set():
                return "cancelled"
            if _is_lease_lost(error) or lease_keeper.lost:
                lease_keeper.mark_lost()
                return "lease lost"
            return _report_failure(client, lease, lease_keeper, cancel)
        if cancel.is_set():
            return "cancelled"
        if lease_keeper.lost:
            return "lease lost"
        return _complete_result(client, lease, lease_keeper, cancel, result)
    finally:
        # Wake any outstanding lease I/O before removing files and releasing capacity.
        finished.set()
        lease_keeper.stop()
        if directory is not None:
            shutil.rmtree(directory, ignore_errors=True)
        lease._run_cancelled = None
        lease._workspace = None
        lease._spool_limit = None


class ProcessingWorker:
    """Claims and runs processing jobs with heartbeat and safe shutdown."""

    def __init__(
        self,
        client: Client | Config,
        handlers: dict[str, Callable[[JobContext], dict[str, Any]]],
        *,
        tasks: object = None,
        concurrency: object = 1,
        resources: object = None,
        capabilities: object = None,
        workspace_root: str | os.PathLike[str] | None = None,
        scratch_bytes: int | None = None,
        scratch_output_bytes: int | None = None,
        poll_interval: float | None = None,
        shutdown_timeout: float | None = None,
        heartbeat_interval: float | None = None,
        renew_interval: float | None = None,
    ):
        self.client = client if isinstance(client, Client) else Client(client)
        if not isinstance(handlers, dict) or not handlers:
            raise ValidationError("handlers must be a non-empty mapping of tasks to callables.")
        for task, handler in handlers.items():
            if not isinstance(task, str) or task not in TASKS or not callable(handler):
                raise ValidationError("handlers must be a non-empty mapping of tasks to callables.")
        if tasks is None:
            selected = [task for task in TASKS if task in handlers]
        else:
            payload = _heartbeat_payload(tasks, concurrency, resources, capabilities)
            selected = list(payload["tasks"])
        self.tasks = selected
        self.handlers = dict(handlers)
        for task in self.tasks:
            if task not in self.handlers:
                raise ValidationError("A handler is required for every advertised task.")
        self.concurrency = _heartbeat_payload(self.tasks, concurrency)["concurrency"]
        self.heartbeat_body = _heartbeat_payload(
            self.tasks,
            self.concurrency,
            resources,
            capabilities,
        )
        _encode_json(self.heartbeat_body)
        descriptors = capabilities.get("tasks", []) if isinstance(capabilities, dict) else []
        self.allow_range_input = isinstance(descriptors, list) and any(
            isinstance(item, dict) and item.get("task") == "ai.preview" and item.get("rangeInput") is True
            for item in descriptors
        )
        self._heartbeat_extras: dict[str, Any] = {}
        if "resources" in self.heartbeat_body:
            self._heartbeat_extras["resources"] = self.heartbeat_body["resources"]
        if "capabilities" in self.heartbeat_body:
            self._heartbeat_extras["capabilities"] = self.heartbeat_body["capabilities"]
        self.workspace_root = None if workspace_root is None else os.fspath(workspace_root)
        self._scratch = ScratchAdmission(self.workspace_root, self.concurrency, self.tasks, scratch_bytes, scratch_output_bytes)
        self.poll_interval = (
            POLL_SECONDS if poll_interval is None else _validate_interval(poll_interval, "poll_interval")
        )
        self.shutdown_timeout = (
            SHUTDOWN_SECONDS
            if shutdown_timeout is None
            else _validate_interval(shutdown_timeout, "shutdown_timeout")
        )
        self.heartbeat_interval = (
            HEARTBEAT_SECONDS
            if heartbeat_interval is None
            else _validate_interval(heartbeat_interval, "heartbeat_interval")
        )
        self.renew_interval = (
            RENEW_SECONDS
            if renew_interval is None
            else _validate_interval(renew_interval, "renew_interval")
        )
        self._active: dict[int, tuple[threading.Event, LeaseKeeper]] = {}
        self._active_lock = threading.Lock()
        self._fatal: WorkerError | None = None

    def _send_heartbeat(self) -> None:
        self.client.heartbeat(
            self.tasks,
            self.concurrency,
            **self._heartbeat_extras,
        )

    def _heartbeat_loop(self, stop_event: threading.Event) -> None:
        delay = self.heartbeat_interval
        while not stop_event.wait(delay):
            try:
                self._send_heartbeat()
                delay = self.heartbeat_interval
            except ApiError as error:
                if error.status in (401, 403):
                    self._fatal = error
                    stop_event.set()
                    return
                delay = min(ERROR_BACKOFF_SECONDS, self.heartbeat_interval)
            except WorkerError:
                delay = min(ERROR_BACKOFF_SECONDS, self.heartbeat_interval)

    def _run_job(self, lease: Lease, stop_event: threading.Event | None = None) -> str:
        handler = self.handlers.get(lease.job.task)
        if handler is None:
            try:
                self.client.fail(lease)
            except WorkerError:
                pass
            return "job failed"
        cancel_event = threading.Event()
        keeper = LeaseKeeper(self.client, lease, interval=self.renew_interval)
        with self._active_lock:
            if stop_event is not None and stop_event.is_set():
                return "cancelled"
            self._active[id(keeper)] = (cancel_event, keeper)
        try:
            return process_job(
                self.client,
                lease,
                handler,
                cancel_event=cancel_event,
                keeper=keeper,
                workspace_root=self.workspace_root,
                scratch_output_bytes=self._scratch.output_budget,
                allow_range_input=self.allow_range_input,
            )
        finally:
            with self._active_lock:
                self._active.pop(id(keeper), None)

    def _claim_and_run(self, stop_event: threading.Event | None = None) -> str | None:
        reservation = self._scratch.reserve()
        if reservation is None:
            return None
        try:
            if stop_event is not None and stop_event.is_set():
                return None
            lease = self.client.claim(max_input_bytes=str(reservation.input_limit))
            if lease is None or (stop_event is not None and stop_event.is_set()):
                return None
            if not reservation.use_input(lease.job.input_bytes):
                self.client.fail(lease)
                return "job failed"
            return self._run_job(lease, stop_event)
        finally:
            reservation.release()

    def _slot_loop(self, stop_event: threading.Event) -> None:
        backoff = 1.0
        while not stop_event.is_set():
            try:
                outcome = self._claim_and_run(stop_event)
            except WorkerError as error:
                if isinstance(error, ApiError) and error.status in (401, 403):
                    self._fatal = error
                    stop_event.set()
                    return
                if not _is_retryable(error):
                    self._fatal = error
                    stop_event.set()
                    return
                if stop_event.wait(min(MAX_BACKOFF_SECONDS, backoff)):
                    return
                backoff = min(MAX_BACKOFF_SECONDS, backoff * 2)
                continue
            backoff = 1.0
            if outcome is None:
                if stop_event.wait(self.poll_interval):
                    return

    def run_once(self) -> int:
        self._send_heartbeat()
        outcome = self._claim_and_run()
        return 0 if outcome is None or outcome == "job completed" else 1

    def run(
        self,
        stop_event: threading.Event | None = None,
        once: bool = False,
        install_signals: bool = False,
    ) -> int:
        if once:
            return self.run_once()
        stop = stop_event if stop_event is not None else threading.Event()
        self._fatal = None
        old_handlers: dict[int, Any] = {}
        slots: list[threading.Thread] = []
        heartbeat_thread: threading.Thread | None = None

        def request_stop(_signum: int, _frame: Any) -> None:
            stop.set()

        if install_signals:
            for sig in (signal.SIGINT, signal.SIGTERM):
                try:
                    old_handlers[sig] = signal.getsignal(sig)
                    signal.signal(sig, request_stop)
                except (ValueError, OSError):
                    pass
        try:
            self._send_heartbeat()
            heartbeat_thread = threading.Thread(
                target=self._heartbeat_loop,
                args=(stop,),
                name="9drive-processing-heartbeat",
                daemon=True,
            )
            slots = [
                threading.Thread(
                    target=self._slot_loop,
                    args=(stop,),
                    name=f"9drive-processing-slot-{index + 1}",
                    daemon=True,
                )
                for index in range(self.concurrency)
            ]
            heartbeat_thread.start()
            for thread in slots:
                thread.start()
            while not stop.is_set():
                stop.wait(0.5)
        finally:
            stop.set()
            deadline = time.monotonic() + self.shutdown_timeout
            for thread in slots:
                thread.join(timeout=max(0.0, deadline - time.monotonic()))
            if any(thread.is_alive() for thread in slots):
                with self._active_lock:
                    active = list(self._active.values())
                for cancel_event, keeper in active:
                    cancel_event.set()
                    keeper.mark_lost()
                cancelled_deadline = time.monotonic() + 1.0
                for thread in slots:
                    thread.join(timeout=max(0.0, cancelled_deadline - time.monotonic()))
            if heartbeat_thread is not None:
                heartbeat_thread.join(timeout=1.0)
            for sig, handler in old_handlers.items():
                try:
                    signal.signal(sig, handler)
                except (ValueError, OSError):
                    pass
        if self._fatal is not None:
            raise self._fatal
        return 0
