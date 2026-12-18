#!/bin/bash
set -euo pipefail

: "${POSTGRES_PASSWORD:?}" "${S3_ACCESS_KEY_ID:?}" "${S3_SECRET_ACCESS_KEY:?}" "${S3_BUCKET:?}"
: "${APP_URL:?}" "${BETTER_AUTH_SECRET:?}" "${DEVICE_TOKEN:?}" "${ADMIN_USERNAME:?}" "${ADMIN_PASSWORD:?}"
if [[ ! $S3_BUCKET =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ || $S3_BUCKET == *..* ]]; then
    echo 'Invalid S3_BUCKET' >&2
    exit 1
fi

exec 9</data
flock -n 9 || { echo 'Another instance is using /data' >&2; exit 1; }

shutdown() {
    trap - EXIT
    trap '' INT TERM
    if [[ -n ${web_pid:-} ]]; then
        kill -TERM -- "-$web_pid" 2>/dev/null || true
        wait "$web_pid" || true
    fi
    if [[ -n ${storage_pid:-} ]]; then kill -TERM "$storage_pid" 2>/dev/null || true; fi
    if [[ -n ${database_pid:-} ]]; then kill -INT "$database_pid" 2>/dev/null || true; fi
    wait
    exit "$1"
}
trap 'shutdown "$?"' EXIT
trap 'exit 0' INT TERM

install -d -m 700 -o postgres -g postgres /run/postgresql
install -d -m 700 -o rustfs -g rustfs /data/rustfs
if [[ ! -e /data/postgres ]]; then
    staging=$(mktemp -d /data/initdb.XXXXXXXX)
    chown postgres:postgres "$staging"
    su-exec postgres env -i PATH="$PATH" initdb -D "$staging" --locale=C --encoding=UTF8 \
        --auth-local=peer --auth-host=scram-sha-256
    mv "$staging" /data/postgres
fi

su-exec postgres env -i PATH="$PATH" postgres -D /data/postgres -k /run/postgresql -h 127.0.0.1 &
database_pid=$!
su-exec rustfs env -i PATH="$PATH" RUSTFS_ACCESS_KEY="$S3_ACCESS_KEY_ID" \
    RUSTFS_SECRET_KEY="$S3_SECRET_ACCESS_KEY" RUSTFS_REGION="$S3_REGION" \
    RUSTFS_ADDRESS=0.0.0.0:9000 RUSTFS_CONSOLE_ENABLE=false rustfs /data/rustfs &
storage_pid=$!

deadline=$((SECONDS + 90))
until su-exec postgres pg_isready -qh /run/postgresql && curl -fs --max-time 2 http://127.0.0.1:9000/health/ready >/dev/null; do
    kill -0 "$database_pid"
    kill -0 "$storage_pid"
    if (( SECONDS >= deadline )); then echo 'Storage startup timed out' >&2; exit 1; fi
    sleep 1
done

su-exec postgres psql -X -w -h /run/postgresql -v ON_ERROR_STOP=1 <<'SQL'
SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'xprinter') AS need_role \gset
\if :need_role
    \getenv password POSTGRES_PASSWORD
    CREATE ROLE xprinter LOGIN PASSWORD :'password';
\endif
SELECT 'CREATE DATABASE xprinter OWNER xprinter'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'xprinter') \gexec
SQL
PGPASSWORD="$POSTGRES_PASSWORD" psql -Xqw -h 127.0.0.1 -U xprinter -d xprinter -c 'SELECT 1' >/dev/null
bucket.sh init

password=$(bun -e 'process.stdout.write(encodeURIComponent(process.env.POSTGRES_PASSWORD))')
export DATABASE_URL="postgres://xprinter:$password@127.0.0.1:5432/xprinter"
export S3_ENDPOINT=http://127.0.0.1:9000
unset POSTGRES_PASSWORD
setsid su-exec bun bun run start &
web_pid=$!
wait -n -p stopped_pid || true
echo "Required process ${stopped_pid:-unknown} exited, shutting down" >&2
shutdown 1
