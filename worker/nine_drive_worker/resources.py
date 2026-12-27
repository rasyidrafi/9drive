"""Best-effort host resource samples for worker heartbeats."""

import socket
from threading import Lock


def _read(path):
    try:
        with open(path, encoding="ascii") as source:
            return source.read()
    except (OSError, UnicodeError):
        return None


def _number(path):
    value = _read(path)
    if value is None or not value.strip().isdigit():
        return None
    return int(value.strip())


def _cpu():
    text = _read("/proc/stat")
    try:
        fields = text.splitlines()[0].split() if text else []
        if fields[0] != "cpu":
            return None
        values = [int(value) for value in fields[1:9]]
        if len(values) < 4:
            return None
        return sum(values), values[3] + (values[4] if len(values) > 4 else 0)
    except (IndexError, ValueError):
        return None


def _memory():
    text = _read("/proc/meminfo")
    values = {}
    for line in (text or "").splitlines():
        fields = line.split()
        if len(fields) >= 2 and fields[1].isdigit():
            values[fields[0].rstrip(":")] = int(fields[1]) * 1024
    total = values.get("MemTotal")
    available = values.get("MemAvailable")
    limit = _number("/sys/fs/cgroup/memory.max")
    used = _number("/sys/fs/cgroup/memory.current")
    if limit is None and used is None:
        limit = _number("/sys/fs/cgroup/memory/memory.limit_in_bytes")
        used = _number("/sys/fs/cgroup/memory/memory.usage_in_bytes")
    if total is not None:
        limit = min(limit, total) if limit is not None else total
        if used is None and available is not None:
            used = max(0, total - available)
    return used, limit


class ResourceReporter:
    def __init__(self):
        self._previous = _cpu()
        self._lock = Lock()

    def sample(self):
        with self._lock:
            previous, current = self._previous, _cpu()
            self._previous = current
            result = {}
            if previous is not None and current is not None:
                total = current[0] - previous[0]
                if total > 0:
                    result["cpuPercent"] = round(max(0, min(100, 100 * (1 - (current[1] - previous[1]) / total))))
            used, limit = _memory()
            if used is not None:
                result["memoryBytes"] = used
            if limit is not None:
                result["memoryLimitBytes"] = limit
            try:
                host = socket.gethostname()[:128]
                if host:
                    result["hostId"] = host
            except OSError:
                pass
            return result
