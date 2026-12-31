#!/usr/bin/env bash
set -euo pipefail
umask 077
db=transfer_job_test
db_env=TRANSFER_TEST_DATABASE_URL
case "${1:-compression}" in
  migration) test_file=tests/external-worker-migration.test.ts ;;
  managed-quota) test_file=tests/managed-quota.test.ts; db=managed_quota_test; db_env=MANAGED_QUOTA_TEST_DATABASE_URL ;;
  compression) test_file=tests/direct-compression-e2e.test.ts ;;
  lossless) test_file=tests/direct-compression-e2e-lossless.test.ts ;;
  resume) test_file=tests/direct-compression-e2e-resume.test.ts ;;
  pending) test_file=tests/pending-verification.test.ts ;;
  ai-jobs) test_file=tests/ai/ai-jobs.test.ts; db=ai_job_test; db_env=AI_JOB_TEST_DATABASE_URL ;;
  adaptive) test_file=tests/ai/adaptive-face-pipeline.test.ts; db=ai_adaptive_test; db_env=AI_ADAPTIVE_TEST_DATABASE_URL ;;
  platform) test_file=tests/ai/processing-platform.test.ts; db=compression_verify; db_env=COMPRESSION_TEST_DATABASE_URL ;;
  deletion) test_file=tests/private-artifact-deletion.test.ts ;;
  retained) test_file=tests/compression-retained-copy.test.ts; db=compression_proof_test; db_env=COMPRESSION_PROOF_TEST_DATABASE_URL ;;
  compression-http) test_file=tests/compression-integration.test.ts; db=compression_verify; db_env=COMPRESSION_TEST_DATABASE_URL ;;
  media) test_file=tests/media-integration.test.ts; db=media_verify; db_env=MEDIA_TEST_DATABASE_URL ;;
  manual-frame) test_file=tests/thumbnail-settings-mysql.test.ts; db=thumbnail_settings_test; db_env=THUMBNAIL_SETTINGS_TEST_DATABASE_URL ;;
  thumbnail-replica) test_file=tests/thumbnail-replica-mysql.test.ts; db=thumbnail_replica_test; db_env=THUMBNAIL_REPLICA_TEST_DATABASE_URL ;;
  media-head) test_file=tests/media-storage-recovery-mysql.test.ts; db=media_storage_test; db_env=MEDIA_STORAGE_TEST_DATABASE_URL ;;
  media-storage) test_file=tests/media-storage-mysql.test.ts; db=media_storage_test; db_env=MEDIA_STORAGE_TEST_DATABASE_URL ;;
  media-scheduler) test_file=tests/media-scheduler.test.ts; db=media_scheduler_test; db_env=MEDIA_SCHEDULER_TEST_URL ;;
  processing) test_file=tests/processing-integration.test.ts; db=compression_verify; db_env=COMPRESSION_TEST_DATABASE_URL ;;
  *) echo 'Unknown isolated test case' >&2; exit 2 ;;
esac
mysql_home=${MYSQL_HOME:-}
if [[ -z "$mysql_home" ]]; then
  mysqld=$(command -v mysqld || true)
  [[ -n "$mysqld" ]] || { echo 'Set MYSQL_HOME to a disposable MySQL installation root.' >&2; exit 1; }
  mysql_home=$(cd "$(dirname "$mysqld")/.." && pwd -P)
