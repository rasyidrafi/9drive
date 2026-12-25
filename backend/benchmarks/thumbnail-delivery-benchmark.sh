#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
drive_root="$(cd "$here/../.." && pwd)"

ref=""
worktree=0
label=""
json_out=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref)
      [[ $# -ge 2 ]] || { echo "--ref requires a git ref" >&2; exit 2; }
      ref="$2"
      shift 2
      ;;
    --worktree)
      worktree=1
      shift
      ;;
    --label)
      [[ $# -ge 2 ]] || { echo "--label requires a value" >&2; exit 2; }
      label="$2"
      shift 2
      ;;
    --json)
      [[ $# -ge 2 ]] || { echo "--json requires a file path" >&2; exit 2; }
      json_out="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: thumbnail-delivery-benchmark.sh (--ref <git-ref> | --worktree) [--label <name>] [--json <file>]

Exports the selected backend source into a temporary directory, builds a
throwaway backend image, starts disposable MySQL 8.4 on an internal Docker
network, seeds synthetic WebP outputs, and measures warm thumbnail delivery.

  --ref <git-ref>  Export that commit with git archive (no checkout/reset).
  --worktree       Copy the current backend working tree to a temporary dir.
  --label <name>   Label recorded in the JSON result.
  --json <file>    Also write the JSON result to this path.

Environment overrides: BENCH_OWNERS (4), BENCH_FILES_PER_OWNER (16),
BENCH_WARM_ROUNDS (8), BENCH_REVALIDATE_ROUNDS (8), BENCH_CONCURRENT_ROUNDS (8),
BENCH_CONCURRENT_PER_OWNER (4), THUMBNAIL_REVALIDATION (true).
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -n "$ref" && "$worktree" -eq 1 ]]; then
  echo "Choose either --ref or --worktree, not both." >&2
  exit 2
fi
if [[ -z "$ref" && "$worktree" -eq 0 ]]; then
  echo "Choose --ref <git-ref> (for example --ref 60f614a) or --worktree." >&2
  exit 2
fi

suffix="$$-$RANDOM-$(date +%s)"
net="thumb-bench-$suffix"
mysql_name="thumb-bench-mysql-$suffix"
app_name="thumb-bench-app-$suffix"
img="thumb-bench-delivery:$suffix"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/9drive-thumb-bench.XXXXXX")"
safe_label="$(printf '%s' "${label:-thumb-bench}" | tr -c '[:alnum:]_.-' '-')"
[[ -n "$safe_label" ]] || safe_label="thumb-bench"

cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  docker rm -fv "$app_name" >/dev/null 2>&1 || true
  docker rm -fv "$mysql_name" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  docker image rm "$img" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

mkdir -p "$tmp/src"
if [[ -n "$ref" ]]; then
  commit="$(git -C "$drive_root" rev-parse --verify "${ref}^{commit}")"
  git -C "$drive_root" archive "$commit" | tar -x -C "$tmp/src"
  source_desc="git archive $ref ($commit)"
  [[ -n "$label" ]] || label="$ref"
else
  head="$(git -C "$drive_root" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  if git -C "$drive_root" diff --quiet -- backend 2>/dev/null && [[ -z "$(git -C "$drive_root" status --porcelain -- backend 2>/dev/null)" ]]; then
    commit="${head}-clean"
  else
    commit="${head}-worktree"
  fi
  mkdir -p "$tmp/src/backend"
  tar -C "$drive_root/backend" \
    --exclude=node_modules --exclude=dist --exclude=.env --exclude='.env.*' --exclude=benchmarks \
    -cf - . | tar -x -C "$tmp/src/backend"
  source_desc="working tree copy ($commit)"
  [[ -n "$label" ]] || label="worktree"
fi

echo "Source: $source_desc" >&2
echo "Building disposable backend image..." >&2
docker build -q -t "$img" "$tmp/src/backend" >/dev/null

echo "Starting disposable MySQL and benchmark..." >&2
docker network create --internal "$net" >/dev/null
docker run -d --name "$mysql_name" --network "$net" --tmpfs /var/lib/mysql \
  -e MYSQL_ROOT_PASSWORD=fixture -e MYSQL_DATABASE=thumb_bench mysql:8.4 >/dev/null

sql() { docker exec -i -e MYSQL_PWD=fixture "$mysql_name" mysql -h127.0.0.1 -uroot thumb_bench; }
ready=0
for _ in $(seq 1 120); do
  if sql <<< 'SELECT 1' >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" -ne 1 ]]; then
  echo "Disposable MySQL did not become ready." >&2
  docker logs --tail 50 "$mysql_name" >&2 || true
  exit 1
fi

db_url="mysql://root:fixture@$mysql_name:3306/thumb_bench"
jwt_secret="thumbnail-benchmark-jwt-secret-not-for-production-0001"
encryption_key="thumbnail-benchmark-encryption-key-not-for-production-01"

docker run --rm --name "$app_name-migrate" --network "$net" \
  -e "DATABASE_URL=$db_url" \
  -e FRONTEND_URL=http://localhost \
  -e "JWT_ACCESS_SECRET=$jwt_secret" \
  -e "TOKEN_ENCRYPTION_KEY=$encryption_key" \
  -e AI_ENABLED=false \
  -e DOTENV_CONFIG_QUIET=true \
  "$img" npm run db:migrate:deploy >/dev/null

harness_out="$tmp/result.json"
docker run --rm -i --name "$app_name" --network "$net" \
  -e "DATABASE_URL=$db_url" \
  -e FRONTEND_URL=http://localhost \
  -e "JWT_ACCESS_SECRET=$jwt_secret" \
  -e "TOKEN_ENCRYPTION_KEY=$encryption_key" \
  -e MEDIA_OUTPUT_DIR=/tmp/thumb-bench-outputs \
  -e AI_ENABLED=false \
  -e DOTENV_CONFIG_QUIET=true \
  -e "THUMBNAIL_REVALIDATION=${THUMBNAIL_REVALIDATION:-true}" \
  -e "BENCH_LABEL=$label" \
  -e "BENCH_COMMIT=$commit" \
  -e "BENCH_OWNERS=${BENCH_OWNERS:-4}" \
  -e "BENCH_FILES_PER_OWNER=${BENCH_FILES_PER_OWNER:-16}" \
  -e "BENCH_WARM_ROUNDS=${BENCH_WARM_ROUNDS:-8}" \
  -e "BENCH_REVALIDATE_ROUNDS=${BENCH_REVALIDATE_ROUNDS:-8}" \
  -e "BENCH_CONCURRENT_ROUNDS=${BENCH_CONCURRENT_ROUNDS:-8}" \
  -e "BENCH_CONCURRENT_PER_OWNER=${BENCH_CONCURRENT_PER_OWNER:-4}" \
  "$img" node --input-type=module < "$here/thumbnail-delivery-benchmark.mjs" | tee "$harness_out"

if [[ -n "$json_out" ]]; then
  mkdir -p "$(dirname "$json_out")"
  cp "$harness_out" "$json_out"
fi
