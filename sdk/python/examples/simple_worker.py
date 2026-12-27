"""Minimal processing worker example: stream one input to one output.

Run with ``PYTHONPATH=9drive/sdk/python`` from the checkout. Configure the
endpoint and bearer token via environment variables (never argv or logs).
"""

from __future__ import annotations

import sys

from nine_drive_processing import Config, JobContext, ProcessingWorker, WorkerError


def copy_rendition(context: JobContext) -> dict[str, object]:
    context.raise_if_cancelled()
    context.renew(progress_percent=10)
    output = context.directory / "rendition.bin"
    with open(context.input_path, "rb") as source, open(output, "wb") as target:
        while True:
            context.raise_if_cancelled()
            chunk = source.read(1024 * 1024)
            if not chunk:
                break
            target.write(chunk)
    context.renew(progress_percent=80)
    context.upload_output(
        "rendition.bin",
        output,
        content_type="application/octet-stream",
    )
    return {"output": "rendition.bin", "bytes": context.input_bytes}


def main() -> int:
    try:
        config = Config.from_env()
        worker = ProcessingWorker(
            config,
            {"image.rendition": copy_rendition},
            tasks=["image.rendition"],
            concurrency=1,
        )
        return worker.run(install_signals=True)
    except WorkerError as error:
        print(error, file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
