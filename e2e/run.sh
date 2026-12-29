#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
project="nine-e2e-$(date +%s)-$$-$RANDOM"
export FIXTURE_THUMBNAIL_ID="$(openssl rand -hex 16)" FIXTURE_COMPRESSION_ID="$(openssl rand -hex 16)"
export FIXTURE_PROCESSING_ID="$(openssl rand -hex 16)" FIXTURE_RECOVERY_ID="$(openssl rand -hex 16)"
export SECOND_THUMBNAIL_ID="$(openssl rand -hex 16)" SECOND_PROCESSING_ID="$(openssl rand -hex 16)" SECOND_RECOVERY_ID="$(openssl rand -hex 16)"
files=(-f compose.yaml)
case ${1:-core} in
  core) ;;
  ai) files+=(-f compose.ai.yaml) ;;
  visual) files+=(-f compose.ai.yaml -f compose.visual.yaml) ;;
  vector) files+=(-f compose.ai.yaml -f compose.vector.yaml) ;;
  people) files+=(-f compose.ai.yaml -f compose.vector.yaml -f compose.people.yaml) ;;
  *) echo 'Usage: e2e/run.sh [core|ai|visual|vector|people]' >&2; exit 2 ;;
esac
# Use Compose directly for the processing Dockerfile outside the backend context.
compose() { COMPOSE_BAKE=false docker compose --env-file /dev/null -p "$project" "${files[@]}" "$@"; }
certdir=$(mktemp -d)
cleanup() { rm -rf -- "$certdir"; compose down --volumes --remove-orphans --rmi local; }
trap cleanup EXIT
compose build
if [[ ${1:-core} == core ]]; then
  compose up --wait --wait-timeout 150 frontend
  compose up -d --no-deps worker-seed media-worker compression-worker processing-worker recovery-coordinator recovery-worker rendition-image rendition-video
  compose run --rm --no-deps -T browser
  exit 0
fi
compose up --wait --wait-timeout 150 frontend ai-redis
compose up -d --no-deps worker-seed media-worker compression-worker processing-worker recovery-coordinator recovery-worker rendition-image rendition-video
if [[ $1 == visual ]]; then
  FIXTURE_PASSWORD="$(openssl rand -hex 24)" compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser bun worker-smoke.mjs visual
  exit 0
fi
if [[ $1 == vector || $1 == people ]]; then
  export FIXTURE_PASSWORD="$(openssl rand -hex 24)"
  compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser
  compose up -d --no-deps qdrant
  compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot isolated' <<'SQL'
UPDATE users SET role='admin', email='vector-second@example.invalid' WHERE role='user' AND email LIKE '%@example.invalid' LIMIT 1;
SQL
  compose up -d --no-deps second-seed second-thumbnail second-processing second-coordinator second-recovery
  vector_test() { compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser bun vector-smoke.mjs "$1"; }
  if [[ $1 == people ]]; then
    vector_test people
    vector_test people-profiles
    compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser bun people-browser.mjs
    compose stop qdrant
    vector_test people-offline
    compose start qdrant
    vector_test people-recover
    exit 0
  fi
  vector_test setup
  compose stop qdrant
  vector_test offline
  compose start qdrant
  vector_test recover
  # Rebuild only the derived index of the unique disposable project.
  compose rm -sf qdrant
  docker volume rm "${project}_vector_test_data"
  compose up -d --no-deps qdrant
  vector_test rebuilt
  exit 0
fi
# Run transactional tests against a second schema in this stack only. Use
# the test DB container's loopback, never a host port or inherited DB URL.
compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -e "CREATE DATABASE ai_job_test"'
# The grouping test calls the worker engine inside this disposable test sidecar.
# Stream fixtures instead of bind-mounting checkout paths on the daemon host.
mysql_container=$(compose ps -q mysql)
fixture_profiles=$(compose exec -T backend printenv AI_PROFILES)
test_image=$(compose images -q backend)
tar -C .. -cf - contracts/ai/profile-digests.fixture.json -C backend src/modules/ai/people-remote-engine.ts tests/ai/{ai-jobs.test,face-fixture,vector-fixture}.ts | \
  docker run --rm -i --network "container:$mysql_container" \
  --memory 3g --memory-reservation 2g --memory-swap 3g --cpus 2 --pids-limit 128 \
  -e DATABASE_URL=mysql://root:disposable-test-only@127.0.0.1:3306/ai_job_test \
  -e FRONTEND_URL=http://frontend -e JWT_ACCESS_SECRET=disposable-fixture-only-no-real-data-allowed \
  -e TOKEN_ENCRYPTION_KEY=isolated-ephemeral-fixture-only-12345 \
  -e AI_PROFILES="$fixture_profiles" \
  --workdir /app --entrypoint sh "$test_image" -ec '
    tar -xf -
    mv contracts/ai/profile-digests.fixture.json /contracts/ai/
    bun run db:migrate:deploy >/dev/null
    AI_JOB_TEST_DATABASE_URL="$DATABASE_URL" bun test --timeout 30000 ./tests/ai/ai-jobs.test.ts
  '
# Test the normal HTTPS-only SDK path. The temporary key stays in the test
# frontend, never in a build context or in the worker's trust volume.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=frontend' \
  -addext 'subjectAltName=DNS:frontend' -keyout "$certdir/frontend.key" \
  -out "$certdir/frontend.crt" 2>/dev/null
