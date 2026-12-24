"""Example adapter. Supply a trusted local_models module; no model ships here."""

from nine_drive_worker import Job, PluginError


def process(preview: bytes, job: Job) -> dict:
    # Handlers are local callables keyed by the exact approved triple. Do not
    # import modules from job fields, log results, or send image data elsewhere.
    from local_models import handlers

    handler = handlers.get((job.task, job.model_id, job.model_revision))
    if handler is None:
        raise PluginError("UNSUPPORTED")
    return handler(preview)  # Inner result only, using plain Python JSON types.
