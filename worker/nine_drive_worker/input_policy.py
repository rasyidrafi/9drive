"""Central input-error policy shared by every AI task.

One decision table decides what happens when a frame's bytes are
unusable: skip the frame, complete with the task's empty result, or
fail the job. Only deterministic input defects reach this layer —
plugins already classify them as PluginError when they raise. Plugin
output still passes strict validation afterwards, so a broken model
fails loudly instead of completing empty. Transient transport or
gateway failures never reach here and stay retryable at the lease
layer, so they can never be silently turned into an empty result.
"""

from . import PluginError

# Tasks that define a legitimate completed-empty result. Every other
# task keeps strict input accounting: bad input fails the job.
EMPTY_RESULTS = {
    "face.analysis": {"faces": []},
}


def empty_result(task):
    """A fresh copy of the task's completed-empty result, or None."""
    template = EMPTY_RESULTS.get(task)
    if template is None:
        return None
    return {key: list(value) for key, value in template.items()}


def should_skip_frame(task, error):
    """True when a per-frame PluginError is replaced by the empty result."""
    return isinstance(error, PluginError) and task in EMPTY_RESULTS
