"""Cooperative cross-process host admission shared with Node workers."""
import json
import math
import os
from pathlib import Path
import secrets
import time
from contextlib import contextmanager


class LeaseLost(Exception):
    pass


def _now():
    return int(time.time() * 1000)


def _atomic(directory, name, data):
    temporary = directory / (".tmp-" + secrets.token_hex(8))
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o640)
        with os.fdopen(fd, "w") as out:
            json.dump(data, out)
        os.replace(temporary, directory / name)
    finally:
        temporary.unlink(missing_ok=True)


def _number(name, default, minimum, maximum):
    text = os.environ.get(name, "").strip()
    if not text:
        return default
    try:
        value = int(text)
    except ValueError:
        raise ValueError("Invalid " + name + " configuration.") from None
    if not text.isascii() or not text.isdecimal() or not minimum <= value <= maximum:
        raise ValueError("Invalid " + name + " configuration.")
    return value


def _config(task):
    directory = os.environ.get("WORKER_BUDGET_DIR", "").strip()
    if not directory:
        return None
    cpu = os.environ.get("WORKER_BUDGET_CPU", "").strip()
    if cpu:
        import re
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]{1,3})?", cpu) or not 0 < float(cpu) <= 1024:
            raise ValueError("Invalid WORKER_BUDGET_CPU configuration.")
        cpu = math.floor(float(cpu) * 1000 + 0.5)
        if cpu < 1:
            raise ValueError("Invalid WORKER_BUDGET_CPU configuration.")
    limits = {"cpuMillis": cpu or None,
              "ramMb": _number("WORKER_BUDGET_RAM_MB", None, 1, 1048576),
              "gpuMemoryMb": _number("WORKER_BUDGET_GPU_MEMORY_MB", None, 1, 1048576),
              "heavy": _number("WORKER_BUDGET_HEAVY_JOBS", None, 1, 1024)}
    if not any(value is not None for value in limits.values()):
        return None
    stale = _number("WORKER_BUDGET_STALE_MS", 30000, 50, 3600000)
    poll = _number("WORKER_BUDGET_POLL_MS", 25, 1, 10000)
    raw = os.environ.get("WORKER_BUDGET_TASKS", "").strip()
    costs = json.loads(raw) if raw else {}
    if not isinstance(costs, dict) or len(costs) > 64 or len(raw) > 8192:
        raise ValueError("Invalid WORKER_BUDGET_TASKS configuration.")
    for name, cost in costs.items():
        if (not isinstance(name, str) or not 0 < len(name) <= 128 or not isinstance(cost, dict)
                or type(cost.get("cpu")) not in (int, float) or not math.isfinite(cost["cpu"])
                or not 0.0005 <= cost["cpu"] <= 1024
                or any(type(cost.get(k)) is not int or not 0 <= cost[k] <= 1048576 for k in ("ramMb", "gpuMb"))
                or type(cost.get("heavy")) is not bool):
            raise ValueError("Invalid WORKER_BUDGET_TASKS configuration.")
    cost = costs.get(task)
    if cost:
        resources = {"cpuMillis": math.floor(cost["cpu"] * 1000 + 0.5), "ramMb": cost["ramMb"],
                     "gpuMemoryMb": cost["gpuMb"], "heavy": cost["heavy"]}
    else:
        resources = {"cpuMillis": 1000, "ramMb": 1024,
                     "gpuMemoryMb": 1024 if task in ("face.analysis", "image.embedding") else 512,
                     "heavy": True}
    if any(limit is not None and resources[key] > limit for key, limit in limits.items()):
        raise ValueError("Host budget limits cannot satisfy task " + task + ".")
    return Path(directory), limits, resources, stale, poll


@contextmanager
def _lock(directory, stale, lost):
    path = directory / ".lock"
    while True:
        if lost():
            raise LeaseLost()
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o640)
            with os.fdopen(fd, "w") as out:
                json.dump({"pid": os.getpid(), "at": _now()}, out)
            break
        except FileExistsError:
            try:
                if time.time() - path.stat().st_mtime > min(max(stale, 1000), 10000) / 1000:
                    path.unlink(missing_ok=True)
            except FileNotFoundError:
                pass
            time.sleep(0.02)
    try:
        yield
    finally:
        path.unlink(missing_ok=True)


@contextmanager
def host_slot(task, lost=lambda: False, priority=1):
    config = _config(task)
    if config is None:
        yield
        return
    directory, limits, resources, stale, poll = config
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    ident = secrets.token_hex(16)
    now = _now()
    entry = {"version": 1, "id": ident, "task": task, "resources": resources, "createdAt": now,
             "updatedAt": now, "expiresAt": now + stale, "pid": os.getpid(), "priority": priority}
    waiting = directory / (".wait-" + ident + ".json")
    slot = directory / (".slot-" + ident + ".json")
    import threading
    stop = threading.Event()
    thread = None
    try:
        while True:
            with _lock(directory, stale, lost):
                now = _now()
                entry.update(updatedAt=now, expiresAt=now + stale)
                _atomic(directory, waiting.name, entry)
                totals = {key: 0 for key in limits}
                first = True
                for path in directory.iterdir():
                    if not (path.name.startswith(".wait-") or path.name.startswith(".slot-")) or not path.name.endswith(".json"):
                        continue
                    try:
                        data = json.loads(path.read_text())
                        if data["expiresAt"] <= now or now - path.stat().st_mtime * 1000 > stale:
                            path.unlink(missing_ok=True)
                            continue
                        if path.name.startswith(".wait-"):
                            first &= (data["createdAt"] - data["priority"] * 60000, data["id"]) >= (entry["createdAt"] - priority * 60000, ident)
                        else:
                            for key in totals:
                                totals[key] += data["resources"][key]
                    except (ValueError, KeyError, TypeError, OSError):
                        path.unlink(missing_ok=True)
                if first and all(limit is None or totals[key] + resources[key] <= limit for key, limit in limits.items()):
                    _atomic(directory, slot.name, entry)
                    waiting.unlink(missing_ok=True)
                    break
            time.sleep(min(poll, max(1, stale // 3)) / 1000)
        def refresh():
            while not stop.wait(max(10, stale // 3) / 1000):
                try:
                    if not slot.exists():
                        return
                    now = _now()
                    _atomic(directory, slot.name, {**entry, "updatedAt": now, "expiresAt": now + stale})
                except OSError:
                    continue
        thread = threading.Thread(target=refresh, daemon=True)
        thread.start()
        if lost():
            raise LeaseLost()
        yield
    finally:
        stop.set()
        if thread:
            thread.join()
        waiting.unlink(missing_ok=True)
        slot.unlink(missing_ok=True)
