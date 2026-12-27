"""Public interface for trusted 9Drive image worker plugins."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .profiles import Profile

__all__ = ["Job", "PluginError"]


@dataclass(frozen=True, slots=True)
class Job:
    id: str
    task: str
    schema_version: int
    model_id: str
    model_revision: str
    attempt: int
    rendition: str
    mime_type: str
    # Pinned classification taxonomy version; present only for
    # image.classification (None for every other task). The plugin must
    # complete classification against exactly this catalogue version.
    taxonomy_version: int | None = None
    # Runner-attached immutable catalogue matching taxonomy_version, when the
    # server's current catalogue is that version. Private: plugins should treat
    # master labels as opaque server-owned values; read-only metadata only.
    _taxonomy: dict | None = field(default=None, repr=False, compare=False)
    _profile: Profile | None = field(default=None, repr=False, compare=False)

    @property
    def key(self) -> tuple[str, str, str]:
        return self.task, self.model_id, self.model_revision


class PluginError(Exception):
    """An expected image task failure. Only the allowlisted code is reported."""

    def __init__(self, code: str) -> None:
        if code not in ("UNSUPPORTED", "INVALID_INPUT", "TEMPORARY", "INFERENCE_FAILED"):
            raise ValueError("unknown image task error code")
        self.code = code
        self.retryable = code == "TEMPORARY"
        super().__init__(code)
