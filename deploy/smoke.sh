#!/usr/bin/env bash
set -euo pipefail

export X_PRINTER_IMAGE=${1:?Pass the local Web image name}
export COMPOSE_PROJECT_NAME="xp-smoke-$(openssl rand -hex 6)"
export COMPOSE_FILE="docker-compose.yaml${2:+,$2}" COMPOSE_PATH_SEPARATOR=, COMPOSE_DISABLE_ENV_FILE=1
export PULL_POLICY=never DOMAIN=localhost GATEWAY_SCHEME=https
export HTTP_BIND=127.0.0.1: HTTPS_BIND=127.0.0.1:
export ADMIN_USERNAME=smoke S3_ACCESS_KEY_ID=xprinter S3_BUCKET=smoke S3_REGION=us-east-1
ADMIN_PASSWORD=$(openssl rand -hex 24)
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
DATABASE_URL="postgres://xprinter:test%40%3A%2F%25$(openssl rand -hex 24)@postgres:5432/xprinter"
S3_SECRET_ACCESS_KEY=$(openssl rand -hex 32)
export ADMIN_PASSWORD BETTER_AUTH_SECRET DATABASE_URL S3_SECRET_ACCESS_KEY

cleanup() {
    if [[ $1 != 0 ]]; then docker compose logs --tail=30 | grep -v 'Setup code:' || true; fi
    docker compose down -v
}
trap 'cleanup "$?"' EXIT

sql() {
    docker compose exec -T postgres psql -XAtw -U xprinter -d xprinter -v ON_ERROR_STOP=1 -c "$1" | tr -d '\r'
}

object() {
    docker compose exec -T rustfs curl -fsS --aws-sigv4 aws:amz:us-east-1:s3 \
        --variable %RUSTFS_ACCESS_KEY --variable %RUSTFS_SECRET_KEY \
        --expand-user '{{RUSTFS_ACCESS_KEY}}:{{RUSTFS_SECRET_KEY}}' \
        "$@" http://127.0.0.1:9000/smoke/probe
}

start() {
    docker compose up --no-build -d --wait --wait-timeout 150
    [[ $(docker compose ps --services --status running | wc -l) -eq 4 ]]
}

start
bash deploy/verify.sh
for service in x-printer postgres rustfs; do
    [[ -z $(docker port "$(docker compose ps -q "$service" | tr -d '\r')") ]]
done
[[ $(sql "SELECT rolsuper FROM pg_roles WHERE rolname=current_user") == f ]]
[[ $(docker compose exec -T postgres psql -XAtw -U postgres -c "SELECT rolpassword IS NULL FROM pg_authid WHERE rolname='postgres'" | tr -d '\r') == t ]]
SMOKE_TOKEN="xp_$(openssl rand -base64 32 | tr -d '=\r\n' | tr '+/' '-_')"
export SMOKE_TOKEN
token_hash=$(printf '%s' "$SMOKE_TOKEN" | openssl dgst -sha256 -r | cut -d' ' -f1)
sql "INSERT INTO devices (id, remark, token_hash) VALUES (gen_random_uuid(), 'Smoke station', '$token_hash')" >/dev/null
SETUP_CODE=$(docker compose logs --no-log-prefix x-printer | tr -d '\r' | sed -n 's/^Setup code: //p' | tail -1)
export SETUP_CODE
[[ -n $SETUP_CODE ]]
docker compose exec -T -e SMOKE_TOKEN -e SETUP_CODE x-printer bun - <<'JS'
import assert from "node:assert/strict"
const base = "http://127.0.0.1:3000"
const headers = { "Content-Type": "application/json", Origin: process.env.APP_URL }
const status = async () => (await fetch(base + "/api/setup")).json()
assert.deepEqual(await status(), { initialized: false })
const password = crypto.randomUUID()
const setup = username => fetch(base + "/api/setup", {
  method: "POST", headers, body: JSON.stringify({ code: process.env.SETUP_CODE, username, password })
})
const attempts = await Promise.all([setup("first"), setup("second")])
assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409])
assert.deepEqual(await status(), { initialized: true })
assert.equal((await setup("third")).status, 409)
const login = await fetch(base + "/api/auth/sign-in/username", {
  method: "POST", headers,
  body: JSON.stringify({ username: attempts[0].ok ? "first" : "second", password })
})
assert.equal(login.status, 403)
assert.deepEqual(await login.json(), { error: "captcha" })
assert(!login.headers.has("set-cookie"))
const socket = new WebSocket("ws://127.0.0.1:3000/api/device/ws", {
  headers: { Authorization: `Bearer ${process.env.SMOKE_TOKEN}` }
})
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Missing station wake")), 5000)
  socket.onmessage = message => {
    clearTimeout(timer)
    assert.equal(message.data, "wake")
    socket.close()
    resolve()
  }
  socket.onerror = reject
})
JS
[[ $(sql 'SELECT count(*) FROM "user"') == 1 ]]
[[ $(sql 'SELECT count(*) FROM account') == 1 ]]
echo 'PASS concurrent setup, private services, database privileges, login verification and WebSocket wake'

history_query='SELECT string_agg(hash, chr(44) ORDER BY id) FROM drizzle.__drizzle_migrations'
admin_query="SELECT id FROM \"user\" WHERE role='admin'"
migrations=$(sql "$history_query")
admin_id=$(sql "$admin_query")
[[ -n $migrations && -n $admin_id ]]
object -X PUT --data 'persistent'
docker compose down
start
if docker compose logs x-printer | grep -F 'Setup code:' >/dev/null; then exit 1; fi
[[ $(sql "$history_query") == "$migrations" ]]
[[ $(sql "$admin_query") == "$admin_id" ]]
[[ $(sql 'SELECT count(*) FROM devices') == 1 ]]
[[ $(object) == persistent ]]
echo 'PASS migration journal, account, device and object persistence after recreation'
