FROM python:3.13-slim AS base

RUN groupadd --gid 10001 worker \
 && useradd --uid 10001 --gid 10001 --create-home worker \
 && install -d -m 0700 -o worker -g worker /home/worker/.config/9drive-worker

ENV HOME=/home/worker PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /opt/9drive-worker
COPY worker/nine_drive_worker/ nine_drive_worker/
COPY contracts/ai/profiles.json contracts/ai/profiles.json
USER 10001:10001
ENTRYPOINT ["python", "-m", "nine_drive_worker"]
CMD ["--help"]

# Explicit demo target only. The default SDK image has no Python dependencies.
FROM base AS palette
USER root
RUN python -m pip install --no-cache-dir --only-binary=:all: Pillow==12.2.0
COPY worker/examples/palette.py ./palette.py
USER 10001:10001
CMD ["run", "--plugin", "palette:classify"]

FROM base AS sdk
