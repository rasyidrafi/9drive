#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
suffix="$$-$RANDOM-$(date +%s)"
net="gallery-bench-$suffix"
db="$net-mysql"
img="gallery-bench:$suffix"
cleanup() {
  docker rm -fv "$net-app" "$db" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  docker image rm "$img" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
docker build -q -t "$img" ..
docker network create --internal "$net" >/dev/null
docker run -d --name "$db" --network "$net" --tmpfs /var/lib/mysql \
  -e MYSQL_ROOT_PASSWORD=fixture -e MYSQL_DATABASE=gallery_bench mysql:8.4 >/dev/null
sql() { docker exec -i -e MYSQL_PWD=fixture "$db" mysql -h127.0.0.1 -uroot gallery_bench; }
for _ in {1..90}; do
  if sql <<< 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
app=(docker run -i --rm --name "$net-app" --network "$net" -e "DATABASE_URL=mysql://root:fixture@$db:3306/gallery_bench"
  -e FRONTEND_URL=http://localhost -e JWT_ACCESS_SECRET=gallery-benchmark-secret-not-for-production-use
  -e TOKEN_ENCRYPTION_KEY=gallery-benchmark-secret-not-for-production-use "$img")
"${app[@]}" npm run db:migrate:deploy </dev/null
sql < gallery-seed.sql
"${app[@]}" node --input-type=module < gallery-benchmark.mjs
