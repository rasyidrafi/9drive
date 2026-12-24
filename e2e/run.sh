#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
project="nine-e2e-$(date +%s)-$$-$RANDOM"
files=(-f compose.yaml)
case ${1:-core} in
  core) ;;
  ai) files+=(-f compose.ai.yaml) ;;
  *) echo 'Usage: e2e/run.sh [core|ai]' >&2; exit 2 ;;
esac
compose() { docker compose --env-file /dev/null -p "$project" "${files[@]}" "$@"; }
certdir=$(mktemp -d)
cleanup() { rm -rf -- "$certdir"; compose down --volumes --remove-orphans --rmi local; }
trap cleanup EXIT
compose build
if [[ ${1:-core} == core ]]; then
  compose up --wait --wait-timeout 150 frontend
  compose run --rm --no-deps -T browser
  exit 0
fi
compose up --wait --wait-timeout 150 frontend ai-redis
# Run transactional tests against a second schema in this stack only. Use
# the test DB container's loopback, never a host port or inherited DB URL.
compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -e "CREATE DATABASE ai_job_test"'
docker run --rm -i --network "container:$(compose ps -q mysql)" \
  -e DATABASE_URL=mysql://root:disposable-test-only@127.0.0.1:3306/ai_job_test \
  -e FRONTEND_URL=http://frontend -e JWT_ACCESS_SECRET=disposable-fixture-only-no-real-data-allowed \
  -e TOKEN_ENCRYPTION_KEY=isolated-ephemeral-fixture-only-12345 \
  "$(compose images -q backend)" sh -ec '
    mkdir -p tests/ai
    cat >tests/ai/ai-jobs.test.ts
    npm run db:migrate:deploy >/dev/null
    AI_JOB_TEST_DATABASE_URL="$DATABASE_URL" node --import tsx --test tests/ai/ai-jobs.test.ts
  ' < ../backend/tests/ai/ai-jobs.test.ts
# Test the normal HTTPS-only SDK path. The temporary key stays in the test
# frontend, never in a build context or in the worker's trust volume.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=frontend' \
  -addext 'subjectAltName=DNS:frontend' -keyout "$certdir/frontend.key" \
  -out "$certdir/frontend.crt" 2>/dev/null
compose exec -T frontend sh -c 'umask 077; cat >/tmp/frontend.key' < "$certdir/frontend.key"
compose exec -T frontend sh -c 'cat >/test-trust/frontend.crt; chmod 644 /test-trust/frontend.crt' < "$certdir/frontend.crt"
compose exec -T frontend sh -ec 'cat >/etc/nginx/conf.d/test-tls.conf; nginx -t; nginx -s reload' <<'NGINX'
server {
  listen 443 ssl;
  server_name frontend;
  ssl_certificate /test-trust/frontend.crt;
  ssl_certificate_key /tmp/frontend.key;
  location /api/worker/v1/ { proxy_pass http://127.0.0.1:80; }
  location / { return 404; }
}
NGINX
export FIXTURE_PASSWORD="$(openssl rand -hex 24)"
compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser
worker_test() { compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser node worker-smoke.mjs "$1"; }
grants=$(worker_test grants)
worker_test multi | compose run --rm --no-deps -T --entrypoint sh -e NINE_DRIVE_GRANTS="$grants" classifier -ec '
  python -m nine_drive_worker register
  for i in 1 2 3 4 5 6 7 8; do python -m nine_drive_worker run --once --plugin synthetic; done
'
worker_test multi-verify
worker_test protocol
# Inspect only booleans/counts, never print private data. Check all six tasks,
# including preserved OCR whitespace and the original vector after replay.
test "$(compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N isolated' <<'SQL'
SELECT COUNT(*) FROM ai_jobs WHERE status = 'completed' AND (
  (model_id = 'fixture/multi-0' AND result->>'$.labels[0].label' = 'synthetic') OR
  (model_id = 'fixture/multi-1' AND JSON_LENGTH(result->'$.vector') = 1536 AND result->'$.vector[1]' = 0.5) OR
  (model_id = 'fixture/multi-2' AND JSON_LENGTH(result->'$.faces') = 8
    AND JSON_LENGTH(result->'$.faces[7].vector') = 512 AND result->'$.faces[7].vector[0]' = 0.125
    AND result->'$.faces[0].box[0]' = 0.1 AND result->'$.faces[0].score' = 0.9) OR
  (model_id = 'fixture/multi-3' AND result->>'$.objects[0].label' = 'fixture' AND result->'$.objects[0].box[3]' = 0.8) OR
  (model_id = 'fixture/multi-4' AND BINARY result->>'$.text' = BINARY CONCAT('  synthetic', CHAR(10), 'line two  ')) OR
  (model_id = 'fixture/multi-5' AND result->>'$.caption' = 'Synthetic preview') OR
  (task = 'image.embedding' AND model_id = 'fixture/A' AND JSON_LENGTH(result) = 1
    AND JSON_LENGTH(result->'$.vector') = 1536 AND result->'$.vector[0]' = 0
    AND result->'$.vector[1]' = -0.25 AND result->'$.vector[1535]' = 0.75)
);
SQL
)" = 7
echo 'OK: MySQL retained all six validated outputs including private vectors and exact OCR whitespace'
# Ensure BullMQ really scheduled maintenance, not just the database fallback.
test "$(compose exec -T ai-redis redis-cli ZCARD bull:nine-drive-index-v1:repeat)" -ge 1
echo 'OK: optional BullMQ maintenance scheduled on private Redis'
# Simulate a lost worker without sleeping for its entire two-minute lease.
compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot isolated' <<'SQL'
UPDATE ai_jobs SET lease_expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE
WHERE status = 'leased' AND model_id = 'example/palette';
SQL
# Exercise broker loss. Only a disposable one-time enrollment token crosses
# this pipe. No admin credentials or DB access are passed to the classifier.
compose stop ai-redis >/dev/null
worker_test enroll | compose run --rm --no-deps -T --entrypoint sh classifier -ec '
  python -m nine_drive_worker register
  python -m nine_drive_worker run --once --plugin palette:classify
'
worker_test verify
