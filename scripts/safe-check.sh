#!/usr/bin/env bash
# Admission is shared by all checkouts using this user's systemd manager.
set -euo pipefail

typecheck_cache() {
  [[ $# == 3 && ${1##*/} == bun && $2 == run ]] || return 1
  local service
  service=$(pwd -P) || return 1
  case "${service##*/}:$3" in
    backend:typecheck|backend:typecheck:core|frontend:typecheck) echo core ;;
    backend:typecheck:ai|frontend:typecheck:ai) echo ai ;;
    backend:typecheck:tests) echo tests ;;
    *) return 1 ;;
  esac
}

profile() {
  local test_file='^(\./)?tests/(ai/)?[a-zA-Z0-9_.-]+\.test\.(mjs|ts)$'
  case "${1##*/} ${2:-} ${3:-}" in
    'bun run test')
      if [[ $# == 4 && $4 =~ $test_file ]] ||
         [[ $# == 5 && $4 == -- && $5 =~ $test_file ]]; then
        echo light; return
      fi ;;
    'bun test '*)
      if [[ $# == 3 && $3 =~ $test_file ]]; then echo light; return; fi ;;
    'bun run lint:biome'|'bun run lint:dom')
      if [[ $# == 3 ]]; then echo light; return; fi ;;
    'bun run lint'|'bun run lint:bun'|'bun run lint:changed'|'bun run doctor'|'bun run doctor:local')
      if [[ $# == 3 ]]; then echo heavy; return; fi ;;
  esac
  if typecheck_cache "$@" >/dev/null; then echo heavy; return; fi
  # Unknown commands, fixes, installs and builds serialize.
  echo exclusive
}

fail() {
  printf 'safe-check: %s\n' "$*" >&2
  exit 1
}

reserve() {
  local state=$1 groups=$2 unit=$3 weight=$4 lease name used lock
  exec {lock}>>"$state/admission.lock"
  flock -x "$lock"
  shopt -s nullglob
  while :; do
    used=0
    [[ -r $groups && -x $groups ]] || fail 'Cannot inspect validation cgroups'
    for lease in "$state"/lease.*; do
      name=${lease##*/}
      [[ $name =~ ^lease\.([124])\.(9drive-validation-[a-f0-9-]{36}\.service)$ ]] ||
        fail 'Invalid validation lease'
      if [[ -d $groups/${BASH_REMATCH[2]} ]]; then
        used=$((used + BASH_REMATCH[1]))
      else
        rmdir -- "$lease"
      fi
    done
    if (( used + weight <= 4 )); then
      # The cgroup, not the wrapper PID or a command's open FDs, owns this lease.
      mkdir -- "$state/lease.$weight.$unit"
      break
    fi
    # Keep the admission lock while waiting so an exclusive check can drain the pool.
    sleep 0.25
  done
  exec {lock}>&-
}

client_alive() {
  [[ $(readlink -- "$1") == "$2 (deleted)" ]] || fail 'Validation client disconnected'
}

lock_typecheck_cache() {
  local state=$1 cache=$2 path key
  path=$(realpath -m -- "node_modules/.cache/$cache.tsbuildinfo") ||
    fail 'Cannot resolve typecheck cache path'
  key=$(printf '%s' "$path" | sha256sum) || fail 'Cannot identify typecheck cache'
  key=${key%% *}
  [[ $key =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid typecheck cache key'
  # Keep the FD open across exec, and never unlink lock files (waiters use the inode).
  exec {cache_lock}>>"$state/typecheck.$key.lock"
  flock -x "$cache_lock"
}

run_check() {
  local state=$1 unit=$2 weight=$3 high=$4 max=$5 quota=$6 client=$7 token=$8 cache=$9
  shift 9
  local hierarchy controllers path group cpu period cache_lock
  IFS=: read -r hierarchy controllers path </proc/self/cgroup
  [[ $hierarchy == 0 && -z $controllers && $path == /*/app-9drive.slice/"$unit" ]] ||
    fail 'Required systemd cgroup v2 service is unavailable'
  group=/sys/fs/cgroup$path
  read -r cpu period <"$group/cpu.max"
  [[ $cpu == "$quota" && $period == 100000 &&
     $(<"$group/memory.high") == "$high" && $(<"$group/memory.max") == "$max" &&
     $(<"$group/memory.swap.max") == 0 && $(<"$group/pids.max") == 128 ]] ||
    fail 'Required cgroup v2 resource limits are unavailable'
  client_alive "$client" "$token"
  if [[ -n $cache ]]; then
    # Wait for the same cache without occupying a validation slot.
    lock_typecheck_cache "$state" "$cache"
    client_alive "$client" "$token"
  fi
  reserve "$state" "${group%/*}" "$unit" "$weight"
  client_alive "$client" "$token"
  # RuntimeMaxSec starts at readiness, not while queued in service startup.
  systemd-notify --ready
  unset NOTIFY_SOCKET
  client_alive "$client" "$token"
  exec "$@"
}

cancel() {
  trap '' HUP INT TERM
  exec {token_fd}<&-
  # If submission is still in flight, run_check will see the invalidated client.
  systemctl --user stop -- "$unit" || true
  exit "$1"
}

main() {
  if (( $# == 0 )); then
    echo 'usage: safe-check.sh COMMAND [ARG ...] (run from the service directory)' >&2
    exit 2
  fi
  local runtime=/run/user/$UID state unit id token token_fd client pid input
  local weight high max quota percent cache=
  case $(profile "$@") in
    light) weight=1; high=1073741824; max=1610612736; quota=150000; percent=150% ;;
    heavy)
      weight=2; high=2147483648; max=3221225472; quota=200000; percent=200%
      cache=$(typecheck_cache "$@") || cache= ;;
    exclusive) weight=4; high=2147483648; max=3221225472; quota=200000; percent=200% ;;
    *) fail 'Unknown validation profile' ;;
  esac
  umask 077
  [[ ! -L $runtime && -d $runtime && $(stat -c '%u:%a' -- "$runtime") == "$UID:700" ]] ||
    fail 'A private systemd user runtime directory is required'
  state=$runtime/9drive-validation-v2
  mkdir -p -- "$state"
  [[ ! -L $state && $(stat -c '%u:%a' -- "$state") == "$UID:700" ]] ||
    fail 'Invalid validation admission directory'
  read -r id </proc/sys/kernel/random/uuid
  unit=9drive-validation-$id.service

  # An unlinked token is live only while this wrapper keeps its descriptor open.
  token=$(mktemp -- "$state/client.XXXXXXXXXX")
  exec {token_fd}<"$token"
  rm -- "$token"
  client=/proc/$$/fd/$token_fd
  trap 'cancel 129' HUP
  trap 'cancel 130' INT
  trap 'cancel 143' TERM
  exec {input}<&0
  systemd-run --user --wait --pipe --collect --same-dir --no-ask-password \
    --unit="$unit" --description='9Drive local validation' \
    --slice=app-9drive.slice --setenv=PATH --expand-environment=no \
    --service-type=notify -p NotifyAccess=all -p TimeoutStartSec=900s \
    -p MemoryHigh="$high" -p MemoryMax="$max" -p MemorySwapMax=0 \
    -p CPUQuota="$percent" -p CPUQuotaPeriodSec=100ms -p TasksMax=128 \
    -p RuntimeMaxSec=300s -p TimeoutStopSec=3s -p KillMode=control-group \
    -p OOMPolicy=kill -p OOMScoreAdjust=500 \
    /bin/bash -eu -o pipefail -c "$(declare -f fail reserve client_alive lock_typecheck_cache run_check)
run_check \"\$@\"" safe-check "$state" "$unit" "$weight" "$high" "$max" "$quota" \
    "$client" "$token" "$cache" "$@" <&"$input" {input}<&- {token_fd}<&- &
  pid=$!
  exec {input}<&-
  wait "$pid"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
