#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
project="nine-e2e-$(date +%s)-$$-$RANDOM"
files=(-f compose.yaml)
people=false
if [[ ${1:-} == people || ${1:-} == people-real ]]; then
  people=true
  set -- "${1/people/vector}"
fi
case ${1:-core} in
  core) ;;
  ai) files+=(-f compose.ai.yaml) ;;
  visual) files+=(-f compose.ai.yaml -f compose.visual.yaml) ;;
  real) files+=(-f compose.ai.yaml -f compose.real.yaml) ;;
  vector) files+=(-f compose.ai.yaml -f compose.vector.yaml) ;;
  vector-real) files+=(-f compose.ai.yaml -f compose.real.yaml -f compose.vector.yaml) ;;
  *) echo 'Usage: e2e/run.sh [core|ai|visual|real|vector|vector-real|people|people-real]' >&2; exit 2 ;;
esac
if $people; then files+=(-f compose.people.yaml); fi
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
if [[ $1 == visual ]]; then
  compose exec -T -e FIXTURE_PASSWORD="$(openssl rand -hex 24)" backend node --input-type=module - visual <worker-smoke.mjs
  exit 0
fi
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
-- Agnostic tasks: queue key ''/'', execution_* = claiming (multi) worker.
-- Exact tasks: queue key = execution_* = pinned model. Embedding fixture/A
-- is the protocol-stage exact replay check and must stay exact.
SELECT COUNT(*) FROM ai_jobs WHERE status = 'completed' AND (
  (task = 'image.classification' AND model_id = '' AND model_revision = ''
    AND execution_model_id = 'fixture/multi-0' AND execution_model_revision = 'v0'
    AND result->>'$.taxonomyVersion' = '1'
    AND result->>'$.labels[0].label' = 'other' AND result->>'$.labels[0].score' = 1) OR
  (task = 'image.embedding' AND model_id = 'fixture/multi-1' AND model_revision = 'v1'
    AND execution_model_id = 'fixture/multi-1' AND execution_model_revision = 'v1'
    AND JSON_LENGTH(result->'$.vector') = 1536 AND result->'$.vector[1]' = 0.5) OR
  (task = 'face.analysis' AND model_id = 'fixture/multi-2' AND model_revision = 'v2'
    AND JSON_LENGTH(result->'$.faces') = 8
    AND result->>'$.faces[0].frameIndex' = '0'
    AND JSON_LENGTH(result->'$.faces[7].vector') = 512 AND result->'$.faces[7].vector[0]' = 0.125
    AND result->'$.faces[0].box[0]' = 0.1 AND result->'$.faces[0].score' = 0.9) OR
  (task = 'image.object_detection' AND model_id = '' AND model_revision = ''
    AND execution_model_id = 'fixture/multi-3' AND execution_model_revision = 'v3'
    AND result->>'$.objects[0].frameIndex' = '0'
    AND result->>'$.objects[0].label' = 'fixture' AND result->'$.objects[0].box[3]' = 0.8) OR
  (task = 'image.ocr' AND model_id = '' AND model_revision = ''
    AND execution_model_id = 'fixture/multi-4' AND execution_model_revision = 'v4'
    AND BINARY result->>'$.text' = BINARY CONCAT('  synthetic', CHAR(10), 'line two  ')) OR
  (task = 'image.caption' AND model_id = '' AND model_revision = ''
    AND execution_model_id = 'fixture/multi-5' AND execution_model_revision = 'v5'
    AND result->>'$.caption' = 'Synthetic preview') OR
  (task = 'image.embedding' AND model_id = 'fixture/A' AND model_revision = 'v1'
    AND execution_model_id = 'fixture/A' AND execution_model_revision = 'v1'
    AND JSON_LENGTH(result) = 1 AND JSON_LENGTH(result->'$.vector') = 1536
    AND result->'$.vector[0]' = 0 AND result->'$.vector[1]' = -0.25 AND result->'$.vector[1535]' = 0.75)
);
-- The crossed embedding pair is not one of the multi worker's grants.
SELECT COUNT(*) FROM ai_jobs WHERE status = 'queued'
  AND task = 'image.embedding' AND model_id = 'fixture/multi-1' AND model_revision = 'v7'
  AND execution_model_id IS NULL AND execution_model_revision IS NULL;
