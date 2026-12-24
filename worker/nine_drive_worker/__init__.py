"""Public interface for trusted 9Drive image worker plugins."""

from dataclasses import dataclass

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


class PluginError(Exception):
    """An expected image task failure. Only the allowlisted code is reported."""

    def __init__(self, code: str) -> None:
        if code not in ("UNSUPPORTED", "INVALID_INPUT", "TEMPORARY", "INFERENCE_FAILED"):
            raise ValueError("unknown image task error code")
        self.code = code
        self.retryable = code == "TEMPORARY"
        super().__init__(code)
