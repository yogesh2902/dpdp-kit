#!/usr/bin/env bash
# The tests that need more than npm, on throwaway Docker containers. CI runs these; so can you:
#   scripts/test-servers.sh storage   dpdp-kit/supabase on Supabase Storage, dpdp-kit/s3 on an S3 server
#   scripts/test-servers.sh edge      the built package (pnpm build first) in Supabase's Edge Runtime and in Deno
set -euo pipefail
cd "$(dirname "$0")/.."
NET=dpdp-kit-test
PG=$NET-pg
clean() { docker rm -f $PG $NET-s3 $NET-storage $NET-edge $NET-deno >/dev/null 2>&1 || true; docker network rm $NET >/dev/null 2>&1 || true; }
trap clean EXIT
clean
docker network create $NET >/dev/null

wait_for() { # url, container
  for _ in $(seq 1 90); do curl -s -o /dev/null -m 5 "$1" && return; sleep 1; done
  echo "✖ $2 didn't start"; docker logs "$2" 2>&1 | tail -30; exit 1
}

docker run -d --name $PG --network $NET -e POSTGRES_PASSWORD=postgres postgres:16 >/dev/null
# The image restarts Postgres once after setting up: only the second start listens on TCP.
for _ in $(seq 1 60); do docker exec $PG pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 1; done

case "${1:-}" in
storage)
  SECRET=local-test-secret-of-32-characters
  jwt() { node -e 'const c=require("crypto"),b=(o)=>Buffer.from(JSON.stringify(o)).toString("base64url"),h=b({alg:"HS256",typ:"JWT"})+"."+b({role:process.argv[1],iss:"test",iat:1.7e9,exp:4e9});console.log(h+"."+c.createHmac("sha256",process.argv[2]).update(h).digest("base64url"))' "$1" $SECRET; }
  ANON=$(jwt anon) SERVICE=$(jwt service_role)
  docker run -d --name $NET-s3 -p 127.0.0.1:59090:9090 adobe/s3mock:5.2.3 >/dev/null
  docker run -d --name $NET-storage --network $NET -p 127.0.0.1:55000:5000 \
    -e ANON_KEY="$ANON" -e SERVICE_KEY="$SERVICE" -e AUTH_JWT_SECRET=$SECRET -e PGRST_JWT_SECRET=$SECRET \
    -e DATABASE_URL=postgres://postgres:postgres@$PG:5432/postgres -e DB_INSTALL_ROLES=true \
    -e STORAGE_BACKEND=file -e FILE_STORAGE_BACKEND_PATH=/tmp/storage -e FILE_SIZE_LIMIT=52428800 \
    -e TENANT_ID=stub -e REGION=stub -e GLOBAL_S3_BUCKET=stub -e STORAGE_S3_REGION=stub -e STORAGE_S3_BUCKET=stub \
    supabase/storage-api:v1.110.0 >/dev/null
  wait_for http://127.0.0.1:55000/status $NET-storage
  wait_for http://127.0.0.1:59090/ $NET-s3
  DPDP_S3_URL=http://127.0.0.1:59090 DPDP_STORAGE_URL=http://127.0.0.1:55000 \
    DPDP_STORAGE_SERVICE_KEY=$SERVICE DPDP_STORAGE_ANON_KEY=$ANON npx vitest run test/files-server.test.ts
  ;;
edge)
  check() { # container, port
    wait_for "http://127.0.0.1:$2/" "$1"
    local out; out=$(curl -s -m 60 "http://127.0.0.1:$2/")
    echo "$1: $out"
    case "$out" in '{"ok":true'*) ;; *) docker logs "$1" 2>&1 | tail -30; exit 1 ;; esac
  }
  MOUNTS=(-v "$PWD/test/edge/functions:/app/functions:ro" -v "$PWD/dist:/app/dist:ro" -e "DATABASE_URL=postgres://postgres:postgres@$PG:5432/postgres")
  docker run -d --name $NET-edge --network $NET -p 127.0.0.1:59000:9000 "${MOUNTS[@]}" \
    supabase/edge-runtime:v1.81.0 start --main-service /app/functions/privacy -p 9000 >/dev/null
  check $NET-edge 59000
  docker run -d --name $NET-deno --network $NET -p 127.0.0.1:58000:8000 "${MOUNTS[@]}" \
    denoland/deno:2.9.9 run -A --no-check /app/functions/privacy/index.ts >/dev/null
  check $NET-deno 58000
  ;;
*) sed -n 2,5p "$0"; exit 2 ;;
esac