SQL
)" = $'7\n1'
echo 'OK: MySQL retained all six validated outputs including private vectors and exact OCR whitespace'
worker_test automation
# No API response exposes private outputs. Verify persistence and denial by
# joining the fixture uploads to their jobs, without printing values or IDs.
verified=$(compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N isolated' <<'SQL'
SELECT j.task, j.automatic = TRUE AND j.status = 'completed' AND CASE j.task
  WHEN 'image.classification' THEN j.model_id = '' AND j.model_revision = ''
    AND j.execution_model_id = 'fixture/alt-classifier' AND j.execution_model_revision = 'wrong'
    AND j.result->>'$.taxonomyVersion' = '1' AND JSON_LENGTH(j.result->'$.labels') = 1
    AND j.result->>'$.labels[0].label' = 'other' AND j.result->>'$.labels[0].score' = 1
  WHEN 'image.embedding' THEN j.model_id = 'fixture/auto-1' AND j.model_revision = 'auto-v1'
    AND j.execution_model_id = 'fixture/auto-1' AND j.execution_model_revision = 'auto-v1'
    AND JSON_LENGTH(j.result->'$.vector') = 1536 AND j.result->>'$.vector[1]' = '0.5'
  WHEN 'face.analysis' THEN j.model_id = 'fixture/auto-2' AND j.model_revision = 'auto-v2'
    AND j.execution_model_id = 'fixture/auto-2' AND j.execution_model_revision = 'auto-v2'
    AND JSON_LENGTH(j.result->'$.faces') = 8 AND JSON_LENGTH(j.result->'$.faces[7].vector') = 512
    AND j.result->>'$.faces[7].frameIndex' = '0'
    AND j.result->>'$.faces[7].vector[0]' = '0.125'
    AND j.result->>'$.faces[0].box[0]' = '0.1' AND j.result->>'$.faces[0].score' = '0.9'
  WHEN 'image.object_detection' THEN j.model_id = '' AND j.model_revision = ''
    AND j.execution_model_id = 'fixture/auto-3' AND j.execution_model_revision = 'auto-v3'
    AND j.result->>'$.objects[0].label' = 'fixture' AND j.result->>'$.objects[0].box[3]' = '0.8'
    AND j.result->>'$.objects[0].score' = '0.7'
    AND j.result->>'$.objects[0].frameIndex' = '0'
  WHEN 'image.ocr' THEN j.model_id = '' AND j.model_revision = ''
    AND j.execution_model_id = 'fixture/auto-4' AND j.execution_model_revision = 'auto-v4'
    AND BINARY j.result->>'$.text' = BINARY 'synthetic'
    AND j.result->>'$.lines[0].frameIndex' = '0'
  WHEN 'image.caption' THEN j.model_id = '' AND j.model_revision = ''
    AND j.execution_model_id = 'fixture/auto-5' AND j.execution_model_revision = 'auto-v5'
    AND j.result->>'$.caption' = 'Synthetic preview'
  ELSE FALSE END
FROM ai_jobs j JOIN files f ON f.id = j.file_id WHERE f.name = 'automation-all-tasks.png' ORDER BY j.task;
SELECT 'denied-and-deleted', COUNT(*) = 1 AND SUM(f.name = 'automation-selective.png' AND j.task = 'image.classification'
  AND j.status = 'deleted' AND j.result IS NULL AND j.model_id = '' AND j.model_revision = '') = 1
FROM ai_jobs j JOIN files f ON f.id = j.file_id
WHERE f.name IN ('automation-selective.png', 'automation-no-consent.png', 'automation-not-image.bin');
SQL
)
printf '%s\n' "$verified"
test "$(printf '%s\n' "$verified" | awk '$2==1 {print $1}' | paste -sd, -)" = 'face.analysis,image.caption,image.classification,image.embedding,image.object_detection,image.ocr,denied-and-deleted'
echo 'OK: automatic results persisted for all six tasks; denied tasks absent and deleted result cleared in MySQL'
# Ensure BullMQ really scheduled maintenance, not just the database fallback.
test "$(compose exec -T ai-redis redis-cli ZCARD bull:nine-drive-index-v1:repeat)" -ge 1
echo 'OK: optional BullMQ maintenance scheduled on private Redis'
# Simulate a lost worker without sleeping for its entire two-minute lease.
compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot isolated' <<'SQL'
UPDATE ai_jobs SET lease_expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE
WHERE status = 'leased' AND task = 'image.classification'
  AND execution_model_id = 'example/palette' AND execution_model_revision = 'v1';