fi
mysqld="$mysql_home/sbin/mysqld"
[[ -x "$mysqld" ]] || mysqld="$mysql_home/bin/mysqld"
[[ -x "$mysqld" ]] || { echo 'MYSQL_HOME must contain mysqld.' >&2; exit 1; }
messages="$mysql_home/share/mysql-8.4"
[[ -d "$messages" ]] || messages="$mysql_home/share/mysql"
[[ -d "$messages" ]] || messages="$mysql_home/share"
export LD_LIBRARY_PATH="$mysql_home/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
root=$(mktemp -d "${DIRECT_E2E_TMPDIR:-${TMPDIR:-/tmp}}/transfer-e2e-db.XXXXXXXX")
pid=
cleanup() { if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; rm -rf "$root"; }
trap cleanup EXIT
mkdir "$root/data"
"$mysqld" --no-defaults --initialize-insecure --basedir="$mysql_home" --datadir="$root/data" --lc-messages-dir="$messages" --log-error="$root/init.log" || { echo "mysql initialization failed" >&2; exit 1; }
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
"$mysqld" --no-defaults --basedir="$mysql_home" --datadir="$root/data" --lc-messages-dir="$messages" --plugin-dir="$mysql_home/lib/mysql/plugin" --socket="$root/mysql.sock" --pid-file="$root/mysql.pid" --log-error="$root/mysql.log" --bind-address=127.0.0.1 --port="$port" --secure-file-priv="$root" --skip-log-bin --mysqlx=0 --innodb-buffer-pool-size=64M --innodb-read-io-threads=1 --innodb-write-io-threads=1 --innodb-purge-threads=1 --max-connections=20 --performance-schema=OFF & pid=$!
for i in {1..100}; do if mysql --no-defaults --protocol=socket --socket="$root/mysql.sock" -uroot -e "SELECT 1" >/dev/null 2>&1; then break; fi; if ! kill -0 "$pid" 2>/dev/null; then echo "mysql failed to start" >&2; tail -15 "$root/mysql.log" >&2; exit 1; fi; sleep 0.1; done
password=$(openssl rand -hex 24)
kill -0 "$pid"; mysql --no-defaults --protocol=socket --socket="$root/mysql.sock" -uroot -e "CREATE DATABASE $db; CREATE USER 'fixture'@'127.0.0.1' IDENTIFIED BY '$password'; GRANT ALL PRIVILEGES ON $db.* TO 'fixture'@'127.0.0.1';"
export DATABASE_URL="mysql://fixture:$password@127.0.0.1:$port/$db"
export "$db_env=$DATABASE_URL"
cp -a prisma "$root/prisma"
if [[ "${1:-}" == migration ]]; then
  mkdir "$root/upgrade"
  for migration in "$root"/prisma/migrations/20*; do
    if [[ "${migration##*/}" > 20270126000000_media_recovery_jobs ]]; then mv "$migration" "$root/upgrade/"; fi
  done
  bunx --no-install prisma migrate deploy --schema "$root/prisma/schema.prisma"
  mysql --no-defaults --protocol=socket --socket="$root/mysql.sock" -uroot "$db" < tests/external-worker-migration.sql
  mv "$root"/upgrade/* "$root/prisma/migrations/"
fi
if [[ "${1:-}" == managed-quota ]]; then
  mv "$root/prisma/migrations/20270212000000_s3_managed_quota" "$root/"
  bunx --no-install prisma migrate deploy --schema "$root/prisma/schema.prisma"
  mysql --no-defaults --protocol=socket --socket="$root/mysql.sock" -uroot "$db" < tests/managed-quota-fixture.sql
  mv "$root/20270212000000_s3_managed_quota" "$root/prisma/migrations/"
fi
bunx --no-install prisma migrate deploy --schema "$root/prisma/schema.prisma"
if [[ "${1:-}" == managed-quota ]]; then
  mysql --no-defaults --protocol=socket --socket="$root/mysql.sock" -uroot -e "CREATE USER 'runtime'@'127.0.0.1' IDENTIFIED BY '$password'; GRANT SELECT, INSERT, UPDATE, DELETE ON $db.* TO 'runtime'@'127.0.0.1';"
  export "$db_env=mysql://runtime:$password@127.0.0.1:$port/$db"
fi
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$root/key.pem" -out "$root/cert.pem" -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 -addext basicConstraints=critical,CA:TRUE >/dev/null 2>&1
export DIRECT_E2E_SCRATCH_PARENT="$root"
export NODE_EXTRA_CA_CERTS="$root/cert.pem" DIRECT_COMPRESSION_E2E_CERT="$root/cert.pem" DIRECT_COMPRESSION_E2E_KEY="$root/key.pem"
bun run test -- "$test_file"
