# Isolated remote recovery worker

From a backend checkout with its locked dependencies installed, stage into a new,
empty directory owned by the worker account (do not stage into the application
checkout or copy its environment files):

```sh
install -d -m 700 /opt/9drive-recovery /opt/9drive-recovery/src /opt/9drive-recovery/node_modules
bun native/stage-worker-source.mjs recovery /opt/9drive-recovery/src
cp -aL node_modules/zod /opt/9drive-recovery/node_modules/zod
install -d -m 700 /var/lib/9drive-recovery/scratch
```

Use paths writable by the worker account as appropriate. Provision its pinned
worker token separately in an absolute-path, owner-only regular file (mode 600).
Do not copy database credentials, provider credentials, or the backend `.env`.
Start with a clean environment; for example, after provisioning the token file:

```sh
cd /opt/9drive-recovery
env -i PATH=/usr/bin:/bin HOME=/opt/9drive-recovery \
  MEDIA_RECOVERY_REMOTE_URL=https://coordinator.example/recovery \
  MEDIA_RECOVERY_REMOTE_TOKEN_FILE=/var/lib/9drive-recovery/token \
  MEDIA_RECOVERY_DIRECTORY=/var/lib/9drive-recovery/scratch \
  MEDIA_RECOVERY_PROFILES=png,jpeg,webp,gif,bmff \
  /absolute/path/to/bun src/recovery-remote-worker.ts
```

The URL must be the configured coordinator worker endpoint, and the token must
be pinned to that worker there. Linux bubblewrap, prlimit, ffmpeg and ffprobe
must be available under `/usr/bin`; startup fails closed if the decoder sandbox
cannot run. Restrict network access to the coordinator. The private scratch
filesystem needs enough free space for inputs and outputs. On startup, owned
private `.remote-*` scratch directories older than one day are removed.
