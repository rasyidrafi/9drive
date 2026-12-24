"""Private, endpoint-bound credential storage on POSIX systems."""

from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import stat
import tempfile

from .client import Credential, ID, TOKEN, WorkerError, matches

MAX_CREDENTIAL_FILE = 4096


def credential_path():
    value = os.environ.get("NINE_DRIVE_CREDENTIAL_FILE")
    try:
        if value == "":
            raise ValueError
        return Path(value).expanduser() if value is not None else Path.home() / ".config/9drive-worker/credential.json"
    except (ValueError, RuntimeError):
        raise WorkerError("Invalid NINE_DRIVE_CREDENTIAL_FILE.") from None


def _profile(config):
    return {"version": 1, "url": config.url, "modelId": config.model_id, "modelRevision": config.model_revision}


def enroll(client, path, token):
    temp_path = None
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        parent_mode = path.parent.stat().st_mode
        if parent_mode & 0o022 and not parent_mode & stat.S_ISVTX:
            raise WorkerError("The credential directory must not be writable by other users.")
        if os.path.lexists(path):
            raise WorkerError("Credential file already exists; refusing to overwrite it.")
        fd, temp_path = tempfile.mkstemp(prefix=".9drive-credential-", dir=path.parent)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            os.fchmod(file.fileno(), 0o600)
            credential = client.register(token)
            json.dump({**_profile(client.config), "workerId": credential.worker_id,
                       "credential": credential.secret}, file, ensure_ascii=True)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
            # Publish only a complete credential, never replacing an existing path.
            os.link(temp_path, path)
    except FileExistsError:
        raise WorkerError("Credential file already exists; refusing to overwrite it.") from None
    except (OSError, ValueError):
        raise WorkerError("Could not save the private credential file.") from None
    finally:
        if temp_path is not None:
            try:
                os.unlink(temp_path)
            except OSError:
                pass  # A private file; never print its contents or path.


@contextmanager
def open_credential(path, config):
    try:
        # NONBLOCK also prevents a user-supplied FIFO from blocking before the type check.
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) & 0o077 or info.st_size > MAX_CREDENTIAL_FILE):
                raise WorkerError("Credential must be a private regular file owned by this user (mode 0600).")
            try:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise WorkerError("This credential is already in use by a local worker.") from None
            try:
                contents = file.read(MAX_CREDENTIAL_FILE + 1)
                if len(contents) > MAX_CREDENTIAL_FILE:
                    raise ValueError
                data = json.loads(contents)
                if not isinstance(data, dict):
                    raise ValueError
                worker_id, secret = data.get("workerId"), data.get("credential")
                if not matches(ID, worker_id) or not matches(TOKEN, secret):
                    raise ValueError
            except (ValueError, RecursionError):
                raise WorkerError("Invalid credential file.") from None
            if any(data.get(key) != value for key, value in _profile(config).items()):
                raise WorkerError("Credential file is bound to a different endpoint or model profile.")
            yield Credential(worker_id, secret)
    except (OSError, ValueError):
        raise WorkerError("Could not open the private credential file.") from None