SQL
# Exercise broker loss. Only a disposable one-time enrollment token crosses
# this pipe. No admin credentials or DB access are passed to the classifier.
compose stop ai-redis >/dev/null
worker_test enroll | compose run --rm --no-deps -T --entrypoint sh classifier -ec '
  python -m nine_drive_worker register
  python -m nine_drive_worker run --once --plugin palette:classify
'
worker_test verify
# Deliberately start Qdrant only AFTER the upload automation outage tests.
if [[ ${1:-} == vector* ]]; then
  compose up -d --no-deps qdrant
fi
if [[ ${1:-} == real || ${1:-} == vector-real ]]; then
  models=$(realpath ../worker/examples/real_models)
  export NINE_DRIVE_GRANTS="$(<"$models/grants.json")"
  compose up -d --no-deps real-worker
  fixture() {
    compose run --rm --no-deps -T -e FIXTURE_PASSWORD -e NINE_DRIVE_GRANTS -e REAL_FIXTURE="$1" \
      browser node worker-smoke.mjs real < "$models/fixture/$1-preview-384.webp"
  }
  sdk() { compose exec -T -e NINE_DRIVE_GRANTS="$NINE_DRIVE_GRANTS" real-worker python -m nine_drive_worker "$@"; }
  fixture cat | sdk register
  for kind in cat cat cat cat face text; do
    if [[ $kind != cat ]]; then fixture "$kind"; fi
    sdk run --once --plugin real_models:process
  done
  test "$(compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N isolated' <<'SQL'
SELECT COUNT(DISTINCT j.task) FROM ai_jobs j JOIN files f ON f.id=j.file_id
WHERE f.name IN ('real-cat.webp','real-face.webp','real-text.webp') AND j.status='completed' AND j.automatic AND CASE j.task
  WHEN 'image.classification' THEN j.result->>'$.taxonomyVersion' = '1'
    AND j.result->>'$.labels[0].label' = 'animal'
    AND JSON_SEARCH(j.result, 'one', 'cat') IS NOT NULL
  WHEN 'image.embedding' THEN JSON_LENGTH(j.result->'$.vector')=512
  WHEN 'face.analysis' THEN JSON_LENGTH(j.result->'$.faces[0].vector')=128
  WHEN 'image.object_detection' THEN j.result->>'$.objects[0].label'='cat'
  WHEN 'image.ocr' THEN j.result->>'$.text' LIKE '%HELLO 9DRIVE%REAL MODEL TEST%'
  WHEN 'image.caption' THEN LOWER(j.result->>'$.caption') LIKE '%cat%' END;
SQL
)" = 6
  echo 'OK: six external CPU model jobs completed over TLS and persisted expected outputs without Redis'
fi

if [[ ${1:-} == vector-real ]]; then
  worker_test vector-enable
  real_people() { if $people; then compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser node people-real.mjs "$1"; fi; }
  real_people enable
  for kind in cat face; do
    compose run --rm --no-deps -T -e FIXTURE_PASSWORD -e NINE_DRIVE_GRANTS -e REAL_FIXTURE="$kind" \
      browser node worker-smoke.mjs real-copy < "$models/fixture/$kind-preview-384.webp"
    sdk run --once --plugin real_models:process
  done
  worker_test vector-real
  real_people browser
fi
if [[ ${1:-} == vector ]]; then
  vector_test() { compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser node vector-smoke.mjs "$1"; }
  compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot isolated' <<'SQL'
UPDATE users SET role='admin', email='vector-second@example.invalid' WHERE role='user' AND email LIKE '%@example.invalid' LIMIT 1;
SQL
  people_test() { if $people; then compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser node people-smoke.mjs "$1"; fi; }
  vector_test setup
  people_test setup
  compose stop qdrant
  vector_test offline
  people_test offline
  if $people; then
    compose restart backend
    compose up -d --no-deps --wait --wait-timeout 120 backend
  fi
  compose start qdrant
  vector_test recover
  # Remove only the derived volume belonging to this unique disposable project.
  compose rm -sf qdrant
  docker volume rm "${project}_vector_test_data"
  compose up -d --no-deps qdrant
  vector_test rebuilt
  people_test rebuilt
  if $people; then vector_test people; fi
fi
