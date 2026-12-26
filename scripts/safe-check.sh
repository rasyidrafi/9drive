#!/usr/bin/env bash
# Run one local check at a time, including all its child processes.
set -euo pipefail
if (( $# == 0 )); then
  echo 'usage: safe-check.sh COMMAND [ARG ...] (run from the service directory)' >&2
  exit 2
fi
# A fixed unit name rejects overlapping checks. Never fall back to an uncapped run.
exec systemd-run --user --wait --pipe --collect --same-dir \
  --unit=9drive-validation.service --description='9Drive local validation' \
  --slice=app-9drive.slice --setenv=PATH --expand-environment=no \
  -p MemoryHigh=2G -p MemoryMax=3G -p MemorySwapMax=0 \
  -p CPUQuota=200% -p TasksMax=128 -p RuntimeMaxSec=300s -p TimeoutStopSec=3s \
  -p OOMPolicy=kill -p OOMScoreAdjust=500 \
  /bin/bash -eu -c '
    group=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
    if [[ $(<"$group/memory.max") != 3221225472 || $(<"$group/memory.swap.max") != 0 ]]; then
      echo "Required cgroup v2 memory limits are unavailable" >&2
      exit 1
    fi
    exec "$@"
  ' safe-check "$@"
