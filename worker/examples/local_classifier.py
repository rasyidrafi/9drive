"""Adapter example: install your own local_model module before using it."""

from nine_drive_worker import Job, PluginError


def classify(preview: bytes, job: Job) -> dict:
    # Replace local_model with your trusted local model library. It must not
    # upload the preview. Return model outputs as plain Python strings/floats.
    from local_model import predict_top_labels

    predictions = predict_top_labels(
        webp_bytes=preview, model_id=job.model_id, revision=job.model_revision
    )
    if not predictions:
        raise PluginError("UNSUPPORTED")
    return {"labels": [{"label": str(label), "score": float(score)} for label, score in predictions[:64]]}
