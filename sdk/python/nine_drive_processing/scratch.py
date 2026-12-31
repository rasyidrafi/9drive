"""Worker-local scratch reservations held through job cleanup."""

from __future__ import annotations

import shutil
import tempfile
import threading

from .client import MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, MAX_VIDEO_OUTPUT_BYTES, TransportError, ValidationError

GIB = 1024**3
FREE_MARGIN = GIB // 4


class ScratchReservation:
    def __init__(self, admission: ScratchAdmission, input_limit: int):
        self.admission = admission
        self.input_limit = input_limit
        self.bytes = input_limit + admission.headroom

    def use_input(self, size: int) -> bool:
        if not 0 < size <= self.input_limit:
            return False
        with self.admission.lock:
            needed = size + self.admission.headroom
            self.admission.reserved -= self.bytes - needed
            self.bytes = needed
        return True

    def release(self) -> None:
        with self.admission.lock:
            self.admission.reserved -= self.bytes
            self.bytes = 0


class ScratchAdmission:
    def __init__(self, root: str | None, concurrency: int, tasks: list[str],
                 budget: int | None, output_budget: int | None):
        if budget is not None and (type(budget) is not int or budget <= 0):
            raise ValidationError("scratch_bytes must be a positive integer.")
        if output_budget is not None and (type(output_budget) is not int or output_budget < 0):
            raise ValidationError("scratch_output_bytes must be a non-negative integer.")
        video = "video.rendition" in tasks
        self.output_budget = output_budget if output_budget is not None else (32 * GIB if video else GIB)
        # A digest-bound upload spools alongside the handler's own files.
        spool_limit = MAX_VIDEO_OUTPUT_BYTES if video else MAX_OUTPUT_BYTES
        if tasks == ["people.grouping"]:
            spool_limit = 0
        self.headroom = self.output_budget + min(self.output_budget, spool_limit)
        self.root = root if root is not None else tempfile.gettempdir()
        self.concurrency = concurrency
        self.per_slot = None if budget is None else budget // concurrency
        self.lock = threading.Lock()
        self.reserved = 0

    def reserve(self) -> ScratchReservation | None:
        with self.lock:
            try:
                free = shutil.disk_usage(self.root).free - FREE_MARGIN
            except OSError:
                raise TransportError("Could not check worker scratch capacity.") from None
            nominal = free // self.concurrency if self.per_slot is None else self.per_slot
            capacity = min(nominal, free - self.reserved)
            limit = min(MAX_INPUT_BYTES, capacity - self.headroom)
            if limit <= 0:
                return None
            reservation = ScratchReservation(self, limit)
            self.reserved += reservation.bytes
            return reservation
