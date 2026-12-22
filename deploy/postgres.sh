#!/usr/bin/env bash
set -euo pipefail

if [[ ! $DATABASE_URL =~ ^postgres(ql)?://xprinter:([^@/?#]+)@[^/]+/xprinter(\?.*)?$ ]]; then
    echo 'The bundled database expects postgres://xprinter:<password>@<host>/xprinter' >&2
    exit 1
fi
password=${BASH_REMATCH[2]}
if [[ $password == REPLACE_PASSWORD || $password == *\\* || $password == *%00* || ${password//%[[:xdigit:]][[:xdigit:]]/} == *%* ]]; then
    echo 'Set a URL-encoded password in DATABASE_URL' >&2
    exit 1
fi
printf -v POSTGRES_PASSWORD '%b' "${password//%/\\x}"
if [[ $POSTGRES_PASSWORD == *[[:cntrl:]]* ]]; then
    echo 'Database passwords cannot contain control characters' >&2
    exit 1
fi

if [[ ${1:-} == check ]]; then
    export PGPASSWORD=$POSTGRES_PASSWORD
    exec psql -Xqw -h 127.0.0.1 -U xprinter -d xprinter -c 'SELECT 1'
fi
unset DATABASE_URL
export POSTGRES_PASSWORD
exec docker-entrypoint.sh postgres
