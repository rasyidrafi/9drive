"""CLI for enrolling and operating a 9Drive worker."""

import argparse
import signal
import sys

from .client import Client, Config, WorkerError
from .credentials import credential_path, enroll, open_credential
from .inference_process import InferenceProcess
from .runner import run


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's default can echo unrecognized arguments, including mistakenly pasted secrets.
        self.exit(2, "Invalid command arguments. See --help.\n")


def _enrollment_token():
    if sys.stdin.isatty():
        raise WorkerError("Pipe the enrollment token to register on stdin; do not pass it as an argument.")
    try:
        return sys.stdin.buffer.readline(1030).rstrip(b"\r\n").decode("ascii")
    except (OSError, UnicodeError):
        raise WorkerError("Invalid enrollment token on stdin.") from None


def _interrupt(signum, frame):
    raise KeyboardInterrupt


def main():
    parser = Parser(prog="python -m nine_drive_worker", description="Run an external 9Drive image worker.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("register", help="Enroll using a one-time token from stdin.")
    worker = commands.add_parser("run", help="Poll for authorized image jobs.")
    worker.add_argument("--once", action="store_true", help="Make one immediate claim and exit.")
    worker.add_argument("--plugin", required=True, help="Trusted module:function, or synthetic for testing.")
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, _interrupt)
    try:
        config = Config.from_env()
        path = credential_path()
        if args.command == "register":
            enroll(Client(config), path, _enrollment_token())
            print("worker registered", flush=True)
            return 0
        with open_credential(path, config) as credential, InferenceProcess(args.plugin) as inference:
            inference.warmup()
            return run(Client(config, credential), inference, args.once)
    except WorkerError as error:
        print(error, file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