compose exec -T frontend sh -c 'umask 077; cat >/tmp/frontend.key' < "$certdir/frontend.key"
compose exec -T frontend sh -c 'cat >/test-trust/frontend.crt; chmod 644 /test-trust/frontend.crt' < "$certdir/frontend.crt"
compose exec -T frontend sh -c 'cat /test-trust/frontend.crt /s3-trust/ca.crt > /test-trust/fixture-ca-bundle.crt; chmod 644 /test-trust/fixture-ca-bundle.crt'
compose exec -T frontend sh -ec 'cat >/etc/nginx/conf.d/test-tls.conf; nginx -t; nginx -s reload' <<'NGINX'
server {
  listen 443 ssl;
  server_name frontend;
  ssl_certificate /test-trust/frontend.crt;
  ssl_certificate_key /tmp/frontend.key;
  location /api/worker/v2/ { proxy_pass http://127.0.0.1:80; }
  location / { return 404; }
}
NGINX
export FIXTURE_PASSWORD="$(openssl rand -hex 24)"
compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser
worker_test() { compose run --rm --no-deps -T -e FIXTURE_PASSWORD browser bun worker-smoke.mjs "$1"; }
grants=$(worker_test grants)
worker_test multi | compose run --rm --no-deps -T --entrypoint sh -e NINE_DRIVE_GRANTS="$grants" classifier -ec '
  python -m nine_drive_worker register
  for i in 1 2 3 4 5 6 7 8; do python -m nine_drive_worker run --once --plugin synthetic; done
'
worker_test multi-verify
worker_test protocol
# Inspect only booleans/counts, never print private data. Check all six tasks,
# including preserved OCR whitespace and the original vector after replay.
published=$(compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N isolated' <<'SQL'
-- Agnostic tasks: queue key ''/'', execution_* = claiming (multi) worker.
-- Exact tasks: queue key = execution_* = pinned model. Embedding fixture/A
-- is the protocol-stage exact replay check and must stay exact.
SELECT COUNT(*) FROM (SELECT j.*, r.result FROM ai_jobs j JOIN ai_results r ON r.job_id = j.id) published
WHERE status = 'completed' AND (
  (task = 'image.classification' AND model_id = '' AND model_revision = ''
    AND execution_model_id = 'fixture/multi-0' AND execution_model_revision = 'v0'
    AND result->>'$.taxonomyVersion' = '1'
    AND result->>'$.labels[0].label' = 'other' AND result->>'$.labels[0].score' = 1) OR
  (task = 'image.embedding'
    AND ((model_id = 'fixture/multi-1' AND model_revision = 'v1')
      OR (model_id = 'fixture/multi-alt' AND model_revision = 'v7'))
    AND execution_model_id = model_id AND execution_model_revision = model_revision
    AND JSON_LENGTH(result->'$.vector') = 1536
    AND result->'$.vector[0]' = 1 AND result->'$.vector[1]' = 0) OR
  (task = 'face.analysis' AND model_id = 'nine-drive/yunet-edgeface-s-gamma'
    AND model_revision = 'yunet23mar-edgeface-s-gamma-v2'
    AND JSON_LENGTH(result->'$.faces') = 8
    AND result->>'$.faces[0].frameIndex' = '0'
    AND JSON_LENGTH(result->'$.faces[7].vector') = 512
    AND result->'$.faces[0].quality.pose' = 0.9 AND result->'$.faces[0].score' = 0.9) OR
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
-- The unregistered crossed tuple must never produce a job.
SELECT COUNT(*) FROM ai_jobs WHERE task = 'image.embedding' AND model_id = 'fixture/multi-1' AND model_revision = 'v7';
SQL
)
if [[ $published != $'8\n0' ]]; then
  printf 'Published-result and crossed-tuple counts (expected 8 and 0):\n%s\n' "$published" >&2
  exit 1
fi
echo 'OK: MySQL retained all eight validated outputs including private vectors and exact OCR whitespace'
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
  WHEN 'face.analysis' THEN j.model_id = 'nine-drive/yunet-edgeface-s-gamma' AND j.model_revision = 'yunet23mar-edgeface-s-gamma-v2'
    AND j.execution_model_id = j.model_id AND j.execution_model_revision = j.model_revision
    AND JSON_LENGTH(j.result->'$.faces') = 8 AND JSON_LENGTH(j.result->'$.faces[7].vector') = 512
    AND j.result->>'$.faces[7].frameIndex' = '0'
    AND j.result->>'$.faces[7].vector[7]' = '1'
    AND j.result->>'$.faces[0].quality.pose' = '0.95' AND j.result->>'$.faces[0].score' = '0.95'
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
FROM (SELECT q.*, r.result FROM ai_jobs q JOIN ai_results r ON r.job_id = q.id) j
JOIN files f ON f.id = j.file_id WHERE f.name = 'automation-all-tasks.png' ORDER BY j.task;
SELECT 'denied-and-deleted', COUNT(*) = 1 AND SUM(f.name = 'automation-selective.png' AND j.task = 'image.classification'
  AND j.status = 'deleted' AND j.result IS NULL AND j.model_id = '' AND j.model_revision = '') = 1
FROM (SELECT q.*, r.result FROM ai_jobs q LEFT JOIN ai_results r ON r.job_id = q.id) j
JOIN files f ON f.id = j.file_id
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
