#!/bin/bash
set -euo pipefail

image=${1:?Pass the local image name}
secret=$(openssl rand -hex 24)
volume=$(docker volume create)
cleanup() {
    if [[ -n ${container:-} ]]; then
        if [[ $1 != 0 ]]; then docker logs --tail 60 "$container"; fi
        docker rm -f "$container" >/dev/null
    fi
    docker volume rm "$volume" >/dev/null
}
trap 'cleanup "$?"' EXIT

start() {
    container=$(docker run -d --volume "$volume:/data" --health-interval 2s \
        -e APP_URL=http://localhost:3000 -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD="$secret" \
        -e BETTER_AUTH_SECRET="$secret" -e POSTGRES_PASSWORD="$secret" \
        -e S3_BUCKET=smoke -e S3_ACCESS_KEY_ID=xprinter -e S3_SECRET_ACCESS_KEY="$secret" "$image")
    local deadline=$((SECONDS + 120))
    while (( SECONDS < deadline )); do
        case $(docker inspect -f '{{.State.Status}}:{{.State.Health.Status}}' "$container") in
            running:healthy) return 0 ;;
            running:starting) sleep 1 ;;
            *) return 1 ;;
        esac
    done
    return 1
}

sql() {
    docker exec -e PGPASSWORD="$secret" "$container" psql -XAtw -h 127.0.0.1 -U xprinter -d xprinter -c "$1"
}

object() {
    docker exec "$container" curl -fsS --aws-sigv4 aws:amz:us-east-1:s3 \
        --variable %S3_ACCESS_KEY_ID --variable %S3_SECRET_ACCESS_KEY \
        --expand-user '{{S3_ACCESS_KEY_ID}}:{{S3_SECRET_ACCESS_KEY}}' \
        "$@" http://127.0.0.1:9000/smoke/probe
}

start
for route in / /admin /jobs; do
    docker exec "$container" curl -fsS "http://127.0.0.1:3000$route" | grep -F '<title>X Printer</title>' >/dev/null
done
for icon in app-icon.png favicon.png; do
    [[ $(docker exec "$container" curl -fsS -o /dev/null -w '%{content_type}' "http://127.0.0.1:3000/$icon") == image/png ]]
done
docker exec "$container" curl -fsS -o /dev/null http://127.0.0.1:3000/api/cap/widget.js
docker exec "$container" curl -fsS -o /dev/null http://127.0.0.1:3000/api/cap/cap_wasm_bg.wasm
history_query='SELECT string_agg(hash, chr(44) ORDER BY id) FROM drizzle.__drizzle_migrations'
admin_query="SELECT id FROM \"user\" WHERE role='admin'"
migrations=$(sql "$history_query")
admin_id=$(sql "$admin_query")
[[ -n $migrations && -n $admin_id ]]
sql "CREATE TABLE smoke AS SELECT 42 AS value"
object -X PUT --data 'persistent'
docker stop -t 30 "$container"
[[ $(docker inspect -f '{{.State.ExitCode}}' "$container") == 0 ]]
docker rm "$container"
start
[[ $(sql "$history_query") == "$migrations" ]]
[[ $(sql "$admin_query") == "$admin_id" ]]
[[ $(sql 'SELECT value FROM smoke') == 42 ]]
[[ $(object) == persistent ]]
docker exec "$container" pkill -TERM -x rustfs
[[ $(timeout 30 docker wait "$container") == 1 ]]
